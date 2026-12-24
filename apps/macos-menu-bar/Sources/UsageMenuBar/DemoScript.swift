// In debug builds only: the app people install carries none of this.
#if DEBUG
import AppKit

// What `--demo-script steps.json` reads: a list of steps to play against the
// demo window. This file is the format alone (reading a script, saying what
// is wrong with one, naming keys, converting coordinates) and needs no
// window, so that all of it can be unit tested. DemoDriver.swift plays it.
//
// A script places everything in points from the top-left corner of the
// window's content, which is also where a pixel of an exported picture is.

// Any JSON value. A step is kept as it was written, to be repeated in the
// run's record beside what came of it.
enum JSONValue: Codable, Equatable, Sendable {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        // A value of another kind is no error, and the next kind is tried.
        // Any other is about the value itself (a number too large to hold),
        // and is the one to report.
        func value<Kind: Decodable>(_ kind: Kind.Type) throws -> Kind? {
            do {
                return try container.decode(kind)
            } catch DecodingError.typeMismatch {
                return nil
            }
        }
        if container.decodeNil() {
            self = .null
        } else if let value = try value(Bool.self) {
            self = .bool(value)
        } else if let value = try value(Double.self) {
            self = .number(value)
        } else if let value = try value(String.self) {
            self = .string(value)
        } else if let value = try value([JSONValue].self) {
            self = .array(value)
        } else {
            self = .object(try container.decode([String: JSONValue].self))
        }
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .null: try container.encodeNil()
        case .bool(let value): try container.encode(value)
        // A whole number is written as one: 3, not 3.0. JSON has no
        // infinity, and a record with a hole in it is better than none.
        case .number(let value):
            if let whole = Int(exactly: value) {
                try container.encode(whole)
            } else if value.isFinite {
                try container.encode(value)
            } else {
                try container.encodeNil()
            }
        case .string(let value): try container.encode(value)
        case .array(let value): try container.encode(value)
        case .object(let value): try container.encode(value)
        }
    }

    // What kind of value it is, for a message about the wrong kind.
    var kind: String {
        switch self {
        case .null: "null"
        case .bool: "true or false"
        case .number: "a number"
        case .string: "text"
        case .array: "a list"
        case .object: "an object"
        }
    }

    // A length in points, to a tenth: finer than anything on screen, and
    // without the noise of the arithmetic that led to it.
    static func tenths(_ value: CGFloat) -> JSONValue {
        .number((Double(value) * 10).rounded() / 10)
    }

    static func rect(_ rect: CGRect) -> JSONValue {
        .object(["x": tenths(rect.minX), "y": tenths(rect.minY), "width": tenths(rect.width), "height": tenths(rect.height)])
    }

    static func point(_ point: CGPoint) -> JSONValue {
        .object(["x": tenths(point.x), "y": tenths(point.y)])
    }

    static func size(_ size: CGSize) -> JSONValue {
        .object(["width": tenths(size.width), "height": tenths(size.height)])
    }

    // A rectangle written by `rect`, read back.
    var rect: CGRect? {
        guard case .object(let fields) = self, case .number(let x)? = fields["x"], case .number(let y)? = fields["y"],
              case .number(let width)? = fields["width"], case .number(let height)? = fields["height"] else { return nil }
        return CGRect(x: x, y: y, width: width, height: height)
    }

    // The value as a message shows it: "text" in quotes, 3 rather than 3.0.
    var shown: String {
        switch self {
        case .null: "nothing"
        case .bool(let value): value ? "true" : "false"
        case .number(let value): JSONValue.describe(value)
        case .string(let value): "\"\(value)\""
        case .array, .object: kind
        }
    }
}

// What is wrong with a script, and in which step (counted from 0, as in the
// run's record).
struct DemoScriptError: Error, Equatable, CustomStringConvertible {
    let step: Int?
    let message: String

    var description: String { step.map { "step \($0): \(message)" } ?? message }
}

// Where a step acts: a place in the window, or an element found by what the
// accessibility tree says of it.
enum DemoTarget: Equatable, Sendable {
    case point(CGPoint)
    case element(DemoQuery)
}

// How an element is looked for. `label` is the whole of one of its names
// (its label, its title or, for a text, the text) and `contains` a part of
// one; `role` narrows it to buttons, say, `subrole` to the close button
// among the window's three, and `help` to what has that in its tooltip.
// `index` picks one of several in the order of the tree. `offset` moves the
// place from the element's centre: the far end of a slider, the grip of a
// row.
struct DemoQuery: Equatable, Sendable {
    var label: String?
    var contains: String?
    var identifier: String?
    var role: String?
    var subrole: String?
    var help: String?
    var index: Int?
    var offset = CGSize.zero

    // "AXButton", "button" and "Button" are the same role.
    static func plainRole(_ role: String) -> String {
        let lowered = role.lowercased()
        return lowered.hasPrefix("ax") ? String(lowered.dropFirst(2)) : lowered
    }

    // `names` are the element's label, title and text, whichever it has.
    func matches(names: [String], identifier: String?, role: String?, subrole: String? = nil, help: String? = nil) -> Bool {
        if let wanted = self.role, role.map(Self.plainRole) != Self.plainRole(wanted) { return false }
        if let wanted = self.subrole, subrole.map(Self.plainRole) != Self.plainRole(wanted) { return false }
        if let wanted = self.identifier, identifier != wanted { return false }
        if let label, !names.contains(label) { return false }
        if let contains, !names.contains(where: { $0.localizedCaseInsensitiveContains(contains) }) { return false }
        if let wanted = self.help, help?.localizedCaseInsensitiveContains(wanted) != true { return false }
        return true
    }

    // Which of several matches a step means when it gives no index: the
    // only one, or the only one that is not a caption. A switch and the text
    // beside it often carry the same label, and it is the switch that is
    // meant.
    static func single(amongRoles roles: [String?]) -> Int? {
        if roles.count == 1 { return 0 }
        let controls = roles.indices.filter { roles[$0] != "AXStaticText" }
        return controls.count == 1 ? controls[0] : nil
    }

    // Roles that only hold other elements. AppKit calls every one of them
    // not enabled, though nothing about them is switched off.
    private static let holders: Set<String> = ["AXApplication", "AXWindow", "AXSheet", "AXPopover", "AXGroup", "AXScrollArea", "AXSplitGroup"]

    // Whether an element is switched off, so that a press on it does
    // nothing. The knob of a slider says it is not enabled whatever the
    // slider is, and goes by the slider.
    static func isOff(role: String?, enabled: Bool, parentOff: Bool) -> Bool {
        if role == "AXValueIndicator" { return parentOff }
        return !enabled && !(role.map(holders.contains) ?? false)
    }

    var summary: String {
        var parts: [String] = []
        if let label { parts.append("label \"\(label)\"") }
        if let contains { parts.append("a name containing \"\(contains)\"") }
        if let identifier { parts.append("identifier \"\(identifier)\"") }
        if let role { parts.append("role \(role)") }
        if let subrole { parts.append("subrole \(subrole)") }
        if let help { parts.append("help containing \"\(help)\"") }
        return parts.joined(separator: ", ")
    }
}

// What an `expect` step holds an element to. A script that goes on after a
// press that did nothing proves nothing; this is how it finds out.
struct DemoExpectation: Equatable, Sendable {
    // False expects that nothing matches.
    var exists = true
    var selected: Bool?
    var enabled: Bool?
    var focused: Bool?
    var checked: Bool?
    // A text, or a number that may be off by `within`: a slider dragged to
    // a place lands near a value, not on it.
    var value: JSONValue?
    var within: Double = DemoExpectation.usualTolerance

    static let usualTolerance: Double = 0.001

    // What of an element's fields, as the tree lists them, is not as
    // expected; nil when all of it is.
    func unmet(by fields: [String: JSONValue]) -> String? {
        var wrong: [String] = []
        for (name, wanted) in [("selected", selected), ("enabled", enabled), ("focused", focused), ("checked", checked)] {
            guard let wanted else { continue }
            guard let found = fields[name] else {
                wrong.append("it has no \"\(name)\"")
                continue
            }
            if found != .bool(wanted) { wrong.append("\"\(name)\" is \(found.shown), not \(wanted)") }
        }
        if let value {
            let found = fields["value"] ?? .null
            let same: Bool
            if case .number(let wanted) = value, case .number(let number) = found {
                same = abs(number - wanted) <= within
            } else {
                same = found == value
            }
            if !same { wrong.append("\"value\" is \(found.shown), not \(value.shown)") }
        }
        return wrong.isEmpty ? nil : wrong.joined(separator: "; ")
    }
}

enum DemoMouseButton: String, CaseIterable, Equatable, Sendable {
    case left, right
}

// How a click is made: by the mouse events of a hand, or by asking the
// element to press itself, which is what VoiceOver does. The second proves
// less: it never finds out whether the element can be hit.
enum DemoClickWay: String, CaseIterable, Equatable, Sendable {
    case event, accessibility
}

enum DemoAppearance: String, CaseIterable, Equatable, Sendable {
    case light, dark
}

// One key press: what `"cmd+shift+r"` or `"tab"` comes to. The key codes
// are those of a US keyboard, which is what a shortcut is matched by.
struct DemoKey: Equatable, Sendable {
    let keyCode: UInt16
    // What the key types with its modifiers, and without them.
    let characters: String
    let plainCharacters: String
    let modifiers: NSEvent.ModifierFlags

    private static let modifierNames: [String: NSEvent.ModifierFlags] = [
        "cmd": .command, "command": .command,
        "shift": .shift,
        "alt": .option, "opt": .option, "option": .option,
        "ctrl": .control, "control": .control,
    ]

    private static func function(_ code: Int) -> String {
        String(UnicodeScalar(UInt16(code)).map(Character.init) ?? " ")
    }

    // Keys with a name. The arrows and their neighbours are function keys
    // to AppKit, and say so in their flags.
    private static let named: [String: (code: UInt16, characters: String, flags: NSEvent.ModifierFlags)] = [
        "return": (36, "\r", []), "enter": (36, "\r", []),
        "tab": (48, "\t", []),
        "space": (49, " ", []),
        "escape": (53, "\u{1B}", []), "esc": (53, "\u{1B}", []),
        "delete": (51, "\u{7F}", []), "backspace": (51, "\u{7F}", []),
        "forwarddelete": (117, function(NSDeleteFunctionKey), .function),
        "up": (126, function(NSUpArrowFunctionKey), [.function, .numericPad]),
        "down": (125, function(NSDownArrowFunctionKey), [.function, .numericPad]),
        "left": (123, function(NSLeftArrowFunctionKey), [.function, .numericPad]),
        "right": (124, function(NSRightArrowFunctionKey), [.function, .numericPad]),
        "home": (115, function(NSHomeFunctionKey), .function),
        "end": (119, function(NSEndFunctionKey), .function),
        "pageup": (116, function(NSPageUpFunctionKey), .function),
        "pagedown": (121, function(NSPageDownFunctionKey), .function),
        "f1": (122, function(NSF1FunctionKey), .function), "f2": (120, function(NSF2FunctionKey), .function),
        "f3": (99, function(NSF3FunctionKey), .function), "f4": (118, function(NSF4FunctionKey), .function),
        "f5": (96, function(NSF5FunctionKey), .function), "f6": (97, function(NSF6FunctionKey), .function),
        "f7": (98, function(NSF7FunctionKey), .function), "f8": (100, function(NSF8FunctionKey), .function),
        "f9": (101, function(NSF9FunctionKey), .function), "f10": (109, function(NSF10FunctionKey), .function),
        "f11": (103, function(NSF11FunctionKey), .function), "f12": (111, function(NSF12FunctionKey), .function),
    ]

    // The keys of a US keyboard that type something: what each types
    // alone and with Shift, and its code.
    private static let rows: [(plain: String, shifted: String, codes: [UInt16])] = [
        ("asdfhgzxcv", "ASDFHGZXCV", [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]),
        ("bqweryt", "BQWERYT", [11, 12, 13, 14, 15, 16, 17]),
        ("123465=97-80]ou[ip", "!@#$^%+(&_*)}OU{IP", [18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35]),
        ("lj'k;\\,/nm.`", "LJ\"K:|<?NM>~", [37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 50]),
        (" \t\r", " \t\r", [49, 48, 36]),
    ]

    private struct Face {
        let code: UInt16
        let plain: Character
        let shifted: Character
    }

    // The key each character is on. One that Shift types is found under
    // its shifted face, and so asks for Shift.
    private static let faces: [Character: Face] = {
        var faces: [Character: Face] = [:]
        for row in rows {
            for (index, code) in row.codes.enumerated() {
                let face = Face(code: code, plain: Array(row.plain)[index], shifted: Array(row.shifted)[index])
                faces[face.shifted] = face
                faces[face.plain] = face
            }
        }
        return faces
    }()

    // "cmd+,", "shift+tab", "escape", "a": modifiers, then one key.
    static func parse(_ text: String) throws -> DemoKey {
        // The key may itself be "+", as in "cmd++".
        var parts = text.split(separator: "+", omittingEmptySubsequences: false).map(String.init)
        if parts.count >= 2, parts.suffix(2).allSatisfy(\.isEmpty) { parts = Array(parts.dropLast(2)) + ["+"] }
        guard let last = parts.last, !last.isEmpty else { throw DemoScriptError(step: nil, message: "\"\(text)\" names no key") }
        var modifiers: NSEvent.ModifierFlags = []
        for name in parts.dropLast() {
            guard let flag = modifierNames[name.lowercased()] else {
                throw DemoScriptError(step: nil, message: "\"\(name)\" in \"\(text)\" is not a modifier; use cmd, shift, alt or ctrl")
            }
            modifiers.insert(flag)
        }
        if let key = named[last.lowercased()] {
            // Shift-Tab is a character of its own, which is how the window
            // tells it from Tab.
            let characters = key.code == 48 && modifiers.contains(.shift) ? "\u{19}" : key.characters
            return DemoKey(keyCode: key.code, characters: characters, plainCharacters: characters, modifiers: modifiers.union(key.flags))
        }
        guard last.count == 1, let character = last.first else {
            throw DemoScriptError(step: nil, message: "\"\(last)\" in \"\(text)\" is not a key; use one character or a name such as tab, return, escape, space, delete, up, down, left, right, f5")
        }
        return typed(character, with: modifiers)
    }

    // The key press that types one character. A character a US keyboard
    // has no key for is still delivered as the text of a key press.
    static func typed(_ character: Character, with modifiers: NSEvent.ModifierFlags = []) -> DemoKey {
        // A new line in a text is the Return key.
        let character: Character = character.isNewline ? "\r" : character
        guard let face = faces[character] else {
            return DemoKey(keyCode: 0, characters: String(character), plainCharacters: String(character), modifiers: modifiers)
        }
        var flags = modifiers
        if character != face.plain { flags.insert(.shift) }
        // As AppKit reports a key: Shift shows in what it calls the
        // characters without modifiers, and Command or Control undo it in
        // the characters themselves.
        let shifted = String(flags.contains(.shift) ? face.shifted : face.plain)
        let characters = flags.isDisjoint(with: [.command, .control]) ? shifted : String(face.plain)
        return DemoKey(keyCode: face.code, characters: characters, plainCharacters: shifted, modifiers: flags)
    }
}

// The steps there are, by the name each has in a script.
enum DemoVerb: String, CaseIterable, Equatable, Sendable {
    case export, tree, expect, click, hover, drag, scroll, key, type, page, resize, move, appearance, notch, wait

    // The fields any step takes.
    static let everyStep: Set<String> = ["do", "required", "settle"]

    // The fields that name an element, and those that say where a step
    // acts: at a place, or on an element.
    private static let element: Set<String> = ["label", "contains", "identifier", "role", "subrole", "help", "index"]
    private static let place = element.union(["x", "y", "offset"])

    // The fields a step of this kind takes of its own.
    var fields: Set<String> {
        switch self {
        case .export, .tree: ["file"]
        case .expect: Self.element.union(["exists", "selected", "enabled", "focused", "checked", "value", "within", "timeout"])
        case .click: Self.place.union(["count", "button", "via"])
        case .hover: Self.place
        case .drag: ["from", "to", "hold", "steps"]
        case .scroll: Self.place.union(["dx", "dy"])
        case .key: ["key"]
        case .type: ["text"]
        case .page: ["id"]
        case .resize: ["width", "height"]
        case .move: ["x", "y"]
        case .appearance: ["value"]
        case .notch: ["open"]
        case .wait: ["seconds"]
        }
    }
}

// What a step does.
enum DemoAction: Equatable, Sendable {
    case export(file: String)
    case tree(file: String)
    case expect(DemoQuery, DemoExpectation, timeout: Double)
    case click(DemoTarget, count: Int, button: DemoMouseButton, via: DemoClickWay)
    case hover(DemoTarget)
    case drag(from: DemoTarget, to: DemoTarget, hold: Double, steps: Int)
    case scroll(DemoTarget, dx: Double, dy: Double)
    case key(DemoKey)
    case type(String)
    case page(String)
    case resize(width: Double?, height: Double?)
    case move(x: Double, y: Double)
    case appearance(DemoAppearance)
    case notch(open: Bool)
    case wait(Double)

    // The file the step writes, if it writes one.
    var file: String? {
        switch self {
        case .export(let file), .tree(let file): file
        default: nil
        }
    }
}

struct DemoStep: Equatable, Sendable {
    let action: DemoAction
    // A required step that fails ends the run; any other is recorded and
    // the run goes on.
    let required: Bool
    // How long the window is left to settle afterwards, where the script
    // says; otherwise the driver's usual pause.
    let settle: Double?
    // The step as written.
    let source: JSONValue
}

struct DemoScript: Equatable, Sendable {
    let steps: [DemoStep]

    // No step may wait longer than this: a typo must not hang a run.
    static let longestWait: Double = 60

    // No place is further than this from the window's corner. Nothing on a
    // screen is, and a number past what the system counts in would end the
    // app instead of failing the step.
    static let farthest: Double = 100_000

    init(data: Data) throws {
        let value: JSONValue
        do {
            value = try JSONDecoder().decode(JSONValue.self, from: data)
        } catch let DecodingError.dataCorrupted(context) {
            // A mistake in the JSON comes with the parser's own account of
            // it; without one the JSON is sound and a value in it is not.
            if let reason = (context.underlyingError as NSError?)?.userInfo[NSDebugDescriptionErrorKey] as? String {
                throw DemoScriptError(step: nil, message: "not valid JSON: \(reason)")
            }
            throw DemoScriptError(step: nil, message: "cannot be read: \(context.debugDescription)")
        } catch {
            throw DemoScriptError(step: nil, message: "not valid JSON")
        }
        guard case .array(let entries) = value else {
            throw DemoScriptError(step: nil, message: "a script is a JSON list of steps, not \(value.kind)")
        }
        steps = try entries.enumerated().map { index, entry in
            do {
                return try DemoStep(entry)
            } catch let error as DemoScriptError {
                throw DemoScriptError(step: index, message: error.message)
            }
        }
        // Compared as the Mac's disk compares names, without regard to case.
        var written: [String: Int] = [:]
        for (index, step) in steps.enumerated() {
            guard let file = step.action.file else { continue }
            if let first = written[file.lowercased()] {
                throw DemoScriptError(step: index, message: "writes \(file), which step \(first) has written; a later picture or tree needs a name of its own")
            }
            written[file.lowercased()] = index
        }
    }

    // A picture or a tree named as the script is, in the script's own
    // folder, would be written over the script.
    func checkOutput(of launch: DemoLaunch) throws {
        guard launch.output.standardizedFileURL.path == launch.script.deletingLastPathComponent().standardizedFileURL.path else { return }
        let name = launch.script.lastPathComponent
        guard let index = steps.firstIndex(where: { $0.action.file?.caseInsensitiveCompare(name) == .orderedSame }) else { return }
        throw DemoScriptError(step: index, message: "would write over the script itself; give the file another name, or the run a folder with \(DemoScript.outputFlag)")
    }
}

extension DemoStep {
    init(_ source: JSONValue) throws {
        guard case .object(let fields) = source else {
            throw DemoScriptError(step: nil, message: "a step is an object such as {\"do\": \"click\", \"label\": \"General\"}, not \(source.kind)")
        }
        var reader = FieldReader(fields: fields, context: "")
        let verb = try reader.text("do")
        reader.context = "\"\(verb)\""
        guard let kind = DemoVerb(rawValue: verb) else {
            let verbs = DemoVerb.allCases.map(\.rawValue).joined(separator: ", ")
            throw DemoScriptError(step: nil, message: "\"\(verb)\" is not a step; the steps are \(verbs)")
        }
        // Said before anything else about the step: with "lable" for
        // "label", the misspelling is the mistake, not the missing label.
        if let stray = fields.keys.sorted().first(where: { !kind.fields.contains($0) && !DemoVerb.everyStep.contains($0) }) {
            throw reader.problem("has an unknown field \"\(stray)\"; it takes \(kind.fields.sorted().joined(separator: ", "))")
        }
        let action: DemoAction
        switch kind {
        case .export: action = .export(file: try reader.fileName("file", extension: "png"))
        case .tree: action = .tree(file: try reader.fileName("file", extension: "json"))
        case .expect:
            let found = try reader.sought()
            guard found.named else { throw reader.problem("needs \(FieldReader.element) to look for") }
            var expectation = DemoExpectation()
            expectation.exists = try reader.flag("exists") ?? true
            expectation.selected = try reader.flag("selected")
            expectation.enabled = try reader.flag("enabled")
            expectation.focused = try reader.flag("focused")
            expectation.checked = try reader.flag("checked")
            expectation.value = try reader.textOrNumber("value")
            let within = try reader.number("within", in: 0...DemoScript.farthest)
            if within != nil {
                guard case .number? = expectation.value else { throw reader.problem("takes \"within\" with a number for \"value\"") }
            }
            expectation.within = within ?? DemoExpectation.usualTolerance
            if !expectation.exists, expectation != DemoExpectation(exists: false) {
                throw reader.problem("takes \"exists\": false alone: what is not there has no state")
            }
            action = .expect(found.query, expectation, timeout: try reader.seconds("timeout") ?? 1)
        case .click:
            let count = try reader.wholeNumber("count", in: 1...3) ?? 1
            let button = try reader.choice("button", of: DemoMouseButton.self) ?? .left
            let via = try reader.choice("via", of: DemoClickWay.self) ?? .event
            let target = try reader.target()
            if via == .accessibility {
                guard case .element = target else { throw reader.problem("can press an element through accessibility, not a place") }
                guard count == 1, button == .left else { throw reader.problem("presses once through accessibility; leave out \"count\" and \"button\"") }
            }
            action = .click(target, count: count, button: button, via: via)
        case .hover: action = .hover(try reader.target())
        case .drag:
            let from = try reader.nestedTarget("from")
            let to = try reader.nestedTarget("to")
            let hold = try reader.seconds("hold") ?? 0
            let steps = try reader.wholeNumber("steps", in: 1...200) ?? 12
            action = .drag(from: from, to: to, hold: hold, steps: steps)
        case .scroll:
            let dx = try reader.number("dx", in: FieldReader.reach) ?? 0
            let dy = try reader.number("dy", in: FieldReader.reach) ?? 0
            guard dx != 0 || dy != 0 else { throw reader.problem("needs \"dx\" or \"dy\", the points to scroll by") }
            action = .scroll(try reader.target(), dx: dx, dy: dy)
        case .key:
            let name = try reader.text("key")
            action = .key(try DemoKey.parse(name))
        case .type: action = .type(try reader.text("text"))
        case .page: action = .page(try reader.text("id"))
        case .resize:
            let width = try reader.number("width", in: 1...10_000)
            let height = try reader.number("height", in: 1...10_000)
            guard width != nil || height != nil else { throw reader.problem("needs \"width\" or \"height\"") }
            action = .resize(width: width, height: height)
        case .move:
            guard let x = try reader.number("x", in: FieldReader.reach), let y = try reader.number("y", in: FieldReader.reach) else {
                throw reader.problem("needs \"x\" and \"y\", where on the screen the corner of the window's content goes")
            }
            action = .move(x: x, y: y)
        case .appearance:
            guard let value = try reader.choice("value", of: DemoAppearance.self) else { throw reader.problem("needs \"value\": \"light\" or \"dark\"") }
            action = .appearance(value)
        case .notch:
            guard let open = try reader.flag("open") else { throw reader.problem("needs \"open\": true or false") }
            action = .notch(open: open)
        case .wait:
            guard let seconds = try reader.seconds("seconds") else { throw reader.problem("needs \"seconds\"") }
            action = .wait(seconds)
        }
        let required = try reader.flag("required") ?? false
        let settle = try reader.seconds("settle")
        self.init(action: action, required: required, settle: settle, source: source)
    }
}

// Reads the fields of one step or of an object inside one, which at the end
// names any field it was not asked for: a misspelt field would otherwise be
// a step that quietly does less. (The fields of the step itself are checked
// against its kind before any is read.)
private struct FieldReader {
    let fields: [String: JSONValue]
    var context: String
    private var used: Set<String> = []

    static let reach = -DemoScript.farthest...DemoScript.farthest
    static let element = "an element (\"label\", \"contains\", \"identifier\", \"role\", \"subrole\" or \"help\")"

    init(fields: [String: JSONValue], context: String) {
        self.fields = fields
        self.context = context
    }

    func problem(_ message: String) -> DemoScriptError {
        DemoScriptError(step: nil, message: context.isEmpty ? message : "\(context) \(message)")
    }

    private mutating func value(_ name: String) -> JSONValue? {
        used.insert(name)
        return fields[name]
    }

    mutating func text(_ name: String) throws -> String {
        guard let text = try optionalText(name) else { throw problem("needs \"\(name)\"") }
        return text
    }

    mutating func optionalText(_ name: String) throws -> String? {
        guard let value = value(name) else { return nil }
        guard case .string(let text) = value else { throw problem("has \(value.kind) for \"\(name)\", which takes text") }
        guard !text.isEmpty else { throw problem("has nothing in \"\(name)\"") }
        return text
    }

    mutating func number(_ name: String, in range: ClosedRange<Double>? = nil) throws -> Double? {
        guard let value = value(name) else { return nil }
        guard case .number(let number) = value, number.isFinite else { throw problem("has \(value.kind) for \"\(name)\", which takes a number") }
        if let range, !range.contains(number) {
            throw problem("has \(JSONValue.describe(number)) for \"\(name)\", which goes from \(JSONValue.describe(range.lowerBound)) to \(JSONValue.describe(range.upperBound))")
        }
        return number
    }

    mutating func seconds(_ name: String) throws -> Double? {
        try number(name, in: 0...DemoScript.longestWait)
    }

    mutating func wholeNumber(_ name: String, in range: ClosedRange<Int>) throws -> Int? {
        guard let number = try number(name) else { return nil }
        guard let whole = Int(exactly: number), range.contains(whole) else {
            throw problem("has \(JSONValue.describe(number)) for \"\(name)\", which takes a whole number from \(range.lowerBound) to \(range.upperBound)")
        }
        return whole
    }

    mutating func textOrNumber(_ name: String) throws -> JSONValue? {
        guard let value = value(name) else { return nil }
        switch value {
        case .string: return value
        case .number(let number) where number.isFinite: return value
        default: throw problem("has \(value.kind) for \"\(name)\", which takes text or a number")
        }
    }

    mutating func flag(_ name: String) throws -> Bool? {
        guard let value = value(name) else { return nil }
        guard case .bool(let flag) = value else { throw problem("has \(value.kind) for \"\(name)\", which takes true or false") }
        return flag
    }

    mutating func choice<Choice: RawRepresentable & CaseIterable>(_ name: String, of: Choice.Type) throws -> Choice? where Choice.RawValue == String {
        guard let text = try optionalText(name) else { return nil }
        guard let choice = Choice(rawValue: text) else {
            let choices = Choice.allCases.map { "\"\($0.rawValue)\"" }.joined(separator: " or ")
            throw problem("has \"\(text)\" for \"\(name)\", which takes \(choices)")
        }
        return choice
    }

    // The name of a file to write beside the others: a name, never a path,
    // so that a script cannot write outside its output folder.
    mutating func fileName(_ name: String, extension suffix: String) throws -> String {
        let file = try text(name)
        guard !file.contains("/"), !file.contains("\\"), !file.hasPrefix("."), (file as NSString).pathExtension.lowercased() == suffix else {
            throw problem("has \"\(file)\" for \"\(name)\", which takes a file name ending in .\(suffix), without a folder")
        }
        guard file.caseInsensitiveCompare(DemoScript.recordName) != .orderedSame else {
            throw problem("cannot write \(DemoScript.recordName): that is the run's own record")
        }
        return file
    }

    // What to look for, and whether anything says what: an index alone
    // names nothing.
    mutating func sought() throws -> (query: DemoQuery, named: Bool) {
        var query = DemoQuery()
        query.label = try optionalText("label")
        query.contains = try optionalText("contains")
        query.identifier = try optionalText("identifier")
        query.role = try optionalText("role")
        query.subrole = try optionalText("subrole")
        query.help = try optionalText("help")
        query.index = try wholeNumber("index", in: 0...10_000)
        let named = [query.label, query.contains, query.identifier, query.role, query.subrole, query.help].contains { $0 != nil }
        return (query, named)
    }

    // A place given in the step itself: "x" and "y", or what to look for.
    mutating func target() throws -> DemoTarget {
        let x = try number("x", in: Self.reach)
        let y = try number("y", in: Self.reach)
        let found = try sought()
        var query = found.query
        let named = found.named
        var moved = false
        if let offset = value("offset") {
            guard case .object(let fields) = offset else { throw problem("has \(offset.kind) for \"offset\", which takes {\"x\": …, \"y\": …}") }
            var reader = FieldReader(fields: fields, context: context + " \"offset\"")
            query.offset = CGSize(width: try reader.number("x", in: Self.reach) ?? 0, height: try reader.number("y", in: Self.reach) ?? 0)
            try reader.finish()
            moved = true
        }
        if x != nil || y != nil {
            guard let x, let y else { throw problem("needs both \"x\" and \"y\"") }
            guard !named else { throw problem("takes a place (\"x\" and \"y\") or \(Self.element), not both") }
            guard query.index == nil, !moved else { throw problem("takes \"index\" and \"offset\" with an element, not with a place") }
            return .point(CGPoint(x: x, y: y))
        }
        guard named else { throw problem("needs a place (\"x\" and \"y\") or \(Self.element)") }
        return .element(query)
    }

    // A place given as an object of its own, as the two ends of a drag are.
    mutating func nestedTarget(_ name: String) throws -> DemoTarget {
        guard let value = value(name) else { throw problem("needs \"\(name)\"") }
        guard case .object(let fields) = value else { throw problem("has \(value.kind) for \"\(name)\", which takes {\"x\": …, \"y\": …} or {\"label\": …}") }
        var reader = FieldReader(fields: fields, context: context + " \"\(name)\"")
        let target = try reader.target()
        try reader.finish()
        return target
    }

    func finish() throws {
        let unknown = fields.keys.filter { !used.contains($0) }.sorted()
        guard let first = unknown.first else { return }
        throw problem("has an unknown field \"\(first)\"")
    }
}

extension JSONValue {
    // 3 rather than 3.0 in a message.
    static func describe(_ number: Double) -> String {
        Int(exactly: number).map(String.init) ?? String(number)
    }
}

// What the arguments ask of a scripted run.
struct DemoLaunch: Equatable, Sendable {
    let script: URL
    // The folder the pictures, the trees and the record go to.
    let output: URL
    // Whether a step that failed fails the run, as a check before a release
    // wants it.
    var strict = false
    // How long to wait for another run to end before giving up.
    var wait: Double = 0
}

extension DemoScript {
    static let flag = "--demo-script"
    static let outputFlag = "--demo-script-output"
    static let strictFlag = "--demo-script-strict"
    static let waitFlag = "--demo-script-wait"

    // The record a run writes beside its pictures.
    static let recordName = "run.json"

    // No run waits longer than this for another: an hour.
    static let longestQueue: Double = 3600

    // The script named after `--demo-script`, and the folder its output
    // goes to: the one after `--demo-script-output`, or else the script's
    // own. Nil without the flag.
    static func launch(in arguments: [String]) throws -> DemoLaunch? {
        guard let flag = arguments.firstIndex(of: Self.flag) else { return nil }
        func value(after flag: Int) -> String? {
            arguments.indices.contains(flag + 1) && !arguments[flag + 1].hasPrefix("--") ? arguments[flag + 1] : nil
        }
        guard let path = value(after: flag) else {
            throw DemoScriptError(step: nil, message: "\(Self.flag) needs the path of a script")
        }
        // Each of those takes its one picture and quits, half a second in.
        if let other = ["--demo-export", "--demo-export-notch"].first(where: arguments.contains) {
            throw DemoScriptError(step: nil, message: "\(Self.flag) does not go with \(other); a script takes its pictures with \"export\" steps")
        }
        let script = URL(fileURLWithPath: path)
        var launch = DemoLaunch(script: script, output: script.deletingLastPathComponent(), strict: arguments.contains(strictFlag))
        if let flag = arguments.firstIndex(of: outputFlag) {
            guard let folder = value(after: flag) else {
                throw DemoScriptError(step: nil, message: "\(outputFlag) needs the path of a folder")
            }
            launch = DemoLaunch(script: script, output: URL(fileURLWithPath: folder, isDirectory: true), strict: launch.strict)
        }
        if let flag = arguments.firstIndex(of: waitFlag) {
            guard let seconds = value(after: flag).flatMap(Double.init), (0...longestQueue).contains(seconds) else {
                throw DemoScriptError(step: nil, message: "\(waitFlag) needs a number of seconds from 0 to \(JSONValue.describe(longestQueue))")
            }
            launch.wait = seconds
        }
        return launch
    }
}

// The element drawn at a place, worked out from a tree as the `tree` step
// writes it. SwiftUI's elements are no views, and nothing in AppKit says
// which of them a point is in.
enum DemoTree {
    // The deepest element whose frame holds the point; of two side by side,
    // the later, which is drawn over the earlier. `children` is left out of
    // what is returned.
    static func element(at point: CGPoint, in node: JSONValue) -> [String: JSONValue]? {
        guard case .object(var fields) = node else { return nil }
        let holds = fields["frame"]?.rect?.contains(point) ?? false
        // What a scroll area has scrolled out of its frame is still in the
        // tree, and is not there to be hit.
        if fields["role"] == .string("AXScrollArea"), !holds { return nil }
        if case .array(let children)? = fields["children"] {
            for child in children.reversed() {
                if let hit = element(at: point, in: child) { return hit }
            }
        }
        guard holds else { return nil }
        fields["children"] = nil
        return fields
    }
}

// Between a script's coordinates (points from the top-left corner of the
// window's content, y downwards) and AppKit's (y upwards: from the bottom
// of the window for an event, from the bottom of the main screen for an
// accessibility frame).
struct DemoGeometry: Equatable, Sendable {
    // The window's content, in screen coordinates.
    let content: CGRect

    func screenPoint(_ point: CGPoint) -> CGPoint {
        CGPoint(x: content.minX + point.x, y: content.maxY - point.y)
    }

    func scriptPoint(fromScreen point: CGPoint) -> CGPoint {
        CGPoint(x: point.x - content.minX, y: content.maxY - point.y)
    }

    func scriptRect(fromScreen rect: CGRect) -> CGRect {
        CGRect(x: rect.minX - content.minX, y: content.maxY - rect.maxY, width: rect.width, height: rect.height)
    }

    // The place of a screen point in a window with this frame, as an event
    // to that window gives it.
    static func windowPoint(_ screen: CGPoint, inWindowFramed frame: CGRect) -> CGPoint {
        CGPoint(x: screen.x - frame.minX, y: screen.y - frame.minY)
    }

    // A frame of AppKit's, which counts up from the bottom of the main
    // screen, as a script gives the window's place and reads it: from the
    // top-left corner of that screen, y downwards. It is its own inverse.
    static func fromTop(_ frame: CGRect, ofScreenHigh height: CGFloat) -> CGRect {
        CGRect(x: frame.minX, y: height - frame.maxY, width: frame.width, height: frame.height)
    }

    // The part of an element that the scroll areas it lies in leave to be
    // seen; nil when they hide all of it.
    static func showing(_ frame: CGRect, through clips: [CGRect]) -> CGRect? {
        let left = clips.reduce(frame) { $0.intersection($1) }
        return left.isNull || left.isEmpty ? nil : left
    }

    // A frame moved no further than it takes to lie inside the bounds, in
    // AppKit's coordinates. One too large for them keeps its top-left
    // corner in, where the window's buttons are.
    static func kept(_ frame: CGRect, inside bounds: CGRect) -> CGRect {
        var kept = frame
        kept.origin.x = max(bounds.minX, min(frame.minX, bounds.maxX - frame.width))
        kept.origin.y = min(bounds.maxY - frame.height, max(frame.minY, bounds.minY))
        return kept
    }

    // The place on one of the screens nearest to a point, a point in from
    // the edge: where the pointer can be put when it cannot be put there.
    static func nearest(to point: CGPoint, onScreens screens: [CGRect]) -> CGPoint? {
        let places = screens.map { screen -> CGPoint in
            let inside = screen.insetBy(dx: 1, dy: 1)
            return CGPoint(x: min(max(point.x, inside.minX), inside.maxX), y: min(max(point.y, inside.minY), inside.maxY))
        }
        return places.min { hypot($0.x - point.x, $0.y - point.y) < hypot($1.x - point.x, $1.y - point.y) }
    }

    // The places a drag passes through after the press: evenly spaced, and
    // ending exactly where it is let go.
    static func path(from start: CGPoint, to end: CGPoint, steps: Int) -> [CGPoint] {
        let count = max(1, steps)
        return (1...count).map { step in
            let part = CGFloat(step) / CGFloat(count)
            return CGPoint(x: start.x + (end.x - start.x) * part, y: start.y + (end.y - start.y) * part)
        }
    }
}
#endif
