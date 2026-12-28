// Metadata only. No pasteboard content, window titles, screen pixels, event tap or audio capture.
import AppKit
import CoreAudio

func property(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector) -> [UInt32]? {
    var address = AudioObjectPropertyAddress(mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(object, &address, 0, nil, &size) == noErr else { return nil }
    var values = [UInt32](repeating: 0, count: Int(size) / 4)
    guard AudioObjectGetPropertyData(object, &address, 0, nil, &size, &values) == noErr else { return nil }
    return values
}

func outputs() -> [UInt32]? {
    guard let objects = property(AudioObjectID(kAudioObjectSystemObject), kAudioHardwarePropertyProcessObjectList) else { return nil }
    var active = [UInt32]()
    for id in objects {
        guard let running = property(id, kAudioProcessPropertyIsRunningOutput)?.first,
              let pid = property(id, kAudioProcessPropertyPID)?.first else { return nil }
        if running != 0 { active.append(pid) }
    }
    return active
}

func motionCounts() -> [UInt32] {
    let motion: [CGEventType] = [.mouseMoved, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged, .tabletPointer]
    return motion.map { CGEventSource.counterForEventType(.hidSystemState, eventType: $0) }
}

// Sample independently of the workload. A byte or EOF on stdin stops the probe.
var input = pollfd(fd: STDIN_FILENO, events: Int16(POLLIN), revents: 0)
var previous = ProcessInfo.processInfo.systemUptime
let anyInput = CGEventType(rawValue: UInt32.max)! // kCGAnyInputEventType
repeat {
    autoreleasepool {
        guard let app = NSWorkspace.shared.frontmostApplication,
              let windows = CGWindowListCopyWindowInfo(.optionOnScreenOnly, kCGNullWindowID) as? [[String: Any]] else { exit(1) }
        let motionBefore = motionCounts()
        guard let cursor = CGEvent(source: nil)?.location else { exit(1) }
        let motionAfter = motionCounts()
        let clipboard = NSPasteboard.general.changeCount
        let now = ProcessInfo.processInfo.systemUptime
        let idle = CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: anyInput)
        let sample: [String: Any] = [
            "motionBefore": motionBefore,
            "motionAfter": motionAfter,
            "front": app.processIdentifier,
            "windows": windows.compactMap { $0[kCGWindowOwnerPID as String] as? Int },
            "cursor": [cursor.x, cursor.y],
            "clipboard": clipboard,
            "inputSincePrevious": idle < now - previous,
            "outputs": outputs() as Any
        ]
        previous = now
        let data = try! JSONSerialization.data(withJSONObject: sample)
        FileHandle.standardOutput.write(data + Data([10]))
    }
} while poll(&input, 1, 90) == 0
