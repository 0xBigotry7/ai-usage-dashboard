// In debug builds only: the app people install carries none of this.
#if DEBUG
import AppKit

// Plays a `--demo-script` against the demo window, the way a hand would
// work it: it finds what a step names in the window's accessibility tree,
// puts the pointer there, and gives the app the mouse and key events that
// would have followed. The events never leave this process, so a run needs
// no Accessibility, Automation or Screen Recording permission and works on
// a build machine.
//
// Two things about the Mac it runs on do change while a script plays. The
// pointer on the screen is moved, because SwiftUI's hover, the tooltips and
// the card drags all go by where the pointer really is and not by what an
// event says. And the demo window takes the keyboard, since a key press
// goes to the key window. The pointer is put back when the run ends, and so
// are the preferences the script changed; DemoRestore.swift has that part.
//
// It is reached from the demo's flags, and from `--live-scripts`, which plays
// the same steps against the app as it really runs; see `follow`.

@MainActor
final class DemoDriver {
    struct Request {
        let script: DemoScript
        let launch: DemoLaunch
        // A live app holds no turn and keeps what it was set to.
        var lock: DemoRunLock?
        var preferences: DemoKeptPreferences?
    }

    // How the app answered a `notch` step.
    enum NotchAnswer {
        case done, noScreen, steppingAside
    }

    // Whether this run plays a script.
    static let isRequested = ProcessInfo.processInfo.arguments.contains(DemoScript.flag)

    // The pause after a step that acts, for the window to redraw and for
    // the app's short animations (0.12 to 0.25 seconds) to finish.
    static let usualSettle: Double = 0.35

    // The run in progress. Nothing else holds the driver, which has to
    // last until the app ends.
    private static var playing: DemoDriver?

    private let window: NSWindow
    private let request: Request
    private let pages: () -> [String]
    private let openPage: (String) -> Void
    private let showNotch: (Bool) -> NotchAnswer
    private var records: [JSONValue] = []
    private var notes: [String] = []
    private var eventNumber = 0
    private var finished = false
    private let pointerAtStart = NSEvent.mouseLocation
    // The step being played, for the record should the app end under it.
    private var underway: (index: Int, step: JSONValue, began: Date)?
    // The step that closed the demo window, once one has.
    private var closedBy: Int?
    // The window a mouse button went down in, until it comes up.
    private var pressedIn: NSWindow?
    private var quitObserver: NSObjectProtocol?
    private var signals: [DispatchSourceSignal] = []

    // Reads the script the arguments name, if they name one, and takes
    // this run's turn at the Mac. A script that cannot be read or is wrong
    // ends the app at once, before any of it is played: half a run is worse
    // than none. So does a run that finds another one playing, whose window
    // this one's would come up over.
    static func requestOrExit(in arguments: [String]) -> Request? {
        do {
            guard let launch = try DemoScript.launch(in: arguments) else { return nil }
            let data: Data
            do {
                data = try Data(contentsOf: launch.script)
            } catch {
                throw DemoScriptError(step: nil, message: "cannot read \(launch.script.path): \(error.localizedDescription)")
            }
            let script = try DemoScript(data: data)
            try script.checkOutput(of: launch)
            do {
                try FileManager.default.createDirectory(at: launch.output, withIntermediateDirectories: true)
            } catch {
                throw DemoScriptError(step: nil, message: "cannot write to \(launch.output.path): \(error.localizedDescription)")
            }
            guard FileManager.default.isWritableFile(atPath: launch.output.path) else {
                throw DemoScriptError(step: nil, message: "cannot write to \(launch.output.path)")
            }
            let lock = try DemoRunLock.take(waiting: launch.wait)
            return Request(script: script, launch: launch, lock: lock, preferences: DemoKeptPreferences())
        } catch {
            FileHandle.standardError.write(Data("Demo script: \(error)\n".utf8))
            exit(2)
        }
    }

    // `pages` lists the names a `page` step may give, and `openPage` shows
    // the page with one of them in the window, as `--demo-page` does.
    // `showNotch` opens or closes the notch panel.
    init(_ request: Request, window: NSWindow, pages: @escaping () -> [String], openPage: @escaping (String) -> Void,
         showNotch: @escaping (Bool) -> NotchAnswer) {
        self.request = request
        self.window = window
        self.pages = pages
        self.openPage = openPage
        self.showNotch = showNotch
    }

    // `--live-scripts folder`, without `--demo`: the app runs with its own
    // collector and data, and stays open. Each script put into the folder as
    // `next.json` is played in turn, and its record is there when it is done.
    static let liveFolder: URL? = {
        let arguments = ProcessInfo.processInfo.arguments
        guard let flag = arguments.firstIndex(of: "--live-scripts"), arguments.indices.contains(flag + 1) else { return nil }
        return URL(fileURLWithPath: arguments[flag + 1], isDirectory: true)
    }()

    private static var liveQuit: DispatchSourceSignal?

    // Such an app may run sealed off from the Mac's preferences, as a second
    // computer. What it was set to then lasts in the folder.
    static func keepLivePreferences() {
        guard let file = liveFolder?.appendingPathComponent("preferences.plist") else { return }
        for (key, value) in NSDictionary(contentsOf: file) as? [String: Any] ?? [:] { UserDefaults.standard.set(value, forKey: key) }
        NotificationCenter.default.addObserver(forName: UserDefaults.didChangeNotification, object: nil, queue: .main) { _ in
            let app = kCFPreferencesCurrentApplication, user = kCFPreferencesCurrentUser, host = kCFPreferencesAnyHost
            guard let keys = CFPreferencesCopyKeyList(app, user, host) else { return }
            (CFPreferencesCopyMultiple(keys, app, user, host) as NSDictionary).write(to: file, atomically: true)
        }
    }

    // The page for the browser goes into `browser.txt`, for whoever plays it.
    static func takesPage(_ url: URL) -> Bool {
        guard let file = liveFolder?.appendingPathComponent("browser.txt") else { return false }
        return (try? url.absoluteString.write(to: file, atomically: true, encoding: .utf8)) != nil
    }

    static func follow(_ folder: URL, window: NSWindow) {
        // `kill` is this app's Quit.
        signal(SIGTERM, SIG_IGN)
        let quit = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
        quit.setEventHandler { NSApp.terminate(nil) }
        quit.resume()
        liveQuit = quit
        Task { @MainActor in
            let next = folder.appendingPathComponent("next.json")
            while true {
                try? await Task.sleep(for: .milliseconds(100))
                guard let data = try? Data(contentsOf: next) else { continue }
                try? FileManager.default.removeItem(at: next)
                do {
                    let request = Request(script: try DemoScript(data: data), launch: DemoLaunch(script: next, output: folder))
                    let driver = DemoDriver(request, window: window, pages: { [] }, openPage: { _ in }, showNotch: { _ in .noScreen })
                    playing = driver
                    _ = await driver.play()
                } catch {
                    try? Data("\(error)".utf8).write(to: folder.appendingPathComponent(DemoScript.recordName), options: .atomic)
                }
            }
        }
    }

    func start() {
        Self.playing = self
        // A step may quit the app (Command-Q), and a run may be stopped from
        // outside (Control-C, a time limit, a dropped connection). Either
        // way what was played is recorded and the Mac is put back. With no
        // queue the block runs where the notice is posted, on the main
        // thread, before the app goes.
        quitObserver = NotificationCenter.default.addObserver(forName: NSApplication.willTerminateNotification, object: nil, queue: nil) { [weak self] _ in
            MainActor.assumeIsolated { self?.cutShort(step: "the app quit during this step", note: "The app quit before the script had ended.") }
        }
        for number in [SIGINT, SIGTERM, SIGHUP] {
            // Left to itself, the signal ends the process before anything
            // here could run.
            signal(number, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: number, queue: .main)
            source.setEventHandler { [weak self] in
                MainActor.assumeIsolated { self?.cutShort(step: "the run was stopped during this step", note: "The run was stopped from outside before the script had ended.") }
            }
            source.resume()
            signals.append(source)
        }
        Task { @MainActor in
            let code = await play()
            if code == 0 { NSApp.terminate(nil) }
            exit(code)
        }
    }

    private func say(_ line: String) {
        FileHandle.standardOutput.write(Data((line + "\n").utf8))
    }

    private func pause(_ seconds: Double) async {
        guard seconds > 0 else { return }
        try? await Task.sleep(for: .seconds(seconds))
    }

    // A pause with the pointer at rest. A hand on a mouse is never quite
    // still, and AppKit counts on it: a tooltip goes up, and the one before
    // it comes down, when the next move arrives. Without these a tooltip
    // shown once stays up for good and no other follows. An open menu is
    // left alone: there a move takes the highlight back from the keyboard.
    private func rest(_ seconds: Double) async {
        var left = seconds
        while left > 0 {
            let slice = min(left, 0.25)
            await pause(slice)
            left -= slice
            let pointer = NSEvent.mouseLocation
            if pressedIn == nil, !isTracking, window(at: pointer) != nil {
                try? post(.mouseMoved, at: pointer, clicks: 0)
            }
        }
    }

    // MARK: The run

    private func play() async -> Int32 {
        await prepare()
        var stopped = false
        for (index, step) in request.script.steps.enumerated() {
            let began = Date()
            underway = (index, step.source, began)
            var outcome: [String: JSONValue] = [:]
            var failure: String?
            let gone = windowGone
            if let gone {
                failure = gone
            } else {
                do {
                    outcome = try await perform(step.action)
                } catch let error as Failure {
                    failure = error.description
                    outcome = error.record
                } catch {
                    failure = error.localizedDescription
                }
                await rest(step.settle ?? (step.action.acts ? Self.usualSettle : 0))
                if closedBy == nil, !windowShows { closedBy = index }
            }
            underway = nil
            add(index: index, step: step.source, outcome: outcome, failure: failure, began: began)
            // With no window there is nothing left to play against.
            if failure != nil, step.required || gone != nil {
                stopped = true
                break
            }
        }
        return finish(stopped: stopped)
    }

    private var windowShows: Bool { window.isVisible && !window.isMiniaturized }

    // Why no step can be played, once the demo window has gone.
    private var windowGone: String? {
        guard !windowShows else { return nil }
        let how = window.isMiniaturized ? "minimised" : "closed"
        return closedBy.map { "the demo window was \(how) by step \($0), so the run ends here" } ?? "the demo window is not on the screen"
    }

    private func add(index: Int, step: JSONValue, outcome: [String: JSONValue], failure: String?, began: Date) {
        var record = outcome
        record["index"] = .number(Double(index))
        record["step"] = step
        record["ok"] = .bool(failure == nil)
        if let failure { record["error"] = .string(failure) }
        record["seconds"] = .number((Date().timeIntervalSince(began) * 1000).rounded() / 1000)
        records.append(.object(record))
        say(Self.line(record))
    }

    // What a hand at the Mac has without asking: the window in front and
    // in the clear, the keyboard, and an accessibility tree to look things
    // up in.
    private func prepare() async {
        let recovered = request.preferences?.recovered ?? []
        if !recovered.isEmpty {
            notes.append("A run that never ended had left stored preferences changed (\(recovered.joined(separator: ", "))); they were put back before this one began.")
        }
        // SwiftUI describes its views to accessibility only once an
        // assistive app has asked, and this is how one asks: VoiceOver sets
        // this attribute on the application. The attribute is in no header,
        // though browsers go by it too, and the message is the informal
        // protocol AppKit had before its properties and still answers; there
        // is no documented way to ask from inside the app. Should a later
        // macOS drop either, the run says so and plays on with what tree
        // there is.
        let ask = NSSelectorFromString("accessibilitySetValue:forAttribute:")
        if NSApp.responds(to: ask) {
            NSApp.perform(ask, with: NSNumber(value: true), with: "AXEnhancedUserInterface" as NSString)
        } else {
            notes.append("This macOS does not take the request that has SwiftUI describe its views, so the tree may list little and elements may not be found.")
        }
        // Run straight from the build folder, the app may not come to the
        // front at all, and its window would never be key.
        if NSApp.activationPolicy() == .prohibited { NSApp.setActivationPolicy(.accessory) }
        NSApp.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)
        await pause(0.3)
        standClear()
        // Wherever the pointer happens to rest, the first picture shows no
        // hover: it starts beside the window.
        await park()
        // A moment for pages that lay out again once they know their width,
        // and for the tree to be built.
        await pause(0.6)
        if !window.isKeyWindow {
            notes.append("The window did not become key: key presses will not arrive, and controls are drawn as in a window behind.")
        }
    }

    // The app ending under the script, or the run stopped from outside:
    // the step in hand is recorded as failed, and the run with it.
    private func cutShort(step reason: String, note: String) {
        guard !finished else { return }
        if let underway {
            add(index: underway.index, step: underway.step, outcome: [:], failure: reason, began: underway.began)
            self.underway = nil
        }
        notes.append(note)
        _ = finish(stopped: true)
        exit(1)
    }

    // Writes the record and puts the Mac back as it was. Once only.
    private func finish(stopped: Bool) -> Int32 {
        guard !finished else { return 0 }
        finished = true
        if let quitObserver { NotificationCenter.default.removeObserver(quitObserver) }
        signals.forEach { $0.cancel() }
        // A pointer that began on the very edge of a screen goes back to
        // just inside it.
        if let home = DemoGeometry.nearest(to: pointerAtStart, onScreens: NSScreen.screens.map(\.frame)) { try? movePointer(to: home) }
        request.preferences?.restore()
        func count(_ field: String, _ value: JSONValue?) -> Int {
            records.filter { if case .object(let record) = $0 { value == nil ? record[field] != nil : record[field] == value } else { false } }.count
        }
        let failed = count("ok", .bool(false))
        let code: Int32 = stopped || (request.launch.strict && failed > 0) ? 1 : 0
        var summary: [String: JSONValue] = [
            "script": .string(request.launch.script.lastPathComponent),
            "ok": .bool(failed == 0 && records.count == request.script.steps.count),
            "played": .number(Double(records.count)),
            "failed": .number(Double(failed)),
            "warnings": .number(Double(count("warning", nil))),
            "stopped": .bool(stopped),
            "exit": .number(Double(code)),
            "steps": .array(records),
        ]
        if !notes.isEmpty { summary["notes"] = .array(notes.map(JSONValue.string)) }
        do {
            try Self.encoded(.object(summary)).write(to: request.launch.output.appendingPathComponent(DemoScript.recordName), options: .atomic)
        } catch {
            FileHandle.standardError.write(Data("Demo script: cannot write \(DemoScript.recordName): \(error.localizedDescription)\n".utf8))
            return 2
        }
        for note in notes { say("note: \(note)") }
        say("\(records.count) of \(request.script.steps.count) steps played, \(failed) failed, exit code \(code)")
        request.lock?.release()
        return code
    }

    private static func encoded(_ value: JSONValue) throws -> Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        return try encoder.encode(value)
    }

    // One line for a step: how it went, what it was, what it found.
    private static func line(_ record: [String: JSONValue]) -> String {
        func text(_ value: JSONValue?) -> String? {
            if case .string(let text)? = value { return text }
            return nil
        }
        var line = record["ok"] == .bool(true) ? "ok  " : "FAIL"
        if case .number(let index)? = record["index"] { line += " \(JSONValue.describe(index))" }
        if case .object(let step)? = record["step"], let verb = text(step["do"]) { line += " \(verb)" }
        if case .object(let matched)? = record["matched"] {
            line += " \(text(matched["role"]) ?? "element")"
            if let name = text(matched["label"]) ?? text(matched["title"]) ?? text(matched["value"]) { line += " \"\(name.prefix(60))\"" }
            if record["disabled"] == .bool(true) { line += " (disabled)" }
        }
        if case .object(let place)? = record["at"], case .number(let x)? = place["x"], case .number(let y)? = place["y"] {
            line += " at \(JSONValue.describe(x)),\(JSONValue.describe(y))"
        }
        if case .object(let hit)? = record["hit"] {
            line += " on \(text(hit["role"]) ?? "element")"
            if let name = text(hit["label"]) ?? text(hit["title"]) ?? text(hit["value"]) { line += " \"\(name.prefix(40))\"" }
        }
        if case .object(let size)? = record["size"], case .number(let width)? = size["width"], case .number(let height)? = size["height"] {
            line += " to \(JSONValue.describe(width)) by \(JSONValue.describe(height))"
        }
        if let via = text(record["via"]), via != "event" { line += " via \(via)" }
        if let file = text(record["file"]) { line += " \(file)" }
        if let warning = text(record["warning"]) { line += " (warning: \(warning))" }
        if let error = text(record["error"]) { line += ": \(error)" }
        return line
    }

    // MARK: Steps

    // Why a step failed, with what it had found out by then.
    private struct Failure: Error, CustomStringConvertible {
        let description: String
        var record: [String: JSONValue] = [:]

        init(_ description: String, record: [String: JSONValue] = [:]) {
            self.description = description
            self.record = record
        }
    }

    // Marks a step that passed and still did less than it seems to.
    private func warned(_ record: [String: JSONValue], _ warning: String) -> [String: JSONValue] {
        var record = record
        if case .string(let earlier)? = record["warning"] {
            record["warning"] = .string(earlier + "; " + warning)
        } else {
            record["warning"] = .string(warning)
        }
        return record
    }

    private func perform(_ action: DemoAction) async throws -> [String: JSONValue] {
        switch action {
        case .wait(let seconds):
            await rest(seconds)
            return [:]
        case .export(let file):
            return try export(to: file)
        case .tree(let file):
            try Self.encoded(tree()).write(to: request.launch.output.appendingPathComponent(file), options: .atomic)
            return ["file": .string(file), "pointer": pointerPlace]
        case .expect(let query, let expectation, let timeout):
            // An animation or a page still loading may take a moment to
            // get there.
            let deadline = Date().addingTimeInterval(timeout)
            while true {
                let outcome = check(query, expectation)
                guard let unmet = outcome.unmet else { return outcome.record }
                guard Date() < deadline else { throw Failure(unmet, record: outcome.record) }
                await pause(0.1)
            }
        case .click(let target, let count, let button, let via):
            await comeForward()
            // A press through accessibility reaches an element that is out
            // of sight as well; the mouse does not.
            let place = try resolve(target, reach: via == .event ? .press : .none, live: true)
            var record = place.record
            if via == .accessibility {
                guard let element = place.element else { throw Failure("a press through accessibility needs an element, not a place") }
                guard (element as AnyObject).accessibilityPerformPress?() == true else {
                    throw Failure("the element takes no press through accessibility: it is no button, or what it does is a gesture of its own", record: record)
                }
                record["via"] = .string("accessibility")
                return record
            }
            try await point(at: place.screen)
            // Before the press, which may open something of the app's own there.
            record = noting(covered: [place.screen], in: record)
            for click in 1...count {
                try post(button == .left ? .leftMouseDown : .rightMouseDown, at: place.screen, clicks: click)
                await pause(0.04)
                try post(button == .left ? .leftMouseUp : .rightMouseUp, at: place.screen, clicks: click)
                await pause(0.04)
            }
            record["via"] = .string("event")
            return record
        case .hover(let target):
            await comeForward()
            let place = try resolve(target, reach: .pointer)
            try await point(at: place.screen)
            guard !isCovered(place.screen) else {
                throw Failure("a window of another app covers that place, so nothing there is hovered; move the demo window with a \"move\" step, or hover elsewhere", record: place.record)
            }
            return place.record.merging(["via": .string("event")]) { _, new in new }
        case .drag(let from, let to, let hold, let steps):
            await comeForward()
            let start = try resolve(from, reach: .press, live: true)
            let end = try resolve(to, reach: .pointer)
            // Known before the press: a drag that could not end would leave
            // the button down.
            guard onScreen(end.screen) else { throw Failure(Self.offScreen) }
            try await point(at: start.screen)
            var record = noting(covered: [start.screen, end.screen], in: start.record)
            try post(.leftMouseDown, at: start.screen, clicks: 1)
            await pause(max(hold, 0.02))
            for place in DemoGeometry.path(from: start.screen, to: end.screen, steps: steps) {
                // Between two screens there may be a gap the pointer jumps.
                guard (try? movePointer(to: place)) != nil else { continue }
                try post(.leftMouseDragged, at: place, clicks: 1)
                // About a frame, as a hand's drag arrives.
                await pause(0.016)
            }
            await pause(0.05)
            try post(.leftMouseUp, at: end.screen, clicks: 1)
            // Letting go is when AppKit looks again at what the pointer is over.
            try post(.mouseMoved, at: end.screen, clicks: 0)
            record["to"] = .object(end.record)
            record["via"] = .string("event")
            return record
        case .scroll(let target, let dx, let dy):
            await comeForward()
            let place = try resolve(target, reach: .press)
            try await point(at: place.screen)
            let views = scrollViews(at: place.screen).filter { Self.canScroll($0, dx: dx, dy: dy) }
            let before = views.map(\.documentVisibleRect.origin)
            try scroll(at: place.screen, dx: dx, dy: dy)
            var record = noting(covered: [place.screen], in: place.record.merging(["via": .string("event")]) { _, new in new })
            // What is no scroll view of AppKit's (the rail of cards slides
            // by a state of its own) has no offset to read, and no word is
            // said of it.
            if !views.isEmpty {
                await pause(0.15)
                let moved = zip(views, before).map { view, before in
                    CGPoint(x: view.documentVisibleRect.minX - before.x, y: view.documentVisibleRect.minY - before.y)
                }.first { $0 != .zero } ?? .zero
                record["scrolled"] = JSONValue.point(moved)
                if moved == .zero { record = warned(record, "the scroll view there did not move: it is at its end") }
            }
            return record
        case .key(let key):
            await comeForward()
            let before = keyboard()
            try press(key)
            // Long enough for the press to be taken from the queue.
            await pause(0.08)
            let after = keyboard()
            var record: [String: JSONValue] = [
                "via": .string("event"),
                "focus": .object(["before": .object(before.record), "after": .object(after.record), "moved": .bool(before.record != after.record)]),
            ]
            if !before.held { record = warned(record, Self.unheld) }
            // Tab is DemoKey's code 48.
            if key.keyCode == 48, !NSApp.isFullKeyboardAccessEnabled {
                record = warned(record, "Keyboard navigation is off in this Mac's settings, so Tab stops at text fields and lists only")
            }
            return record
        case .type(let text):
            await comeForward()
            // On a locked Mac no window is ever key; the focused field still takes text.
            if NSApp.keyWindow == nil, let field = stage.lazy.compactMap({ $0.firstResponder as? NSTextView }).first {
                field.insertText(text, replacementRange: field.selectedRange())
                return ["via": .string("insertion")]
            }
            let before = keyboard()
            for character in text {
                try press(DemoKey.typed(character))
                await pause(0.01)
            }
            let record: [String: JSONValue] = ["via": .string("event"), "focus": .object(["before": .object(before.record)])]
            return before.held ? record : warned(record, Self.unheld)
        case .page(let id):
            let names = pages()
            guard names.contains(id) else {
                throw Failure("\"\(id)\" is no page of the demo; the pages are \(names.joined(separator: ", "))")
            }
            openPage(id)
            // The new page comes up under a pointer that no step put there.
            await park()
            return [:]
        case .resize(let width, let height):
            let now = geometry.content.size
            let asked = NSSize(width: width ?? now.width, height: height ?? now.height)
            let least = window.contentMinSize
            // No larger than the screen has room for: the pointer cannot
            // reach what is off it.
            let room = (window.screen ?? NSScreen.main)?.visibleFrame ?? window.frame
            let chrome = NSSize(width: window.frame.width - now.width, height: window.frame.height - now.height)
            let corner = CGPoint(x: window.frame.minX, y: window.frame.maxY)
            window.setContentSize(NSSize(width: min(max(least.width, asked.width), room.width - chrome.width),
                                         height: min(max(least.height, asked.height), room.height - chrome.height)))
            // From the same corner, and back inside the screen if that
            // pushed it over an edge.
            var frame = window.frame
            frame.origin = CGPoint(x: corner.x, y: corner.y - frame.height)
            window.setFrame(DemoGeometry.kept(frame, inside: room), display: true)
            standClear()
            await park()
            // The page may ask for more than the least the window allows.
            let size = geometry.content.size
            var record: [String: JSONValue] = ["size": JSONValue.size(size), "window": place(of: geometry.content)]
            if abs(size.width - asked.width) > 0.5 || abs(size.height - asked.height) > 0.5 {
                record["clamped"] = .bool(true)
                record = warned(record, "the window is not the \(JSONValue.describe(asked.width)) by \(JSONValue.describe(asked.height)) asked for: that is under what the page needs or over what the screen holds")
            }
            return record
        case .move(let x, let y):
            guard let main = NSScreen.screens.first else { throw Failure("there is no screen") }
            let content = geometry.content
            let wanted = DemoGeometry.fromTop(CGRect(x: x, y: y, width: content.width, height: content.height), ofScreenHigh: main.frame.height)
            var frame = window.frame
            frame.origin = CGPoint(x: frame.minX + wanted.minX - content.minX, y: frame.minY + wanted.minY - content.minY)
            let corner = CGPoint(x: wanted.minX, y: wanted.maxY - 1)
            guard let screen = NSScreen.screens.first(where: { $0.frame.contains(corner) }) else {
                throw Failure("that place is on none of the screens; the tree's \"screen\" is the room there is")
            }
            let kept = DemoGeometry.kept(frame, inside: screen.visibleFrame)
            window.setFrame(kept, display: true)
            await park()
            var record: [String: JSONValue] = ["window": place(of: geometry.content)]
            if kept != frame {
                record["clamped"] = .bool(true)
                record = warned(record, "the window was kept inside the screen, short of the place asked for")
            }
            return record
        case .appearance(let value):
            NSApp.appearance = NSAppearance(named: value == .light ? .aqua : .darkAqua)
            return [:]
        case .notch(let open):
            switch showNotch(open) {
            case .done: break
            case .noScreen: throw Failure("there is no screen for the notch panel")
            case .steppingAside: throw Failure("the notch panel is stepping aside for another app's island and did not open")
            }
            // The panel opens on a spring.
            await pause(open ? 0.6 : 0)
            guard open else { return [:] }
            // The panel hangs from the top of the screen, over whatever is
            // there; the window is worked beside it, not under it.
            standClear()
            await park()
            return ["window": place(of: geometry.content)]
        }
    }

    // Whether what a query names is as an `expect` step has it, and if
    // not, in what.
    private func check(_ query: DemoQuery, _ expectation: DemoExpectation) -> (record: [String: JSONValue], unmet: String?) {
        let found = matches(query)
        guard expectation.exists else {
            guard let first = found.first else { return ([:], nil) }
            let many = found.count == 1 ? "an element has" : "\(found.count) elements have"
            return (["matched": .object(first.fields)], "\(many) \(query.summary), where none was expected")
        }
        do {
            let one = try choose(among: found, for: query)
            var record: [String: JSONValue] = ["matched": .object(one.fields)]
            if one.off { record["disabled"] = .bool(true) }
            return (record, expectation.unmet(by: one.fields).map { "the element with \(query.summary) is not as expected: \($0)" })
        } catch {
            return ([:], (error as? Failure)?.description ?? error.localizedDescription)
        }
    }

    // MARK: Windows and places

    private var geometry: DemoGeometry {
        let content = window.contentView.map { $0.convert($0.bounds, to: nil) } ?? NSRect(origin: .zero, size: window.frame.size)
        return DemoGeometry(content: window.convertToScreen(content))
    }

    // A frame on the screen as a script counts it: from the top-left corner
    // of the main screen, where `move` counts from too.
    private func place(of frame: CGRect) -> JSONValue {
        JSONValue.rect(DemoGeometry.fromTop(frame, ofScreenHigh: NSScreen.screens.first?.frame.height ?? 0))
    }

    private var pointerPlace: JSONValue {
        JSONValue.point(geometry.scriptPoint(fromScreen: NSEvent.mouseLocation))
    }

    // The app's windows that are showing, front to back: the demo window,
    // and whatever is open over it (a sheet, a popover, a menu, a tooltip).
    private var stage: [NSWindow] {
        func shows(_ window: NSWindow) -> Bool { window.isVisible && window.alphaValue > 0 && !window.frame.isEmpty }
        let numbers = NSWindow.windowNumbers(options: []) ?? []
        var ordered = numbers.compactMap { NSApp.window(withWindowNumber: $0.intValue) }.filter(shows)
        for other in NSApp.windows where shows(other) && !ordered.contains(where: { $0 === other }) { ordered.append(other) }
        return ordered
    }

    // The window of the app that a press at that place lands in. The
    // system is asked, since only it knows where a window is clear glass
    // that lets the mouse through, as most of the open notch panel is. The
    // windows of other apps that lie over the place are passed by: a press
    // made here arrives under them.
    private func window(at screen: CGPoint) -> NSWindow? {
        var above = 0
        // More windows than any place is under: a list that loops still ends.
        for _ in 0..<64 {
            let number = NSWindow.windowNumber(at: screen, belowWindowWithWindowNumber: above)
            guard number != 0 else { return nil }
            if let ours = NSApp.window(withWindowNumber: number) { return ours }
            above = number
        }
        return nil
    }

    // The number of the other app's window that is in front at a place.
    private func stranger(at screen: CGPoint) -> Int? {
        let front = NSWindow.windowNumber(at: screen, belowWindowWithWindowNumber: 0)
        return front != 0 && NSApp.window(withWindowNumber: front) == nil ? front : nil
    }

    // Whether a window of another app lies over that place of ours: a
    // floating palette, say. What is hovered is decided by the frontmost
    // window under the pointer, so nothing of this app is hovered there,
    // whatever events it is given; a press still arrives.
    private func isCovered(_ screen: CGPoint) -> Bool {
        stranger(at: screen) != nil && window(at: screen) != nil
    }

    // Marks a step that acted at a covered place.
    private func noting(covered places: [CGPoint], in record: [String: JSONValue]) -> [String: JSONValue] {
        guard places.contains(where: isCovered) else { return record }
        return warned(record.merging(["covered": .bool(true)]) { _, new in new },
                      "a window of another app covers that place: the press arrives under it, but hover and whatever else follows the pointer do not")
    }

    // The places of a grid over a frame, a step apart.
    private static func grid(over frame: CGRect, every step: CGFloat) -> [CGPoint] {
        stride(from: frame.minX + step / 2, to: frame.maxX, by: step).flatMap { x in
            stride(from: frame.minY + step / 2, to: frame.maxY, by: step).map { y in CGPoint(x: x, y: y) }
        }
    }

    // Moves the window out from under other apps' windows, and from under
    // the app's own notch panel, if this screen has a place clear of them.
    // A palette that floats over everything takes the pointer from whatever
    // is under it, and a build machine tends to have one open in the middle
    // of the screen.
    private func standClear() {
        guard let room = (window.screen ?? NSScreen.main)?.visibleFrame else { return }
        let frame = window.frame
        // Where the window stands, whatever the system finds in front of it
        // is in the way. Elsewhere a window of another app is in the way
        // only if it is in front of this one now; any other goes behind
        // when this window arrives. The system lists the windows in front
        // by number, without naming them, which needs no permission.
        let list = CGWindowListCopyWindowInfo([.optionOnScreenAboveWindow], CGWindowID(window.windowNumber)) as? [[String: Any]] ?? []
        let inFront = Set(list.compactMap { $0[kCGWindowNumber as String] as? Int })
        func inTheWay(at origin: CGPoint) -> Int {
            let standing = origin == frame.origin
            return Self.grid(over: CGRect(origin: origin, size: frame.size), every: 40).filter { place in
                let front = NSWindow.windowNumber(at: place, belowWindowWithWindowNumber: 0)
                if let ours = NSApp.window(withWindowNumber: front) { return ours !== window }
                return front != 0 && (standing || inFront.contains(front))
            }.count
        }
        // Places across the room the screen has, row by row from its
        // top-left corner.
        let spare = CGSize(width: max(0, room.width - frame.width), height: max(0, room.height - frame.height))
        var best = (origin: frame.origin, count: inTheWay(at: frame.origin))
        for row in 0...3 {
            for column in 0...6 where best.count > 0 {
                let origin = CGPoint(x: room.minX + spare.width * CGFloat(column) / 6,
                                     y: room.maxY - frame.height - spare.height * CGFloat(row) / 3)
                let count = inTheWay(at: origin)
                if count < best.count { best = (origin, count) }
            }
        }
        if best.origin != frame.origin {
            window.setFrameOrigin(best.origin)
            let note = "Another window lay over the demo window, which was moved clear of it; the tree's \"window\" says where it is."
            if !notes.contains(note) { notes.append(note) }
        }
        if best.count > 0 {
            let note = "Another window covers part of the demo window, here and at every other place tried on this screen. The tree's \"covered\" says which part; hover does nothing there."
            if !notes.contains(note) { notes.append(note) }
        }
    }

    // The parts of the window's content that other apps' windows lie over,
    // to the 20 points of the grid they are found with.
    private func coveredParts(_ geometry: DemoGeometry) -> [CGRect] {
        let step: CGFloat = 20
        var parts: [Int: CGRect] = [:]
        for place in Self.grid(over: geometry.content, every: step) {
            guard let number = stranger(at: place) else { continue }
            let cell = CGRect(x: place.x - step / 2, y: place.y - step / 2, width: step, height: step)
            parts[number] = parts[number].map { $0.union(cell) } ?? cell
        }
        return parts.sorted { $0.key < $1.key }.map { geometry.scriptRect(fromScreen: $0.value.intersection(geometry.content)) }
    }

    private func onScreen(_ point: CGPoint) -> Bool {
        NSScreen.screens.contains { $0.frame.insetBy(dx: 1, dy: 1).contains(point) }
    }

    // Puts the pointer beside the window, over nothing of the app's, so
    // that what is hovered is what a step hovered.
    private func park() async {
        let frame = window.frame
        let beside = [CGPoint(x: frame.maxX + 24, y: frame.midY), CGPoint(x: frame.minX - 24, y: frame.midY),
                      CGPoint(x: frame.midX, y: frame.minY - 24), CGPoint(x: frame.midX, y: frame.maxY + 24)]
        guard let place = beside.first(where: { onScreen($0) && window(at: $0) == nil }) else {
            let note = "The window leaves no room beside it on the screen for the pointer to rest, so pictures may show a hover no step asked for."
            if !notes.contains(note) { notes.append(note) }
            return
        }
        try? await point(at: place)
    }

    private struct Place {
        let screen: CGPoint
        let record: [String: JSONValue]
        let element: NSObject?
    }

    private struct Found {
        let element: NSObject
        // The window of the app it is in.
        let window: NSWindow
        let fields: [String: JSONValue]
        let role: String?
        let frame: CGRect
        // What the scroll areas it lies in leave to be seen of the window.
        let clip: CGRect?
        // Whether it is switched off.
        let off: Bool
        // Whether it is in a menu. The tree has an open menu under the
        // button that opened it, and the screen has it in a window of its
        // own.
        let inMenu: Bool
    }

    // How a step gets at its place.
    private enum Reach {
        // By a press, which lands only in a window of the app.
        case press
        // By the pointer, which goes anywhere on the screen.
        case pointer
        // Not by the mouse at all.
        case none
    }

    private static func shown(_ point: CGPoint) -> String {
        "\(JSONValue.tenths(point.x).shown),\(JSONValue.tenths(point.y).shown)"
    }

    // `live` asks that an element be one that takes a press.
    private func resolve(_ target: DemoTarget, reach: Reach, live: Bool = false) throws -> Place {
        let geometry = self.geometry
        switch target {
        case .point(let point):
            let screen = geometry.screenPoint(point)
            var record: [String: JSONValue] = ["at": JSONValue.point(point)]
            let under = window(at: screen)
            if reach == .press, under == nil {
                let size = geometry.content.size
                var message = "\(Self.shown(point)) is outside the window, whose content is \(JSONValue.tenths(size.width).shown) by \(JSONValue.tenths(size.height).shown) points"
                // The likeliest way to get there: a place measured on a picture.
                let scale = window.backingScaleFactor
                if scale != 1 { message += "; a picture has \(JSONValue.describe(scale)) pixels to the point, so a place read off one is divided by \(JSONValue.describe(scale))" }
                throw Failure(message, record: record)
            }
            // What a press there lands on, which a place alone does not say.
            if let under, let hit = DemoTree.element(at: point, in: node(under, geometry: geometry)) { record["hit"] = .object(hit) }
            return Place(screen: screen, record: record, element: nil)
        case .element(let query):
            let found = matches(query)
            guard !found.isEmpty else { throw Failure("nothing on screen has \(query.summary)") }
            let chosen = try choose(among: found, for: query)
            guard chosen.frame.width > 0, chosen.frame.height > 0 else { throw Failure("the element with \(query.summary) has no size") }
            let place = CGPoint(x: chosen.frame.midX + query.offset.width, y: chosen.frame.midY + query.offset.height)
            let screen = geometry.screenPoint(place)
            var record: [String: JSONValue] = ["matched": .object(chosen.fields), "at": JSONValue.point(place)]
            if chosen.off { record["disabled"] = .bool(true) }
            let named = "the element with \(query.summary)"
            if live, chosen.off {
                throw Failure("\(named) is disabled, so a press does nothing. Of the settings, a demo has only Appearance switched on", record: record)
            }
            if reach != .none {
                // The tree also lists what has scrolled or slid out of
                // sight, and a press there lands on whatever is in view.
                if let clip = chosen.clip, !clip.contains(place) {
                    throw Failure("\(named) is at \(Self.shown(place)), scrolled out of the part of its scroll area that shows (\(Self.shown(clip.origin)), \(JSONValue.tenths(clip.width).shown) by \(JSONValue.tenths(clip.height).shown)); bring it into view first", record: record)
                }
                guard let under = window(at: screen) else {
                    throw Failure("\(named) is at \(Self.shown(place)), outside the window; bring it into view first", record: record)
                }
                guard under === chosen.window || chosen.inMenu else {
                    let role = read(under, "accessibilityRole") as? String ?? "a window"
                    throw Failure("\(named) is at \(Self.shown(place)), where another window of the app lies over it (\(role)); close that first", record: record)
                }
            }
            return Place(screen: screen, record: record, element: chosen.element)
        }
    }

    // MARK: The accessibility tree

    // SwiftUI's elements answer the accessibility protocol's messages
    // without declaring the protocol, so each is asked by name.
    private func read(_ element: NSObject, _ getter: String) -> Any? {
        guard element.responds(to: NSSelectorFromString(getter)) else { return nil }
        return element.value(forKey: getter)
    }

    private func children(of element: NSObject) -> [NSObject] {
        NSAccessibility.unignoredChildren(from: read(element, "accessibilityChildren") as? [Any] ?? [])
            .compactMap { $0 as? NSObject }
            // A menu's window lists placeholders with no role and no size;
            // the menu's items are under the button that opened it.
            .filter { read($0, "accessibilityRole") is String }
    }

    // Deeper and larger than any window gets: a tree that loops must
    // still end.
    private static let deepest = 100
    private static let mostElements = 50_000

    // Every element on the stage that a query matches, in the order of the
    // tree.
    private func matches(_ query: DemoQuery) -> [Found] {
        let geometry = self.geometry
        var found: [Found] = []
        for window in stage.reversed() {
            collect(window, in: window, query: query, geometry: geometry, depth: 0, clip: nil, parentOff: false, inMenu: false, into: &found)
        }
        return found
    }

    // The one a step means, or why it cannot be told.
    private func choose(among found: [Found], for query: DemoQuery) throws -> Found {
        guard !found.isEmpty else { throw Failure("nothing on screen has \(query.summary)") }
        if let index = query.index {
            guard found.indices.contains(index) else {
                throw Failure("\(found.count) element\(found.count == 1 ? " has" : "s have") \(query.summary); there is no index \(index)")
            }
            return found[index]
        }
        if let only = DemoQuery.single(amongRoles: found.map(\.role)) { return found[only] }
        let list = found.prefix(8).enumerated().map { index, item in
            "\(index): \(item.role ?? "element") at \(Self.shown(item.frame.origin))"
        }.joined(separator: "; ")
        // A role they all share tells none of them apart.
        let hint = query.role == nil && Set(found.map(\.role)).count > 1 ? "add \"index\" or \"role\"" : "add \"index\""
        throw Failure("\(found.count) elements have \(query.summary); \(hint) (\(list))")
    }

    private func collect(_ element: NSObject, in window: NSWindow, query: DemoQuery, geometry: DemoGeometry, depth: Int,
                         clip: CGRect?, parentOff: Bool, inMenu: Bool, into found: inout [Found]) {
        guard depth < Self.deepest, found.count < Self.mostElements else { return }
        let described = describe(element, geometry: geometry)
        let off = DemoQuery.isOff(role: described.role, enabled: described.enabled, parentOff: parentOff)
        let inMenu = inMenu || described.role == "AXMenu"
        if query.matches(names: described.names, identifier: described.identifier, role: described.role, subrole: described.subrole, help: described.help) {
            found.append(Found(element: element, window: window, fields: described.fields, role: described.role,
                               frame: described.frame ?? .zero, clip: inMenu ? nil : clip, off: off, inMenu: inMenu))
        }
        // A scroll area shows of its content only what is inside its frame.
        var inner = clip
        if described.role == "AXScrollArea", let frame = described.frame {
            inner = DemoGeometry.showing(frame, through: clip.map { [$0] } ?? []) ?? .zero
        }
        for child in children(of: element) {
            collect(child, in: window, query: query, geometry: geometry, depth: depth + 1, clip: inner, parentOff: off, inMenu: inMenu, into: &found)
        }
    }

    private struct Described {
        var fields: [String: JSONValue] = [:]
        var names: [String] = []
        var identifier: String?
        var role: String?
        var subrole: String?
        var help: String?
        var enabled = false
        // Nil for what is not laid out.
        var frame: CGRect?
    }

    private func describe(_ element: NSObject, geometry: DemoGeometry) -> Described {
        var described = Described()
        func text(_ getter: String) -> String? {
            (read(element, getter) as? String).flatMap { $0.isEmpty ? nil : $0 }
        }
        func flag(_ getter: String) -> Bool { (read(element, getter) as? NSNumber)?.boolValue ?? false }
        described.role = text("accessibilityRole")
        if let role = described.role { described.fields["role"] = .string(role) }
        described.subrole = text("accessibilitySubrole")
        if let subrole = described.subrole { described.fields["subrole"] = .string(subrole) }
        if let label = text("accessibilityLabel") {
            described.fields["label"] = .string(label)
            described.names.append(label)
        }
        if let title = text("accessibilityTitle") {
            described.fields["title"] = .string(title)
            described.names.append(title)
        }
        switch read(element, "accessibilityValue") {
        case let text as String:
            described.fields["value"] = .string(text)
            described.names.append(text)
        case let number as NSNumber:
            described.fields["value"] = .number(number.doubleValue)
        case let other?:
            described.fields["value"] = .string(String(describing: other))
        case nil:
            break
        }
        described.help = text("accessibilityHelp")
        if let help = described.help { described.fields["help"] = .string(help) }
        described.identifier = text("accessibilityIdentifier")
        if let identifier = described.identifier { described.fields["identifier"] = .string(identifier) }
        described.enabled = flag("isAccessibilityEnabled")
        described.fields["enabled"] = .bool(described.enabled)
        described.fields["focused"] = .bool(flag("isAccessibilityFocused"))
        described.fields["selected"] = .bool(flag("isAccessibilitySelected"))
        // The tick beside a menu's item is no part of what accessibility's
        // own properties say of it.
        if let item = element as? NSMenuItem { described.fields["checked"] = .bool(item.state == .on) }
        // What is not laid out (a card far along the rail) has a frame
        // that is nowhere, and is listed without one.
        if let onScreen = (read(element, "accessibilityFrame") as? NSValue)?.rectValue,
           [onScreen.minX, onScreen.minY, onScreen.width, onScreen.height].allSatisfy(\.isFinite) {
            let frame = geometry.scriptRect(fromScreen: onScreen)
            described.frame = frame
            described.fields["frame"] = JSONValue.rect(frame)
        }
        return described
    }

    // One window's tree, as the `tree` step writes it.
    private func node(_ root: NSObject, geometry: DemoGeometry) -> JSONValue {
        var count = 0
        func node(_ element: NSObject, depth: Int) -> JSONValue {
            var fields = describe(element, geometry: geometry).fields
            count += 1
            guard depth < Self.deepest, count < Self.mostElements else { return .object(fields) }
            let below = children(of: element).map { node($0, depth: depth + 1) }
            if !below.isEmpty { fields["children"] = .array(below) }
            return .object(fields)
        }
        return node(root, depth: 0)
    }

    private func tree() -> JSONValue {
        let geometry = self.geometry
        var tree: [String: JSONValue] = [
            "size": JSONValue.size(geometry.content.size),
            "window": place(of: geometry.content),
            "pointer": pointerPlace,
            "windows": .array(stage.reversed().map { node($0, geometry: geometry) }),
        ]
        if let screen = window.screen { tree["screen"] = place(of: screen.visibleFrame) }
        let covered = coveredParts(geometry)
        if !covered.isEmpty { tree["covered"] = .array(covered.map(JSONValue.rect)) }
        return .object(tree)
    }

    // MARK: Pointer, mouse and keys

    private static let offScreen = "that place is off the screen, where the pointer cannot go"
    private static let unheld = "nothing in the window holds the keyboard, so the key went to the window alone"

    private func movePointer(to screen: CGPoint) throws {
        guard let main = NSScreen.screens.first, onScreen(screen) else { throw Failure(Self.offScreen) }
        // Quartz counts down from the top of the main screen.
        guard CGWarpMouseCursorPosition(CGPoint(x: screen.x, y: main.frame.maxY - screen.y)) == .success else {
            throw Failure("the pointer could not be moved")
        }
    }

    // Moving the pointer makes no event by itself; the move that follows
    // is what has AppKit work out what the pointer came into and left.
    private func point(at screen: CGPoint) async throws {
        try movePointer(to: screen)
        try post(.mouseMoved, at: screen, clicks: 0)
        await pause(0.05)
    }

    // Another app may have come to the front since the last step (a build
    // machine is seldom idle). Events made here would still reach the
    // window, but it would take them as a window behind does, and a key
    // press would go nowhere.
    private func comeForward() async {
        guard !NSApp.isActive || NSApp.keyWindow == nil else { return }
        NSApp.activate(ignoringOtherApps: true)
        if NSApp.keyWindow == nil { window.makeKeyAndOrderFront(nil) }
        await pause(0.3)
    }

    // Through the app's own queue, like an event from the window server:
    // a control that follows the mouse in a loop of its own (a switch, a
    // slider, a menu) takes the rest of the press from there.
    private func post(_ kind: NSEvent.EventType, at screen: CGPoint, clicks: Int) throws {
        // A drag, and the release that ends it, belong to the window the
        // button went down in, wherever the pointer has got to.
        let target: NSWindow
        switch kind {
        case .leftMouseDown, .rightMouseDown:
            target = window(at: screen) ?? window
            pressedIn = target
        case .leftMouseDragged:
            target = pressedIn ?? window
        case .leftMouseUp, .rightMouseUp:
            target = pressedIn ?? window
            pressedIn = nil
        default:
            target = window(at: screen) ?? window
        }
        let pressed = kind == .leftMouseDown || kind == .rightMouseDown || kind == .leftMouseDragged
        eventNumber += 1
        guard let event = NSEvent.mouseEvent(
            with: kind, location: DemoGeometry.windowPoint(screen, inWindowFramed: target.frame), modifierFlags: [],
            timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: target.windowNumber, context: nil,
            eventNumber: eventNumber, clickCount: clicks, pressure: pressed ? 1 : 0
        ) else { throw Failure("could not make a mouse event") }
        NSApp.postEvent(event, atStart: false)
    }

    // What has the keyboard, for the record of a key step: the first
    // responder of the key window and the element that says it is focused.
    // `held` is whether anything but the window itself would take a key.
    private func keyboard() -> (record: [String: JSONValue], held: Bool) {
        guard let key = NSApp.keyWindow else { return (["window": .null], false) }
        var record: [String: JSONValue] = [:]
        var held = false
        if let responder = key.firstResponder {
            record["responder"] = .string(String(describing: type(of: responder)))
            held = responder !== key
        }
        if let element = focused(under: key, depth: 0) {
            let described = describe(element, geometry: geometry)
            if let role = described.fields["role"] { record["role"] = role }
            if let name = described.fields["label"] ?? described.fields["title"] { record["label"] = name }
            held = true
        }
        // An open menu follows the keys in a loop of its own, whatever the
        // window's first responder is.
        if isTracking {
            record["tracking"] = .bool(true)
            held = true
        }
        return (record, held)
    }

    // The deepest element under one that says it has the focus.
    private func focused(under element: NSObject, depth: Int) -> NSObject? {
        guard depth < Self.deepest else { return nil }
        for child in children(of: element) {
            if let deeper = focused(under: child, depth: depth + 1) { return deeper }
            if (read(child, "isAccessibilityFocused") as? NSNumber)?.boolValue == true { return child }
        }
        return nil
    }

    // Whether a menu, or a control that follows the mouse itself, has the
    // main run loop for now.
    private var isTracking: Bool { RunLoop.main.currentMode == .eventTracking }

    private func press(_ key: DemoKey) throws {
        guard let target = NSApp.keyWindow else { throw Failure("no window of the app is key, so a key press would go nowhere") }
        for kind in [NSEvent.EventType.keyDown, .keyUp] {
            guard let event = NSEvent.keyEvent(
                with: kind, location: .zero, modifierFlags: key.modifiers, timestamp: ProcessInfo.processInfo.systemUptime,
                windowNumber: target.windowNumber, context: nil, characters: key.characters,
                charactersIgnoringModifiers: key.plainCharacters, isARepeat: false, keyCode: key.keyCode
            ) else { throw Failure("could not make a key event") }
            NSApp.postEvent(event, atStart: false)
        }
    }

    // The scroll views a wheel turned at that place may move, innermost
    // first: one that is at its end hands the turn to the one around it.
    private func scrollViews(at screen: CGPoint) -> [NSScrollView] {
        guard let target = window(at: screen), let frame = target.contentView?.superview ?? target.contentView else { return [] }
        var views: [NSScrollView] = []
        var view = frame.hitTest(DemoGeometry.windowPoint(screen, inWindowFramed: target.frame))
        while let current = view {
            if let scroll = current as? NSScrollView { views.append(scroll) }
            view = current.superview
        }
        return views
    }

    // Whether a scroll view has anywhere to go the way a wheel is turned.
    private static func canScroll(_ view: NSScrollView, dx: Double, dy: Double) -> Bool {
        guard let document = view.documentView else { return false }
        let showing = view.documentVisibleRect.size
        return (dx != 0 && document.frame.width > showing.width + 0.5) || (dy != 0 && document.frame.height > showing.height + 0.5)
    }

    // AppKit has no way to make a scroll event, and one made by Quartz
    // belongs to no window. A mouse event of this window turned into a
    // scroll keeps the window, and so reaches what is under the pointer.
    private func scroll(at screen: CGPoint, dx: Double, dy: Double) throws {
        let target = window(at: screen) ?? window
        eventNumber += 1
        guard let moved = NSEvent.mouseEvent(
            with: .mouseMoved, location: DemoGeometry.windowPoint(screen, inWindowFramed: target.frame), modifierFlags: [],
            timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: target.windowNumber, context: nil,
            eventNumber: eventNumber, clickCount: 0, pressure: 0
        ), let wheel = moved.cgEvent else { throw Failure("could not make a scroll event") }
        wheel.type = .scrollWheel
        // In points, as a trackpad reports, and in the lines a wheel does.
        // A script's numbers are within what these fields hold.
        wheel.setIntegerValueField(.scrollWheelEventIsContinuous, value: 1)
        wheel.setIntegerValueField(.scrollWheelEventPointDeltaAxis1, value: Int64(exactly: dy.rounded()) ?? 0)
        wheel.setIntegerValueField(.scrollWheelEventPointDeltaAxis2, value: Int64(exactly: dx.rounded()) ?? 0)
        wheel.setDoubleValueField(.scrollWheelEventFixedPtDeltaAxis1, value: dy / 10)
        wheel.setDoubleValueField(.scrollWheelEventFixedPtDeltaAxis2, value: dx / 10)
        guard let event = NSEvent(cgEvent: wheel) else { throw Failure("could not make a scroll event") }
        NSApp.postEvent(event, atStart: false)
    }

    // MARK: Pictures

    // The demo window with whatever is open over it drawn in its place. A
    // picture of the window alone is the window's size; one with a menu
    // or a tooltip hanging over an edge is larger, and the record says
    // where in it the window's corner is.
    private func export(to file: String) throws -> [String: JSONValue] {
        guard let base = window.picture() else { throw Failure("could not draw the window") }
        var record: [String: JSONValue] = ["file": .string(file), "pointer": pointerPlace]
        var bitmap = base
        let over = stage.reversed().filter { $0 !== window }
        if !over.isEmpty {
            var drawn: [(NSBitmapImageRep, NSRect)] = [(base, window.frame)]
            var missed: [JSONValue] = []
            for other in over {
                if let picture = other.picture() { drawn.append((picture, other.frame)) } else { missed.append(.string(String(describing: type(of: other)))) }
            }
            let canvas = drawn.reduce(window.frame) { $0.union($1.1) }
            let scale = CGFloat(base.pixelsWide) / max(1, window.frame.width)
            // In the window's own colour space, so that the picture of the
            // window is the same with a menu over it as without.
            guard let space = base.colorSpace.cgColorSpace, let context = CGContext(
                data: nil, width: Int((canvas.width * scale).rounded()), height: Int((canvas.height * scale).rounded()),
                bitsPerComponent: 8, bytesPerRow: 0, space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
            ) else { throw Failure("could not draw the windows together") }
            for (picture, frame) in drawn {
                guard let image = picture.cgImage else { continue }
                context.draw(image, in: CGRect(x: (frame.minX - canvas.minX) * scale, y: (frame.minY - canvas.minY) * scale,
                                               width: frame.width * scale, height: frame.height * scale))
            }
            guard let whole = context.makeImage() else { throw Failure("could not draw the windows together") }
            bitmap = NSBitmapImageRep(cgImage: whole)
            let corner = CGPoint(x: geometry.content.minX - canvas.minX, y: canvas.maxY - geometry.content.maxY)
            if corner != .zero { record["origin"] = JSONValue.point(corner) }
            record["over"] = .number(Double(drawn.count - 1))
            if !missed.isEmpty { record["missed"] = .array(missed) }
        }
        guard let png = bitmap.representation(using: .png, properties: [:]) else { throw Failure("could not make a PNG of the window") }
        try png.write(to: request.launch.output.appendingPathComponent(file), options: .atomic)
        return record
    }
}

private extension DemoAction {
    // Whether the step changes the window, which then needs a moment.
    var acts: Bool {
        switch self {
        case .export, .tree, .expect, .wait: false
        default: true
        }
    }
}
#endif
