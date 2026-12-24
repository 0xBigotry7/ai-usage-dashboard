// In debug builds only: the app people install carries none of this.
#if DEBUG
import AppKit

// What a scripted demo takes from the Mac it runs on, and gives back: its
// turn at the pointer and the keyboard, and the stored preferences as it
// found them. DemoDriver.swift plays the script; this file sees to it that a
// run leaves nothing behind, also when it is cut short.

// One scripted run at a time. A run moves the one pointer, takes the
// keyboard and changes stored preferences, so two at once press each other's
// buttons and undo each other's settings.
struct DemoRunLock {
    // Open for as long as the turn is held. The system lets go of the lock
    // when the process ends, however it ends.
    private let descriptor: Int32

    static var usualPlace: URL {
        FileManager.default.temporaryDirectory.appendingPathComponent("UsageMenuBar-demo-script.lock")
    }

    // Takes the turn, waiting up to that long for a run that has it.
    static func take(waiting seconds: Double, at place: URL = usualPlace) throws -> DemoRunLock {
        let descriptor = open(place.path, O_CREAT | O_RDWR, 0o600)
        guard descriptor >= 0 else {
            throw DemoScriptError(step: nil, message: "cannot open \(place.path): \(String(cString: strerror(errno)))")
        }
        let deadline = Date().addingTimeInterval(seconds)
        var said = false
        while flock(descriptor, LOCK_EX | LOCK_NB) != 0 {
            guard Date() < deadline else {
                close(descriptor)
                let hint = seconds > 0 ? "it was still running after \(JSONValue.describe(seconds)) seconds" : "wait for it, or queue behind it with \(DemoScript.waitFlag) SECONDS"
                throw DemoScriptError(step: nil, message: "another demo script is running on this Mac; \(hint)")
            }
            if !said {
                FileHandle.standardError.write(Data("Demo script: waiting for another demo script to end\n".utf8))
                said = true
            }
            Thread.sleep(forTimeInterval: 0.25)
        }
        return DemoRunLock(descriptor: descriptor)
    }

    func release() {
        flock(descriptor, LOCK_UN)
        close(descriptor)
    }
}

// What it takes to put stored preferences back as a run found them: the
// values to write again, and the names to remove because nothing was stored
// under them. Only what has changed is in it, so that whatever else wrote a
// preference meanwhile (the app itself, open beside its demo) keeps it.
struct DemoUndo {
    private(set) var restore: [String: Any] = [:]
    private(set) var remove: [String] = []

    var isEmpty: Bool { restore.isEmpty && remove.isEmpty }
    var names: [String] { (Array(restore.keys) + remove).sorted() }

    init(from start: [String: Any], to now: [String: Any]) {
        for (name, value) in start {
            if let current = now[name], (current as AnyObject).isEqual(value) { continue }
            restore[name] = value
        }
        remove = now.keys.filter { start[$0] == nil }.sorted()
    }

    // As it is kept in a file while a run plays.
    init?(propertyList: Any) {
        guard let list = propertyList as? [String: Any], let restore = list["restore"] as? [String: Any],
              let remove = list["remove"] as? [String] else { return nil }
        self.restore = restore
        self.remove = remove
    }

    var propertyList: [String: Any] { ["restore": restore, "remove": remove] }
}

// The app's stored preferences as a run found them. A script changes real
// ones (the order of the cards, the width of the sidebar), and the next
// demo, or the app itself, must not start from what a script left behind.
//
// A run that ends puts them back itself. One that is killed cannot, so what
// there is to undo is also kept in a file while the run plays, and the next
// scripted run undoes it before it starts.
@MainActor
final class DemoKeptPreferences {
    private let defaults: UserDefaults
    private let domain: String
    private let journal: URL
    private var start: [String: Any] = [:]
    private var observer: NSObjectProtocol?
    private var written: Data?

    // The preferences put back as this run began, which a run that never
    // ended had left changed.
    private(set) var recovered: [String] = []

    init(defaults: UserDefaults = .standard,
         domain: String = Bundle.main.bundleIdentifier ?? ProcessInfo.processInfo.processName,
         folder: URL = FileManager.default.temporaryDirectory) {
        self.defaults = defaults
        self.domain = domain
        journal = folder.appendingPathComponent("\(domain).demo-script-undo.plist")
        if let data = try? Data(contentsOf: journal),
           let list = try? PropertyListSerialization.propertyList(from: data, format: nil),
           let undo = DemoUndo(propertyList: list) {
            apply(undo)
            recovered = undo.names
        }
        try? FileManager.default.removeItem(at: journal)
        start = stored
        observer = NotificationCenter.default.addObserver(forName: UserDefaults.didChangeNotification, object: defaults, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.keep() }
        }
    }

    private var stored: [String: Any] { defaults.persistentDomain(forName: domain) ?? [:] }

    // Writes down what there is to undo by now.
    func keep() {
        let undo = DemoUndo(from: start, to: stored)
        guard !undo.isEmpty,
              let data = try? PropertyListSerialization.data(fromPropertyList: undo.propertyList, format: .binary, options: 0) else {
            if written != nil { try? FileManager.default.removeItem(at: journal) }
            written = nil
            return
        }
        guard data != written else { return }
        try? data.write(to: journal, options: .atomic)
        written = data
    }

    func restore() {
        if let observer { NotificationCenter.default.removeObserver(observer) }
        observer = nil
        apply(DemoUndo(from: start, to: stored))
        try? FileManager.default.removeItem(at: journal)
        written = nil
    }

    private func apply(_ undo: DemoUndo) {
        for (name, value) in undo.restore { defaults.set(value, forKey: name) }
        for name in undo.remove { defaults.removeObject(forKey: name) }
        // The process may end the next moment; this waits for the values
        // to be handed over.
        CFPreferencesAppSynchronize(domain as CFString)
    }
}
#endif
