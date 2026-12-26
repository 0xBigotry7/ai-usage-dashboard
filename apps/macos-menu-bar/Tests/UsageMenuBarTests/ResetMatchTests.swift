import Foundation
import XCTest
@testable import UsageMenuBar

final class ResetMatchTests: XCTestCase {
    private let start = parseISO8601("2026-12-25T22:49:12Z")!
    private let hour: TimeInterval = 3600

    private func notice(_ id: String = "first", provider: String = "codex", kind: ResetNotice.Kind = .full,
                        announced: Date? = nil, scheduled: Date? = nil, observed: Date? = nil,
                        expires: Date? = nil, provisional: Bool = false, conflict: Bool = false) -> ResetNotice {
        ResetNotice(id: id, provider: provider, kind: kind, announcedAt: announced, scheduled: scheduled,
                    observedAt: observed, expires: expires, provisional: provisional, link: nil,
                    sources: [], conflict: conflict)
    }

    private func event(_ seconds: TimeInterval, provider: String = "codex", window: String = "weekly",
                       kind: String = "refill") -> ResetEvent {
        let date = start.addingTimeInterval(seconds)
        let old = date.addingTimeInterval(2 * hour)
        let next = kind == "early" ? old.addingTimeInterval(hour) : old
        return ResetEvent(providerId: provider, windowId: window, kind: kind, observedAt: date.ISO8601Format(),
                          previousResetAt: old.ISO8601Format(), nextResetAt: next.ISO8601Format(),
                          beforeRemaining: 38, afterRemaining: 100)
    }

    func testNewAnnouncementDoesNotClaimPriorRecoveryEvenAfterDeadline() {
        let first = notice(observed: start)
        let deadline = parseISO8601("2026-12-27T00:00:00Z")!
        let second = notice("second", announced: parseISO8601("2026-12-25T22:49:48Z"),
                            scheduled: deadline, provisional: true)
        let events = [event(30 * 60 + 48)] // 23:20 UTC
        let notices = [second, first]
        for now in [start.addingTimeInterval(hour), deadline.addingTimeInterval(hour)] {
            XCTAssertEqual(ResetMatch.candidates(for: first, notices: notices, events: events, now: now).map(\.id),
                           events.map(\.id))
            XCTAssertTrue(ResetMatch.candidates(for: second, notices: notices, events: events, now: now).isEmpty)
        }
        let confirmed = notice("second", announced: second.announcedAt, scheduled: deadline, observed: deadline)
        let later = event(deadline.timeIntervalSince(start) + 60)
        let matches = ResetMatch.candidates(for: confirmed, notices: [first, confirmed], events: events + [later],
                                            now: deadline.addingTimeInterval(hour))
        XCTAssertEqual(matches.map(\.id), [later.id])
    }

    func testFirstRecoveryPerAccountAndWindowIsKept() {
        let round = notice(kind: .partial, observed: start)
        let primary = event(60)
        let work = event(120, provider: "codex--work", kind: "early")
        let short = event(180, provider: "codex--work", window: "five_hour")
        let events = [event(500), work, primary, short, event(90, provider: "claude"), event(110, provider: "codex2")]
        let matches = ResetMatch.candidates(for: round, notices: [round], events: events,
                                            now: start.addingTimeInterval(hour))
        XCTAssertEqual(matches.map(\.id), [short.id, work.id, primary.id])
    }

    func testGeminiOnlyMatchesAntigravity() {
        let round = notice(provider: "gemini", announced: start)
        let ag = event(100, provider: "antigravity--local", window: "ag_gemini_5h")
        let events = [event(60, provider: "gemini"), ag]
        XCTAssertEqual(ResetMatch.candidates(for: round, notices: [round], events: events,
                                              now: start.addingTimeInterval(hour)).map(\.id), [ag.id])
    }

    func testAmbiguousRecoveryDoesNotCountForEitherRound() {
        let first = notice(observed: start)
        let second = notice("second", observed: start.addingTimeInterval(60))
        let now = start.addingTimeInterval(hour)
        for round in [first, second] {
            XCTAssertTrue(ResetMatch.candidates(for: round, notices: [second, first],
                                                events: [event(120)], now: now).isEmpty)
        }
        let disputed = notice("disputed", observed: start.addingTimeInterval(60), conflict: true)
        XCTAssertTrue(ResetMatch.candidates(for: first, notices: [first, disputed],
                                            events: [event(120)], now: now).isEmpty)
    }

    func testExcludeExpiredManualConflictingAndSpeculativeNotices() {
        let now = start.addingTimeInterval(hour)
        for round in [notice(), notice(kind: .banked, observed: start), notice(kind: .boost, observed: start),
                      notice(observed: start, expires: now), notice(observed: start, conflict: true),
                      notice(announced: start, provisional: true), notice(scheduled: start)] {
            XCTAssertTrue(ResetMatch.candidates(for: round, notices: [round], events: [event(60)], now: now).isEmpty)
        }
        let old = notice(observed: start)
        XCTAssertTrue(ResetMatch.candidates(for: old, notices: [old], events: [event(60)],
                                            now: start.addingTimeInterval(31 * 86400)).isEmpty)
    }

    func testObservedTimeTakesPrecedenceAndBoundsLocalReadings() {
        let round = notice(announced: start.addingTimeInterval(-hour), scheduled: start.addingTimeInterval(hour),
                           observed: start)
        let invalid = [event(-60), event(60, kind: "scheduled"), event(12 * hour), event(14 * hour)]
        XCTAssertTrue(ResetMatch.candidates(for: round, notices: [round], events: invalid,
                                            now: start.addingTimeInterval(24 * hour)).isEmpty)
        XCTAssertTrue(ResetMatch.candidates(for: round, notices: [round], events: [event(60)], now: start).isEmpty)
        XCTAssertEqual(ResetMatch.candidates(for: round, notices: [round], events: [event(60)],
                                              now: start.addingTimeInterval(120)).count, 1)
    }

    func testApplyingClearsStaleRecoveriesAndIgnoresMalformedEventTimestamps() {
        var conflicting = notice("c", announced: start, scheduled: start.addingTimeInterval(2 * hour), conflict: true)
        conflicting.recoveredAccounts = ["codex"]
        let malformed = ResetEvent(providerId: "codex", windowId: "weekly", kind: "refill",
                                   observedAt: "not-a-timestamp", previousResetAt: "", nextResetAt: "",
                                   beforeRemaining: 10, afterRemaining: 100)
        let applied = ResetMatch.applying([malformed], to: [conflicting], now: start.addingTimeInterval(hour))
        XCTAssertTrue(applied[0].recoveredAccounts.isEmpty)
    }
}
