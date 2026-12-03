/* Spine2D Preview — inline inspector / dialog viewer. */
(function () {
  'use strict';

  var params = new URLSearchParams(window.location.search);
  var contributionId = params.get('contributionId') || '';
  var instanceId = params.get('instanceId') || '';
  var inst = Math.random().toString(36).slice(2, 10).replace(/[^a-z0-9]/g, '0').padEnd(8, '0');

  var $ = function (id) { return document.getElementById(id); };
  var el = {
    app: $('app'), stage: $('stage'), message: $('message'), messageTitle: $('message-title'),
    messageDetail: $('message-detail'), progress: $('progress'), progressBar: $('progress-bar'),
    status: $('status'), anim: $('anim-select'), skin: $('skin-select'), play: $('btn-play'),
    loop: $('btn-loop'), speed: $('speed-select'), bg: $('bg-select'), debug: $('btn-debug'),
    reset: $('btn-reset'), expand: $('btn-expand'),
  };

  // ---------------------------------------------------------------- host bridge

  var seq = 0;
  var pending = new Map();
  var mounted = false;
  var viewType = 'inspector';

  function post(msg) { window.parent.postMessage(msg, '*'); }
  function nextId(p) { seq += 1; return p + '-' + inst + '-' + seq; }

  // How quickly Serpent answers UI messages. Each one waits for Serpent's
  // library worker, which is slow while it runs background jobs.
  var hostLatency = 1000;
  function hostCall(msg, timeoutMs) {
    var sent = Date.now();
    return hostCallRaw(msg, timeoutMs).then(function (res) {
      hostLatency = hostLatency * 0.6 + (Date.now() - sent) * 0.4;
      return res;
    });
  }
  function hostCallRaw(msg, timeoutMs) {
    return new Promise(function (resolve, reject) {
      var requestId = nextId(msg.type === 'plugin-ui.invoke-command' ? 'cmd' : 'stg');
      var timer = setTimeout(function () {
        pending.delete(requestId);
        reject(new Error('Serpent did not answer in time'));
      }, timeoutMs || 30000);
      pending.set(requestId, { resolve: resolve, reject: reject, timer: timer });
      msg.requestId = requestId;
      post(msg);
    });
  }

  // Serpent's storage write can fail transiently on Windows (EPERM while the
  // file is being replaced); retry a few times before giving up.
  async function storageCall(msg) {
    var res;
    for (var attempt = 0; attempt < 6; attempt++) {
      res = await hostCall(Object.assign({}, msg));
      if (res && res.ok) return res;
      await sleep(25 * (attempt + 1) * (attempt + 1));
    }
    return res;
  }
  function storageGet(key) { return storageCall({ type: 'plugin-ui.storage.get', key: key }); }
  function storageSet(key, value) { return storageCall({ type: 'plugin-ui.storage.set', key: key, value: value }); }
  function invoke(commandId, context) {
    return hostCall({ type: 'plugin-ui.invoke-command', commandId: commandId, context: context || {} }, 120000);
  }

  var rid = 0;
  // One request/response round trip with the runtime, see entry/main.mjs.
  async function request(op, payload) {
    rid += 1;
    var myRid = inst + ':' + rid;
    var req = Object.assign({ rid: myRid, op: op }, payload || {});
    var set = await storageSet('sp.q.' + inst, req);
    if (!set || !set.ok) throw codeError((set && set.errorCode) || 'STORAGE', '无法写入插件存储（' + ((set && set.errorCode) || 'error') + '）');
    var started = Date.now();
    // Serpent idle: the command returns once the answer is written, so one
    // read follows. Serpent busy: every message costs seconds, so skip the
    // command and let the runtime's own polling pick the request up.
    var fast = hostLatency < 250;
    var lastNudge = fast ? 0 : Date.now();
    var busyRetries = 0;
    var lastCmdError = '';
    while (Date.now() - started < 75000) {
      if (Date.now() - lastNudge > 4000) {
        lastNudge = Date.now();
        var cmd;
        try { cmd = await invoke('spine-io', {}); } catch (e) { cmd = { ok: false, errorCode: 'NO_ANSWER' }; }
        if (!cmd.ok) {
          var code = cmd.errorCode || 'COMMAND_FAILED';
          lastCmdError = code;
          if (/HANDLER_MISSING|NOT_RUNNING|UNAVAILABLE|TRUST|DISABLED|NOT_ACTIVE/i.test(code)) {
            throw codeError('RUNTIME', code);
          }
        }
      }
      var got = await storageGet('sp.r.' + inst);
      var res = got && got.ok ? got.value : null;
      if (res && res.rid === myRid) {
        if (res.ok) return res.data;
        if (res.code === 'STORAGE_FULL' && busyRetries < 5) {
          busyRetries += 1;
          await storageSet('sp.q.' + inst, Object.assign({}, req, { retry: busyRetries }));

          continue;
        }
        throw codeError(res.code || 'FAILED', (res.code ? res.code + '：' : '') + (res.error || '读取失败'));
      }
      await sleep(fast ? 40 : 250);
    }
    throw codeError('TIMEOUT', '插件运行时没有响应（' + op + (lastCmdError ? '，' + lastCmdError : '') + '）');
  }

  function codeError(code, message) { var e = new Error(message); e.code = code; return e; }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  // ---------------------------------------------------------------- file cache

  var CACHE_LIMIT = 80 * 1024 * 1024;
  var preload = null; // files the dialog was opened with, so nothing has to queue behind Serpent
  var cache = new Map();
  var cacheSize = 0;

  async function fetchBase64(desc, onProgress) {
    var key = (desc.disk ? 'disk:' + desc.path : desc.assetId) + ':' + (desc.revisionId || '');
    if (cache.has(key)) {
      var hit = cache.get(key); cache.delete(key); cache.set(key, hit);
      return hit;
    }
    var parts = [];
    var offset = 0;
    var revisionId = desc.revisionId;
    for (;;) {
      var r = await request('read', desc.disk ? { assetId: desc.assetId, revisionId: revisionId, offset: offset, path: desc.path, disk: true } : { assetId: desc.assetId, revisionId: revisionId, offset: offset });
      parts.push(r.data);
      offset += r.data.length;
      revisionId = r.revisionId || revisionId;
      if (onProgress) onProgress(r.total ? offset / r.total : 1);
      if (r.done || !r.data.length) break;
    }
    var b64 = parts.join('');
    cache.set(key, b64);
    cacheSize += b64.length;
    while (cacheSize > CACHE_LIMIT && cache.size > 1) {
      var first = cache.keys().next().value;
      cacheSize -= cache.get(first).length;
      cache.delete(first);
    }
    return b64;
  }

  function b64ToBytes(b64) {
    var bin = atob(b64);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function bytesToText(bytes) {
    var text = new TextDecoder('utf-8').decode(bytes);
    return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  }

  // ---------------------------------------------------------------- runtimes

  var runtimes = {};
  var RUNTIME_VERSIONS = ['3.6', '3.7', '3.8', '4.0', '4.1', '4.2', '4.3'];

  function runtimeFor(version) {
    var m = /^(\d+)\.(\d+)/.exec(String(version || ''));
    if (!m) return null;
    var major = +m[1], minor = +m[2];
    if (major === 3) return minor <= 6 ? '3.6' : minor === 7 ? '3.7' : '3.8';
    if (major === 4) return minor >= 3 ? '4.3' : '4.' + minor;
    if (major > 4) return '4.3';
    return null;
  }

  function loadRuntime(v) {
    if (runtimes[v]) return runtimes[v];
    runtimes[v] = new Promise(function (resolve, reject) {
      // 3.x builds extend an existing global `spine`; give each a clean slate.
      try { window.spine = undefined; } catch (e) { /* ignore */ }
      var s = document.createElement('script');
      // Serpent resolves plugin UI files by the iframe's query string, so carry it along.
      s.src = './vendor/spine-webgl-' + v + '.js' + window.location.search;
      s.onload = function () {
        var sp = window.spine;
        if (!sp || !sp.Skeleton) { reject(new Error('Spine ' + v + ' 运行时加载失败')); return; }
        resolve(sp);
      };
      s.onerror = function () { delete runtimes[v]; reject(new Error('无法加载 Spine ' + v + ' 运行时')); };
      document.head.appendChild(s);
    });
    return runtimes[v];
  }

  // ---------------------------------------------------------------- UI helpers

  function showMessage(kind, title, detail) {
    el.message.classList.toggle('hidden', kind === 'hidden');
    el.message.classList.toggle('error', kind === 'error');
    el.messageTitle.textContent = title || '';
    el.messageDetail.textContent = detail || '';
    el.progress.classList.toggle('hidden', kind !== 'loading');
    if (kind !== 'loading') el.progressBar.style.width = '0';
  }

  function setProgress(fraction) {
    el.progressBar.style.width = Math.round(Math.max(0, Math.min(1, fraction)) * 100) + '%';
  }

  function setIdle(idle) { el.app.classList.toggle('idle', idle); }

  function fillSelect(select, values, selected) {
    select.textContent = '';
    values.forEach(function (v) {
      var o = document.createElement('option');
      o.value = v; o.textContent = v;
      if (v === selected) o.selected = true;
      select.appendChild(o);
    });
    select.disabled = values.length === 0;
  }

  function fileName(desc) { return desc ? (desc.name || desc.path || '') : ''; }

  // ---------------------------------------------------------------- atlas

  function atlasPages(text) {
    var pages = [];
    var expectPage = true;
    text.split(/\r?\n/).forEach(function (raw) {
      var line = raw.trim();
      if (!line) { expectPage = true; return; }
      if (expectPage) {
        if (line.indexOf(':') < 0 || /\.(png|jpe?g|webp)$/i.test(line)) pages.push(line);
        expectPage = false;
      }
    });
    return pages;
  }

  function atlasIsPma(text) { return /^\s*pma\s*:\s*true/im.test(text); }

  function imageMime(name) {
    var n = String(name).toLowerCase();
    if (/\.jpe?g$/.test(n)) return 'image/jpeg';
    if (/\.webp$/.test(n)) return 'image/webp';
    return 'image/png';
  }

  function loadImage(b64, name) {
    return new Promise(function (resolve, reject) {
      var img = new Image();
      img.onload = function () { resolve(img); };
      img.onerror = function () { reject(new Error('贴图无法解码：' + name)); };
      img.src = 'data:' + imageMime(name) + ';base64,' + b64;
    });
  }

  // ---------------------------------------------------------------- player

  var view = null; // active spine scene
  var settings = { playing: true, loop: true, speed: 1, debug: false, bg: 'checker' };
  var rafId = 0;
  var lastTime = 0;

  function disposeView() {
    if (rafId) cancelAnimationFrame(rafId);
    rafId = 0;
    if (!view) return;
    try { view.textures.forEach(function (t) { t.dispose && t.dispose(); }); } catch (e) { /* ignore */ }
    try { view.renderer.dispose && view.renderer.dispose(); } catch (e) { /* ignore */ }
    try {
      var lose = view.gl && view.gl.getExtension('WEBGL_lose_context');
      if (lose) lose.loseContext();
    } catch (e) { /* ignore */ }
    if (view.canvas && view.canvas.parentNode) view.canvas.parentNode.removeChild(view.canvas);
    view = null;
  }

  function buildView(sp, rv, skeletonData, images, atlasText) {
    disposeView();
    var major = +rv.charAt(0);
    var NS = sp.webgl || sp;
    var canvas = document.createElement('canvas');
    el.stage.insertBefore(canvas, el.stage.firstChild);
    var ctx = new NS.ManagedWebGLRenderingContext(canvas, { alpha: true, premultipliedAlpha: false, antialias: true });
    var gl = ctx.gl;
    var textures = [];
    function textureFor(page) {
      var img = images[page];
      if (!img) throw new Error('缺少贴图页：' + page);
      var t = new NS.GLTexture(ctx, img);
      textures.push(t);
      return t;
    }
    var atlas;
    if (major >= 4) {
      atlas = new sp.TextureAtlas(atlasText);
      atlas.pages.forEach(function (page) { page.setTexture(textureFor(page.name)); });
    } else {
      atlas = new sp.TextureAtlas(atlasText, textureFor);
    }
    var loader = new sp.AtlasAttachmentLoader(atlas);
    var data;
    if (skeletonData.kind === 'binary') {
      data = new sp.SkeletonBinary(loader).readSkeletonData(skeletonData.bytes);
    } else {
      data = new sp.SkeletonJson(loader).readSkeletonData(skeletonData.json);
    }
    var skeleton = new sp.Skeleton(data);
    var state = new sp.AnimationState(new sp.AnimationStateData(data));
    var renderer = new NS.SceneRenderer(canvas, ctx, true);
    var dbg = renderer.skeletonDebugRenderer;
    if (dbg) { dbg.drawRegionAttachments = false; dbg.drawMeshHull = false; dbg.drawMeshTriangles = false; }
    view = {
      sp: sp, NS: NS, rv: rv, major: major, canvas: canvas, gl: gl, ctx: ctx, renderer: renderer,
      textures: textures, data: data, skeleton: skeleton, state: state,
      pma: atlasIsPma(atlasText), physics: !!(sp.Physics && sp.Physics.update !== undefined),
      fit: null, pan: { x: 0, y: 0 }, zoomFactor: 1, width: 0, height: 0,
    };
    return view;
  }

  function updateWorld(v, delta) {
    if (v.physics) {
      if (typeof v.skeleton.update === 'function') v.skeleton.update(delta);
      v.skeleton.updateWorldTransform(v.sp.Physics.update);
    } else {
      v.skeleton.updateWorldTransform();
    }
  }

  function poseOnce(v) {
    if (v.physics) v.skeleton.updateWorldTransform(v.sp.Physics.pose); else v.skeleton.updateWorldTransform();
  }

  // Bounds over the whole current animation, so the camera does not cut it off.
  function measure(v, animName) {
    var sp = v.sp;
    var sk = v.skeleton;
    var off = new sp.Vector2(), size = new sp.Vector2(), temp = [];
    var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    var anim = animName ? v.data.findAnimation(animName) : null;
    var steps = anim && anim.duration > 0 ? 12 : 1;
    var probe = anim ? new sp.AnimationState(new sp.AnimationStateData(v.data)) : null;
    sk.setToSetupPose();
    if (probe) probe.setAnimation(0, anim.name, true);
    for (var i = 0; i < steps; i++) {
      if (probe) {
        sk.setToSetupPose();
        probe.update(i === 0 ? 0 : anim.duration / steps);
        probe.apply(sk);
      }
      poseOnce(v);
      sk.getBounds(off, size, temp);
      if (!isFinite(off.x) || !isFinite(size.x) || size.x <= 0) continue;
      minX = Math.min(minX, off.x); minY = Math.min(minY, off.y);
      maxX = Math.max(maxX, off.x + size.x); maxY = Math.max(maxY, off.y + size.y);
    }
    sk.setToSetupPose();
    if (!isFinite(minX)) return { x: -100, y: 0, w: 200, h: 200 };
    return { x: minX, y: minY, w: Math.max(1, maxX - minX), h: Math.max(1, maxY - minY) };
  }

  function resize(v) {
    var dpr = window.devicePixelRatio || 1;
    var w = Math.max(1, Math.round(el.stage.clientWidth * dpr));
    var h = Math.max(1, Math.round(el.stage.clientHeight * dpr));
    if (v.canvas.width !== w || v.canvas.height !== h) { v.canvas.width = w; v.canvas.height = h; }
    v.width = w; v.height = h;
    v.gl.viewport(0, 0, w, h);
    v.renderer.camera.setViewport(w, h);
  }

  function applyCamera(v) {
    var b = v.fit || { x: -100, y: 0, w: 200, h: 200 };
    var cam = v.renderer.camera;
    var base = Math.max(b.w / (v.width * 0.9), b.h / (v.height * 0.86));
    cam.zoom = base / v.zoomFactor;
    cam.position.x = b.x + b.w / 2 + v.pan.x;
    cam.position.y = b.y + b.h / 2 + v.pan.y;
  }

  var BG_CLEAR = { dark: [0.086, 0.094, 0.11, 1], gray: [0.42, 0.435, 0.463, 1], light: [0.957, 0.961, 0.969, 1], checker: [0, 0, 0, 0] };

  function frame(now) {
    rafId = requestAnimationFrame(frame);
    var v = view;
    if (!v) return;
    var delta = lastTime ? Math.min(0.1, (now - lastTime) / 1000) : 0;
    lastTime = now;
    if (!settings.playing) delta = 0;
    delta *= settings.speed;
    v.state.update(delta);
    v.state.apply(v.skeleton);
    updateWorld(v, delta);
    resize(v);
    applyCamera(v);
    var c = BG_CLEAR[settings.bg] || BG_CLEAR.checker;
    v.gl.clearColor(c[0], c[1], c[2], c[3]);
    v.gl.clear(v.gl.COLOR_BUFFER_BIT);
    v.renderer.begin();
    v.renderer.drawSkeleton(v.skeleton, v.pma);
    if (settings.debug) v.renderer.drawSkeletonDebug(v.skeleton, v.pma);
    v.renderer.end();
    if (settings.playing) updateStatusTime(v);
  }

  var statusBase = '';
  function updateStatusTime(v) {
    var entry = v.state.getCurrent(0);
    if (!entry || !entry.animation) { el.status.textContent = statusBase; return; }
    var d = entry.animation.duration;
    var t = d > 0 ? (entry.trackTime % d) : 0;
    if (!settings.loop && entry.trackTime >= d) t = d;
    el.status.textContent = statusBase + ' · ' + t.toFixed(2) + ' / ' + d.toFixed(2) + 's';
  }

  function playAnimation(name, keepCamera) {
    var v = view;
    if (!v || !name) return;
    v.skeleton.setToSetupPose();
    v.state.clearTracks();
    v.state.setAnimation(0, name, settings.loop);
    if (!keepCamera) { v.fit = measure(v, name); v.pan = { x: 0, y: 0 }; v.zoomFactor = 1; }
    if (!settings.playing) { v.state.update(0); v.state.apply(v.skeleton); updateWorld(v, 0); }
  }

  function setSkin(name) {
    var v = view;
    if (!v || !name) return;
    v.skeleton.setSkinByName(name);
    v.skeleton.setSlotsToSetupPose();
    var cur = v.state.getCurrent(0);
    playAnimation(cur && cur.animation ? cur.animation.name : el.anim.value, false);
  }

  function preferredAnimation(names) {
    var prefs = ['idle', 'stand', 'wait', 'loop', 'animation', 'run', 'walk'];
    for (var i = 0; i < prefs.length; i++) {
      var hit = names.find(function (n) { return n.toLowerCase() === prefs[i]; });
      if (hit) return hit;
    }
    for (var j = 0; j < prefs.length; j++) {
      var part = names.find(function (n) { return n.toLowerCase().indexOf(prefs[j]) >= 0; });
      if (part) return part;
    }
    return names[0] || '';
  }

  function skinAttachmentCount(skin) {
    if (!skin) return 0;
    if (typeof skin.getAttachments === 'function') { try { return skin.getAttachments().length; } catch (e) { /* ignore */ } }
    var n = 0;
    if (skin.attachments) {
      if (Array.isArray(skin.attachments)) skin.attachments.forEach(function (m) { if (m) n += Object.keys(m).length; });
      else n = Object.keys(skin.attachments).length;
    }
    return n;
  }

  function preferredSkin(data) {
    var skins = data.skins || [];
    var def = data.defaultSkin;
    var others = skins.filter(function (s) { return s !== def && s.name !== 'default'; });
    if (!others.length) return def ? def.name : (skins[0] && skins[0].name) || '';
    // The default skin often holds only shared parts (shadow, effects).
    if (!def || skinAttachmentCount(def) < skinAttachmentCount(others[0])) return others[0].name;
    return def.name;
  }

  // ---------------------------------------------------------------- loading

  var current = { assetId: null, token: 0, runtimeOverride: null };

  async function loadAsset(assetId, opts) {
    opts = opts || {};
    var token = ++current.token;
    current.assetId = assetId;
    var alive = function () { return token === current.token; };
    if (!assetId) { disposeView(); setIdle(true); showMessage('info', 'Spine2D 预览', '选中 .skel / .json / .atlas 文件即可预览'); return; }

    try {
      // The first lookup goes through Serpent's library worker, which waits
      // behind background jobs; say so instead of leaving the panel blank.
      var waitTimer = setTimeout(function () {
        if (alive()) { disposeView(); setIdle(true); showMessage('loading', '正在查找文件…', 'Serpent 正在运行后台任务，查询可能需要排队几秒'); }
      }, 1200);
      var set;
      var pre = preload && preload.assetId === assetId ? preload : null;
      try { set = pre && pre.set ? pre.set : await request('resolve', { assetId: assetId }); } finally { clearTimeout(waitTimer); }
      if (!alive()) return;
      if (set.kind === 'not-spine') {
        disposeView(); setIdle(true);
        showMessage('info', '非 Spine 文件', '选中 .skel / .json / .atlas 文件即可在此预览动画');
        return;
      }
      if (set.kind === 'missing-atlas') {
        disposeView(); setIdle(true);
        showMessage('error', '找不到 .atlas 图集', fileName(set.skeleton) + ' 所在文件夹中没有对应的 .atlas 文件');
        return;
      }
      if (set.kind === 'missing-skeleton') {
        disposeView(); setIdle(true);
        showMessage('error', '找不到骨骼文件', fileName(set.atlas) + ' 旁边没有同名的 .skel / .json');
        return;
      }

      setIdle(false);
      if (!view || opts.reload) showMessage('loading', '正在加载…', fileName(set.skeleton));
      var progressPart = function (from, span) { return function (f) { if (alive()) setProgress(from + span * f); }; };

      var skelB64 = await fetchBase64(set.skeleton, progressPart(0, 0.25));
      if (!alive()) return;
      var atlasText = bytesToText(b64ToBytes(await fetchBase64(set.atlas, progressPart(0.25, 0.05))));
      if (!alive()) return;

      var skelBytes = b64ToBytes(skelB64);
      var skeletonData = parseSkeleton(skelBytes, set.skeleton);
      var rv = current.runtimeOverride || runtimeFor(skeletonData.version);
      if (!rv) throw new Error('无法识别的 Spine 版本：' + (skeletonData.version || '未知'));
      if (skeletonData.kind === 'binary' && /^3\.[0-7]$/.test(rv)) {
        // 3.6 / 3.7 runtimes have no binary reader: convert to JSON first.
        var converted = window.SpineLegacyBinary.toJson(skelBytes);
        skeletonData = { kind: 'json', json: converted.json, version: skeletonData.version, converted: true };
      }

      var pages = atlasPages(atlasText);
      if (!pages.length) throw new Error('图集中没有贴图页：' + fileName(set.atlas));
      var texMap = pre && pre.texMap && pages.every(function (p) { return pre.texMap[p]; }) ? pre.texMap : await request('textures', set.atlas.disk ? { atlasId: set.atlas.assetId, pages: pages, atlasPath: set.atlas.path, atlasDisk: true } : { atlasId: set.atlas.assetId, pages: pages });
      if (!alive()) return;
      var missing = pages.filter(function (p) { return !texMap[p]; });
      if (missing.length) throw new Error('找不到贴图：' + missing.join(', '));

      var images = {};
      for (var i = 0; i < pages.length; i++) {
        var span = 0.65 / pages.length;
        var b64 = await fetchBase64(texMap[pages[i]], progressPart(0.3 + span * i, span));
        if (!alive()) return;
        images[pages[i]] = await loadImage(b64, pages[i]);
      }

      var sp = await loadRuntime(rv);
      if (!alive()) return;
      var v = buildView(sp, rv, skeletonData, images, atlasText);

      var animNames = v.data.animations.map(function (a) { return a.name; });
      var skinNames = (v.data.skins || []).map(function (s) { return s.name; });
      var skinName = preferredSkin(v.data);
      fillSelect(el.skin, skinNames, skinName);
      var animName = preferredAnimation(animNames);
      fillSelect(el.anim, animNames, animName);
      if (skinName) { v.skeleton.setSkinByName(skinName); v.skeleton.setSlotsToSetupPose(); }
      if (animName) playAnimation(animName); else { v.fit = measure(v, null); }

      statusBase = 'Spine ' + (skeletonData.version || rv) + (current.runtimeOverride ? ' (运行时 ' + rv + ')' : '')
        + ' · ' + v.data.bones.length + ' 骨骼 · ' + animNames.length + ' 动画';
      el.status.textContent = statusBase;
      showMessage('hidden');
      lastTime = 0;
      if (!rafId) rafId = requestAnimationFrame(frame);
    } catch (err) {
      if (!alive()) return;
      console.error('[spine2d]', err);
      disposeView();
      setIdle(true);
      if (err && err.code === 'RUNTIME') {
        showMessage('error', '插件运行时未启动', '请在 设置 → 插件 中信任并启用 “Spine2D 角色动画预览”（' + err.message + '）');
      } else {
        showMessage('error', '预览失败', (err && err.message) || String(err));
      }
    }
  }

  function parseSkeleton(bytes, desc) {
    var name = String(desc.path || desc.name || '').toLowerCase();
    var firstChar = 0;
    while (firstChar < bytes.length && (bytes[firstChar] <= 32 || bytes[firstChar] === 0xef || bytes[firstChar] === 0xbb || bytes[firstChar] === 0xbf)) firstChar++;
    if (/\.json$/.test(name) || bytes[firstChar] === 0x7b) {
      var json;
      try { json = JSON.parse(bytesToText(bytes)); } catch (e) { throw new Error('JSON 解析失败：' + e.message); }
      if (!json || typeof json !== 'object' || (!json.skeleton && !json.bones)) throw new Error('这不是 Spine 骨骼 JSON 文件');
      return { kind: 'json', json: json, version: (json.skeleton && json.skeleton.spine) || '' };
    }
    var header = window.SpineLegacyBinary.readHeader(bytes);
    if (!header) throw new Error('无法读取 .skel 文件头，文件可能已损坏');
    return { kind: 'binary', bytes: bytes, version: header.version };
  }

  // ---------------------------------------------------------------- controls

  function setPlaying(p) {
    settings.playing = p;
    el.play.textContent = p ? '❚❚' : '▶';
    el.play.title = p ? '暂停 (空格)' : '播放 (空格)';
    lastTime = 0;
  }

  el.play.addEventListener('click', function () { setPlaying(!settings.playing); });
  el.loop.addEventListener('click', function () {
    settings.loop = !settings.loop;
    el.loop.classList.toggle('active', settings.loop);
    var entry = view && view.state.getCurrent(0);
    if (entry) entry.loop = settings.loop;
    if (settings.loop && !settings.playing) setPlaying(true);
  });
  el.speed.addEventListener('change', function () { settings.speed = parseFloat(el.speed.value) || 1; });
  el.anim.addEventListener('change', function () { playAnimation(el.anim.value, false); if (!settings.playing) setPlaying(true); });
  el.skin.addEventListener('change', function () { setSkin(el.skin.value); });
  el.debug.addEventListener('click', function () { settings.debug = !settings.debug; el.debug.classList.toggle('active', settings.debug); });
  el.reset.addEventListener('click', resetCamera);
  el.bg.addEventListener('change', function () { applyBackground(el.bg.value); saveSetting('sp.bg', el.bg.value); });
  el.expand.addEventListener('click', function () {
    if (!current.assetId) return;
    invoke('open-viewer', { assetIds: [current.assetId] }).catch(function () {});
  });

  function resetCamera() { if (view) { view.pan = { x: 0, y: 0 }; view.zoomFactor = 1; } }

  function applyBackground(bg) {
    settings.bg = BG_CLEAR[bg] ? bg : 'checker';
    el.bg.value = settings.bg;
    el.stage.className = el.stage.className.replace(/\bbg-\w+\b/g, '').trim() + ' bg-' + settings.bg;
  }

  function saveSetting(key, value) { storageSet(key, value).catch(function () {}); }

  // Pan / zoom
  var drag = null;
  el.stage.addEventListener('pointerdown', function (e) {
    if (!view || e.button !== 0) return;
    drag = { x: e.clientX, y: e.clientY, pan: { x: view.pan.x, y: view.pan.y } };
    el.stage.setPointerCapture(e.pointerId);
    el.stage.classList.add('dragging');
  });
  el.stage.addEventListener('pointermove', function (e) {
    if (!drag || !view) return;
    var dpr = window.devicePixelRatio || 1;
    var z = view.renderer.camera.zoom;
    view.pan.x = drag.pan.x - (e.clientX - drag.x) * dpr * z;
    view.pan.y = drag.pan.y + (e.clientY - drag.y) * dpr * z;
  });
  function endDrag() { drag = null; el.stage.classList.remove('dragging'); }
  el.stage.addEventListener('pointerup', endDrag);
  el.stage.addEventListener('pointercancel', endDrag);
  el.stage.addEventListener('dblclick', resetCamera);
  el.stage.addEventListener('wheel', function (e) {
    if (!view) return;
    e.preventDefault();
    var factor = Math.exp(-e.deltaY * 0.0015);
    var next = Math.max(0.1, Math.min(20, view.zoomFactor * factor));
    // Zoom around the cursor.
    var rect = el.stage.getBoundingClientRect();
    var dpr = window.devicePixelRatio || 1;
    var cx = (e.clientX - rect.left - rect.width / 2) * dpr;
    var cy = (rect.height / 2 - (e.clientY - rect.top)) * dpr;
    var zBefore = view.renderer.camera.zoom;
    var zAfter = zBefore * view.zoomFactor / next;
    view.pan.x += cx * (zBefore - zAfter);
    view.pan.y += cy * (zBefore - zAfter);
    view.zoomFactor = next;
  }, { passive: false });
  window.addEventListener('keydown', function (e) {
    if (e.code === 'Space' && e.target === document.body) { e.preventDefault(); setPlaying(!settings.playing); }
  });

  // ---------------------------------------------------------------- host messages

  var themeRevision = -1;
  function applyTheme(msg) {
    if (typeof msg.revision === 'number' && msg.revision <= themeRevision) return;
    themeRevision = typeof msg.revision === 'number' ? msg.revision : themeRevision;
    document.documentElement.setAttribute('data-theme', msg.theme === 'light' ? 'light' : 'dark');
    if (msg.tokens && typeof msg.tokens === 'object') {
      var st = document.documentElement.style;
      Object.keys(msg.tokens).forEach(function (k) { st.setProperty(k, msg.tokens[k]); });
    }
  }

  var selectionTimer = 0;
  function onState(state) {
    if (viewType === 'dialog' || !state) return;
    var ids = Array.isArray(state.selectedAssetIds) ? state.selectedAssetIds : [];
    var id = state.primaryAssetId || ids[0] || null;
    if (ids.length > 1 && state.primaryAssetId == null) id = ids[0];
    if (id === current.assetId) return;
    clearTimeout(selectionTimer);
    current.assetId = id;
    selectionTimer = setTimeout(function () { current.runtimeOverride = null; loadAsset(id); }, 120);
  }

  window.addEventListener('message', function (event) {
    if (event.source !== window.parent) return;
    var msg = event.data;
    if (!msg || typeof msg.type !== 'string') return;
    if (msg.requestId && pending.has(msg.requestId)) {
      var p = pending.get(msg.requestId);
      pending.delete(msg.requestId);
      clearTimeout(p.timer);
      p.resolve(msg);
      return;
    }
    switch (msg.type) {
      case 'plugin-ui.theme-changed': applyTheme(msg); break;
      case 'plugin-ui.view-mounted':
        mounted = true;
        viewType = msg.viewType || viewType;
        document.body.classList.toggle('dialog', viewType === 'dialog');
        el.expand.hidden = viewType === 'dialog';
        restoreSettings();
        if (msg.state) onState(msg.state);
        break;
      case 'plugin-ui.view-state-changed': onState(msg.state); break;
      case 'plugin-ui.dialog-payload': {
        viewType = 'dialog';
        document.body.classList.add('dialog');
        el.expand.hidden = true;
        var payload = msg.payload || {};
        var id = payload.assetId || (payload.wrappedPayload && payload.wrappedPayload.assetId) || null;
        var bundle = payload.bundle || (payload.wrappedPayload && payload.wrappedPayload.bundle) || null;
        if (id && bundle && typeof bundle === 'object') {
          preload = { assetId: id, set: bundle.set || null, texMap: bundle.texMap || null };
          var files = bundle.files || {};
          Object.keys(files).forEach(function (k) {
            if (typeof files[k] === 'string' && !cache.has(k)) { cache.set(k, files[k]); cacheSize += files[k].length; }
          });
        }
        if (id) loadAsset(id);
        break;
      }
      case 'plugin-ui.dialog-request-submit':
        post({ type: 'plugin-ui.dialog-complete', contributionId: contributionId, instanceId: instanceId, result: null });
        break;
      case 'plugin-ui.view-unmounted':
        mounted = false;
        disposeView();
        break;
      default: break;
    }
  });

  var restored = false;
  function restoreSettings() {
    if (restored) return;
    restored = true;
    storageGet('sp.bg').then(function (r) { if (r && r.ok && typeof r.value === 'string') applyBackground(r.value); }).catch(function () {});
  }

  // Version override from the console / future UI: window.spinePreview.useRuntime('3.8')
  window.spinePreview = {
    useRuntime: function (v) {
      if (v && RUNTIME_VERSIONS.indexOf(v) < 0) return false;
      current.runtimeOverride = v || null;
      loadAsset(current.assetId, { reload: true });
      return true;
    },
  };

  applyBackground('checker');
  setIdle(true);
  post({ type: 'plugin-ui.ready', contributionId: contributionId, instanceId: instanceId });
})();
