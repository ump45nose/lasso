import AppKit
import Foundation
import WebKit

/// Fixed production partition identifiers for Lasso targets (macOS 14+ persistent isolated `WKWebsiteDataStore`).
public enum LassoWebTarget: String, Codable, CaseIterable, Sendable {
    case chatgpt
    case gemini

    public var partitionUUID: UUID {
        switch self {
        case .chatgpt:
            return UUID(uuidString: "9C4E8A11-4F2B-4D7A-9A61-1C8D5E2F0001")!
        case .gemini:
            return UUID(uuidString: "9C4E8A11-4F2B-4D7A-9A61-1C8D5E2F0002")!
        }
    }
}

public struct PartitionIsolationReport: Codable, Sendable {
    public let chatgptStorePersistent: Bool
    public let geminiStorePersistent: Bool
    public let chatgptUUID: String
    public let geminiUUID: String
    public let geminiSawChatGPTCookie: Bool
    public let geminiSawChatGPTLocalStorage: Bool
    public let chatgptPersistedAfterRecreateCookie: Bool
    public let chatgptPersistedAfterRecreateLocalStorage: Bool
    public let chatgptPersistedAfterColdStoreReopenCookie: Bool
    public let chatgptPersistedAfterColdStoreReopenLocalStorage: Bool
    public let oauthPopupCreated: Bool
    public let oauthOpenerPreserved: Bool
    public let oauthPopupInheritedPartitionCookie: Bool
    public let oauthParentReceivedPostMessage: Bool
    public let oauthPopupDidCloseTriggered: Bool
    public let oauthParentObservedPopupClosed: Bool
    public let externalNonOAuthBlockedAndForwarded: Bool
}

/// Manages `WKWebsiteDataStore(forIdentifier:)`, navigation awaiting, OAuth popup `window.opener` lifecycle,
/// URL security allowlist (ported from `src/main/index.ts:347-383` and `src/main/voice/gemini-web.ts:11-28`),
/// and silent `<input type="file">` programmatic uploads (`runOpenPanelWith`).
@MainActor
public final class ManagedWebSessionDelegate: NSObject, WKNavigationDelegate, WKUIDelegate {
    public static let allowedOAuthDomains: [String] = [
        "chatgpt.com",
        "openai.com",
        "auth0.com",
        "gemini.google.com",
        "accounts.google.com",
        "myaccount.google.com",
        "gds.google.com",
        "consent.google.com",
        "accounts.youtube.com",
        "appleid.apple.com",
        "login.microsoftonline.com",
        "login.live.com"
    ]

    public var allowLoopbackHTTP: Bool = true
    public var headlessPopups: Bool = true
    public var pendingUploadURLs: [URL]?
    public private(set) var openPanelInterceptCount: Int = 0
    public private(set) var popupCreatedCount: Int = 0
    public private(set) var popupClosedCount: Int = 0
    public private(set) var forwardedExternalURLs: [URL] = []
    public var openExternalInWorkspace: Bool = false

    private var navigationContinuations: [CheckedContinuation<Void, Error>] = []
    private var activePopups: [ObjectIdentifier: HostedPopup] = [:]

    private final class HostedPopup {
        let window: NSWindow
        let webView: WKWebView
        let delegate: PopupChildDelegate

        init(window: NSWindow, webView: WKWebView, delegate: PopupChildDelegate) {
            self.window = window
            self.webView = webView
            self.delegate = delegate
        }
    }

    private final class PopupChildDelegate: NSObject, WKUIDelegate, WKNavigationDelegate {
        var onClose: ((WKWebView) -> Void)?

        func webViewDidClose(_ webView: WKWebView) {
            onClose?(webView)
        }
    }

    public override init() {
        super.init()
    }

    public func isAllowedPopupURL(_ url: URL?) -> Bool {
        guard let url else { return true }
        let raw = url.absoluteString
        if raw.isEmpty || raw == "about:blank" {
            return true
        }
        guard let scheme = url.scheme?.lowercased(), let host = url.host?.lowercased() else {
            return false
        }
        if allowLoopbackHTTP && scheme == "http" && (host == "127.0.0.1" || host == "localhost") {
            return true
        }
        guard scheme == "https" else { return false }
        return Self.allowedOAuthDomains.contains { domain in
            host == domain || host.hasSuffix("." + domain)
        }
    }

    public func load(_ url: URL, in webView: WKWebView, timeout: TimeInterval = 15.0) async throws {
        webView.navigationDelegate = self
        if webView.uiDelegate == nil {
            webView.uiDelegate = self
        }
        try await withThrowingTaskGroup(of: Void.self) { group in
            group.addTask { @MainActor in
                try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
                    self.navigationContinuations.append(cont)
                    webView.load(URLRequest(url: url))
                }
            }
            group.addTask {
                try await Task.sleep(nanoseconds: UInt64(timeout * 1_000_000_000))
                throw NSError(
                    domain: "LassoWKSpike",
                    code: 408,
                    userInfo: [NSLocalizedDescriptionKey: "Timed out loading \(url.absoluteString)"]
                )
            }
            _ = try await group.next()
            group.cancelAll()
        }
    }

    private func finishNavigations(with result: Result<Void, Error>) {
        let pending = navigationContinuations
        navigationContinuations.removeAll()
        for cont in pending {
            cont.resume(with: result)
        }
    }

    // MARK: - WKNavigationDelegate

    public func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        finishNavigations(with: .success(()))
    }

    public func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        finishNavigations(with: .failure(error))
    }

    public func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        finishNavigations(with: .failure(error))
    }

    // MARK: - WKUIDelegate (OAuth Popup preserving `window.opener` + `webViewDidClose`)

    public func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        let targetURL = navigationAction.request.url
        guard isAllowedPopupURL(targetURL) else {
            if let targetURL, targetURL.scheme?.lowercased() == "https" {
                forwardedExternalURLs.append(targetURL)
                if openExternalInWorkspace {
                    NSWorkspace.shared.open(targetURL)
                }
            }
            return nil
        }

        let width = CGFloat(windowFeatures.width?.doubleValue ?? 560.0)
        let height = CGFloat(windowFeatures.height?.doubleValue ?? 720.0)
        let popupFrame = NSRect(
            x: headlessPopups ? -16_000 : 220,
            y: headlessPopups ? -16_000 : 180,
            width: max(320, width),
            height: max(320, height)
        )

        // CRITICAL: Must pass the exact `configuration` supplied by WebKit!
        // Creating a fresh WKWebViewConfiguration breaks BrowsingContext / RelatedWebViews (`window.opener === null`)
        // and raises an NSInternalInconsistencyException in WebKit. Also NEVER call `popupWebView.load(...)` manually!
        let popupWebView = WKWebView(frame: NSRect(origin: .zero, size: popupFrame.size), configuration: configuration)
        popupWebView.autoresizingMask = [.width, .height]

        let popupWindow: NSWindow
        if headlessPopups {
            let panel = NSPanel(
                contentRect: popupFrame,
                styleMask: [.borderless, .nonactivatingPanel],
                backing: .buffered,
                defer: false
            )
            panel.ignoresMouseEvents = true
            panel.isReleasedWhenClosed = false
            panel.collectionBehavior = [.stationary, .ignoresCycle]
            panel.contentView = popupWebView
            panel.orderBack(nil)
            popupWindow = panel
        } else {
            let win = NSWindow(
                contentRect: popupFrame,
                styleMask: [.titled, .closable, .resizable],
                backing: .buffered,
                defer: false
            )
            win.title = "登录授权 — Lasso"
            win.isReleasedWhenClosed = false
            win.contentView = popupWebView
            win.makeKeyAndOrderFront(nil)
            popupWindow = win
        }

        let childDelegate = PopupChildDelegate()
        let key = ObjectIdentifier(popupWebView)
        childDelegate.onClose = { [weak self] closedWebView in
            guard let self else { return }
            self.popupClosedCount += 1
            let closedKey = ObjectIdentifier(closedWebView)
            if let hosted = self.activePopups.removeValue(forKey: closedKey) {
                hosted.webView.stopLoading()
                hosted.webView.uiDelegate = nil
                hosted.webView.navigationDelegate = nil
                hosted.webView.removeFromSuperview()
                hosted.window.orderOut(nil)
                hosted.window.close()
            }
        }
        popupWebView.uiDelegate = childDelegate
        popupWebView.navigationDelegate = childDelegate

        activePopups[key] = HostedPopup(window: popupWindow, webView: popupWebView, delegate: childDelegate)
        popupCreatedCount += 1
        return popupWebView
    }

    // MARK: - WKUIDelegate (Silent Programmatic File Upload — Replaces CDP `DOM.setFileInputFiles`)

    public func webView(
        _ webView: WKWebView,
        runOpenPanelWith parameters: WKOpenPanelParameters,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping ([URL]?) -> Void
    ) {
        openPanelInterceptCount += 1
        if let urls = pendingUploadURLs, !urls.isEmpty {
            pendingUploadURLs = nil
            completionHandler(urls)
            return
        }
        // In interactive mode (when no programmatic file is queued), present native NSOpenPanel.
        if !headlessPopups {
            let panel = NSOpenPanel()
            panel.allowsMultipleSelection = parameters.allowsMultipleSelection
            panel.canChooseDirectories = parameters.allowsDirectories
            panel.canChooseFiles = true
            panel.begin { response in
                completionHandler(response == .OK ? panel.urls : nil)
            }
        } else {
            completionHandler(nil)
        }
    }

    public func closeAllPopups() {
        for (_, hosted) in activePopups {
            hosted.webView.stopLoading()
            hosted.webView.uiDelegate = nil
            hosted.webView.navigationDelegate = nil
            hosted.webView.removeFromSuperview()
            hosted.window.orderOut(nil)
            hosted.window.close()
        }
        activePopups.removeAll()
    }
}

@MainActor
public enum WebPartitionVerifier {
    public static func makeConfiguration(partitionUUID: UUID) -> WKWebViewConfiguration {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = WKWebsiteDataStore(forIdentifier: partitionUUID)
        config.preferences.javaScriptCanOpenWindowsAutomatically = true
        config.applicationNameForUserAgent = "Version/18.0 Safari/605.1.15"
        return config
    }

    /// End-to-end verification of Challenge 1:
    /// 1. Isolated persistent `WKWebsiteDataStore(forIdentifier:)` across ChatGPT & Gemini UUIDs.
    /// 2. Cookie & `localStorage` persistence across full `WKWebView` teardown & recreation (same store handle).
    /// 3. OAuth `window.open` preserving `window.opener`, partition cookies, `postMessage`, and `webViewDidClose`.
    /// 4. External non-OAuth popup blocking & forwarding.
    /// 5. Full `WKWebsiteDataStore` release + cold reopen persistence after WebKit's ~5s async
    ///    `Cookies/Cookies.binarycookies` disk flush timer.
    public static func verify(
        baseURL: URL,
        chatgptUUID: UUID = UUID(),
        geminiUUID: UUID = UUID(),
        cleanupStoresOnExit: Bool = true
    ) async throws -> PartitionIsolationReport {
        AppKitBootstrap.ensureAccessoryApp()

        var chatStorePersistent = false
        var gemStorePersistent = false
        var geminiSawCookie = true
        var geminiSawLS = true
        var persistedCookie = false
        var persistedLS = false
        var coldReopenCookie = false
        var coldReopenLS = false
        var popupCreatedCount = 0
        var popupClosedCount = 0
        var receivedPostMessage = false
        var openerPreserved = false
        var popupInheritedCookie = false
        var parentObservedClosed = false
        var externalForwarded = false

        // Scope 1 & 2A: Keep the lightweight `WKWebsiteDataStore(forIdentifier:)` handle alive across
        // immediate `WKWebView` teardown & recreation (matching Lasso's idle-reclaim pattern), and record
        // cookie write timestamp so Scope 2B can verify cold store reopen after WebKit's ~5s binarycookies flush.
        var cookieWriteAt = Date()
        do {
            let chatStore = WKWebsiteDataStore(forIdentifier: chatgptUUID)
            let gemStore = WKWebsiteDataStore(forIdentifier: geminiUUID)

            chatStorePersistent = chatStore.isPersistent
            gemStorePersistent = gemStore.isPersistent

            let chatConfig1 = WKWebViewConfiguration()
            chatConfig1.websiteDataStore = chatStore
            chatConfig1.preferences.javaScriptCanOpenWindowsAutomatically = true
            chatConfig1.applicationNameForUserAgent = "Version/18.0 Safari/605.1.15"

            let gemConfig = WKWebViewConfiguration()
            gemConfig.websiteDataStore = gemStore
            gemConfig.preferences.javaScriptCanOpenWindowsAutomatically = true
            gemConfig.applicationNameForUserAgent = "Version/18.0 Safari/605.1.15"

            let chatHost1 = OffscreenWebHost(size: CGSize(width: 520, height: 560), configuration: chatConfig1)
            let gemHost = OffscreenWebHost(size: CGSize(width: 520, height: 560), configuration: gemConfig)

            try await chatHost1.load(baseURL)
            try await gemHost.load(baseURL)

            // Write secret cookie & localStorage in ChatGPT partition
            _ = try await chatHost1.webView.evaluateJavaScript(
                """
                document.cookie = "lasso_partition=chatgpt_secret_token; path=/; max-age=3600";
                localStorage.setItem("lasso_partition_key", "chatgpt_only_value");
                document.cookie;
                """
            )
            cookieWriteAt = Date()
            try await Task.sleep(nanoseconds: 150_000_000)

            // Verify Gemini partition sees NEITHER the cookie NOR localStorage on the exact same origin
            let gemCookie = (try await gemHost.webView.evaluateJavaScript("document.cookie") as? String) ?? ""
            let gemLS = (try await gemHost.webView.evaluateJavaScript("localStorage.getItem('lasso_partition_key') ?? ''") as? String) ?? ""
            geminiSawCookie = gemCookie.contains("chatgpt_secret_token")
            geminiSawLS = gemLS == "chatgpt_only_value"

            // Tear down first WKWebViews completely while retaining `chatStore`
            chatHost1.teardown()
            gemHost.teardown()
            try await Task.sleep(nanoseconds: 150_000_000)

            // Scope 2A: Recreate ChatGPT WKWebView with the SAME store handle to verify immediate recreate + OAuth opener
            let chatConfig2 = WKWebViewConfiguration()
            chatConfig2.websiteDataStore = chatStore
            chatConfig2.preferences.javaScriptCanOpenWindowsAutomatically = true
            chatConfig2.applicationNameForUserAgent = "Version/18.0 Safari/605.1.15"

            let chatHost2 = OffscreenWebHost(size: CGSize(width: 520, height: 560), configuration: chatConfig2)
            try await chatHost2.load(baseURL)

            persistedCookie = ((try await chatHost2.webView.evaluateJavaScript("document.cookie") as? String) ?? "")
                .contains("chatgpt_secret_token")
            persistedLS = ((try await chatHost2.webView.evaluateJavaScript("localStorage.getItem('lasso_partition_key') ?? ''") as? String) ?? "")
                == "chatgpt_only_value"

            // Step 3: Trigger OAuth popup via trusted click on #oauth-login-btn
            _ = try await IsolatedBridge.trustedClick(in: chatHost2.webView, selector: "#oauth-login-btn")

            let deadline = Date().addingTimeInterval(4.0)
            while Date() < deadline {
                if let dict = try await chatHost2.webView.evaluateJavaScript(
                    """
                    (() => {
                      const el = document.getElementById('oauth-status');
                      return {
                        received: el?.dataset.received === 'true',
                        popupClosed: el?.dataset.popupClosed === 'true',
                        payload: el?.dataset.payload || ''
                      };
                    })()
                    """
                ) as? [String: Any] {
                    let rec = (dict["received"] as? Bool) ?? false
                    let closed = (dict["popupClosed"] as? Bool) ?? false
                    if rec, let payloadStr = dict["payload"] as? String,
                       let data = payloadStr.data(using: .utf8),
                       let payload = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                        receivedPostMessage = (payload["state"] as? String) == "lasso_oauth_2026"
                        openerPreserved = (payload["openerAlive"] as? Bool) ?? false
                        let inherited = (payload["inheritedCookies"] as? String) ?? ""
                        popupInheritedCookie = inherited.contains("chatgpt_secret_token")
                    }
                    parentObservedClosed = closed
                    if receivedPostMessage && parentObservedClosed && chatHost2.delegate.popupClosedCount >= 1 {
                        break
                    }
                }
                try await Task.sleep(nanoseconds: 40_000_000)
            }

            // Step 4: Verify non-OAuth external link is blocked from popup creation and forwarded to external handler
            _ = try await IsolatedBridge.trustedClick(in: chatHost2.webView, selector: "#external-link-btn")
            try await Task.sleep(nanoseconds: 80_000_000)
            externalForwarded = chatHost2.delegate.forwardedExternalURLs.contains {
                $0.host == "example.org"
            }
            popupCreatedCount = chatHost2.delegate.popupCreatedCount
            popupClosedCount = chatHost2.delegate.popupClosedCount
            chatHost2.teardown()

            // Wait until >= 5.6s have elapsed since cookie write so WebKit's async NSHTTPCookieStorage timer
            // flushes `Cookies/Cookies.binarycookies` to disk before `chatStore` (and WebKit.Networking) deallocate.
            let elapsed = Date().timeIntervalSince(cookieWriteAt)
            if elapsed < 5.6 {
                try await Task.sleep(nanoseconds: UInt64((5.6 - elapsed) * 1_000_000_000))
            }
        }

        // Allow WebKit.Networking process for this store handle to release before cold reopen
        try await Task.sleep(nanoseconds: 250_000_000)

        // Scope 2B: Cold reopen using a fresh `WKWebsiteDataStore(forIdentifier:)` (simulating full release / app relaunch)
        do {
            let chatConfigCold = makeConfiguration(partitionUUID: chatgptUUID)
            let chatHostCold = OffscreenWebHost(size: CGSize(width: 520, height: 560), configuration: chatConfigCold)
            try await chatHostCold.load(baseURL)

            coldReopenCookie = ((try await chatHostCold.webView.evaluateJavaScript("document.cookie") as? String) ?? "")
                .contains("chatgpt_secret_token")
            coldReopenLS = ((try await chatHostCold.webView.evaluateJavaScript("localStorage.getItem('lasso_partition_key') ?? ''") as? String) ?? "")
                == "chatgpt_only_value"
            chatHostCold.teardown()
        }

        if cleanupStoresOnExit {
            try await Task.sleep(nanoseconds: 120_000_000)
            try? await WKWebsiteDataStore.remove(forIdentifier: chatgptUUID)
            try? await WKWebsiteDataStore.remove(forIdentifier: geminiUUID)
        }

        return PartitionIsolationReport(
            chatgptStorePersistent: chatStorePersistent,
            geminiStorePersistent: gemStorePersistent,
            chatgptUUID: chatgptUUID.uuidString,
            geminiUUID: geminiUUID.uuidString,
            geminiSawChatGPTCookie: geminiSawCookie,
            geminiSawChatGPTLocalStorage: geminiSawLS,
            chatgptPersistedAfterRecreateCookie: persistedCookie,
            chatgptPersistedAfterRecreateLocalStorage: persistedLS,
            chatgptPersistedAfterColdStoreReopenCookie: coldReopenCookie,
            chatgptPersistedAfterColdStoreReopenLocalStorage: coldReopenLS,
            oauthPopupCreated: popupCreatedCount == 1,
            oauthOpenerPreserved: openerPreserved,
            oauthPopupInheritedPartitionCookie: popupInheritedCookie,
            oauthParentReceivedPostMessage: receivedPostMessage,
            oauthPopupDidCloseTriggered: popupClosedCount == 1,
            oauthParentObservedPopupClosed: parentObservedClosed,
            externalNonOAuthBlockedAndForwarded: externalForwarded
        )
    }
}
