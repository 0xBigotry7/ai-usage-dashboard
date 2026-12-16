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

    func testTheHeadlineIsTheLongestWindowUntilAShorterLimitIsInAlertAndTighter() {
        let calm = gauge([[ring("w", tag: "Wk", used: 30), ring("h", tag: "5h", used: 70)]], views: ["concentric"], defaultView: "concentric")
        XCTAssertEqual(gaugeHero(calm, alertAtUsed: 90)?.index, 0)
        let shortLimitOut = gauge([[ring("w", tag: "Wk", used: 30), ring("h", tag: "5h", used: 96)]], views: ["concentric"], defaultView: "concentric")
        XCTAssertEqual(gaugeHero(shortLimitOut, alertAtUsed: 90)?.index, 1)
        let bothOut = gauge([[ring("w", tag: "Wk", used: 97), ring("h", tag: "5h", used: 92)]], views: ["concentric"], defaultView: "concentric")
        XCTAssertEqual(gaugeHero(bothOut, alertAtUsed: 90)?.index, 0)
        XCTAssertNil(gaugeHero(gauge([[]], views: ["concentric"], defaultView: "concentric"), alertAtUsed: 90))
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
}
