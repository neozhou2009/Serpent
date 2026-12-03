# Spine2D Preview — a Serpent plugin

[简体中文](README.zh-CN.md) · English

Select a Spine skeleton in Serpent and watch it play in the inspector panel — no separate window, no export step.

- Spine **3.5 – 4.3**, binary `.skel` and `.json`, multi-page atlases
- Select the `.skel`, `.json` **or** the `.atlas` — the matching files are found in the same folder
- Animation / skin pickers, play / pause, loop, speed, background colour, bone overlay, zoom and pan
- A large preview window for when the inspector is too small

Plugin id `com.serpent.spine2d` · version `2.0.7` · runtime mode `unrestricted` (trusted) · plugin API 1

---

## Contents

1. [Features](#features)
2. [Requirements](#requirements)
3. [Install](#install)
4. [Usage](#usage)
5. [Supported formats and versions](#supported-formats-and-versions)
6. [How it works](#how-it-works)
7. [Known limitations and the inspector height patch](#known-limitations-and-the-inspector-height-patch)
8. [Troubleshooting](#troubleshooting)
9. [Repository layout](#repository-layout)
10. [Development](#development)
11. [Third-party code and licensing](#third-party-code-and-licensing)

---

## Features

| Area | What you get |
| --- | --- |
| Formats | `.skel` (binary), `.json`, `.atlas`, `.atlas.txt`; textures `.png` / `.jpg` / `.webp`, any number of atlas pages |
| Versions | Spine 3.5, 3.6, 3.7, 3.8, 4.0, 4.1, 4.2, 4.3 — detected automatically from the file header |
| Selection | Select the skeleton **or** the atlas. The partner files are located by file name in the same folder (case-insensitive, so `Hero.PNG` vs `hero.png` is fine) |
| Controls | Animation and skin dropdowns, play / pause (<kbd>Space</kbd>), loop toggle, speed, background (checker / dark / gray / light), bone / debug overlay, mouse-wheel zoom, drag to pan, double-click to reset the camera |
| Large window | A 960 × 720 dialog, opened from the inspector button, the viewer toolbar button, or the asset right-click menu |
| Skin choice | When a skeleton has a default skin and other skins with art, the skin that actually carries attachments is picked first |
| Caching | Files are cached on both sides, so re-selecting an asset shows it immediately |
| Resilience | Per-request timeouts, retries on transient storage errors, stale-request handling, and an on-screen message instead of a blank panel when something is missing |

## Requirements

- Serpent **0.3.x** or newer with plugin API 1 (`engines.serpent >=0.1.0 <1.0.0`).
- A desktop environment where Serpent can run an `unrestricted` plugin — see [Install](#install) for why.
- WebGL in Chromium (any machine that runs Serpent has it).
- To see the preview **inline in the inspector**, Serpent needs a small stylesheet patch (see
  [Known limitations](#known-limitations-and-the-inspector-height-patch)). Without it the plugin still works through the large window.

## Install

1. Zip the **contents** of this folder so that `serpent-plugin.json` is at the root of the archive
   (not inside a sub-folder):

   ```bash
   cd plugins/spine2d-preview
   zip -r ../spine2d-preview.zip . -x "tools/*" "README*.md"
   ```

   On Windows (Python is the safest option — PowerShell 5.1's `Compress-Archive` writes backslashes into zip entry names):

   ```powershell
   cd plugins\spine2d-preview
   python -c "import zipfile,os; z=zipfile.ZipFile('../spine2d-preview.zip','w',zipfile.ZIP_DEFLATED); [z.write(os.path.join(d,f), os.path.relpath(os.path.join(d,f)).replace(os.sep,'/')) for d,_,fs in os.walk('entry') for f in fs]; z.write('serpent-plugin.json'); z.write('LICENSE'); z.close()"
   ```

   Installing the folder directly also works.
2. In Serpent open **Settings → Plugins → Advanced install** and choose the zip (or the folder).
3. **Trust and enable the plugin.** It reads skeleton, atlas and texture files from your library, which needs
   `unrestricted` runtime mode; it does not run in safe mode.
4. If you previously installed a 1.x build, uninstall it first.
5. Apply the [inspector height patch](#known-limitations-and-the-inspector-height-patch) if you want the preview inline.

## Usage

- **Inline:** select a `.skel`, `.json` or `.atlas` in the library. The **Spine2D 动画预览** area of the inspector
  loads and plays the animation.
- **Large window:** click the **Spine2D 动画预览** button in the inspector, the **Spine2D 预览** button in the
  viewer toolbar, or right-click an asset → **打开 Spine2D 动画预览**. The window receives all files at once when it
  opens, so it does not depend on the library worker being idle.
- A non-Spine file shows a short "not a Spine file" message — the buttons are offered for every file because
  Serpent's manifest cannot restrict commands by file extension.

| Control | Action |
| --- | --- |
| <kbd>Space</kbd> | Play / pause |
| Mouse wheel | Zoom |
| Drag | Pan |
| Double-click | Reset camera |

## Supported formats and versions

| Spine version | JSON | Binary `.skel` | Runtime |
| --- | --- | --- | --- |
| 3.5 / 3.6 | yes | yes (converted) | bundled 3.6 |
| 3.7 | yes | yes (converted) | bundled 3.7 |
| 3.8 | yes | yes | bundled 3.8 |
| 4.0 | yes | yes | bundled 4.0 |
| 4.1 | yes | yes | bundled 4.1 |
| 4.2 | yes | yes | bundled 4.2 |
| 4.3 | yes | yes | bundled 4.3 |

The official 3.6 / 3.7 runtimes cannot read binary skeletons, so `entry/ui/legacy-binary.js` converts those files
to JSON before loading. The version is read from the file header, and the matching runtime is loaded on demand
(only one runtime is ever loaded for a given file).

## How it works

Serpent runs a plugin in two places that cannot talk to each other directly:

```
 ┌─────────────────────────┐   plugin storage (≤ 64 KB documents)   ┌────────────────────────┐
 │ Trusted runtime         │ <────────────────────────────────────> │ Sandboxed view (iframe)│
 │ entry/main.mjs          │                                         │ entry/ui/viewer.js     │
 │ reads files, no UI      │   command "spine-io" (wake-up signal)   │ WebGL, no file access  │
 └─────────────────────────┘                                         └────────────────────────┘
```

- **The view** (`entry/ui/`) is an iframe with `sandbox="allow-scripts"` and `connect-src 'none'`. It cannot read
  files or open network connections. It renders with the bundled Spine WebGL runtime.
- **The runtime** (`entry/main.mjs`) has file access. It answers requests from the view: `resolve` (which skeleton /
  atlas belong together), `textures` (atlas page → file) and `read` (a slice of a file as base64).
- **The transport** is plugin storage. The view writes a request, the runtime answers in a response key, and file
  data is cut into slices that fit the 64 KB document limit. Requests are served in parallel per view, so a slow
  or abandoned view never blocks another.
- **Disk fast path.** Asset APIs in Serpent run on its library worker, which can be busy for minutes during a large
  reconciliation or index job (`worker.scheduler.stall` in the diagnostic log). After one id → path lookup the runtime
  reads managed assets directly from `<library>/Assets/<relative path>` (found through Serpent's recent-library
  list, validated against the library layout, and confined to the `Assets` folder). Linked folders fall back to the
  asset API.
- **The large window** gets all of the skeleton, atlas and texture bytes in its open payload, which travels through
  Serpent's main process rather than the library worker, so it opens in about a second even under load.
- **Adaptive polling.** The view measures round-trip latency. When Serpent is responsive it polls fast; when the
  worker is backed up it polls slowly and shows "Serpent is running a background task" instead of a blank panel.

## Known limitations and the inspector height patch

### The inspector height problem

Serpent 0.3.x renders inspector plugin views in a flex container (`.plugin-view-host`) declared as
`flex: 1; min-height: 0` inside a column whose height is automatic, with the iframe absolutely positioned inside.
The container therefore collapses to **0 px**, and everything the plugin draws is clipped. Only plugin *dialogs* get a
fixed height. This is a host stylesheet issue; a plugin cannot change it.

**Workaround:** add one rule to Serpent's renderer stylesheet:

```css
.plugin-inspector-views .plugin-view-host { flex: none; height: 380px; min-height: 160px; max-height: 80vh; resize: vertical; }
```

`tools/patch_serpent_css.py` does exactly this inside `resources/app.asar`. It:

- keeps a backup next to the original (`app.asar.orig-<size>`), taken the first time only;
- appends the rule to the renderer stylesheet and updates the asar header and integrity hashes;
- is idempotent (running it twice does nothing the second time);
- can undo itself with `--restore`.

```bash
# quit Serpent first
python tools/patch_serpent_css.py                       # default: D:\mytools\Serpent\resources\app.asar
python tools/patch_serpent_css.py --asar "<path>/resources/app.asar"
python tools/patch_serpent_css.py --restore --asar "<path>/resources/app.asar"
```

Notes:

- The path default is only a convenience for one machine — pass `--asar` with your own install path.
- **An update of Serpent replaces `app.asar`, so re-run the script after updating.**
- Serpent's Electron build must have the asar-integrity fuse disabled for a modified `app.asar` to start (it was at
  the time of writing). If a future build enables it, the patch cannot work and the large window is the way to
  preview.
- This is a modification of an installed application on your own machine. Only do it if you are comfortable with
  that; the plugin works without it through the large window.
- The proper fix is upstream: the same rule in Serpent's own stylesheet.

### Other limitations

- While Serpent's library worker is busy with a long job, **each plugin message can take seconds**. Reading files
  from disk is unaffected; the inline view will still take a while to load the first time, and the large window is
  the fastest path during such jobs.
- The command buttons appear for every file, not only Spine files (manifest limitation).
- Linked (unmanaged) folders cannot use the disk fast path and are read through the asset API, which is slower
  under load.
- Files larger than a few tens of MB are not meant for this transport.

## Troubleshooting

| Symptom | Cause / fix |
| --- | --- |
| `PLUGIN_ARCHIVE_INVALID` on install | `serpent-plugin.json` must be at the **root** of the zip, and every contribution id in it must be unique across commands, inspector, viewerActions, views, dialogs, and so on |
| Plugin installs but the panel is empty | Serpent's inspector gives plugin views 0 px height — apply the [height patch](#known-limitations-and-the-inspector-height-patch), or use the large window |
| "The command contribution is not active" | The plugin instance was reloading (just installed or updated). Wait a moment and try again, or restart Serpent |
| "找不到 .atlas 图集" / missing atlas | No `.atlas` with the same base name is in the skeleton's folder |
| "找不到贴图" / missing texture | The atlas names a page image that is not in the folder (extension and case are matched leniently) |
| Preview takes minutes to appear | Serpent's library worker is busy (reconciliation / indexing). Check the diagnostic log for `worker.scheduler.stall`. Wait for the job, or use the large window |
| Nothing happens when selecting a file | Make sure the plugin is **trusted** and enabled in Settings → Plugins |

**Diagnostics.** The runtime keeps a short trace (requests, timings, errors) and stores it under the plugin's storage
key `sp.d`. Serpent's log (**Main Menu → About → View Diagnostic Logs**) also contains `[spine2d]` lines with request
timings. Please sanitise paths before sharing logs.

## Repository layout

```
plugins/spine2d-preview/
├── serpent-plugin.json        manifest (id, permissions, commands, views, dialog)
├── entry/
│   ├── main.mjs               trusted runtime: file access, request serving, disk fast path, open-viewer command
│   └── ui/
│       ├── index.html         view shell
│       ├── viewer.js          view logic: transport, loading, controls, rendering
│       ├── styles.css         view styles
│       ├── legacy-binary.js   Spine 3.5–3.7 binary → JSON converter
│       └── vendor/            Spine WebGL runtimes 3.6 … 4.3 (third-party, see below)
├── tools/
│   └── patch_serpent_css.py   optional Serpent stylesheet patch for the inspector height
├── LICENSE
├── README.md
└── README.zh-CN.md
```

Manifest permissions: `library.read`, `asset.read`, `content.read`, `storage.read`, `storage.write`,
`ui.inspector`, `ui.dialogs`, `ui.notify`.

## Development

There is no build step — the plugin is plain ES modules and scripts.

1. Edit files under `entry/`.
2. Syntax-check: `node --check entry/main.mjs && node --check entry/ui/viewer.js`.
3. Re-zip (see [Install](#install)) and reinstall through **Settings → Plugins → Advanced install**, then restart
   Serpent (a changed plugin package needs a restart to reload its runtime).
4. Watch the diagnostic log for `[spine2d]` lines.

Things worth knowing when changing the plugin:

- Every contribution id in `serpent-plugin.json` must be unique across all contribution kinds.
- Plugin UI storage values are limited to 64 KB each, and the whole document to 64 KB — keep read slices small and
  leave room for the other keys.
- The invoke-command context only accepts `assetIds`, `folderIds` and `collectionIds`, and `command-result` carries
  no data; that is why the view talks to the runtime through storage.
- Never write extra files into the installed package directory; Serpent verifies the package against its lock.
- Every UI message goes through Serpent's library worker; the runtime's own storage access does not. Prefer the
  runtime polling its storage over extra UI messages.

## Third-party code and licensing

- The plugin's own code is MIT licensed (see `LICENSE`).
- `entry/ui/vendor/spine-webgl-*.js` are the **Spine Runtimes** (spine-ts WebGL builds) by Esoteric Software. They are
  **not** MIT code. They are distributed under the [Spine Runtimes License](https://esotericsoftware.com/spine-runtimes-license):
  you need a valid **Spine Editor license** to use the runtimes in a product, and the license restricts
  redistribution of the runtimes. Please read it before redistributing this plugin or merging it anywhere. If it
  does not suit your situation, replace the files in `entry/ui/vendor/` with runtimes you are licensed to use;
  the plugin only needs the standard `spine` global that those builds export.
- Spine is a trademark of Esoteric Software.
