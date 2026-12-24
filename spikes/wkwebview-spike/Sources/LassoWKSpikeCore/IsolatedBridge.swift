import AppKit
import Foundation
import WebKit

public struct IsolatedSnapshot: Codable, Sendable {
    public let url: String
    public let title: String
    public let ready: Bool
    public let proseMirrorDraft: String
    public let quillDraft: String
    public let canSendProseMirror: Bool
    public let canSendQuill: Bool
    public let isolatedCanary: String
    public let resourceTimingCount: Int
    public let conversationHistory200: Bool
    public let lastTrustedInputAt: Double
}

public struct WorldIsolationAndGestureReport: Codable, Sendable {
    public let snapshotDecodedCleanly: Bool
    public let isolatedStatePersistedAcrossCalls: Bool
    public let mainWorldPollutedByIsolatedSymbol: Bool
    public let mainWorldCanaryIntact: Bool
    public let resourceTimingAccessibleInIsolatedWorld: Bool
    public let jsClickWasUntrustedAndRejected: Bool
    public let nativeNSEventClickWasTrusted: Bool
    public let nativeNSEventPointerDownTrusted: Bool
    public let nativeNSEventActivatedUserGesture: Bool
    public let frontmostAppUnchangedDuringSyntheticClick: Bool
}

public struct EditorFillMethodResult: Codable, Sendable {
    public let method: String
    public let editor: String
    public let expectedLength: Int
    public let actualLength: Int
    public let exactMatch: Bool
    public let prematureEnterSubmits: Int
    public let pasteboardChangeCountBefore: Int
    public let pasteboardChangeCountAfter: Int
    public let pasteboardUntouched: Bool
    public let differenceNote: String
}

public struct RichTextFillComparisonReport: Codable, Sendable {
    public let samplePayload: String
    public let proseMirrorNSTextInput: EditorFillMethodResult
    public let proseMirrorSyntheticPaste: EditorFillMethodResult
    public let quillNSTextInput: EditorFillMethodResult
    public let quillSyntheticPaste: EditorFillMethodResult
}

/// Implements Challenge 2 & Challenge 3:
/// - Isolated `WKContentWorld.world(name: "lasso")` script execution + complex `Codable` JSON return without polluting page `window`.
/// - Synthetic `NSEvent` coordinate click dispatching `event.isTrusted === true` without moving system cursor or stealing app focus.
/// - Zero-`NSPasteboard` rich-text multi-line Markdown lossless fill for ProseMirror & Quill (`NSTextInputClient.insertText` vs `DataTransfer + ClipboardEvent('paste')`).
@MainActor
public enum IsolatedBridge {
    public static let lassoWorld = WKContentWorld.world(name: "lasso")
    private static var nextSyntheticEventNumber: Int = 10_000

    /// Evaluates an async JS function body inside `.world(name: "lasso")` and decodes its return value as `T` via JSON.
    public static func callIsolatedJSON<T: Decodable>(
        in webView: WKWebView,
        functionBody: String,
        arguments: [String: Any] = [:],
        as type: T.Type
    ) async throws -> T {
        let wrapped = """
        const __fn = async () => {
        \(functionBody)
        };
        return JSON.stringify(await __fn());
        """
        let raw = try await webView.callAsyncJavaScript(
            wrapped,
            arguments: arguments,
            in: nil,
            contentWorld: lassoWorld
        )
        guard let jsonString = raw as? String, let data = jsonString.data(using: .utf8) else {
            throw NSError(
                domain: "LassoWKSpike.IsolatedBridge",
                code: 500,
                userInfo: [NSLocalizedDescriptionKey: "Expected JSON string from isolated world, got \(String(describing: raw))"]
            )
        }
        return try JSONDecoder().decode(T.self, from: data)
    }

    /// Reads page state from `.world(name: "lasso")` using the exact `textOf(node)` algorithms from
    /// `src/main/adapters/chatgpt.ts:52-59` (ProseMirror) and `src/main/adapters/gemini.ts:21-29` (Quill).
    public static func readSnapshot(in webView: WKWebView) async throws -> IsolatedSnapshot {
        let script = #"""
        if (!window.__quickAskActivity) {
          const activity = window.__quickAskActivity = {
            lastInputAt: 0,
            canary: "lasso-isolated-only-v1"
          };
          for (const name of ['pointerdown', 'keydown', 'input', 'change', 'wheel', 'submit']) {
            document.addEventListener(name, ev => {
              if (ev.isTrusted) activity.lastInputAt = Date.now();
            }, { capture: true, passive: true });
          }
        }
        const visible = (e) => Boolean(e && e.getClientRects().length > 0);
        const normalize = (s) => (s || '').replace(/\r\n?/g, '\n');

        // Verbatim port of chatgpt.ts:52-59 ProseMirror reader
        const proseMirrorTextOf = (node) => {
          if (node.nodeType === Node.TEXT_NODE) return node.textContent || '';
          const element = node;
          if (element.tagName === 'BR') return element.classList.contains('ProseMirror-trailingBreak') ? '' : '\n';
          const children = [...node.childNodes];
          const hasBlocks = children.some(child => child instanceof HTMLElement && ['P', 'DIV'].includes(child.tagName));
          return children.map(proseMirrorTextOf).join(hasBlocks ? '\n' : '');
        };

        // Verbatim port of gemini.ts:21-29 Quill reader
        const quillTextOf = (node) => {
          if (node.nodeType === Node.TEXT_NODE) return node.textContent || '';
          const element = node;
          if (element.tagName === 'BR') return '\n';
          if (element.childNodes.length === 1 && element.firstChild instanceof HTMLBRElement) return '';
          const children = [...node.childNodes];
          const blocks = children.some(child => child instanceof HTMLElement && ['P', 'DIV'].includes(child.tagName));
          return children.map(quillTextOf).join(blocks ? '\n' : '');
        };

        const pm = document.querySelector('#prompt-textarea, .ProseMirror[contenteditable="true"][role="textbox"]');
        const ql = document.querySelector('rich-textarea .ql-editor[contenteditable="true"], #quill-editor');
        const pmSend = document.querySelector('#pm-send-btn, [data-testid="send-button"]');
        const qlSend = document.querySelector('#ql-send-btn, button.send-button');

        const resources = performance.getEntriesByType('resource');
        const convLoaded = resources.some(entry => {
          try {
            return new URL(entry.name).pathname === '/backend-api/conversation/conv-spike-001'
              && (entry.responseStatus === undefined || entry.responseStatus === 200);
          } catch { return false; }
        });

        return {
          url: location.href,
          title: document.title,
          ready: Boolean(visible(pm) || visible(ql)),
          proseMirrorDraft: pm && visible(pm) ? normalize(proseMirrorTextOf(pm)) : '',
          quillDraft: ql && visible(ql) ? normalize(quillTextOf(ql)) : '',
          canSendProseMirror: Boolean(pmSend && visible(pmSend) && !pmSend.disabled),
          canSendQuill: Boolean(qlSend && visible(qlSend) && !qlSend.disabled),
          isolatedCanary: window.__quickAskActivity.canary,
          resourceTimingCount: resources.length,
          conversationHistory200: convLoaded,
          lastTrustedInputAt: window.__quickAskActivity.lastInputAt
        };
        """#
        return try await callIsolatedJSON(in: webView, functionBody: script, as: IsolatedSnapshot.self)
    }

    // MARK: - Synthetic `NSEvent` Trusted Click (`event.isTrusted === true`)

    private struct ElementCenterRect: Decodable {
        let found: Bool
        let x: Double
        let y: Double
        let width: Double
        let height: Double
    }

    /// Converts a CSS viewport point `(domX, domY)` (top-left origin) to `NSWindow` bottom-left coordinates.
    public static func windowPoint(forDOMPoint domPoint: CGPoint, in webView: WKWebView) -> NSPoint {
        let localPoint: NSPoint
        if webView.isFlipped {
            localPoint = NSPoint(x: domPoint.x, y: domPoint.y)
        } else {
            localPoint = NSPoint(x: domPoint.x, y: webView.bounds.height - domPoint.y)
        }
        return webView.convert(localPoint, to: nil)
    }

    /// Dispatches synthetic `NSEvent` (`mouseMoved` -> `leftMouseDown` -> `leftMouseUp`) directly to `WKWebView`
    /// at the target element's bounding-box center. Produces `event.isTrusted === true` and `UserGestureIndicator`
    /// without moving the physical cursor (`CGEventPost`) or activating the app.
    @discardableResult
    public static func trustedClick(in webView: WKWebView, selector: String) async throws -> CGPoint {
        let box = try await callIsolatedJSON(
            in: webView,
            functionBody: """
            const el = document.querySelector(selector);
            if (!el) return { found: false, x: 0, y: 0, width: 0, height: 0 };
            el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
            const r = el.getBoundingClientRect();
            return {
              found: r.width > 0 && r.height > 0,
              x: r.left + r.width / 2,
              y: r.top + r.height / 2,
              width: r.width,
              height: r.height
            };
            """,
            arguments: ["selector": selector],
            as: ElementCenterRect.self
        )
        guard box.found else {
            throw NSError(
                domain: "LassoWKSpike.IsolatedBridge",
                code: 404,
                userInfo: [NSLocalizedDescriptionKey: "Visible element not found for selector: \(selector)"]
            )
        }

        let domPoint = CGPoint(x: box.x, y: box.y)
        let winPoint = windowPoint(forDOMPoint: domPoint, in: webView)
        let winNumber = webView.window?.windowNumber ?? 0
        let now = ProcessInfo.processInfo.systemUptime
        nextSyntheticEventNumber += 1
        let evNum = nextSyntheticEventNumber

        if let moveEv = NSEvent.mouseEvent(
            with: .mouseMoved,
            location: winPoint,
            modifierFlags: [],
            timestamp: now,
            windowNumber: winNumber,
            context: nil,
            eventNumber: evNum,
            clickCount: 0,
            pressure: 0.0
        ) {
            webView.mouseMoved(with: moveEv)
        }

        guard
            let downEv = NSEvent.mouseEvent(
                with: .leftMouseDown,
                location: winPoint,
                modifierFlags: [],
                timestamp: now + 0.002,
                windowNumber: winNumber,
                context: nil,
                eventNumber: evNum + 1,
                clickCount: 1,
                pressure: 1.0
            ),
            let upEv = NSEvent.mouseEvent(
                with: .leftMouseUp,
                location: winPoint,
                modifierFlags: [],
                timestamp: now + 0.014,
                windowNumber: winNumber,
                context: nil,
                eventNumber: evNum + 2,
                clickCount: 1,
                pressure: 0.0
            )
        else {
            throw NSError(
                domain: "LassoWKSpike.IsolatedBridge",
                code: 500,
                userInfo: [NSLocalizedDescriptionKey: "Failed to synthesize NSEvent mouse click"]
            )
        }

        webView.mouseDown(with: downEv)
        try? await Task.sleep(nanoseconds: 12_000_000)
        webView.mouseUp(with: upEv)
        try? await Task.sleep(nanoseconds: 30_000_000)
        return domPoint
    }

    // MARK: - Challenge 2 Verification

    public static func verifyWorldIsolationAndTrustedGesture(baseURL: URL) async throws -> WorldIsolationAndGestureReport {
        AppKitBootstrap.ensureAccessoryApp()
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        let host = OffscreenWebHost(size: CGSize(width: 520, height: 560), configuration: config)
        defer { host.teardown() }

        try await host.load(baseURL)
        // Allow sub-resource fetch (/backend-api/conversation/conv-spike-001) to settle
        try await Task.sleep(nanoseconds: 80_000_000)

        let snap1 = try await readSnapshot(in: host.webView)
        // Mutate isolated-world state and verify persistence on second call
        _ = try await host.webView.evaluateJavaScript(
            "window.__quickAskActivity.canary = 'persisted-step-2'; true;",
            in: nil,
            contentWorld: lassoWorld
        )
        let snap2 = try await readSnapshot(in: host.webView)

        // Inspect main-world `window` (.page) to guarantee zero symbol leakage
        let mainCheck = try await host.webView.evaluateJavaScript(
            """
            ({
              hasQuickAsk: ('__quickAskActivity' in window) || typeof window.__quickAskActivity !== 'undefined',
              mainCanary: window.__pageMainWorldCanary || ''
            })
            """,
            in: nil,
            contentWorld: .page
        ) as? [String: Any]

        let mainPolluted = (mainCheck?["hasQuickAsk"] as? Bool) ?? true
        let mainCanaryIntact = (mainCheck?["mainCanary"] as? String) == "clean-main-world"

        // Baseline: call `.click()` in JS inside isolated world -> must produce `event.isTrusted === false`
        _ = try await host.webView.evaluateJavaScript(
            "document.getElementById('trusted-action-btn').click(); true;",
            in: nil,
            contentWorld: lassoWorld
        )
        let afterJSClick = try await host.webView.evaluateJavaScript(
            """
            (() => {
              const b = document.getElementById('trusted-action-btn');
              return {
                clickCount: Number(b.dataset.clickCount || '0'),
                trustedCount: Number(b.dataset.trustedClickCount || '0'),
                lastTrusted: b.dataset.lastClickTrusted,
                rejectedUntrusted: b.dataset.rejectedUntrusted === 'true'
              };
            })()
            """,
            in: nil,
            contentWorld: lassoWorld
        ) as? [String: Any]

        let jsUntrustedRejected =
            ((afterJSClick?["clickCount"] as? Int) == 1) &&
            ((afterJSClick?["trustedCount"] as? Int) == 0) &&
            ((afterJSClick?["lastTrusted"] as? String) == "false") &&
            ((afterJSClick?["rejectedUntrusted"] as? Bool) == true)

        // Now dispatch synthetic native NSEvent click and check frontmost app & `event.isTrusted === true`
        let frontmostBefore = NSWorkspace.shared.frontmostApplication?.processIdentifier
        _ = try await trustedClick(in: host.webView, selector: "#trusted-action-btn")
        let frontmostAfter = NSWorkspace.shared.frontmostApplication?.processIdentifier

        let afterNativeClick = try await host.webView.evaluateJavaScript(
            """
            (() => {
              const b = document.getElementById('trusted-action-btn');
              return {
                clickCount: Number(b.dataset.clickCount || '0'),
                trustedCount: Number(b.dataset.trustedClickCount || '0'),
                lastTrusted: b.dataset.lastClickTrusted === 'true',
                pointerDownTrusted: b.dataset.pointerDownTrusted === 'true',
                userActivation: b.dataset.userActivation === 'true'
              };
            })()
            """,
            in: nil,
            contentWorld: lassoWorld
        ) as? [String: Any]

        let snapAfterClick = try await readSnapshot(in: host.webView)

        return WorldIsolationAndGestureReport(
            snapshotDecodedCleanly: snap1.ready && snap1.isolatedCanary == "lasso-isolated-only-v1",
            isolatedStatePersistedAcrossCalls: snap2.isolatedCanary == "persisted-step-2",
            mainWorldPollutedByIsolatedSymbol: mainPolluted,
            mainWorldCanaryIntact: mainCanaryIntact,
            resourceTimingAccessibleInIsolatedWorld: snap1.conversationHistory200 && snap1.resourceTimingCount >= 1,
            jsClickWasUntrustedAndRejected: jsUntrustedRejected,
            nativeNSEventClickWasTrusted: ((afterNativeClick?["lastTrusted"] as? Bool) == true)
                && ((afterNativeClick?["trustedCount"] as? Int) == 1)
                && (snapAfterClick.lastTrustedInputAt > 0),
            nativeNSEventPointerDownTrusted: (afterNativeClick?["pointerDownTrusted"] as? Bool) == true,
            nativeNSEventActivatedUserGesture: (afterNativeClick?["userActivation"] as? Bool) == true,
            frontmostAppUnchangedDuringSyntheticClick: frontmostBefore == frontmostAfter && !NSApp.isActive
        )
    }

    // MARK: - Challenge 3: Rich-Text Multi-line Markdown Lossless Fill (Zero `NSPasteboard` Touch)

    public static let productionMarkdownSample: String = [
        "你好，Lasso！这是第一段中文与 Emoji 混合测试 👨‍👩‍👧‍👦 🚀 🧪 ✨",
        "",
        "第二段验证连续空行与缩进代码块：",
        "",
        "```swift",
        "func dispatchToWeb(_ text: String) -> Bool {",
        "    let normalized = text.replacingOccurrences(of: \"\\r\\n\", with: \"\\n\")",
        "    return !normalized.isEmpty // 保持 4 空格缩进与符号 < > & \" '",
        "}",
        "```",
        "",
        "- 列表项 1：`inline_code` 与特殊字符 $|\\^~",
        "- 列表项 2：末尾段落无损回读校验"
    ].joined(separator: "\n")

    /// Fills a ProseMirror, Quill, or `<textarea>` editor inside `.world(name: "lasso")` using an in-memory
    /// `DataTransfer` + synthetic `ClipboardEvent('paste')` (falling back to `execCommand('insertText')` only
    /// for plain controls without a custom `paste` listener). NEVER touches `NSPasteboard`!
    public static func fillViaSyntheticPaste(
        in webView: WKWebView,
        selector: String,
        text: String
    ) async throws {
        let normalized = text.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
        _ = try await webView.callAsyncJavaScript(
            """
            const editor = document.querySelector(selector);
            if (!editor) throw new Error('Editor not found: ' + selector);
            editor.focus();
            if (editor instanceof HTMLTextAreaElement || editor instanceof HTMLInputElement) {
              editor.setSelectionRange(editor.value.length, editor.value.length);
            } else {
              const range = document.createRange();
              range.selectNodeContents(editor);
              range.collapse(false);
              const sel = window.getSelection();
              sel?.removeAllRanges();
              sel?.addRange(range);
            }
            const dt = new DataTransfer();
            dt.setData('text/plain', text);
            const pasteEvent = new ClipboardEvent('paste', {
              clipboardData: dt,
              bubbles: true,
              cancelable: true,
              composed: true
            });
            editor.dispatchEvent(pasteEvent);
            if (!pasteEvent.defaultPrevented) {
              document.execCommand('insertText', false, text);
            }
            return true;
            """,
            arguments: ["selector": selector, "text": normalized],
            in: nil,
            contentWorld: lassoWorld
        )
    }

    /// Fills via AppKit's native `NSTextInputClient.insertText(_:replacementRange:)` on `WKWebView`
    /// to benchmark how WebKit's native input client handles multi-line `\n` in `contenteditable` editors.
    public static func fillViaNSTextInputClient(
        in webView: WKWebView,
        selector: String,
        text: String
    ) async throws {
        let normalized = text.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
        // Ensure webView is firstResponder in its window and focus the DOM editor
        _ = webView.window?.makeFirstResponder(webView)
        _ = try await trustedClick(in: webView, selector: selector)
        _ = try await webView.callAsyncJavaScript(
            """
            const editor = document.querySelector(selector);
            editor?.focus();
            const range = document.createRange();
            range.selectNodeContents(editor);
            range.collapse(false);
            const sel = window.getSelection();
            sel?.removeAllRanges();
            sel?.addRange(range);
            return true;
            """,
            arguments: ["selector": selector],
            in: nil,
            contentWorld: lassoWorld
        )
        try? await Task.sleep(nanoseconds: 30_000_000)
        // Note: WKWebView does NOT publicly declare NSTextInputClient conformance in WKWebView.h
        // (it conforms in WebKit's internal Objective-C category while publicly inheriting NSResponder.insertText(_:)).
        if let inputClient = (webView as AnyObject) as? NSTextInputClient {
            inputClient.insertText(normalized, replacementRange: NSRange(location: NSNotFound, length: 0))
        } else {
            webView.insertText(normalized)
        }
        try? await Task.sleep(nanoseconds: 80_000_000)
    }

    public static func verifyRichTextLosslessFill(baseURL: URL) async throws -> RichTextFillComparisonReport {
        AppKitBootstrap.ensureAccessoryApp()
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        let host = OffscreenWebHost(size: CGSize(width: 520, height: 560), configuration: config)
        defer { host.teardown() }

        try await host.load(baseURL)
        let expected = productionMarkdownSample

        func summarizeDiff(expected: String, actual: String) -> String {
            if actual == expected { return "exact lossless match (actual === expected)" }
            if actual.isEmpty { return "editor remained empty (0 chars received)" }
            let expLines = expected.components(separatedBy: "\n").count
            let actLines = actual.components(separatedBy: "\n").count
            return "mismatch: expected \(expected.count) chars (\(expLines) lines), got \(actual.count) chars (\(actLines) lines)"
        }

        // 1. ProseMirror via NSTextInputClient.insertText
        _ = try await host.webView.evaluateJavaScript("window.__resetProseMirror(); true;", in: nil, contentWorld: .page)
        let pbBefore1 = NSPasteboard.general.changeCount
        try await fillViaNSTextInputClient(in: host.webView, selector: "#prompt-textarea", text: expected)
        try await Task.sleep(nanoseconds: 80_000_000)
        let pbAfter1 = NSPasteboard.general.changeCount
        let snapPM1 = try await readSnapshot(in: host.webView)
        let pmEnter1 = (try await host.webView.evaluateJavaScript("window.__pmPrematureEnterSubmits", in: nil, contentWorld: .page) as? Int) ?? 0
        let pmNSResult = EditorFillMethodResult(
            method: "NSTextInputClient.insertText",
            editor: "ProseMirror",
            expectedLength: expected.count,
            actualLength: snapPM1.proseMirrorDraft.count,
            exactMatch: snapPM1.proseMirrorDraft == expected,
            prematureEnterSubmits: pmEnter1,
            pasteboardChangeCountBefore: pbBefore1,
            pasteboardChangeCountAfter: pbAfter1,
            pasteboardUntouched: pbBefore1 == pbAfter1,
            differenceNote: summarizeDiff(expected: expected, actual: snapPM1.proseMirrorDraft)
        )

        // 2. ProseMirror via Isolated DataTransfer + Synthetic ClipboardEvent('paste')
        _ = try await host.webView.evaluateJavaScript("window.__resetProseMirror(); true;", in: nil, contentWorld: .page)
        let pbBefore2 = NSPasteboard.general.changeCount
        try await fillViaSyntheticPaste(in: host.webView, selector: "#prompt-textarea", text: expected)
        try await Task.sleep(nanoseconds: 60_000_000)
        let pbAfter2 = NSPasteboard.general.changeCount
        let snapPM2 = try await readSnapshot(in: host.webView)
        let pmEnter2 = (try await host.webView.evaluateJavaScript("window.__pmPrematureEnterSubmits", in: nil, contentWorld: .page) as? Int) ?? 0
        let pmPasteResult = EditorFillMethodResult(
            method: "Isolated DataTransfer + ClipboardEvent('paste')",
            editor: "ProseMirror",
            expectedLength: expected.count,
            actualLength: snapPM2.proseMirrorDraft.count,
            exactMatch: snapPM2.proseMirrorDraft == expected,
            prematureEnterSubmits: pmEnter2,
            pasteboardChangeCountBefore: pbBefore2,
            pasteboardChangeCountAfter: pbAfter2,
            pasteboardUntouched: pbBefore2 == pbAfter2,
            differenceNote: summarizeDiff(expected: expected, actual: snapPM2.proseMirrorDraft)
        )

        // 3. Quill via NSTextInputClient.insertText
        _ = try await host.webView.evaluateJavaScript("window.__resetQuill(); true;", in: nil, contentWorld: .page)
        let pbBefore3 = NSPasteboard.general.changeCount
        try await fillViaNSTextInputClient(in: host.webView, selector: "#quill-editor", text: expected)
        try await Task.sleep(nanoseconds: 80_000_000)
        let pbAfter3 = NSPasteboard.general.changeCount
        let snapQL1 = try await readSnapshot(in: host.webView)
        let qlEnter1 = (try await host.webView.evaluateJavaScript("window.__qlPrematureEnterSubmits", in: nil, contentWorld: .page) as? Int) ?? 0
        let qlNSResult = EditorFillMethodResult(
            method: "NSTextInputClient.insertText",
            editor: "Quill",
            expectedLength: expected.count,
            actualLength: snapQL1.quillDraft.count,
            exactMatch: snapQL1.quillDraft == expected,
            prematureEnterSubmits: qlEnter1,
            pasteboardChangeCountBefore: pbBefore3,
            pasteboardChangeCountAfter: pbAfter3,
            pasteboardUntouched: pbBefore3 == pbAfter3,
            differenceNote: summarizeDiff(expected: expected, actual: snapQL1.quillDraft)
        )

        // 4. Quill via Isolated DataTransfer + Synthetic ClipboardEvent('paste')
        _ = try await host.webView.evaluateJavaScript("window.__resetQuill(); true;", in: nil, contentWorld: .page)
        let pbBefore4 = NSPasteboard.general.changeCount
        try await fillViaSyntheticPaste(in: host.webView, selector: "#quill-editor", text: expected)
        try await Task.sleep(nanoseconds: 60_000_000)
        let pbAfter4 = NSPasteboard.general.changeCount
        let snapQL2 = try await readSnapshot(in: host.webView)
        let qlEnter2 = (try await host.webView.evaluateJavaScript("window.__qlPrematureEnterSubmits", in: nil, contentWorld: .page) as? Int) ?? 0
        let qlPasteResult = EditorFillMethodResult(
            method: "Isolated DataTransfer + ClipboardEvent('paste')",
            editor: "Quill",
            expectedLength: expected.count,
            actualLength: snapQL2.quillDraft.count,
            exactMatch: snapQL2.quillDraft == expected,
            prematureEnterSubmits: qlEnter2,
            pasteboardChangeCountBefore: pbBefore4,
            pasteboardChangeCountAfter: pbAfter4,
            pasteboardUntouched: pbBefore4 == pbAfter4,
            differenceNote: summarizeDiff(expected: expected, actual: snapQL2.quillDraft)
        )

        return RichTextFillComparisonReport(
            samplePayload: expected,
            proseMirrorNSTextInput: pmNSResult,
            proseMirrorSyntheticPaste: pmPasteResult,
            quillNSTextInput: qlNSResult,
            quillSyntheticPaste: qlPasteResult
        )
    }
}
