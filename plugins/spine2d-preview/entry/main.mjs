// Spine2D Preview — trusted runtime entry.
//
// The preview UI runs in a sandboxed iframe that cannot read library files
// itself. It talks to this runtime through plugin storage:
//
//   UI:      storage.set("sp.q.<inst>", { rid, op, ... })
//   UI:      invoke-command "spine-io"  { assetIds: [<asset>] }
//   runtime: handles every pending "sp.q.*" request, writes "sp.r.<inst>"
//   UI:      storage.get("sp.r.<inst>")  -> { rid, ok, data | error }
//
// Storage holds one JSON document of at most 64 KB per plugin and library,
// so file bytes travel as base64 slices sized to the room that is left.

const STORAGE_LIMIT = 64 * 1024;
const RESERVED = 10 * 1024; // headroom for JSON pretty-printing, the trace and other keys
const MIN_SLICE = 8 * 1024;
const MAX_SLICE = 52 * 1024;
const PAGE = 200;
const CACHE_LIMIT_BYTES = 96 * 1024 * 1024;
const STALE_RESPONSE_MS = 15 * 1000;

const SKELETON_EXT = ['.skel', '.json', '.skel.bytes'];
const ATLAS_EXT = ['.atlas', '.atlas.txt', '.atlas.bytes'];

let api = null;
let queue = Promise.resolve();
const responseSizes = new Map(); // inst -> { size, at }
const contentCache = new Map(); // assetId:revisionId -> base64
let contentCacheBytes = 0;
let cleaned = false;

const trace = [];
function log(...args) {
  const line = args.map((a) => (typeof a === 'string' ? a : (() => { try { return JSON.stringify(a); } catch { return String(a); } })())).join(' ');
  trace.push(`${new Date().toISOString().slice(11, 23)} ${line}`.slice(0, 300));
  while (trace.length > 40) trace.shift();
  try { api?.console?.log?.('[spine2d]', ...args); } catch { /* ignore */ }
}
// Diagnostics: the last trace lines live in storage key sp.d, so a stuck or
// failing preview can be read straight from the library's plugin-data file.
async function flushTrace() {
  try { await withTimeout(api.storage.set('sp.d', trace.join(String.fromCharCode(10)).slice(-3000)), 5000, 'trace write'); } catch { /* ignore */ }
}
function withTimeout(promise, ms, what) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error(`${what} timed out after ${ms} ms`), { code: 'HOST_TIMEOUT' })), ms); }),
  ]);
}

function lowerExt(name) {
  const lower = String(name || '').toLowerCase();
  for (const ext of [...SKELETON_EXT, ...ATLAS_EXT]) {
    if (lower.endsWith(ext) && ext.includes('.', 1)) return ext; // double extensions first
  }
  const dot = lower.lastIndexOf('.');
  return dot >= 0 ? lower.slice(dot) : '';
}

function splitPath(p) {
  const norm = String(p || '').replace(/\\/g, '/');
  const slash = norm.lastIndexOf('/');
  const dir = slash >= 0 ? norm.slice(0, slash) : '';
  const file = slash >= 0 ? norm.slice(slash + 1) : norm;
  const ext = lowerExt(file);
  const stem = ext ? file.slice(0, file.length - ext.length) : file;
  return { dir, file, ext, stem };
}

function joinPath(dir, rel) {
  const parts = (dir ? dir.split('/') : []);
  for (const seg of String(rel).replace(/\\/g, '/').split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') parts.pop(); else parts.push(seg);
  }
  return parts.join('/');
}

// The plugin API reshapes asset rows ({ id, name, folderId, ... }); older or
// other paths return the worker shape ({ assetId, displayName, managedFolderId }).
// Normalise both to the worker shape used below.
function normalizeItem(it) {
  if (!it || typeof it !== 'object') return null;
  const assetId = typeof it.assetId === 'string' ? it.assetId : (typeof it.id === 'string' ? it.id : null);
  if (!assetId) return null;
  const rel = String(it.relativeFilePath || '').replace(/\\/g, '/');
  const displayName = it.displayName || it.name || splitPath(rel).file || '';
  const locationKind = it.locationKind === 'linked' ? 'linked' : 'managed';
  return {
    assetId,
    displayName,
    relativeFilePath: rel || displayName,
    hasPath: !!rel,
    locationKind,
    managedFolderId: it.managedFolderId ?? (locationKind === 'managed' ? (it.folderId ?? null) : null),
    linkedFolderId: it.linkedFolderId ?? null,
    currentRevisionId: it.currentRevisionId || it.revisionId || null,
    byteSize: typeof it.byteSize === 'number' ? it.byteSize : null,
  };
}

function itemsOf(res) {
  let list = [];
  if (Array.isArray(res)) list = res;
  else if (res && Array.isArray(res.items)) list = res.items;
  else if (res && Array.isArray(res.assets)) list = res.assets;
  return list.map(normalizeItem).filter(Boolean);
}

function describe(item) {
  const rel = String(item.relativeFilePath || item.displayName || '').replace(/\\/g, '/');
  return {
    assetId: item.assetId,
    revisionId: item.currentRevisionId || null,
    name: item.displayName || splitPath(rel).file,
    path: rel,
    byteSize: typeof item.byteSize === 'number' ? item.byteSize : null,
  };
}

function sameLocation(a, b) {
  return (a.locationKind || 'managed') === (b.locationKind || 'managed')
    && (a.linkedFolderId || null) === (b.linkedFolderId || null);
}

const assetMemo = new Map(); // assetId -> item, so a reselect skips the worker
async function getAsset(assetId) {
  if (assetMemo.has(assetId)) return assetMemo.get(assetId);
  const t0 = Date.now();
  const res = await withTimeout(api.assets.list({ assetIds: [assetId], limit: 1 }), 20000, 'assets.list');
  const item = itemsOf(res).find((it) => it.assetId === assetId) || itemsOf(res)[0];
  if (!item) throw codeError('ASSET_NOT_FOUND', 'The selected asset could not be found.');
  log('assets.list', Date.now() - t0, 'ms', item.locationKind, item.relativeFilePath);
  assetMemo.set(assetId, item);
  if (assetMemo.size > 500) assetMemo.delete(assetMemo.keys().next().value);
  return item;
}

async function listFolder(folderId) {
  const out = [];
  for (let offset = 0; offset < 5000; offset += PAGE) {
    const res = await withTimeout(api.assets.list({ folderId, recursive: false, limit: PAGE, offset }), 20000, 'assets.list');
    const items = itemsOf(res);
    out.push(...items);
    if (!res?.hasMore || items.length === 0) break;
  }
  return out;
}

async function searchByName(term) {
  if (!term || typeof api.assets.search !== 'function') return [];
  try {
    const res = await withTimeout(api.assets.search({ query: term, limit: PAGE, offset: 0 }), 20000, 'assets.search');
    return itemsOf(res);
  } catch (err) {
    log('search failed', err?.message || err);
    return [];
  }
}

// Every asset in the same directory as `item`, best effort.
async function siblingsOf(item, extraTerms = []) {
  const { dir, stem } = splitPath(item.relativeFilePath || item.displayName);
  const byId = new Map();
  const add = (list) => {
    for (const it of list) {
      if (!it?.assetId || byId.has(it.assetId)) continue;
      if (!sameLocation(it, item)) continue;
      byId.set(it.assetId, it);
    }
  };
  const folderId = item.locationKind === 'linked' ? (item.linkedFolderId || null) : (item.managedFolderId || null);
  if (folderId) {
    try { add(await listFolder(folderId)); } catch (err) { log('folder listing failed', err?.message || err); }
  }
  if (![...byId.values()].some((it) => it.assetId !== item.assetId)) {
    for (const term of [stem, ...extraTerms]) add(await searchByName(term));
  }
  return [...byId.values()].filter((it) => {
    if (it.hasPath && item.hasPath) return splitPath(it.relativeFilePath).dir === dir;
    return !!item.managedFolderId && it.managedFolderId === item.managedFolderId;
  });
}

async function findByPath(item, relPath, pool) {
  const want = relPath.toLowerCase();
  const hit = pool.find((it) => String(it.relativeFilePath || '').replace(/\\/g, '/').toLowerCase() === want);
  if (hit) return hit;
  const { stem, file } = splitPath(relPath);
  for (const term of [file, stem]) {
    const found = (await searchByName(term)).find((it) => sameLocation(it, item)
      && String(it.relativeFilePath || '').replace(/\\/g, '/').toLowerCase() === want);
    if (found) return found;
  }
  return null;
}


// ------------------------------------------------------------------ disk path
// Serpent answers every asset API call on its library worker, and that worker
// is shared with long background jobs (reconciliation, indexing). While one
// runs, each call waits seconds. Managed assets live at <library>/Assets/<rel>,
// so after one lookup (asset id -> relative path) everything else is read from
// disk directly and never queues behind the worker.
let fsMod = null;
let pathMod = null;
let libRoot; // undefined = not looked up yet, null = unavailable
let libraryIdHint = null;

async function loadNode() {
  if (fsMod) return true;
  try {
    fsMod = await import('node:fs');
    pathMod = await import('node:path');
    return true;
  } catch (err) { log('node fs unavailable', err?.message || err); return false; }
}

async function libraryRoot() {
  if (libRoot !== undefined) return libRoot;
  libRoot = null;
  if (!(await loadNode())) return null;
  const candidates = [];
  const direct = api?.library?.path || api?.libraryPath || api?.context?.libraryPath;
  if (typeof direct === 'string') candidates.push(direct);
  try {
    const appData = process.env.APPDATA || (process.env.HOME ? pathMod.join(process.env.HOME, 'Library', 'Application Support') : '');
    const recent = JSON.parse(fsMod.readFileSync(pathMod.join(appData, 'Serpent', 'recent-library.json'), 'utf8'));
    const libs = Array.isArray(recent?.libraries) ? recent.libraries : [];
    const match = libraryIdHint ? libs.find((l) => l?.libraryId === libraryIdHint) : null;
    if (match?.path) candidates.push(match.path);
    if (recent?.activePath) candidates.push(recent.activePath);
    for (const l of libs) if (l?.path) candidates.push(l.path);
  } catch (err) { log('recent-library read failed', err?.message || err); }
  for (const c of candidates) {
    try {
      // The plugin's own storage folder shows this is a Serpent library.
      if (fsMod.statSync(pathMod.join(c, 'Assets')).isDirectory()
        && fsMod.existsSync(pathMod.join(c, '.serpent', 'plugin-data'))) { libRoot = c; break; }
    } catch { /* next */ }
  }
  log('library root', libRoot || 'none');
  return libRoot;
}

function assetsDir() { return pathMod.join(libRoot, 'Assets'); }

// Resolve a library-relative path to an absolute one inside <library>/Assets.
function safeAbs(rel) {
  const base = assetsDir();
  const abs = pathMod.resolve(base, ...String(rel || '').replace(/\\/g, '/').split('/').filter(Boolean));
  const relBack = pathMod.relative(base, abs);
  if (!relBack || relBack.startsWith('..') || pathMod.isAbsolute(relBack)) throw codeError('BAD_PATH', 'Path outside the library.');
  return abs;
}

function safeAbsDir(relDir) { return relDir ? safeAbs(relDir) : assetsDir(); }

function diskDescriptor(rel, assetId) {
  const st = fsMod.statSync(safeAbs(rel));
  return {
    assetId: assetId || null,
    revisionId: `disk:${Math.round(st.mtimeMs)}:${st.size}`,
    name: splitPath(rel).file,
    path: rel,
    byteSize: st.size,
    disk: true,
  };
}

function listDir(relDir) {
  try {
    return fsMod.readdirSync(safeAbsDir(relDir), { withFileTypes: true })
      .filter((e) => e.isFile()).map((e) => (relDir ? `${relDir}/${e.name}` : e.name));
  } catch (err) { log('readdir failed', relDir, err?.message || err); return []; }
}

// Find a file in a directory, ignoring case (atlas page names often differ).
function findInDir(relPath) {
  const { dir, file } = splitPath(relPath);
  try { if (fsMod.statSync(safeAbs(relPath)).isFile()) return relPath; } catch { /* fall through */ }
  const want = file.toLowerCase();
  return listDir(dir).find((p) => splitPath(p).file.toLowerCase() === want) || null;
}

async function useDisk(item) {
  if (item && item.locationKind === 'linked') return false;
  return !!(await libraryRoot());
}

function codeError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function pickByStem(candidates, stem) {
  const s = stem.toLowerCase();
  return candidates.find((it) => splitPath(it.relativeFilePath || it.displayName).stem.toLowerCase() === s)
    || candidates.find((it) => splitPath(it.relativeFilePath || it.displayName).stem.toLowerCase().startsWith(s))
    || (candidates.length === 1 ? candidates[0] : null);
}

// op: resolve — work out the skeleton / atlas pair for the selected asset.
async function resolveSet(assetId) {
  const item = await getAsset(assetId);
  const sel = splitPath(item.relativeFilePath || item.displayName);
  const isSkeleton = SKELETON_EXT.includes(sel.ext);
  const isAtlas = ATLAS_EXT.includes(sel.ext);
  if (!isSkeleton && !isAtlas) {
    return { kind: 'not-spine', selected: describe(item) };
  }
  if (item.hasPath && await useDisk(item)) {
    try { return resolveFromDisk(item, sel, isSkeleton); } catch (err) { log('disk resolve failed', err?.message || err); }
  }
  const siblings = await siblingsOf(item);
  const atlases = siblings.filter((it) => ATLAS_EXT.includes(splitPath(it.relativeFilePath || it.displayName).ext));
  const skeletons = siblings.filter((it) => SKELETON_EXT.includes(splitPath(it.relativeFilePath || it.displayName).ext));

  let skeleton = null;
  let atlas = null;
  if (isSkeleton) {
    skeleton = item;
    atlas = pickByStem(atlases, sel.stem);
  } else {
    atlas = item;
    // Prefer a binary skeleton, then JSON with the same stem.
    const binaries = skeletons.filter((it) => splitPath(it.relativeFilePath).ext !== '.json');
    skeleton = pickByStem(binaries, sel.stem) || pickByStem(skeletons, sel.stem);
    if (!skeleton) return { kind: 'missing-skeleton', selected: describe(item), atlas: describe(atlas) };
  }
  if (!atlas) {
    return { kind: 'missing-atlas', selected: describe(item), skeleton: describe(skeleton) };
  }
  return {
    kind: 'spine',
    selected: describe(item),
    skeleton: describe(skeleton),
    atlas: describe(atlas),
    atlasDir: splitPath(atlas.relativeFilePath || atlas.displayName).dir,
  };
}

function resolveFromDisk(item, sel, isSkeleton) {
  const files = listDir(sel.dir);
  const atlases = files.filter((p) => ATLAS_EXT.includes(splitPath(p).ext)).map((p) => ({ relativeFilePath: p }));
  const skeletons = files.filter((p) => SKELETON_EXT.includes(splitPath(p).ext)).map((p) => ({ relativeFilePath: p }));
  const selected = diskDescriptor(item.relativeFilePath, item.assetId);
  let skeleton = null;
  let atlas = null;
  if (isSkeleton) {
    skeleton = selected;
    const a = pickByStem(atlases, sel.stem);
    atlas = a ? diskDescriptor(a.relativeFilePath) : null;
  } else {
    atlas = selected;
    const binaries = skeletons.filter((it) => splitPath(it.relativeFilePath).ext !== '.json');
    const s = pickByStem(binaries, sel.stem) || pickByStem(skeletons, sel.stem);
    if (!s) return { kind: 'missing-skeleton', selected, atlas };
    skeleton = diskDescriptor(s.relativeFilePath);
  }
  if (!atlas) return { kind: 'missing-atlas', selected, skeleton };
  return { kind: 'spine', selected, skeleton, atlas, atlasDir: splitPath(atlas.path).dir };
}

function texturesFromDisk(atlasPath, pages) {
  const dir = splitPath(atlasPath).dir;
  const result = {};
  for (const page of pages.slice(0, 64)) {
    let hit = findInDir(joinPath(dir, page));
    if (!hit) {
      const stem = splitPath(page).stem.toLowerCase();
      hit = listDir(dir).find((p) => splitPath(p).stem.toLowerCase() === stem && /\.(png|jpe?g|webp)$/i.test(p)) || null;
    }
    result[page] = hit ? diskDescriptor(hit) : null;
  }
  return result;
}

// op: textures — map atlas page names to assets.
async function resolveTextures(atlasId, pages, atlasPath) {
  if (atlasPath && await libraryRoot()) {
    try { return texturesFromDisk(atlasPath, pages); } catch (err) { log('disk textures failed', err?.message || err); }
  }
  const atlas = await getAsset(atlasId);
  const dir = splitPath(atlas.relativeFilePath || atlas.displayName).dir;
  const pool = await siblingsOf(atlas, pages.map((p) => splitPath(p).stem));
  const result = {};
  for (const page of pages.slice(0, 64)) {
    const rel = joinPath(dir, page);
    let hit = await findByPath(atlas, rel, pool);
    if (!hit) {
      // Same file name anywhere next to the atlas, ignoring case and extension.
      const { stem } = splitPath(page);
      hit = pool.find((it) => splitPath(it.relativeFilePath || '').stem.toLowerCase() === stem.toLowerCase()
        && /\.(png|jpe?g|webp)$/i.test(it.relativeFilePath || ''));
    }
    result[page] = hit ? describe(hit) : null;
  }
  return result;
}

function cachePut(key, b64) {
  if (contentCache.has(key)) return;
  contentCache.set(key, b64);
  contentCacheBytes += b64.length;
  while (contentCacheBytes > CACHE_LIMIT_BYTES && contentCache.size > 1) {
    const [oldest, value] = contentCache.entries().next().value;
    contentCache.delete(oldest);
    contentCacheBytes -= value.length;
  }
}

async function readDisk(rel, revisionId) {
  const key = `disk:${rel}:${revisionId || ''}`;
  const hit = contentCache.get(key);
  if (hit !== undefined) { contentCache.delete(key); contentCache.set(key, hit); return { b64: hit, revisionId }; }
  const t0 = Date.now();
  const buf = await fsMod.promises.readFile(safeAbs(rel));
  const b64 = buf.toString('base64');
  log('disk read', rel.split('/').pop(), buf.length, 'bytes', Date.now() - t0, 'ms');
  cachePut(key, b64);
  return { b64, revisionId };
}

async function readAll(assetId, revisionId) {
  const key = `${assetId}:${revisionId || ''}`;
  const hit = contentCache.get(key);
  if (hit !== undefined) {
    contentCache.delete(key); contentCache.set(key, hit); // refresh LRU order
    return { b64: hit, revisionId };
  }
  log('readContent start', assetId);
  flushTraceSoon();
  const t0 = Date.now();
  const first = await withTimeout(api.assets.readContent(assetId), 30000, 'assets.readContent');
  log('readContent done', Date.now() - t0, 'ms', 'bytes', first?.byteSize, 'b64', (first?.dataBase64 || '').length, 'truncated', first?.truncated);
  let b64 = first.dataBase64 || '';
  let rev = first.revisionId || revisionId;
  if (first.truncated) {
    const parts = [Buffer.from(b64, 'base64')];
    let offset = parts[0].length;
    const total = first.byteSize || 0;
    while (offset < total) {
      const next = await withTimeout(api.assets.readContent(assetId, { offsetBytes: offset }), 30000, 'assets.readContent');
      if (next.dataBase64 === first.dataBase64) break; // offset not honoured
      const buf = Buffer.from(next.dataBase64 || '', 'base64');
      if (buf.length === 0) break;
      parts.push(buf);
      offset += buf.length;
      if (!next.truncated) break;
    }
    b64 = Buffer.concat(parts).toString('base64');
  }
  cachePut(`${assetId}:${rev || ''}`, b64);
  return { b64, revisionId: rev };
}

function sliceBudget(inst) {
  const now = Date.now();
  let others = 0;
  for (const [k, v] of responseSizes) {
    if (k !== inst && now - v.at < STALE_RESPONSE_MS) others += v.size;
  }
  const busy = Math.max(1, inFlight.size);
  const room = Math.floor((STORAGE_LIMIT - RESERVED - others) / busy);
  const slice = Math.max(MIN_SLICE, Math.min(MAX_SLICE, room));
  return slice - (slice % 4);
}

// op: read — one base64 slice of an asset.
async function readSlice(req, inst) {
  const useFile = req.disk && typeof req.path === 'string' && await libraryRoot();
  const { b64, revisionId } = useFile ? await readDisk(req.path, req.revisionId) : await readAll(req.assetId, req.revisionId);
  const offset = Math.max(0, Number(req.offset) || 0);
  const slice = sliceBudget(inst);
  const data = b64.slice(offset, offset + slice);
  return { revisionId, total: b64.length, offset, data, done: offset + data.length >= b64.length };
}

async function handleRequest(req, inst) {
  switch (req.op) {
    case 'ping': return { pong: true };
    case 'resolve': return resolveSet(String(req.assetId));
    case 'textures': return resolveTextures(String(req.atlasId), Array.isArray(req.pages) ? req.pages.map(String) : [], req.atlasDisk && typeof req.atlasPath === 'string' ? req.atlasPath : null);
    case 'read': return readSlice(req, inst);
    default: throw codeError('BAD_OP', `Unknown request: ${req.op}`);
  }
}

// Serpent saves the storage document by writing a staging file and renaming
// it over the old one. On Windows that rename fails with EPERM/EBUSY while
// another read of the file is in flight, so retry briefly.
async function withRetry(fn) {
  let lastErr;
  for (let attempt = 0; attempt < 6; attempt++) {
    try { return await fn(); } catch (err) {
      lastErr = err;
      if (/size|limit|INVALID|PERMISSION/i.test(String(err?.message || '') + String(err?.code || ''))) throw err;
      await new Promise((r) => setTimeout(r, 25 * (attempt + 1) * (attempt + 1)));
    }
  }
  throw lastErr;
}

const storageGet = (k) => withRetry(() => withTimeout(api.storage.get(k), 10000, 'storage.get'));
const storageSet = (k, v) => withRetry(() => withTimeout(api.storage.set(k, v), 10000, 'storage.set'));
const storageDelete = (k) => withRetry(() => withTimeout(api.storage.delete(k), 10000, 'storage.delete'));

async function listKeys() {
  const res = await withRetry(() => withTimeout(api.storage.listKeys(), 10000, 'storage.listKeys'));
  return { keys: Array.isArray(res) ? res : (res?.keys || []) };
}

const handled = new Map(); // inst -> last rid answered
const lastSeen = new Map(); // inst -> time a new request arrived
const INSTANCE_IDLE_MS = 60 * 1000;

async function cleanupOnce() {
  if (cleaned) return;
  cleaned = true;
  try {
    const { keys } = await listKeys();
    for (const key of keys) {
      if (!key.startsWith('sp.') || key.startsWith('sp.r.')) await storageDelete(key);
    }
  } catch (err) { log('cleanup failed', err?.message || err); }
}

async function processPending() {
  await cleanupOnce();
  const { keys } = await listKeys();
  const now = Date.now();
  // Forget viewers that went quiet so their keys do not eat the 64 KB budget.
  for (const key of keys) {
    if (!key.startsWith('sp.q.') && !key.startsWith('sp.r.')) continue;
    const inst = key.slice(5);
    if (!lastSeen.has(inst)) lastSeen.set(inst, now);
    if (now - lastSeen.get(inst) > INSTANCE_IDLE_MS) {
      try { await storageDelete(key); } catch { /* ignore */ }
      responseSizes.delete(inst);
      handled.delete(inst);
    }
  }
  for (const key of keys) {
    if (!key.startsWith('sp.q.')) continue;
    const inst = key.slice(5);
    let req = null;
    try { req = await storageGet(key); } catch { req = null; }
    if (req && typeof req === 'object' && 'value' in req && !('op' in req)) req = req.value;
    if (!req || typeof req !== 'object' || !req.rid || handled.get(inst) === req.rid) continue;
    if (inFlight.get(inst) === req.rid) continue;
    lastSeen.set(inst, Date.now());
    inFlight.set(inst, req.rid);
    // Each viewer is served on its own, so a slow request from one view (or a
    // stale one from a closed view) never holds up another.
    const task = serve(inst, req).finally(() => { serving.delete(task); if (inFlight.get(inst) === req.rid) inFlight.delete(inst); });
    serving.add(task);
  }
}

const inFlight = new Map(); // inst -> rid being worked on
const serving = new Set(); // running serve() promises
let writeQueue = Promise.resolve();
function serialWrite(task) {
  const run = writeQueue.then(task, task);
  writeQueue = run.catch(() => {});
  return run;
}

async function serve(inst, req) {
  log('req', req.rid, req.op, req.assetId || req.atlasId || '', req.path ? req.path.split('/').pop() : '', req.offset ?? '');
  let response;
  try {
    response = { rid: req.rid, ok: true, data: await withTimeout(handleRequest(req, inst), 60000, `request ${req.op}`) };
  } catch (err) {
    log('request failed', req.op, err?.message || err);
    response = { rid: req.rid, ok: false, code: err?.code || 'FAILED', error: String(err?.message || err).slice(0, 500) };
  }
  const size = JSON.stringify(response).length + 256;
  responseSizes.set(inst, { size, at: Date.now() });
  await serialWrite(async () => {
    try {
      await storageSet(`sp.r.${inst}`, response);
      handled.set(inst, req.rid);
      log('answered', req.rid, response.ok ? 'ok' : response.code, 'size', size);
    } catch (err) {
      log('response write failed', err?.code || '', err?.message || err);
      responseSizes.set(inst, { size: 256, at: Date.now() });
      await storageSet(`sp.r.${inst}`, { rid: req.rid, ok: false, code: 'STORAGE_FULL', error: 'busy' }).catch(() => {});
    }
  });
  flushTraceSoon();
}

let traceTimer = null;
function flushTraceSoon() {
  if (traceTimer) return;
  traceTimer = setTimeout(() => { traceTimer = null; serialWrite(flushTrace); }, 400);
}

function enqueue(task) {
  const run = queue.then(task, task);
  queue = run.catch(() => {});
  return run;
}

function atlasPageNames(text) {
  const pages = [];
  let expectPage = true;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) { expectPage = true; continue; }
    if (expectPage) {
      if (line.indexOf(':') < 0 || /\.(png|jpe?g|webp)$/i.test(line)) pages.push(line);
      expectPage = false;
    }
  }
  return pages;
}

const BUNDLE_LIMIT = 48 * 1024 * 1024; // base64 characters

// Everything the dialog needs to show one skeleton, read straight from disk.
async function buildBundle(assetId) {
  const t0 = Date.now();
  const set = await resolveSet(assetId);
  if (set.kind !== 'spine' || !set.skeleton?.disk || !set.atlas?.disk) return set.kind === 'spine' ? null : { set };
  const files = {};
  let total = 0;
  const add = async (desc) => {
    const { b64 } = await readDisk(desc.path, desc.revisionId);
    total += b64.length;
    if (total > BUNDLE_LIMIT) throw codeError('TOO_LARGE', 'bundle too large');
    files[`disk:${desc.path}:${desc.revisionId || ''}`] = b64;
    return b64;
  };
  await add(set.skeleton);
  const atlasText = Buffer.from(await add(set.atlas), 'base64').toString('utf8');
  const pages = atlasPageNames(atlasText);
  const texMap = texturesFromDisk(set.atlas.path, pages);
  for (const page of pages) if (texMap[page]) await add(texMap[page]);
  log('bundle', Object.keys(files).length, 'files', total, 'chars', Date.now() - t0, 'ms');
  return { set, texMap, files };
}

function targetAssetId(ctx) {
  const pools = [ctx?.assetIds, ctx?.invocation?.selection?.assetIds];
  for (const p of pools) if (Array.isArray(p) && p.length) return p[0];
  return ctx?.invocation?.viewer?.assetId || null;
}

export async function setup(context) {
  api = context.serpent || context;
  libraryIdHint = context?.libraryId || context?.library?.id || api?.libraryId || null;
  log('context keys', Object.keys(context || {}).join(','));
  libraryRoot().catch(() => {});

  // Do not hold the command open for long reads: Serpent times out command
  // handlers. The UI polls sp.r.<inst> for the answer and nudges again.
  api.commands.register('spine-io', async () => {
    const run = enqueue(processPending)
      .catch((err) => { log('process failed', err?.message || err); flushTraceSoon(); })
      .then(() => Promise.allSettled([...serving]));
    await Promise.race([run, new Promise((r) => setTimeout(r, 1500))]);
    return { ok: true };
  });
  // Every message the UI sends costs a lookup on Serpent's library worker,
  // which is slow while background jobs run. The runtime's own storage access
  // does not, so the runtime watches for requests itself and the UI only has
  // to write the request and read the answer.
  pollTimer = setInterval(() => {
    if (polling || !api) return;
    polling = true;
    enqueue(processPending).catch(() => {}).finally(() => { polling = false; });
  }, 200);
  log('runtime ready', typeof Buffer);

  api.commands.register('open-viewer', async (ctx) => {
    const assetId = targetAssetId(ctx);
    log('open-viewer', assetId || 'none', Object.keys(ctx || {}).join(','));
    flushTraceSoon();
    if (!assetId) {
      api.ui?.notify?.({ level: 'warning', message: 'Select a Spine skeleton (.skel / .json) or atlas first.' })?.catch?.(() => {});
      return { ok: false };
    }
    // The dialog payload travels through Serpent's main process, not the busy
    // library worker, so hand the dialog every file it needs up front.
    let bundle = null;
    try { bundle = await withTimeout(buildBundle(assetId), 30000, 'bundle'); } catch (err) { log('bundle failed', err?.message || err); }
    // openDialog resolves when the dialog closes; do not hold the I/O queue.
    const open = (payload) => api.ui.openDialog({ dialogId: 'spine-dialog', payload });
    Promise.resolve()
      .then(() => open(bundle ? { assetId, bundle } : { assetId }))
      .catch((err) => {
        log('openDialog failed', err?.message || err);
        if (bundle) return open({ assetId }).catch((e) => log('openDialog retry failed', e?.message || e));
      })
      .finally(flushTraceSoon);
    return { ok: true };
  });
}

let pollTimer = null;
let polling = false;

export async function dispose() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
  contentCache.clear();
  contentCacheBytes = 0;
  responseSizes.clear();
  api = null;
}
