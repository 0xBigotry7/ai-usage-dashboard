import CoreGraphics
import XCTest
@testable import UsageMenuBar

final class WindowLayoutTests: XCTestCase {
    func testFitOnlyWhenTheCompleteRailRemainsReadable() {
        XCTAssertEqual(fittedRailScale(cards: 0, available: 600), 1)
        XCTAssertEqual(fittedRailScale(cards: 1, available: 600), 1)
        XCTAssertEqual(fittedRailScale(cards: 5, available: 730), 1)
        XCTAssertEqual(fittedRailScale(cards: 5, available: 1260), 1)
        let visible = fittedRailScale(cards: 6, available: 1032)
        XCTAssertLessThanOrEqual(railWidth(cards: 5, scale: visible), 1032)
        let fit = fittedRailScale(cards: 5, available: 1032)
        XCTAssertGreaterThanOrEqual(fit, CardSize.medium.scale)
        XCTAssertLessThanOrEqual(railWidth(cards: 5, scale: fit), 1032)
    }

    func testTheSidebarFitsItsNamesUntilItIsDragged() {
        func drawn(_ stored: Double, window: CGFloat = 1200, heldOpen: Bool = false) -> CGFloat {
            SidebarWidth.drawn(stored: stored, fitting: 220, window: window, heldOpen: heldOpen)
        }
        XCTAssertEqual(drawn(SidebarWidth.fitted), 220)
        XCTAssertEqual(drawn(280), 280)
        XCTAssertEqual(drawn(Double(SidebarWidth.rail)), SidebarWidth.rail)
        // A narrow window shows the rail, unless the sidebar was pulled out.
        XCTAssertEqual(drawn(280, window: 700), SidebarWidth.rail)
        XCTAssertEqual(drawn(280, window: 700, heldOpen: true), 280)
        // The page always keeps its room.
        XCTAssertEqual(drawn(340, window: 520, heldOpen: true), 200)
    }

    func testDraggingTheSidebarNarrowEnoughTurnsItIntoTheRail() {
        XCTAssertEqual(SidebarWidth.dragged(to: 260, in: 1200), 260)
        // Step by step it reaches the rail and comes back out of it.
        XCTAssertEqual(SidebarWidth.stepped(from: 160, wider: false), SidebarWidth.narrowest)
        XCTAssertEqual(SidebarWidth.stepped(from: SidebarWidth.narrowest, wider: false), SidebarWidth.rail)
        XCTAssertEqual(SidebarWidth.stepped(from: SidebarWidth.rail, wider: true), SidebarWidth.narrowest)
        XCTAssertEqual(SidebarWidth.stepped(from: 200, wider: true), 220)
        XCTAssertEqual(SidebarWidth.dragged(to: 900, in: 1200), SidebarWidth.widest)
        XCTAssertEqual(SidebarWidth.dragged(to: 120, in: 1200), SidebarWidth.narrowest)
        XCTAssertEqual(SidebarWidth.dragged(to: 90, in: 1200), SidebarWidth.rail)
        XCTAssertEqual(SidebarWidth.dragged(to: -20, in: 1200), SidebarWidth.rail)
    }

    func testARowOfCardsRestsOnAWholeCardOrAtItsEnd() {
        XCTAssertEqual(railRest(100, step: 234, limit: 500), 0)
        XCTAssertEqual(railRest(130, step: 234, limit: 500), 234)
        XCTAssertEqual(railRest(490, step: 234, limit: 500), 500)
        XCTAssertEqual(railRest(470, step: 234, limit: 500), 468)
        XCTAssertEqual(railRest(60, step: 234, limit: 0), 0)
    }
}
