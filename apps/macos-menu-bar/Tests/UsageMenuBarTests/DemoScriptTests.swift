import AppKit
import XCTest
@testable import UsageMenuBar

final class DemoScriptTests: XCTestCase {
    private func script(_ json: String) throws -> DemoScript {
        try DemoScript(data: Data(json.utf8))
    }

    // What the app says of a script it will not play; nil for one it will.
    private func complaint(_ json: String) -> String? {
        do {
            _ = try script(json)
            return nil
        } catch {
            return String(describing: error)
        }
    }

    func testAScriptIsReadStepByStep() throws {
        let steps = try script("""
        [
          {"do": "click", "label": "General"},
          {"do": "click", "x": 120, "y": 300, "count": 2, "button": "right"},
          {"do": "wait", "seconds": 0.5},
          {"do": "export", "file": "after.png", "required": true, "settle": 1}
        ]
        """).steps
        XCTAssertEqual(steps.count, 4)
        XCTAssertEqual(steps[0].action, .click(.element(DemoQuery(label: "General")), count: 1, button: .left, via: .event))
        XCTAssertFalse(steps[0].required)
        XCTAssertNil(steps[0].settle)
        // The step is kept as written, for the run's record.
        XCTAssertEqual(steps[0].source, .object(["do": .string("click"), "label": .string("General")]))
        XCTAssertEqual(steps[1].action, .click(.point(CGPoint(x: 120, y: 300)), count: 2, button: .right, via: .event))
        XCTAssertEqual(steps[2].action, .wait(0.5))
        XCTAssertEqual(steps[3].action, .export(file: "after.png"))
        XCTAssertTrue(steps[3].required)
        XCTAssertEqual(steps[3].settle, 1)
        XCTAssertEqual(try script("[]").steps.count, 0)
    }

    func testAnElementIsNamedByWhatTheTreeSaysOfIt() throws {
        let hover = try script(#"[{"do": "hover", "label": "Card opacity", "role": "slider", "index": 1, "offset": {"x": 60}}]"#)
        XCTAssertEqual(hover.steps[0].action, .hover(.element(DemoQuery(label: "Card opacity", role: "slider", index: 1, offset: CGSize(width: 60, height: 0)))))
        // A role alone will do, where the page has one such control.
        let menu = try script(#"[{"do": "click", "role": "AXMenuButton", "via": "accessibility"}]"#)
        XCTAssertEqual(menu.steps[0].action, .click(.element(DemoQuery(role: "AXMenuButton")), count: 1, button: .left, via: .accessibility))
    }

    func testADragNamesBothItsEnds() throws {
        let drag = try script(#"[{"do": "drag", "from": {"contains": "OpenCode Go"}, "to": {"x": 900, "y": 320}, "hold": 0.5, "steps": 20}]"#)
        XCTAssertEqual(drag.steps[0].action, .drag(from: .element(DemoQuery(contains: "OpenCode Go")), to: .point(CGPoint(x: 900, y: 320)), hold: 0.5, steps: 20))
        // Without a hold it is a plain drag, in a dozen moves.
        let plain = try script(#"[{"do": "drag", "from": {"x": 1, "y": 2}, "to": {"x": 3, "y": 4}}]"#)
        XCTAssertEqual(plain.steps[0].action, .drag(from: .point(CGPoint(x: 1, y: 2)), to: .point(CGPoint(x: 3, y: 4)), hold: 0, steps: 12))
    }

    // The list of fields a kind of step takes is what an unknown field is
    // told from; these samples hold it to what is really read.
    func testEveryKindOfStepReadsTheFieldsItIsSaidToTake() throws {
        let place = #""x": 1, "y": 2"#
        let named = #""label": "a", "contains": "b", "identifier": "c", "role": "button", "subrole": "d", "help": "e", "index": 0"#
        let element = #"\#(named), "offset": {"x": 1, "y": 2}"#
        let samples: [DemoVerb: [String]] = [
            .export: [#"{"do": "export", "file": "a.png"}"#],
            .tree: [#"{"do": "tree", "file": "a.json"}"#],
            .expect: [#"{"do": "expect", \#(named), "selected": true, "enabled": true, "focused": false, "checked": true, "value": 0.5, "within": 0.1, "timeout": 2}"#,
                      #"{"do": "expect", "label": "a", "exists": false}"#],
            .click: [#"{"do": "click", \#(place), "count": 2, "button": "right", "via": "event"}"#, #"{"do": "click", \#(element)}"#],
            .hover: [#"{"do": "hover", \#(place)}"#, #"{"do": "hover", \#(element)}"#],
            .drag: [#"{"do": "drag", "from": {\#(place)}, "to": {\#(element)}, "hold": 0.4, "steps": 12}"#],
            .scroll: [#"{"do": "scroll", \#(place), "dx": 0, "dy": -200}"#, #"{"do": "scroll", \#(element), "dx": 40}"#],
            .key: [#"{"do": "key", "key": "cmd+,"}"#],
            .type: [#"{"do": "type", "text": "hello"}"#],
            .page: [#"{"do": "page", "id": "settings"}"#],
            .resize: [#"{"do": "resize", "width": 900, "height": 700}"#],
            .move: [#"{"do": "move", "x": 40, "y": 60}"#],
            .appearance: [#"{"do": "appearance", "value": "light"}"#],
            .notch: [#"{"do": "notch", "open": true}"#],
            .wait: [#"{"do": "wait", "seconds": 0.5}"#],
        ]
        for verb in DemoVerb.allCases {
            var written: Set<String> = []
            for json in samples[verb] ?? [] {
                let step = try DemoStep(JSONDecoder().decode(JSONValue.self, from: Data(json.utf8)))
                if case .object(let fields) = step.source { written.formUnion(fields.keys) }
            }
            XCTAssertEqual(written.subtracting(DemoVerb.everyStep), verb.fields, verb.rawValue)
        }
    }

    func testAWrongScriptSaysWhatIsWrongAndInWhichStep() {
        XCTAssertEqual(complaint(#"{"do": "click", "label": "General"}"#), "a script is a JSON list of steps, not an object")
        XCTAssertEqual(complaint("[7]"), #"step 0: a step is an object such as {"do": "click", "label": "General"}, not a number"#)
        XCTAssertEqual(complaint(#"[{"label": "General"}]"#), #"step 0: needs "do""#)
        XCTAssertEqual(complaint(#"[{"do": "click", "label": "General"}, {"do": "press", "label": "General"}]"#),
                       #"step 1: "press" is not a step; the steps are export, tree, expect, click, hover, drag, scroll, key, type, page, resize, move, appearance, notch, wait"#)
        // A misspelt field is named, not the gap it leaves.
        XCTAssertEqual(complaint(#"[{"do": "click", "lable": "General"}]"#),
                       #"step 0: "click" has an unknown field "lable"; it takes button, contains, count, help, identifier, index, label, offset, role, subrole, via, x, y"#)
        XCTAssertEqual(complaint(#"[{"do": "drag", "from": {"x": 1, "y": 2, "z": 3}, "to": {"x": 3, "y": 4}}]"#),
                       #"step 0: "drag" "from" has an unknown field "z""#)
        XCTAssertEqual(complaint(#"[{"do": "wait", "seconds": "long"}]"#), #"step 0: "wait" has text for "seconds", which takes a number"#)
        XCTAssertEqual(complaint(#"[{"do": "wait", "seconds": 600}]"#), #"step 0: "wait" has 600 for "seconds", which goes from 0 to 60"#)
        XCTAssertEqual(complaint(#"[{"do": "wait"}]"#), #"step 0: "wait" needs "seconds""#)
        XCTAssertEqual(complaint(#"[{"do": "click", "label": "General", "count": 0}]"#),
                       #"step 0: "click" has 0 for "count", which takes a whole number from 1 to 3"#)
        XCTAssertEqual(complaint(#"[{"do": "click", "label": "General", "button": "middle"}]"#),
                       #"step 0: "click" has "middle" for "button", which takes "left" or "right""#)
        XCTAssertEqual(complaint(#"[{"do": "scroll", "x": 1, "y": 2}]"#), #"step 0: "scroll" needs "dx" or "dy", the points to scroll by"#)
        XCTAssertEqual(complaint(#"[{"do": "key", "key": "hyper+tab"}]"#),
                       #"step 0: "hyper" in "hyper+tab" is not a modifier; use cmd, shift, alt or ctrl"#)
        XCTAssertEqual(complaint(#"[{"do": "click", "label": "General"}"#)?.hasPrefix("not valid JSON"), true)
        XCTAssertEqual(complaint("")?.hasPrefix("not valid JSON"), true)
        // Sound JSON with a number no Double holds is refused as well.
        XCTAssertNotNil(complaint(#"[{"do": "wait", "seconds": 1e999}]"#))
    }

    // A number past what the system counts in would end the app in the
    // middle of a run; it is refused before the run begins.
    func testNoPlaceIsFurtherThanAScreenGoes() {
        XCTAssertNil(complaint(#"[{"do": "click", "x": -60, "y": 100000}]"#))
        XCTAssertEqual(complaint(#"[{"do": "click", "x": 1e15, "y": 3}]"#),
                       #"step 0: "click" has 1000000000000000 for "x", which goes from -100000 to 100000"#)
        XCTAssertEqual(complaint(#"[{"do": "click", "label": "Overview", "offset": {"x": 1e19}}]"#),
                       #"step 0: "click" "offset" has 1e+19 for "x", which goes from -100000 to 100000"#)
        XCTAssertEqual(complaint(#"[{"do": "scroll", "x": 700, "y": 300, "dy": 1e300}]"#),
                       #"step 0: "scroll" has 1e+300 for "dy", which goes from -100000 to 100000"#)
        XCTAssertEqual(complaint(#"[{"do": "drag", "from": {"x": 1, "y": 2}, "to": {"x": 3, "y": -200000}}]"#),
                       #"step 0: "drag" "to" has -200000 for "y", which goes from -100000 to 100000"#)
        XCTAssertEqual(complaint(#"[{"do": "move", "x": 200000, "y": 0}]"#),
                       #"step 0: "move" has 200000 for "x", which goes from -100000 to 100000"#)
    }

    func testAnExpectStepNamesAnElementAndTheStateItShouldBeIn() throws {
        let steps = try script("""
        [
          {"do": "expect", "label": "History", "role": "button", "selected": true, "timeout": 3},
          {"do": "expect", "contains": "Kimi", "exists": false},
          {"do": "expect", "label": "Card opacity", "value": 0.2, "within": 0.05},
          {"do": "expect", "role": "AXMenuItem", "label": "English", "checked": true, "enabled": true, "focused": false},
          {"do": "expect", "role": "AXMenuButton", "value": "English"},
          {"do": "move", "x": 40, "y": 60}
        ]
        """).steps
        XCTAssertEqual(steps[0].action, .expect(DemoQuery(label: "History", role: "button"), DemoExpectation(selected: true), timeout: 3))
        // A moment is allowed for an animation, unless the step says how long.
        XCTAssertEqual(steps[1].action, .expect(DemoQuery(contains: "Kimi"), DemoExpectation(exists: false), timeout: 1))
        XCTAssertEqual(steps[2].action, .expect(DemoQuery(label: "Card opacity"), DemoExpectation(value: .number(0.2), within: 0.05), timeout: 1))
        XCTAssertEqual(steps[3].action, .expect(DemoQuery(label: "English", role: "AXMenuItem"),
                                                DemoExpectation(enabled: true, focused: false, checked: true), timeout: 1))
        XCTAssertEqual(steps[4].action, .expect(DemoQuery(role: "AXMenuButton"), DemoExpectation(value: .string("English")), timeout: 1))
        XCTAssertEqual(steps[5].action, .move(x: 40, y: 60))

        let element = #"an element ("label", "contains", "identifier", "role", "subrole" or "help")"#
        XCTAssertEqual(complaint(#"[{"do": "expect", "selected": true}]"#), #"step 0: "expect" needs \#(element) to look for"#)
        XCTAssertEqual(complaint(#"[{"do": "expect", "x": 10, "y": 10}]"#)?.hasPrefix(#"step 0: "expect" has an unknown field "x""#), true)
        XCTAssertEqual(complaint(#"[{"do": "expect", "label": "History", "exists": false, "selected": true}]"#),
                       #"step 0: "expect" takes "exists": false alone: what is not there has no state"#)
        XCTAssertEqual(complaint(#"[{"do": "expect", "label": "History", "value": true}]"#),
                       #"step 0: "expect" has true or false for "value", which takes text or a number"#)
        XCTAssertEqual(complaint(#"[{"do": "expect", "label": "History", "value": "a", "within": 0.1}]"#),
                       #"step 0: "expect" takes "within" with a number for "value""#)
        XCTAssertEqual(complaint(#"[{"do": "move", "x": 10}]"#),
                       #"step 0: "move" needs "x" and "y", where on the screen the corner of the window's content goes"#)
    }

    func testAnExpectationSaysWhatIsNotAsItShouldBe() {
        let row: [String: JSONValue] = ["role": .string("AXButton"), "label": .string("History"), "enabled": .bool(true),
                                        "focused": .bool(false), "selected": .bool(true)]
        XCTAssertNil(DemoExpectation().unmet(by: row))
        XCTAssertNil(DemoExpectation(selected: true, enabled: true).unmet(by: row))
        XCTAssertEqual(DemoExpectation(selected: false).unmet(by: row), #""selected" is true, not false"#)
        XCTAssertEqual(DemoExpectation(selected: false, focused: true).unmet(by: row),
                       #""selected" is true, not false; "focused" is false, not true"#)
        // Only a menu's item has a tick to speak of.
        XCTAssertEqual(DemoExpectation(checked: true).unmet(by: row), #"it has no "checked""#)
        XCTAssertEqual(DemoExpectation(value: .number(1)).unmet(by: row), #""value" is nothing, not 1"#)

        // A slider dragged to a place lands near a value, not on it.
        let slider: [String: JSONValue] = ["role": .string("AXSlider"), "value": .number(0.197)]
        XCTAssertNil(DemoExpectation(value: .number(0.2), within: 0.01).unmet(by: slider))
        XCTAssertEqual(DemoExpectation(value: .number(0.2)).unmet(by: slider), #""value" is 0.197, not 0.2"#)
        XCTAssertEqual(DemoExpectation(value: .string("30 days")).unmet(by: slider), #""value" is 0.197, not "30 days""#)
        XCTAssertNil(DemoExpectation(value: .string("30 days")).unmet(by: ["value": .string("30 days")]))
    }

    func testAStepActsAtAPlaceOrOnAnElementAndNotBoth() {
        let element = #"an element ("label", "contains", "identifier", "role", "subrole" or "help")"#
        XCTAssertEqual(complaint(#"[{"do": "click"}]"#), #"step 0: "click" needs a place ("x" and "y") or \#(element)"#)
        XCTAssertEqual(complaint(#"[{"do": "click", "x": 10}]"#), #"step 0: "click" needs both "x" and "y""#)
        XCTAssertEqual(complaint(#"[{"do": "click", "x": 10, "y": 10, "label": "General"}]"#),
                       #"step 0: "click" takes a place ("x" and "y") or \#(element), not both"#)
        XCTAssertEqual(complaint(#"[{"do": "click", "x": 10, "y": 10, "index": 2}]"#),
                       #"step 0: "click" takes "index" and "offset" with an element, not with a place"#)
        XCTAssertEqual(complaint(#"[{"do": "drag", "from": {"x": 1, "y": 2}, "to": {"x": 3}}]"#), #"step 0: "drag" "to" needs both "x" and "y""#)
        XCTAssertEqual(complaint(#"[{"do": "drag", "from": {"x": 1, "y": 2}}]"#), #"step 0: "drag" needs "to""#)
        // A press through accessibility is of an element, once.
        XCTAssertEqual(complaint(#"[{"do": "click", "x": 10, "y": 10, "via": "accessibility"}]"#),
                       #"step 0: "click" can press an element through accessibility, not a place"#)
        XCTAssertEqual(complaint(#"[{"do": "click", "label": "General", "count": 2, "via": "accessibility"}]"#),
                       #"step 0: "click" presses once through accessibility; leave out "count" and "button""#)
    }

    func testAPictureOrATreeIsWrittenBesideTheOthersAndNowhereElse() {
        XCTAssertNil(complaint(#"[{"do": "export", "file": "overview.png"}, {"do": "tree", "file": "Overview.JSON"}]"#))
        for name in ["../out.png", "sub/out.png", "/tmp/out.png", "out.jpg", "out", ".out.png"] {
            XCTAssertEqual(complaint(#"[{"do": "export", "file": "\#(name)"}]"#),
                           #"step 0: "export" has "\#(name)" for "file", which takes a file name ending in .png, without a folder"#)
        }
        XCTAssertEqual(complaint(#"[{"do": "tree", "file": "out.png"}]"#),
                       #"step 0: "tree" has "out.png" for "file", which takes a file name ending in .json, without a folder"#)
        // The Mac's disk takes RUN.JSON and run.json for one name.
        for name in ["run.json", "RUN.JSON"] {
            XCTAssertEqual(complaint(#"[{"do": "tree", "file": "\#(name)"}]"#), #"step 0: "tree" cannot write run.json: that is the run's own record"#)
        }
        // A second file of the same name would replace the first.
        XCTAssertEqual(complaint(#"[{"do": "export", "file": "a.png"}, {"do": "tree", "file": "a.json"}, {"do": "export", "file": "A.png"}]"#),
                       "step 2: writes A.png, which step 0 has written; a later picture or tree needs a name of its own")
    }

    func testAScriptDoesNotWriteOverItself() throws {
        let steps = try script(#"[{"do": "export", "file": "a.png"}, {"do": "tree", "file": "Steps.json"}]"#)
        func refusal(_ launch: DemoLaunch) -> String? {
            do {
                try steps.checkOutput(of: launch)
                return nil
            } catch {
                return String(describing: error)
            }
        }
        let script = URL(fileURLWithPath: "/demo/run/steps.json")
        XCTAssertEqual(refusal(DemoLaunch(script: script, output: URL(fileURLWithPath: "/demo/run", isDirectory: true))),
                       "step 1: would write over the script itself; give the file another name, or the run a folder with --demo-script-output")
        XCTAssertNil(refusal(DemoLaunch(script: script, output: URL(fileURLWithPath: "/demo/out", isDirectory: true))))
        XCTAssertNil(refusal(DemoLaunch(script: URL(fileURLWithPath: "/demo/run/other.json"), output: URL(fileURLWithPath: "/demo/run", isDirectory: true))))
    }

    func testKeysAreNamedAsTheyAreSaid() throws {
        XCTAssertEqual(try DemoKey.parse("tab"), DemoKey(keyCode: 48, characters: "\t", plainCharacters: "\t", modifiers: []))
        // Shift-Tab is a character of its own.
        XCTAssertEqual(try DemoKey.parse("shift+tab"), DemoKey(keyCode: 48, characters: "\u{19}", plainCharacters: "\u{19}", modifiers: .shift))
        XCTAssertEqual(try DemoKey.parse("return"), DemoKey(keyCode: 36, characters: "\r", plainCharacters: "\r", modifiers: []))
        XCTAssertEqual(try DemoKey.parse("Escape"), DemoKey(keyCode: 53, characters: "\u{1B}", plainCharacters: "\u{1B}", modifiers: []))
        XCTAssertEqual(try DemoKey.parse("esc"), try DemoKey.parse("escape"))
        XCTAssertEqual(try DemoKey.parse("space"), DemoKey(keyCode: 49, characters: " ", plainCharacters: " ", modifiers: []))
        for (name, code) in [("up", 126), ("down", 125), ("left", 123), ("right", 124)] {
            let arrow = try DemoKey.parse(name)
            XCTAssertEqual(Int(arrow.keyCode), code, name)
            XCTAssertEqual(arrow.modifiers, [.function, .numericPad], name)
            XCTAssertEqual(arrow.characters.unicodeScalars.count, 1, name)
        }
        XCTAssertEqual(try DemoKey.parse("down").characters.unicodeScalars.first?.value, UInt32(NSDownArrowFunctionKey))
        XCTAssertEqual(try DemoKey.parse("cmd+r"), DemoKey(keyCode: 15, characters: "r", plainCharacters: "r", modifiers: .command))
        XCTAssertEqual(try DemoKey.parse("cmd+,"), DemoKey(keyCode: 43, characters: ",", plainCharacters: ",", modifiers: .command))
        XCTAssertEqual(try DemoKey.parse("command+option+ctrl+a").modifiers, [.command, .option, .control])
        // With Command held, Shift shows only in the characters "without modifiers".
        let redo = DemoKey(keyCode: 6, characters: "z", plainCharacters: "Z", modifiers: [.command, .shift])
        XCTAssertEqual(try DemoKey.parse("cmd+shift+z"), redo)
        XCTAssertEqual(try DemoKey.parse("cmd+Z"), redo)
        // The key may be the plus sign itself, which is Shift and the equals key.
        XCTAssertEqual(try DemoKey.parse("+"), DemoKey(keyCode: 24, characters: "+", plainCharacters: "+", modifiers: .shift))
        XCTAssertEqual(try DemoKey.parse("cmd++"), DemoKey(keyCode: 24, characters: "=", plainCharacters: "+", modifiers: [.command, .shift]))
        let refresh = try DemoKey.parse("F5")
        XCTAssertEqual(refresh.keyCode, 96)
        XCTAssertEqual(refresh.modifiers, .function)
        XCTAssertEqual(refresh.characters.unicodeScalars.first?.value, UInt32(NSF5FunctionKey))
    }

    func testAKeyThatIsNotOneIsRefused() {
        func refusal(_ key: String) -> String? {
            do {
                _ = try DemoKey.parse(key)
                return nil
            } catch {
                return String(describing: error)
            }
        }
        XCTAssertEqual(refusal("hyper+tab"), #""hyper" in "hyper+tab" is not a modifier; use cmd, shift, alt or ctrl"#)
        XCTAssertEqual(refusal("cmd+"), #""cmd+" names no key"#)
        XCTAssertEqual(refusal(""), "\"\" names no key")
        XCTAssertEqual(refusal("tabb")?.hasPrefix(#""tabb" in "tabb" is not a key"#), true)
        XCTAssertNil(refusal("a"))
    }

    func testTextIsTypedKeyByKey() {
        XCTAssertEqual(DemoKey.typed("a"), DemoKey(keyCode: 0, characters: "a", plainCharacters: "a", modifiers: []))
        XCTAssertEqual(DemoKey.typed("A"), DemoKey(keyCode: 0, characters: "A", plainCharacters: "A", modifiers: .shift))
        XCTAssertEqual(DemoKey.typed("4"), DemoKey(keyCode: 21, characters: "4", plainCharacters: "4", modifiers: []))
        XCTAssertEqual(DemoKey.typed("!"), DemoKey(keyCode: 18, characters: "!", plainCharacters: "!", modifiers: .shift))
        XCTAssertEqual(DemoKey.typed(" "), DemoKey(keyCode: 49, characters: " ", plainCharacters: " ", modifiers: []))
        XCTAssertEqual(DemoKey.typed("\n"), DemoKey(keyCode: 36, characters: "\r", plainCharacters: "\r", modifiers: []))
        // Shift held with a key types its other face.
        XCTAssertEqual(DemoKey.typed("1", with: .shift), DemoKey.typed("!"))
        // A US keyboard has no key for it; the text still arrives.
        XCTAssertEqual(DemoKey.typed("é"), DemoKey(keyCode: 0, characters: "é", plainCharacters: "é", modifiers: []))
        XCTAssertEqual(DemoKey.typed("舟").characters, "舟")
    }

    func testTheFlagNamesTheScriptAndWhereItsOutputGoes() throws {
        XCTAssertNil(try DemoScript.launch(in: ["UsageMenuBar", "--demo", "--demo-page", "settings"]))
        // Beside the script, unless a folder is named.
        let beside = try XCTUnwrap(DemoScript.launch(in: ["UsageMenuBar", "--demo", "--demo-script", "/demo/run/steps.json"]))
        XCTAssertEqual(beside.script.path, "/demo/run/steps.json")
        XCTAssertEqual(beside.output.path, "/demo/run")
        XCTAssertFalse(beside.strict)
        XCTAssertEqual(beside.wait, 0)
        let elsewhere = try XCTUnwrap(DemoScript.launch(in: ["UsageMenuBar", "--demo", "--demo-script-output", "/demo/out", "--demo-script-strict",
                                                             "--demo-script", "/demo/run/steps.json", "--demo-script-wait", "90"]))
        XCTAssertEqual(elsewhere.script.path, "/demo/run/steps.json")
        XCTAssertEqual(elsewhere.output.path, "/demo/out")
        XCTAssertTrue(elsewhere.strict)
        XCTAssertEqual(elsewhere.wait, 90)

        func refusal(_ arguments: [String]) -> String? {
            do {
                _ = try DemoScript.launch(in: arguments)
                return nil
            } catch {
                return String(describing: error)
            }
        }
        XCTAssertEqual(refusal(["UsageMenuBar", "--demo", "--demo-script"]), "--demo-script needs the path of a script")
        XCTAssertEqual(refusal(["UsageMenuBar", "--demo", "--demo-script", "--demo-page", "settings"]), "--demo-script needs the path of a script")
        XCTAssertEqual(refusal(["UsageMenuBar", "--demo", "--demo-script", "steps.json", "--demo-script-output"]),
                       "--demo-script-output needs the path of a folder")
        XCTAssertEqual(refusal(["UsageMenuBar", "--demo", "--demo-script", "steps.json", "--demo-export", "out.png"]),
                       #"--demo-script does not go with --demo-export; a script takes its pictures with "export" steps"#)
        for seconds in [[], ["soon"], ["-1"], ["86400"]] {
            XCTAssertEqual(refusal(["UsageMenuBar", "--demo", "--demo-script", "steps.json", "--demo-script-wait"] + seconds),
                           "--demo-script-wait needs a number of seconds from 0 to 3600")
        }
    }

    func testPlacesAreCountedFromTheTopLeftOfTheWindowsContent() {
        // The window's content as AppKit has it: from the bottom of the screen.
        let geometry = DemoGeometry(content: CGRect(x: 836, y: 778, width: 1400, height: 690))
        XCTAssertEqual(geometry.screenPoint(.zero), CGPoint(x: 836, y: 1468))
        XCTAssertEqual(geometry.screenPoint(CGPoint(x: 120, y: 300)), CGPoint(x: 956, y: 1168))
        XCTAssertEqual(geometry.scriptPoint(fromScreen: CGPoint(x: 956, y: 1168)), CGPoint(x: 120, y: 300))
        // A frame's corner moves from its bottom to its top.
        XCTAssertEqual(geometry.scriptRect(fromScreen: CGRect(x: 846, y: 1361, width: 200, height: 30)), CGRect(x: 10, y: 77, width: 200, height: 30))
        // Over an edge: a menu hanging below the window, a panel above it.
        XCTAssertEqual(geometry.scriptRect(fromScreen: CGRect(x: 898, y: 1260, width: 1276, height: 468)), CGRect(x: 62, y: -260, width: 1276, height: 468))
        // An event counts from the bottom-left of the window it goes to.
        XCTAssertEqual(DemoGeometry.windowPoint(CGPoint(x: 956, y: 1168), inWindowFramed: CGRect(x: 836, y: 778, width: 1400, height: 690)),
                       CGPoint(x: 120, y: 390))
    }

    func testTheWindowsPlaceOnTheScreenIsCountedFromTheTopToo() {
        // A screen 1728 points high: the window's content, 30 points under its top edge.
        let content = CGRect(x: 0, y: 1008, width: 1400, height: 690)
        let place = DemoGeometry.fromTop(content, ofScreenHigh: 1728)
        XCTAssertEqual(place, CGRect(x: 0, y: 30, width: 1400, height: 690))
        // And back, for a `move` step.
        XCTAssertEqual(DemoGeometry.fromTop(place, ofScreenHigh: 1728), content)
    }

    func testAScrollAreaShowsOnlyWhatIsInsideIt() {
        let area = CGRect(x: 220, y: 59, width: 680, height: 389)
        XCTAssertEqual(DemoGeometry.showing(CGRect(x: 732, y: 93, width: 140, height: 16), through: [area]), CGRect(x: 732, y: 93, width: 140, height: 16))
        // Half under the header.
        XCTAssertEqual(DemoGeometry.showing(CGRect(x: 824, y: 50, width: 47, height: 22), through: [area]), CGRect(x: 824, y: 59, width: 47, height: 13))
        // All of it scrolled away, or hidden by an area inside the first.
        XCTAssertNil(DemoGeometry.showing(CGRect(x: 824, y: 24, width: 47, height: 22), through: [area]))
        XCTAssertNil(DemoGeometry.showing(CGRect(x: 732, y: 93, width: 140, height: 16), through: [area, CGRect(x: 220, y: 200, width: 680, height: 100)]))
        XCTAssertEqual(DemoGeometry.showing(area, through: []), area)
    }

    func testAWindowIsKeptOnTheScreenByItsTopLeftCorner() {
        // The room a screen has, in AppKit's coordinates: y counts upwards.
        let room = CGRect(x: 0, y: 90, width: 3072, height: 1608)
        let inside = CGRect(x: 836, y: 778, width: 1400, height: 690)
        XCTAssertEqual(DemoGeometry.kept(inside, inside: room), inside)
        XCTAssertEqual(DemoGeometry.kept(CGRect(x: 2500, y: 1500, width: 1400, height: 690), inside: room), CGRect(x: 1672, y: 1008, width: 1400, height: 690))
        XCTAssertEqual(DemoGeometry.kept(CGRect(x: -200, y: -100, width: 1400, height: 690), inside: room), CGRect(x: 0, y: 90, width: 1400, height: 690))
        // Too large for the screen: the corner with the window's buttons stays on it.
        XCTAssertEqual(DemoGeometry.kept(CGRect(x: 100, y: 100, width: 5000, height: 3000), inside: room), CGRect(x: 0, y: -1302, width: 5000, height: 3000))
    }

    func testThePointerGoesBackToAPlaceOnAScreen() {
        let screens = [CGRect(x: 0, y: 0, width: 3072, height: 1728), CGRect(x: 3072, y: 0, width: 1920, height: 1080)]
        XCTAssertEqual(DemoGeometry.nearest(to: CGPoint(x: 400, y: 300), onScreens: screens), CGPoint(x: 400, y: 300))
        // On the very edge, where the pointer often rests, it is put a point in.
        XCTAssertEqual(DemoGeometry.nearest(to: CGPoint(x: 0, y: 500), onScreens: screens), CGPoint(x: 1, y: 500))
        XCTAssertEqual(DemoGeometry.nearest(to: CGPoint(x: 800, y: 0), onScreens: screens), CGPoint(x: 800, y: 1))
        // Above the second screen, which is the lower of the two.
        XCTAssertEqual(DemoGeometry.nearest(to: CGPoint(x: 4000, y: 1500), onScreens: screens), CGPoint(x: 4000, y: 1079))
        XCTAssertNil(DemoGeometry.nearest(to: CGPoint(x: 400, y: 300), onScreens: []))
    }

    func testADragMovesEvenlyAndEndsWhereItIsLetGo() {
        XCTAssertEqual(DemoGeometry.path(from: .zero, to: CGPoint(x: 100, y: 50), steps: 4),
                       [CGPoint(x: 25, y: 12.5), CGPoint(x: 50, y: 25), CGPoint(x: 75, y: 37.5), CGPoint(x: 100, y: 50)])
        XCTAssertEqual(DemoGeometry.path(from: CGPoint(x: 7, y: 9), to: CGPoint(x: 3, y: 1), steps: 3).last, CGPoint(x: 3, y: 1))
        XCTAssertEqual(DemoGeometry.path(from: .zero, to: CGPoint(x: 100, y: 50), steps: 0), [CGPoint(x: 100, y: 50)])
    }

    func testAnElementIsMatchedByNameRoleAndIdentifier() {
        let general = DemoQuery(label: "General")
        XCTAssertTrue(general.matches(names: ["General"], identifier: nil, role: "AXButton"))
        // The whole name, not a part of it: "contains" is for a part.
        XCTAssertFalse(general.matches(names: ["General settings"], identifier: nil, role: "AXButton"))
        XCTAssertTrue(DemoQuery(contains: "opencode go").matches(names: ["OpenCode Go, Monthly 18% remaining"], identifier: nil, role: "AXButton"))
        // Any of its names will do: the label, the title, the text.
        XCTAssertTrue(general.matches(names: ["Settings", "General"], identifier: nil, role: nil))

        let button = DemoQuery(label: "General", role: "button")
        XCTAssertTrue(button.matches(names: ["General"], identifier: nil, role: "AXButton"))
        XCTAssertFalse(button.matches(names: ["General"], identifier: nil, role: "AXStaticText"))
        XCTAssertFalse(button.matches(names: ["General"], identifier: nil, role: nil))
        XCTAssertEqual(DemoQuery.plainRole("AXMenuButton"), DemoQuery.plainRole("menuButton"))

        let forward = DemoQuery(identifier: "chevron.forward")
        XCTAssertTrue(forward.matches(names: [], identifier: "chevron.forward", role: "AXButton"))
        XCTAssertFalse(forward.matches(names: ["chevron.forward"], identifier: nil, role: "AXButton"))

        // The window's three buttons have no name; a subrole tells them apart.
        let close = DemoQuery(subrole: "AXCloseButton")
        XCTAssertTrue(close.matches(names: [], identifier: nil, role: "AXButton", subrole: "AXCloseButton"))
        XCTAssertTrue(DemoQuery(subrole: "closeButton").matches(names: [], identifier: nil, role: "AXButton", subrole: "AXCloseButton"))
        XCTAssertFalse(close.matches(names: [], identifier: nil, role: "AXButton", subrole: "AXMinimizeButton"))
        XCTAssertFalse(close.matches(names: [], identifier: nil, role: "AXButton"))
        // Two buttons with one label may differ in their tooltips.
        let back = DemoQuery(label: "Overview", help: "every plan")
        XCTAssertTrue(back.matches(names: ["Overview"], identifier: nil, role: "AXButton", help: "Back to every plan"))
        XCTAssertFalse(back.matches(names: ["Overview"], identifier: nil, role: "AXButton", help: "Overview"))
        XCTAssertFalse(back.matches(names: ["Overview"], identifier: nil, role: "AXButton"))
    }

    func testOfASwitchAndItsCaptionTheSwitchIsMeant() {
        XCTAssertEqual(DemoQuery.single(amongRoles: ["AXButton"]), 0)
        XCTAssertEqual(DemoQuery.single(amongRoles: ["AXStaticText"]), 0)
        XCTAssertEqual(DemoQuery.single(amongRoles: ["AXStaticText", "AXCheckBox"]), 1)
        XCTAssertEqual(DemoQuery.single(amongRoles: ["AXCheckBox", "AXStaticText", "AXStaticText"]), 0)
        // Two controls, or two captions, cannot be told apart.
        XCTAssertNil(DemoQuery.single(amongRoles: ["AXButton", "AXButton"]))
        XCTAssertNil(DemoQuery.single(amongRoles: ["AXStaticText", "AXButton", nil]))
        XCTAssertNil(DemoQuery.single(amongRoles: ["AXStaticText", "AXStaticText"]))
        XCTAssertNil(DemoQuery.single(amongRoles: []))
    }

    func testAControlThatIsSwitchedOffTakesNoPress() {
        XCTAssertTrue(DemoQuery.isOff(role: "AXCheckBox", enabled: false, parentOff: false))
        XCTAssertFalse(DemoQuery.isOff(role: "AXCheckBox", enabled: true, parentOff: true))
        XCTAssertTrue(DemoQuery.isOff(role: nil, enabled: false, parentOff: false))
        // What only holds other elements is never called enabled.
        XCTAssertFalse(DemoQuery.isOff(role: "AXWindow", enabled: false, parentOff: false))
        XCTAssertFalse(DemoQuery.isOff(role: "AXScrollArea", enabled: false, parentOff: false))
        // A slider's knob goes by its slider.
        XCTAssertFalse(DemoQuery.isOff(role: "AXValueIndicator", enabled: false, parentOff: false))
        XCTAssertTrue(DemoQuery.isOff(role: "AXValueIndicator", enabled: false, parentOff: true))
    }

    func testAPlaceIsOnTheDeepestElementDrawnThere() throws {
        let tree = try JSONDecoder().decode(JSONValue.self, from: Data("""
        {"role": "AXWindow", "frame": {"x": 0, "y": 0, "width": 400, "height": 300}, "children": [
          {"role": "AXGroup", "frame": {"x": 0, "y": 0, "width": 400, "height": 300}, "children": [
            {"role": "AXStaticText", "value": "Appearance", "frame": {"x": 120, "y": 10, "width": 100, "height": 20}},
            {"role": "AXScrollArea", "frame": {"x": 100, "y": 50, "width": 300, "height": 250}, "children": [
              {"role": "AXSlider", "label": "Card opacity", "frame": {"x": 150, "y": 5, "width": 140, "height": 16}},
              {"role": "AXButton", "label": "One", "frame": {"x": 110, "y": 100, "width": 100, "height": 40}},
              {"role": "AXButton", "label": "Two", "frame": {"x": 200, "y": 100, "width": 100, "height": 40}}
            ]}
          ]},
          {"role": "AXButton", "subrole": "AXCloseButton", "frame": {"x": 10, "y": 7, "width": 12, "height": 14}}
        ]}
        """.utf8))
        func name(atX x: Double, y: Double) -> String? {
            guard let fields = DemoTree.element(at: CGPoint(x: x, y: y), in: tree) else { return nil }
            if case .string(let name)? = fields["label"] ?? fields["value"] ?? fields["subrole"] ?? fields["role"] { return name }
            return nil
        }
        XCTAssertEqual(name(atX: 130, y: 110), "One")
        // Where two overlap, the later one is drawn over the earlier.
        XCTAssertEqual(name(atX: 205, y: 110), "Two")
        // The slider has scrolled up under the header, and the header is what is there.
        XCTAssertEqual(name(atX: 160, y: 12), "Appearance")
        XCTAssertEqual(name(atX: 350, y: 200), "AXScrollArea")
        XCTAssertEqual(name(atX: 15, y: 12), "AXCloseButton")
        XCTAssertEqual(name(atX: 50, y: 200), "AXGroup")
        XCTAssertNil(name(atX: 500, y: 200))
        XCTAssertNil(DemoTree.element(at: CGPoint(x: 50, y: 200), in: tree)?["children"])
    }

    func testPreferencesArePutBackOneByOne() throws {
        let start: [String: Any] = ["cardOrder": ["claude", "codex"], "cardHoverLift": "light", "sidebarWidth": 220]
        let now: [String: Any] = ["cardOrder": ["codex", "claude"], "cardHoverLift": "light", "historyRange": "month"]
        let undo = DemoUndo(from: start, to: now)
        // What changed and what went is written again; what was added is
        // removed; what stayed as it was is left to whoever else writes it.
        XCTAssertEqual(undo.restore as NSDictionary, ["cardOrder": ["claude", "codex"], "sidebarWidth": 220] as NSDictionary)
        XCTAssertEqual(undo.remove, ["historyRange"])
        XCTAssertEqual(undo.names, ["cardOrder", "historyRange", "sidebarWidth"])
        XCTAssertTrue(DemoUndo(from: start, to: start).isEmpty)
        XCTAssertFalse(undo.isEmpty)
        // As it is kept in a file for the next run.
        let read = try XCTUnwrap(DemoUndo(propertyList: undo.propertyList))
        XCTAssertEqual(read.restore as NSDictionary, undo.restore as NSDictionary)
        XCTAssertEqual(read.remove, undo.remove)
        XCTAssertNil(DemoUndo(propertyList: ["restore": 1]))
    }

    @MainActor
    func testARunPutsBackWhatItChangedAndWhatAKilledRunLeft() throws {
        let name = "DemoScriptTests-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: name))
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(name)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer {
            defaults.removePersistentDomain(forName: name)
            try? FileManager.default.removeItem(at: folder)
        }
        defaults.set("light", forKey: "cardHoverLift")

        let run = DemoKeptPreferences(defaults: defaults, domain: name, folder: folder)
        XCTAssertEqual(run.recovered, [])
        defaults.set("off", forKey: "cardHoverLift")
        defaults.set("month", forKey: "historyRange")
        run.restore()
        XCTAssertEqual(defaults.string(forKey: "cardHoverLift"), "light")
        XCTAssertNil(defaults.object(forKey: "historyRange"))

        // A run that is killed never gets to restore. What it had to undo
        // is in a file by then, and the next run undoes it.
        let killed = DemoKeptPreferences(defaults: defaults, domain: name, folder: folder)
        defaults.set("strong", forKey: "cardHoverLift")
        defaults.set("month", forKey: "historyRange")
        killed.keep()
        let next = DemoKeptPreferences(defaults: defaults, domain: name, folder: folder)
        XCTAssertEqual(next.recovered, ["cardHoverLift", "historyRange"])
        XCTAssertEqual(defaults.string(forKey: "cardHoverLift"), "light")
        XCTAssertNil(defaults.object(forKey: "historyRange"))
        next.restore()
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: folder.path), [])
    }

    func testOnlyOneRunHasTheTurn() throws {
        let place = FileManager.default.temporaryDirectory.appendingPathComponent("DemoScriptTests-\(UUID().uuidString).lock")
        defer { try? FileManager.default.removeItem(at: place) }
        func refusal() -> String? {
            do {
                try DemoRunLock.take(waiting: 0, at: place).release()
                return nil
            } catch {
                return String(describing: error)
            }
        }
        let first = try DemoRunLock.take(waiting: 0, at: place)
        XCTAssertEqual(refusal(), "another demo script is running on this Mac; wait for it, or queue behind it with --demo-script-wait SECONDS")
        first.release()
        XCTAssertNil(refusal())
    }

    func testARecordIsPlainJSON() throws {
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        // Whole numbers are written whole, and JSON has no infinity.
        let written = try encoder.encode(JSONValue.object(["a": .number(3), "b": .number(2.5), "c": .number(.infinity), "d": .bool(true)]))
        XCTAssertEqual(String(decoding: written, as: UTF8.self), #"{"a":3,"b":2.5,"c":null,"d":true}"#)
        let read = try JSONDecoder().decode(JSONValue.self, from: Data(#"{"a": [1, "b", true, null, {"c": 0.5}]}"#.utf8))
        XCTAssertEqual(read, .object(["a": .array([.number(1), .string("b"), .bool(true), .null, .object(["c": .number(0.5)])])]))
        // A frame is given to a tenth of a point.
        XCTAssertEqual(JSONValue.rect(CGRect(x: 10.04, y: 77, width: 200, height: 30.26)),
                       .object(["x": .number(10), "y": .number(77), "width": .number(200), "height": .number(30.3)]))
    }
}
