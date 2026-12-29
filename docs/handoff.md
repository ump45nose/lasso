# Lasso 0.8.6：迁移与续做清单

2026-11-24 依据 `main`（`788eb1e`）的源码与提交更新：版本 0.8.6；本地 CLI 目标（Codex / Pi）与受控脚本已在 `a1a1a77` 下线；发布改为手动上传附件。验收证据表仍沿用 2026-11-06 对 `7614b0c` 的核对，此后的提交没有补打包版验收记录。

## 已确定的产品方向

个人自用，解决开发时切去网页处理查询、文本处理、个人信息总结等轻任务的中断。正式开发继续在 Codex；本工具复用网站与显式配置的 API，不另建执行引擎。2026-11-05 的 [系统工具集计划](plans/system-suite-and-nook-bridge.md) 把范围扩展为常驻 macOS 交互壳，收编便签、Finder 动作和窗口分屏并与 Nook 联动；截图贴图同期按 PixPin 式套件扩展（`5b832df`）。

- 选区附近出现只含预设的动作条，执行后小窗也跟随选区避让定位。目标放在预设设置或入口二级菜单。目标为 API 的文本预设不开小窗，在动作条旁展开流式结果卡片。
- 「问 AI」是普通预设，可配置先编辑或直接发送。网页先编辑直接进入网页输入框，不加本地文字中转层；长文本完整插入，不塞 URL、不截断。
- 默认新对话；旧任务后台继续。一个小窗、顶部标签优先，溢出显示 +N（进入 ⌘K 任务列表）；多窗口留后续。退出不恢复任务列表，不保存完整聊天副本。
- 应用专属提示词按 bundle ID，只对本次明确划词来源注入一次：“应用背景 → 预设展开内容”。无选区、剪贴板图片、截图及其 OCR 文字和后续追问均不注入。网站级匹配留后续。
- 对话目标为 ChatGPT / Gemini / API（`a1a1a77` 起，本地 CLI 目标 Codex / Pi 已下线）。API 目标是本地原生多轮图文流式对话页（`src/renderer/ApiChat.tsx`），也用于预设里显式选择的文本卡片与生图；不从网页静默切换到 API。
- AI 任务首批单图，不做多图。失败保留图片及待提交内容，不自动降级为 OCR、丢图发送或重复提交。
- 视觉以 [界面规则](design/ui-rules.md) 和 `docs/design/v2/` 为准（象牙底、陶土 `#D97757`、衬线体）；[最初原型](design/index.html) 只作历史参考。
- 可配置的全局动作默认不绑定，不使用 Raycast 的 Option+Space。例外：常驻套件自带默认键位（`src/main/settings.ts` 的 `DEFAULT_SUITE_SHORTCUTS`）：剪贴板 ⌥V、翻译 ⌥T、便签 ⌥N、Finder 面板 ⌃⌥F，分屏 ⌃⌥←/→/↑/↓/↵ 与 ⌘⌃⌥←/→（沿用 Rectangle）。`a1a1a77` 起这些键位都可以在设置里修改或清空，清空后保持为空。
- 软件优先复用免费、成熟的开源能力。完整截图必须包含内部区域自动识别与图片上直接拖选局部文字；只输出 OCR 文本面板不满足要求。
- 闲置休眠默认 30 分钟（1—1440 分钟或关闭），网页任务、待命页和截图编辑器共用，取代固定 10 分钟（`7b01900`）。截图历史默认开启（50 条 / 30 天 / 512 MB）、贴图默认启动时恢复，与截图方案 S4 第 5 条（默认不持久化历史、贴图只保留本次运行）不同。

## 当前进度与证据

「已接入」只说明代码在主干。旧条目的证据来自 0.2.x—0.3.2 的记录，原样保留，但相关代码此后仍有改动，不自动代表 0.8.6。新条目没有提交或计划文档记录打包版验收；`test(ui)` 提交只扩展 `ui:shots` 夹具覆盖，结果在不入库的 `outputs/`，不能替代真实界面验收。

| 能力 | 当前实现 | 已有证据 / 剩余缺口 |
| --- | --- | --- |
| 阶段 0—2：窗口、划词、预设 | 已接入 | 用户确认动作条；真实 ChatGPT 14,208 字符完整填入、单次发送成功。Codex/Chrome/钉钉/微信尚未逐项完成最终验收。 |
| 阶段 3：标签、后台、回收 | 已接入；阈值改为可配置 | 并发任务、草稿保护、窄/宽窗口标签已验证；Gemini 真实闲置 10 分钟释放→原链接恢复通过（当时为固定阈值）。ChatGPT 完整成功链路未通过最终验收，历史读取曾返回 403。 |
| 阶段 4：Codex / Pi 图形聊天 | 已下线（`a1a1a77`） | `src/main/agents/` 已删除，由 API 原生对话取代。原有验收证据只适用于历史版本。 |
| API 原生对话与 ⌘K 临时换目标 | 已接入（`a1a1a77`），未在打包版验收 | 多轮图文流式、切换连接与模型、停止生成、清空上下文；⌘K 面板按 Tab 临时换目标。只有 `ui:shots` 夹具截图。 |
| 应用背景 | 已接入 | 来源匹配及无选区/图片/追问排除有定向证据。新机器需复核实际来源 bundle ID。 |
| 阶段 5：Gemini 与单图 | 已接入 | Gemini 登录及重启保持、真实上传发送识图通过；Codex 真实识图通过（CLI 已下线）。ChatGPT 图片完整成功链路仍待补验。 |
| 阶段 6：安装及资源 | 固定身份签名、进程清理已接入 | 固定证书更新前后划词 active 有实际记录；退出清理有证据。新机器的 Finder 启动、授权和退出需重新验收。 |
| 启动/动效打磨 | 已接入；`7b01900` 起只为上次网页目标留一份待命页（原为每站一份） | CLI 模型读取分离（CLI 已下线）、增量消息、窗口及设置过渡。已有实际预热与界面记录；用户此前仍反馈慢，未取得新的端到端延迟验收结论。 |
| 预设模型/思考强度 | 已接入；ChatGPT 菜单问题修复在源码中 | 双站真实菜单读取和编辑模式曾通过；用户确认“6 即时”可运行。随后报告菜单反复开合，0.2.6 将轮询改为只读、合并菜单操作。延迟菜单场景中应用配置→实际填入→核对仅开/关各一次，已符合时零展开；真实页面观感仍未确认。`7b01900` 又改了选择器打开和滑杆步进，未验收。 |
| UI 重构与动效（v2） | 已接入 | [前端重构](plans/frontend-refactor.md)、[动效与截图](plans/motion-and-capture.md) 记录了 dist 副本加独立数据目录的实测（布局、⌘K 菜单项、动作条、夹具下的编辑器与贴图）；真实按键、登录投递与真实截图链路未实测。 |
| 截图 S1 | 0.3.2 实测通过；微信豁免。`129ee11` 起取图与选区改为 ScreenCaptureKit + AppKit 原生实现 | Chrome 正文默认约 894×347 点，裁图 1788×693 像素并进入图片预设；浅灰评论头可独立命中。钉钉灰/蓝气泡默认约 127×43 / 135×41 点，实际复制→图片入口得到 270×82 像素蓝气泡。滚轮层级、1 点抖动保持及单击定稿已复验；微信窗口 sharingState=0，用户决定跳过。新实现未重测；负坐标、混合缩放及拒绝权限的矩阵留 S4。 |
| 截图 S2—S3 | 已接入（`426f243` 起） | 方案第 3 节的标注与隐私工具齐全，编辑后清空文字层并按合成图重识别，与遮挡相交的整行剔除；未复制 eSearch 代码。贴图可选字、穿透、原窗口再编辑；剪贴板图片可进编辑器。只有计划里的夹具实测和 [编辑器性能计划](plans/editor-performance-and-pin.md) 的 build 与 `ui:shots` 记录。 |
| 截图 S4 | 部分 | 资源释放与编辑器闲置休眠已接入；方案第 7 节集中验收与硬件矩阵未做。 |
| 截图扩展（0.6 起，含 `5b832df` 合入的 PixPin 式套件） | 已接入，未在打包版验收 | 五种截图方式、尺寸预设、延时、重截上次区域；纵横滚动拼接；条码；翻译/表格/公式（外部视觉服务）；五种导出格式与装饰；截图历史；分组多内容贴图。 |
| 录屏 | 已接入，未在打包版验收 | 区域/窗口/全屏，系统声音与麦克风、摄像头、按键与点击提示，关键帧回看，MP4/GIF/WebP，异常退出可恢复。夹具只用合成帧。 |
| 生图 | 已接入，未在打包版验收 | ChatGPT/Gemini 网页或 Images API，参考图与版本历史；Finder 服务「使用 Lasso 生图」。 |
| 配置同步 | 已接入，未对真实服务验收 | 配置包导出/导入，飞牛 WebDAV 推拉与冲突提示。 |
| 常驻套件 | 已接入，未在打包版验收（`449f581`、`1b966c6`） | 刘海岛、四边光效、Nook 通知桥、EdgeNotes、Finder 面板、分屏、快速 API 卡片。计划写「完成」但无验收记录，范围差距见计划状态行；Nook 侧在另一仓库，未核对。 |
| 设置与系统 | 已接入，未在打包版验收 | 设置二级分类、登录时启动（默认关）、跟随系统主题、启动时查新版本（默认开，只提示）、`--background` 启动。 |
| 开源与 CI | MIT；GitHub Actions | `f371754` 起 macOS 打包只能手动触发：产出 arm64 / x64 临时签名的 ZIP、DMG，以及交付包与 SHA-256（均未公证），作为构建产物上传，不再推标签自动发布。Release 附件手动上传，v0.8.6 上是 `delivery-arm64.zip`、`.sha256` 和演示视频。交付包由随包 `install.sh` 用本机 `Lasso Local Development` 身份重签后安装。Linux 跑类型检查、UI 规则和 JS 构建。运行结果未核对，Intel 包未经实机运行。 |

## 下一步先做什么

### P0：打包版验收

1. **ChatGPT 菜单反复开关**：运行已有模型＋深度预设，观察配置、填入和发送前核对的整个流程。应不在轮询中反复点击；已匹配时不展开；外部改变配置应拦住发送。冷启动的档位发现应留在隐藏页。若仍闪动，记录原生菜单的实际状态转换，修正 `web-profile.ts`，不要重新引入可见遍历。
2. **截图**：按 [截图方案第 7 节](screenshot-implementation-plan.md#7-集中验收清单) 逐项检查，补负坐标、混合缩放、热插拔和拒绝屏幕录制权限，S1 结论在新实现上重测；按 [编辑器性能与贴图](plans/editor-performance-and-pin.md) 手测拖动跟手、剪贴板、⌘W 和贴图内编辑。
3. **常驻套件**：按 [系统工具集计划](plans/system-suite-and-nook-bridge.md) 第一、二批的验收标准检查。⌃⌥ 键若已被 Rectangle 等占用，注册失败不会提示（代码静默忽略）。
4. **录屏、滚动截图、生图、WebDAV、历史与贴图工作区**：没有计划文档，按 AGENTS.md 在打包版手测。
5. **2026-11-06 清理轮**（只经过类型检查和构建）：
   - Finder 面板：现在在 Finder 查询返回后才显示，检查 ⌃⌥F 后能否取得焦点并带出当前目录和选中项。
   - 窗口录屏：被录窗口关闭、最小化或切到其他桌面时应停止。
   - 忽略应用：快捷键和截图候选两个范围的规则仍生效；文件名里的 `{app}` 取前台应用。
   - ⌘W：截图编辑器、贴图、录屏面板都能关闭；录屏面板不再响应 ⌘⇧W。
   - 界面复用：编辑器经「图片预设」出图（「用于生图」已删）；标注撤销/重做；刘海岛的 25m 专注按钮。
   - 录屏面板和托盘的实时状态、贴图工作区与悬浮工具栏。
   - 翻译：去掉 `sourceText`/`translatedText` 两个请求字段后，仍应拿到完整译文。
   - CaptureManager 拆分（候选检测、录屏取图两个模块，行为应不变）：区域截图时窗口、AX 元素和颜色/边缘高亮跟随指针，区域/窗口/矩形模式来回切换，内联编辑后清除选区能重新选，重截上次区域和尺寸预设，取消后立即重开没有残留高亮，从选区开始滚动截图；区域、窗口、全屏录屏的开始与停止，录制中关闭被录窗口提示「录制窗口已关闭」，选区阶段从面板或托盘取消，截图与录屏互斥提示，选区阶段退出 Lasso。

### P1：补完原路径集中验收

- 四应用划词；长文本；先编辑不发送、直接发送不重复；应用背景不误注入；真实选区下动作条边距的鼠标穿透。
- 两网站单图及上传失败重试；ChatGPT 真实完成→后台闲置→释放→原链接恢复，不重复提交。
- Finder 启动、关闭/退出与资源释放；只结束本应用自己启动的工具进程。
- 焦点在网页内的 ⌘K、导入字体后重启、减少动态效果、启动及唤起延迟；不要只凭存在 CSS transition 判定体验完成。

### P2：计划内未实现的范围

- 系统工具集计划中代码未见的部分，见该计划状态行。
- Claude 网页、网站级提示词、多窗口、语音、Live2D、论坛入口和更多 bot 仍是后续路线。

## 架构与资源所有权

| 位置（`src/main/`） | 责任 |
| --- | --- |
| `index.ts` | 启动装配、小窗/托盘/菜单、权限与远程页安全、设置与预设持久化、预设路由（网页/API/生图）、主窗口 IPC；不持有任务状态。 |
| `action-shortcuts.ts`、`recording-panel.ts`、`capture-library.ts` | 由 `4566db7` 从 index 拆出：可配置全局快捷键；录制面板与托盘子菜单；截图历史与贴图工作区 IPC。 |
| `ipc.ts`、`files.ts` | 本地窗口加固（`sealLocal`：禁止开新窗口和导航）、⌘W 关闭本窗口而不走应用菜单（`closeOnCommandW`）、发送方主框架校验（`fromMainFrame`）与 `{ error }` 结果包装（`result`）；持久化文件统一先写 `.tmp` 再改名（`writeFileAtomic`，0600）。 |
| `tasks.ts`、`task-policy.ts` | TaskManager 唯一管理任务、待命页、标签投影、网页资源、待提交输入、回收及恢复。 |
| `adapters/` | 网站选择器、完整填入、附件、单次发送、模型/深度选择与状态识别。网站变化在这里修。 |
| `selection.ts`、`action-bar.ts` | selection-hook、冻结选区及来源、忽略应用、录屏的按键/点击事件；动作条、··· 菜单与快速 API 卡片。 |
| `native-ax.ts` | `capture-ax.node` 的唯一加载点与类型：AX 命中查询、窗口列表（带 bundle id，供忽略应用过滤）、录屏用的单窗口在屏检查、前台应用，以及刘海岛的分屏、光效、Nook 桥与刘海几何。前台应用和 bundle id 都在进程内读取，不再调用 osascript。 |
| `images.ts`、`presets.ts`、`settings.ts` | 待处理图片；预设与设置的读写、校验、迁移（读取时丢弃旧版 `scriptActions` 字段）。 |
| `media-service.ts`、`media-window.ts` | 生图请求、凭据、结果与版本，生图窗口；也给快速卡片提供流式调用。 |
| `sync-webdav.ts` | 配置包导出/导入、WebDAV 推拉与冲突判定；密码另存。 |
| `island.ts`、`island-window.ts`、`island-notes.ts`、`island-finder.ts` | 刘海岛窗口：番茄钟与提醒、四边光效、Nook 通知桥、分屏和固定 ⌃⌥ 快捷键；持有 EdgeNotes 抽屉与 Finder 面板两个子模块，三个表面用 `createIslandWindow` 建窗并共用一个来源校验。Finder 面板打开时异步查询 Finder 当前目录与选中项，查询返回后再显示。贴顶靠 `enableLargerThanScreen`，原生层只补 Stationary / IgnoresCycle。 |
| `capture/index.ts` | CaptureManager：截图会话、原生取图、编辑窗口与闲置休眠、滚动截图；持有 `pins`、`history` 和下一行的两个模块。取消释放图片与 worker，不处理 AI 任务。 |
| `capture/candidate-detection.ts`、`recording-capture.ts` | 由 `86f0e3f`、`4aa74bf` 从 CaptureManager 拆出：选区候选（窗口、悬停时指针下的 AX 元素与颜色区域、worker 算出的边缘），只经 `state`/`bounds` 回调读会话；录屏取图端（在原生选区层选显示器/窗口/区域、逐帧取图），CaptureManager 的四个录屏方法只做转发。 |
| `capture/native.ts`、`candidates.ts`、`regions-worker.ts`、`region-store.ts`、`efficiency-control.ts`、`scroll-*.ts` | 原生取图加载；候选排序；边缘、颜色与滚动拼接在 worker；记住的区域与尺寸预设；延时与重截。 |
| `capture/editor-services.ts` | 截图编辑和贴图编辑共用的 OCR、智能识别、文字复制/发送与 OCR 失效（`3e0b60e`）。 |
| `capture/ocr.ts`、`intelligence.ts` | Vision 文字与条码；翻译/表格/公式调用外部视觉服务。 |
| `capture/output.ts` | 编码、装饰、命名，以及编辑器与贴图共用的复制/保存交付（`c1db9a9`）；录屏产物保存。 |
| `capture/pins.ts`、`floating-bar.ts`、`document.ts`、`history-store.ts`、`local-images.ts` | 贴图窗口与分组工作区、悬浮工具栏、贴图文档；截图历史；打开本地图片与受保护副本。 |
| `capture/recording.ts`、`recording-media.ts` | 录屏会话、可恢复会话与编码。 |
| `idle-sleep.ts`、`motion.ts`、`position.ts`、`window-presence.ts`、`fonts.ts`、`app-icons.ts` | 闲置计时、显隐动效、定位、Dock 策略、字体协议、应用图标。 |
| `native/`（仓库根） | 六个原生模块，`scripts/build-capture.mjs` 编译：ScreenCaptureKit 取图与选区层；窗口/AX、分屏、刘海几何与常驻窗口行为、光效、Nook 通知；Vision；音视频采集；Finder 服务；应用图标。 |
| `src/renderer/`、`src/preload/` | 单一渲染入口按 `?surface=` 区分十类窗口，各有 preload 与校验来源的窄 IPC；事件订阅和贴图工作区调用共用 `src/preload/bridge.ts`。远程网站没有 Node 或本地 preload。 |

网页任务过了闲置阈值，且已完成、无草稿/附件/待确认、可恢复、不是临时对话，才回收；释放前用临时隐藏页核对历史与最新回答，失败保留原页；恢复不重发。生成中、待确认、草稿与未知状态均保留。退出不持久化本次任务列表。截图编辑器闲置时写入 `capture-sleep/` 后释放窗口；贴图和历史各自持久化，不套用任务回收规则。

## 命令

`build`、`ui:shots`、`package` 的用途见 AGENTS.md；仓库没有单元测试脚本。`npm start` 与安装版共用数据目录，不要同时运行。

- `ui:shots` 用独立数据目录、内存剪贴板和夹具 preload 驱动界面，只证明夹具状态。它会打开很多真实窗口并抢占焦点数分钟：用户正在使用本机时不在当前桌面运行，改到远程 MacPro（`ssh yuwk@100.127.184.6`，Apple M1 Pro），把工作树复制到临时目录（不带 `node_modules`、`dist`、`outputs`、`release`），`npm ci` 后运行，再把截图拷回查看。
  - 该机 npm 11 默认拦截依赖安装脚本，需 `npm install-scripts approve selection-hook canvas esbuild fsevents` 后 `npm rebuild`。SSH 启动的进程，隐私权限记在 sshd 名下；要在图形会话里运行，用 `launchctl bootstrap gui/$(id -u)` 提交任务，并把 `ProcessType` 设为 `Interactive`（不设会被限速 CPU）。当前主显示器是 1920×1080 的外接或虚拟屏，不是带刘海的内建屏。
  - 2026-11-06 实测：该机 Electron 45 的渲染进程一直卡在 V8 初始化，连 `data:` 页面都加载不出，SSH 和图形会话启动都一样，`ui:shots` 起不来。再用前先排查这台机器的状态。

## 新 Mac 迁移步骤

### 1. 克隆并构建

```sh
gh repo clone ump45nose/lasso
cd lasso
npm ci
npm run signing:setup
npm run package
open release/Lasso-darwin-$(node -p process.arch)
```

- 先安装 Node.js 22.12+ 与 Xcode Command Line Tools（`xcode-select --install`），系统需 macOS 14.2+。`npm ci` 使用锁文件恢复依赖；不要复制旧机的 `node_modules` 或已编译 `.node`。
- `scripts/build-capture.mjs` 根据当前 Node 安装前缀查找头文件，再查 Homebrew；自定义环境可用 `NODE_INCLUDE_DIR=/path/to/include/node npm run package`。不自动下载或替换系统工具。
- 构建按本机架构。本机验收过的只有 arm64。
- 签名私钥只在本机钥匙串，现有脚本创建不可导出的本机开发身份。新 Mac 首次创建自己的证书；同名证书不代表旧身份，不复制旧机授权记录。后续本机更新继续复用该证书，缺失就停止打包，不降级 ad-hoc。`npm run package -- --release` 是 CI 用的临时签名。

#### Mac 直装版（Apple 芯片，0.8.7 起）

- 登录 MacPro 的桌面会话，使用钥匙串里的 `Lasso Direct Distribution`，和双机安装时各自的开发身份分开。首次初始化用 `npm run signing:direct`。遗失证书时停发并评估权限迁移，不要用新证书冒充原身份。GitHub 上的临时签名构建不用于公开直装。
- 切到与双机交付任务相同的干净提交。用 `npm run dmg:direct -- --app "/交付目录/Lasso.app"` 复制并签名，交付目录取自 `macauto delivery status 任务编号` 的 `bundle`。本地从头构建可用 `npm run package:direct`。在独立 Mac 上检查真实下载、首次启动、按需授权、退出后覆盖安装、数据和权限，再核对脚本版正常。
- 双机启动通过后，执行 `npm run stage:direct -- 任务编号`。它核对同版源码、发布身份及 `outputs/direct-release/` 的镜像，将同版 DMG 和校验文件上传至 GitHub 草稿，不替换冲突附件。再按原流程 `macauto delivery accept 任务编号 --checks "实际检查结果"`，正式发布会在同一草稿补上双机 ZIP 和校验文件。如需立即发布，给 accept 加 `--publish-now`。重打同版时给打包与暂存命令传相同的 `--output 产物目录`。先暂存再验收，避免定时发布抢先公开只有 ZIP 的版本。

### 2. 安装与账号

将 `.app` 放到 `~/Applications/Lasso.app`，从 Finder 启动。首次授权辅助功能（划词、分屏和快速卡片替换原文都依赖它），在「设置 → 划词与动作条」确认划词状态，再实际拖选一段文字；开关亮起不能替代实际划词验证。截图和录屏另需屏幕录制授权，录屏的麦克风、摄像头按需授权，并在解锁桌面测试。

ChatGPT / Gemini 分别在小窗登录。API 连接（接口地址、Key、模型）在「设置 → 模型与 API 连接」重新填写；生图和智能识别服务的 Key 同样需要在新机重新填写。

### 3. 只迁移需要的本地配置

数据目录固定为 `~/Library/Application Support/mac-ai-prompt/`。先退出两端 Lasso：

- 配置包：「设置 → 快捷键与同步」导出后在新机导入，或两端启用同一 WebDAV。包内只有白名单内的偏好、快捷键和预设，不含凭据、保存目录和导入字体。
- `presets.json` / `settings.json`：也可私下复制。`settings.json` 含应用背景和保存目录；复制前保留新机器原文件，复制后在界面检查目录和快捷键冲突。
- `capture-history/`、`pins-workspace/`、`generated-media/` 的结果和 `~/Documents/LassoNotes` 是个人内容，按需私下复制；跨机读取未验证。
- **不迁移到 Git**：网站登录分区/Cookies、本机钥匙串、签名密钥、safeStorage 加密的服务凭据与 WebDAV 密码（依赖本机钥匙串，推断换机需重填）、`input-images/`、`recording-sessions/`、临时探针和运行日志。网站在新机重新登录。
- 本应用不保存完整聊天副本，也不在重启后恢复任务列表；会话记录保留在各网站自己那里。

保持 bundle ID `local.mac-ai-prompt`、userData 路径和可配置动作默认不绑定；更新安装前保留旧 `.app`，不要删除用户数据。迁移完成并实际验证前，不清理旧 Mac 的应用/配置。
