import XCTest
@testable import UsageMenuBar

final class WidgetFeedTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1_767_225_600) // 2026-01-01 00:00 UTC

    private func stamp(_ hours: Double) -> String { now.addingTimeInterval(hours * 3_600).formatted(.iso8601) }

    private func limit(_ caption: String, _ left: Double, _ hours: Double, of window: Double = 168, pool: Int = 0) -> WidgetLimit {
        WidgetLimit(pool: pool, caption: caption, tag: caption, remaining: left, reset: stamp(hours), dayOnly: false, seconds: window * 3_600)
    }

    private func pool(_ id: String, _ limits: [WidgetLimit], stale: Bool = false, staleAt: String? = nil) -> WidgetPool {
        WidgetPool(id: id, name: id, remaining: limits[0].remaining, reset: limits[0].reset, dayOnly: false, stale: stale, staleAt: staleAt, limits: limits)
    }

    // As collector/desktop-preferences.mjs writes it (tests/desktop-pools.test.mjs).
    func testReadsTheCollectorsAnswer() throws {
        let answer = #"""
        {"enabled": true, "language": "fr", "plans": 2,
         "balances": [{"id": "deepseek", "name": "DeepSeek", "value": 8.4, "unit": "USD"}],
         "pools": [{"id": "codex", "name": "OpenAI Codex", "plan": "Pro", "accent": "#7095FE", "remaining": 18, "reset": "2026-01-04T02:00:00Z",
                    "dayOnly": false, "stale": false, "staleAt": "2026-01-01T00:10:00.000Z", "readAt": "2026-01-01T00:00:00.000Z",
                    "limits": [{"pool": 0, "caption": "This week", "tag": "Wk", "remaining": 18, "reset": "2026-01-04T02:00:00Z", "dayOnly": false, "seconds": 604800},
                               {"pool": 1, "allowance": "Claude", "scope": "Fable", "caption": "This month", "tag": "Mo", "remaining": 72, "reset": "2026-01-31", "dayOnly": true}]}]}
        """#
        let snapshot = try JSONDecoder().decode(WidgetSnapshot.self, from: Data(answer.utf8))
        let reading = WidgetReading(snapshot, answered: now, now: now)
        XCTAssertEqual(reading.connected, 2)
        XCTAssertEqual(reading.balances.map(\.value), [8.4])
        let plan = try XCTUnwrap(reading.plans.first)
        XCTAssertEqual(plan.lead.caption, "This week")
        XCTAssertEqual(plan.state, .low)
        XCTAssertNotNil(plan.pace.early)
        XCTAssertEqual(plan.rings.count, 1)
        XCTAssertEqual(plan.others.map(\.allowance), ["Claude"])
        XCTAssertTrue(plan.others[0].shortName.hasPrefix("Claude "))
        XCTAssertNil(plan.lead.part)
        XCTAssertEqual(plan.others[0].part, "Claude Fable")
    }

    // An app updated before its collector restarts, or the other way round.
    func testAnAnswerWithoutLimitsStillDrawsOneRing() throws {
        let answer = #"{"enabled": true, "language": null, "pools": [{"id": "codex", "name": "OpenAI Codex", "remaining": 38, "reset": null, "dayOnly": false, "stale": false, "staleAt": null}]}"#
        let snapshot = try JSONDecoder().decode(WidgetSnapshot.self, from: Data(answer.utf8))
        let reading = WidgetReading(snapshot, answered: now, now: now)
        let plan = try XCTUnwrap(reading.plans.first)
        XCTAssertEqual(plan.rings.map(\.remaining), [38])
        XCTAssertEqual(plan.state, .steady)
        XCTAssertFalse(plan.pace.measured)
        XCTAssertNil(reading.connected)
        XCTAssertTrue(reading.balances.isEmpty)
    }

    func testPlansThatNeedALookComeFirstAndOldReadingsLast() {
        let reading = WidgetReading(date: now, pools: [
            pool("steady", [limit("This week", 64, 100)]),
            pool("old", [limit("This week", 3, 100)], stale: true),
            pool("low", [limit("This week", 18, 74)]),
            pool("fast", [limit("This week", 40, 100)]),
            pool("out", [limit("This week", 80, 100), limit("This session", 0, 2, of: 5)]),
        ])
        XCTAssertEqual(reading.plans.map(\.id), ["out", "low", "fast", "steady", "old"])
        XCTAssertEqual(reading.plans[0].lead.caption, "This session")
        // Low is said only of a reading that still counts.
        XCTAssertEqual(reading.plans[4].state, .steady)
    }

    func testAPlansOtherLimitsAreInOrderOfNeed() throws {
        let reading = WidgetReading(date: now, pools: [pool("antigravity", [
            limit("This week", 41, 30), limit("This session", 63, 2, of: 5), limit("This month", 22, 30, pool: 1), limit("Daily", 22, 30, pool: 1),
        ])])
        let plan = try XCTUnwrap(reading.plans.first)
        XCTAssertEqual(plan.lead.caption, "This week")
        XCTAssertEqual(plan.others.map(\.caption), ["This month", "Daily", "This session"])
    }

    func testAWidgetLeftAloneKeepsUpWithTheClock() throws {
        let reading = WidgetReading(date: now, pools: [
            pool("codex", [limit("This week", 40, 60), limit("This session", 5, 1.2, of: 5)], staleAt: stamp(0.7)),
        ])
        func plan(_ hours: Double) -> WidgetPlan? {
            var later = reading
            later.date = now.addingTimeInterval(hours * 3_600)
            return later.plans.first
        }
        XCTAssertEqual(plan(0)?.lead.caption, "This session")
        XCTAssertEqual(plan(0)?.stale, false)
        XCTAssertEqual(plan(0.8)?.stale, true)
        // The session was renewed since, so its last 5% say nothing.
        XCTAssertEqual(plan(1.3)?.lead.caption, "This week")
        XCTAssertNil(plan(61))

        let moments = reading.moments()
        XCTAssertEqual(moments, moments.sorted())
        XCTAssertEqual(Set(moments).count, moments.count)
        for hours in [0.7, 1.2, 60] { XCTAssertTrue(moments.contains(now.addingTimeInterval(hours * 3_600)), "\(hours)") }
        XCTAssertTrue(moments.allSatisfy { $0 > now })
        // WidgetKit archives every one of them.
        XCTAssertLessThan(moments.count, 40)
    }

    // A collector that has just started answers with what it has so far, and
    // the widget won't ask again for a while.
    func testHalfAnAnswerDoesNotReplaceAFullOne() throws {
        func answer(_ pools: [WidgetPool], initializing: Bool? = nil) -> WidgetSnapshot {
            WidgetSnapshot(enabled: true, language: nil, pools: pools, plans: pools.count, initializing: initializing)
        }
        let codex = pool("codex", [limit("This week", 63, 74)]), claude = pool("claude", [limit("This week", 64, 102)])
        let full = answer([codex, claude]), half = answer([codex], initializing: true), earlier = now.addingTimeInterval(-600)

        let kept = WidgetReading(answer: half, last: full, lastAt: earlier, now: now)
        XCTAssertEqual(kept.plans.map(\.id), ["codex", "claude"])
        XCTAssertTrue(kept.offline)
        XCTAssertEqual(kept.answered, earlier)
        // With no plans kept, half an answer is better than none.
        for last in [nil, answer([])] {
            let first = WidgetReading(answer: half, last: last, lastAt: earlier, now: now)
            XCTAssertEqual(first.plans.map(\.id), ["codex"])
            XCTAssertTrue(first.starting)
            XCTAssertFalse(first.offline)
        }
        // A full one counts at once, also when plans have gone.
        let next = WidgetReading(answer: answer([claude]), last: full, lastAt: earlier, now: now)
        XCTAssertEqual(next.plans.map(\.id), ["claude"])
        XCTAssertFalse(next.starting || next.offline)
        XCTAssertEqual(next.answered, now)
        XCTAssertEqual(WidgetReading(answer: nil, last: full, lastAt: earlier, now: now).plans.count, 2)
        XCTAssertTrue(WidgetReading(answer: nil, last: nil, lastAt: nil, now: now).offline)
        XCTAssertEqual(try JSONDecoder().decode(WidgetSnapshot.self, from: Data(#"{"enabled": true, "pools": [], "initializing": true}"#.utf8)).initializing, true)
    }

    func testAnAnswerKeptFromEarlierIsOld() throws {
        let answer = #"{"enabled": true, "language": null, "pools": [{"id": "codex", "name": "OpenAI Codex", "remaining": 38, "reset": null, "dayOnly": false, "stale": false, "staleAt": null}]}"#
        let snapshot = try JSONDecoder().decode(WidgetSnapshot.self, from: Data(answer.utf8))
        XCTAssertTrue(WidgetReading(snapshot, answered: now, offline: true, now: now).plans[0].stale)
    }

    func testALimitWithOnlyADayCountsUntilThatDayIsOver() throws {
        let day = WidgetLimit(pool: 0, caption: "This month", tag: "Mo", remaining: 38, reset: "2026-01-09", dayOnly: true)
        let end = try XCTUnwrap(day.resetDate)
        XCTAssertEqual(end, UsageTimestamp.localDate("2026-01-10"))
        let reading = WidgetReading(date: end.addingTimeInterval(-60), pools: [pool("a", [day])])
        XCTAssertEqual(reading.plans.count, 1)
        // The day alone is no moment to count down to.
        XCTAssertFalse(reading.plans[0].pace.measured)
    }

    func testTheGallerysExampleIsInOrder() {
        let example = WidgetReading.example(now: now)
        XCTAssertGreaterThanOrEqual(example.plans.count, 3)
        XCTAssertTrue(example.plans.allSatisfy { $0.state == .steady && !$0.stale })
        XCTAssertEqual(example.plans.first?.id, "codex")
    }
}
