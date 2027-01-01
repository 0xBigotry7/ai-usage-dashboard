import XCTest
@testable import UsageMenuBar

// "Keep it current": what the collector says about the line in Claude Code's
// settings, and on which cards the button stands.
final class KeepCurrentTests: XCTestCase {
    private func provider(_ id: String, state: String = "ready", kind: String = "local_cache", hoursAgo: Double = 0,
                          ring: Bool = true) throws -> UsageProvider {
        let used = #"{"id":"weekly","source":"claude","windowId":"weekly","caption":"This week","tag":"Wk","long":"Weekly","usedPercent":30}"#
        let gauge = ring ? #","gauge":{"pools":[{"id":"main","rings":[\#(used)]}],"views":["concentric"],"defaultView":"concentric"}"# : ""
        let window = ring ? #"{"id":"weekly","label":"Weekly","durationSeconds":604800,"usedPercent":30}"# : ""
        let date = ISO8601DateFormatter().string(from: Date().addingTimeInterval(-hoursAgo * 3_600))
        return try JSONDecoder().decode(UsageProvider.self, from: Data(#"""
        {"id":"\#(id)","name":"Claude Code","shortName":"CL","accent":"#d97757","state":"\#(state)","sourceKind":"\#(kind)",
         "updatedAt":"\#(date)","windows":[\#(window)]\#(gauge)}
        """#.utf8))
    }

    func testTheButtonIsForAClaudeRingOfThisMacThatIsMissingOrOld() throws {
        XCTAssertFalse(try provider("claude").lacksCurrentLimits)
        XCTAssertTrue(try provider("claude", hoursAgo: 2).lacksCurrentLimits)
        XCTAssertTrue(try provider("claude", kind: "session_logs", ring: false).lacksCurrentLimits)
        XCTAssertTrue(try provider("claude", state: "needs_configuration", ring: false).lacksCurrentLimits)
        // A fault has a fix of its own.
        XCTAssertFalse(try provider("claude", state: "auth_error", ring: false).lacksCurrentLimits)

        XCTAssertEqual(try provider("claude").claudeLineCard, "claude")
        XCTAssertEqual(try provider("claude--local").claudeLineCard, "claude")
        XCTAssertEqual(try provider("claude--w1").claudeLineCard, "claude--w1")
        XCTAssertNil(try provider("claude--cloud1", kind: "remote_snapshot").claudeLineCard)
        XCTAssertNil(try provider("claude-fable").claudeLineCard)
        XCTAssertNil(try provider("codex").claudeLineCard)
    }

    @MainActor func testWhatTheCollectorReports() throws {
        let model = SourcesModel(demo: false)
        // An older collector says nothing, so nothing is offered.
        try model.take(Data(#"{"version":"1.4.1","sources":[]}"#.utf8))
        XCTAssertNil(model.claudeLine(for: try provider("claude")))
        try model.take(Data(#"""
        {"version":"1.5.0","sources":[],"claudeLines":{"claude":{"state":"off","own":true},
         "claude--w1":{"state":"on","own":false,"heard":false},
         "claude--w2":{"state":"blocked","message":"Your organization decides about Claude Code’s status line. Nothing was changed."}}}
        """#.utf8))
        let line = try XCTUnwrap(model.claudeLine(for: provider("claude")))
        XCTAssertTrue(line.canTurnOn)
        XCTAssertEqual(line.own, true)
        let second = try XCTUnwrap(model.claudeLines["claude--w1"])
        XCTAssertTrue(second.isOn)
        XCTAssertTrue(second.summary.contains("Nothing has arrived yet"))
        let third = try XCTUnwrap(model.claudeLines["claude--w2"])
        XCTAssertFalse(third.isOn || third.canTurnOn)
        XCTAssertTrue(third.summary.contains("organization"))

        // On and of no use: the card offers nothing, the Sources page the way back.
        try model.take(Data(#"""
        {"version":"1.5.0","sources":[],"claudeLines":{"claude":{"state":"on","own":false,"heard":false,
         "idle":"On, but not used: Claude is switched off here or asked directly."}}}
        """#.utf8))
        XCTAssertNil(model.claudeLine(for: try provider("claude")))
        let idle = try XCTUnwrap(model.claudeLines["claude"])
        XCTAssertTrue(idle.isOn)
        XCTAssertTrue(idle.summary.contains("not used"))
    }

    @MainActor func testTheDemoChangesNothingOutsideItself() async {
        let model = SourcesModel(demo: true)
        XCTAssertEqual(model.claudeLines["claude"]?.canTurnOn, true)
        var refused = await model.setClaudeLine("claude", on: true)
        XCTAssertNil(refused)
        XCTAssertEqual(model.claudeLines["claude"]?.isOn, true)
        refused = await model.setClaudeLine("claude", on: false)
        XCTAssertNil(refused)
        XCTAssertEqual(model.claudeLines["claude"]?.canTurnOn, true)
    }
}
