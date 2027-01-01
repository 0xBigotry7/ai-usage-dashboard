import Foundation
import XCTest
@testable import UsageMenuBar

final class WindowPagesTests: XCTestCase {
    func testWeeklySummaryUsesThePeriodAndRequiresAFutureReset() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        func reset(_ duration: Double?, _ id: String, _ offset: Double) -> Date? {
            let timestamp = ISO8601DateFormatter().string(from: now.addingTimeInterval(offset))
            let ring = GaugeRing(id: id, source: "test", windowId: id, scope: nil, caption: "",
                                 tag: "", long: "", durationSeconds: duration, usedPercent: 1,
                                 resetsAt: timestamp, resetDate: nil)
            return upcomingWeeklyReset(ring, now: now)
        }
        XCTAssertNil(reset(18000, "5h", 60))
        XCTAssertNil(reset(2592000, "monthly", 120))
        XCTAssertNil(reset(604800, "weekly", 0))
        XCTAssertNil(reset(18000, "weekly", 90))
        XCTAssertNil(reset(nil, "session", 90))
        XCTAssertEqual(reset(nil, "gemini_weekly", 60), now.addingTimeInterval(60))
        XCTAssertEqual(reset(604800, "secondary", 30), now.addingTimeInterval(30))
    }

    func testALimitWithOnlyADayHoldsUntilThatDayIsOver() throws {
        let calendar = Calendar.current
        let today = calendar.startOfDay(for: Date())
        let parts = calendar.dateComponents([.year, .month, .day], from: today)
        let day = String(format: "%04d-%02d-%02d", parts.year!, parts.month!, parts.day!)
        let ring = GaugeRing(id: "weekly", source: "muse", windowId: "weekly", scope: nil, caption: "", tag: "", long: "",
                             durationSeconds: 604_800, usedPercent: 40, resetsAt: nil, resetDate: day)
        let midnight = calendar.date(byAdding: .day, value: 1, to: today)
        XCTAssertEqual(ringResetDate(ring), midnight)
        // Still ahead at noon, and written as the day it is, not the next.
        XCTAssertEqual(upcomingWeeklyReset(ring, now: today.addingTimeInterval(43_200)), midnight)
        let when = try XCTUnwrap(ringResetWhen(ring))
        XCTAssertTrue(when.contains(String(parts.day!)), when)
        XCTAssertFalse(when.contains(":"), when)
    }

    func testTimestampsAreReadWithAndWithoutFractions() {
        let expected = Date(timeIntervalSince1970: 1_893_456_000)
        for text in ["2030-01-01T00:00:00Z", "2030-01-01T00:00:00.000Z", "2030-01-01T00:00:00.000+00:00", "2030-01-01T08:00:00+08:00"] {
            XCTAssertEqual(parseISO8601(text), expected, text)
        }
        for text in ["2030-01-01", "", "soon"] { XCTAssertNil(parseISO8601(text), text) }
    }

    func testAnApproximateBalanceSaysSoInEveryUnit() {
        for unit in ["USD", "CNY", "CREDITS", "TOKENS", "EUR"] {
            XCTAssertTrue(formatBalance(value: 12, unit: unit, approximate: true).hasPrefix("≈"), unit)
            XCTAssertFalse(formatBalance(value: 12, unit: unit).contains("≈"), unit)
        }
    }

    func testAPathIsTypedSoThatTheShellReadsItBackUnchanged() throws {
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        for path in ["/opt/homebrew/bin/claude", "claude", home + "/.usage-hub/claude-profile",
                     "/tmp/two words/$HOME`x`\"q\"", home + "/a\\b", home + "/Cool!/bin"] {
            let printed = try XCTUnwrap(capturedOutput(of: "/bin/sh", arguments: ["-c", "printf %s " + shellPath(path)]))
            XCTAssertEqual(printed, path)
        }
        XCTAssertEqual(shellPath("/opt/homebrew/bin/claude"), "/opt/homebrew/bin/claude")
        XCTAssertEqual(shellPath(home + "/.codex"), "\"$HOME/.codex\"")
        // Typed at a prompt, "!" recalls an earlier command even inside double quotes.
        XCTAssertEqual(shellPath(home + "/Cool!/bin"), "\"$HOME/Cool\"'!'\"/bin\"")
    }

    func testQuotaMethodPreservesLegacyPreferencesAndRoundTrips() throws {
        let old = Data(#"{"mode":"on","values":{"CODEX_HOME":"fixture"}}"#.utf8)
        var choice = try JSONDecoder().decode(ConnectionChoice.self, from: old)
        XCTAssertEqual(choice.method, "default")
        choice.method = "passive"
        let bytes = try JSONEncoder().encode(choice)
        let saved = try JSONDecoder().decode(ConnectionChoice.self, from: bytes)
        XCTAssertEqual(saved.method, "passive")
        XCTAssertEqual(saved.values["CODEX_HOME"], "fixture")
    }

    func testSavingASettingKeepsTheSourcesOtherAccounts() throws {
        let old = Data(#"{"mode":"on","alias":"Home","accounts":[{"key":"k3f9","alias":"Work","values":{"GROK_HOME":"/tmp/grok-2"}}]}"#.utf8)
        var choice = try JSONDecoder().decode(ConnectionChoice.self, from: old)
        choice.mode = "auto"
        let saved = try JSONDecoder().decode(ConnectionChoice.self, from: JSONEncoder().encode(choice))
        XCTAssertEqual(saved.alias, "Home")
        XCTAssertEqual(saved.accounts.map(\.key), ["k3f9"])
        XCTAssertEqual(saved.accounts.first?.values["GROK_HOME"], "/tmp/grok-2")
    }

    func testHistoryKeepsTheLastReadingInEachBucketAndStoresWhatWasLeft() throws {
        let json = """
        {"points": [
          {"providerId": "claude", "windowId": "weekly", "usedPercent": 10, "capturedAt": "2026-12-18T10:00:30.000Z"},
          {"providerId": "claude", "windowId": "weekly", "usedPercent": 12, "capturedAt": "2026-12-18T10:04:00Z"},
          {"providerId": "claude", "windowId": "weekly", "usedPercent": 20, "capturedAt": "2026-12-18T10:05:00.000Z"},
          {"providerId": "claude", "windowId": "weekly", "usedPercent": null, "capturedAt": "2026-12-18T10:06:00.000Z"},
          {"providerId": "codex", "windowId": "5h", "usedPercent": 130, "capturedAt": "2026-12-18T10:00:00.000Z"},
          {"providerId": "codex", "windowId": "5h", "usedPercent": 5, "capturedAt": "not a date"}
        ]}
        """
        let series = try UsageHistory.decode(Data(json.utf8), bucket: 300)

        let claude = try XCTUnwrap(series["claude/weekly"])
        XCTAssertEqual(claude.map(\.left), [88, 80])
        // Draw the latest sample at the time it was observed, not at the
        // start of its bucket (up to two hours earlier in the month view).
        XCTAssertEqual(claude.first?.date, ISO8601DateFormatter().date(from: "2026-12-18T10:04:00Z"))

        // Readings past the limit draw at zero, not below it; unreadable rows are skipped.
        XCTAssertEqual(series["codex/5h"]?.map(\.left), [0])
    }

    func testTokenLayersDropRepeatsAndRunFromTodayToTheLastSevenDays() throws {
        let json = """
        {"id": "claude", "name": "Claude Code", "shortName": "Claude", "accent": "#d97757", "state": "ready", "windows": [],
         "tokenUsage": {"basis": "session_logs", "periodId": "rolling_7d", "totalTokens": 900},
         "tokenEstimates": [
           {"basis": "quota_percentage", "periodId": "weekly_cycle", "totalTokens": 5000},
           {"basis": "session_logs", "periodId": "today", "totalTokens": 120, "estimated": true, "coverageNote": "Some of it."},
           {"basis": "session_logs", "periodId": "rolling_7d", "totalTokens": 900}
         ]}
        """
        let provider = try JSONDecoder().decode(UsageProvider.self, from: Data(json.utf8))
        XCTAssertEqual(tokenLayers(provider).map(\.periodId), ["today", "weekly_cycle", "rolling_7d"])
        XCTAssertEqual(tokenLayers(provider).map(\.coverageNote), ["Some of it.", nil, nil])
    }

    // "Reports only limits" is true of Z.ai, but not of local-log sources
    // (Claude Code, Codex, Kimi Code, Antigravity, Grok) that simply have no logs on this Mac.
    func testMissingTokensAreBlamedOnTheLogsOnlyWhereLogsWouldHaveThem() throws {
        func text(_ id: String, _ sourceKind: String) throws -> String {
            noTokensText(try withoutTokens(id, name: "It", sourceKind: sourceKind))
        }
        let noLogs = tr("No recent tokens for %@ in this Mac's logs. Limits cover the whole account, wherever it is used; tokens are counted only from logs on this Mac.", "It")
        let limitsOnly = tr("%@ reports only how much of each limit is used, not tokens.", "It")
        XCTAssertNotEqual(noLogs, limitsOnly)
        for id in ["claude", "claude--ab12", "codex", "codex--c2", "kimi", "kimi--k2", "antigravity", "antigravity--work", "grok", "grok--cd34"] {
            XCTAssertTrue(countsTokensFromLocalLogs(try withoutTokens(id, name: "It", sourceKind: "cli")), id)
            XCTAssertEqual(try text(id, "cli"), noLogs, id)
        }
        XCTAssertTrue(countsTokensFromLocalLogs(try withoutTokens("kimi", name: "Kimi Code", sourceKind: "cli_session")))
        XCTAssertTrue(countsTokensFromLocalLogs(try withoutTokens("antigravity", name: "Antigravity", sourceKind: "session_logs")))
        for id in ["claude-fable", "zai", "zai--cd34"] {
            XCTAssertFalse(countsTokensFromLocalLogs(try withoutTokens(id, name: "It", sourceKind: "cli")), id)
            XCTAssertEqual(try text(id, "cli"), limitsOnly, id)
        }
        for id in ["claude", "kimi", "antigravity", "grok"] {
            // The logs are read beside a saved reading too, which is all
            // Claude Code has by default.
            for kind in ["status_line", "local_cache"] { XCTAssertEqual(try text(id, kind), noLogs, "\(id)/\(kind)") }
            // The logs behind this one are on the other computer.
            XCTAssertEqual(try text(id, "remote_snapshot"), limitsOnly, id)
        }
    }

    // While a source is read for the first time, nothing is known about its logs.
    func testAFirstReadingIsNotYetBlamedOnTheLogs() throws {
        let card = try JSONDecoder().decode(UsageProvider.self, from: Data(#"""
        {"id":"codex","name":"OpenAI Codex","shortName":"CX","accent":"#888888","state":"waiting","updatedAt":null,
         "sourceKind":"first_reading","windows":[],"message":"Taking the first reading…"}
        """#.utf8))
        XCTAssertEqual(noTokensText(card), tr("Taking the first reading…"))
        XCTAssertNil(tokenTableNote(plans: [card], prepaid: []))
    }

    // The OpenCode card is away, not unconfigured, while its Go plan has all the tokens.
    func testOpenCodeWithoutACardIsExplainedOnlyByTheGoCardsTokens() throws {
        func go(_ tokens: Int, note: String? = nil) throws -> UsageProvider {
            let partial = note.map { ##", "coverageNote": "\##($0)""## } ?? ""
            let json = ##"{"id": "opencode-go", "name": "OpenCode Go", "shortName": "OC", "accent": "#d2d2d2", "state": "ready", "windows": [], "tokenEstimates": [{"basis": "session_logs", "periodId": "rolling_7d", "totalTokens": \##(tokens)\##(partial)}]}"##
            return try JSONDecoder().decode(UsageProvider.self, from: Data(json.utf8))
        }
        XCTAssertEqual(openCodeTokensAllOnGo([try go(800)])?.totalTokens, 800)
        XCTAssertNil(openCodeTokensAllOnGo([try go(800)])?.coverageNote)
        XCTAssertEqual(openCodeTokensAllOnGo([try go(800, note: "Some files")])?.coverageNote, "Some files")
        XCTAssertNil(openCodeTokensAllOnGo([try go(0)]))
        XCTAssertNil(openCodeTokensAllOnGo([try withoutTokens("opencode-go", name: "OpenCode Go", sourceKind: "api_key")]))
        XCTAssertNil(openCodeTokensAllOnGo([try go(800), try withoutTokens("opencode-local", name: "OpenCode", sourceKind: "session_logs")]))
        // Another folder's card says nothing about this one.
        XCTAssertNotNil(openCodeTokensAllOnGo([try go(800), try withoutTokens("opencode-local--b2", name: "OpenCode", sourceKind: "session_logs")]))
        XCTAssertNil(openCodeTokensAllOnGo([]))
    }

    func testTheNoteUnderTheTokenTableKeepsTheTwoReasonsApart() throws {
        let second = try withoutTokens("claude--ab12", name: "Claude Code #2", sourceKind: "cli")
        let zai = try withoutTokens("zai", name: "Z.ai", sourceKind: "cli")
        let api = try withoutTokens("deepseek", name: "DeepSeek", sourceKind: "api_key")
        let unlogged = tr("No recent tokens in this Mac's logs: %@.", "Claude Code #2")
        let percentOnly = tr("Only limit percentages, no tokens: %@.", "Z.ai")
        let balance = tr("Pay-as-you-go sources report only a balance.")
        XCTAssertNil(tokenTableNote(plans: [], prepaid: []))
        XCTAssertEqual(tokenTableNote(plans: [second], prepaid: []), unlogged)
        XCTAssertEqual(tokenTableNote(plans: [zai], prepaid: []), percentOnly)
        XCTAssertEqual(tokenTableNote(plans: [zai, second], prepaid: [api]), [unlogged, percentOnly, balance].joined(separator: " "))
    }

    private func withoutTokens(_ id: String, name: String, sourceKind: String) throws -> UsageProvider {
        let json = ##"{"id": "\##(id)", "name": "\##(name)", "shortName": "I", "accent": "#d97757", "state": "ready", "sourceKind": "\##(sourceKind)", "windows": []}"##
        return try JSONDecoder().decode(UsageProvider.self, from: Data(json.utf8))
    }

    func testACollectorIsStalledAfterThreeOfItsRoundsAndNoSoonerThanFiveMinutes() throws {
        XCTAssertEqual(collectorStallInterval(pollIntervalMs: nil), 300)
        XCTAssertEqual(collectorStallInterval(pollIntervalMs: 60_000), 300)
        XCTAssertEqual(collectorStallInterval(pollIntervalMs: 600_000), 1_800)
        let answer = #"{"providers": [], "collector": {"state": "ok", "pollIntervalMs": 600000}}"#
        XCTAssertEqual(try JSONDecoder().decode(UsagePayload.self, from: Data(answer.utf8)).pollIntervalMs, 600_000)
        // An older collector does not say.
        XCTAssertNil(try JSONDecoder().decode(UsagePayload.self, from: Data(#"{"providers": []}"#.utf8)).pollIntervalMs)
    }

    func testASnapshotSaysWhyTheCollectorReadsNoSource() throws {
        let stopped = #"{"providers": [], "collector": {"state": "error", "message": "Cannot read it."}}"#
        XCTAssertEqual(try JSONDecoder().decode(UsagePayload.self, from: Data(stopped.utf8)).collectorMessage, "Cannot read it.")
        XCTAssertNil(try JSONDecoder().decode(UsagePayload.self, from: Data(#"{"providers": [], "collector": {}}"#.utf8)).collectorMessage)
    }

    @MainActor
    func testStartupProgressOnlyReadsLocalSnapshotsUntilComplete() async throws {
        func decode(_ fields: String) throws -> UsagePayload {
            let data = Data(#"{"generatedAt":"2030-01-01T00:00:00Z","providers":[],"collector":{\#(fields)}}"#.utf8)
            return try JSONDecoder().decode(UsagePayload.self, from: data)
        }
        XCTAssertTrue(try decode("").isComplete)
        XCTAssertTrue(try decode(#""initializing":false"#).isComplete)
        let partial = try decode(#""initializing":true"#)
        XCTAssertFalse(partial.isComplete)
        var pending = partial.collectorInitializing
        var reads = 0
        await CollectorRead.followStartup(whilePending: { pending }, pause: { _ in }) { kind in
            XCTAssertFalse(kind.checksFeeds)
            XCTAssertEqual(kind.request.httpMethod, "GET")
            XCTAssertEqual(kind.request.url?.absoluteString, "http://127.0.0.1:4317/api/usage")
            reads += 1
            pending = reads < 3
        }
        XCTAssertEqual(reads, 3)
        XCTAssertEqual(CollectorRead.manual.request.httpMethod, "POST")
        XCTAssertTrue(CollectorRead.scheduled.checksFeeds)
    }

    func testAWindowWithoutAReadingLooksAgainSoon() throws {
        func cards(_ states: String...) throws -> [UsageProvider] {
            let list = states.enumerated().map {
                #"{"id":"s\#($0.offset)","name":"S","shortName":"S","accent":"fff","state":"\#($0.element)","updatedAt":"2030-01-01T00:00:00Z","windows":[]}"#
            }.joined(separator: ",")
            let data = Data(#"{"generatedAt":"2030-01-01T00:00:00Z","providers":[\#(list)]}"#.utf8)
            return try JSONDecoder().decode(UsagePayload.self, from: data).providers
        }
        XCTAssertEqual(CollectorRead.soon(after: []), .seconds(5))
        let signedOut = try cards("auth_error", "needs_configuration")
        XCTAssertEqual(signedOut.count, 2)
        XCTAssertEqual(CollectorRead.soon(after: signedOut), .seconds(5))
        XCTAssertEqual(CollectorRead.soon(after: try cards("ready", "waiting")), .seconds(5))
        XCTAssertNil(CollectorRead.soon(after: try cards("auth_error", "ready")))
    }

    @MainActor
    func testStartupProgressStopsOnCancellationAndHasABoundedBudget() async {
        var elapsed = Duration.zero
        var reads = 0
        await CollectorRead.followStartup(whilePending: { true }, pause: { elapsed += $0 }) { _ in reads += 1 }
        XCTAssertGreaterThan(reads, 0)
        XCTAssertLessThanOrEqual(reads, 12)
        XCTAssertLessThan(elapsed, .seconds(45))

        let progress = Task { @MainActor in
            await CollectorRead.followStartup(whilePending: { true }, pause: { _ in
                withUnsafeCurrentTask { $0?.cancel() }
            }) { _ in XCTFail("The startup task was cancelled during the delay") }
        }
        await progress.value
    }

    func testSourceEventsKeepChangesAndTheirNotes() {
        let log = """
        [collector] listening on 127.0.0.1:4317
        [source] 2026-12-19T04:41:20.471Z deepseek: started as ready, no reading, via DeepSeek Balance API (Account returned balances in multiple currencies: CNY / USD.)
        [source] 2026-12-19T04:42:20.000Z grok: started as ready, reading, via Grok Build usage
        [source] 2026-12-19T04:43:20.000Z grok: now ready, reading, via Grok Build usage
        [source] 2026-12-19T04:44:20.000Z grok: now auth_error, no reading, via Grok Build usage (sign-in expired (401))
        [source] 2026-12-19T04:45:20.000Z grok: now ready, reading, via Grok Build usage
        """
        let events = parseSourceEvents(log, keeping: 2)

        let deepseek = events["deepseek"]?.first
        XCTAssertEqual(deepseek?.via, "DeepSeek Balance API")
        XCTAssertEqual(deepseek?.note, "Account returned balances in multiple currencies: CNY / USD.")
        XCTAssertEqual(deepseek?.reading, false)
        XCTAssertEqual(deepseek?.started, true)

        // The repeated "now ready" is dropped, and only the last two changes are kept.
        let grok = events["grok"] ?? []
        XCTAssertEqual(grok.map(\.state), ["auth_error", "ready"])
        XCTAssertEqual(grok.first?.note, "sign-in expired (401)")
    }

    private func demoProviders() throws -> [UsageProvider] {
        let demo = try XCTUnwrap(JSONSerialization.jsonObject(with: menuBarDemoData()) as? [String: Any])
        return try JSONDecoder().decode([UsageProvider].self, from: JSONSerialization.data(withJSONObject: try XCTUnwrap(demo["providers"])))
    }

    // OpenCode Go in the demo: 18% of the month left, 99% of the week.
    func testAPlanLeadsWithTheFirstLineOfItsCardEverywhere() throws {
        let openCode = try XCTUnwrap(demoProviders().first { $0.id == "opencode-go" })
        XCTAssertEqual(openCode.primaryWindow?.id, "weekly")
        XCTAssertEqual(headlineRemaining(openCode, order: nil), 18)
        XCTAssertEqual(headlineRemaining(openCode, order: KeptOrder.encode(["main/weekly"])), 99)
    }

    @MainActor
    func testBesideANotchTheMenuBarShowsThePlanWhoseHeadlineIsLowest() throws {
        let plans = try demoProviders().filter { !$0.isPrepaid }
        XCTAssertEqual(menuBarPlans(plans, leastLeftOnly: false).map(\.id), plans.map(\.id))
        let least = try XCTUnwrap(menuBarPlans(plans, leastLeftOnly: true).first)
        XCTAssertEqual(headlineRemaining(least), plans.compactMap { headlineRemaining($0) }.min())
        // The week alone would have put this plan at 99% left.
        XCTAssertLessThan(try XCTUnwrap(headlineRemaining(least)), 18.5)
    }

    private func speaking<Result>(_ language: String, _ body: () throws -> Result) rethrows -> Result {
        let defaults = UserDefaults.standard
        let before = defaults.string(forKey: AppLanguage.preferenceKey)
        defer { defaults.set(before, forKey: AppLanguage.preferenceKey) }
        defaults.set(language, forKey: AppLanguage.preferenceKey)
        return try body()
    }

    // Money keeps its cents and a count keeps the same form at every size, as
    // the web dashboard writes them.
    func testMoneyAndTokensAreWrittenAsTheWebDashboardWritesThem() {
        speaking("en") {
            XCTAssertEqual(formatBalance(value: 8.4, unit: "USD"), "$8.40")
            XCTAssertEqual(formatBalance(value: 12, unit: "CNY"), "¥12.00")
            XCTAssertEqual(formatBalance(value: 4.906, unit: "usd", approximate: true), "≈$4.91")
            XCTAssertFalse(formatBalance(value: 120, unit: "CREDITS").contains("."))
            XCTAssertEqual(formatTokens(0), "0")
            XCTAssertEqual(formatTokens(9_999), "9,999")
            XCTAssertEqual(formatTokens(12_345), "12.3K")
            XCTAssertEqual(formatTokens(8_200_000), "8.2M")
            XCTAssertEqual(formatTokens(1_234_567), "1.23M")
            XCTAssertEqual(formatTokens(4_560_000_000), "4.56B")
            // Rounding picks the unit: never "1000K".
            XCTAssertEqual(formatTokens(999_960), "1M")
        }
    }

    func testAResetIsWrittenWithItsYearOnlyInAnotherYear() {
        speaking("en") {
            let calendar = Calendar.current
            let now = calendar.date(from: DateComponents(year: 2026, month: 12, day: 25, hour: 9))!
            let soon = calendar.date(from: DateComponents(year: 2026, month: 12, day: 29, hour: 23, minute: 46))!
            let later = calendar.date(from: DateComponents(year: 2027, month: 1, day: 2, hour: 8))!
            XCTAssertTrue(resetDateTime(soon, now: now).contains("Dec 29"))
            XCTAssertFalse(resetDateTime(soon, now: now).contains("2026"))
            XCTAssertTrue(resetDateTime(later, now: now).contains("2027"))
        }
    }

    private func plan(_ id: String, state: String = "ready", used: Double? = 36) throws -> UsageProvider {
        let windows = used.map { #"[{"id": "weekly", "label": "Weekly", "usedPercent": \#($0)}]"# } ?? "[]"
        let json = ##"{"id": "\##(id)", "name": "\##(id.capitalized)", "shortName": "X", "accent": "#fff", "state": "\##(state)", "updatedAt": "\##(ISO8601DateFormatter().string(from: Date()))", "windows": \##(windows)}"##
        return try JSONDecoder().decode(UsageProvider.self, from: Data(json.utf8))
    }

    // The menu bar item's tooltip: a source with no limit has nothing left to
    // say, and one that failed says so.
    func testTheMenuBarSummaryNamesOnlyWhatHasALimit() throws {
        try speaking("en") {
            let summary = try XCTUnwrap(menuBarSummary([plan("codex"), plan("openai", used: nil), plan("kimi", state: "error")]))
            XCTAssertEqual(summary, "Codex: 64% left\nKimi: Unavailable")
            XCTAssertNil(menuBarSummary([try plan("openai", used: nil)]))
            XCTAssertNil(menuBarSummary([]))
        }
    }

    func testALinkOpensThePlaceItNames() throws {
        func link(_ text: String) -> AppLink? { URL(string: text).flatMap(AppLink.init) }
        XCTAssertEqual(link("aiusage-dashboard://settings"), .settings)
        XCTAssertEqual(link("aiusage-dashboard://notch"), .notch)
        XCTAssertEqual(link("aiusage-dashboard://pool/claude--k3f9"), .pool("claude--k3f9"))
        XCTAssertEqual(link("aiusage-dashboard://pool/Not%20An%20Id"), .dashboard)
        XCTAssertEqual(link("aiusage-dashboard://anything-else"), .dashboard)
        XCTAssertNil(link("https://example.com/settings"))
    }

    // `--demo-page`: a name that is no page gives nothing, so the caller can
    // say so instead of drawing the overview under it.
    func testADemoPageIsOpenedOnlyByAKnownName() throws {
        func place(_ name: String?) -> DemoPlace? { DemoPlace(name, plans: ["claude", "codex"], prepaid: ["deepseek"]) }
        XCTAssertEqual(place(nil)?.page, .overview)
        XCTAssertEqual(place("tokens")?.page, .overview)
        XCTAssertEqual(place("history")?.page, .history)
        XCTAssertEqual(place("codex")?.page, .detail("codex"))
        XCTAssertEqual(place("deepseek")?.page, .prepaid)
        let appearance = try XCTUnwrap(place("appearance"))
        XCTAssertEqual(appearance.page, .settings)
        XCTAssertEqual(appearance.section, .appearance)
        XCTAssertEqual(place("settings")?.section, .general)
        XCTAssertEqual(place("connect")?.page, .connect)
        XCTAssertNil(place("league"))
        XCTAssertNil(place("overveiw"))
        // Every name the demo lists opens a page.
        for name in DemoPlace.names(plans: ["claude", "codex"], prepaid: ["deepseek"]) {
            XCTAssertNotNil(place(name), name)
        }
    }

    func testAPaceIsGivenOnlyForALimitInUse() {
        let now = Date()
        func pace(_ used: Double) -> String? {
            let window = UsageWindow(id: "weekly", label: "Weekly", durationSeconds: 604_800, usedPercent: used,
                                     used: nil, limit: nil, remaining: nil, resetsAt: ISO8601DateFormatter().string(from: now.addingTimeInterval(302_400)), resetDate: nil)
            return paceForWindow(window)?.summary
        }
        XCTAssertNil(pace(0))
        XCTAssertNil(pace(100))
        XCTAssertNotNil(pace(30))
    }

    func testUpdatePillOffersDirectInstallForBundledAppsWithTrustedChecksum() {
        let page = URL(string: "https://github.com/0xBigotry7/burnrings/releases/tag/v1.0.0")!
        let checksum = URL(string: "https://github.com/0xBigotry7/burnrings/releases/download/v1.0.0/app.zip.sha256")!
        let fullOffer = UpdateOffer(version: "1.0.0", publishedAt: nil, notes: [], page: page, archive: page, checksum: checksum)
        let demoOffer = UpdateOffer(version: "9.9.9", publishedAt: nil, notes: [], page: page, archive: page, checksum: nil)

        XCTAssertNil(UpdatePillState(offer: nil, phase: .idle, canInstall: true, problem: nil, failedVersion: nil))

        speaking("en") {
            let bundledPill = UpdatePillState(offer: fullOffer, phase: .idle, canInstall: true, problem: nil, failedVersion: nil)
            XCTAssertEqual(bundledPill?.action, .install)
            XCTAssertEqual(bundledPill?.canDirectInstall, true)
            XCTAssertEqual(bundledPill?.isBusy, false)
            XCTAssertEqual(bundledPill?.title, "Update to 1.0.0")
            XCTAssertEqual(bundledPill?.subtitle, "Click to install and reopen")

            // Source builds (`swift run`) cannot replace themselves on disk; they route to Settings.
            let sourcePill = UpdatePillState(offer: fullOffer, phase: .idle, canInstall: false, problem: nil, failedVersion: nil)
            XCTAssertEqual(sourcePill?.action, .openSettings)
            XCTAssertEqual(sourcePill?.canDirectInstall, false)
            XCTAssertEqual(sourcePill?.title, "Version 1.0.0 is available")
            XCTAssertEqual(sourcePill?.subtitle, "View in Settings")
            XCTAssertEqual(sourcePill?.compactTitle, "Update 1.0.0 available")

            // Demo or checksum-less offers also route to Settings rather than attempting staging.
            let demoPill = UpdatePillState(offer: demoOffer, phase: .idle, canInstall: true, problem: nil, failedVersion: nil)
            XCTAssertEqual(demoPill?.canDirectInstall, false)

            // Prior install failure or install problem surfaces warning state and routes to Settings diagnostics.
            let failedPill = UpdatePillState(offer: fullOffer, phase: .idle, canInstall: true, problem: nil, failedVersion: "1.0.0")
            XCTAssertEqual(failedPill?.hasIssue, true)
            XCTAssertEqual(failedPill?.canDirectInstall, false)
            XCTAssertEqual(failedPill?.title, "Update 1.0.0 failed")

            let installProblemPill = UpdatePillState(offer: fullOffer, phase: .idle, canInstall: true, problem: "Read-only folder", failedVersion: nil)
            XCTAssertEqual(installProblemPill?.hasIssue, true)
            XCTAssertEqual(installProblemPill?.canDirectInstall, false)
            XCTAssertTrue(installProblemPill?.helpText.contains("Read-only folder") == true)

            // Live download & install phases disable interaction and report progress.
            let downloading = UpdatePillState(offer: fullOffer, phase: .downloading, canInstall: true, problem: nil, failedVersion: nil)
            XCTAssertEqual(downloading?.isBusy, true)
            XCTAssertNil(downloading?.downloadProgress)
            XCTAssertEqual(downloading?.title, "Downloading…")
            XCTAssertEqual(downloading?.compactTitle, "Downloading…")

            let liveProgress = UpdatePillState(offer: fullOffer, phase: .downloading, canInstall: true, downloadProgress: 0.42, problem: nil, failedVersion: nil)
            XCTAssertEqual(liveProgress?.downloadProgress, 0.42)
            XCTAssertEqual(liveProgress?.title, "Downloading 42%")
            XCTAssertEqual(liveProgress?.compactTitle, "Downloading 42%")

            // Out-of-range fractions clamp cleanly; non-finite fractions fall back to indeterminate.
            let clampedHigh = UpdatePillState(offer: fullOffer, phase: .downloading, canInstall: true, downloadProgress: 1.35, problem: nil, failedVersion: nil)
            XCTAssertEqual(clampedHigh?.downloadProgress, 1.0)
            XCTAssertEqual(clampedHigh?.title, "Downloading 100%")
            let nanProgress = UpdatePillState(offer: fullOffer, phase: .downloading, canInstall: true, downloadProgress: .nan, problem: nil, failedVersion: nil)
            XCTAssertNil(nanProgress?.downloadProgress)
            XCTAssertEqual(nanProgress?.title, "Downloading…")

            // Untrusted offers never offer one-click direct installation.
            let untrusted = UpdateOffer(version: "1.0.0", publishedAt: nil, notes: [],
                                        page: URL(string: "https://example.com/release")!, archive: page, checksum: checksum)
            let untrustedPill = UpdatePillState(offer: untrusted, phase: .idle, canInstall: true, problem: nil, failedVersion: nil)
            XCTAssertEqual(untrustedPill?.canDirectInstall, false)

            let installing = UpdatePillState(offer: fullOffer, phase: .installing, canInstall: true, downloadProgress: 0.9, problem: nil, failedVersion: nil)
            XCTAssertEqual(installing?.isBusy, true)
            XCTAssertNil(installing?.downloadProgress)
            XCTAssertEqual(installing?.title, "Installing…")
        }
        speaking("fr") {
            let liveFrench = UpdatePillState(offer: fullOffer, phase: .downloading, canInstall: true, downloadProgress: 0.42, problem: nil, failedVersion: nil)
            XCTAssertEqual(liveFrench?.title, "Téléchargement 42\u{202F}%")
        }
        speaking("ar") {
            let liveArabic = UpdatePillState(offer: fullOffer, phase: .downloading, canInstall: true, downloadProgress: 0.42, problem: nil, failedVersion: nil)
            XCTAssertEqual(liveArabic?.title.replacingOccurrences(of: "\u{2068}", with: "").replacingOccurrences(of: "\u{2069}\u{2069}", with: "\u{2069}"),
                           "جارٍ التنزيل \u{2066}42%\u{2069}")
        }
    }

    func testTokenUsageHelpersComputeCompositionSharesFilterAndConditionalCalibration() throws {
        let fullJSON = try XCTUnwrap(JSONSerialization.jsonObject(with: menuBarDemoData(state: "full")) as? [String: Any])
        let fullProviders = try JSONDecoder().decode([UsageProvider].self, from: JSONSerialization.data(withJSONObject: try XCTUnwrap(fullJSON["providers"])))
        let fullPlans = fullProviders.filter { !$0.isPrepaid }

        // Default demo has no calibrated capacity -> converted entries stay empty so the 3rd card is hidden.
        let basePlans = try demoProviders().filter { !$0.isPrepaid }
        XCTAssertTrue(tokenConvertedEntries(plans: basePlans).isEmpty)
        XCTAssertEqual(defaultTokenPeriodFilter(plans: basePlans), .today)

        // Full demo includes calibrated Codex capacity -> converted card appears.
        let converted = tokenConvertedEntries(plans: fullPlans)
        XCTAssertEqual(converted.map(\.provider.id), ["codex"])

        // Provider shares sort descending and sum to 1.0.
        let today = tokenRecordedEntries(plans: fullPlans, period: "today")
        let shares = providerTokenShares(entries: today)
        XCTAssertGreaterThanOrEqual(shares.count, 3)
        XCTAssertEqual(shares.first?.provider.id, "openai-api")
        XCTAssertEqual(shares.reduce(0) { $0 + $1.fraction }, 1.0, accuracy: 0.0001)

        // Composition separates cached input, fresh input, output, reasoning and cache hit share.
        let claudeToday = try XCTUnwrap(today.first { $0.provider.id == "claude" }?.layer)
        let comp = tokenComposition(for: [claudeToday])
        XCTAssertEqual(comp.cached, 6_900_000)
        XCTAssertEqual(comp.output, 8_200_000 * 0.04, accuracy: 1)
        XCTAssertNotNil(comp.cacheShare)
        XCTAssertGreaterThan(try XCTUnwrap(comp.cacheShare), 0.85)

        // OpenAI API reports no cachedInputTokens -> cached and cacheShare remain nil.
        let openAIToday = try XCTUnwrap(today.first { $0.provider.id == "openai-api" }?.layer)
        let openAIComp = tokenComposition(for: [openAIToday])
        XCTAssertNil(openAIComp.cached)
        XCTAssertNil(openAIComp.cacheShare)

        // Filter modes return expected sets.
        XCTAssertEqual(filteredTokenRows(plans: fullPlans, filter: .today).count, today.count)
        XCTAssertEqual(filteredTokenRows(plans: fullPlans, filter: .week).count, tokenWeekEntries(plans: fullPlans).count)
        XCTAssertGreaterThan(filteredTokenRows(plans: fullPlans, filter: .all).count, today.count)

        // When only weekly data exists, default filter picks .week automatically.
        let weekOnlyJSON = """
        {"id": "codex", "name": "Codex", "shortName": "CX", "accent": "#7864ff", "state": "ready", "windows": [],
         "tokenEstimates": [{"basis": "session_logs", "periodId": "rolling_7d", "totalTokens": 500000}]}
        """
        let weekOnly = try JSONDecoder().decode(UsageProvider.self, from: Data(weekOnlyJSON.utf8))
        XCTAssertEqual(defaultTokenPeriodFilter(plans: [weekOnly]), .week)
    }

    func testAppAppearancePreferenceDefaultsAndMapsToNSAppearance() {
        let suite = "AppAppearanceTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }

        XCTAssertEqual(AppAppearance.stored(in: defaults), .system)
        XCTAssertNil(AppAppearance.system.nsAppearanceName)
        XCTAssertEqual(AppAppearance.light.nsAppearanceName, .aqua)
        XCTAssertEqual(AppAppearance.dark.nsAppearanceName, .darkAqua)

        defaults.set(AppAppearance.light.rawValue, forKey: AppAppearance.preferenceKey)
        XCTAssertEqual(AppAppearance.stored(in: defaults), .light)

        defaults.set(AppAppearance.dark.rawValue, forKey: AppAppearance.preferenceKey)
        XCTAssertEqual(AppAppearance.stored(in: defaults), .dark)

        defaults.set("unexpected", forKey: AppAppearance.preferenceKey)
        XCTAssertEqual(AppAppearance.stored(in: defaults), .system)
    }
}
