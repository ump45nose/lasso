import AppKit
import Foundation

/// Bootstraps `NSApplication` in `.accessory` mode once per process for headless tests and benchmarks,
/// ensuring AppKit/WebKit runloops and backing stores work without stealing focus or showing a Dock icon.
@MainActor
public enum AppKitBootstrap {
    private static var didBootstrap = false

    public static func ensureAccessoryApp() {
        guard !didBootstrap else { return }
        didBootstrap = true
        let app = NSApplication.shared
        if app.activationPolicy() == .prohibited {
            _ = app.setActivationPolicy(.accessory)
        }
    }

    public static func pumpRunLoop(seconds: TimeInterval) {
        let deadline = Date().addingTimeInterval(seconds)
        while Date() < deadline {
            _ = RunLoop.main.run(mode: .default, before: min(deadline, Date().addingTimeInterval(0.015)))
        }
    }
}

/// Zero-dependency POSIX loopback HTTP server (`http://127.0.0.1:<port>`) serving realistic
/// ProseMirror, Quill, OAuth popup (`window.opener`), `<input type="file">`, `event.isTrusted`,
/// and responsive viewport (`520x560` vs `<=480px`) test pages.
public final class LoopbackTestServer: @unchecked Sendable {
    public let port: UInt16
    private let listenFD: Int32
    private let acceptQueue = DispatchQueue(label: "com.lasso.wkspike.http-accept", qos: .userInitiated)
    private let clientQueue = DispatchQueue(label: "com.lasso.wkspike.http-client", qos: .userInitiated, attributes: .concurrent)
    private let lock = NSLock()
    private var stopped = false

    public var baseURL: URL {
        URL(string: "http://127.0.0.1:\(port)")!
    }

    public init() throws {
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else {
            throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno), userInfo: [NSLocalizedDescriptionKey: "socket() failed"])
        }
        _ = fcntl(fd, F_SETFD, FD_CLOEXEC)

        var reuse: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &reuse, socklen_t(MemoryLayout<Int32>.size))

        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = 0
        addr.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))

        let bindResult = withUnsafePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
                bind(fd, sockPtr, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        guard bindResult == 0 else {
            let err = Int(errno)
            close(fd)
            throw NSError(domain: NSPOSIXErrorDomain, code: err, userInfo: [NSLocalizedDescriptionKey: "bind() failed"])
        }

        guard listen(fd, 64) == 0 else {
            let err = Int(errno)
            close(fd)
            throw NSError(domain: NSPOSIXErrorDomain, code: err, userInfo: [NSLocalizedDescriptionKey: "listen() failed"])
        }

        var boundAddr = sockaddr_in()
        var boundLen = socklen_t(MemoryLayout<sockaddr_in>.size)
        let nameResult = withUnsafeMutablePointer(to: &boundAddr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
                getsockname(fd, sockPtr, &boundLen)
            }
        }
        guard nameResult == 0 else {
            let err = Int(errno)
            close(fd)
            throw NSError(domain: NSPOSIXErrorDomain, code: err, userInfo: [NSLocalizedDescriptionKey: "getsockname() failed"])
        }

        self.listenFD = fd
        self.port = UInt16(bigEndian: boundAddr.sin_port)
        startAcceptLoop()
    }

    deinit {
        stop()
    }

    public func stop() {
        lock.lock()
        let alreadyStopped = stopped
        stopped = true
        lock.unlock()
        if !alreadyStopped {
            shutdown(listenFD, SHUT_RDWR)
            close(listenFD)
        }
    }

    private func isStopped() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return stopped
    }

    private func startAcceptLoop() {
        acceptQueue.async { [weak self] in
            guard let self else { return }
            while !self.isStopped() {
                var clientAddr = sockaddr_in()
                var clientLen = socklen_t(MemoryLayout<sockaddr_in>.size)
                let clientFD = withUnsafeMutablePointer(to: &clientAddr) { ptr in
                    ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
                        accept(self.listenFD, sockPtr, &clientLen)
                    }
                }
                if clientFD < 0 {
                    if self.isStopped() { break }
                    continue
                }
                self.clientQueue.async {
                    self.handleClient(fd: clientFD)
                }
            }
        }
    }

    private func handleClient(fd: Int32) {
        defer { close(fd) }
        var noSigPipe: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, socklen_t(MemoryLayout<Int32>.size))

        var buffer = [UInt8](repeating: 0, count: 16_384)
        let bytesRead = read(fd, &buffer, buffer.count)
        guard bytesRead > 0 else { return }

        let requestText = String(decoding: buffer.prefix(bytesRead), as: UTF8.self)
        let firstLine = requestText.split(separator: "\r\n", maxSplits: 1).first.map(String.init) ?? ""
        let parts = firstLine.split(separator: " ")
        let rawTarget = parts.count >= 2 ? String(parts[1]) : "/"
        let pathOnly = rawTarget.split(separator: "?", maxSplits: 1).first.map(String.init) ?? "/"

        let (status, contentType, extraHeaders, body): (String, String, [String: String], Data)
        switch pathOnly {
        case "/", "/workbench":
            status = "200 OK"
            contentType = "text/html; charset=utf-8"
            extraHeaders = ["Cache-Control": "no-store"]
            body = Data(Self.workbenchHTML.utf8)
        case "/oauth/popup":
            status = "200 OK"
            contentType = "text/html; charset=utf-8"
            extraHeaders = ["Cache-Control": "no-store"]
            body = Data(Self.oauthPopupHTML.utf8)
        case "/backend-api/conversation/conv-spike-001":
            status = "200 OK"
            contentType = "application/json; charset=utf-8"
            extraHeaders = [
                "Cache-Control": "no-store",
                "Timing-Allow-Origin": "*"
            ]
            body = Data(#"{"id":"conv-spike-001","status":"complete","turns":1}"#.utf8)
        case "/favicon.ico":
            status = "204 No Content"
            contentType = "text/plain"
            extraHeaders = [:]
            body = Data()
        default:
            status = "404 Not Found"
            contentType = "text/plain; charset=utf-8"
            extraHeaders = [:]
            body = Data("Not Found: \(pathOnly)".utf8)
        }

        var headerLines = [
            "HTTP/1.1 \(status)",
            "Content-Type: \(contentType)",
            "Content-Length: \(body.count)",
            "Connection: close"
        ]
        for (k, v) in extraHeaders {
            headerLines.append("\(k): \(v)")
        }
        let headerData = Data((headerLines.joined(separator: "\r\n") + "\r\n\r\n").utf8)
        writeAll(fd: fd, data: headerData)
        if !body.isEmpty {
            writeAll(fd: fd, data: body)
        }
    }

    private func writeAll(fd: Int32, data: Data) {
        data.withUnsafeBytes { rawBuf in
            guard let base = rawBuf.baseAddress else { return }
            var offset = 0
            while offset < data.count {
                let written = write(fd, base.advanced(by: offset), data.count - offset)
                if written <= 0 { break }
                offset += written
            }
        }
    }

    // MARK: - Realistic Production-Mirrored HTML Pages

    private static let oauthPopupHTML = #"""
    <!doctype html>
    <html lang="en">
    <head>
      <meta charset="utf-8" />
      <title>Lasso OAuth Popup</title>
    </head>
    <body>
      <div id="popup-info">Completing OAuth...</div>
      <script>
        (function() {
          const params = new URLSearchParams(location.search);
          const state = params.get('state') || '';
          const parentCookieSnapshot = document.cookie;
          const hasOpener = Boolean(window.opener && !window.opener.closed);
          document.cookie = "oauth_popup_grant=granted_" + state + "; path=/; max-age=3600; SameSite=Lax";
          if (hasOpener) {
            window.opener.postMessage({
              type: 'lasso-oauth-callback',
              state: state,
              openerAlive: true,
              inheritedCookies: parentCookieSnapshot,
              popupOrigin: location.origin
            }, location.origin);
          }
          setTimeout(() => {
            window.close();
          }, 40);
        })();
      </script>
    </body>
    </html>
    """#

    private static let workbenchHTML = #"""
    <!doctype html>
    <html lang="zh-CN">
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>Lasso WKWebView Spike Workbench</title>
      <style>
        * { box-sizing: border-box; }
        body {
          margin: 0;
          padding: 12px;
          font-family: -apple-system, BlinkMacSystemFont, sans-serif;
          font-size: 13px;
          background: #f7f6f2;
          color: #1f1e1c;
        }
        /* Desktop vs narrow-mobile responsive collapse check (520x560 must stay desktop!) */
        .desktop-model-picker {
          display: flex;
          align-items: center;
          gap: 8px;
          padding: 6px 10px;
          background: #ffffff;
          border: 1px solid #dcd8cf;
          border-radius: 8px;
          margin-bottom: 10px;
        }
        .mobile-compact-drawer {
          display: none;
          padding: 6px 10px;
          background: #ffe9e0;
          border-radius: 8px;
          margin-bottom: 10px;
        }
        @media (max-width: 480px) {
          .desktop-model-picker { display: none; }
          .mobile-compact-drawer { display: block; }
        }
        .toolbar {
          display: flex;
          flex-wrap: wrap;
          gap: 8px;
          margin-bottom: 10px;
        }
        button {
          padding: 6px 12px;
          border-radius: 6px;
          border: 1px solid #c5bfb3;
          background: #fff;
          cursor: pointer;
          font-size: 12px;
        }
        .editor-card {
          background: #ffffff;
          border: 1px solid #dcd8cf;
          border-radius: 8px;
          padding: 8px;
          margin-bottom: 10px;
        }
        .ProseMirror, .ql-editor {
          min-height: 76px;
          padding: 6px 8px;
          border: 1px solid #e2dfd7;
          border-radius: 6px;
          outline: none;
          white-space: pre-wrap;
          word-break: break-word;
        }
        .ProseMirror p, .ql-editor p {
          margin: 0;
          min-height: 1.25em;
        }
      </style>
    </head>
    <body>
      <div class="desktop-model-picker" data-testid="model-switcher-dropdown-button">
        <span>Desktop Model Picker (520×560 Ready)</span>
      </div>
      <div class="mobile-compact-drawer" data-testid="mobile-collapsed-menu">
        <span>Mobile Narrow Menu (&le;480px)</span>
      </div>

      <div class="toolbar">
        <button id="trusted-action-btn" type="button"
                data-click-count="0"
                data-trusted-click-count="0"
                data-last-click-trusted="none"
                data-rejected-untrusted="false">
          Verify Trusted Click
        </button>

        <button id="oauth-login-btn" type="button">Sign in OAuth Popup</button>
        <button id="external-link-btn" type="button">Open External Docs</button>
      </div>

      <!-- ChatGPT ProseMirror Simulator -->
      <form id="chatgpt-form" class="editor-card" onsubmit="return false;">
        <div><strong>ChatGPT ProseMirror</strong> (<span id="pm-enter-submits">0</span> premature Enter submits)</div>
        <div id="prompt-textarea" class="ProseMirror" contenteditable="true" role="textbox" data-composer-markdown="true"><p><br class="ProseMirror-trailingBreak"></p></div>
        <div style="margin-top: 6px; display: flex; gap: 8px; align-items: center;">
          <button id="upload-trigger-btn" type="button" data-testid="composer-plus-btn" aria-label="添加照片和文件">Add photos &amp; files</button>
          <input id="hidden-file-input" type="file" accept="image/*" style="display:none" />
          <button id="pm-send-btn" type="submit" data-testid="send-button" disabled>Send</button>
        </div>
        <div id="attachment-box" data-composer-attachments="true" style="margin-top: 4px;"></div>
      </form>

      <!-- Gemini Quill Simulator -->
      <div id="gemini-container" class="editor-card">
        <div><strong>Gemini Quill</strong> (<span id="ql-enter-submits">0</span> premature Enter submits)</div>
        <rich-textarea>
          <div id="quill-editor" class="ql-editor" contenteditable="true" role="textbox"><p><br></p></div>
        </rich-textarea>
        <div style="margin-top: 6px;">
          <button id="ql-send-btn" type="button" class="send-button" data-test-id="send-button" disabled>Send message</button>
        </div>
      </div>

      <div id="oauth-status" data-received="false" data-popup-closed="false"></div>

      <script>
        // Main-world sentinel to detect any isolated-world pollution
        window.__pageMainWorldCanary = "clean-main-world";
        window.__pmPrematureEnterSubmits = 0;
        window.__qlPrematureEnterSubmits = 0;
        window.__lastOpenedPopup = null;

        // Trigger real HTTP sub-resource fetch for PerformanceResourceTiming verification (chatgpt.ts:87)
        fetch('/backend-api/conversation/conv-spike-001').catch(() => {});

        // 1. Trusted User Gesture Button
        const trustedBtn = document.getElementById('trusted-action-btn');
        let lastPointerDownTrusted = false;
        trustedBtn.addEventListener('pointerdown', (ev) => {
          lastPointerDownTrusted = ev.isTrusted;
        });
        trustedBtn.addEventListener('click', (ev) => {
          const total = Number(trustedBtn.dataset.clickCount || '0') + 1;
          trustedBtn.dataset.clickCount = String(total);
          trustedBtn.dataset.lastClickTrusted = String(ev.isTrusted);
          trustedBtn.dataset.pointerDownTrusted = String(lastPointerDownTrusted);
          trustedBtn.dataset.userActivation = String(Boolean(navigator.userActivation && navigator.userActivation.isActive));
          if (!ev.isTrusted) {
            trustedBtn.dataset.rejectedUntrusted = 'true';
            return;
          }
          const trustedTotal = Number(trustedBtn.dataset.trustedClickCount || '0') + 1;
          trustedBtn.dataset.trustedClickCount = String(trustedTotal);
        });

        // 2. OAuth window.open + window.opener.postMessage listener
        const oauthStatus = document.getElementById('oauth-status');
        document.getElementById('oauth-login-btn').addEventListener('click', () => {
          const popup = window.open('/oauth/popup?state=lasso_oauth_2026', 'lasso_oauth', 'width=520,height=700');
          window.__lastOpenedPopup = popup;
          oauthStatus.dataset.popupNonNull = String(Boolean(popup));
          if (popup) {
            const timer = setInterval(() => {
              if (popup.closed) {
                oauthStatus.dataset.popupClosed = 'true';
                clearInterval(timer);
              }
            }, 25);
          }
        });
        document.getElementById('external-link-btn').addEventListener('click', () => {
          window.open('https://example.org/docs', '_blank');
        });

        window.addEventListener('message', (ev) => {
          if (ev.origin !== location.origin) return;
          if (ev.data && ev.data.type === 'lasso-oauth-callback') {
            oauthStatus.dataset.received = 'true';
            oauthStatus.dataset.payload = JSON.stringify(ev.data);
          }
        });

        // 3. ProseMirror Simulator (mirrors ChatGPT #prompt-textarea behavior)
        const pmEditor = document.getElementById('prompt-textarea');
        const pmSendBtn = document.getElementById('pm-send-btn');
        function renderProseMirrorLines(lines) {
          pmEditor.innerHTML = '';
          const normalized = lines.length ? lines : [''];
          for (const line of normalized) {
            const p = document.createElement('p');
            if (line === '') {
              const br = document.createElement('br');
              br.className = 'ProseMirror-trailingBreak';
              p.appendChild(br);
            } else {
              p.appendChild(document.createTextNode(line));
            }
            pmEditor.appendChild(p);
          }
          const hasText = normalized.some(l => l.length > 0);
          pmSendBtn.disabled = !hasText;
        }
        window.__resetProseMirror = () => {
          window.__pmPrematureEnterSubmits = 0;
          document.getElementById('pm-enter-submits').textContent = '0';
          renderProseMirrorLines(['']);
        };
        pmEditor.addEventListener('keydown', (ev) => {
          // Real ChatGPT submits on bare Enter without Shift!
          if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
            ev.preventDefault();
            window.__pmPrematureEnterSubmits++;
            document.getElementById('pm-enter-submits').textContent = String(window.__pmPrematureEnterSubmits);
          }
        });
        pmEditor.addEventListener('paste', (ev) => {
          const text = ev.clipboardData ? ev.clipboardData.getData('text/plain') : '';
          ev.preventDefault();
          const normalized = text.replace(/\r\n?/g, '\n');
          renderProseMirrorLines(normalized.split('\n'));
        });
        pmEditor.addEventListener('input', () => {
          pmSendBtn.disabled = (pmEditor.textContent || '').trim().length === 0;
        });

        // 4. Quill Simulator (mirrors Gemini .ql-editor behavior)
        const qlEditor = document.getElementById('quill-editor');
        const qlSendBtn = document.getElementById('ql-send-btn');
        function renderQuillLines(lines) {
          qlEditor.innerHTML = '';
          const normalized = lines.length ? lines : [''];
          for (const line of normalized) {
            const p = document.createElement('p');
            if (line === '') {
              p.appendChild(document.createElement('br'));
            } else {
              p.appendChild(document.createTextNode(line));
            }
            qlEditor.appendChild(p);
          }
          const hasText = normalized.some(l => l.length > 0);
          qlSendBtn.disabled = !hasText;
        }
        window.__resetQuill = () => {
          window.__qlPrematureEnterSubmits = 0;
          document.getElementById('ql-enter-submits').textContent = '0';
          renderQuillLines(['']);
        };
        qlEditor.addEventListener('keydown', (ev) => {
          if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
            ev.preventDefault();
            window.__qlPrematureEnterSubmits++;
            document.getElementById('ql-enter-submits').textContent = String(window.__qlPrematureEnterSubmits);
          }
        });
        qlEditor.addEventListener('paste', (ev) => {
          const text = ev.clipboardData ? ev.clipboardData.getData('text/plain') : '';
          ev.preventDefault();
          const normalized = text.replace(/\r\n?/g, '\n');
          renderQuillLines(normalized.split('\n'));
        });
        qlEditor.addEventListener('input', () => {
          qlSendBtn.disabled = (qlEditor.textContent || '').trim().length === 0;
        });

        // 5. File Upload Trigger & SHA-256 Digest Inspector
        const uploadTrigger = document.getElementById('upload-trigger-btn');
        const hiddenFileInput = document.getElementById('hidden-file-input');
        const attachmentBox = document.getElementById('attachment-box');

        uploadTrigger.addEventListener('click', () => {
          hiddenFileInput.click();
        });

        hiddenFileInput.addEventListener('change', async () => {
          const file = hiddenFileInput.files && hiddenFileInput.files[0];
          if (!file) return;
          const buf = await file.arrayBuffer();
          const hashBuf = await crypto.subtle.digest('SHA-256', buf);
          const sha256 = Array.from(new Uint8Array(hashBuf))
            .map(b => b.toString(16).padStart(2, '0'))
            .join('');
          const info = {
            name: file.name,
            type: file.type,
            size: file.size,
            sha256: sha256
          };
          attachmentBox.innerHTML = '';
          const chip = document.createElement('div');
          chip.id = 'uploaded-file-chip';
          chip.setAttribute('data-testid', 'attachment-item');
          chip.dataset.uploadJson = JSON.stringify(info);
          chip.textContent = file.name + ' (' + file.size + ' bytes)';
          attachmentBox.appendChild(chip);
          pmSendBtn.disabled = false;
        });
      </script>
    </body>
    </html>
    """#
}
