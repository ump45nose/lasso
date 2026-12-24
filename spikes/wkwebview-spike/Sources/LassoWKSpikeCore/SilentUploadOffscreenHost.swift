import AppKit
import CryptoKit
import Foundation
import WebKit

public struct SilentUploadAndViewportReport: Codable, Sendable {
    public let offscreenInnerWidth: Int
    public let offscreenInnerHeight: Int
    public let desktopPickerVisible: Bool
    public let mobileMenuCollapsedAway: Bool
    public let unparentedInnerWidth: Int
    public let unparentedInnerHeight: Int
    public let untrustedJSClickTriggeredOpenPanel: Bool
    public let trustedSyntheticClickTriggeredOpenPanel: Bool
    public let expectedFileName: String
    public let uploadedFileName: String
    public let uploadedMimeType: String
    public let expectedByteSize: Int
    public let uploadedByteSize: Int
    public let expectedSHA256: String
    public let uploadedSHA256: String
    public let sha256ExactMatch: Bool
}

/// Hosts a `WKWebView` at an exact desktop viewport size (default `520x560`, matching `src/main/tasks.ts:471`)
/// offscreen without stealing focus, showing a window on screen, or collapsing responsive breakpoints.
@MainActor
public final class OffscreenWebHost {
    public private(set) var window: NSPanel?
    public private(set) var webView: WKWebView!
    public let delegate: ManagedWebSessionDelegate

    public init(
        size: CGSize = CGSize(width: 520, height: 560),
        configuration: WKWebViewConfiguration,
        delegate: ManagedWebSessionDelegate? = nil
    ) {
        let resolvedDelegate = delegate ?? ManagedWebSessionDelegate()
        self.delegate = resolvedDelegate
        let offscreenRect = NSRect(x: -16_000, y: -16_000, width: size.width, height: size.height)
        let panel = NSPanel(
            contentRect: offscreenRect,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = false
        panel.ignoresMouseEvents = true
        panel.isReleasedWhenClosed = false
        panel.hidesOnDeactivate = false
        panel.collectionBehavior = [.stationary, .ignoresCycle]

        let wv = WKWebView(frame: NSRect(origin: .zero, size: size), configuration: configuration)
        wv.navigationDelegate = resolvedDelegate
        wv.uiDelegate = resolvedDelegate
        panel.contentView = wv
        panel.orderBack(nil)
        panel.layoutIfNeeded()

        self.window = panel
        self.webView = wv
    }

    public func load(_ url: URL, timeout: TimeInterval = 15.0) async throws {
        try await delegate.load(url, in: webView, timeout: timeout)
    }

    public func teardown() {
        delegate.closeAllPopups()
        if let wv = webView {
            wv.stopLoading()
            wv.navigationDelegate = nil
            wv.uiDelegate = nil
            wv.configuration.userContentController.removeAllUserScripts()
            wv.configuration.userContentController.removeAllScriptMessageHandlers()
            wv.removeFromSuperview()
        }
        if let win = window {
            win.contentView = nil
            win.orderOut(nil)
            win.close()
        }
        webView = nil
        window = nil
    }
}

@MainActor
public enum SilentUploadAndViewportVerifier {
    private struct ViewportMetrics: Decodable {
        let innerWidth: Int
        let innerHeight: Int
        let desktopPickerVisible: Bool
        let mobileDrawerVisible: Bool
    }

    private struct UploadedChipInfo: Decodable {
        let name: String
        let type: String
        let size: Int
        let sha256: String
    }

    /// Generates a deterministic valid 64x64 RGBA PNG image using AppKit `NSBitmapImageRep`
    /// so we test real binary PNG encoding, MIME sniffing, byte size, and SHA-256 integrity.
    public static func makeTestPNGData() throws -> Data {
        guard let rep = NSBitmapImageRep(
            bitmapDataPlanes: nil,
            pixelsWide: 64,
            pixelsHigh: 64,
            bitsPerSample: 8,
            samplesPerPixel: 4,
            hasAlpha: true,
            isPlanar: false,
            colorSpaceName: .deviceRGB,
            bytesPerRow: 0,
            bitsPerPixel: 0
        ) else {
            throw NSError(domain: "LassoWKSpike", code: 500, userInfo: [NSLocalizedDescriptionKey: "Failed to allocate NSBitmapImageRep"])
        }

        for y in 0..<64 {
            for x in 0..<64 {
                let color = NSColor(
                    deviceRed: CGFloat(x) / 63.0,
                    green: CGFloat(y) / 63.0,
                    blue: 0.45,
                    alpha: 1.0
                )
                rep.setColor(color, atX: x, y: y)
            }
        }

        guard let pngData = rep.representation(using: .png, properties: [:]) else {
            throw NSError(domain: "LassoWKSpike", code: 500, userInfo: [NSLocalizedDescriptionKey: "Failed to encode PNG"])
        }
        return pngData
    }

    /// Verifies Challenge 4:
    /// 1. Offscreen `520x560` host maintains `window.innerWidth === 520`, `window.innerHeight === 560`,
    ///    keeps `.desktop-model-picker` visible (`getClientRects().length > 0`), and prevents narrow mobile collapse.
    /// 2. Compares unparented `WKWebView(frame: 520x560)` vs offscreen-hosted `WKWebView`.
    /// 3. Tests silent programmatic `<input type="file">` upload via `WKUIDelegate.webView(_:runOpenPanelWith:...)`
    ///    (comparing untrusted JS `.click()` vs native synthetic `NSEvent` click) and verifies exact filename,
    ///    MIME (`image/png`), byte size, and SHA-256 hash!
    public static func verify(baseURL: URL, scratchDirectory: URL) async throws -> SilentUploadAndViewportReport {
        AppKitBootstrap.ensureAccessoryApp()

        try FileManager.default.createDirectory(at: scratchDirectory, withIntermediateDirectories: true)
        let pngURL = scratchDirectory.appendingPathComponent("lasso-spike-capture.png")
        let pngData = try makeTestPNGData()
        try pngData.write(to: pngURL, options: .atomic)
        defer {
            try? FileManager.default.removeItem(at: pngURL)
        }

        let expectedSHA256 = SHA256.hash(data: pngData).map { String(format: "%02x", $0) }.joined()

        // A. Check unparented WKWebView(frame: 520x560) viewport behavior for comparison
        let unparentedConfig = WKWebViewConfiguration()
        unparentedConfig.websiteDataStore = .nonPersistent()
        let unparentedDelegate = ManagedWebSessionDelegate()
        var unparentedWV: WKWebView? = WKWebView(
            frame: NSRect(x: 0, y: 0, width: 520, height: 560),
            configuration: unparentedConfig
        )
        try await unparentedDelegate.load(baseURL, in: unparentedWV!)
        let unparentedMetrics = try await IsolatedBridge.callIsolatedJSON(
            in: unparentedWV!,
            functionBody: """
            const visible = (el) => Boolean(el && el.getClientRects().length > 0);
            return {
              innerWidth: window.innerWidth,
              innerHeight: window.innerHeight,
              desktopPickerVisible: visible(document.querySelector('.desktop-model-picker')),
              mobileDrawerVisible: visible(document.querySelector('.mobile-compact-drawer'))
            };
            """,
            as: ViewportMetrics.self
        )
        unparentedWV?.stopLoading()
        unparentedWV?.navigationDelegate = nil
        unparentedWV?.uiDelegate = nil
        unparentedWV = nil

        // B. Offscreen 520x560 hosted WKWebView: viewport + silent file upload
        let hostConfig = WKWebViewConfiguration()
        hostConfig.websiteDataStore = .nonPersistent()
        let host = OffscreenWebHost(size: CGSize(width: 520, height: 560), configuration: hostConfig)
        defer { host.teardown() }

        try await host.load(baseURL)

        let offscreenMetrics = try await IsolatedBridge.callIsolatedJSON(
            in: host.webView,
            functionBody: """
            const visible = (el) => Boolean(el && el.getClientRects().length > 0);
            return {
              innerWidth: window.innerWidth,
              innerHeight: window.innerHeight,
              desktopPickerVisible: visible(document.querySelector('.desktop-model-picker')),
              mobileDrawerVisible: visible(document.querySelector('.mobile-compact-drawer'))
            };
            """,
            as: ViewportMetrics.self
        )

        // Probe 1: Does plain untrusted JS `.click()` trigger `runOpenPanelWith` without user activation?
        host.delegate.pendingUploadURLs = [pngURL]
        _ = try await host.webView.evaluateJavaScript(
            "document.getElementById('upload-trigger-btn').click(); true;",
            in: nil,
            contentWorld: IsolatedBridge.lassoWorld
        )
        try await Task.sleep(nanoseconds: 120_000_000)
        let untrustedTriggered = host.delegate.openPanelInterceptCount > 0

        // Probe 2: If untrusted JS click did NOT trigger `runOpenPanelWith`, trigger via native synthetic `NSEvent` click!
        // (Even if untrusted did trigger, we also verify native synthetic `NSEvent` click cleanly completes!)
        let countBeforeTrusted = host.delegate.openPanelInterceptCount
        if untrustedTriggered {
            // Reset input so we also prove the trusted synthetic click path works end-to-end
            _ = try await host.webView.evaluateJavaScript(
                """
                document.getElementById('hidden-file-input').value = '';
                document.getElementById('attachment-box').innerHTML = '';
                true;
                """,
                in: nil,
                contentWorld: IsolatedBridge.lassoWorld
            )
        }
        host.delegate.pendingUploadURLs = [pngURL]
        _ = try await IsolatedBridge.trustedClick(in: host.webView, selector: "#upload-trigger-btn")
        let trustedTriggeredDeadline = Date().addingTimeInterval(3.0)
        var chipInfo: UploadedChipInfo?
        while Date() < trustedTriggeredDeadline {
            if let jsonStr = try await host.webView.evaluateJavaScript(
                "document.getElementById('uploaded-file-chip')?.dataset.uploadJson || ''",
                in: nil,
                contentWorld: IsolatedBridge.lassoWorld
            ) as? String, !jsonStr.isEmpty, let data = jsonStr.data(using: .utf8) {
                chipInfo = try JSONDecoder().decode(UploadedChipInfo.self, from: data)
                break
            }
            try await Task.sleep(nanoseconds: 35_000_000)
        }

        let trustedTriggered = host.delegate.openPanelInterceptCount > countBeforeTrusted

        return SilentUploadAndViewportReport(
            offscreenInnerWidth: offscreenMetrics.innerWidth,
            offscreenInnerHeight: offscreenMetrics.innerHeight,
            desktopPickerVisible: offscreenMetrics.desktopPickerVisible,
            mobileMenuCollapsedAway: !offscreenMetrics.mobileDrawerVisible,
            unparentedInnerWidth: unparentedMetrics.innerWidth,
            unparentedInnerHeight: unparentedMetrics.innerHeight,
            untrustedJSClickTriggeredOpenPanel: untrustedTriggered,
            trustedSyntheticClickTriggeredOpenPanel: trustedTriggered,
            expectedFileName: pngURL.lastPathComponent,
            uploadedFileName: chipInfo?.name ?? "",
            uploadedMimeType: chipInfo?.type ?? "",
            expectedByteSize: pngData.count,
            uploadedByteSize: chipInfo?.size ?? -1,
            expectedSHA256: expectedSHA256,
            uploadedSHA256: chipInfo?.sha256 ?? "",
            sha256ExactMatch: chipInfo?.sha256 == expectedSHA256
        )
    }
}
