import Foundation
import XCTest
@testable import UsageMenuBar

final class QuotaPaceTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1_767_225_600) // 2026-01-01 00:00 UTC

    private func ring(_ seconds: Double?, used: Double, reset: String?, day: String? = nil) -> GaugeRing {
        GaugeRing(id: "x", source: "test", windowId: "x", scope: nil, caption: "", tag: "", long: "",
                  durationSeconds: seconds, usedPercent: used, resetsAt: reset, resetDate: day)
    }

    func testPaceBelongsToEachRingAndMovesWithTime() throws {
        let week = ring(604_800, used: 66, reset: "2026-01-04T12:00:00.000Z")
        let session = ring(18_000, used: 22, reset: "2026-01-01T11:00:00+08:00")
        let weekly = try XCTUnwrap(QuotaPace(ring: week, now: now))
        let short = try XCTUnwrap(QuotaPace(ring: session, now: now))
        XCTAssertEqual(weekly.timeRemaining, 0.5)
        XCTAssertEqual(weekly.deltaPoints, 16)
        XCTAssertEqual(short.expectedPercent, 60)
        XCTAssertEqual(short.deltaPoints, -18)
        XCTAssertFalse(short.approximate)
        XCTAssertEqual(QuotaPace(ring: session, now: now.addingTimeInterval(3_600))?.timeRemaining, 0.4)
    }

    func testRoundedLabelsAgreeEvenAtHalfPoints() {
        let session = ring(18_000, used: 50.5, reset: "2026-01-01T02:30:00Z")
        XCTAssertEqual(QuotaPace(ring: session, now: now)?.deltaPoints, 0)
    }

    func testNominalMonthIsMarkedApproximateAndCapped() throws {
        let month = ring(2_592_000, used: 58, reset: "2026-01-10T00:00:00Z")
        let result = try XCTUnwrap(QuotaPace(ring: month, now: now))
        XCTAssertTrue(result.approximate)
        XCTAssertEqual(result.timeRemaining, 0.3)
        XCTAssertEqual(result.deltaPoints, -12)
        let justStarted = ring(2_592_000, used: 0, reset: "2026-02-01T00:00:00Z")
        XCTAssertEqual(QuotaPace(ring: justStarted, now: now)?.timeRemaining, 1)
    }

    func testNoPointOutsideAValidCycle() {
        let next = "2026-01-01T03:00:00Z"
        for invalid in [
            ring(nil, used: 30, reset: next),
            ring(0, used: 30, reset: next),
            ring(.infinity, used: 30, reset: next),
            ring(18_000, used: .nan, reset: next),
            ring(18_000, used: 30, reset: nil),
            ring(604_800, used: 30, reset: nil, day: "2026-01-03"),
            ring(604_800, used: 30, reset: "bad timestamp"),
            ring(18_000, used: 30, reset: "2026-01-01T00:00:00Z"),
            ring(18_000, used: 30, reset: "2025-12-31T23:59:59Z"),
            ring(18_000, used: 30, reset: "2026-01-01T05:00:01Z")
        ] {
            XCTAssertNil(QuotaPace(ring: invalid, now: now))
        }
    }

    func testBillingCaptionRejectsNonFiniteOrMismatchedDurations() {
        var infinite = ring(.infinity, used: 20, reset: "2026-02-01T00:00:00Z")
        infinite.cycleStartAt = "2026-01-01T00:00:00Z"
        XCTAssertNil(infinite.billingCaption)

        var mismatched = ring(28 * 86_400, used: 20, reset: "2026-02-01T00:00:00Z")
        mismatched.cycleStartAt = "2026-01-01T00:00:00Z"
        XCTAssertNil(mismatched.billingCaption)
    }
}
