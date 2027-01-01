import CoreGraphics
import Foundation
import XCTest
@testable import UsageMenuBar

final class GaugeModelTests: XCTestCase {
    private func ring(_ id: String, tag: String, used: Double, seconds: Double = 604_800) -> GaugeRing {
        GaugeRing(id: id, source: "x", windowId: id, scope: nil, caption: "This week", tag: tag, long: "Weekly",
                  durationSeconds: seconds, usedPercent: used, resetsAt: nil, resetDate: nil)
    }

    private func gauge(_ pools: [[GaugeRing]], names: [String?] = [], views: [String], defaultView: String) -> UsageGauge {
        UsageGauge(
            pools: pools.enumerated().map { index, rings in
                GaugePool(id: "p\(index)", name: names.indices.contains(index) ? names[index] : nil, brand: nil, rings: rings)
            },
            views: views, defaultView: defaultView
        )
    }

    func testDecodesWhatTheCollectorSends() throws {
        let json = """
        {"pools":[{"id":"main","name":null,"brand":null,"rings":[
          {"id":"weekly","source":"claude","windowId":"weekly","scope":null,"caption":"This week","tag":"Wk","long":"Weekly",
           "durationSeconds":604800,"usedPercent":36.3,"resetsAt":"2026-12-18T08:00:00.000Z","resetDate":null},
          {"id":"claude-fable:weekly","source":"claude-fable","windowId":"weekly","scope":"Fable","caption":"Fable this week",
           "tag":"Fable","long":"Fable weekly","durationSeconds":604800,"usedPercent":12,"resetsAt":null,"resetDate":null}]}],
         "views":["concentric","inside"],"defaultView":"concentric"}
        """
        let decoded = try JSONDecoder().decode(UsageGauge.self, from: Data(json.utf8))
        XCTAssertEqual(decoded.pools[0].rings.map(\.tag), ["Wk", "Fable"])
        XCTAssertEqual(decoded.pools[0].rings[0].remainingPercent, 63.7, accuracy: 0.001)
    }

    // "At the alert line" puts it after the plan's name: "Claude Code Fable this week at 63% used".
    func testAModelKeepsItsCapitalInASentence() {
        let all = ring("weekly", tag: "Wk", used: 41)
        let fable = GaugeRing(id: "claude-fable:weekly", source: "claude-fable", windowId: "weekly", scope: "Fable", caption: "Fable this week",
                              tag: "Fable", long: "Fable weekly", durationSeconds: 604_800, usedPercent: 63, resetsAt: nil, resetDate: nil)
        let plan = gauge([[all, fable]], views: ["concentric"], defaultView: "concentric")
        XCTAssertEqual(gaugeCaptionInSentence(plan, pool: 0, ring: all), "this week")
        XCTAssertEqual(gaugeCaptionInSentence(plan, pool: 0, ring: fable), "Fable this week")
    }

    func testStoredArrangementIsUsedOnlyWhileTheCardOffersIt() {
        let two = gauge([[ring("a", tag: "Wk", used: 10), ring("b", tag: "5h", used: 20)]], views: ["concentric", "inside"], defaultView: "inside")
        XCTAssertEqual(gaugeArrangement(two, stored: nil), .inside)
        XCTAssertEqual(gaugeArrangement(two, stored: ""), .inside)
        XCTAssertEqual(gaugeArrangement(two, stored: "concentric"), .concentric)
        XCTAssertEqual(gaugeArrangement(two, stored: "beside"), .inside)
    }

    func testOneAllowanceIsConcentricLongestWindowOutermost() {
        let three = gauge([[ring("m", tag: "Mo", used: 82), ring("w", tag: "Wk", used: 1), ring("h", tag: "5h", used: 0)]],
                          views: ["concentric", "inside"], defaultView: "concentric")
        let layout = dialLayout(three, .concentric)
        XCTAssertEqual(layout.rings.map(\.id), ["0-0", "0-1", "0-2"])
        XCTAssertTrue(zip(layout.rings, layout.rings.dropFirst()).allSatisfy { $0.radius > $1.radius && $0.center == $1.center })
        // Neighbouring rings never touch.
        XCTAssertTrue(zip(layout.rings, layout.rings.dropFirst()).allSatisfy { $0.radius - $0.lineWidth / 2 > $1.radius + $1.lineWidth / 2 })
        XCTAssertTrue(layout.labels.isEmpty)
    }

    func testSmallDialsInsideAreLabelledAndStayInsideTheMainRing() {
        let three = gauge([[ring("m", tag: "Mo", used: 82), ring("w", tag: "Wk", used: 1), ring("h", tag: "5h", used: 0)]],
                          views: ["concentric", "inside"], defaultView: "inside")
        let layout = dialLayout(three, .inside)
        XCTAssertEqual(layout.labels.map(\.text), ["Wk", "5h"])
        let main = layout.rings[0]
        for small in layout.rings.dropFirst() {
            let reach = hypot(small.center.x - main.center.x, small.center.y - main.center.y) + small.radius + small.lineWidth / 2
            XCTAssertLessThan(reach, main.radius - main.lineWidth / 2)
        }
    }

    func testTwoAllowancesAreNeverOneSetOfRings() {
        let pools = gauge(
            [[ring("gw", tag: "Wk", used: 0), ring("gh", tag: "5h", used: 1)], [ring("cw", tag: "Wk", used: 0), ring("ch", tag: "5h", used: 0)]],
            names: ["Gemini", "Claude"], views: ["inside", "beside"], defaultView: "beside"
        )
        for arrangement in GaugeArrangement.allCases {
            let layout = dialLayout(pools, arrangement)
            XCTAssertEqual(layout.rings.map(\.id), ["0-0", "0-1", "1-0", "1-1"])
            // The second allowance is the smaller dial in every arrangement.
            XCTAssertLessThan(layout.rings[2].radius, layout.rings[1].radius)
            for slot in layout.rings {
                XCTAssertGreaterThanOrEqual(slot.center.x - slot.radius - slot.lineWidth / 2, 0)
                XCTAssertLessThanOrEqual(slot.center.x + slot.radius + slot.lineWidth / 2, gaugeDesignSize.width)
                XCTAssertLessThanOrEqual(slot.center.y + slot.radius + slot.lineWidth / 2, gaugeDesignSize.height)
            }
        }
        XCTAssertEqual(gaugeRowLabel(pools, pool: 1, ring: pools.pools[1].rings[0]), "Claude wk")
        XCTAssertEqual(gaugeHeroCaption(pools, pool: 0, ring: pools.pools[0].rings[0]), "Gemini this week")
        XCTAssertEqual(gaugeLongName(pools, pool: 1, ring: pools.pools[1].rings[1]), "Claude weekly")
    }

    func testAKeptOrderSurvivesNamesThatComeAndGo() {
        XCTAssertEqual(arranged(["a", "b", "c"], by: []), ["a", "b", "c"])
        XCTAssertEqual(arranged(["a", "b", "c"], by: ["c", "a"]), ["c", "a", "b"])
        XCTAssertEqual(arranged(["a", "b"], by: ["gone", "b", "b", "a"]), ["b", "a"])
        XCTAssertEqual(moved(["a", "b", "c"], from: 2, to: 0), ["c", "a", "b"])
        XCTAssertEqual(moved(["a", "b", "c"], from: 0, to: 2), ["b", "c", "a"])
        XCTAssertEqual(moved(["a", "b"], from: 1, to: 1), ["a", "b"])
        XCTAssertEqual(moved(["a", "b"], from: 0, to: 5), ["a", "b"])
        XCTAssertEqual(KeptOrder.decode(KeptOrder.encode(["p0/a", "p1/b"])), ["p0/a", "p1/b"])
        XCTAssertEqual(KeptOrder.decode(""), [])
    }

    func testASourceThatIsOffKeepsItsSlotWhenTheOthersAreReordered() {
        // grok is switched off; codex is dragged in front of claude.
        XCTAssertEqual(KeptOrder.merging(["codex", "claude"], into: ["claude", "grok", "codex"]), ["codex", "grok", "claude"])
        // Nothing kept yet: the shown order is the whole order.
        XCTAssertEqual(KeptOrder.merging(["b", "a"], into: []), ["b", "a"])
        // A newcomer joins the full list first, then gets refilled like the rest.
        XCTAssertEqual(KeptOrder.merging(["new", "a"], into: ["a", "gone"]), ["new", "gone", "a"])
    }

    func testTheOthersMakeRoomWhereADraggedNameWouldLand() {
        let order = ["a", "b", "c", "d"]
        // Nothing moves while nothing is dragged.
        XCTAssertEqual((0..<4).map { makingRoom($0, for: nil, in: order) }, [0, 1, 2, 3])
        // "a" dragged down to the third place: "b" and "c" step up.
        let down = Landing(id: "a", to: 2)
        XCTAssertEqual((0..<4).map { makingRoom($0, for: down, in: order) }, [0, 0, 1, 3])
        // "d" dragged up to the second place: "b" and "c" step down.
        let up = Landing(id: "d", to: 1)
        XCTAssertEqual((0..<4).map { makingRoom($0, for: up, in: order) }, [0, 2, 3, 3])
        // Where the others end up is where moved() puts them on the drop.
        for landing in [down, up] {
            let after = moved(order, from: order.firstIndex(of: landing.id)!, to: landing.to)
            for (index, name) in order.enumerated() where name != landing.id {
                XCTAssertEqual(makingRoom(index, for: landing, in: order), after.firstIndex(of: name))
            }
        }
    }

    func testTheLinesKeepTheCollectorsOrderUntilTheUserMovesThem() {
        let plain = gauge([[ring("a", tag: "Wk", used: 10), ring("b", tag: "5h", used: 96, seconds: 18_000)]],
                          views: ["concentric"], defaultView: "concentric")
        let untouched = gaugeArranged(plain, order: [])
        XCTAssertEqual(untouched.gauge, plain)
        // A limit in alert does not move itself up; it only changes colour.
        XCTAssertEqual(untouched.rows.map(\.key), ["p0/a", "p0/b"])

        let swapped = gaugeArranged(plain, order: ["p0/b"])
        XCTAssertEqual(swapped.rows.map(\.key), ["p0/b", "p0/a"])
        XCTAssertEqual(swapped.gauge.pools[0].rings.map(\.id), ["b", "a"])
        XCTAssertEqual(swapped.rows.map(\.slot), ["0-0", "0-1"])
    }

    func testTheFirstLineDecidesTheMainAllowance() {
        let two = gauge(
            [[ring("w", tag: "Wk", used: 0), ring("s", tag: "5h", used: 1)], [ring("w", tag: "Wk", used: 0), ring("s", tag: "5h", used: 0)]],
            names: ["Gemini", "Claude"], views: ["inside", "beside"], defaultView: "beside"
        )
        let arrangedGauge = gaugeArranged(two, order: ["p1/s", "p0/w"])
        XCTAssertEqual(arrangedGauge.gauge.pools.map(\.name), ["Claude", "Gemini"])
        XCTAssertEqual(arrangedGauge.gauge.pools[0].rings.map(\.id), ["s", "w"])
        XCTAssertEqual(arrangedGauge.rows.map(\.key), ["p1/s", "p0/w", "p0/s", "p1/w"])
        XCTAssertEqual(arrangedGauge.rows.map(\.slot), ["0-0", "1-0", "1-1", "0-1"])
        XCTAssertEqual(gaugeHeroCaption(arrangedGauge.gauge, pool: 0, ring: arrangedGauge.rows[0].ring), "Claude this week")
    }

    func testTheLineUnderThePointer() {
        XCTAssertEqual(rowIndex(at: 4, firstHeight: 30, rowHeight: 18, count: 4), 0)
        XCTAssertEqual(rowIndex(at: 31, firstHeight: 30, rowHeight: 18, count: 4), 1)
        XCTAssertEqual(rowIndex(at: 70, firstHeight: 30, rowHeight: 18, count: 4), 3)
        XCTAssertEqual(rowIndex(at: 400, firstHeight: 30, rowHeight: 18, count: 4), 3)
        XCTAssertEqual(rowIndex(at: -20, firstHeight: 30, rowHeight: 18, count: 4), 0)
    }

    func testTheResetBarCyclesThroughTheLinesInOrder() {
        XCTAssertEqual(nextRowKey(after: "a", in: ["a", "b", "c"]), "b")
        XCTAssertEqual(nextRowKey(after: "c", in: ["a", "b", "c"]), "a")
        XCTAssertEqual(nextRowKey(after: "gone", in: ["a", "b"]), "a")
        XCTAssertEqual(nextRowKey(after: nil, in: ["a", "b"]), "a")
        XCTAssertNil(nextRowKey(after: "a", in: []))
        XCTAssertTrue(ResetCycle.options.contains(ResetCycle.standard))
        XCTAssertTrue(ResetCycle.options.contains(0))
    }

    func testCardsRiseSlightlyUnlessToldOtherwise() {
        XCTAssertEqual(HoverLift.standard, .light)
        XCTAssertEqual(HoverLift.allCases.map(\.title), ["Off", "Light", "Medium", "Strong"])
        XCTAssertNil(HoverLift(rawValue: "huge"))
    }

    func testTheResetClockRunsDownFromFull() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let week = 604_800.0
        XCTAssertEqual(resetClock(resetsAt: now.addingTimeInterval(week), windowSeconds: week, now: now), ResetClock(share: 1, countdown: "7d"))
        let later = resetClock(resetsAt: now.addingTimeInterval(4 * 86_400 + 6 * 3_600), windowSeconds: week, now: now)
        XCTAssertEqual(later.countdown, "4d 6h")
        XCTAssertEqual(later.share ?? 0, 102.0 / 168.0, accuracy: 0.0001)
        XCTAssertEqual(resetClock(resetsAt: now.addingTimeInterval(7_800), windowSeconds: 18_000, now: now).countdown, "2h 10m")
        XCTAssertEqual(resetClock(resetsAt: now.addingTimeInterval(20), windowSeconds: 18_000, now: now).countdown, "1m")
        // A window not started yet has all of it ahead.
        XCTAssertEqual(resetClock(resetsAt: nil, windowSeconds: week, now: now), ResetClock(share: 1, countdown: "—"))
        // Already past, or a window of unknown length.
        XCTAssertEqual(resetClock(resetsAt: nil, windowSeconds: nil, now: now), ResetClock(share: nil, countdown: "—"))
        XCTAssertEqual(resetClock(resetsAt: now.addingTimeInterval(-60), windowSeconds: week, now: now), ResetClock(share: nil, countdown: "—"))
        XCTAssertNil(resetClock(resetsAt: now.addingTimeInterval(600), windowSeconds: nil, now: now).share)
    }

    func testAPointOnARingFindsThatRingAndTheHoleFindsNothing() {
        let two = gauge([[ring("w", tag: "Wk", used: 30), ring("f", tag: "Fable", used: 10)]], views: ["concentric", "inside"], defaultView: "concentric")
        let layout = dialLayout(two, .concentric)
        let outer = layout.rings[0], inner = layout.rings[1]
        XCTAssertEqual(ringHit(layout, at: CGPoint(x: outer.center.x + outer.radius, y: outer.center.y)), "0-0")
        XCTAssertEqual(ringHit(layout, at: CGPoint(x: inner.center.x, y: inner.center.y - inner.radius)), "0-1")
        XCTAssertNil(ringHit(layout, at: outer.center))
        XCTAssertNil(ringHit(layout, at: CGPoint(x: 2, y: 2)))
    }

    func testCardSizesShrinkFromLargeAndAnUnknownChoiceIsLarge() {
        XCTAssertEqual(CardSize.allCases.map(\.scale), [1, 0.85, 0.7])
        XCTAssertEqual(CardSize.stored("small"), .small)
        XCTAssertEqual(CardSize.stored("huge"), .large)
        XCTAssertEqual(CardSize.stored(nil), .large)
        XCTAssertEqual(CardSize.medium.title, "Medium")
    }

    func testShortNamesForTheNotch() {
        XCTAssertEqual(gaugeShortName("Claude Code"), "Claude")
        XCTAssertEqual(gaugeShortName("OpenAI Codex"), "Codex")
        XCTAssertEqual(gaugeShortName("GitHub Copilot"), "Copilot")
        XCTAssertEqual(gaugeShortName("Antigravity"), "Antigravity")
    }

    func testOversizedPoolsNeverProduceNonPositiveRadiiAndNaNRemainingIsZero() {
        let manyMain = (0..<5).map { ring("m\($0)", tag: "M\($0)", used: 10) }
        let manySecond = (0..<4).map { ring("s\($0)", tag: "S\($0)", used: 20) }
        let oversized = gauge([manyMain, manySecond], names: ["Main", "Extra"], views: ["beside", "inside", "concentric"], defaultView: "beside")
        for arrangement in GaugeArrangement.allCases {
            let layout = dialLayout(oversized, arrangement)
            XCTAssertFalse(layout.rings.isEmpty)
            XCTAssertTrue(layout.rings.allSatisfy { $0.radius > 0 }, "\(arrangement)")
            XCTAssertLessThanOrEqual(layout.rings.filter { $0.pool == 0 }.count, 3)
            XCTAssertLessThanOrEqual(layout.rings.filter { $0.pool == 1 }.count, 2)
        }
        XCTAssertEqual(ring("nan", tag: "NaN", used: .nan).remainingPercent, 0)
    }
}
