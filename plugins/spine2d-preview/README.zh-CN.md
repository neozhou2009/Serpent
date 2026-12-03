# Spine2D 动画预览 — Serpent 插件

简体中文 · [English](README.md)

在 Serpent 里**选中** Spine 骨骼文件，右侧检查器直接播放动画 —— 不用另开窗口，也不用导出。

- 支持 Spine **3.5 – 4.3**，二进制 `.skel` 和 `.json`，多页图集
- 选中 `.skel`、`.json` **或** `.atlas` 都行，插件会在同一文件夹里找配套文件
- 动画 / 皮肤切换、播放暂停、循环、倍速、背景色、骨骼线、缩放平移
- 检查器太小时可打开大窗预览

插件 id `com.serpent.spine2d` · 版本 `2.0.7` · 运行模式 `unrestricted`（信任）· 插件 API 1

---

## 目录

1. [功能](#功能)
2. [环境要求](#环境要求)
3. [安装](#安装)
4. [使用](#使用)
5. [支持的格式和版本](#支持的格式和版本)
6. [工作原理](#工作原理)
7. [已知限制与检查器高度补丁](#已知限制与检查器高度补丁)
8. [常见问题](#常见问题)
9. [目录结构](#目录结构)
10. [开发](#开发)
11. [第三方代码与许可](#第三方代码与许可)

---

## 功能

| 方面 | 内容 |
| --- | --- |
| 格式 | `.skel`（二进制）、`.json`、`.atlas`、`.atlas.txt`；贴图 `.png` / `.jpg` / `.webp`，图集页数不限 |
| 版本 | Spine 3.5、3.6、3.7、3.8、4.0、4.1、4.2、4.3，按文件头自动识别 |
| 选中方式 | 选骨骼文件**或**图集都可以，按文件名在同一文件夹里找配套文件（不区分大小写） |
| 控制 | 动画和皮肤下拉、播放/暂停（<kbd>空格</kbd>）、循环、倍速、背景（棋盘 / 深色 / 灰色 / 浅色）、骨骼线、滚轮缩放、拖拽平移、双击复位 |
| 大窗 | 960 × 720 对话框，可从检查器按钮、查看器工具栏按钮或资产右键菜单打开 |
| 皮肤选择 | 骨骼同时有默认皮肤和其它皮肤时，优先选真正带有贴图附件的那个 |
| 缓存 | 前后端都有缓存，再次选中同一资产会立刻显示 |
| 容错 | 每个请求有超时、存储瞬时错误会重试、过期请求会丢弃；缺文件时在界面上给出提示而不是空白 |

## 环境要求

- Serpent **0.3.x** 或更新版本，插件 API 1（`engines.serpent >=0.1.0 <1.0.0`）
- Serpent 能运行 `unrestricted` 插件的桌面环境（原因见[安装](#安装)）
- Chromium 的 WebGL（能运行 Serpent 的机器都有）
- 想让预览**直接显示在检查器里**，需要给 Serpent 打一个很小的样式补丁（见[已知限制](#已知限制与检查器高度补丁)）。
  不打补丁时，插件仍可通过大窗预览使用。

## 安装

1. 把本文件夹的**内容**打成 zip，保证 `serpent-plugin.json` 在压缩包**根目录**（不要多包一层文件夹）：

   ```bash
   cd plugins/spine2d-preview
   zip -r ../spine2d-preview.zip . -x "tools/*" "README*.md"
   ```

   Windows 下推荐用 Python（PowerShell 5.1 的 `Compress-Archive` 会把条目名写成反斜杠）：

   ```powershell
   cd plugins\spine2d-preview
   python -c "import zipfile,os; z=zipfile.ZipFile('../spine2d-preview.zip','w',zipfile.ZIP_DEFLATED); [z.write(os.path.join(d,f), os.path.relpath(os.path.join(d,f)).replace(os.sep,'/')) for d,_,fs in os.walk('entry') for f in fs]; z.write('serpent-plugin.json'); z.write('LICENSE'); z.close()"
   ```

   直接安装文件夹也可以。
2. Serpent → **设置 → 插件 → 高级安装**，选择 zip（或文件夹）
3. **信任并启用插件**：插件要读取资源库里的骨骼、图集和贴图，所以需要 `unrestricted` 运行模式，安全模式下不会运行
4. 如果之前装过 1.x，先卸载
5. 想在检查器里直接预览，请再打[检查器高度补丁](#已知限制与检查器高度补丁)

## 使用

- **检查器内预览**：在资源库里选中 `.skel`、`.json` 或 `.atlas`，检查器的 **Spine2D 动画预览** 区域会加载并播放动画
- **大窗预览**：点检查器里的 **Spine2D 动画预览** 按钮、查看器工具栏的 **Spine2D 预览** 按钮，或右键资产 →
  **打开 Spine2D 动画预览**。大窗打开时一次性拿到所有文件，不依赖资源库后台线程是否空闲
- 选了非 Spine 文件会提示“非 Spine 文件”。按钮对所有文件都会出现，因为 Serpent 的插件清单没法按扩展名限制命令

| 操作 | 效果 |
| --- | --- |
| <kbd>空格</kbd> | 播放 / 暂停 |
| 鼠标滚轮 | 缩放 |
| 拖拽 | 平移 |
| 双击 | 复位相机 |

## 支持的格式和版本

| Spine 版本 | JSON | 二进制 `.skel` | 使用的运行时 |
| --- | --- | --- | --- |
| 3.5 / 3.6 | 支持 | 支持（先转换） | 内置 3.6 |
| 3.7 | 支持 | 支持（先转换） | 内置 3.7 |
| 3.8 | 支持 | 支持 | 内置 3.8 |
| 4.0 | 支持 | 支持 | 内置 4.0 |
| 4.1 | 支持 | 支持 | 内置 4.1 |
| 4.2 | 支持 | 支持 | 内置 4.2 |
| 4.3 | 支持 | 支持 | 内置 4.3 |

官方 3.6 / 3.7 运行时读不了二进制骨骼，所以由 `entry/ui/legacy-binary.js` 先转换成 JSON 再加载。
版本号从文件头读取，对应的运行时按需加载（同一个文件只会加载一个运行时）。

## 工作原理

Serpent 把插件拆在两个不能直接通信的位置：

```
 ┌─────────────────────────┐   插件存储（单文档 ≤ 64 KB）   ┌────────────────────────┐
 │ 受信运行时              │ <────────────────────────────> │ 沙箱视图（iframe）     │
 │ entry/main.mjs          │                                │ entry/ui/viewer.js     │
 │ 读文件，没有界面        │   命令 "spine-io"（唤醒信号）  │ WebGL，不能读文件      │
 └─────────────────────────┘                                └────────────────────────┘
```

- **视图**（`entry/ui/`）是 `sandbox="allow-scripts"` 且 `connect-src 'none'` 的 iframe，不能读文件也不能联网，
  用内置的 Spine WebGL 运行时渲染
- **运行时**（`entry/main.mjs`）能读文件，响应视图的请求：`resolve`（哪个骨骼和哪个图集配套）、
  `textures`（图集页 → 文件）、`read`（按片读取文件，base64）
- **传输**走插件存储：视图写请求，运行时把应答写到响应键，文件数据切成不超过 64 KB 文档上限的小片。
  每个视图的请求并行处理，慢的或已关闭的视图不会堵住别的视图
- **磁盘快速通道**：Serpent 的资产 API 跑在资源库后台线程上，大规模对账或索引时可能忙几分钟
  （诊断日志里的 `worker.scheduler.stall`）。运行时只查一次“资产 id → 相对路径”，之后直接从
  `<资源库>/Assets/<相对路径>` 读取托管资产（通过 Serpent 的最近资源库列表定位，校验过资源库结构，
  并限制在 `Assets` 目录内）。链接文件夹则回退到资产 API
- **大窗**在打开参数里一次带上骨骼、图集和贴图的全部字节，这些数据走 Serpent 主进程而不是资源库线程，
  所以即使后台很忙，也大约一秒就能打开
- **自适应轮询**：视图会测量往返延迟。Serpent 响应快时快速轮询；后台线程堵塞时放慢轮询，并提示“Serpent
  正在运行后台任务”，而不是显示空白

## 已知限制与检查器高度补丁

### 检查器高度问题

Serpent 0.3.x 把检查器里的插件视图放在一个 flex 容器（`.plugin-view-host`）里，样式是 `flex: 1; min-height: 0`，
外层是高度自动的纵向容器，iframe 又是绝对定位。结果容器高度塌成 **0 px**，插件画的一切都被裁掉。
只有插件*对话框*有固定高度。这是宿主样式问题，插件自己改不了。

**解决办法**：给 Serpent 的渲染进程样式表加一条规则：

```css
.plugin-inspector-views .plugin-view-host { flex: none; height: 380px; min-height: 160px; max-height: 80vh; resize: vertical; }
```

`tools/patch_serpent_css.py` 会把这条规则写进 `resources/app.asar`。它会：

- 在原文件旁保留备份（`app.asar.orig-<大小>`，只在第一次备份）
- 把规则追加到渲染进程样式表，并更新 asar 头和完整性哈希
- 幂等（重复运行第二次什么都不做）
- 可用 `--restore` 还原

```bash
# 先退出 Serpent
python tools/patch_serpent_css.py                       # 默认路径：D:\mytools\Serpent\resources\app.asar
python tools/patch_serpent_css.py --asar "<路径>/resources/app.asar"
python tools/patch_serpent_css.py --restore --asar "<路径>/resources/app.asar"
```

注意：

- 默认路径只是一台机器上的方便写法，请用 `--asar` 传入你自己的安装路径
- **Serpent 更新会替换 `app.asar`，更新后需要重新运行脚本**
- 修改后的 `app.asar` 能启动，要求 Serpent 的 Electron 构建关闭了 asar 完整性 fuse（撰写时是关闭的）。
  如果以后的版本开启，补丁就无效，只能用大窗预览
- 这是对你本机已安装程序的修改，请自行判断是否接受；不打补丁时插件通过大窗预览也能用
- 根本的解决办法在上游：把同样的规则放进 Serpent 自己的样式表

### 其它限制

- 资源库后台线程在跑长任务时，**每条插件消息可能要等几秒**。磁盘读取不受影响；检查器内预览第一次加载仍会慢，
  这时大窗是最快的方式
- 命令按钮对所有文件都显示，不止 Spine 文件（清单限制）
- 链接（非托管）文件夹用不了磁盘快速通道，只能走资产 API，后台忙时更慢
- 这套传输不适合几十 MB 以上的大文件

## 常见问题

| 现象 | 原因 / 处理 |
| --- | --- |
| 安装时报 `PLUGIN_ARCHIVE_INVALID` | `serpent-plugin.json` 必须在 zip **根目录**，且其中所有贡献点 id（命令、检查器、查看器动作、视图、对话框等）必须全局唯一 |
| 装好了但面板是空的 | Serpent 给检查器里的插件视图 0 px 高度 —— 打[高度补丁](#已知限制与检查器高度补丁)，或用大窗 |
| “The command contribution is not active” | 插件实例正在重载（刚安装或更新），稍等再试，或重启 Serpent |
| “找不到 .atlas 图集” | 骨骼所在文件夹里没有同名的 `.atlas` |
| “找不到贴图” | 图集里写的贴图页不在文件夹里（扩展名和大小写会宽松匹配） |
| 预览要等好几分钟 | Serpent 资源库后台线程忙（对账 / 索引）。看诊断日志里的 `worker.scheduler.stall`，等任务结束，或用大窗 |
| 选中文件没反应 | 确认插件已在 设置 → 插件 里**信任**并启用 |

**诊断**：运行时会保留一段简短跟踪（请求、耗时、错误），存在插件存储键 `sp.d` 下。Serpent 的日志
（**主菜单 → 关于 → 查看诊断日志**）里也有带请求耗时的 `[spine2d]` 行。分享日志前请先去掉路径信息。

## 目录结构

```
plugins/spine2d-preview/
├── serpent-plugin.json        插件清单（id、权限、命令、视图、对话框）
├── entry/
│   ├── main.mjs               受信运行时：文件访问、请求处理、磁盘快速通道、open-viewer 命令
│   └── ui/
│       ├── index.html         视图外壳
│       ├── viewer.js          视图逻辑：传输、加载、控制、渲染
│       ├── styles.css         视图样式
│       ├── legacy-binary.js   Spine 3.5–3.7 二进制 → JSON 转换器
│       └── vendor/            Spine WebGL 运行时 3.6 … 4.3（第三方，见下）
├── tools/
│   └── patch_serpent_css.py   可选的 Serpent 样式补丁（检查器高度）
├── LICENSE
├── README.md
└── README.zh-CN.md
```

清单权限：`library.read`、`asset.read`、`content.read`、`storage.read`、`storage.write`、
`ui.inspector`、`ui.dialogs`、`ui.notify`。

## 开发

没有构建步骤 —— 插件就是普通的 ES 模块和脚本。

1. 修改 `entry/` 下的文件
2. 语法检查：`node --check entry/main.mjs && node --check entry/ui/viewer.js`
3. 重新打 zip（见[安装](#安装)），通过 **设置 → 插件 → 高级安装** 重装，再重启 Serpent（插件包变了需要重启才会重载运行时）
4. 在诊断日志里看 `[spine2d]` 行

改插件时要注意：

- `serpent-plugin.json` 里所有贡献点的 id 必须跨类型唯一
- 插件 UI 存储的单个值上限 64 KB，整个文档也是 64 KB —— 读取分片要小，并给其它键留出空间
- invoke-command 的上下文只接受 `assetIds`、`folderIds`、`collectionIds`，`command-result` 不带数据，
  所以视图和运行时之间只能走存储
- 不要往已安装的插件包目录里写额外文件，Serpent 会按锁文件校验包
- 每条 UI 消息都要经过 Serpent 的资源库后台线程，而运行时自己访问存储不用。优先让运行时轮询存储，少发 UI 消息

## 第三方代码与许可

- 插件自身代码使用 MIT 许可（见 `LICENSE`）
- `entry/ui/vendor/spine-webgl-*.js` 是 Esoteric Software 的 **Spine Runtimes**（spine-ts WebGL 构建），
  **不是** MIT 代码，适用 [Spine Runtimes License](https://esotericsoftware.com/spine-runtimes-license)：
  在产品中使用运行时需要有效的 **Spine Editor 许可**，并且该许可限制运行时的再分发。再分发本插件或把它合并到别处之前请先阅读。
  如果不适合你的情况，请把 `entry/ui/vendor/` 里的文件换成你有权使用的运行时，
  插件只需要这些构建导出的标准 `spine` 全局对象
- Spine 是 Esoteric Software 的商标
