import CoreAudio
import Foundation

// Whether a process is taking in or putting out sound right now, as the
// system's audio server reports it. Asking opens no device and needs no
// permission: it reads the state the server keeps for every process.
enum AudioActivity {
    enum Direction: Sendable {
        case input, output
    }

    // True while `pid` has live input (mic) or output IO going. Cheap enough
    // to call a few times a second; it's two property reads, no IO setup.
    static func isRunning(_ direction: Direction, pid: pid_t) -> Bool {
        guard pid > 0 else { return false }
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyTranslatePIDToProcessObject,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var qualifier = pid
        var process = AudioObjectID(kAudioObjectUnknown)
        var size = UInt32(MemoryLayout<AudioObjectID>.size)
        let found = AudioObjectGetPropertyData(
            AudioObjectID(kAudioObjectSystemObject), &address,
            UInt32(MemoryLayout<pid_t>.size), &qualifier, &size, &process
        )
        // A process that has never touched audio has no object.
        guard found == noErr, process != AudioObjectID(kAudioObjectUnknown) else { return false }
        address.mSelector = direction == .input ? kAudioProcessPropertyIsRunningInput : kAudioProcessPropertyIsRunningOutput
        var running: UInt32 = 0
        size = UInt32(MemoryLayout<UInt32>.size)
        guard AudioObjectGetPropertyData(process, &address, 0, nil, &size, &running) == noErr else { return false }
        return running != 0
    }
}
