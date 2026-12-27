import Foundation
import XCTest
@testable import UsageMenuBar

// Answers the history reads in place of a collector: each range after a wait of
// its own, with one reading that says which range it was asked for.
private final class SlowHistory: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var waits: [String: TimeInterval] = [:]
    nonisolated(unsafe) static var failing = false

    override class func canInit(with request: URLRequest) -> Bool { request.url?.path == "/api/history" }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
        let hours = request.url?.query?.replacingOccurrences(of: "hours=", with: "") ?? ""
        let status = Self.failing ? 500 : 200
        DispatchQueue.global().asyncAfter(deadline: .now() + (Self.waits[hours] ?? 0)) { [self] in
            let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!
            let body = #"{"points":[{"providerId":"p","windowId":"\#(hours)","usedPercent":10,"capturedAt":"2030-01-01T00:00:00Z"}]}"#
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: Data(body.utf8))
            client?.urlProtocolDidFinishLoading(self)
        }
    }
}

@MainActor
final class UsageHistoryTests: XCTestCase {
    override func setUp() async throws {
        SlowHistory.waits = [:]
        SlowHistory.failing = false
        URLProtocol.registerClass(SlowHistory.self)
    }

    override func tearDown() async throws { URLProtocol.unregisterClass(SlowHistory.self) }

    func testASlowAnswerForAnEarlierRangeDoesNotReplaceTheOneAskedForLast() async {
        SlowHistory.waits = ["168": 0.3]
        let history = UsageHistory()
        let earlier = Task { await history.load(.week, demo: []) }
        try? await Task.sleep(for: .milliseconds(50))
        await history.load(.day, demo: [])
        await earlier.value
        XCTAssertEqual(history.range, .day)
        XCTAssertEqual(history.points("p", "24").count, 1)
        XCTAssertTrue(history.points("p", "168").isEmpty)
    }

    // Back to a range that is still fresh: nothing is sent for it, and the
    // answer to the other range is on its way.
    func testGoingBackToARangeStillHeldIsAlsoTheLastOneAskedFor() async {
        SlowHistory.waits = ["168": 0.3]
        let history = UsageHistory()
        await history.load(.day, demo: [])
        let other = Task { await history.load(.week, demo: []) }
        try? await Task.sleep(for: .milliseconds(50))
        await history.load(.day, demo: [])
        await other.value
        XCTAssertEqual(history.range, .day)
        XCTAssertEqual(history.points("p", "24").count, 1)
        XCTAssertTrue(history.points("p", "168").isEmpty)
    }

    func testAReadGivenUpIsNotAFailedRead() async {
        SlowHistory.waits = ["168": 0.3]
        let history = UsageHistory()
        await history.load(.day, demo: [])
        let given = Task { await history.load(.week, demo: []) }
        try? await Task.sleep(for: .milliseconds(50))
        given.cancel()
        await given.value
        XCTAssertFalse(history.failed)
        XCTAssertEqual(history.points("p", "24").count, 1)

        SlowHistory.failing = true
        await history.load(.week, demo: [])
        XCTAssertTrue(history.failed)
    }

    func testTheDateAxisKeepsOnlyTheLabelsItHasRoomFor() {
        let day = 86_400.0
        let start = Date(timeIntervalSince1970: 1_800_000_000), end = start.addingTimeInterval(7 * day)
        let midnights = (0...7).map { start.addingTimeInterval(Double($0) * day) }
        // 700 points for seven days: 100 a day, and a label needs 60.
        let wide = axisTicks(midnights, from: start, to: end, plotWidth: 700, labelWidth: 60)
        XCTAssertEqual(wide, Array(midnights[0...6]))
        // 210 points: 30 a day, so every second midnight, and none whose label
        // would run past the end.
        let narrow = axisTicks(midnights, from: start, to: end, plotWidth: 210, labelWidth: 60)
        XCTAssertEqual(narrow, [midnights[1], midnights[3], midnights[5]])
        XCTAssertEqual(axisTicks(midnights, from: start, to: end, plotWidth: 0, labelWidth: 60), [])
    }

    func testExtendedHistoryRangesCoverAllSixSpansAndAllTimeQuery() {
        XCTAssertEqual(HistoryRange.allCases, [.day, .week, .month, .quarter, .year, .all])
        XCTAssertEqual(HistoryRange.day.queryValue, "24")
        XCTAssertEqual(HistoryRange.week.queryValue, "168")
        XCTAssertEqual(HistoryRange.month.queryValue, "720")
        XCTAssertEqual(HistoryRange.quarter.queryValue, "2160")
        XCTAssertEqual(HistoryRange.year.queryValue, "8760")
        XCTAssertEqual(HistoryRange.all.queryValue, "all")
        XCTAssertEqual(HistoryRange.stored("quarter"), .quarter)
        XCTAssertEqual(HistoryRange.stored("year"), .year)
        XCTAssertEqual(HistoryRange.stored("all"), .all)
        XCTAssertEqual(HistoryRange.stored("bogus"), .week)
        // Every range's gap stays strictly under the 48h sleep-bridge ceiling.
        for range in HistoryRange.allCases {
            XCTAssertLessThan(range.gap, historySleepBridgeLimit, range.rawValue)
            XCTAssertGreaterThan(range.bucket, 0, range.rawValue)
        }
    }

    func testAllTimeRangeFallsBackToNumericHoursOnOlderCollector() async {
        let requests = LockedBox<[String]>([])
        let history = UsageHistory(fetch: { request in
            let query = request.url?.query ?? ""
            requests.mutate { $0.append(query) }
            let status = query == "hours=all" ? 400 : 200
            let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!
            let body = #"{"points":[{"providerId":"claude","windowId":"weekly","usedPercent":25,"capturedAt":"2026-12-20T12:00:00Z"}]}"#
            return (Data(body.utf8), response)
        })
        await history.load(.all, demo: [])
        XCTAssertFalse(history.failed)
        XCTAssertEqual(history.range, .all)
        XCTAssertEqual(requests.value, ["hours=all", "hours=8760"])
        XCTAssertEqual(history.points("claude", "weekly").map(\.left), [75])
    }

    func testAllTimeDomainStartFramesAvailableHistory() {
        let end = Date(timeIntervalSince1970: 1_800_000_000)
        let tenDaysAgo = end.addingTimeInterval(-10 * 86_400)
        let series = [
            HistorySeries(id: "claude/weekly", label: "Weekly", color: .orange, level: 0, points: [
                HistoryPoint(date: tenDaysAgo, left: 95),
                HistoryPoint(date: end.addingTimeInterval(-3_600), left: 60),
            ]),
        ]
        XCTAssertEqual(historyDomainStart(range: .all, series: series, end: end), tenDaysAgo)
        // Empty series falls back to 30 days rather than an empty domain.
        XCTAssertEqual(historyDomainStart(range: .all, series: [], end: end), end.addingTimeInterval(-30 * 86_400))
    }

    func testSleepGapCreatesSoftBridgeWithoutResetAndSkipsLongAbsences() {
        let base = Date(timeIntervalSince1970: 1_800_000_000)
        let line = HistorySeries(id: "codex/weekly", label: "Weekly", color: .purple, level: 0, points: [
            HistoryPoint(date: base, left: 82),
            HistoryPoint(date: base.addingTimeInterval(1_800), left: 78),
            // 8-hour overnight Mac sleep (> 3h week gap, <= 48h bridge limit), slight drop -> soft bridge.
            HistoryPoint(date: base.addingTimeInterval(1_800 + 8 * 3_600), left: 76),
            HistoryPoint(date: base.addingTimeInterval(3_600 + 8 * 3_600), left: 70),
            // 60-hour absence (> 48h) -> split, NO bridge.
            HistoryPoint(date: base.addingTimeInterval(3_600 + 68 * 3_600), left: 65),
        ])
        let plot = historyPlotGeometry(series: [line], range: .week, start: base)
        XCTAssertEqual(plot.segments.count, 3)
        // Area stays unified across the 8h sleep bridge, splitting only at the >48h absence.
        XCTAssertEqual(plot.areaRuns.count, 2)
        XCTAssertEqual(plot.bridges.count, 1)
        XCTAssertEqual(plot.bridges.first?.from.left, 78)
        XCTAssertEqual(plot.bridges.first?.to.left, 76)
        XCTAssertTrue(plot.resets.isEmpty)
    }

    func testQuotaResetSplitsSegmentRecordsMarkerAndNeverDrawsSleepBridge() {
        let base = Date(timeIntervalSince1970: 1_800_000_000)
        let line = HistorySeries(id: "claude/5h", label: "5-hour", color: .orange, level: 0, points: [
            HistoryPoint(date: base, left: 40),
            HistoryPoint(date: base.addingTimeInterval(600), left: 18),
            // Adjacent quota reset (+82% jump) -> splits segment + adjacent reset marker.
            HistoryPoint(date: base.addingTimeInterval(1_200), left: 100),
            HistoryPoint(date: base.addingTimeInterval(1_800), left: 92),
            // Reset across an overnight 6-hour gap (+20% jump) -> reset marker, NOT a sleep bridge.
            HistoryPoint(date: base.addingTimeInterval(1_800 + 6 * 3_600), left: 99),
            HistoryPoint(date: base.addingTimeInterval(2_400 + 6 * 3_600), left: 80),
            HistoryPoint(date: base.addingTimeInterval(2_400 + 12 * 3_600), left: 100),
        ])
        let plot = historyPlotGeometry(series: [line], range: .week, start: base)
        XCTAssertEqual(plot.resets.count, 2)
        XCTAssertEqual(plot.resets[0].point.left, 100)
        XCTAssertTrue(plot.resets[0].isAdjacent)
        XCTAssertEqual(plot.resets[1].point.left, 100)
        XCTAssertFalse(plot.resets[1].isAdjacent)
        // The 6h gap from 92 -> 99 is only +7% (< 15%), so it stays a sleep bridge; the +20% jump is a reset.
        XCTAssertEqual(plot.bridges.count, 1)
        XCTAssertEqual(plot.bridges.first?.from.left, 92)
        XCTAssertEqual(plot.bridges.first?.to.left, 99)

        let summary = historyRangeSummary(series: [line], range: .week, start: base)
        XCTAssertEqual(summary, HistoryRangeSummary(minLeft: 18, maxLeft: 100, resetCount: 2))
    }

    func testHistoryCycleBandsAlternateShadingAcrossPrimaryResetsOnly() {
        let start = Date(timeIntervalSince1970: 1_800_000_000)
        let end = start.addingTimeInterval(7 * 86_400)
        let primary = HistorySeries(id: "claude/weekly", label: "Weekly", color: .orange, level: 0, points: [])
        let secondary = HistorySeries(id: "claude/5h", label: "5-hour", color: .orange, level: 1, points: [])

        func marker(_ series: HistorySeries, offset: TimeInterval, jump: Double = 62) -> HistoryResetMarker {
            let at = start.addingTimeInterval(offset)
            return HistoryResetMarker(
                id: "\(series.id)#\(Int(offset))",
                series: series,
                previous: HistoryPoint(date: at.addingTimeInterval(-300), left: max(0, 100 - jump)),
                point: HistoryPoint(date: at, left: 100),
                jump: jump,
                isAdjacent: true
            )
        }

        // No resets -> no cycle bands.
        XCTAssertTrue(historyCycleBands(resets: [], start: start, end: end, primaryOnly: true).isEmpty)

        // Secondary-only resets stay hidden in multi-series view, but appear when isolated.
        let secondaryReset = [marker(secondary, offset: 2 * 86_400)]
        XCTAssertTrue(historyCycleBands(resets: secondaryReset, start: start, end: end, primaryOnly: true).isEmpty)
        let isolated = historyCycleBands(resets: secondaryReset, start: start, end: end, primaryOnly: false)
        XCTAssertEqual(isolated.map(\.shaded), [true, false])

        // 1 primary reset -> prior cycle shaded, current cycle clean.
        let oneReset = [marker(primary, offset: 3 * 86_400)]
        let twoCycles = historyCycleBands(resets: oneReset, start: start, end: end, primaryOnly: true)
        XCTAssertEqual(twoCycles.count, 2)
        XCTAssertEqual(twoCycles.map(\.shaded), [true, false])
        XCTAssertEqual(twoCycles[0].start, start)
        XCTAssertEqual(twoCycles[0].end, start.addingTimeInterval(3 * 86_400))
        XCTAssertEqual(twoCycles[1].start, start.addingTimeInterval(3 * 86_400))
        XCTAssertEqual(twoCycles[1].end, end)

        // 2 primary resets (plus a simultaneous pool reset within 60s and out-of-range reset)
        // -> 3 alternating cycles with the active cycle unshaded.
        let twoResets = [
            marker(primary, offset: 0), // at domain start: ignored
            marker(primary, offset: 2 * 86_400),
            marker(primary, offset: 2 * 86_400 + 30), // within 60s: collapsed
            marker(primary, offset: 5 * 86_400),
            marker(secondary, offset: 4 * 86_400), // secondary: ignored when primaryOnly
        ]
        let threeCycles = historyCycleBands(resets: twoResets, start: start, end: end, primaryOnly: true)
        XCTAssertEqual(threeCycles.count, 3)
        XCTAssertEqual(threeCycles.map(\.shaded), [false, true, false])
    }

    func testHistoryNearbyResetMatchesClosestMarkerForSameSeriesWithinHoverReach() {
        let base = Date(timeIntervalSince1970: 1_800_000_000)
        let claude = HistorySeries(id: "claude/weekly", label: "Weekly", color: .orange, level: 0, points: [])
        let codex = HistorySeries(id: "codex/weekly", label: "Weekly", color: .purple, level: 0, points: [])
        let r1 = HistoryResetMarker(
            id: "claude#1",
            series: claude,
            previous: HistoryPoint(date: base.addingTimeInterval(3_300), left: 38),
            point: HistoryPoint(date: base.addingTimeInterval(3_600), left: 100),
            jump: 62,
            isAdjacent: true
        )
        let r2 = HistoryResetMarker(
            id: "claude#2",
            series: claude,
            previous: HistoryPoint(date: base.addingTimeInterval(200_000), left: 20),
            point: HistoryPoint(date: base.addingTimeInterval(200_300), left: 100),
            jump: 80,
            isAdjacent: true
        )
        let other = HistoryResetMarker(
            id: "codex#1",
            series: codex,
            previous: HistoryPoint(date: base.addingTimeInterval(3_500), left: 10),
            point: HistoryPoint(date: base.addingTimeInterval(3_600), left: 100),
            jump: 90,
            isAdjacent: true
        )

        let weekReach = historyResetHoverReach(range: .week, span: 7 * 86_400)
        XCTAssertGreaterThanOrEqual(weekReach, HistoryRange.week.reach)

        // Hovering near r1 matches r1 for claude, not codex's marker.
        let hit = historyNearbyReset(
            for: "claude/weekly",
            at: base.addingTimeInterval(4_800),
            resets: [r1, r2, other],
            reach: weekReach
        )
        XCTAssertEqual(hit?.id, "claude#1")
        XCTAssertEqual(hit?.jump, 62)

        // Far away from both resets -> nil.
        XCTAssertNil(
            historyNearbyReset(
                for: "claude/weekly",
                at: base.addingTimeInterval(100_000),
                resets: [r1, r2, other],
                reach: weekReach
            )
        )

        // Unmatched series never inherits another series's reset.
        XCTAssertNil(
            historyNearbyReset(
                for: "kimi/weekly",
                at: base.addingTimeInterval(3_600),
                resets: [r1, r2, other],
                reach: weekReach
            )
        )
    }
}

private final class LockedBox<Value>: @unchecked Sendable {
    private let lock = NSLock()
    private var storage: Value
    init(_ value: Value) { storage = value }
    var value: Value { lock.withLock { storage } }
    func mutate(_ body: (inout Value) -> Void) { lock.withLock { body(&storage) } }
}
