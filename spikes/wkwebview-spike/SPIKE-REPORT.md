# Lasso 方案 C · Stage 0 `WKWebView + AppKit` 技术预研报告

- **验证时间**：2026-12-24（`2026-12-24T03:52:13Z`）
- **实测环境**：MacPro（Apple Silicon M1 Pro · macOS `Version 27.2 (Build 26B123)` · SwiftPM `macOS 14+`）
- **关联任务**：`ump45nose/lasso#17`
- **自动化测试结果**：`swift test` **6 / 6 全部通过**（耗时 `24.094s`，零失败）
- **阶段结论**：**Conditional-Go（5 道关键技术壁垒全部在实测中攻破，无不可逾越的架构阻断；但存在 3 个实测暴露的 macOS WebKit 工程特性，且是否立项 Stage 1 需结合方案 A 实机止血效果决定）**

---

## 一、5 道核心壁垒验证结论总表

| # | 验证项 | 对应 Electron 现有能力 | 实测结果 | 实测关键证据 |
|---|---|---|---|---|
| **1** | 独立持久化登录态分区 + OAuth `window.opener` 弹窗 | `persist:chatgpt` / `persist:gemini` + `setWindowOpenHandler` | **通过** | `WKWebsiteDataStore(forIdentifier:)` 双 UUID 分区严格隔离（`geminiSawChatGPTCookie = false`、`geminiSawChatGPTLocalStorage = false`）；销毁重建 `WKWebView` 保留 Cookie & `localStorage`（热重建与等待刷盘后冷重启均为 `true`）；`createWebViewWith configuration:` 透传保留 `window.opener`（`openerPreserved = true`）、继承分区 Cookie（`popupInheritedPartitionCookie = true`）、`postMessage` 回传（`true`）、`webViewDidClose` 回调（`true`）、非 OAuth 外链拦截转发（`true`） |
| **2** | 隔离 JS 世界 + 真实可信用户点击 | `executeJavaScript` + `sendInputEvent` | **通过** | `WKContentWorld.world(name: "lasso")` 复杂 JSON 快照往返与状态跨调用持久化正常；主世界零污染（`mainWorldPollutedByIsolatedSymbol = false`、`mainWorldCanaryIntact = true`）；`PerformanceResourceTiming` 可读（`true`）；合成 `NSEvent` 点击触发 `event.isTrusted === true`、`pointerdown.isTrusted === true`、`navigator.userActivation.isActive === true`，且全程未切走前台应用（`frontmostAppUnchangedDuringSyntheticClick = true`） |
| **3** | 富文本多行 Markdown 无损注入（零剪贴板污染） | `insertText` / 剪贴板粘贴 | **通过（限合成 Paste 方案）** | 297 字 / 13 行含中文、ZWJ Emoji（`👨‍👩‍👧‍👦`）、连续空行、4 空格缩进 Swift 代码块与特殊符号样本：隔离世界 **`DataTransfer` + 合成 `ClipboardEvent('paste')`** 在 ProseMirror 与 Quill 上均达到 **100% 逐字无损一致**（`297/297`、`prematureEnterSubmits = 0`、`NSPasteboard.general.changeCount` 全程 `310 -> 310` 未动）；对照项 `NSTextInputClient.insertText` 在两者上均失败（见第三节） |
| **4** | 静默文件上传 + `520×560` 离屏桌面视口 | CDP `DOM.setFileInputFiles` + 隐藏 `BrowserWindow` | **通过** | 离屏 `NSPanel` 承载 `WKWebView` 稳定保持 `520×560` 桌面布局（`.desktop-model-picker` 可见、移动端 `<=480px` 折叠菜单隐藏）；`WKUIDelegate.webView(_:runOpenPanelWith:)` 静默注入 64×64 PNG，文件名、MIME（`image/png`）、字节数（`309 B`）及 SHA-256（`3ad6d412...`）**100% 一致**，且不弹 `NSOpenPanel` |
| **5A** | 非激活透明 `NSPanel` 像素级穿透 | `BrowserWindow` + `LassoActionBarShieldView` | **通过** | `[.borderless, .nonactivatingPanel]` 面板 `canBecomeKey = false` / `canBecomeMain = false`，显示与点击按钮期间前台应用 PID 全程不变（`72200 -> 72200 -> 72200`）；透明边距与圆角外裁切点 `hitTest == nil` 且渲染像素 `alpha = 0.0`，胶囊中心命中按钮且 `acceptsFirstMouse = true`（仅有效点击计 `1` 次） |
| **5B** | 3 阶段进程与内存生命周期（按需创建 & 销毁回收） | Electron 常驻多进程模型 | **通过（附 XPC 常驻特性说明）** | 0 个 `WKWebView` 时为真正单进程 **`1 进程 / 12.7 MiB Footprint`**；2 个隔离 `WKWebView` 并发峰值 **`7 进程 / 132.1 MiB`**；销毁所有视图并释放 Store 后回落至 **`4 进程 / 61.0 MiB`**（两个 `WebContent` 与 `Networking` 均已退出；剩余 3 个系统级 XPC Helper 保活，详见第二节） |

> **边界声明（遵循 `AGENTS.md`）**：以上 5 项均基于本机真实 macOS `WKWebView` / AppKit / WebKit XPC 进程树与高仿真本地回环工作台实测完成；**真实公网 `chatgpt.com` / `gemini.google.com` 的 Cloudflare 风控、Google OAuth 登录流与线上最新 DOM 选择器尚未在实网登录态验证**，可通过第五节提供的交互模式命令直接人工抽测。

---

## 二、3 阶段 WebKit 进程与内存生命周期实测明细

使用独立去责（`responsibility_spawnattrs_setdisclaim`）子进程实测，进程归属按 Activity Monitor 同口径（`pid == host || ppid == host || responsibility_get_pid_responsible_for_pid(pid) == host`）统计，内存直接读取内核 `proc_pid_rusage(RUSAGE_INFO_V4).ri_phys_footprint`（Physical Footprint）与 `ps` RSS：

| 阶段 | 状态说明 | 进程数 | WebKit / XPC Helper 数 | 总 Physical Footprint | 总 RSS | 关键进程变化 |
|---|---|---:|---:|---:|---:|---|
| **Phase 1** | 纯原生 AppKit + SwiftUI 灵动岛宿主（**0 个 `WKWebView`**） | **1** | 0 | **12.7 MiB** | 43.3 MiB | 仅 `lasso-wk-spike` 单进程 |
| **Phase 2a** | 1 个活跃 `WKWebView`（ChatGPT UUID 分区 + 隔离桥接 + 富文本注入） | 6 | 5 | **103.3 MiB** | 217.2 MiB | 拉起 `WebContent(26.2)` + `WebKit.GPU(19.7)` + `Networking(8.8)` + `MTLCompilerService(18.7)` + `audio.SandboxHelper(5.3)` |
| **Phase 2b** | 2 个并发隔离 `WKWebView`（ChatGPT + Gemini 双 UUID 分区） | 7 | 6 | **132.1 MiB** | 266.2 MiB | 新增第 2 个 `WebContent(24.9 MiB)`，其余 XPC 共享 |
| **Phase 3a** | 销毁全部 `WKWebView`，保留 `WKWebsiteDataStore` 句柄（+1.5s） | 5 | 4 | **70.0 MiB** | 177.7 MiB | **2 个 `WebKit.WebContent` 立即退出**（释放 ~52 MiB）；`WebKit.Networking(7.0 MiB)` 随 Store 保留 |
| **Phase 3b (+0.2s)** | 同步释放所有 `WKWebsiteDataStore` 句柄 | 4 | 3 | **62.7 MiB** | 161.7 MiB | **`WebKit.Networking` 在 0.2s 内退出** |
| **Phase 3b (+12.0s)** | 全释放静置 12 秒稳态 | **4** | **3** | **61.0 MiB** | 160.0 MiB | 宿主 `25.6 MiB` + `WebKit.GPU 12.4 MiB` + `MTLCompilerService 17.8 MiB` + `audio.SandboxHelper 5.3 MiB` |

### 架构含义
1. **如果一天内只用划词、截图、贴图、剪贴板、便签、CLI 分发、原生语音，不触碰网页版 ChatGPT/Gemini**：Lasso 可以全天保持 **1 进程 / 13~50 MiB**（远低于 Electron 架构下限）。
2. **一旦本次运行中打开过任意一个 `WKWebView`**：关闭视图并释放 Store 后，两个最吃内存的 `WebKit.WebContent` 与 `WebKit.Networking` 会迅速退出，内存从峰值 `132.1 MiB` 跌回 **`61.0 MiB`**（仍显著低于 Electron 方案 A 的 ~164–200 MiB），但 **`WebKit.GPU` / `MTLCompilerService` / `audio.SandboxHelper` 3 个系统 XPC 进程不会随 Store 释放立刻退回 1 进程**，需在系统内存压力或主进程重启后回收。

---

## 三、实测暴露的 3 个关键工程坑位（Stage 1 必避）

### 坑位 1：`NSTextInputClient.insertText` 无法无损写入多行富文本，必须采用隔离世界合成 `ClipboardEvent('paste')`
- **实测对比**（297 字 / 13 行含中文、ZWJ Emoji、连续空行、4 空格缩进代码块）：
  - `NSTextInputClient.insertText`：ProseMirror 实际读回 **300 字 / 16 行**（换行被重复拆段），Quill 虽同为 297 字但 DOM 内容不匹配（`exactMatch = false`）。
  - `WKContentWorld.world(name: "lasso")` 内构造 `new DataTransfer()` + `new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true, composed: true })`：ProseMirror 与 Quill 均达到 **297 / 297 字、13 / 13 行逐字一致**，0 次误触 Enter 提交，且系统剪贴板 `NSPasteboard.general.changeCount` 全程不变（`310 -> 310`）。
- **结论**：Stage 1 富文本注入唯一首选隔离世界合成 `paste`（仅对未拦截 `paste` 的普通 `<textarea>` 回退 `execCommand('insertText')`），彻底淘汰 `NSTextInputClient.insertText` 与剪贴板暂存覆写方案。

### 坑位 2：`WKWebsiteDataStore(forIdentifier:)` Cookie 存在约 5 秒异步刷盘延迟
- **实测发现**：`localStorage` 写入后立即持久化到 SQLite，但 Cookie（包括页面 `document.cookie` 与 `httpCookieStore.setCookie`）由 `WebKit.Networking` 中的 `NSHTTPCookieStorage` 按约 **5 秒周期异步刷盘**至 `Cookies/Cookies.binarycookies`。
- **复现现象**：若在写入 Cookie 后 `150ms ~ 1.5s` 内就销毁 `WKWebView` **同时**释放 `WKWebsiteDataStore` 句柄，`WebKit.Networking` 会先于刷盘定时器退出，导致下次冷重建分区时 Cookie 静默丢失（`preCookies = []`）。
- **实测解法**（已在 [WebPartitionManager.swift](file:///Users/yuwk/Developer/Repos/Personal/lasso/spikes/wkwebview-spike/Sources/LassoWKSpikeCore/WebPartitionManager.swift#L328-L470) 双路径验证通过）：
  1. 短期热重建：销毁 `WKWebView` 时保留轻量 `WKWebsiteDataStore(forIdentifier:)` 句柄，立即可无缝继承全部 Cookie（仅增加 ~7 MiB `Networking` 进程）。
  2. 空闲彻底释放：距最后一次网页交互/登录 **至少超过 6 秒**（生产中与 5~30 分钟空闲回收天然一致）后再释放 `WKWebsiteDataStore` 句柄，实测冷重开后 Cookie 100% 从 `Cookies.binarycookies` 恢复。

### 坑位 3：禁止对 WebKit XPC Helper 直接阻塞调用无超时的 `vmmap`
- **实测发现**：在 macOS 27.2 上对活跃的 WebKit XPC 进程直接运行 `vmmap -summary <pid>` 偶发管线阻塞挂死。
- **解法**：[LifecycleMemoryProfiler.swift](file:///Users/yuwk/Developer/Repos/Personal/lasso/spikes/wkwebview-spike/Sources/LassoWKSpikeCore/LifecycleMemoryProfiler.swift#L68-L113) 改用内核原生 `proc_pid_rusage(pid, RUSAGE_INFO_V4, &rusage)` 直接读取 `ri_phys_footprint`（毫秒级、零子进程），仅在返回 0 时启用 3 秒超时兜底的 `vmmap`。

---

## 四、代码结构与复现命令

目录：[spikes/wkwebview-spike](file:///Users/yuwk/Developer/Repos/Personal/lasso/spikes/wkwebview-spike)（独立 SwiftPM 包，不影响现有 Electron 构建与打包）：

- [Package.swift](file:///Users/yuwk/Developer/Repos/Personal/lasso/spikes/wkwebview-spike/Package.swift)
- [WebPartitionManager.swift](file:///Users/yuwk/Developer/Repos/Personal/lasso/spikes/wkwebview-spike/Sources/LassoWKSpikeCore/WebPartitionManager.swift)：UUID 持久化隔离分区、OAuth 弹窗白名单与 `window.opener` 透传、静默 `runOpenPanelWith` 拦截
- [IsolatedBridge.swift](file:///Users/yuwk/Developer/Repos/Personal/lasso/spikes/wkwebview-spike/Sources/LassoWKSpikeCore/IsolatedBridge.swift)：`.world("lasso")` 隔离桥接、合成 `NSEvent` 可信点击、ProseMirror/Quill 无损注入对比
- [SilentUploadOffscreenHost.swift](file:///Users/yuwk/Developer/Repos/Personal/lasso/spikes/wkwebview-spike/Sources/LassoWKSpikeCore/SilentUploadOffscreenHost.swift)：`520×560` 离屏桌面宿主与 PNG 静默上传 SHA-256 校验
- [NonActivatingOverlayPanel.swift](file:///Users/yuwk/Developer/Repos/Personal/lasso/spikes/wkwebview-spike/Sources/LassoWKSpikeCore/NonActivatingOverlayPanel.swift)：非激活透明 `NSPanel` 与圆角外像素级 `hitTest` 穿透
- [LifecycleMemoryProfiler.swift](file:///Users/yuwk/Developer/Repos/Personal/lasso/spikes/wkwebview-spike/Sources/LassoWKSpikeCore/LifecycleMemoryProfiler.swift)：3 阶段去责子进程内存采样器
- [main.swift](file:///Users/yuwk/Developer/Repos/Personal/lasso/spikes/wkwebview-spike/Sources/lasso-wk-spike/main.swift)：自动化全量验证与交互式真网站抽测 CLI
- [LassoWKSpikeTests.swift](file:///Users/yuwk/Developer/Repos/Personal/lasso/spikes/wkwebview-spike/Tests/LassoWKSpikeTests/LassoWKSpikeTests.swift)：6 项自动化 XCTest 回归用例

### 常用命令

```bash
cd /Users/yuwk/Developer/Repos/Personal/lasso/spikes/wkwebview-spike

# 1. 运行全部 6 项自动化验证测试（约 24 秒）
swift test

# 2. 一键输出 5 道壁垒与 3 阶段内存完整 JSON 报告
swift run lasso-wk-spike --verify-all

# 3. 人工实网抽测 ChatGPT / Gemini 真实登录、Google OAuth 弹窗、隔离快照与无损填充
swift run lasso-wk-spike --interactive-url https://chatgpt.com --partition chatgpt
swift run lasso-wk-spike --interactive-url https://gemini.google.com --partition gemini
```

---

## 五、是否启动 Stage 1（Swift 原生重构）的决策建议

| 维度 | 方案 A（Electron 按需生命周期，已上线） | 方案 C（Swift/AppKit/SwiftUI + 按需 `WKWebView`） |
|---|---|---|
| 冷启动/日常稳态内存 | 5 进程 · ~164–200 MiB Footprint（已较原 1,436 MiB 降 ~87%） | 纯原生 **1 进程 / 13~50 MiB**；触碰网页后回收稳态 **4 进程 / ~61 MiB** |
| 投入周期与风险 | 已完成并双机交付，零功能回退 | 需 4 个阶段（约 4~6 周），重做全部 React 界面（灵动岛、截图编辑画布、贴图、剪贴板、设置、语音胶囊）并承担实网 ChatGPT/Gemini WebKit DOM 适配维护 |
| 建议触发条件 | 若方案 A 实机长期运行已完全满足内存预期，**建议止步于方案 A，无需为额外 100~140 MiB 投入 4~6 周重写** | 若追求长期与 Nook/MacView 统一纯 Swift 原生架构、彻底移除 Electron 分发包体积与 Chromium 进程树，可先用上方 `--interactive-url` 人工抽测一次 ChatGPT/Gemini 登录无阻后，再立项 Stage 1 |
