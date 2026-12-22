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
        XCTAssertEqual(claude.first?.date, ISO8601DateFormatter().date(from: "2026-12-18T10:00:00Z"))

        // Readings past the limit draw at zero, not below it; unreadable rows are skipped.
        XCTAssertEqual(series["codex/5h"]?.map(\.left), [0])
    }

    func testTokenLayersDropRepeatsAndRunFromTodayToTheLastSevenDays() throws {
        let json = """
        {"id": "claude", "name": "Claude Code", "shortName": "Claude", "accent": "#d97757", "state": "ready", "windows": [],
         "tokenUsage": {"basis": "session_logs", "periodId": "rolling_7d", "totalTokens": 900},
         "tokenEstimates": [
           {"basis": "quota_percentage", "periodId": "weekly_cycle", "totalTokens": 5000},
           {"basis": "session_logs", "periodId": "today", "totalTokens": 120},
           {"basis": "session_logs", "periodId": "rolling_7d", "totalTokens": 900}
         ]}
        """
        let provider = try JSONDecoder().decode(UsageProvider.self, from: Data(json.utf8))
        XCTAssertEqual(tokenLayers(provider).map(\.periodId), ["today", "weekly_cycle", "rolling_7d"])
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
}
