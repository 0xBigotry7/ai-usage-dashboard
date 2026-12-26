import CoreGraphics
import XCTest
@testable import UsageMenuBar

final class NotchPlaceTests: XCTestCase {
    func testANotchIsMeasuredOnEverySizeOfMacBook() {
        // 13-inch Air, and a 16-inch Pro arranged to the right of another display.
        let air = NotchPlace(frame: CGRect(x: 0, y: 0, width: 1470, height: 956), visibleFrame: CGRect(x: 0, y: 0, width: 1470, height: 924),
                             safeTop: 32, left: CGRect(x: 0, y: 924, width: 640, height: 32), right: CGRect(x: 830, y: 924, width: 640, height: 32))
        XCTAssertTrue(air.hasNotch)
        XCTAssertEqual(air.notchWidth, 190)
        XCTAssertEqual(air.midX, 735)
        XCTAssertEqual(air.notchHeight, 32)

        let pro = NotchPlace(frame: CGRect(x: 1920, y: 0, width: 1728, height: 1117), visibleFrame: CGRect(x: 1920, y: 0, width: 1728, height: 1079),
                             safeTop: 38, left: CGRect(x: 0, y: 1079, width: 764, height: 38), right: CGRect(x: 964, y: 1079, width: 764, height: 38))
        XCTAssertEqual(pro.notchWidth, 200)
        XCTAssertEqual(pro.midX, 1920 + 864)
        XCTAssertEqual(pro.top, 1117)
    }

    func testAScreenWithoutANotchGetsAStandInInTheMiddleOfItsMenuBar() {
        let display = NotchPlace(frame: CGRect(x: -2560, y: 0, width: 2560, height: 1440),
                                 visibleFrame: CGRect(x: -2560, y: 0, width: 2560, height: 1415), safeTop: 0, left: nil, right: nil)
        XCTAssertFalse(display.hasNotch)
        XCTAssertEqual(display.midX, -1280)
        XCTAssertEqual(display.notchWidth, NotchPlace.standInWidth)
        XCTAssertEqual(display.notchHeight, 25)
        // A menu bar that hides itself leaves the standard height.
        let hiding = NotchPlace(frame: CGRect(x: 0, y: 0, width: 1920, height: 1080), visibleFrame: CGRect(x: 0, y: 0, width: 1920, height: 1080),
                                safeTop: 0, left: nil, right: nil)
        XCTAssertEqual(hiding.notchHeight, NotchPlace.standInHeight)
    }

    func testOnlyTheTopEdgeOpensThePanelWhereNothingIsDrawn() {
        let display = NotchPlace(frame: CGRect(x: 0, y: 0, width: 1920, height: 1080), visibleFrame: CGRect(x: 0, y: 0, width: 1920, height: 1055),
                                 safeTop: 0, left: nil, right: nil)
        func opens(_ x: CGFloat, _ y: CGFloat) -> Bool { display.opens(at: CGPoint(x: x, y: y), drawn: false, notchTaken: false) }
        XCTAssertTrue(opens(960, 1080))
        XCTAssertTrue(opens(960 - 95 - 100, 1079))
        // Just under the edge, inside the menu bar: a menu or an icon, not us.
        XCTAssertFalse(opens(960, 1070))
        XCTAssertFalse(opens(400, 1080))
    }

    func testTheNotchOpensAPanelThatIsNotDrawnUnlessAnotherIslandHasIt() {
        let air = NotchPlace(frame: CGRect(x: 0, y: 0, width: 1470, height: 956), visibleFrame: CGRect(x: 0, y: 0, width: 1470, height: 924),
                             safeTop: 32, left: CGRect(x: 0, y: 924, width: 640, height: 32), right: CGRect(x: 830, y: 924, width: 640, height: 32))
        let notch = CGPoint(x: 735, y: 940), beside = CGPoint(x: 600, y: 940), edgeBeside = CGPoint(x: 600, y: 956)
        XCTAssertTrue(air.opens(at: notch, drawn: false, notchTaken: false))
        XCTAssertFalse(air.opens(at: notch, drawn: false, notchTaken: true))
        XCTAssertFalse(air.opens(at: beside, drawn: false, notchTaken: false))
        XCTAssertTrue(air.opens(at: edgeBeside, drawn: false, notchTaken: true))
        XCTAssertTrue(air.opens(at: beside, drawn: true, notchTaken: true))
        XCTAssertFalse(air.opens(at: notch, drawn: true, notchTaken: true))
    }

    func testAModeNeverChosenFollowsTheOldSwitch() {
        XCTAssertEqual(NotchMode.stored(nil, notched: true, legacy: true), .always)
        XCTAssertEqual(NotchMode.stored(nil, notched: false, legacy: true), .hover)
        XCTAssertEqual(NotchMode.stored(nil, notched: true, legacy: false), .off)
        XCTAssertEqual(NotchMode.stored("", notched: false, legacy: false), .off)
        XCTAssertEqual(NotchMode.stored("off", notched: true, legacy: true), .off)
        XCTAssertEqual(NotchMode.stored("always", notched: false, legacy: false), .always)
    }

    func testOffCentreOrTransientNotchGeometryStaysInsideScreenBounds() {
        // Off-centre auxiliary widths must never let the open sheet overhang the screen's edges.
        let skewed = NotchPlace(
            frame: CGRect(x: 100, y: 0, width: 1200, height: 900),
            visibleFrame: CGRect(x: 100, y: 0, width: 1200, height: 868),
            safeTop: 32,
            left: CGRect(x: 100, y: 868, width: 150, height: 32),
            right: CGRect(x: 450, y: 868, width: 850, height: 32)
        )
        let panelWidth: CGFloat = 1000
        let centerX = skewed.clampedPanelMidX(panelWidth: panelWidth, inset: 12)
        XCTAssertGreaterThanOrEqual(centerX - panelWidth / 2, 100 + 12)
        XCTAssertLessThanOrEqual(centerX + panelWidth / 2, 1300 - 12)

        // Transient resolution switch where old auxiliary widths exceed the new frame falls back safely.
        let transient = NotchPlace(
            frame: CGRect(x: 0, y: 0, width: 1024, height: 768),
            visibleFrame: CGRect(x: 0, y: 0, width: 1024, height: 744),
            safeTop: 32,
            left: CGRect(x: 0, y: 744, width: 700, height: 32),
            right: CGRect(x: 900, y: 744, width: 700, height: 32)
        )
        XCTAssertFalse(transient.hasNotch)
        XCTAssertEqual(transient.midX, 512)
    }
}
