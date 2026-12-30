import XCTest
@testable import UsageMenuBar

@MainActor
final class SignInNoticesTests: XCTestCase {
    private var start = Date(timeIntervalSince1970: 1_767_225_600) // 2026-01-01 00:00 UTC
    private var suites: [String] = []

    override func tearDown() async throws {
        for suite in suites { UserDefaults().removePersistentDomain(forName: suite) }
    }

    private func defaults() -> UserDefaults {
        let suite = "sign-in-notices-\(UUID().uuidString)"
        suites.append(suite)
        return UserDefaults(suiteName: suite)!
    }

    private func card(_ id: String, _ state: String, minutes: Double, kind: String = "cli") throws -> UsageProvider {
        let at = ISO8601DateFormatter().string(from: start.addingTimeInterval(minutes * 60))
        return try JSONDecoder().decode(UsageProvider.self, from: Data("""
        {"id":"\(id)","name":"Claude Code #2","shortName":"CL","accent":"#D97757","state":"\(state)",
         "sourceKind":"\(kind)","updatedAt":"\(at)","windows":[]}
        """.utf8))
    }

    private var choices: DesktopChoices {
        var claude = ConnectionChoice()
        var second = SourceAccount()
        second.key = "k3f9"
        second.values = ["CLAUDE_CONFIG_DIR": "/tmp/claude 2"]
        claude.accounts = [second]
        var choices = DesktopChoices()
        choices.sources["claude"] = claude
        return choices
    }

    func testTheUserHearsOnceThatASignInRanOut() throws {
        let notices = SignInNotices(defaults: defaults())
        func due(_ state: String, _ minutes: Double) throws -> [String] {
            try notices.due([card("claude--k3f9", state, minutes: minutes)], choices: choices).map(\.id)
        }
        XCTAssertEqual(try due("ready", 0), [])
        // One refusal can be a mistake, and the same answer is read each minute.
        XCTAssertEqual(try due("auth_error", 5), [])
        XCTAssertEqual(try due("auth_error", 5), [])
        XCTAssertEqual(try due("auth_error", 10), ["claude--k3f9"])
        notices.noteTold("claude--k3f9")
        XCTAssertEqual(try due("auth_error", 15), [])
        // Out of reach in between is not signed in again.
        XCTAssertEqual(try due("error", 20), [])
        XCTAssertEqual(try due("auth_error", 25), [])
        // Nor is a reading from before the refusal, shown again.
        XCTAssertEqual(try due("ready", 0), [])
        XCTAssertEqual(try due("auth_error", 26), [])
        XCTAssertEqual(try due("auth_error", 27), [])
        // Signed in, and out again: that is a new one.
        XCTAssertEqual(try due("ready", 30), [])
        XCTAssertEqual(try due("auth_error", 35), [])
        XCTAssertEqual(try due("auth_error", 40), ["claude--k3f9"])
    }

    func testARestartNeitherForgetsNorRepeats() throws {
        let defaults = defaults()
        let first = SignInNotices(defaults: defaults)
        _ = try first.due([card("claude", "ready", minutes: 0)], choices: choices)
        _ = try first.due([card("claude", "auth_error", minutes: 5)], choices: choices)
        let second = SignInNotices(defaults: defaults)
        XCTAssertEqual(try second.due([card("claude", "auth_error", minutes: 10)], choices: choices).count, 1)
        second.noteTold("claude")
        let third = SignInNotices(defaults: defaults)
        XCTAssertEqual(try third.due([card("claude", "auth_error", minutes: 15)], choices: choices).count, 0)
    }

    func testOnlyASignInThatWasThereCanRunOut() throws {
        let notices = SignInNotices(defaults: defaults())
        for minutes in [0.0, 5, 10] {
            XCTAssertEqual(try notices.due([card("codex", "auth_error", minutes: minutes)], choices: choices).count, 0)
        }
        // A refused key, Claude's own limit by another name, an account of which
        // no folder is known and another computer's card have no sign-in here.
        for id in ["deepseek", "claude-fable", "claude--gone", "claude--remote"] {
            _ = try notices.due([card(id, "ready", minutes: 0)], choices: choices)
            _ = try notices.due([card(id, "auth_error", minutes: 5)], choices: choices)
            XCTAssertEqual(try notices.due([card(id, "auth_error", minutes: 10)], choices: choices).count, 0, id)
        }
    }

    func testSwitchedOffItStaysQuiet() throws {
        let notices = SignInNotices(defaults: defaults())
        XCTAssertTrue(notices.enabled)
        notices.enabled = false
        _ = try notices.due([card("claude", "ready", minutes: 0)], choices: choices)
        _ = try notices.due([card("claude", "auth_error", minutes: 5)], choices: choices)
        XCTAssertEqual(try notices.due([card("claude", "auth_error", minutes: 10)], choices: choices).count, 0)
    }

    func testTheNoticeSaysWhichAccountAndWhenItsLimitsStopped() throws {
        let notices = SignInNotices(defaults: defaults())
        _ = try notices.due([card("claude--k3f9", "ready", minutes: 0)], choices: choices)
        let words = notices.words(for: try card("claude--k3f9", "auth_error", minutes: 5))
        XCTAssertTrue(words.title.contains("Claude Code #2"))
        XCTAssertTrue(words.body.contains(shortDateTime(start)))
        // On the same day the time is enough.
        start = Date()
        _ = try notices.due([card("claude--k3f9", "ready", minutes: 0)], choices: choices)
        let today = notices.words(for: try card("claude--k3f9", "auth_error", minutes: 0))
        XCTAssertTrue(today.body.contains(start.formatted(.dateTime.hour().minute().locale(AppLanguage.current.locale))))
        XCTAssertFalse(today.body.contains(shortDateTime(start)))
    }

    func testEachAccountIsSignedInWithItsOwnFolder() {
        let status = SourceStatus(id: "claude", mode: "on", fields: [
            .init(key: "USAGE_HUB_CLAUDE_BIN", set: true, from: "env", value: "/opt/bin/claude"),
            .init(key: "USAGE_HUB_CLAUDE_SIGNIN_DIR", set: true, from: "app", value: "/tmp/first"),
        ], version: nil)
        func command(_ card: String) -> String? { signInCommand(card: card, status: status, choices: choices)?.command }
        XCTAssertEqual(command("claude--k3f9"), "CLAUDE_CONFIG_DIR=\"/tmp/claude 2\" /opt/bin/claude")
        XCTAssertEqual(command("claude"), "CLAUDE_CONFIG_DIR=/tmp/first /opt/bin/claude")
        XCTAssertEqual(command("claude--local"), command("claude"))
        // Never the default account's command for one whose folder is not known.
        XCTAssertNil(command("claude--gone"))
        XCTAssertNil(command("claude--remote"))
    }
}
