import XCTest
@testable import UsageMenuBar

// Answers in place of a collector that belongs to another user of this Mac.
private final class SomebodyElses: URLProtocol, @unchecked Sendable {
    static let words = "The local collector belongs to another user of this Mac or to another home folder. Nothing was changed. Quit BurnRings there, then try again."
    nonisolated(unsafe) static var signed: [Bool] = []

    override class func canInit(with request: URLRequest) -> Bool { request.url?.path == "/api/claude-line" }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
        Self.signed.append(request.isSigned)
        let response = HTTPURLResponse(url: request.url!, statusCode: 403, httpVersion: nil, headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(#"{"error":"local_key_wrong","message":"\#(Self.words)","state":"refused"}"#.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
}

// "Keep it current": what the collector says about the line in Claude Code's
// settings, and on which cards the button stands.
final class KeepCurrentTests: XCTestCase {
    private func provider(_ id: String, state: String = "ready", kind: String = "local_cache", hoursAgo: Double = 0,
                          ring: Bool = true, mergedInto: String? = nil) throws -> UsageProvider {
        let used = #"{"id":"weekly","source":"claude","windowId":"weekly","caption":"This week","tag":"Wk","long":"Weekly","usedPercent":30}"#
        let gauge = ring ? #","gauge":{"pools":[{"id":"main","rings":[\#(used)]}],"views":["concentric"],"defaultView":"concentric"}"# : ""
        let window = ring ? #"{"id":"weekly","label":"Weekly","durationSeconds":604800,"usedPercent":30}"# : ""
        let date = ISO8601DateFormatter().string(from: Date().addingTimeInterval(-hoursAgo * 3_600))
        return try JSONDecoder().decode(UsageProvider.self, from: Data(#"""
        {"id":"\#(id)","name":"Claude Code","shortName":"CL","accent":"#d97757","state":"\#(state)","sourceKind":"\#(kind)",
         "updatedAt":"\#(date)","windows":[\#(window)]\#(gauge)\#(mergedInto.map { #","mergedInto":"\#($0)""# } ?? "")}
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

    // The status line brings no Fable limit, so that one may be hours older.
    func testAnOlderFableLimitDoesNotCallForAttentionOnACurrentCard() throws {
        let fable = try provider("claude-fable", hoursAgo: 3, mergedInto: "claude")
        XCTAssertEqual(CollectorHealth.attention([try provider("claude"), fable]), 0)
        XCTAssertEqual(CollectorHealth.attention([try provider("claude", hoursAgo: 3), fable]), 1)
        // With no such card it has one of its own.
        XCTAssertEqual(CollectorHealth.attention([fable]), 1)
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

    @MainActor func testTheNoteIsThereFromBeforeTheLineIsAddedUntilItIsDismissed() throws {
        let suite = "claude-note-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        func report(_ line: String) -> Data { Data(#"{"version":"1.6.0","sources":[],"claudeLines":{"claude":\#(line)}}"#.utf8) }
        let due = report(#"{"state":"off","own":false,"byItself":true}"#), off = report(#"{"state":"off","own":false}"#)
        let on = report(#"{"state":"on","own":false,"heard":true}"#)

        let model = SourcesModel(demo: false, defaults: defaults)
        XCTAssertFalse(model.showsClaudeNote)
        try model.take(off)
        XCTAssertFalse(model.showsClaudeNote, "only the button")
        try model.take(on)
        XCTAssertFalse(model.showsClaudeNote, "pressed, not added by itself")
        try model.take(due)
        XCTAssertTrue(model.showsClaudeNote)
        XCTAssertFalse(defaults.bool(forKey: "claude.lineNote"), "nothing was added yet")

        // Added, and the app was quit: the note is there again, with its Undo.
        defaults.set(true, forKey: "claude.lineNote")
        let again = SourcesModel(demo: false, defaults: defaults)
        XCTAssertFalse(again.showsClaudeNote, "not before the collector says that the line is there")
        try again.take(on)
        XCTAssertTrue(again.showsClaudeNote)
        try again.take(off)
        XCTAssertFalse(again.showsClaudeNote, "taken out by hand")
        try again.take(on)
        again.dismissClaudeNote()
        XCTAssertFalse(again.showsClaudeNote)
        XCTAssertFalse(defaults.bool(forKey: "claude.lineNote"))
    }

    @MainActor func testUndoInTheNoteSaysWhatCameOfIt() async throws {
        let model = SourcesModel(demo: true)
        XCTAssertFalse(model.showsClaudeNote)
        await model.addClaudeLineByItself()
        XCTAssertFalse(try XCTUnwrap(model.claudeLines["claude"]).isOn, "it was not due")
        _ = await model.setClaudeLine("claude", on: true)
        XCTAssertFalse(model.showsClaudeNote, "a press needs no note")
        await model.undoClaudeNote()
        XCTAssertTrue(model.showsClaudeNote)
        XCTAssertEqual(model.claudeNoteAnswer, tr("Undone. BurnRings will not add the line again by itself. You can switch it on under Sources."))
        // Switched on under Sources, that is no longer true.
        _ = await model.setClaudeLine("claude", on: true)
        XCTAssertFalse(model.showsClaudeNote)
    }

    // The note on the screen asks for the line until there is an answer to it.
    @MainActor func testWhatTheCollectorRefusesStaysAsItIsAndSaysWhy() async throws {
        let suite = "claude-refused-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        URLProtocol.registerClass(SomebodyElses.self)
        SomebodyElses.signed = []
        defer {
            URLProtocol.unregisterClass(SomebodyElses.self)
            defaults.removePersistentDomain(forName: suite)
        }
        func report(_ line: String) -> Data { Data(#"{"version":"1.6.0","sources":[],"claudeLines":{"claude":\#(line)}}"#.utf8) }
        let due = report(#"{"state":"off","own":false,"byItself":true}"#), on = report(#"{"state":"on","own":false,"heard":true}"#)

        let model = SourcesModel(demo: false, defaults: defaults)
        try model.take(due)
        XCTAssertTrue(model.showsClaudeNote)
        await model.addClaudeLineByItself()
        await model.addClaudeLineByItself()
        XCTAssertEqual(SomebodyElses.signed, [true], "asked once")
        XCTAssertFalse(model.showsClaudeNote)
        try model.take(due)
        let pressed = await model.setClaudeLine("claude", on: true)
        XCTAssertEqual(pressed, tr(SomebodyElses.words))
        XCTAssertEqual(model.claudeLines["claude"]?.canTurnOn, true, "the button stays, and says it")

        // Undo, in the note about a line that was added: both are still there.
        defaults.set(true, forKey: "claude.lineNote")
        let added = SourcesModel(demo: false, defaults: defaults)
        try added.take(on)
        await added.undoClaudeNote()
        XCTAssertEqual(added.claudeNoteAnswer, tr(SomebodyElses.words))
        XCTAssertEqual(added.claudeLines["claude"]?.isOn, true)
        let restarted = SourcesModel(demo: false, defaults: defaults)
        try restarted.take(on)
        XCTAssertTrue(restarted.showsClaudeNote)
    }

    // A view in no window, or in one that is not open, is not seen.
    @MainActor func testNothingIsSeenWithoutAWindow() {
        XCTAssertFalse(PlaceOnScreen().isSeen)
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
