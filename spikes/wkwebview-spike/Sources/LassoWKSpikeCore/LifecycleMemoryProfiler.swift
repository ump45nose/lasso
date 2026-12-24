import AppKit
import Darwin
import Foundation
import SwiftUI
import WebKit

public struct ProcessMemoryEntry: Codable, Sendable {
    public let pid: Int32
    public let ppid: Int32
    public let responsiblePID: Int32
    public let name: String
    public let role: String
    public let rssKiB: Int
    public let physicalFootprintKiB: Int

    public var rssMiB: Double { Double(rssKiB) / 1024.0 }
    public var physicalFootprintMiB: Double { Double(physicalFootprintKiB) / 1024.0 }
}

public struct PhaseMemorySnapshot: Codable, Sendable {
    public let phaseId: String
    public let description: String
    public let elapsedSecondsSincePhaseStart: Double
    public let processCount: Int
    public let webkitHelperCount: Int
    public let totalRSSKiB: Int
    public let totalPhysicalFootprintKiB: Int
    public let processes: [ProcessMemoryEntry]

    public var totalRSSMiB: Double { Double(totalRSSKiB) / 1024.0 }
    public var totalPhysicalFootprintMiB: Double { Double(totalPhysicalFootprintKiB) / 1024.0 }
}

public struct ThreePhaseLifecycleReport: Codable, Sendable {
    public let hostPID: Int32
    public let phase1NativeOnly: PhaseMemorySnapshot
    public let phase2aSingleWebView: PhaseMemorySnapshot
    public let phase2bDualIsolatedWebViews: PhaseMemorySnapshot
    public let phase3aViewsDestroyedStoresHeld: PhaseMemorySnapshot
    public let phase3bAllReleasedTimeline: [PhaseMemorySnapshot]
    public let phase3FinalSettled: PhaseMemorySnapshot
}

public enum LifecycleMemoryProfiler {
    private typealias RespGetFn = @convention(c) (pid_t) -> pid_t
    private typealias RespDisclaimFn = @convention(c) (UnsafeMutablePointer<posix_spawnattr_t?>, Int32) -> Int32

    private static let respGet: RespGetFn? = {
        guard let sym = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "responsibility_get_pid_responsible_for_pid") else {
            return nil
        }
        return unsafeBitCast(sym, to: RespGetFn.self)
    }()

    private static let respDisclaim: RespDisclaimFn? = {
        guard let sym = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "responsibility_spawnattrs_setdisclaim") else {
            return nil
        }
        return unsafeBitCast(sym, to: RespDisclaimFn.self)
    }()

    public static func responsiblePID(for pid: pid_t) -> pid_t {
        respGet?(pid) ?? -1
    }

    /// Queries exact macOS kernel Physical Footprint (`ri_phys_footprint`) via `proc_pid_rusage`,
    /// falling back to a bounded `vmmap -summary <pid>` only if `proc_pid_rusage` returns 0.
    public static func queryPhysicalFootprintKiB(pid: pid_t) -> Int {
        var rusage = rusage_info_v4()
        let rc = withUnsafeMutablePointer(to: &rusage) { ptr -> Int32 in
            ptr.withMemoryRebound(to: rusage_info_t?.self, capacity: 1) { rusagePtr in
                proc_pid_rusage(pid, RUSAGE_INFO_V4, rusagePtr)
            }
        }
        if rc == 0 && rusage.ri_phys_footprint > 0 {
            return Int(rusage.ri_phys_footprint / 1024)
        }

        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/usr/bin/vmmap")
        proc.arguments = ["-summary", "\(pid)"]
        let outPipe = Pipe()
        proc.standardOutput = outPipe
        proc.standardError = FileHandle.nullDevice
        do {
            try proc.run()
        } catch {
            return 0
        }
        let deadline = Date().addingTimeInterval(3.0)
        while proc.isRunning && Date() < deadline {
            Thread.sleep(forTimeInterval: 0.05)
        }
        if proc.isRunning {
            proc.terminate()
            Thread.sleep(forTimeInterval: 0.1)
            if proc.isRunning { kill(proc.processIdentifier, SIGKILL) }
            return 0
        }
        let data = outPipe.fileHandleForReading.readDataToEndOfFile()
        guard let text = String(data: data, encoding: .utf8) else { return 0 }

        for line in text.split(separator: "\n") {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.hasPrefix("Physical footprint:") {
                let valuePart = trimmed.replacingOccurrences(of: "Physical footprint:", with: "")
                    .trimmingCharacters(in: .whitespaces)
                let token = valuePart.split(separator: " ").first.map(String.init) ?? ""
                return parseMemoryTokenToKiB(token)
            }
        }
        return 0
    }

    public static func parseMemoryTokenToKiB(_ token: String) -> Int {
        guard !token.isEmpty else { return 0 }
        let last = token.last!
        let numberPart: String
        let multiplierKiB: Double
        switch last {
        case "K", "k":
            numberPart = String(token.dropLast())
            multiplierKiB = 1.0
        case "M", "m":
            numberPart = String(token.dropLast())
            multiplierKiB = 1024.0
        case "G", "g":
            numberPart = String(token.dropLast())
            multiplierKiB = 1024.0 * 1024.0
        case "B", "b":
            numberPart = String(token.dropLast())
            multiplierKiB = 1.0 / 1024.0
        default:
            numberPart = token
            multiplierKiB = 1.0 / 1024.0
        }
        guard let val = Double(numberPart) else { return 0 }
        return Int((val * multiplierKiB).rounded())
    }

    /// Captures all processes belonging to `rootPID` (matching `pid == rootPID`, `ppid == rootPID`,
    /// or macOS Activity Monitor's `responsibility_get_pid_responsible_for_pid(pid) == rootPID`).
    public static func captureSnapshot(
        rootPID: pid_t,
        phaseId: String,
        description: String,
        elapsed: Double = 0.0
    ) -> PhaseMemorySnapshot {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/bin/ps")
        proc.arguments = ["-axo", "pid=,ppid=,rss=,comm="]
        let pipe = Pipe()
        proc.standardOutput = pipe
        proc.standardError = Pipe()
        try? proc.run()
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        proc.waitUntilExit()

        let text = String(data: data, encoding: .utf8) ?? ""
        var entries: [ProcessMemoryEntry] = []

        for rawLine in text.split(separator: "\n") {
            let trimmed = rawLine.trimmingCharacters(in: .whitespaces)
            guard !trimmed.isEmpty else { continue }
            let parts = trimmed.split(maxSplits: 3, omittingEmptySubsequences: true, whereSeparator: { $0 == " " || $0 == "\t" })
            guard parts.count >= 4,
                  let pid = Int32(parts[0]),
                  let ppid = Int32(parts[1]),
                  let rssKiB = Int(parts[2])
            else { continue }

            let commPath = String(parts[3])
            let resp = responsiblePID(for: pid)
            guard pid == rootPID || ppid == rootPID || resp == rootPID else { continue }

            let baseName = URL(fileURLWithPath: commPath).lastPathComponent
            // Exclude transient measurement tools if any
            if baseName == "ps" || baseName == "vmmap" { continue }

            let role: String
            if pid == rootPID {
                role = "Native Host (AppKit/SwiftUI)"
            } else if baseName.contains("WebContent") {
                role = "WebKit WebContent (Renderer/JS)"
            } else if baseName.contains("Networking") {
                role = "WebKit Networking (DataStore/HTTP)"
            } else if baseName.contains("GPU") {
                role = "WebKit GPU (Compositor/Media)"
            } else {
                role = "Helper (\(baseName))"
            }

            let footprintKiB = queryPhysicalFootprintKiB(pid: pid)
            entries.append(
                ProcessMemoryEntry(
                    pid: pid,
                    ppid: ppid,
                    responsiblePID: resp,
                    name: baseName,
                    role: role,
                    rssKiB: rssKiB,
                    physicalFootprintKiB: footprintKiB > 0 ? footprintKiB : rssKiB
                )
            )
        }

        entries.sort { lhs, rhs in
            if lhs.pid == rootPID { return true }
            if rhs.pid == rootPID { return false }
            return lhs.pid < rhs.pid
        }

        let webkitHelpers = entries.filter { $0.pid != rootPID }.count
        let totalRSS = entries.reduce(0) { $0 + $1.rssKiB }
        let totalFootprint = entries.reduce(0) { $0 + $1.physicalFootprintKiB }

        return PhaseMemorySnapshot(
            phaseId: phaseId,
            description: description,
            elapsedSecondsSincePhaseStart: elapsed,
            processCount: entries.count,
            webkitHelperCount: webkitHelpers,
            totalRSSKiB: totalRSS,
            totalPhysicalFootprintKiB: totalFootprint,
            processes: entries
        )
    }

    /// Resolves the built `lasso-wk-spike` executable path for both `swift run` and `swift test`.
    public static func resolveSpikeExecutablePath(packageRoot: URL) -> String? {
        let arg0 = CommandLine.arguments[0]
        if arg0.hasSuffix("/lasso-wk-spike"), FileManager.default.isExecutableFile(atPath: arg0) {
            return arg0
        }
        for bundle in Bundle.allBundles where bundle.bundlePath.hasSuffix(".xctest") {
            let sibling = URL(fileURLWithPath: bundle.bundlePath)
                .deletingLastPathComponent()
                .appendingPathComponent("lasso-wk-spike")
                .path
            if FileManager.default.isExecutableFile(atPath: sibling) {
                return sibling
            }
        }
        let candidates = [
            packageRoot.appendingPathComponent(".build/debug/lasso-wk-spike").path,
            packageRoot.appendingPathComponent(".build/out/Products/Debug/lasso-wk-spike").path,
            packageRoot.appendingPathComponent(".build/arm64-apple-macosx/debug/lasso-wk-spike").path,
            packageRoot.appendingPathComponent(".build/release/lasso-wk-spike").path,
            packageRoot.appendingPathComponent(".build/out/Products/Release/lasso-wk-spike").path
        ]
        return candidates.first { FileManager.default.isExecutableFile(atPath: $0) }
    }

    /// Spawns a fresh, responsibility-disclaimed `lasso-wk-spike --benchmark-child <baseURL>` process
    /// and measures exact process counts, `ps` RSS, and `vmmap` Physical Footprint across all 3 lifecycle phases.
    public static func runThreePhaseBenchmark(baseURL: URL, executablePath: String) throws -> ThreePhaseLifecycleReport {
        var inPipe: [Int32] = [0, 0]   // Parent writes -> Child stdin
        var outPipe: [Int32] = [0, 0]  // Child stdout -> Parent reads
        guard pipe(&inPipe) == 0, pipe(&outPipe) == 0 else {
            throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno), userInfo: [NSLocalizedDescriptionKey: "pipe() failed"])
        }

        var fileActions: posix_spawn_file_actions_t?
        posix_spawn_file_actions_init(&fileActions)
        defer { posix_spawn_file_actions_destroy(&fileActions) }

        posix_spawn_file_actions_adddup2(&fileActions, inPipe[0], STDIN_FILENO)
        posix_spawn_file_actions_adddup2(&fileActions, outPipe[1], STDOUT_FILENO)
        posix_spawn_file_actions_addclose(&fileActions, inPipe[0])
        posix_spawn_file_actions_addclose(&fileActions, inPipe[1])
        posix_spawn_file_actions_addclose(&fileActions, outPipe[0])
        posix_spawn_file_actions_addclose(&fileActions, outPipe[1])

        var spawnAttr: posix_spawnattr_t?
        posix_spawnattr_init(&spawnAttr)
        defer { posix_spawnattr_destroy(&spawnAttr) }

        if let disclaim = respDisclaim {
            let rc = disclaim(&spawnAttr, 1)
            if rc != 0 {
                throw NSError(
                    domain: "LassoWKSpike.Profiler",
                    code: Int(rc),
                    userInfo: [NSLocalizedDescriptionKey: "responsibility_spawnattrs_setdisclaim failed with \(rc)"]
                )
            }
        }

        let args = [executablePath, "--benchmark-child", baseURL.absoluteString]
        let cArgs: [UnsafeMutablePointer<CChar>?] = args.map { strdup($0) } + [nil]
        defer {
            for ptr in cArgs where ptr != nil {
                free(ptr)
            }
        }

        var childPID: pid_t = 0
        let spawnRC = cArgs.withUnsafeBufferPointer { argBuf in
            posix_spawn(&childPID, executablePath, &fileActions, &spawnAttr, argBuf.baseAddress, environ)
        }
        close(inPipe[0])
        close(outPipe[1])

        let writeFD = inPipe[1]
        let readFD = outPipe[0]
        var writeClosed = false
        defer {
            if !writeClosed { close(writeFD) }
            close(readFD)
            if childPID > 0 {
                var status: Int32 = 0
                let waited = waitpid(childPID, &status, WNOHANG)
                if waited == 0 {
                    kill(childPID, SIGTERM)
                    _ = waitpid(childPID, &status, 0)
                }
            }
        }

        guard spawnRC == 0, childPID > 0 else {
            throw NSError(domain: NSPOSIXErrorDomain, code: Int(spawnRC), userInfo: [NSLocalizedDescriptionKey: "posix_spawn failed"])
        }

        var readBuffer = Data()
        func readLine() throws -> String {
            while true {
                if let nlIndex = readBuffer.firstIndex(of: UInt8(ascii: "\n")) {
                    let lineData = readBuffer.subdata(in: 0..<nlIndex)
                    readBuffer.removeSubrange(0...nlIndex)
                    return String(decoding: lineData, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
                }
                var chunk = [UInt8](repeating: 0, count: 1024)
                let n = read(readFD, &chunk, chunk.count)
                if n <= 0 {
                    throw NSError(
                        domain: "LassoWKSpike.Profiler",
                        code: 500,
                        userInfo: [NSLocalizedDescriptionKey: "Benchmark child closed pipe unexpectedly"]
                    )
                }
                readBuffer.append(contentsOf: chunk.prefix(n))
            }
        }

        func sendNext() {
            let msg = Array("NEXT\n".utf8)
            _ = write(writeFD, msg, msg.count)
        }

        func expectReady(_ expectedToken: String) throws {
            while true {
                let line = try readLine()
                if line == "READY:\(expectedToken)" {
                    return
                }
            }
        }

        // Phase 1: Native AppKit + SwiftUI surfaces only (0 WKWebView)
        try expectReady("phase1_native_only")
        let phase1 = captureSnapshot(
            rootPID: childPID,
            phaseId: "Phase 1",
            description: "Native AppKit + SwiftUI Overlay Host Only (0 WKWebView)"
        )
        sendNext()

        // Phase 2a: 1 Active WKWebView (ChatGPT isolated UUID store loaded & JS snapshot ran)
        try expectReady("phase2a_single_wkwebview")
        let phase2a = captureSnapshot(
            rootPID: childPID,
            phaseId: "Phase 2a",
            description: "1 Active WKWebView (ChatGPT UUID Store Loaded + Isolated Bridge)"
        )
        sendNext()

        // Phase 2b: 2 Concurrent WKWebViews (ChatGPT + Gemini isolated UUID stores loaded)
        try expectReady("phase2b_dual_wkwebview")
        let phase2b = captureSnapshot(
            rootPID: childPID,
            phaseId: "Phase 2b",
            description: "2 Concurrent WKWebViews (ChatGPT + Gemini Isolated UUID Stores)"
        )
        sendNext()

        // Phase 3a: All WKWebViews destroyed, while WKWebsiteDataStore references still held (after 1.5s drain)
        try expectReady("phase3a_views_destroyed_stores_held")
        let phase3a = captureSnapshot(
            rootPID: childPID,
            phaseId: "Phase 3a",
            description: "0 WKWebViews (Views Destroyed, WKWebsiteDataStore Refs Still Held @ +1.5s)",
            elapsed: 1.5
        )
        sendNext()

        // Phase 3b: WKWebsiteDataStore references ALSO released -> sample reclamation curve over time
        try expectReady("phase3b_all_released")
        let start3b = Date()
        var timeline3b: [PhaseMemorySnapshot] = []
        let checkpoints: [TimeInterval] = [0.2, 1.5, 3.5, 6.0]
        for targetElapsed in checkpoints {
            let remaining = targetElapsed - Date().timeIntervalSince(start3b)
            if remaining > 0 {
                Thread.sleep(forTimeInterval: remaining)
            }
            let actualElapsed = (Date().timeIntervalSince(start3b) * 10).rounded() / 10.0
            let snap = captureSnapshot(
                rootPID: childPID,
                phaseId: "Phase 3b (+\(String(format: "%.1f", actualElapsed))s)",
                description: "All WKWebViews & WKWebsiteDataStore Refs Released (+\(String(format: "%.1f", actualElapsed))s)",
                elapsed: actualElapsed
            )
            timeline3b.append(snap)
            // If all WebKit XPC helpers have already exited after >=1.5s, capture one final confirmation tick and finish early
            if snap.webkitHelperCount == 0 && actualElapsed >= 1.5 {
                break
            }
        }

        // If helpers are still winding down at +6s, wait up to +12s to check delayed XPC idle exit
        if let last = timeline3b.last, last.webkitHelperCount > 0 {
            for extraTarget in [9.0, 12.0] {
                let remaining = extraTarget - Date().timeIntervalSince(start3b)
                if remaining > 0 {
                    Thread.sleep(forTimeInterval: remaining)
                }
                let actualElapsed = (Date().timeIntervalSince(start3b) * 10).rounded() / 10.0
                let snap = captureSnapshot(
                    rootPID: childPID,
                    phaseId: "Phase 3b (+\(String(format: "%.1f", actualElapsed))s)",
                    description: "All WKWebViews & WKWebsiteDataStore Refs Released (+\(String(format: "%.1f", actualElapsed))s)",
                    elapsed: actualElapsed
                )
                timeline3b.append(snap)
                if snap.webkitHelperCount == 0 { break }
            }
        }

        sendNext()
        close(writeFD)
        writeClosed = true

        var exitStatus: Int32 = 0
        _ = waitpid(childPID, &exitStatus, 0)
        childPID = 0

        let finalSettled = timeline3b.last ?? phase3a
        return ThreePhaseLifecycleReport(
            hostPID: phase1.processes.first?.pid ?? 0,
            phase1NativeOnly: phase1,
            phase2aSingleWebView: phase2a,
            phase2bDualIsolatedWebViews: phase2b,
            phase3aViewsDestroyedStoresHeld: phase3a,
            phase3bAllReleasedTimeline: timeline3b,
            phase3FinalSettled: finalSettled
        )
    }

    // MARK: - Child Mode Executed Inside the Disclaimed Subprocess

    private struct SampleNativeIslandView: View {
        var body: some View {
            HStack(spacing: 10) {
                Circle()
                    .fill(Color.orange)
                    .frame(width: 8, height: 8)
                Text("Lasso Native SwiftUI Island · Ready")
                    .font(.system(size: 12, weight: .medium))
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 8)
            .background(Color.black.opacity(0.88))
            .clipShape(Capsule())
        }
    }

    @MainActor
    public static func runBenchmarkChildProcess(serverURL: URL) async throws {
        AppKitBootstrap.ensureAccessoryApp()

        func signalReadyAndWaitForParent(_ token: String) async {
            let msg = Array("READY:\(token)\n".utf8)
            _ = Darwin.write(STDOUT_FILENO, msg, msg.count)
            await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
                DispatchQueue.global(qos: .userInitiated).async {
                    var byte: UInt8 = 0
                    while Darwin.read(STDIN_FILENO, &byte, 1) == 1 {
                        if byte == UInt8(ascii: "\n") { break }
                    }
                    cont.resume()
                }
            }
        }

        // Phase 1: Pure Native AppKit + SwiftUI Hosting Panel (ZERO WebKit objects instantiated!)
        let nativePanel = LassoNonActivatingPanel(contentRect: NSRect(x: -16_000, y: -16_000, width: 320, height: 80))
        let hostingView = NSHostingView(rootView: SampleNativeIslandView())
        hostingView.frame = NSRect(x: 0, y: 0, width: 320, height: 80)
        let passthrough = PassthroughOverlayContainerView(
            frame: NSRect(x: 0, y: 0, width: 320, height: 80),
            pillRect: NSRect(x: 40, y: 16, width: 240, height: 48)
        )
        passthrough.addSubview(hostingView)
        nativePanel.contentView = passthrough
        nativePanel.orderBack(nil)
        try await Task.sleep(nanoseconds: 250_000_000)

        await signalReadyAndWaitForParent("phase1_native_only")

        // Phase 2a: Create 1st WKWebView (ChatGPT test UUID store), load page & run isolated world bridge
        let uuid1 = UUID()
        let uuid2 = UUID()

        var store1: WKWebsiteDataStore? = WKWebsiteDataStore(forIdentifier: uuid1)
        var host1: OffscreenWebHost? = {
            let cfg = WKWebViewConfiguration()
            cfg.websiteDataStore = store1!
            return OffscreenWebHost(size: CGSize(width: 520, height: 560), configuration: cfg)
        }()
        try await host1!.load(serverURL)
        _ = try await IsolatedBridge.readSnapshot(in: host1!.webView)
        try await IsolatedBridge.fillViaSyntheticPaste(
            in: host1!.webView,
            selector: "#prompt-textarea",
            text: IsolatedBridge.productionMarkdownSample
        )
        try await Task.sleep(nanoseconds: 200_000_000)

        await signalReadyAndWaitForParent("phase2a_single_wkwebview")

        // Phase 2b: Create 2nd WKWebView (Gemini test UUID store) concurrently
        var store2: WKWebsiteDataStore? = WKWebsiteDataStore(forIdentifier: uuid2)
        var host2: OffscreenWebHost? = {
            let cfg = WKWebViewConfiguration()
            cfg.websiteDataStore = store2!
            return OffscreenWebHost(size: CGSize(width: 520, height: 560), configuration: cfg)
        }()
        try await host2!.load(serverURL)
        _ = try await IsolatedBridge.readSnapshot(in: host2!.webView)
        try await IsolatedBridge.fillViaSyntheticPaste(
            in: host2!.webView,
            selector: "#quill-editor",
            text: IsolatedBridge.productionMarkdownSample
        )
        try await Task.sleep(nanoseconds: 200_000_000)

        await signalReadyAndWaitForParent("phase2b_dual_wkwebview")

        // Phase 3a: Destroy BOTH WKWebViews while keeping `store1` & `store2` references alive
        autoreleasepool {
            host1?.teardown()
            host2?.teardown()
            host1 = nil
            host2 = nil
        }
        try await Task.sleep(nanoseconds: 1_500_000_000)

        await signalReadyAndWaitForParent("phase3a_views_destroyed_stores_held")

        // Phase 3b: Release `store1` & `store2` references too; suspending via `await` lets main.swift's
        // outer RunLoop pump XPC teardown events continuously while parent samples reclamation timeline!
        autoreleasepool {
            store1 = nil
            store2 = nil
        }
        await signalReadyAndWaitForParent("phase3b_all_released")

        // Cleanup temporary UUID data stores before exiting
        try? await WKWebsiteDataStore.remove(forIdentifier: uuid1)
        try? await WKWebsiteDataStore.remove(forIdentifier: uuid2)
        nativePanel.orderOut(nil)
        nativePanel.close()
    }
}
