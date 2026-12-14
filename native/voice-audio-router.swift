import CoreAudio
import Foundation
import IOBluetooth

struct OutputDeviceInfo: Codable {
    let id: UInt32
    let uid: String
    let name: String
    let isDefault: Bool
}

struct BluetoothDeviceInfo: Codable {
    let name: String
    let address: String
    let connected: Bool
}

func defaultOutputDeviceID() -> AudioDeviceID {
    var deviceID = AudioDeviceID(0)
    var size = UInt32(MemoryLayout<AudioDeviceID>.size)
    var address = AudioObjectPropertyAddress(
        mSelector: kAudioHardwarePropertyDefaultOutputDevice,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    _ = AudioObjectGetPropertyData(
        AudioObjectID(kAudioObjectSystemObject),
        &address,
        0,
        nil,
        &size,
        &deviceID
    )
    return deviceID
}

func hasOutputStreams(_ deviceID: AudioDeviceID) -> Bool {
    var address = AudioObjectPropertyAddress(
        mSelector: kAudioDevicePropertyStreamConfiguration,
        mScope: kAudioDevicePropertyScopeOutput,
        mElement: kAudioObjectPropertyElementMain
    )
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(deviceID, &address, 0, nil, &size) == noErr, size > 0 else {
        return false
    }
    let raw = UnsafeMutableRawPointer.allocate(byteCount: Int(size), alignment: MemoryLayout<AudioBufferList>.alignment)
    defer { raw.deallocate() }
    let bufferList = raw.bindMemory(to: AudioBufferList.self, capacity: 1)
    guard AudioObjectGetPropertyData(deviceID, &address, 0, nil, &size, bufferList) == noErr else {
        return false
    }
    let buffers = UnsafeMutableAudioBufferListPointer(bufferList)
    return buffers.contains { $0.mNumberChannels > 0 }
}

func stringProperty(_ deviceID: AudioDeviceID, selector: AudioObjectPropertySelector) -> String {
    var address = AudioObjectPropertyAddress(
        mSelector: selector,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    var cfStr: Unmanaged<CFString>?
    var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
    guard AudioObjectGetPropertyData(deviceID, &address, 0, nil, &size, &cfStr) == noErr,
          let value = cfStr?.takeRetainedValue() else {
        return ""
    }
    return value as String
}

func listOutputDevices() -> [OutputDeviceInfo] {
    var address = AudioObjectPropertyAddress(
        mSelector: kAudioHardwarePropertyDevices,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size) == noErr,
          size > 0 else {
        return []
    }
    let count = Int(size) / MemoryLayout<AudioDeviceID>.size
    var deviceIDs = Array(repeating: AudioDeviceID(0), count: count)
    guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &deviceIDs) == noErr else {
        return []
    }
    let currentDefault = defaultOutputDeviceID()
    var results: [OutputDeviceInfo] = []
    for id in deviceIDs where hasOutputStreams(id) {
        let name = stringProperty(id, selector: kAudioObjectPropertyName)
        let uid = stringProperty(id, selector: kAudioDevicePropertyDeviceUID)
        if !name.isEmpty {
            results.append(OutputDeviceInfo(id: id, uid: uid, name: name, isDefault: id == currentDefault))
        }
    }
    return results
}

func setDefaultOutputDevice(hint: String) -> OutputDeviceInfo? {
    let trimmed = hint.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }
    let devices = listOutputDevices()
    let lower = trimmed.lowercased()
    let prefix = String(lower.prefix(7))
    let match =
        devices.first(where: { $0.name.lowercased() == lower || $0.uid.lowercased() == lower }) ??
        devices.first(where: { $0.name.lowercased().contains(lower) }) ??
        (prefix.count >= 4 ? devices.first(where: { $0.name.lowercased().contains(prefix) }) : nil)
    guard let target = match else { return nil }
    var deviceID = target.id
    let size = UInt32(MemoryLayout<AudioDeviceID>.size)
    var address = AudioObjectPropertyAddress(
        mSelector: kAudioHardwarePropertyDefaultOutputDevice,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    let status = AudioObjectSetPropertyData(
        AudioObjectID(kAudioObjectSystemObject),
        &address,
        0,
        nil,
        size,
        &deviceID
    )
    return status == noErr ? target : nil
}

func normalizeBluetoothAddress(_ raw: String) -> String {
    raw.lowercased()
        .replacingOccurrences(of: ":", with: "-")
        .trimmingCharacters(in: .whitespacesAndNewlines)
}

func listPairedBluetoothDevices() -> [BluetoothDeviceInfo] {
    guard let paired = IOBluetoothDevice.pairedDevices() as? [IOBluetoothDevice] else {
        return []
    }
    return paired.map { dev in
        BluetoothDeviceInfo(
            name: dev.name ?? "",
            address: dev.addressString ?? "",
            connected: dev.isConnected()
        )
    }
}

func connectBluetooth(target: String, timeoutSeconds: Double) -> Bool {
    let normTarget = normalizeBluetoothAddress(target)
    guard !normTarget.isEmpty else { return false }
    guard let paired = IOBluetoothDevice.pairedDevices() as? [IOBluetoothDevice] else {
        return false
    }
    guard let device = paired.first(where: {
        normalizeBluetoothAddress($0.addressString ?? "") == normTarget ||
        ($0.name ?? "").lowercased() == normTarget ||
        ($0.name ?? "").lowercased().contains(normTarget)
    }) else {
        return false
    }
    if device.isConnected() {
        return true
    }
    let timeoutVal = UInt16(max(1000, min(15000, Int(timeoutSeconds * 1000.0))))
    let status = device.openConnection(nil, withPageTimeout: timeoutVal, authenticationRequired: false)
    if status == kIOReturnSuccess && device.isConnected() {
        return true
    }
    let deadline = Date().addingTimeInterval(timeoutSeconds)
    while Date() < deadline {
        if device.isConnected() {
            return true
        }
        Thread.sleep(forTimeInterval: 0.2)
    }
    return device.isConnected()
}

func printJSON<T: Encodable>(_ value: T) {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.withoutEscapingSlashes]
    if let data = try? encoder.encode(value), let text = String(data: data, encoding: .utf8) {
        print(text)
    }
}

let args = Array(CommandLine.arguments.dropFirst())
guard let cmd = args.first else {
    fputs("Usage: voicepet-audio-router <list-outputs|get-output|set-output|list-bluetooth|connect-bluetooth|notify>\n", stderr)
    exit(2)
}

switch cmd {
case "notify":
    guard args.count >= 2 else { exit(2) }
    DistributedNotificationCenter.default().postNotificationName(
        NSNotification.Name(args[1]), object: args.count >= 3 ? args[2] : nil,
        userInfo: nil, deliverImmediately: true
    )
case "list-outputs":
    printJSON(listOutputDevices())
case "get-output":
    let current = listOutputDevices().first(where: { $0.isDefault })
    print(current?.name ?? "")
case "set-output":
    guard args.count >= 2 else { exit(2) }
    if let switched = setDefaultOutputDevice(hint: args[1]) {
        printJSON(switched)
    } else {
        exit(1)
    }
case "list-bluetooth":
    printJSON(listPairedBluetoothDevices())
case "connect-bluetooth":
    guard args.count >= 2 else { exit(2) }
    let timeout = args.count >= 3 ? (Double(args[2]) ?? 7.0) : 7.0
    exit(connectBluetooth(target: args[1], timeoutSeconds: timeout) ? 0 : 1)
default:
    fputs("Unknown command: \(cmd)\n", stderr)
    exit(2)
}
