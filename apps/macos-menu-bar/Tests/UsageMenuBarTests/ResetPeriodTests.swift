import Foundation
import XCTest
@testable import UsageMenuBar

final class ResetPeriodTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1_767_225_600) // 2026-01-01 00:00 UTC

    private func ring(_ window: String = "weekly", source: String = "codex",
                      span: TimeInterval? = 604_800, remaining: TimeInterval? = 86_400) -> GaugeRing {
        GaugeRing(id: window, source: source, windowId: window, scope: nil, caption: "", tag: "", long: "",
                  durationSeconds: span, usedPercent: 72,
                  resetsAt: remaining.map { now.addingTimeInterval($0).ISO8601Format() }, resetDate: nil)
    }

    private func notice(provider: String = "codex", kind: ResetNotice.Kind = .full,
                        announced: TimeInterval? = -3600, deadline: TimeInterval? = 7200,
                        observed: TimeInterval? = nil, expires: TimeInterval? = nil,
                        sources: [String] = ["si", "codex"], conflict: Bool = false, score: Int? = 93) -> ResetNotice {
        ResetNotice(id: "\(provider)-\(deadline ?? 0)", provider: provider, kind: kind,
                    announcedAt: announced.map(now.addingTimeInterval), scheduled: deadline.map(now.addingTimeInterval),
                    observedAt: observed.map(now.addingTimeInterval), expires: expires.map(now.addingTimeInterval),
                    provisional: true, link: nil, sources: sources, conflict: conflict, signalScore: score)
    }

    func testHorizonAndAllowanceStayIndependent() {
        let periods: [ResetPeriod] = [.week, .day, .month, .session]
        XCTAssertEqual(periods.map(\.days), [7, 1, 31, 1])
        XCTAssertEqual(periods.map(\.span), [604_800, 86_400, 2_678_400, 86_400])
        XCTAssertEqual(periods.filter(\.weekly), [.week, .day])
        for id in ["weekly", "ag_Gemini_WEEKLY"] {
            XCTAssertEqual(periods.filter { $0.includes(id) }, [.week, .day])
        }
        for id in ["monthly", "kimi_monthly"] {
            XCTAssertEqual(periods.filter { $0.includes(id) }, [.month])
        }
        for id in ["five_hour", "codex_five_hour", "5h", "ag_gemini_5H"] {
            XCTAssertEqual(periods.filter { $0.includes(id) }, [.session])
        }
    }

    func testDurationFallbackOnlyForUnrecognizedWindows() {
        func periods(_ seconds: Double?) -> [ResetPeriod] {
            ResetPeriod.allCases.filter { $0.includes("custom", seconds: seconds) }
        }
        XCTAssertEqual(periods(604_800), [.week, .day])
        XCTAssertEqual(periods(18_000), [.session])
        for days in [27.9, 28, 29, 30, 31, 31.1] {
            XCTAssertEqual(periods(days * 86_400), [.month])
        }
        for span in [nil, 0, -604_800, .nan, .infinity, 86_400, 27.9 * 86_400 - 1, 31.1 * 86_400 + 1] as [Double?] {
            XCTAssertEqual(periods(span), [])
        }
        XCTAssertEqual(ResetPeriod.allCases.filter { $0.includes("monthly", seconds: 604_800) }, [.month])
        XCTAssertEqual(ResetPeriod.allCases.filter { $0.includes("5h", seconds: 604_800) }, [.session])
    }

    func testFeedDecodesAnnouncementScoreAndNeverInfersItFromForecast() throws {
        let data = Data("""
        {"version":1,"generatedAt":"2026-01-01T00:00:00Z","inputs":{"si":{"status":"ok"},"codex":{"status":"ok"}},
         "events":[
           {"id":"scored","provider":"codex","kind":"full","announcedAt":"2025-12-31T23:00:00Z",
            "scheduledAt":"2026-01-01T02:00:00.000Z","provisional":true,"sourceUrl":"https://openai.com/news",
            "sources":["codex","si"],"conflict":false,"signalScore":92},
           {"id":"legacy","provider":"codex","kind":"full","announcedAt":"2025-12-31T23:00:00Z",
            "scheduledAt":"2026-01-01T01:00:00Z","provisional":true,"sourceUrl":"https://openai.com/news",
            "sources":["si","codex"],"conflict":false}],
         "forecasts":[{"provider":"codex","asOf":"2026-01-01T00:00:00Z","p24":99,"p48":100,
                       "scope":"full","source":"history","lowConfidence":false}]}
        """.utf8)
        let feed = try ResetNotice.decode(data, at: now)
        XCTAssertEqual(feed.forecasts.first?.p24, 99)
        XCTAssertEqual(feed.notices.map(\.signalScore), [92, nil])
        XCTAssertEqual(feed.notices.map { $0.activeScore(now) }, [92, nil])
        let projection = ResetProjection.make(notices: feed.notices, ring: ring(), now: now)
        XCTAssertEqual(projection?.deadline, now.addingTimeInterval(7200))
        XCTAssertEqual(projection?.confidence, 92)
    }

    func testScoreThresholdAndDateBoundaries() {
        XCTAssertEqual(notice(announced: 0, deadline: 1, score: 80).activeScore(now), 80)
        XCTAssertEqual(notice(announced: 0, deadline: 1, score: 83).activeScore(now), 83)
        XCTAssertEqual(notice(deadline: 172_800, expires: 172_801, score: 100).activeScore(now), 100)
        for value in [notice(score: nil), notice(score: 79), notice(score: 101),
                      notice(announced: nil), notice(announced: 1), notice(deadline: nil),
                      notice(deadline: -1), notice(deadline: 0), notice(deadline: 172_801),
                      notice(expires: -1), notice(expires: 0)] {
            XCTAssertNil(value.activeScore(now))
            XCTAssertNil(ResetProjection.make(notices: [value], ring: ring(remaining: 604_800), now: now))
        }
    }

    func testInactiveAndUncorroboratedNoticesAreExcluded() {
        for value in [notice(provider: "claude"), notice(kind: .partial), notice(kind: .banked),
                      notice(kind: .boost), notice(observed: -1), notice(conflict: true),
                      notice(sources: ["si"]), notice(sources: ["si", "si"]),
                      notice(sources: ["si", "ai"])] {
            XCTAssertNil(value.activeScore(now))
            XCTAssertNil(ResetProjection.make(notices: [value], ring: ring(source: value.provider), now: now))
        }
        // Official Codex announcement corroborated by AI or standalone first-mover activates cleanly.
        XCTAssertEqual(notice(sources: ["ai", "codex"], score: 83).activeScore(now), 83)
        XCTAssertEqual(notice(sources: ["codex"], score: 83).activeScore(now), 83)
        XCTAssertNil(ResetProjection.make(notices: [], ring: ring(), now: now))
    }

    func testEarliestActiveProjectionUsesOriginalWeeklyCycle() {
        let plans = [notice(deadline: 60, conflict: true), notice(deadline: 10_800, score: 99),
                     notice(deadline: 7200, score: 91), notice(deadline: 3600, score: 79)]
        let account = ring("plan_weekly", source: "codex--work")
        let projection = ResetProjection.make(notices: plans, ring: account, now: now)
        XCTAssertEqual(projection?.deadline, now.addingTimeInterval(7200))
        XCTAssertEqual(projection?.confidence, 91)
        XCTAssertEqual(projection?.share, 2.0 / 168)
        let later = ResetProjection.make(notices: plans, ring: account, now: now.addingTimeInterval(3600))
        XCTAssertEqual(later?.share, 1.0 / 168)
        XCTAssertNil(ResetProjection.make(notices: plans, ring: account, now: now.addingTimeInterval(10_800)))
    }

    func testDeadlineMustPrecedeAccountResetWithinCurrentCycle() {
        let plans = [notice(deadline: 7200)]
        for end in [nil, -1, 0, 7199, 7200, 604_801] as [Double?] {
            XCTAssertNil(ResetProjection.make(notices: plans, ring: ring(remaining: end), now: now))
        }
        for end in [7201.0, 604_800] {
            XCTAssertEqual(ResetProjection.make(notices: plans, ring: ring(remaining: end), now: now)?.confidence, 93)
        }
    }

    func testOnlyMatchingWeeklyRingsReceiveProjections() {
        for account in [ring(source: "claude"), ring(source: "codex2"), ring(span: nil),
                        ring(span: 604_799), ring("five_hour", span: 18_000, remaining: 14_400),
                        ring("monthly", span: 2_592_000), ring("ag_5h"), ring("monthly")] {
            XCTAssertNil(ResetProjection.make(notices: [notice()], ring: account, now: now))
        }
    }

    func testOnlyConfirmedWeeklyRecoveryClearsTheAffectedAccount() {
        let announcement = notice()
        let prior = ResetNotice(id: "previous", provider: "codex", kind: .full,
                                announcedAt: now.addingTimeInterval(-86400), scheduled: nil,
                                observedAt: now.addingTimeInterval(-86400), expires: nil,
                                provisional: false, link: nil, sources: ["si"], conflict: false)
        func event(_ account: String, _ window: String, at time: TimeInterval) -> ResetEvent {
            ResetEvent(providerId: account, windowId: window, kind: "early",
                       observedAt: now.addingTimeInterval(time).ISO8601Format(),
                       previousResetAt: now.addingTimeInterval(86400).ISO8601Format(),
                       nextResetAt: now.addingTimeInterval(604800).ISO8601Format(),
                       beforeRemaining: 21, afterRemaining: 100)
        }
        let other = "codex--work"
        let events = [event("codex", "weekly", at: -60), event(other, "five_hour", at: -90),
                      event(other, "weekly", at: -83_000), event(other, "weekly", at: 60)]
        let result = ResetMatch.applying(events, to: [announcement, prior], now: now)
        XCTAssertEqual(result[0].recoveredAccounts, Set(["codex"]))
        XCTAssertNil(ResetProjection.make(notices: result, ring: ring(), now: now))
        XCTAssertEqual(ResetProjection.make(notices: result, ring: ring(source: other), now: now)?.confidence, 93)
        XCTAssertNil(result[0].observedAt)
        // An early refill cannot imply that every account already received it.
        let later = now.addingTimeInterval(61)
        let all = ResetMatch.applying(events, to: result, now: later)
        XCTAssertNil(ResetProjection.make(notices: all, ring: ring(source: other), now: later))
    }

    func testDeadlineAndAmbiguousRecoveryAreNotEvidence() {
        let first = notice()
        let second = notice(deadline: 7201)
        let event = ResetEvent(providerId: "codex", windowId: "weekly", kind: "refill",
            observedAt: now.ISO8601Format(), previousResetAt: "", nextResetAt: "",
            beforeRemaining: 30, afterRemaining: 98)
        let disputed = ResetMatch.applying([event], to: [first, second], now: now)
        XCTAssertTrue(disputed.allSatisfy { $0.recoveredAccounts.isEmpty })
        let deadline = first.scheduled!
        let ended = ResetMatch.applying([], to: [first], now: deadline)
        XCTAssertNil(ResetProjection.make(notices: ended, ring: ring(), now: deadline))
        XCTAssertNil(ended[0].observedAt)
        XCTAssertTrue(ended[0].recoveredAccounts.isEmpty)
    }

    func testEqualDeadlineProjectionsBreakTiesDeterministicallyByHigherConfidence() {
        let low = ResetNotice(id: "a", provider: "codex", kind: .full, announcedAt: now.addingTimeInterval(-3600),
                              scheduled: now.addingTimeInterval(7200), observedAt: nil, expires: nil,
                              provisional: true, link: nil, sources: ["si", "codex"], conflict: false, signalScore: 91)
        let high = ResetNotice(id: "b", provider: "codex", kind: .full, announcedAt: now.addingTimeInterval(-3600),
                               scheduled: now.addingTimeInterval(7200), observedAt: nil, expires: nil,
                               provisional: true, link: nil, sources: ["si", "codex"], conflict: false, signalScore: 98)
        XCTAssertEqual(ResetProjection.make(notices: [low, high], ring: ring(), now: now)?.confidence, 98)
        XCTAssertEqual(ResetProjection.make(notices: [high, low], ring: ring(), now: now)?.confidence, 98)
    }

    func testProjectionDescriptionFormatsConfidenceWithLocalizedPercentageSpacing() throws {
        let projection = try XCTUnwrap(ResetProjection.make(notices: [notice(score: 93)], ring: ring(), now: now))
        let defaults = UserDefaults.standard
        let before = defaults.string(forKey: AppLanguage.preferenceKey)
        defer { defaults.set(before, forKey: AppLanguage.preferenceKey) }

        defaults.set("en", forKey: AppLanguage.preferenceKey)
        XCTAssertTrue(projection.descriptionText.contains("93%"), projection.descriptionText)

        defaults.set("fr", forKey: AppLanguage.preferenceKey)
        XCTAssertTrue(projection.descriptionText.contains("93\u{202F}%"), projection.descriptionText)
    }
}
