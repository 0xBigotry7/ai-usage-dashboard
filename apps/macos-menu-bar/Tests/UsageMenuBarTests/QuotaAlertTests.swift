import Foundation
import XCTest
@testable import UsageMenuBar

final class QuotaAlertTests: XCTestCase {
    private let key = QuotaAlertLog.key(provider: "codex", window: "weekly", threshold: 80)
    private let reset = Date(timeIntervalSince1970: 1_800_000_000)

    func testALimitAlertsOnceInACycleHoweverItsReadingMoves() {
        var log = QuotaAlertLog()
        XCTAssertFalse(log.isDue(key, usedPercent: 79, threshold: 80, reset: reset))
        XCTAssertTrue(log.isDue(key, usedPercent: 81, threshold: 80, reset: reset))
        log.noteSent(key, reset: reset)
        XCTAssertFalse(log.isDue(key, usedPercent: 90, threshold: 80, reset: reset))
        // A reading that dips just under the line and comes back is the same alert.
        XCTAssertFalse(log.isDue(key, usedPercent: 79, threshold: 80, reset: reset))
        XCTAssertFalse(log.isDue(key, usedPercent: 80, threshold: 80, reset: reset))
        // So is a reset the source reports a few seconds differently.
        XCTAssertFalse(log.isDue(key, usedPercent: 85, threshold: 80, reset: reset.addingTimeInterval(40)))
    }

    func testALimitAlertsAgainInANewCycleOrOnceItFellClear() {
        var log = QuotaAlertLog()
        log.noteSent(key, reset: reset)
        XCTAssertTrue(log.isDue(key, usedPercent: 85, threshold: 80, reset: reset.addingTimeInterval(604_800)))
        XCTAssertFalse(log.isDue(key, usedPercent: 70, threshold: 80, reset: reset))
        XCTAssertTrue(log.isDue(key, usedPercent: 85, threshold: 80, reset: reset))
    }

    func testALimitWithoutAResetAlertsOnceUntilItFallsClear() {
        var log = QuotaAlertLog()
        log.noteSent(key, reset: nil)
        XCTAssertFalse(log.isDue(key, usedPercent: 95, threshold: 80, reset: nil))
        XCTAssertFalse(log.isDue(key, usedPercent: 10, threshold: 80, reset: nil))
        XCTAssertTrue(log.isDue(key, usedPercent: 95, threshold: 80, reset: nil))
    }

    // What an earlier version remembered still counts, so that updating the
    // app does not repeat every alert.
    func testAlertsRememberedByAnEarlierVersionAreKept() {
        var log = QuotaAlertLog(earlier: ["codex:weekly:80:2027-01-15T08:00:00Z", "kimi:weekly:80:none", "broken"])
        XCTAssertEqual(log.sent.count, 2)
        let earlier = parseISO8601("2027-01-15T08:00:00Z")
        XCTAssertFalse(log.isDue(key, usedPercent: 85, threshold: 80, reset: earlier))
        XCTAssertFalse(log.isDue(QuotaAlertLog.key(provider: "kimi", window: "weekly", threshold: 80),
                                 usedPercent: 85, threshold: 80, reset: nil))
        XCTAssertEqual(QuotaAlertLog(sent: log.sent), log)
    }
}
