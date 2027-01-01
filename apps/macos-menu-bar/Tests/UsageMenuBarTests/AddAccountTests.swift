import XCTest
@testable import UsageMenuBar

@MainActor
final class AddAccountTests: XCTestCase {
    private func status(_ id: String, _ values: [String: String] = [:]) -> SourceStatus {
        SourceStatus(id: id, mode: "auto", fields: values.map { .init(key: $0.key, set: true, from: "env", value: $0.value) }, version: nil)
    }

    private func account(_ id: String, _ choices: DesktopChoices = .init(), _ status: SourceStatus? = nil, home: String = "/Users/me",
                         programs: Set<String> = [], keys: [String] = ["k3f9"]) -> NewAccount {
        var keys = keys
        return NewAccount(source: id, choices: choices, status: status, home: home,
                          isProgram: programs.contains, randomKey: { keys.removeFirst() })
    }

    func testANewAccountSignsInToAFolderOfItsOwn() {
        let claude = status("claude", ["USAGE_HUB_CLAUDE_BIN": "/opt/bin/claude"])
        let folder = "/Users/me/.usage-hub/accounts"
        XCTAssertEqual(account("claude", .init(), claude).command(claude)?.command,
                       "mkdir -p \(folder)/claude-k3f9 && CLAUDE_CONFIG_DIR=\(folder)/claude-k3f9 /opt/bin/claude")
        XCTAssertEqual(account("codex").command(nil)?.command,
                       "mkdir -p \(folder)/codex-k3f9 && CODEX_HOME=\(folder)/codex-k3f9 codex login")
        XCTAssertNil(account("codex").command(nil)?.then)
        // A folder that is there already is not made again.
        var chosen = account("grok", programs: ["/opt/homebrew/bin/grok"])
        chosen.chosenFolder = "/Users/me/.grok work"
        XCTAssertEqual(chosen.command(nil)?.command, "GROK_HOME=\"/Users/me/.grok work\" /opt/homebrew/bin/grok")
        XCTAssertFalse(NewAccount.isPossible("antigravity"))
        XCTAssertFalse(NewAccount.isPossible("claude-fable"))
    }

    func testAThirdAccountLeavesTheOthersAlone() throws {
        var choices = DesktopChoices()
        let claude = status("claude", ["USAGE_HUB_CLAUDE_BIN": "/opt/bin/claude"])
        var second = account("claude", choices, claude)
        second.alias = "  Work \n mail "
        second.add(to: &choices, status: claude)
        // The key of another account is passed over.
        let third = account("claude", choices, claude, keys: ["k3f9", "m2x7"])
        third.add(to: &choices, status: claude)
        let choice = try XCTUnwrap(choices.sources["claude"])
        XCTAssertEqual(choice.accounts.map(\.key), ["k3f9", "m2x7"])
        XCTAssertEqual(choice.accounts[0].alias, "Work mail")
        XCTAssertEqual(choice.accounts[0].values, ["USAGE_HUB_CLAUDE_SIGNIN_DIR": "/Users/me/.usage-hub/accounts/claude-k3f9"])
        // The default account keeps the collector's own configuration.
        XCTAssertEqual(choice.mode, "auto")
        XCTAssertTrue(choice.values.isEmpty)
        // Its sign-in help then names the same folder.
        XCTAssertEqual(signInCommand(card: "claude--m2x7", status: claude, choices: choices)?.command,
                       "CLAUDE_CONFIG_DIR=/Users/me/.usage-hub/accounts/claude-m2x7 /opt/bin/claude")
    }

    func testAToolWithoutAProgramIsAskedForOne() {
        XCTAssertTrue(account("grok").needsProgram)
        XCTAssertFalse(account("codex").needsProgram)
        XCTAssertFalse(account("claude").needsProgram)
        let found = account("grok", programs: ["/Users/me/.local/bin/grok", "/usr/local/bin/grok"])
        XCTAssertEqual(found.program, "/Users/me/.local/bin/grok")
        var choices = DesktopChoices()
        found.add(to: &choices, status: status("grok"))
        XCTAssertEqual(choices.sources["grok"]?.mode, "on")
        XCTAssertEqual(choices.sources["grok"]?.values, ["USAGE_HUB_GROK_BIN": "/Users/me/.local/bin/grok"])
    }

    func testAddingAClaudeAccountDoesNotHaveClaudeAsked() {
        var choices = DesktopChoices()
        let new = account("claude", choices, status("claude"), programs: ["/Users/me/.local/bin/claude"])
        XCTAssertEqual(new.command(nil)?.command, "mkdir -p /Users/me/.usage-hub/accounts/claude-k3f9 && "
            + "CLAUDE_CONFIG_DIR=/Users/me/.usage-hub/accounts/claude-k3f9 claude")
        new.add(to: &choices, status: status("claude"))
        XCTAssertEqual(choices.sources["claude"]?.values, [:])
        XCTAssertEqual(choices.sources["claude"]?.mode, "auto")
        XCTAssertEqual(choices.sources["claude"]?.accounts.count, 1)
    }

    func testAddingToASourceThatIsOffTurnsItOn() {
        var choices = DesktopChoices()
        choices.sources["codex"] = ConnectionChoice()
        choices.sources["codex"]?.mode = "off"
        account("codex", choices).add(to: &choices, status: nil)
        XCTAssertEqual(choices.sources["codex"]?.mode, "auto")
    }

    func testOneFolderIsOneAccount() throws {
        let home = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: home) }
        for folder in [".claude/projects", ".claude-work", ".claude-other/projects"] {
            try FileManager.default.createDirectory(at: home.appendingPathComponent(folder), withIntermediateDirectories: true)
        }
        try FileManager.default.createSymbolicLink(at: home.appendingPathComponent("alias"), withDestinationURL: home.appendingPathComponent(".claude"))
        var choices = DesktopChoices()
        var new = account("claude", choices, home: home.path)
        XCTAssertFalse(new.isTaken(choices: choices, status: nil))
        for folder in [".claude", "alias"] {
            new.chosenFolder = home.path + "/" + folder
            XCTAssertTrue(new.isTaken(choices: choices, status: nil), folder)
        }
        new.chosenFolder = home.path + "/.claude-work"
        XCTAssertFalse(new.isTaken(choices: choices, status: nil))
        new.add(to: &choices, status: nil)
        var again = account("claude", choices, home: home.path, keys: ["m2x7"])
        again.chosenFolder = home.path + "/.claude-work"
        XCTAssertTrue(again.isTaken(choices: choices, status: nil))
    }

    func testLogsSharedBetweenSignInsAreReadOnce() throws {
        let home = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: home) }
        for folder in [".claude/projects", ".claude-linked", ".claude-other/projects"] {
            try FileManager.default.createDirectory(at: home.appendingPathComponent(folder), withIntermediateDirectories: true)
        }
        try FileManager.default.createSymbolicLink(at: home.appendingPathComponent(".claude-linked/projects"),
                                                   withDestinationURL: home.appendingPathComponent(".claude/projects"))
        func logs(_ folder: String) -> String? {
            var choices = DesktopChoices()
            var new = account("claude", choices, home: home.path)
            new.chosenFolder = home.path + "/" + folder
            new.add(to: &choices, status: nil)
            XCTAssertEqual(choices.sources["claude"]?.accounts.first?.values["USAGE_HUB_CLAUDE_SIGNIN_DIR"], home.path + "/" + folder)
            return choices.sources["claude"]?.accounts.first?.values["CLAUDE_CONFIG_DIR"]
        }
        XCTAssertEqual(logs(".claude-linked"), home.path + "/.usage-hub/accounts/claude-k3f9")
        // Logs of its own are found in the sign-in folder.
        XCTAssertNil(logs(".claude-other"))
    }
}
