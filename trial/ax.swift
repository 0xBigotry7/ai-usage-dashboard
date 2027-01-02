// Reads a running app through the accessibility API, and clicks and types as a hand does: with events of the mouse and
// the keyboard, at the place where the thing is on the screen. It looks first which window lies on top there.
// Only for a throw-away Mac of GitHub Actions.
import AppKit
import ApplicationServices

setvbuf(stdout, nil, _IOLBF, 0)
let env = ProcessInfo.processInfo.environment
guard env["GITHUB_ACTIONS"] == "true", env["RUNNER_ENVIRONMENT"] == "github-hosted" else { print("only for a hosted runner"); exit(64) }
var args = Array(CommandLine.arguments.dropFirst())

// MARK: time
func now() -> Double { Date().timeIntervalSince1970 }
let clock = DateFormatter()
clock.locale = Locale(identifier: "en_US_POSIX")
clock.dateFormat = "HH:mm:ss.SSS"
func stamp(_ t: Double = now()) -> String { clock.string(from: Date(timeIntervalSince1970: t)) }
func rest(_ seconds: Double) { usleep(UInt32(seconds * 1_000_000)) }
func quit(_ words: String, _ code: Int32 = 1) -> Never { print("\(stamp()) \(words)"); exit(code) }

// MARK: programs, by the name of their executable
func pids(_ name: String) -> [pid_t] {
    var list = [pid_t](repeating: 0, count: 8192)
    let n = proc_listallpids(&list, Int32(list.count * MemoryLayout<pid_t>.size))
    return list.prefix(Int(max(0, n))).filter { pid in
        var path = [CChar](repeating: 0, count: 4096)
        guard pid > 0 else { return false }
        if proc_pidpath(pid, &path, UInt32(path.count)) > 0 { return (String(cString: path) as NSString).lastPathComponent == name }
        // Its file was replaced while it ran, as the installer does.
        return proc_name(pid, &path, UInt32(path.count)) > 0 && String(cString: path) == name
    }.sorted()
}

// MARK: what is in a window
struct Item {
    let element: AXUIElement, role: String, words: [String], help: String?, frame: CGRect, enabled: Bool, selected: Bool, depth: Int
    var line: String {
        "\(String(repeating: "  ", count: depth))\(role.replacingOccurrences(of: "AX", with: ""))\(selected ? "*" : "")\(enabled ? "" : " (off)") [\(Int(frame.minX)),\(Int(frame.minY)) \(Int(frame.width))x\(Int(frame.height))]"
            + words.map { " \"\($0)\"" }.joined() + (help.map { " help:\"\($0)\"" } ?? "")
    }
}
let asked = ["AXRole", "AXTitle", "AXDescription", "AXValue", "AXPlaceholderValue", "AXHelp", "AXPosition", "AXSize", "AXEnabled", "AXSelected", "AXChildren"]
func look(_ e: AXUIElement, _ depth: Int = 0) -> (Item, [AXUIElement])? {
    var out: CFArray?
    guard AXUIElementCopyMultipleAttributeValues(e, asked as CFArray, AXCopyMultipleAttributeOptions(), &out) == .success,
          let v = out as? [AnyObject], v.count == asked.count else { return nil }
    func text(_ i: Int) -> String? {
        let s = (v[i] as? String) ?? (v[i] as? NSAttributedString)?.string ?? (v[i] as? NSNumber)?.stringValue
        return s?.isEmpty == false ? s : nil
    }
    var place = CGPoint.zero, size = CGSize.zero
    if CFGetTypeID(v[6]) == AXValueGetTypeID() { AXValueGetValue(v[6] as! AXValue, .cgPoint, &place) }
    if CFGetTypeID(v[7]) == AXValueGetTypeID() { AXValueGetValue(v[7] as! AXValue, .cgSize, &size) }
    var words: [String] = []
    for w in [text(1), text(2), text(3), text(4)].compactMap({ $0 }) where !words.contains(w) { words.append(w) }
    let item = Item(element: e, role: text(0) ?? "?", words: words, help: text(5), frame: CGRect(origin: place, size: size),
                    enabled: (v[8] as? NSNumber)?.boolValue ?? true, selected: (v[9] as? NSNumber)?.boolValue ?? false, depth: depth)
    return (item, (v[10] as? [AXUIElement]) ?? [])
}
func list(_ root: AXUIElement, _ depth: Int = 0, into all: inout [Item]) {
    guard depth < 60, all.count < 6000, let (item, children) = look(root, depth) else { return }
    all.append(item)
    for child in children { list(child, depth + 1, into: &all) }
}
func attribute(_ e: AXUIElement, _ name: String) -> AnyObject? {
    var out: AnyObject?
    return AXUIElementCopyAttributeValue(e, name as CFString, &out) == .success ? out : nil
}
func windows(_ pid: pid_t) -> [AXUIElement] {
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 3)
    return (attribute(app, "AXWindows") as? [AXUIElement]) ?? []
}
func everything(_ name: String) -> [Item] {
    var all: [Item] = []
    for pid in pids(name) { for w in windows(pid) { list(w, into: &all) } }
    return all
}
// A sheet or a popover lies over the rest: what is under it can't be clicked.
func reachable(_ all: [Item]) -> [Item] {
    guard let at = all.lastIndex(where: { ["AXSheet", "AXPopover", "AXMenu"].contains($0.role) }) else { return all }
    return Array(all[at...].prefix { $0.depth >= all[at].depth })
}
func matches(_ pattern: String, _ words: [String]) -> Bool {
    guard let re = try? NSRegularExpression(pattern: "^(?:\(pattern))$", options: [.dotMatchesLineSeparators]) else { quit("no such pattern: \(pattern)", 65) }
    return words.contains { re.firstMatch(in: $0, range: NSRange($0.startIndex..., in: $0)) != nil }
}
func find(_ name: String, _ pattern: String, role: String?, nth: Int = 1, anywhere: Bool = false) -> Item? {
    let all = everything(name), place = anywhere ? all : reachable(all)
    let hits = place.filter { matches(pattern, $0.words) && (role == nil || matches("AX(\(role!))", [$0.role])) && $0.frame.width > 0 }
    return hits.count >= nth ? hits[nth - 1] : nil
}

// MARK: what lies where
func onScreen() -> [(owner: String, pid: pid_t, layer: Int, id: Int, frame: CGRect, title: String)] {
    let all = (CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]) ?? []
    return all.compactMap { w in
        guard let b = w[kCGWindowBounds as String] as? NSDictionary, let frame = CGRect(dictionaryRepresentation: b), (w[kCGWindowAlpha as String] as? Double ?? 1) > 0 else { return nil }
        return (w[kCGWindowOwnerName as String] as? String ?? "?", w[kCGWindowOwnerPID as String] as? pid_t ?? 0, w[kCGWindowLayer as String] as? Int ?? 0,
                w[kCGWindowNumber as String] as? Int ?? 0, frame, w[kCGWindowName as String] as? String ?? "")
    }
}
func top(_ p: CGPoint) -> String {
    // The Dock has a clear window over the whole screen, which lets every click through.
    guard let w = onScreen().first(where: { $0.frame.contains(p) && !($0.owner == "Dock" && $0.frame.height > 400) }) else { return "no window" }
    return "\(w.owner) (layer \(w.layer))"
}
func lies(_ item: Item, at p: CGPoint) -> (Bool, String) {
    var e: AXUIElement?
    guard AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(), Float(p.x), Float(p.y), &e) == .success, let first = e else { return (false, "nothing") }
    var at: AXUIElement? = first, steps = 0
    while let here = at, steps < 30 {
        if CFEqual(here, item.element) { return (true, steps == 0 ? "itself" : "a part of it") }
        at = attribute(here, "AXParent").map { $0 as! AXUIElement }; steps += 1
    }
    guard let (found, _) = look(first) else { return (false, "unknown") }
    // SwiftUI sometimes answers with another object for the same place.
    let same = item.frame.insetBy(dx: -2, dy: -2).contains(found.frame) || (found.role == item.role && !Set(found.words).isDisjoint(with: item.words))
    return (same, found.line.trimmingCharacters(in: .whitespaces))
}

// MARK: mouse and keyboard
let source = CGEventSource(stateID: .hidSystemState)
func mouse(_ type: CGEventType, _ p: CGPoint) {
    let e = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: p, mouseButton: .left)
    if type != .mouseMoved { e?.setIntegerValueField(.mouseEventClickState, value: 1) }
    e?.post(tap: .cghidEventTap)
}
func travel(to p: CGPoint) {
    let from = CGEvent(source: nil)?.location ?? .zero
    for i in 1...8 { let f = CGFloat(i) / 8; mouse(.mouseMoved, CGPoint(x: from.x + (p.x - from.x) * f, y: from.y + (p.y - from.y) * f)); rest(0.012) }
}
func press(_ p: CGPoint) { travel(to: p); rest(0.15); mouse(.leftMouseDown, p); rest(0.07); mouse(.leftMouseUp, p) }
func wheel(_ dy: Int32) { CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 1, wheel1: dy, wheel2: 0, wheel3: 0)?.post(tap: .cghidEventTap) }
func key(_ code: CGKeyCode, _ flags: CGEventFlags = []) {
    for down in [true, false] { let e = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down); e?.flags = flags; e?.post(tap: .cghidEventTap); rest(0.04) }
}
func type(_ text: String) {
    for c in text { let u = Array(String(c).utf16)
        for down in [true, false] { let e = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: down); e?.flags = []; e?.keyboardSetUnicodeString(stringLength: u.count, unicodeString: u); e?.post(tap: .cghidEventTap); rest(0.02) } }
}
// Scrolls with the wheel until the thing can be seen, as a person does.
func bring(_ name: String, _ get: () -> Item?) -> Item? {
    guard var item = get() else { return nil }
    for turn in 0..<60 {
        var up = attribute(item.element, "AXParent").map { $0 as! AXUIElement }, area: CGRect?, steps = 0
        while let here = up, steps < 40 { if let (i, _) = look(here), i.role == "AXScrollArea" { area = i.frame; break }; up = attribute(here, "AXParent").map { $0 as! AXUIElement }; steps += 1 }
        guard let seen = area else { return item }
        let middle = item.frame.midY, half = min(item.frame.height / 2, 14)
        if middle - half >= seen.minY + 2 && middle + half <= seen.maxY - 2 { if turn > 0 { rest(0.5); item = get() ?? item }; return item }
        if turn == 0 { travel(to: CGPoint(x: seen.midX, y: seen.midY)) }
        let far = middle > seen.midY ? middle - seen.maxY + 40 : middle - seen.minY - 40
        wheel(Int32(max(-160, min(160, -far))))
        rest(0.12)
        item = get() ?? item
    }
    return item
}
func option(_ name: String) -> String? {
    guard let at = args.firstIndex(of: "--\(name)"), at + 1 < args.count else { return nil }
    let value = args[at + 1]; args.removeSubrange(at...(at + 1)); return value
}
func flag(_ name: String) -> Bool { guard let at = args.firstIndex(of: "--\(name)") else { return false }; args.remove(at: at); return true }

let role = option("role"), wait = Double(option("wait") ?? "10")!, nth = Int(option("nth") ?? "1")!, anywhere = flag("anywhere"), even = flag("even-if-off")
func waited(_ name: String, _ pattern: String) -> Item? {
    let end = now() + wait
    repeat { if let i = find(name, pattern, role: role, nth: nth, anywhere: anywhere), i.enabled || even { return i }; rest(0.1) } while now() < end
    return find(name, pattern, role: role, nth: nth, anywhere: anywhere)
}

switch args.first ?? "" {
case "now": print(String(format: "%.3f", now()))
case "check":
    print("accessibility: \(AXIsProcessTrusted()), events: \(CGPreflightPostEventAccess()), pictures: \(CGPreflightScreenCaptureAccess())")
    for s in NSScreen.screens { print("screen \(Int(s.frame.width))x\(Int(s.frame.height)), usable \(Int(s.visibleFrame.width))x\(Int(s.visibleFrame.height)), scale \(s.backingScaleFactor)") }
    let browser = NSWorkspace.shared.urlForApplication(toOpen: URL(string: "https://example.com")!)?.lastPathComponent ?? "none"
    print("in front: \(NSWorkspace.shared.frontmostApplication?.localizedName ?? "nobody"), dark: \(UserDefaults.standard.string(forKey: "AppleInterfaceStyle") ?? "no"), browser: \(browser)")
// get <address>: asks it the way a Mac app does, to see that the made-up certificate is trusted.
case "get":
    let done = DispatchSemaphore(value: 0)
    URLSession.shared.dataTask(with: URL(string: args[1])!) { data, answer, error in
        print("\(args[1]): \((answer as? HTTPURLResponse)?.statusCode ?? 0), \(data?.count ?? 0) bytes\(error.map { ", \($0.localizedDescription)" } ?? "")")
        done.signal()
    }.resume()
    _ = done.wait(timeout: .now() + 20)
// page <browser>: where its front page is from, without the values in the address.
case "page":
    for i in everything(args[1]) where i.role == "AXWebArea" {
        guard let url = attribute(i.element, "AXURL") as? URL ?? (attribute(i.element, "AXURL") as? String).flatMap(URL.init(string:)), let parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else { continue }
        print("\(parts.scheme ?? "")://\(parts.host ?? "")\(parts.path) (\((parts.queryItems ?? []).map(\.name).joined(separator: ", ")))\t\(i.words.first ?? "")")
        exit(0)
    }
    exit(1)
case "front": print(NSWorkspace.shared.frontmostApplication?.localizedName ?? "nobody")
case "windows": for w in onScreen() { print("\(w.owner) pid \(w.pid) layer \(w.layer) id \(w.id) [\(Int(w.frame.minX)),\(Int(w.frame.minY)) \(Int(w.frame.width))x\(Int(w.frame.height))] \(w.title)") }
case "windowid":
    let mine = Set(pids(args[1]))
    guard let w = onScreen().filter({ mine.contains($0.pid) && $0.layer == 0 }).max(by: { $0.frame.width * $0.frame.height < $1.frame.width * $1.frame.height }) else { quit("no window of \(args[1])") }
    print(w.id)
case "tree": for i in everything(args[1]) { print(i.line) }
case "texts":
    var seen = Set<String>()
    for i in everything(args[1]) { for w in i.words where seen.insert(w).inserted { print(w) } }
case "find":
    guard let i = waited(args[1], args[2]) else { quit("not there: \(args[2])") }
    print("\(stamp()) \(i.line.trimmingCharacters(in: .whitespaces))")
case "gone":
    let end = now() + wait
    while find(args[1], args[2], role: role, nth: nth, anywhere: anywhere) != nil { if now() > end { quit("still there: \(args[2])") }; rest(0.1) }
    print("\(stamp()) gone: \(args[2])")
case "click", "point":
    let name = args[1], pattern = args[2]
    guard waited(name, pattern) != nil, let item = bring(name, { find(name, pattern, role: role, nth: nth, anywhere: anywhere) }) else { quit("not there: \(pattern)") }
    guard item.enabled || even else { quit("there, but switched off: \(item.line.trimmingCharacters(in: .whitespaces))") }
    let p = CGPoint(x: item.frame.midX, y: item.frame.midY), (right, what) = lies(item, at: p)
    let about = "\(item.line.trimmingCharacters(in: .whitespaces)) at \(Int(p.x)),\(Int(p.y)); on top there: \(top(p)); under the mouse: \(what)"
    if args[0] == "point" { travel(to: p); quit("would click \(about)\(right ? "" : " (NOT the thing itself)")", right ? 0 : 2) }
    press(p)
    print("\(stamp()) clicked \(about)\(right ? "" : " (NOT the thing itself)")")
    exit(right ? 0 : 2)
// hover <program> <pattern> <right> <down>: puts the mouse there, counted from the corner of the thing.
case "hover":
    guard let item = waited(args[1], args[2]) else { quit("not there: \(args[2])") }
    travel(to: CGPoint(x: item.frame.minX + Double(args[3])!, y: item.frame.minY + Double(args[4])!)); print("\(stamp()) the mouse is at \(args[3]),\(args[4]) in it")
case "clickat": press(CGPoint(x: Double(args[1])!, y: Double(args[2])!)); print("\(stamp()) clicked at \(args[1]),\(args[2])")
case "type": type(args[1]); print("\(stamp()) typed")
case "key":
    let codes: [String: (CGKeyCode, CGEventFlags)] = ["return": (36, []), "tab": (48, []), "escape": (53, []), "delete": (51, []), "down": (125, []), "up": (126, []),
        "cmd-q": (12, .maskCommand), "cmd-a": (0, .maskCommand), "cmd-w": (13, .maskCommand), "cmd-comma": (43, .maskCommand)]
    guard let (code, flags) = codes[args[1]] else { quit("no such key") }
    key(code, flags); print("\(stamp()) pressed \(args[1])")
// watch <program> <seconds> <file>: one line for every word that comes or goes in its windows, with the time.
case "watch":
    let name = args[1], end = now() + Double(args[2])!, path = args[3]
    FileManager.default.createFile(atPath: path, contents: nil)
    let out = FileHandle(forWritingAtPath: path)!
    func put(_ t: Double, _ sign: String, _ words: String) { out.write("\(String(format: "%.3f", t))\t\(stamp(t))\t\(sign)\t\(words.replacingOccurrences(of: "\n", with: " / "))\n".data(using: .utf8)!) }
    var before = Set<String>(), lastPids: [pid_t] = [], front = "", first = true
    while now() < end && !FileManager.default.fileExists(atPath: path + ".stop") {
        let t = now(), running = pids(name)
        if first || running != lastPids { put(t, "#", running.isEmpty ? "not running" : "running as \(running)"); lastPids = running; first = false }
        let f = onScreen().first { $0.layer >= 0 && $0.layer < 20 && $0.frame.width > 60 }.map { "\($0.owner) \(Int($0.frame.width))x\(Int($0.frame.height))" } ?? "none"
        if f != front { put(t, "#", "front window: \(f)"); front = f }
        var seen = Set<String>()
        for i in everything(name) { for w in i.words { seen.insert(w) } }
        let t2 = now()
        for w in seen.subtracting(before).sorted() { put(t2, "+", w) }
        for w in before.subtracting(seen).sorted() { put(t2, "-", w) }
        before = seen
        rest(0.15)
    }
default: quit("ax now|check|get|page|front|windows|windowid|tree|texts|find|gone|click|point|clickat|type|key|watch", 64)
}
