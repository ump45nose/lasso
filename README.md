<p align="center">
  <img src="assets/lasso-icon.png" width="96" alt="Lasso">
</p>

<h1 align="center">Lasso</h1>

Lasso 是 Mac 上围绕截图和选中文字工作的工具。参考图可以钉在窗口上方。截图里的字可以拖选；在可编辑的原文中，选中一段、翻译，再把译文放回原来的位置。

Lasso works with screenshots and text selections on Mac. Pin a reference above your windows, select words inside a screenshot, or translate a passage in an editable document and replace it in place.


<p align="center"><b>不用切走，就在原地。</b><br>选中文字或截一张图，答案就出现在旁边。Mac 上的 AI 小窗。</p>

<p align="center">
  <a href="https://github.com/ump45nose/lasso/releases/latest"><b>下载 Mac 版</b></a> ·
  <a href="#安装">安装说明</a> ·
  <a href="https://github.com/ump45nose/lasso/releases/download/v0.8.6/Lasso-0.8.6-demo.mp4">观看 70 秒演示</a> ·
  macOS 14.2+ · Apple Silicon
</p>

<p align="center">
  <a href="https://github.com/ump45nose/lasso/releases/download/v0.8.7/Lasso-0.8.7-windows-x64-setup.exe"><b>下载 Windows 试用版</b></a> ·
  Windows 11 x64 · 划词复制、区域截图与标注 · <a href="#windows-试用版">安装说明</a>
</p>

[![Lasso 演示](docs/assets/readme/demo.gif)](https://github.com/ump45nose/lasso/releases/download/v0.8.6/Lasso-0.8.6-demo.mp4)

## Mac 版的三个使用场景

### 划词即答

在任何应用里选中一段文字，动作条就出现在选区旁。点「翻译」，译文流式出现在原文下方，再点一下就替换原选区。不切窗口，也不复制粘贴。


动作条里的每一项都是预设：翻译、解释、总结、问 AI、存入便签，可以排序、隐藏或自定义。目标是 API 的预设直接在选区旁展开快答卡片。

### 截图里选字

截图时自动识别窗口与段落，不用框得很准。截好后直接在图上拖选文字，复制、翻译、问 AI 或遮挡同词。文字识别用 Apple Vision，在本机完成。

![截图里选字](docs/assets/readme/moment-ocr.gif)

### 接着问

一个小窗同时接入 ChatGPT 网页、Gemini 网页和 OpenAI 兼容 API。划词、截图和剪贴板里的内容都能带着上下文进来继续追问，`⌘K` 随时切换目标。

## 还有这些

![常驻工具](docs/assets/readme/moment-tools.gif)

| 工具 | 一句话 |
| --- | --- |
| 翻译浮窗 | DeepL / Google / LLM 多引擎，保留 Markdown 与代码块 |
| 截图标注 | 箭头、马赛克、聚光灯、放大镜、水印，长截图与延时截图 |
| 贴图 | 截图、文字或色值钉在所有窗口之上，可穿透、可再编辑 |
| 录屏 | 区域 / 窗口 / 全屏，按键与点击提示，裁剪后导出 MP4 / GIF / WebP |
| 刘海岛 | 番茄钟、提醒与常用工具，贴在屏幕顶端 |
| 浮动便签 | 纯 Markdown，存在 `~/Documents/LassoNotes/` |
| 剪贴板历史 | 文本、图片、文件可搜索，自动跳过密码管理器 |
| 访达面板 | 新建模板文件、复制路径、在终端或编辑器打开、转 WebP |
| 窗口分屏 | 快捷键与拖到边缘磁吸 |

快捷键都可以在设置里修改或清空；偏好、预设与快捷键支持配置包导出或 WebDAV 同步。

## 安装

### Windows 试用版

在 Windows 11 x64 上下载 [Lasso 0.8.7 安装包](https://github.com/ump45nose/lasso/releases/download/v0.8.7/Lasso-0.8.7-windows-x64-setup.exe) 并双击安装。此版本尚未签名，系统可能提示发布者未知或阻止运行。请核对[下载来源和 SHA-256 校验值](https://github.com/ump45nose/lasso/releases/tag/v0.8.7)。

- 选中文字，点击浮动的「复制」按钮。已验证 Chrome、Edge 和记事本。
- 按 `Ctrl + Alt + A` 或单击托盘图标，在一块屏幕内拖动框选，随后可标注、复制或保存 PNG。按 `Esc` 取消。
- 右键托盘图标可以更换截图快捷键、暂停划词或设置开机启动。升级前先从托盘退出，再运行新版安装包。

Windows 首版仅包含上述功能。Word 和真实双屏混合缩放尚未实测。其他功能介绍及演示以 Mac 版为准。

### Mac 直装版

适用于 Apple 芯片 Mac，需 macOS 14.2 或更高版本。直装版自 0.8.7 起提供，无需安装 Node.js 或创建证书。

1. 在 [Lasso 官方发布页](https://github.com/ump45nose/lasso/releases/latest) 下载以 `-macos-arm64.dmg` 结尾的文件。
2. 打开安装包，把 **Lasso** 拖进「应用程序」，拷贝完成后从「应用程序」打开。
3. Lasso 使用固定自签名，未经 Apple 公证。如果系统提示无法验证开发者，请先确认来源和文件完整性，再到「系统设置 → 隐私与安全性」找到 Lasso，点「仍要打开」。这个选项在尝试打开后一小时内可用。[查看 Apple 说明](https://support.apple.com/zh-cn/guide/mac-help/mh40616/mac)

如果提示文件已损坏或含恶意软件，请停止安装。公司管理的 Mac 可能限制打开未经公证的软件。

**首次使用**　先在启动页试选文字或编辑本窗口截图。到其他应用划词时再开启「辅助功能」，需要真实截屏时再开启「屏幕录制」并按提示重启 Lasso。使用 AI 时，可在小窗里登录 ChatGPT 或 Gemini，也可以在「设置 → 模型与 API 连接」添加接口。

**更新直装版**　点击更新提示中的下载入口，退出 Lasso，把新版拖进原来的「应用程序」文件夹并选择替换。设置和便签保存在应用之外。如果系统再次询问权限，请按需授权。

<details>
<summary>已经用脚本安装过 Lasso？</summary>

请继续使用原来的更新方式，避免在同一台 Mac 上安装两份 Lasso。脚本版使用本机开发签名，切换到直装版可能需要重新授权。

`-delivery-arm64.zip` 供已配置 Node.js 和本机 `Lasso Local Development` 证书的设备使用。比对同名校验文件，解压后在该目录执行 `./install.sh --dry-run` 检查，再执行 `./install.sh`。默认安装位置为 `~/Applications/Lasso.app`。

</details>

<details>
<summary>从源码构建</summary>

需要 macOS 14.2+、Node.js 22.12+、Xcode Command Line Tools。

```sh
gh repo clone ump45nose/lasso && cd lasso
npm ci
npm run signing:setup
npm run package
open release/Lasso-darwin-$(node -p process.arch)
```

**维护者打包**　仅在专用发布机上首次执行 `npm run signing:direct`，后续一直复用原证书。运行 `npm run package:direct` 在 `outputs/direct-release/` 生成直装包和校验文件。GitHub 工作流的临时签名包仅供验收，不作为直装版发布。更多说明见 [交付流程](docs/handoff.md)。

</details>

## 隐私

网页登录由各网站管理。截图文字识别在 Mac 上完成。使用在线翻译时，所选服务会收到待译文字。

API 连接和翻译引擎的密钥在本机加密保存。用于加密的随机密钥文件仅当前 macOS 用户可读写。旧版 API 连接中由 macOS 钥匙串保护的凭据会在迁移时解密并重新保存。

## 了解更多

- [方案、进度与迁移](docs/handoff.md)
- [界面规则](docs/design/ui-rules.md)
- [开源复用与许可](docs/open-source.md)

Lasso 采用 [MIT 许可证](LICENSE)。
