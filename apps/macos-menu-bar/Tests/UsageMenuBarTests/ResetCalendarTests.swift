import Foundation
import XCTest
@testable import UsageMenuBar

final class ResetCalendarTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1_767_225_600)

    func testMonthWithKnownStartDoesNotShowEstimate() throws {
        for days in [28.0, 29, 30, 31] {
            let duration = days * 86400
            var ring = GaugeRing(id: "monthly", source: "kimi", windowId: "monthly", scope: nil,
                                 caption: "", tag: "", long: "", durationSeconds: duration, usedPercent: 68,
                                 resetsAt: now.addingTimeInterval(duration/2).ISO8601Format(), resetDate: nil)
            ring.cycleStartAt = now.addingTimeInterval(-duration/2).ISO8601Format()
            let result = try XCTUnwrap(QuotaPace(ring: ring, now: now))
            XCTAssertEqual(result.timeRemaining, 0.5)
            XCTAssertEqual(result.deltaPoints, 18)
            XCTAssertFalse(result.approximate)
            ring.cycleStartAt = now.addingTimeInterval(60).ISO8601Format()
            XCTAssertNil(QuotaPace(ring: ring, now: now))
        }
    }

    private typealias Row = [String: Any]

    private func event(_ changes: Row = [:]) -> Row {
        let fields: Row = [
            "id": "codex-next", "provider": "codex", "kind": "full",
            "announcedAt": "2025-12-31T13:00:00Z", "scheduledAt": "2026-01-01T03:00:00.000Z",
            "provisional": true, "sourceUrl": "https://x.com/author/status/2",
            "sources": ["si", "codex"], "conflict": false
        ]
        return fields.merging(changes) { _, new in new }
    }

    private func forecast(_ changes: Row = [:]) -> Row {
        let fields: Row = [
            "provider": "codex", "asOf": "2025-12-31T23:55:00Z", "p24": 18, "p48": 32,
            "scope": "full_or_banked", "source": "codex", "lowConfidence": true, "samples": 10
        ]
        return fields.merging(changes) { _, new in new }
    }

    private func bulletin(_ changes: Row = [:]) throws -> Data {
        let fields: Row = [
            "version": 1, "generatedAt": "2026-01-01T00:00:00Z",
            "inputs": ["si": ["status": "ok"]], "events": [event()], "forecasts": [forecast()]
        ]
        return try JSONSerialization.data(withJSONObject: fields.merging(changes) { _, new in new })
    }

    func testWorkerKeepsScheduleSeparateFromObservationAndForecast() throws {
        let observed = event(["id": "ag", "provider": "gemini", "kind": "partial",
                              "scheduledAt": NSNull(), "observedAt": "2025-12-31T23:40:00Z",
                              "expiresAt": "2026-01-01T01:00:00Z", "provisional": false,
                              "sourceUrl": "https://antigravity.google/updates", "sources": ["si", "ai"]])
        let data = try bulletin(["events": [event(), observed]])
        let feed = try ResetNotice.decode(data, at: now)
        XCTAssertEqual(feed.date, now)
        XCTAssertFalse(feed.delayed)
        XCTAssertEqual(feed.notices.map(\.provider), ["codex", "gemini"])
        let plan = try XCTUnwrap(feed.notices.first)
        XCTAssertEqual(plan.scheduled, now.addingTimeInterval(10800))
        XCTAssertNil(plan.observedAt)
        XCTAssertTrue(plan.provisional)
        let ag = try XCTUnwrap(feed.notices.last)
        XCTAssertNil(ag.scheduled)
        XCTAssertEqual(ag.observedAt, now.addingTimeInterval(-1200))
        XCTAssertEqual(ag.expires, now.addingTimeInterval(3600))
        XCTAssertTrue(ag.matches("antigravity--remote"))
        XCTAssertFalse(ag.matches("gemini"))
        let estimate = try XCTUnwrap(feed.forecasts.first)
        XCTAssertEqual(estimate.asOf, now.addingTimeInterval(-300))
        XCTAssertEqual(estimate.scope, .full_or_banked)
        XCTAssertEqual(estimate.source, .codex)
        XCTAssertTrue(estimate.lowConfidence)
        XCTAssertEqual(estimate.samples, 10)
    }

    func testUnsafeOrUnknownSourcesAndInvalidEventTimesAreFiltered() throws {
        let links = ["http://x.com/post", "https://x.com.bad.test/post", "https://user@x.com/post",
                     "https://x.com:8123/post", "https://untrusted.test/post"]
        var bad: [Row] = links.map { ["sourceUrl": $0] }
        bad += [
            ["sourceUrl": NSNull()], ["sources": ["si", "unrecognized"]], ["sources": [String]()],
            ["provider": "unknown"], ["id": ""], ["announcedAt": NSNull()],
            ["announcedAt": "2025-12-01T00:00:00Z", "scheduledAt": NSNull()],
            ["announcedAt": "2026-01-01T00:05:01Z"],
            ["scheduledAt": "2025-12-31T12:59:59Z"], ["scheduledAt": "2026-02-01T00:00:00Z"],
            ["observedAt": "2025-12-31T12:59:59Z"], ["observedAt": "2026-01-01T00:00:01Z"],
            ["expiresAt": "2025-12-31T12:59:59Z"], ["id": "   "]
        ]
        let data = try bulletin(["events": bad.map(event)])
        let feed = try ResetNotice.decode(data, at: now)
        XCTAssertTrue(feed.notices.isEmpty)
        XCTAssertEqual(feed.forecasts.count, 1)
    }

    func testForecastRejectsOutOfRangeDecreasingAndStaleProbabilities() throws {
        let bad: [Row] = [
            ["p24": -1], ["p48": 101], ["p24": 40, "p48": 39], ["provider": "unknown"],
            ["asOf": "2025-12-31T11:59:59Z"], ["asOf": "2026-01-01T00:05:01Z"],
            ["samples": -1]
        ]
        let valid = forecast(["asOf": "2025-12-31T12:00:00Z", "p24": 0, "p48": 100])
        let data = try bulletin(["forecasts": bad.map(forecast) + [valid, forecast()]])
        let feed = try ResetNotice.decode(data, at: now)
        XCTAssertEqual(feed.forecasts.map(\.p24), [0])
        XCTAssertEqual(feed.forecasts.map(\.p48), [100])
        XCTAssertEqual(feed.notices.count, 1)
    }

    func testWorkerDeduplicatesByRoundAndPreservesConflictAndDelay() throws {
        let conflict = event(["id": "prior", "scheduledAt": NSNull(), "conflict": true,
                              "observedAt": "2025-12-31T23:00:00Z", "sources": ["si", "ai"]])
        let data = try bulletin([
            "inputs": ["si": ["status": "ok"], "ai": ["status": "stale"]],
            "events": [event(["sourceUrl": NSNull()]), event(), conflict, conflict]
        ])
        let feed = try ResetNotice.decode(data, at: now)
        XCTAssertTrue(feed.delayed)
        XCTAssertEqual(feed.notices.map(\.id), ["codex-next", "prior"])
        XCTAssertEqual(feed.notices.map(\.conflict), [false, true])
        XCTAssertEqual(feed.notices.last?.sources, ["si", "ai"])
    }

    func testWorkerRejectsExpiredFutureOrMalformedBulletins() throws {
        let data = try bulletin()
        XCTAssertEqual(try ResetNotice.decode(data, at: now.addingTimeInterval(1199)).date, now)
        XCTAssertThrowsError(try ResetNotice.decode(data, at: now.addingTimeInterval(1200)))
        XCTAssertEqual(try ResetNotice.decode(data, at: now.addingTimeInterval(-300)).date, now)
        XCTAssertThrowsError(try ResetNotice.decode(data, at: now.addingTimeInterval(-301)))
        XCTAssertThrowsError(try ResetNotice.decode(Data("{".utf8), at: now))
        let bad: [Row] = [
            ["version": 2], ["generatedAt": "invalid"], ["inputs": Row()],
            ["events": [event(["kind": "invalid"])]], ["forecasts": [forecast(["p24": "18%"])]],
            ["events": Array(repeating: event(), count: 31)],
            ["forecasts": Array(repeating: forecast(), count: 11)]
        ]
        for changes in bad {
            let invalid = try bulletin(changes)
            XCTAssertThrowsError(try ResetNotice.decode(invalid, at: now))
        }
    }

    func testDecodeValidatesSignalScoreWithinZeroToHundredRange() throws {
        let events: [Row] = [
            event(["id": "neg", "signalScore": -1]),
            event(["id": "over", "signalScore": 101]),
            event(["id": "zero", "signalScore": 0]),
            event(["id": "high", "signalScore": 94]),
            event(["id": "full", "signalScore": 100]),
        ]
        let feed = try ResetNotice.decode(try bulletin(["events": events]), at: now)
        XCTAssertEqual(feed.notices.map(\.id), ["neg", "over", "zero", "high", "full"])
        XCTAssertEqual(feed.notices.map(\.signalScore), [nil, nil, 0, 94, 100])
        XCTAssertEqual(feed.notices.map { $0.activeScore(now) }, [nil, nil, nil, 94, 100])
    }

    func testDecodeOfficialAnnouncementForecastBasisAndPromiseScore() throws {
        let promise = event(["id": "promise83", "sources": ["si", "ai", "codex"], "signalScore": 83])
        let boosted = forecast(["p24": 83, "p48": 83, "lowConfidence": false,
                                "basis": "official_announcement", "historicalP24": 18, "historicalP48": 33])
        let feed = try ResetNotice.decode(try bulletin(["events": [promise], "forecasts": [boosted]]), at: now)
        XCTAssertEqual(feed.notices.first?.activeScore(now), 83)
        XCTAssertEqual(feed.forecasts.first?.basis, .official_announcement)
        XCTAssertEqual(feed.forecasts.first?.p24, 83)
        XCTAssertEqual(feed.forecasts.first?.historicalP24, 18)
        XCTAssertEqual(feed.forecasts.first?.historicalP48, 33)
    }
}
