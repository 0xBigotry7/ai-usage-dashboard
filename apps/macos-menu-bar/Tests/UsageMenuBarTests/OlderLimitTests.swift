import SwiftUI
import XCTest
@testable import UsageMenuBar

// A limit is as old as its own reading. The line in Claude Code's settings keeps
// Claude's card current and brings no Fable limit: that one comes from the last
// /usage, and can be hours older than the card it is a ring on.
final class OlderLimitTests: XCTestCase {
    private func stamp(_ hours: Double) -> String { Date().addingTimeInterval(hours * 3_600).formatted(.iso8601) }

    private func provider(_ id: String, read hours: Double, _ more: String) throws -> UsageProvider {
        try JSONDecoder().decode(UsageProvider.self, from: Data(#"""
        {"id":"\#(id)","name":"\#(id)","shortName":"CL","accent":"#d97757","state":"ready","sourceKind":"local_cache","passive":true,
         "updatedAt":"\#(stamp(-hours))",\#(more)}
        """#.utf8))
    }

    // A card with its weekly limit and Fable's, and the source that reads Fable's.
    private func claude(_ account: String = "", read: Double = 0, fable: Double, used: Double = 12, resets: Double = 48) throws
        -> (card: UsageProvider, source: UsageProvider, week: GaugeRing, fable: GaugeRing) {
        let card = "claude" + account, other = "claude-fable" + account
        func ring(_ source: String, _ tag: String, _ used: Double, _ hours: Double) -> String {
            #"{"id":"\#(source):weekly","source":"\#(source)","windowId":"weekly","caption":"\#(tag)","tag":"\#(tag)","long":"\#(tag)","durationSeconds":604800,"usedPercent":\#(used),"resetsAt":"\#(stamp(hours))"}"#
        }
        func window(_ used: Double, _ hours: Double) -> String {
            #""windows":[{"id":"weekly","label":"Weekly","durationSeconds":604800,"usedPercent":\#(used),"resetsAt":"\#(stamp(hours))"}]"#
        }
        let gauge = #""gauge":{"pools":[{"id":"main","rings":[\#(ring(card, "Wk", 36, 48)),\#(ring(other, "Fable", used, resets))]}],"views":["concentric"],"defaultView":"concentric"}"#
        let plan = try provider(card, read: read, window(36, 48) + "," + gauge)
        let source = try provider(other, read: fable, window(used, resets) + #","mergedInto":"\#(card)""#)
        let rings = try XCTUnwrap(plan.gauge?.value).pools[0].rings
        return (plan, source, rings[0], rings[1])
    }

    private func palette(_ card: UsageProvider, _ merged: [UsageProvider]) -> GaugePalette {
        GaugePalette(provider: card, merged: merged, gauge: card.gauge?.value, alertAtUsed: 80, dark: false)
    }

    func testAnOldFableLimitDoesNotLookCurrentOnACurrentCard() throws {
        let (card, source, week, fable) = try claude(fable: 3)
        XCTAssertTrue(card.isStale(fable, merged: [source]))
        XCTAssertFalse(card.isStale(week, merged: [source]), "only the limit that source reads")
        let palette = palette(card, [source])
        XCTAssertEqual(palette.older(fable)?.id, "claude-fable")
        XCTAssertEqual(palette.number(pool: 0, ring: fable), .secondary)
        XCTAssertNil(palette.older(week))
        XCTAssertEqual(palette.number(pool: 0, ring: week), palette.tint)
        // It is no fault either: nothing here asks Claude.
        XCTAssertEqual(CollectorHealth.attention([card, source]), 0)

        let fresh = try claude(fable: 0.5)
        XCTAssertFalse(fresh.card.isStale(fresh.fable, merged: [fresh.source]))
        XCTAssertEqual(self.palette(fresh.card, [fresh.source]).number(pool: 0, ring: fresh.fable), palette.tint)
    }

    // The card says it once for all of them, so no limit has a sign of its own.
    func testOnAnOldCardEveryLimitGoesByTheCard() throws {
        for hours in [0.1, 3, 26] {
            let (card, source, week, fable) = try claude(read: 3, fable: hours)
            for ring in [week, fable] {
                XCTAssertTrue(card.isStale(ring, merged: [source]))
                XCTAssertNil(card.olderSource(of: ring, merged: [source]))
                XCTAssertEqual(palette(card, [source]).number(pool: 0, ring: ring), .secondary)
            }
        }
    }

    // Until its reset there can only be less.
    func testALowFableLimitStaysRedHoweverOldItIs() throws {
        let (card, source, _, fable) = try claude(fable: 26, used: 91)
        XCTAssertEqual(palette(card, [source]).number(pool: 0, ring: fable), alertTextColor(dark: false))
        XCTAssertEqual(palette(card, [source]).older(fable)?.id, "claude-fable", "its ring is dimmed, and its age said")
    }

    func testAFableLimitWhoseWeekIsOverIsOldHoweverLateItWasRead() throws {
        let (card, source, _, fable) = try claude(fable: 0.2, used: 91, resets: -0.1)
        XCTAssertTrue(card.isStale(fable, merged: [source]))
        XCTAssertEqual(palette(card, [source]).number(pool: 0, ring: fable), .secondary)
    }

    func testEveryAccountGoesByAFableLimitOfItsOwn() throws {
        for (one, two) in [(3, 0.1), (0.1, 3)] {
            let first = try claude(fable: one), second = try claude("--work", fable: two)
            let merged = [first.source, second.source]
            XCTAssertEqual(first.card.olderSource(of: first.fable, merged: merged)?.id, one > 1 ? "claude-fable" : nil)
            XCTAssertEqual(second.card.olderSource(of: second.fable, merged: merged)?.id, two > 1 ? "claude-fable--work" : nil)
        }
    }

    // Menu bar, sidebar and notch show one figure for a plan: the first limit of
    // its card.
    func testOneFigureForAPlanIsAsOldAsTheLimitItLeadsWith() throws {
        let (card, source, _, _) = try claude("--older-limit-test", fable: 3)
        let key = KeptOrder.ringsKey(card.id)
        defer { UserDefaults.standard.removeObject(forKey: key) }
        for (order, stale) in [("main/claude--older-limit-test:weekly", false), ("main/claude-fable--older-limit-test:weekly", true)] {
            UserDefaults.standard.set(order, forKey: key)
            XCTAssertEqual(headlineIsStale(card, merged: [source]), stale, order)
            XCTAssertEqual(menuBarSummary([card], merged: { _ in [source] })?.contains(tr("Stale")), stale, order)
        }
    }
}
