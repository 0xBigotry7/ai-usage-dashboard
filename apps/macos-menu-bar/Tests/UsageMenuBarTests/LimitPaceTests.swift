import SwiftUI
import XCTest
@testable import UsageMenuBar

final class LimitPaceTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1_767_225_600) // 2026-01-01 00:00 UTC
    private let hour = 3_600.0

    // A limit with `left` percent and `hours` to its reset, weekly unless said.
    private func pace(_ left: Double, _ hours: Double?, of window: Double? = 168, alert: Double = 80) -> LimitPace {
        LimitPace(remaining: left, resetsAt: hours.map { now.addingTimeInterval($0 * hour) },
                  windowSeconds: window.map { $0 * hour }, alertAtUsed: alert, now: now)
    }

    func testAStateComesFromWhatIsLeftAndTheTimeLeft() {
        // Half of the week is left.
        XCTAssertEqual(pace(50, 84).state, .steady)
        XCTAssertEqual(pace(42, 84).state, .steady)
        XCTAssertEqual(pace(41, 84).state, .fast)
        XCTAssertEqual(pace(20, 84).state, .low)
        XCTAssertEqual(pace(0.4, 84).state, .out)
        // The user's own alert line decides what is low.
        XCTAssertEqual(pace(20, 84, alert: 90).state, .fast)
        XCTAssertEqual(pace(45, 84, alert: 50).state, .low)
        // Low is low however soon it is renewed.
        XCTAssertEqual(pace(15, 1).state, .low)
        XCTAssertTrue(LimitState.low.marked && LimitState.out.marked)
        XCTAssertFalse(LimitState.fast.marked)
    }

    func testAForecastIsHowLongBeforeTheResetTheLimitRunsDry() throws {
        // 82% in 94 hours: the last 18% go in 20.6, and the reset is in 74.
        let codex = pace(18, 74)
        XCTAssertEqual(try XCTUnwrap(codex.lasts) / hour, 20.6, accuracy: 0.1)
        XCTAssertEqual(try XCTUnwrap(codex.early) / hour, 53.4, accuracy: 0.1)
        // What lasts until its reset is not said to run out.
        XCTAssertNil(pace(63, 74).early)
        XCTAssertNil(pace(15, 1).early)
        // Nothing is left to run out.
        XCTAssertNil(pace(0, 74).early)
        // Too little of the week has gone to go by its rate, unless what is
        // left says enough.
        XCTAssertEqual(pace(85, 160).state, .fast)
        XCTAssertNil(pace(85, 160).early)
        XCTAssertNotNil(pace(10, 160).early)
    }

    func testAForecastNeedsAWindowAndAMoment() {
        for unknown in [pace(40, nil), pace(40, 84, of: nil), pace(40, -1), pace(40, 200), pace(40, 84, of: .nan)] {
            XCTAssertEqual(unknown.state, .steady)
            XCTAssertNil(unknown.early)
            XCTAssertFalse(unknown.measured)
        }
        XCTAssertEqual(pace(12, nil).state, .low)
        // A month of 31 days is longer than the 30 it is taken for.
        XCTAssertTrue(pace(99, 31 * 24, of: 30 * 24).measured)
        XCTAssertNil(pace(10, 31 * 24, of: 30 * 24).early)
        XCTAssertEqual(pace(.nan, 84).state, .out)
        XCTAssertEqual(pace(140, 84).remaining, 100)
    }

    func testTheTightestLimitSpeaksAndHealthyOnesLeaveItToTheFirst() {
        XCTAssertNil(speaking([]))
        XCTAssertEqual(speaking([pace(82, 130), pace(75, 4, of: 5)]), 0)
        // 70% with four of five hours to go is a little fast.
        XCTAssertEqual(speaking([pace(82, 130), pace(70, 4, of: 5)]), 1)
        XCTAssertEqual(speaking([pace(82, 130), pace(12, 4, of: 5)]), 1)
        XCTAssertEqual(speaking([pace(18, 74), pace(0, 2, of: 5)]), 1)
        XCTAssertEqual(tightest([pace(15, 20), pace(15, 100)]), 1)
        XCTAssertEqual(tightest([pace(10, nil), pace(18, 74)]), 1)
    }

    // Sorting needs an order without circles, also among limits with and
    // without a forecast.
    func testAnyLimitsCanBeSorted() {
        let some = [pace(50, 84), pace(41, 84), pace(20, 84), pace(18, 74), pace(12, nil), pace(5, nil), pace(15, 1), pace(0, 9),
                    pace(0, nil), pace(85, 160), pace(3, 2, of: 5), pace(100, nil), pace(63, 12, of: 720)]
        for a in some {
            XCTAssertFalse(a.isTighter(than: a))
            for b in some {
                if a.isTighter(than: b) { XCTAssertFalse(b.isTighter(than: a)) }
                for c in some where a.isTighter(than: b) && b.isTighter(than: c) { XCTAssertTrue(a.isTighter(than: c)) }
            }
        }
    }

    func testOnlyWhatNeedsAThoughtIsNews() {
        XCTAssertFalse(pace(63, 74).isNews)
        XCTAssertTrue(pace(30, 100).isNews)
        XCTAssertTrue(pace(12, nil).isNews)
        XCTAssertTrue(pace(0, 74).isNews)
        // Five hours spent fast come and go several times a day.
        XCTAssertEqual(pace(40, 3.5, of: 5).state, .fast)
        XCTAssertFalse(pace(40, 3.5, of: 5).isNews)
        XCTAssertTrue(pace(12, 3.5, of: 5).isNews)
    }

    func testAnEstimateHasOneUnit() {
        func words(_ hours: Double) -> String { roughDuration(hours * hour) }
        XCTAssertEqual(words(53.4), words(48))
        XCTAssertNotEqual(words(53.4), words(72))
        XCTAssertEqual(words(5.2), words(5))
        XCTAssertEqual(words(0.7), words(0.66))
        for hours in [0.01, 0.4, 1.4, 1.6, 35, 37, 700] {
            XCTAssertEqual(words(hours).split(whereSeparator: { !$0.isNumber }).count, 1, words(hours))
        }
    }

    func testADurationNeverEndsInZero() {
        XCTAssertEqual(shortDuration(12 * 86_400), "12d")
        XCTAssertEqual(shortDuration(12 * 86_400 + 3_600), "12d 1h")
        XCTAssertEqual(shortDuration(22 * 3_600), "22h")
        XCTAssertEqual(shortDuration(7_800), "2h 10m")
        XCTAssertEqual(shortDuration(5), "1m")
    }

    // One colour for each plan, whatever is left of it: red is for the number.
    func testARingKeepsItsPlansColourAtTheAlertLine() throws {
        func ring(_ id: String, used: Double) -> String {
            #"{"id": "\#(id)", "source": "codex", "windowId": "\#(id)", "scope": null, "caption": "This week", "tag": "Wk", "long": "Weekly", "durationSeconds": 604800, "usedPercent": \#(used), "resetsAt": null, "resetDate": null}"#
        }
        let provider = try JSONDecoder().decode(UsageProvider.self, from: Data(#"""
        {"id": "codex", "name": "OpenAI Codex", "shortName": "CX", "accent": "#7095FE", "state": "ready", "windows": [], "updatedAt": "\#(Date().formatted(.iso8601))",
         "gauge": {"value": {"pools": [{"id": "main", "name": null, "brand": null, "rings": [\#(ring("a", used: 91)), \#(ring("b", used: 10))]}],
                   "views": ["concentric"], "defaultView": "concentric"}}}
        """#.utf8))
        let gauge = UsageGauge(pools: [GaugePool(id: "main", name: nil, brand: nil, rings: [91, 10].map {
            GaugeRing(id: "\($0)", source: "codex", windowId: "\($0)", scope: nil, caption: "", tag: "", long: "",
                      durationSeconds: nil, usedPercent: $0, resetsAt: nil, resetDate: nil)
        })], views: ["concentric"], defaultView: "concentric")
        for dark in [true, false] {
            let palette = GaugePalette(provider: provider, gauge: gauge, alertAtUsed: 80, dark: dark)
            let rings = gauge.pools[0].rings
            XCTAssertEqual(palette.ring(pool: 0, index: 0), palette.ring(pool: 0, index: 1))
            XCTAssertEqual(palette.ring(pool: 0, index: 0), palette.tint)
            XCTAssertTrue(palette.isLow(rings[0]))
            XCTAssertFalse(palette.isLow(rings[1]))
            XCTAssertEqual(palette.text(pool: 0, ring: rings[0]), alertTextColor(dark: dark))
            XCTAssertEqual(palette.text(pool: 0, ring: rings[1]), palette.tint)
            XCTAssertEqual(rings.map { palette.number(pool: 0, ring: $0) }, rings.map { palette.text(pool: 0, ring: $0) })
        }
    }

    // An old number is grey unless it is low: until the reset there can only
    // be less. After it the number says nothing about the limit any more.
    func testALowLimitStaysLowWhileItsReadingAgesButNotPastItsReset() throws {
        func ring(_ used: Double, resetsIn hours: Double) -> GaugeRing {
            GaugeRing(id: "\(used)", source: "codex", windowId: "\(used)", scope: nil, caption: "", tag: "", long: "", durationSeconds: 604_800,
                      usedPercent: used, resetsAt: Date().addingTimeInterval(hours * hour).formatted(.iso8601), resetDate: nil)
        }
        let old = Date().addingTimeInterval(-2 * hour).formatted(.iso8601)
        let provider = try JSONDecoder().decode(UsageProvider.self, from: Data(#"""
        {"id": "codex", "name": "OpenAI Codex", "shortName": "CX", "accent": "#7095FE", "state": "ready", "windows": [], "updatedAt": "\#(old)"}
        """#.utf8))
        XCTAssertTrue(provider.isStale)
        let palette = GaugePalette(provider: provider, gauge: nil, alertAtUsed: 80, dark: false)
        XCTAssertTrue(palette.isLow(ring(95, resetsIn: 74)))
        XCTAssertEqual(palette.number(pool: 0, ring: ring(95, resetsIn: 74)), alertTextColor(dark: false))
        XCTAssertEqual(palette.number(pool: 0, ring: ring(40, resetsIn: 74)), .secondary)
        XCTAssertFalse(palette.isLow(ring(95, resetsIn: -1)))
        XCTAssertEqual(palette.number(pool: 0, ring: ring(95, resetsIn: -1)), .secondary)
    }

    // A limit read by a source of its own, on another plan's card: once that
    // source has gone quiet only bad news is left to say.
    func testAQuietSourcesLimitSpeaksOnlyWhenItIsShort() throws {
        func source(_ state: String, hoursOld: Double) throws -> UsageProvider {
            try JSONDecoder().decode(UsageProvider.self, from: Data(#"""
            {"id": "claude-fable", "name": "Claude Fable", "shortName": "CF", "accent": "#D97757", "state": "\#(state)", "windows": [],
             "updatedAt": "\#(now.addingTimeInterval(-hoursOld * hour).formatted(.iso8601))"}
            """#.utf8))
        }
        func states(_ used: Double, _ source: UsageProvider) -> [LimitState] {
            let ring = GaugeRing(id: "a", source: "claude-fable", windowId: "weekly", scope: "Fable", caption: "", tag: "", long: "", durationSeconds: 604_800,
                                 usedPercent: used, resetsAt: now.addingTimeInterval(84 * hour).formatted(.iso8601), resetDate: nil)
            return limitPaces([GaugeRow(key: "a", pool: 0, index: 0, ring: ring)], merged: [source], alertAtUsed: 80, now: now).map(\.pace.state)
        }
        XCTAssertEqual(states(30, try source("ready", hoursOld: 0)), [.steady])
        XCTAssertEqual(states(30, try source("ready", hoursOld: 5)), [])
        XCTAssertEqual(states(95, try source("ready", hoursOld: 5)), [.low])
        XCTAssertEqual(states(95, try source("error", hoursOld: 0)), [])
    }

    func testAShortNameKeepsWhatTellsAccountsApart() {
        XCTAssertEqual(cardShortName("OpenAI Codex"), "Codex")
        XCTAssertEqual(cardShortName("OpenAI Codex #2"), "Codex #2")
        XCTAssertEqual(cardShortName("Claude Code · work"), "Claude · work")
        XCTAssertEqual(cardShortName("Claude Code · Studio #1 · 4f2a"), "Claude · Studio #1 · 4f2a")
        XCTAssertEqual(cardShortName("Z.ai"), "Z.ai")
        XCTAssertEqual(cardShortName(""), "")
        XCTAssertEqual(cardShortName("Claude Code", part: "Fable"), "Claude Fable")
        XCTAssertEqual(cardShortName("Claude Code · work", part: "Fable"), "Claude Fable · work")
        XCTAssertEqual(cardShortName("Claude Code · work", part: "Fable", account: false), "Claude Fable")
    }

    func testASentenceHasAShorterFormOnlyUnderAnAccountsName() {
        let low = pace(12, nil)
        XCTAssertEqual(low.sentences(about: "OpenAI Codex"), [low.sentence(about: "Codex")])
        XCTAssertEqual(low.sentences(about: "Claude Code · work", part: "Fable"),
                       [low.sentence(about: "Claude Fable · work"), low.sentence(about: "Claude Fable")])
        // An account's number says which one it is where its name has no room.
        XCTAssertEqual(low.sentences(about: "Claude Code · Studio laptop", part: "Fable", number: 3),
                       [low.sentence(about: "Claude Fable · Studio laptop"), low.sentence(about: "Claude Fable #3")])
        XCTAssertEqual(low.sentences(about: "Claude Code #3", number: 3), [low.sentence(about: "Claude #3")])
    }

    // A plan whose Fable share is gone still answers with every other model,
    // so no line may say that the plan is.
    func testALimitOnPartOfAPlanNamesThatPart() {
        func ring(_ id: String, scope: String? = nil) -> GaugeRing {
            GaugeRing(id: id, source: "claude", windowId: id, scope: scope, caption: "This week", tag: "Wk", long: "Weekly",
                      durationSeconds: 604_800, usedPercent: 100, resetsAt: nil, resetDate: nil)
        }
        let one = UsageGauge(pools: [GaugePool(id: "main", name: nil, brand: nil, rings: [ring("a"), ring("b", scope: "Fable")])],
                             views: ["concentric"], defaultView: "concentric")
        XCTAssertNil(gaugePart(one, pool: 0, ring: one.pools[0].rings[0]))
        XCTAssertEqual(gaugePart(one, pool: 0, ring: one.pools[0].rings[1]), "Fable")
        let two = UsageGauge(pools: ["Gemini", "Claude"].map { GaugePool(id: $0, name: $0, brand: nil, rings: [ring("a")]) },
                             views: ["beside"], defaultView: "beside")
        XCTAssertEqual(gaugePart(two, pool: 0, ring: ring("a")), "Gemini")
        XCTAssertEqual(gaugePart(two, pool: 1, ring: ring("b", scope: "Fable")), "Claude Fable")
    }
}
