import Foundation
import XCTest
@testable import UsageMenuBar

final class CardLogicRegressionTests: XCTestCase {
    private let newYear = Date(timeIntervalSince1970: 1_767_225_600)

    func testAbsoluteTimesKeepFractionalSecondsAndOffsets() throws {
        for text in ["2026-01-01T00:00:00Z", "2026-01-01t00:00:00z",
                     "2026-01-01T08:00:00+08", "2026-01-01T08:00:00+0800",
                     "2026-01-01T05:45:00+05:45", "2025-12-31T20:30:00-03:30"] {
            XCTAssertEqual(UsageTimestamp.parse(text), newYear, text)
        }
        for length in 1...9 {
            let digits = "123456789".prefix(length)
            let stamp = try XCTUnwrap(UsageTimestamp.parse("2026-01-01T08:00:00.\(digits)+08:00"))
            let fraction = try XCTUnwrap(Double("0.\(digits)"))
            XCTAssertEqual(stamp.timeIntervalSince(newYear), fraction, accuracy: 0.000001)
        }
    }

    func testAbsoluteTimesRejectRolloversAndTrailingText() {
        for date in ["2026-02-29", "2100-02-29", "2026-04-31", "2026-00-05", "2026-01-00", "2026--01-01"] {
            XCTAssertNil(UsageTimestamp.localDate(date), date)
            XCTAssertNil(UsageTimestamp.parse(date + "T00:00:00Z"), date)
        }
        for time in ["24:00:00Z", "00:63:00Z", "00:00:60Z", "00:00:00.1234567890Z",
                     "00:00:00Zbad", "00:00:00", "00:00:00.Z", "00:00:00+08:60", "00:00:00+08:00X"] {
            XCTAssertNil(UsageTimestamp.parse("2026-01-01T" + time), time)
        }
        XCTAssertNotNil(UsageTimestamp.parse("2000-02-29T00:00:00Z"))
        XCTAssertNil(UsageTimestamp.parse("2026-01-01"))
        XCTAssertNil(UsageTimestamp.localDate("2026-wrong-01-01"))
    }

    func testLocalDaysUseTheUsersZoneThroughDaylightSaving() throws {
        let zone = try XCTUnwrap(TimeZone(identifier: "America/Los_Angeles"))
        func day(_ value: String) throws -> Date {
            try XCTUnwrap(UsageTimestamp.localDate(value, timeZone: zone))
        }
        let spring = try day("2026-03-09").timeIntervalSince(day("2026-03-08"))
        let fall = try day("2026-11-02").timeIntervalSince(day("2026-11-01"))
        XCTAssertEqual(spring, 23 * 3_600)
        XCTAssertEqual(fall, 25 * 3_600)
    }

    func testVerifiedCycleTakesPrecedenceOverNominalMonth() throws {
        for (start, end, days) in [
            ("2026-02-01", "2026-03-01", 28), ("2028-02-01", "2028-03-01", 29),
            ("2026-04-01", "2026-05-01", 30), ("2026-01-01", "2026-02-01", 31)
        ] {
            let span = Double(days) * 86_400
            var ring = GaugeRing(id: "monthly", source: "kimi--work", windowId: "monthly", scope: nil,
                                 caption: "", tag: "Mo", long: "", durationSeconds: span, usedPercent: 70,
                                 resetsAt: end + "T00:00:00Z", resetDate: nil,
                                 cycleStartAt: start + "T00:00:00Z", cycleSource: "provider")
            let beginning = try XCTUnwrap(UsageTimestamp.parse(ring.cycleStartAt))
            let halfway = beginning.addingTimeInterval(span / 2)
            let pace = try XCTUnwrap(QuotaPace(ring: ring, now: halfway))
            XCTAssertFalse(pace.approximate)
            XCTAssertEqual(pace.expectedPercent, 50)
            XCTAssertEqual(pace.deltaPoints, 20)
            XCTAssertNil(QuotaPace(ring: ring, now: beginning.addingTimeInterval(-1)))
            XCTAssertNil(QuotaPace(ring: ring, now: beginning.addingTimeInterval(span)))
            ring.cycleStartAt = start + "T01:00:00Z"
            XCTAssertNil(QuotaPace(ring: ring, now: halfway))
        }
    }

    func testConflictingDayAndTimeDoNotCreateAnExactPaceMarker() {
        let ring = GaugeRing(id: "weekly", source: "manual", windowId: "weekly", scope: nil, caption: "",
                             tag: "Wk", long: "", durationSeconds: 604_800, usedPercent: 30,
                             resetsAt: "2026-01-03T00:00:00Z", resetDate: "2026-01-06")
        XCTAssertNil(QuotaPace(ring: ring, now: newYear))
    }

    func testInvalidDurationsHaveNoShareEvenBeforeTheFirstReading() {
        for span in [Double.nan, .infinity, -1, 0] {
            XCTAssertNil(resetClock(resetsAt: nil, windowSeconds: span, now: newYear).share)
            let clock = resetClock(resetsAt: newYear.addingTimeInterval(180), windowSeconds: span, now: newYear)
            XCTAssertEqual(clock, ResetClock(share: nil, countdown: "3m"))
        }
    }

    func testRepeatedCardsNeverReplaceAnotherAccountsSavedPosition() {
        let stored = ["a--local", "hidden", "a--remote", "a--local"]
        let shown = ["a--remote", "a--remote", "a--local", "b", "b"]
        XCTAssertEqual(arranged(shown, by: []), ["a--remote", "a--local", "b"])
        XCTAssertEqual(arranged(shown, by: stored), ["a--local", "a--remote", "b"])
        let saved = KeptOrder.merging(shown, into: stored)
        XCTAssertEqual(saved, ["a--remote", "hidden", "a--local", "b"])
        XCTAssertEqual(KeptOrder.merging(shown, into: saved), saved)
        XCTAssertEqual(KeptOrder.decode(KeptOrder.encode(saved)), saved)
    }

    func testDragAfterAnAccountDisappearsKeepsSurvivingCardsInPlace() {
        let order = ["a", "b"]
        let landing = Landing(id: "a", to: 2)
        XCTAssertEqual(makingRoom(1, for: landing, in: order), 1)
        XCTAssertEqual(moved(order, from: 0, to: landing.to), order)
        XCTAssertEqual(rowIndex(at: .nan, firstHeight: 30, rowHeight: 18, count: 3), 0)
        XCTAssertEqual(rowIndex(at: .greatestFiniteMagnitude, firstHeight: 30, rowHeight: 18, count: 3), 2)
    }

    func testHistoryKeepsTheNewestActualTimePerAccountAndBucket() throws {
        let data = Data("""
        {"points":[
        {"providerId":"a--local","windowId":"weekly","usedPercent":70,"capturedAt":"2026-01-01T01:59:58Z"},
        {"providerId":"a--remote","windowId":"weekly","usedPercent":20,"capturedAt":"2026-01-01T09:59:58+08:00"},
        {"providerId":"a--local","windowId":"weekly","usedPercent":0,"capturedAt":"2026-01-01T02:00:00.000Z"},
        {"providerId":"a--local","windowId":"weekly","usedPercent":10,"capturedAt":"2026-01-01T01:00:00Z"},
        {"providerId":"a--remote","windowId":"weekly","usedPercent":"bad","capturedAt":"2026-01-01T02:00:00Z"},
        {"providerId":"a--local","windowId":"weekly","usedPercent":10,"capturedAt":"2026-02-30T01:00:00Z"}
        ]}
        """.utf8)
        let lines = try UsageHistory.decode(data, bucket: 7_200)
        let local = try XCTUnwrap(lines[UsageHistory.key("a--local", "weekly")])
        let remote = try XCTUnwrap(lines[UsageHistory.key("a--remote", "weekly")])
        XCTAssertEqual(local.map(\.left), [30, 100])
        XCTAssertEqual(remote.map(\.left), [80])
        XCTAssertEqual(local.map(\.date), [newYear.addingTimeInterval(7_198), newYear.addingTimeInterval(7_200)])
        XCTAssertEqual(remote.first?.date, local.first?.date)
    }

    func testNoHistoryDiffersFromACompletelyUnreadableResponse() throws {
        let empty = Data(#"{"points":[]}"#.utf8)
        let broken = Data(#"{"points":[{},null]}"#.utf8)
        let lines = try UsageHistory.decode(empty, bucket: 300)
        XCTAssertTrue(lines.isEmpty)
        XCTAssertThrowsError(try UsageHistory.decode(broken, bucket: 300))
        XCTAssertThrowsError(try UsageHistory.decode(empty, bucket: 0))
    }

    @MainActor
    func testFailedRangeChangeCanRetryBeforePreviousCacheExpires() async {
        actor Replies {
            private(set) var count = 0
            func read(_ request: URLRequest) throws -> (Data, URLResponse) {
                count += 1
                let body = #"{"points":[{"providerId":"p","windowId":"weekly","usedPercent":30,"capturedAt":"2026-01-01T01:59:58Z"}]}"#
                let url = try XCTUnwrap(request.url)
                let response = try XCTUnwrap(HTTPURLResponse(url: url, statusCode: count == 2 ? 503 : 200,
                                                            httpVersion: nil, headerFields: nil))
                return (Data(body.utf8), response)
            }
        }
        let replies = Replies()
        let history = UsageHistory(fetch: { try await replies.read($0) })
        await history.load(.day, demo: [])
        await history.load(.week, demo: [])
        XCTAssertTrue(history.failed)
        XCTAssertTrue(history.points("p", "weekly").isEmpty)
        await history.load(.week, demo: [])
        XCTAssertFalse(history.failed)
        XCTAssertEqual(history.points("p", "weekly").map(\.left), [70])
        await history.load(.week, demo: [])
        let count = await replies.count
        XCTAssertEqual(count, 3)
    }

    func testAxisSpacingUsesActualGapsAcrossClockChanges() {
        let ticks = [0, 25, 49, 73, 97].map { newYear.addingTimeInterval(Double($0) * 3_600) }
        let shown = axisTicks(ticks, from: newYear, to: newYear.addingTimeInterval(122 * 3_600),
                              plotWidth: 122, labelWidth: 24.5)
        XCTAssertEqual(shown, [ticks[0], ticks[2], ticks[4]])
    }

    @MainActor
    func testCollectorRefreshDoesNotReplaceANewerSelectionWithAFailedRange() async {
        let (events, started) = AsyncStream<Void>.makeStream()
        let (resume, release) = AsyncStream<Void>.makeStream()
        let history = UsageHistory(fetch: { request in
            let url = try XCTUnwrap(request.url)
            let week = url.query == "hours=168"
            if week {
                started.yield(())
                for await _ in resume { break }
            }
            let response = try XCTUnwrap(HTTPURLResponse(url: url, statusCode: week ? 200 : 503,
                                                        httpVersion: nil, headerFields: nil))
            return (Data(#"{"points":[]}"#.utf8), response)
        })
        await history.load(.day, demo: [])
        XCTAssertTrue(history.failed)
        let switching = Task { await history.load(.week, demo: []) }
        for await _ in events { break }
        // Simulate the collector's next update while the new request is in flight.
        if history.failed, let retry = history.range { await history.load(retry, demo: []) }
        release.yield(())
        await switching.value
        XCTAssertEqual(history.range, .week)
        XCTAssertFalse(history.failed)
        XCTAssertFalse(history.isReading(.week))
    }

    func testNonFiniteValuesNeverTrapFormattersOrPaceCalculations() {
        for bad in [Double.nan, .infinity, -.infinity] {
            XCTAssertEqual(formatPercent(bad), "—")
            XCTAssertEqual(formatTokens(bad), "—")
            XCTAssertEqual(formatCompactNumber(bad), "—")
            let window = UsageWindow(id: "weekly", label: "Weekly", durationSeconds: 604_800, usedPercent: bad,
                                     used: nil, limit: nil, remaining: nil,
                                     resetsAt: newYear.addingTimeInterval(302_400).ISO8601Format(), resetDate: nil)
            XCTAssertNil(window.remainingPercent)
            XCTAssertNil(paceForWindow(window, now: newYear))
            var alerts = QuotaAlertLog()
            XCTAssertFalse(alerts.isDue("p:w:80", usedPercent: bad, threshold: 80, reset: nil))
        }
        let infiniteDuration = UsageWindow(id: "weekly", label: "Weekly", durationSeconds: .infinity, usedPercent: 50,
                                           used: nil, limit: nil, remaining: nil,
                                           resetsAt: newYear.addingTimeInterval(302_400).ISO8601Format(), resetDate: nil)
        XCTAssertNil(paceForWindow(infiniteDuration, now: newYear))
    }

    func testEmptyAccountAliasDoesNotLeaveDanglingSeparatorAndInvalidLinksAndPidsAreSafe() throws {
        let json = Data("""
        {"id":"codex--work","name":"Codex #2","sourceName":"Codex","shortName":"CX","accent":"#7864ff",
         "accountNumber":2,"accountAlias":"","state":"ready","windows":[]}
        """.utf8)
        let provider = try JSONDecoder().decode(UsageProvider.self, from: json)
        XCTAssertEqual(provider.nameBesideMark, "Codex")

        // Deep pool paths are not treated as valid pool IDs.
        XCTAssertEqual(AppLink(try XCTUnwrap(URL(string: "aiusage-dashboard://pool/foo/bar"))), .dashboard)
        XCTAssertFalse(AudioActivity.isRunning(.input, pid: 0))
        XCTAssertFalse(AudioActivity.isRunning(.output, pid: -1))
    }

    func testTinyHistoryBucketOverflowDoesNotCollapseIntoInfiniteSlot() throws {
        let data = Data("""
        {"points":[{"providerId":"codex","windowId":"weekly","usedPercent":25,"capturedAt":"2026-01-01T00:00:00Z"}]}
        """.utf8)
        let lines = try UsageHistory.decode(data, bucket: 1e-320)
        XCTAssertTrue(lines.isEmpty)
    }
}
