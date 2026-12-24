import AppKit
import Foundation
import LassoWKSpikeCore
import WebKit

public struct FullSpikeVerificationOutput: Codable {
    public let timestamp: String
    public let macOSVersion: String
    public let item1PartitionAndOAuth: PartitionIsolationReport
    public let item2WorldAndTrustedClick: WorldIsolationAndGestureReport
    public let item3RichTextLosslessFill: RichTextFillComparisonReport
    public let item4SilentUploadAndViewport: SilentUploadAndViewportReport
    public let item5aNonActivatingPanel: NonActivatingPanelReport
    public let item5bThreePhaseLifecycle: ThreePhaseLifecycleReport
}

// MARK: - Interactive Manual Verification Mode (`--interactive-url <url>`)

@MainActor
final class InteractiveWorkbenchController: NSObject, NSApplicationDelegate, NSWindowDelegate {
    private let initialURL: URL
    private let target: LassoWebTarget
    private var mainWindow: NSWindow!
    private var webView: WKWebView!
    private let sessionDelegate = ManagedWebSessionDelegate()
    private var statusLabel: NSTextField!
    private var floatingOverlayPanel: LassoNonActivatingPanel?

    init(initialURL: URL, target: LassoWebTarget) {
        self.initialURL = initialURL
        self.target = target
        super.init()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        installStandardEditMenu()

        sessionDelegate.allowLoopbackHTTP = true
        sessionDelegate.headlessPopups = false
        sessionDelegate.openExternalInWorkspace = true

        let config = WebPartitionVerifier.makeConfiguration(partitionUUID: target.partitionUUID)
        let winRect = NSRect(x: 160, y: 120, width: 1120, height: 780)
        let win = NSWindow(
            contentRect: winRect,
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        win.title = "Lasso WKWebView Spike — \(target.rawValue.uppercased()) Partition (\(target.partitionUUID.uuidString))"
        win.delegate = self
        win.isReleasedWhenClosed = false

        let rootView = NSView(frame: NSRect(origin: .zero, size: winRect.size))
        rootView.autoresizingMask = [.width, .height]

        let barHeight: CGFloat = 44
        let toolbar = NSView(frame: NSRect(x: 0, y: winRect.height - barHeight, width: winRect.width, height: barHeight))
        toolbar.autoresizingMask = [.width, .minYMargin]

        let btnSnapshot = NSButton(title: "1. Snapshot (.lasso world)", target: self, action: #selector(runIsolatedSnapshot))
        btnSnapshot.frame = NSRect(x: 12, y: 8, width: 185, height: 28)
        btnSnapshot.bezelStyle = .rounded

        let btnFill = NSButton(title: "2. Lossless Fill (0 Pasteboard)", target: self, action: #selector(runLosslessFill))
        btnFill.frame = NSRect(x: 204, y: 8, width: 205, height: 28)
        btnFill.bezelStyle = .rounded

        let btnPanel = NSButton(title: "3. Toggle Non-Activating Panel", target: self, action: #selector(toggleOverlayPanel))
        btnPanel.frame = NSRect(x: 416, y: 8, width: 210, height: 28)
        btnPanel.bezelStyle = .rounded

        let label = NSTextField(labelWithString: "Ready · Partition: \(target.rawValue)")
        label.frame = NSRect(x: 636, y: 12, width: 470, height: 20)
        label.autoresizingMask = [.width]
        label.lineBreakMode = .byTruncatingTail
        self.statusLabel = label

        toolbar.addSubview(btnSnapshot)
        toolbar.addSubview(btnFill)
        toolbar.addSubview(btnPanel)
        toolbar.addSubview(label)

        let wvFrame = NSRect(x: 0, y: 0, width: winRect.width, height: winRect.height - barHeight)
        let wv = WKWebView(frame: wvFrame, configuration: config)
        wv.autoresizingMask = [.width, .height]
        wv.isInspectable = true
        wv.navigationDelegate = sessionDelegate
        wv.uiDelegate = sessionDelegate
        self.webView = wv

        rootView.addSubview(wv)
        rootView.addSubview(toolbar)
        win.contentView = rootView
        win.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        self.mainWindow = win

        wv.load(URLRequest(url: initialURL))
    }

    func windowWillClose(_ notification: Notification) {
        floatingOverlayPanel?.orderOut(nil)
        floatingOverlayPanel?.close()
        sessionDelegate.closeAllPopups()
        NSApp.terminate(nil)
    }

    @objc private func runIsolatedSnapshot() {
        Task { @MainActor in
            do {
                let res = try await webView.callAsyncJavaScript(
                    """
                    const editors = [...document.querySelectorAll('#prompt-textarea, .ProseMirror[contenteditable="true"], rich-textarea .ql-editor[contenteditable="true"]')];
                    return JSON.stringify({
                      url: location.href,
                      title: document.title,
                      editorCount: editors.length,
                      innerWidth: window.innerWidth,
                      innerHeight: window.innerHeight
                    });
                    """,
                    arguments: [:],
                    in: nil,
                    contentWorld: IsolatedBridge.lassoWorld
                ) as? String ?? "{}"
                statusLabel.stringValue = "Snapshot OK: \(res)"
            } catch {
                statusLabel.stringValue = "Snapshot error: \(error.localizedDescription)"
            }
        }
    }

    @objc private func runLosslessFill() {
        Task { @MainActor in
            let pbBefore = NSPasteboard.general.changeCount
            let selector = target == .gemini
                ? "rich-textarea .ql-editor[contenteditable=\"true\"], #quill-editor"
                : "#prompt-textarea, .ProseMirror[contenteditable=\"true\"]"
            do {
                try await IsolatedBridge.fillViaSyntheticPaste(
                    in: webView,
                    selector: selector,
                    text: IsolatedBridge.productionMarkdownSample
                )
                let pbAfter = NSPasteboard.general.changeCount
                statusLabel.stringValue = "Filled \(IsolatedBridge.productionMarkdownSample.count) chars · Pasteboard Δ=\(pbAfter - pbBefore)"
            } catch {
                statusLabel.stringValue = "Fill error: \(error.localizedDescription)"
            }
        }
    }

    @objc private func toggleOverlayPanel() {
        if let existing = floatingOverlayPanel {
            existing.orderOut(nil)
            existing.close()
            floatingOverlayPanel = nil
            statusLabel.stringValue = "Closed non-activating NSPanel"
            return
        }
        let panelFrame = NSRect(x: 240, y: 240, width: 320, height: 120)
        let panel = LassoNonActivatingPanel(contentRect: panelFrame)
        let container = PassthroughOverlayContainerView(
            frame: NSRect(origin: .zero, size: panelFrame.size),
            pillRect: NSRect(x: 40, y: 36, width: 240, height: 48),
            title: "Non-Activating Pill (Click Me)"
        )
        container.pillButton.onClick = { [weak self] in
            let frontApp = NSWorkspace.shared.frontmostApplication?.localizedName ?? "unknown"
            self?.statusLabel.stringValue = "Pill clicked! Frontmost app stayed: \(frontApp)"
        }
        panel.contentView = container
        panel.orderFrontRegardless()
        floatingOverlayPanel = panel
        statusLabel.stringValue = "Showing non-activating NSPanel (transparent areas click through)"
    }

    /// Standard Edit menu is mandatory in AppKit for Cmd+C / Cmd+V / Cmd+X / Cmd+A / Cmd+Q inside WKWebView forms.
    private func installStandardEditMenu() {
        let mainMenu = NSMenu()

        let appMenuItem = NSMenuItem()
        mainMenu.addItem(appMenuItem)
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "Quit Lasso WKWebView Spike", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appMenuItem.submenu = appMenu

        let editMenuItem = NSMenuItem()
        mainMenu.addItem(editMenuItem)
        let editMenu = NSMenu(title: "Edit")
        editMenu.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        editMenu.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
        editMenu.addItem(.separator())
        editMenu.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editMenuItem.submenu = editMenu

        NSApp.mainMenu = mainMenu
    }
}

// MARK: - CLI Entrypoint

let args = Array(CommandLine.arguments.dropFirst())

if args.first == "--benchmark-child", args.count >= 2, let url = URL(string: args[1]) {
    var childError: Error?
    var finished = false
    Task { @MainActor in
        do {
            try await LifecycleMemoryProfiler.runBenchmarkChildProcess(serverURL: url)
        } catch {
            childError = error
        }
        finished = true
    }
    while !finished {
        _ = RunLoop.main.run(mode: .default, before: Date().addingTimeInterval(0.02))
    }
    if let childError {
        FileHandle.standardError.write(Data("Benchmark child error: \(childError)\n".utf8))
        exit(1)
    }
    exit(0)
}

if let idx = args.firstIndex(of: "--interactive-url"), idx + 1 < args.count {
    let rawURL = args[idx + 1]
    guard let url = URL(string: rawURL) else {
        FileHandle.standardError.write(Data("Invalid URL: \(rawURL)\n".utf8))
        exit(2)
    }
    let explicitTarget: LassoWebTarget? = {
        if let pIdx = args.firstIndex(of: "--partition"), pIdx + 1 < args.count {
            return LassoWebTarget(rawValue: args[pIdx + 1].lowercased())
        }
        return nil
    }()
    let inferredTarget: LassoWebTarget = explicitTarget ?? {
        let host = url.host?.lowercased() ?? ""
        return (host.contains("gemini") || host.contains("google")) ? .gemini : .chatgpt
    }()

    MainActor.assumeIsolated {
        let app = NSApplication.shared
        _ = app.setActivationPolicy(.regular)
        let controller = InteractiveWorkbenchController(initialURL: url, target: inferredTarget)
        app.delegate = controller
        app.run()
    }
    exit(0)
}

if args.contains("--help") || args.contains("-h") {
    print("""
    Usage:
      swift run lasso-wk-spike [--verify-all] [--json-out <path>]
      swift run lasso-wk-spike --interactive-url https://chatgpt.com [--partition chatgpt|gemini]
      swift run lasso-wk-spike --interactive-url https://gemini.google.com
    """)
    exit(0)
}

// Default: Run full automated end-to-end verification + 3-phase lifecycle memory benchmark
var jsonOutPath: String?
if let jIdx = args.firstIndex(of: "--json-out"), jIdx + 1 < args.count {
    jsonOutPath = args[jIdx + 1]
}

var runError: Error?
var completed = false

Task { @MainActor in
    defer { completed = true }
    do {
        AppKitBootstrap.ensureAccessoryApp()
        let server = try LoopbackTestServer()
        defer { server.stop() }

        let packageRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let scratchDir = packageRoot.appendingPathComponent(".spike-scratch-\(ProcessInfo.processInfo.processIdentifier)")
        defer {
            try? FileManager.default.removeItem(at: scratchDir)
        }

        print("=== Lasso Stage 0 WKWebView + AppKit Spike Verification ===")
        print("Loopback server listening at \(server.baseURL.absoluteString)")

        let r1 = try await WebPartitionVerifier.verify(baseURL: server.baseURL)
        print("[1/5] Partition & OAuth window.opener verified: persistent=(\(r1.chatgptStorePersistent),\(r1.geminiStorePersistent)) isolated=\(!r1.geminiSawChatGPTCookie && !r1.geminiSawChatGPTLocalStorage) hotCookie=\(r1.chatgptPersistedAfterRecreateCookie) coldCookie=\(r1.chatgptPersistedAfterColdStoreReopenCookie) opener=\(r1.oauthOpenerPreserved) popupCookie=\(r1.oauthPopupInheritedPartitionCookie) didClose=\(r1.oauthPopupDidCloseTriggered)")

        let r2 = try await IsolatedBridge.verifyWorldIsolationAndTrustedGesture(baseURL: server.baseURL)
        print("[2/5] .world('lasso') & NSEvent isTrusted verified: mainPolluted=\(r2.mainWorldPollutedByIsolatedSymbol) nativeTrusted=\(r2.nativeNSEventClickWasTrusted) focusUnchanged=\(r2.frontmostAppUnchangedDuringSyntheticClick)")

        let r3 = try await IsolatedBridge.verifyRichTextLosslessFill(baseURL: server.baseURL)
        print("[3/5] ProseMirror & Quill lossless fill verified: PM(paste)=\(r3.proseMirrorSyntheticPaste.exactMatch) QL(paste)=\(r3.quillSyntheticPaste.exactMatch) PM(insertText)=\(r3.proseMirrorNSTextInput.exactMatch) QL(insertText)=\(r3.quillNSTextInput.exactMatch) pasteboardUntouched=\(r3.proseMirrorSyntheticPaste.pasteboardUntouched && r3.quillSyntheticPaste.pasteboardUntouched)")

        let r4 = try await SilentUploadAndViewportVerifier.verify(baseURL: server.baseURL, scratchDirectory: scratchDir)
        print("[4/5] Silent file upload & 520x560 viewport verified: viewport=\(r4.offscreenInnerWidth)x\(r4.offscreenInnerHeight) sha256Match=\(r4.sha256ExactMatch) untrustedJSOpenPanel=\(r4.untrustedJSClickTriggeredOpenPanel) trustedNSEventOpenPanel=\(r4.trustedSyntheticClickTriggeredOpenPanel)")

        let r5a = NonActivatingPanelVerifier.verify()
        print("[5A/5] Non-activating NSPanel & pixel hitTest verified: inactive=\(r5a.appRemainedInactiveThroughout) marginNil=\(r5a.transparentMarginHitTestIsNil) cornerCutoutNil=\(r5a.roundedCornerCutoutHitTestIsNil) buttonClicks=\(r5a.buttonActionFiredCount)")

        guard let exePath = LifecycleMemoryProfiler.resolveSpikeExecutablePath(packageRoot: packageRoot) else {
            throw NSError(domain: "LassoWKSpike", code: 404, userInfo: [NSLocalizedDescriptionKey: "Could not locate built lasso-wk-spike executable"])
        }
        let baseURL = server.baseURL
        let r5b = try await Task.detached(priority: .userInitiated) {
            try LifecycleMemoryProfiler.runThreePhaseBenchmark(baseURL: baseURL, executablePath: exePath)
        }.value

        print(String(
            format: "[5B/5] 3-Phase Memory Lifecycle:\n  Phase 1  (0 WKWebView): %d proc | RSS %.1f MiB | Footprint %.1f MiB\n  Phase 2a (1 WKWebView): %d proc | RSS %.1f MiB | Footprint %.1f MiB\n  Phase 2b (2 WKWebViews): %d proc | RSS %.1f MiB | Footprint %.1f MiB\n  Phase 3a (Views nil, Store held): %d proc | RSS %.1f MiB | Footprint %.1f MiB\n  Phase 3b (All released, settled): %d proc | RSS %.1f MiB | Footprint %.1f MiB",
            r5b.phase1NativeOnly.processCount, r5b.phase1NativeOnly.totalRSSMiB, r5b.phase1NativeOnly.totalPhysicalFootprintMiB,
            r5b.phase2aSingleWebView.processCount, r5b.phase2aSingleWebView.totalRSSMiB, r5b.phase2aSingleWebView.totalPhysicalFootprintMiB,
            r5b.phase2bDualIsolatedWebViews.processCount, r5b.phase2bDualIsolatedWebViews.totalRSSMiB, r5b.phase2bDualIsolatedWebViews.totalPhysicalFootprintMiB,
            r5b.phase3aViewsDestroyedStoresHeld.processCount, r5b.phase3aViewsDestroyedStoresHeld.totalRSSMiB, r5b.phase3aViewsDestroyedStoresHeld.totalPhysicalFootprintMiB,
            r5b.phase3FinalSettled.processCount, r5b.phase3FinalSettled.totalRSSMiB, r5b.phase3FinalSettled.totalPhysicalFootprintMiB
        ))

        let fullOutput = FullSpikeVerificationOutput(
            timestamp: ISO8601DateFormatter().string(from: Date()),
            macOSVersion: ProcessInfo.processInfo.operatingSystemVersionString,
            item1PartitionAndOAuth: r1,
            item2WorldAndTrustedClick: r2,
            item3RichTextLosslessFill: r3,
            item4SilentUploadAndViewport: r4,
            item5aNonActivatingPanel: r5a,
            item5bThreePhaseLifecycle: r5b
        )

        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        let jsonData = try encoder.encode(fullOutput)

        if let jsonOutPath {
            try jsonData.write(to: URL(fileURLWithPath: jsonOutPath), options: .atomic)
            print("Saved JSON verification metrics to \(jsonOutPath)")
        } else {
            print("\n--- FULL JSON METRICS ---")
            print(String(decoding: jsonData, as: UTF8.self))
        }
    } catch {
        runError = error
    }
}

while !completed {
    _ = RunLoop.main.run(mode: .default, before: Date().addingTimeInterval(0.02))
}

if let runError {
    FileHandle.standardError.write(Data("Verification failed: \(runError)\n".utf8))
    exit(1)
}
exit(0)
