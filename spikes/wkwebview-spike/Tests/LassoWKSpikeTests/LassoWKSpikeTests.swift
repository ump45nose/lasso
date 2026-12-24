import AppKit
import Foundation
@testable import LassoWKSpikeCore
import WebKit
import XCTest

@MainActor
final class LassoWKSpikeTests: XCTestCase {
    private var server: LoopbackTestServer!

    override func setUpWithError() throws {
        AppKitBootstrap.ensureAccessoryApp()
        server = try LoopbackTestServer()
    }

    override func tearDownWithError() throws {
        server?.stop()
        server = nil
    }

    // MARK: - 1. Isolated Persistent WKWebsiteDataStore(forIdentifier:) + OAuth window.opener

    func testPartitionIsolationPersistenceAndOAuthOpener() async throws {
        let report = try await WebPartitionVerifier.verify(baseURL: server.baseURL)

        XCTAssertTrue(report.chatgptStorePersistent, "ChatGPT UUID store must be persistent")
        XCTAssertTrue(report.geminiStorePersistent, "Gemini UUID store must be persistent")
        XCTAssertNotEqual(report.chatgptUUID, report.geminiUUID)

        // Strict cross-partition isolation on the exact same origin
        XCTAssertFalse(report.geminiSawChatGPTCookie, "Gemini partition must NOT see ChatGPT cookies")
        XCTAssertFalse(report.geminiSawChatGPTLocalStorage, "Gemini partition must NOT see ChatGPT localStorage")

        // Persistence across full WKWebView destruction & recreation (same store handle)
        XCTAssertTrue(report.chatgptPersistedAfterRecreateCookie, "ChatGPT cookie must persist after WKWebView teardown & recreate")
        XCTAssertTrue(report.chatgptPersistedAfterRecreateLocalStorage, "ChatGPT localStorage must persist after WKWebView teardown & recreate")

        // Persistence across full WKWebsiteDataStore release & cold reopen (after WebKit's ~5s binarycookies flush)
        XCTAssertTrue(report.chatgptPersistedAfterColdStoreReopenCookie, "ChatGPT cookie must persist after cold WKWebsiteDataStore reopen once flushed")
        XCTAssertTrue(report.chatgptPersistedAfterColdStoreReopenLocalStorage, "ChatGPT localStorage must persist after cold WKWebsiteDataStore reopen")

        // OAuth popup lifecycle: createWebViewWith configuration + window.opener + postMessage + webViewDidClose
        XCTAssertTrue(report.oauthPopupCreated, "WKUIDelegate must create child popup WKWebView")
        XCTAssertTrue(report.oauthOpenerPreserved, "OAuth popup must keep live window.opener reference")
        XCTAssertTrue(report.oauthPopupInheritedPartitionCookie, "OAuth popup must share opener's WKWebsiteDataStore partition cookies")
        XCTAssertTrue(report.oauthParentReceivedPostMessage, "Parent window must receive window.opener.postMessage callback")
        XCTAssertTrue(report.oauthPopupDidCloseTriggered, "window.close() in popup must fire WKUIDelegate.webViewDidClose")
        XCTAssertTrue(report.oauthParentObservedPopupClosed, "Parent window must observe popup.closed === true")

        // Security allowlist guard for non-OAuth popups
        XCTAssertTrue(report.externalNonOAuthBlockedAndForwarded, "Disallowed external URLs must not open inside app WebView")
    }

    // MARK: - 2. WKContentWorld.world(name: "lasso") Isolation + Complex JSON + Trusted NSEvent Click

    func testIsolatedContentWorldAndTrustedSyntheticClick() async throws {
        let report = try await IsolatedBridge.verifyWorldIsolationAndTrustedGesture(baseURL: server.baseURL)

        XCTAssertTrue(report.snapshotDecodedCleanly, "Complex JSON snapshot must decode cleanly from .world(name: 'lasso')")
        XCTAssertTrue(report.isolatedStatePersistedAcrossCalls, "Isolated world window properties must persist across evaluations")
        XCTAssertFalse(report.mainWorldPollutedByIsolatedSymbol, "Main page window must have zero leakage from .world(name: 'lasso')")
        XCTAssertTrue(report.mainWorldCanaryIntact, "Main page window globals must remain untouched")
        XCTAssertTrue(report.resourceTimingAccessibleInIsolatedWorld, "performance.getEntriesByType('resource') must work in isolated world")

        XCTAssertTrue(report.jsClickWasUntrustedAndRejected, "Programmatic JS .click() must have event.isTrusted === false")
        XCTAssertTrue(report.nativeNSEventClickWasTrusted, "Synthetic NSEvent dispatched to WKWebView must trigger event.isTrusted === true")
        XCTAssertTrue(report.nativeNSEventPointerDownTrusted, "Synthetic NSEvent pointerdown must have isTrusted === true")
        XCTAssertTrue(report.frontmostAppUnchangedDuringSyntheticClick, "Synthetic NSEvent on offscreen WKWebView must not steal frontmost app")
    }

    // MARK: - 3. ProseMirror & Quill Multi-line Markdown Lossless Fill Without Touching NSPasteboard

    func testRichTextLosslessFillWithoutTouchingPasteboard() async throws {
        // Plant sentinel inspectable state on NSPasteboard.generalchangeCount without writing anything to user's clipboard!
        let initialGlobalChangeCount = NSPasteboard.general.changeCount

        let report = try await IsolatedBridge.verifyRichTextLosslessFill(baseURL: server.baseURL)

        // All 4 runs must NEVER touch NSPasteboard.general!
        XCTAssertTrue(report.proseMirrorNSTextInput.pasteboardUntouched)
        XCTAssertTrue(report.proseMirrorSyntheticPaste.pasteboardUntouched)
        XCTAssertTrue(report.quillNSTextInput.pasteboardUntouched)
        XCTAssertTrue(report.quillSyntheticPaste.pasteboardUntouched)
        XCTAssertEqual(NSPasteboard.general.changeCount, initialGlobalChangeCount, "NSPasteboard.general.changeCount must remain strictly unchanged")

        // Isolated DataTransfer + synthetic ClipboardEvent('paste') must achieve 100% character-for-character lossless roundtrip
        // across multi-paragraph empty lines, fenced Swift code block, 4-space indentation, Chinese, and ZWJ Emoji!
        XCTAssertTrue(
            report.proseMirrorSyntheticPaste.exactMatch,
            "ProseMirror synthetic paste mismatch: \(report.proseMirrorSyntheticPaste.differenceNote)"
        )
        XCTAssertEqual(report.proseMirrorSyntheticPaste.prematureEnterSubmits, 0, "Must never trigger Enter-to-submit during multiline fill")

        XCTAssertTrue(
            report.quillSyntheticPaste.exactMatch,
            "Quill synthetic paste mismatch: \(report.quillSyntheticPaste.differenceNote)"
        )
        XCTAssertEqual(report.quillSyntheticPaste.prematureEnterSubmits, 0, "Must never trigger Enter-to-submit during multiline fill")
    }

    // MARK: - 4. Silent Programmatic File Upload (runOpenPanelWith) + 520x560 Offscreen Desktop Viewport

    func testSilentProgrammaticFileUploadAndOffscreenDesktopViewport() async throws {
        let packageRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let scratchDir = packageRoot.appendingPathComponent(".xctest-scratch-\(UUID().uuidString)")
        defer {
            try? FileManager.default.removeItem(at: scratchDir)
        }

        let report = try await SilentUploadAndViewportVerifier.verify(
            baseURL: server.baseURL,
            scratchDirectory: scratchDir
        )

        XCTAssertEqual(report.offscreenInnerWidth, 520, "Offscreen host must maintain 520px desktop width")
        XCTAssertEqual(report.offscreenInnerHeight, 560, "Offscreen host must maintain 560px desktop height")
        XCTAssertTrue(report.desktopPickerVisible, "Desktop model picker must have non-empty getClientRects() at 520x560")
        XCTAssertTrue(report.mobileMenuCollapsedAway, "Mobile <=480px collapsed drawer must remain hidden at 520x560")

        XCTAssertTrue(report.trustedSyntheticClickTriggeredOpenPanel, "Trusted synthetic click must trigger WKUIDelegate runOpenPanelWith")
        XCTAssertEqual(report.uploadedFileName, report.expectedFileName)
        XCTAssertEqual(report.uploadedMimeType, "image/png")
        XCTAssertEqual(report.uploadedByteSize, report.expectedByteSize)
        XCTAssertTrue(report.sha256ExactMatch, "Uploaded File SHA-256 (\(report.uploadedSHA256)) must match disk PNG (\(report.expectedSHA256))")
    }

    // MARK: - 5A. Non-Activating Transparent NSPanel + Pixel-Level hitTest Passthrough

    func testNonActivatingTransparentPanelAndHitTestPassthrough() {
        let report = NonActivatingPanelVerifier.verify()

        XCTAssertTrue(report.appRemainedInactiveThroughout, "Showing & clicking non-activating NSPanel must not steal frontmostApplication")
        XCTAssertFalse(report.panelCanBecomeKey)
        XCTAssertFalse(report.panelCanBecomeMain)

        // Hit-test & pixel alpha verification across margin, rounded-corner cutout, and interactive pill center
        XCTAssertTrue(report.transparentMarginHitTestIsNil, "Transparent margin hitTest must return nil")
        XCTAssertEqual(report.transparentMarginPixelAlpha, 0.0, accuracy: 0.001, "Transparent margin must render alpha == 0.0")

        XCTAssertTrue(report.roundedCornerCutoutHitTestIsNil, "Rounded corner outside pill mask must return nil for shape-accurate passthrough")
        XCTAssertEqual(report.roundedCornerCutoutPixelAlpha, 0.0, accuracy: 0.001, "Rounded corner cutout must render alpha == 0.0")

        XCTAssertTrue(report.pillCenterHitTestMatchedButton, "Interactive pill center hitTest must resolve to button view")
        XCTAssertGreaterThan(report.pillCenterPixelAlpha, 0.9, "Interactive pill center must render opaque pixels")
        XCTAssertTrue(report.buttonAcceptsFirstMouse, "Pill button must accept first mouse without window activation")
        XCTAssertEqual(report.buttonActionFiredCount, 1, "Only the pill-center click must fire action; transparent clicks must be ignored")
    }

    // MARK: - 5B. Three-Phase WebKit Process & Physical Footprint Lifecycle

    func testThreePhaseWebKitLifecycleProcessReclamation() async throws {
        let packageRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        guard let exePath = LifecycleMemoryProfiler.resolveSpikeExecutablePath(packageRoot: packageRoot) else {
            XCTFail("Expected built lasso-wk-spike executable next to test bundle")
            return
        }

        let baseURL = server.baseURL
        let lifecycle = try await Task.detached(priority: .userInitiated) {
            try LifecycleMemoryProfiler.runThreePhaseBenchmark(baseURL: baseURL, executablePath: exePath)
        }.value

        // Phase 1: True single process when 0 WKWebViews exist
        XCTAssertEqual(lifecycle.phase1NativeOnly.processCount, 1, "Phase 1 (0 WKWebView) must be a true single native process")
        XCTAssertEqual(lifecycle.phase1NativeOnly.webkitHelperCount, 0, "Phase 1 must have 0 WebKit XPC helper processes")

        // Phase 2: Spawns WebKit XPC helper processes (WebContent + Networking [+ GPU])
        XCTAssertGreaterThan(lifecycle.phase2aSingleWebView.webkitHelperCount, 0, "Phase 2a must record active WebKit XPC processes")
        XCTAssertGreaterThanOrEqual(
            lifecycle.phase2bDualIsolatedWebViews.processCount,
            lifecycle.phase2aSingleWebView.processCount,
            "Phase 2b (2 isolated WKWebViews) must account for all active WebKit XPC processes"
        )

        // Phase 3: Reclaims WebContent renderer processes after WKWebView + Store teardown
        XCTAssertLessThan(
            lifecycle.phase3FinalSettled.totalPhysicalFootprintKiB,
            lifecycle.phase2bDualIsolatedWebViews.totalPhysicalFootprintKiB,
            "Phase 3 Physical Footprint must drop substantially after tearing down WKWebViews"
        )
    }
}
