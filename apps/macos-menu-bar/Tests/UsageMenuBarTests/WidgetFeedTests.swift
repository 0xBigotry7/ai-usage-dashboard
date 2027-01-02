import XCTest
@testable import UsageMenuBar

final class WidgetFeedTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1_767_225_600) // 2026-01-01 00:00 UTC

    private func stamp(_ hours: Double) -> String { now.addingTimeInterval(hours * 3_600).formatted(.iso8601) }

    private func limit(_ caption: String, _ left: Double, _ hours: Double, of window: Double = 168, pool: Int = 0) -> WidgetLimit {
        WidgetLimit(pool: pool, caption: caption, tag: caption, remaining: left, reset: stamp(hours), dayOnly: false, seconds: window * 3_600)
    }

    private func pool(_ id: String, _ limits: [WidgetLimit], stale: Bool = false, staleAt: String? = nil, readAt: String? = nil) -> WidgetPool {
        WidgetPool(id: id, name: id, remaining: limits[0].remaining, reset: limits[0].reset, dayOnly: false, stale: stale, staleAt: staleAt, readAt: readAt, limits: limits)
    }

    // A plan the collector read that many minutes ago, and calls old after so
    // many (10 for most, 45 for Claude).
    private func pool(_ id: String, _ limits: [WidgetLimit], read minutes: Double, good: Double = 10) -> WidgetPool {
        pool(id, limits, stale: minutes > good, staleAt: stamp((good - minutes) / 60), readAt: stamp(-minutes / 60))
    }

    // An answer that came in at `now`, as it is drawn that many minutes later.
    private func answer(_ pools: [WidgetPool], after minutes: Double = 0) -> WidgetReading {
        var reading = WidgetReading(answer: WidgetSnapshot(enabled: true, language: nil, pools: pools, plans: pools.count), last: nil, lastAt: nil, now: now)
        reading.date = now.addingTimeInterval(minutes * 60)
        return reading
    }

    // As collector/desktop-preferences.mjs writes it (tests/desktop-pools.test.mjs).
    func testReadsTheCollectorsAnswer() throws {
        let answer = #"""
        {"enabled": true, "language": "fr", "plans": 2,
         "balances": [{"id": "deepseek", "name": "DeepSeek", "value": 8.4, "unit": "USD"}],
         "pools": [{"id": "codex", "name": "OpenAI Codex", "plan": "Pro", "accent": "#7095FE", "remaining": 18, "reset": "2026-01-04T02:00:00Z",
                    "dayOnly": false, "stale": false, "passive": true, "staleAt": "2026-01-01T00:10:00.000Z", "readAt": "2026-01-01T00:00:00.000Z",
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
        XCTAssertEqual(plan.pool.passive, true)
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
        // The widget of v1.4.1 kept such an answer without its time. After an
        // update it may be all there is until the collector is back.
        let kept = WidgetReading(answer: nil, last: snapshot, lastAt: nil, now: now)
        XCTAssertEqual(kept.heading, WidgetHeading(words: [tr("Last reading")], old: true, time: nil))
        XCTAssertEqual(kept.plans.first?.lines(at: now), [tr("Last reading"), tr("Reset time unavailable")])
    }

    func testPlansThatNeedALookComeFirstWhateverTheAgeOfTheirReading() {
        let reading = WidgetReading(date: now, pools: [
            pool("steady", [limit("This week", 64, 100)]),
            pool("old", [limit("This week", 60, 100)], stale: true),
            pool("oldLow", [limit("This week", 3, 100)], stale: true),
            pool("low", [limit("This week", 18, 74)]),
            pool("oldFast", [limit("This week", 38, 100)], stale: true),
            pool("fast", [limit("This week", 40, 100)]),
            pool("out", [limit("This week", 80, 100), limit("This session", 0, 2, of: 5)]),
        ])
        XCTAssertEqual(reading.plans.map(\.id), ["out", "oldLow", "low", "oldFast", "fast", "steady", "old"])
        XCTAssertEqual(reading.plans.map(\.state), [.out, .low, .low, .fast, .fast, .steady, .steady])
        XCTAssertEqual(reading.plans[0].lead.caption, "This session")
    }

    // Codex was read three minutes before the widget asked, so ten minutes of
    // its age are over long before WidgetKit lets the widget ask again.
    func testALowPlanStaysFirstLowAndMarkedBetweenTwoAnswers() throws {
        let pools = [pool("claude", [limit("This week", 64, 102)], read: 2, good: 45), pool("codex", [limit("This week", 5, 74)], read: 3)]
        for minutes in [0, 6, 8, 14, 59, 89] as [Double] {
            let reading = answer(pools, after: minutes)
            XCTAssertEqual(reading.plans.map(\.id), ["codex", "claude"], "\(minutes)")
            XCTAssertEqual(reading.plans[0].state, .low, "\(minutes)")
            XCTAssertTrue(reading.plans[0].state.marked, "\(minutes)")
            XCTAssertFalse(reading.plans.contains(where: \.stale), "\(minutes)")
        }
        // Then it is old. It keeps all that and also says how old it is.
        let later = answer(pools, after: 97)
        let codex = try XCTUnwrap(later.plans.first)
        XCTAssertEqual(codex.id, "codex")
        XCTAssertTrue(codex.stale && codex.state.marked)
        XCTAssertEqual(codex.lines(at: later.date), [codex.pace.line, codex.resetLine(at: later.date), readingAge(100 * 60)])
    }

    // Nothing is wrong between two answers, and nothing may look as if it were.
    func testReadingsGoodAtTheAnswerDoNotLookOldBeforeTheNext() {
        let pools = [pool("codex", [limit("This week", 63, 74)], read: 5), pool("kimi", [limit("This week", 82, 130)], read: 1)]
        for minutes in [11, 60, 89] as [Double] {
            XCTAssertFalse(answer(pools, after: minutes).plans.contains(where: \.stale))
            XCTAssertEqual(answer(pools, after: minutes).heading, WidgetHeading(words: [tr("All on pace")], old: false, time: now))
        }
        XCTAssertTrue(answer(pools, after: 91).plans.allSatisfy(\.stale))
        // One that was old when the collector gave it is so at once, and so is
        // everything while the collector is away.
        XCTAssertEqual(answer([pool("codex", [limit("This week", 63, 74)], read: 11)]).plans.map(\.stale), [true])
        let kept = WidgetSnapshot(enabled: true, language: nil, pools: pools)
        XCTAssertTrue(WidgetReading(answer: nil, last: kept, lastAt: now, now: now).plans.allSatisfy(\.stale))
    }

    // The collector answers, but has not reached a provider for 40 minutes:
    // the readings' own age belongs over the list, not the time of the answer.
    func testTheHeadingSaysHowOldTheReadingsAreAndNotTheAnswer() throws {
        let codex = pool("codex", [limit("This week", 63, 74)], read: 40), kimi = pool("kimi", [limit("This week", 82, 130)], read: 55)
        let read = now.addingTimeInterval(-40 * 60)
        XCTAssertEqual(answer([codex, kimi]).heading, WidgetHeading(words: [tr("Last reading")], old: true, time: read))
        // One old plan among others in order: they date the list, and its own
        // line says how old it is.
        let mixed = answer([codex, pool("claude", [limit("This week", 64, 102)], read: 1, good: 45)])
        XCTAssertEqual(mixed.heading, WidgetHeading(words: [tr("Quota remaining")], old: false, time: now))
        XCTAssertEqual(mixed.plans.map { mixed.dates($0) }, [false, true])
        // Words about one plan go by that plan's reading.
        let low = answer([pool("codex", [limit("This week", 5, 74)], read: 40), kimi]).heading
        XCTAssertEqual(low?.marked, true)
        XCTAssertEqual(low?.old, true)
        XCTAssertEqual(low?.time, read)
        XCTAssertEqual(try XCTUnwrap(low?.words.last), try XCTUnwrap(answer([pool("codex", [limit("This week", 5, 74)], read: 40)]).plans.first).pace.line)
        // A collector from before readings had a time says no time at all.
        XCTAssertNil(answer([pool("codex", [limit("This week", 63, 74)], stale: true)]).heading?.time)
        XCTAssertNil(answer([]).heading)
    }

    // With the collector away it is its last answer that dates the list.
    func testTheHeadingGivesTheLastAnswerWhileTheCollectorIsAway() {
        let three = now.addingTimeInterval(-3 * 3_600)
        // Read two minutes before that answer, and an hour before it.
        let codex = pool("codex", [limit("This week", 63, 74)], read: 182, good: 190), kimi = pool("kimi", [limit("This week", 82, 130)], read: 240)
        let away = WidgetReading(answer: nil, last: WidgetSnapshot(enabled: true, language: nil, pools: [codex, kimi]), lastAt: three, now: now)
        XCTAssertEqual(away.heading, WidgetHeading(words: [tr("Last reading")], old: true, time: three))
        // A line has an age of its own only where that is another one.
        XCTAssertEqual(away.plans.map(\.id), ["codex", "kimi"])
        XCTAssertEqual(away.plans.map { away.dates($0) }, [false, true])
        let low = WidgetReading(answer: nil, last: WidgetSnapshot(enabled: true, language: nil, pools: [pool("codex", [limit("This week", 5, 74)])]),
                                lastAt: three, now: now)
        XCTAssertEqual(low.heading?.marked, true)
        XCTAssertEqual(low.heading?.time, three)
    }

    // Claude Code brings its own figures, so their age is no warning.
    func testAnOldReadingThatNobodyAsksForIsNoWarning() {
        var claude = pool("claude", [limit("This week", 64, 102)], read: 180, good: 45)
        claude.passive = true
        let codex = pool("codex", [limit("This week", 63, 74)], read: 40)
        XCTAssertEqual(answer([claude]).heading, WidgetHeading(words: [tr("Last reading")], old: true, time: now.addingTimeInterval(-3 * 3_600), passive: true))
        XCTAssertEqual(answer([claude, codex]).heading?.passive, false)
        claude.limits = [limit("This week", 5, 102)]
        XCTAssertEqual(answer([claude, codex]).heading?.passive, true, "the words are about Claude")
        // With the collector away something is wrong, whoever brings the figures.
        let away = WidgetReading(answer: nil, last: WidgetSnapshot(enabled: true, language: nil, pools: [claude]), lastAt: now, now: now)
        XCTAssertEqual(away.heading?.passive, false)
        XCTAssertNil(away.plans.first?.pool.passive)
    }

    // Claude's Fable limit has a reading of its own. Where it is the plan's one
    // figure, the plan is as old as that.
    func testALimitThatIsOlderThanItsPlanSaysSoWhereItLeads() throws {
        func claude(_ left: Double) -> WidgetPool {
            var fable = limit("Fable this week", left, 74)
            (fable.stale, fable.readAt) = (true, stamp(-3))
            return pool("claude", [limit("This week", 64, 74), fable], read: 1, good: 45)
        }
        let low = answer([claude(9)]), plan = try XCTUnwrap(low.plans.first)
        XCTAssertEqual(plan.lead.caption, "Fable this week")
        XCTAssertTrue(plan.stale)
        XCTAssertTrue(low.dates(plan))
        XCTAssertEqual(plan.lines(at: now), [plan.pace.line, plan.resetLine(at: now), readingAge(3 * 3_600)])
        // Nobody here asks for it, so its age is no warning.
        XCTAssertEqual(low.heading, WidgetHeading(words: try XCTUnwrap(low.heading).words, marked: true, old: true, time: now.addingTimeInterval(-3 * 3_600), passive: true))
        // With nothing newer on the list, the line over it gives that age too.
        var alone = claude(88)
        alone.limits?.removeFirst()
        XCTAssertEqual(answer([alone]).heading, WidgetHeading(words: [tr("Last reading")], old: true, time: now.addingTimeInterval(-3 * 3_600), passive: true))
        // Behind a current limit it changes nothing.
        let good = answer([claude(88)])
        XCTAssertEqual(good.plans.first?.lead.caption, "This week")
        XCTAssertEqual(good.plans.first?.stale, false)
        XCTAssertEqual(good.heading, WidgetHeading(words: [tr("All on pace")], old: false, time: now))
        // With the collector away it is still older than that last answer.
        let away = WidgetReading(answer: nil, last: WidgetSnapshot(enabled: true, language: nil, pools: [claude(9)]), lastAt: now, now: now)
        XCTAssertEqual(away.plans.first?.readDate, now.addingTimeInterval(-3 * 3_600))
        XCTAssertEqual(away.plans.map { away.dates($0) }, [true])
        XCTAssertEqual(away.heading?.passive, false)
    }

    func testTheLinesUnderANumberSayWhatIsKnown() throws {
        func lines(_ limit: WidgetLimit, read minutes: Double = 1) -> [String] {
            let reading = answer([pool("codex", [limit], read: minutes)])
            return reading.plans.first?.lines(at: reading.date) ?? []
        }
        let good = lines(limit("This week", 63, 74))
        XCTAssertEqual(good, [tr("Keeping pace"), tr("Resets in %@", localizedShortDuration(74 * 3_600))])
        // Of an old reading that was in order only its age is sure.
        XCTAssertEqual(lines(limit("This week", 63, 74), read: 40), [readingAge(40 * 60), good[1]])
        XCTAssertEqual(lines(limit("This week", 0, 74), read: 40),
                       [tr("Used up"), tr("Back in %@", localizedShortDuration(74 * 3_600)), readingAge(40 * 60)])
        // A limit with only a day has no pace: the day is all there is to say.
        let day = WidgetLimit(pool: 0, caption: "This month", tag: "Mo", remaining: 38, reset: "2026-01-09", dayOnly: true)
        XCTAssertEqual(lines(day).count, 1)
        XCTAssertTrue(try XCTUnwrap(lines(day).first).contains("9"), lines(day).joined())
        XCTAssertEqual(lines(WidgetLimit(pool: 0, caption: "", tag: "", remaining: 38, reset: nil, dayOnly: false)), [tr("Reset time unavailable")])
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
        for hours in [0.7, 1.2, 60] { XCTAssertTrue(moments.contains(now.addingTimeInterval(hours * 3_600)), "\(hours)") }
        // WidgetKit archives every one of them.
        XCTAssertLessThan(moments.count, 40)
    }

    // Apple: "at least about 5 minutes apart".
    func testRedrawsKeepTheirDistanceAndNeverComeBeforeAReset() throws {
        let minutes = [2.0, 31, 32, 34, 37.5, 44, 90]
        let reading = answer(minutes.map { pool("p\($0)", [limit("This session", 50, $0 / 60, of: 5)], read: 1) })
        let moments = reading.moments()
        for (before, after) in zip([now] + moments, moments) { XCTAssertGreaterThan(after.timeIntervalSince(before), 299) }
        for minute in minutes {
            // Drawn at once, or together with the next one within five minutes.
            let reset = now.addingTimeInterval(minute * 60)
            let drawn = try XCTUnwrap(moments.first { $0 >= reset })
            XCTAssertLessThanOrEqual(drawn.timeIntervalSince(reset), 300, "\(minute)")
        }
        // An age counted in minutes is never far behind in the first half hour.
        XCTAssertTrue(zip([now] + moments, moments).allSatisfy { $1.timeIntervalSince(now) > 1_800 || $1.timeIntervalSince($0) < 600 })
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
