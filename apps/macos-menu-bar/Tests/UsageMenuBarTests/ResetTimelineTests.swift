import Foundation
import XCTest
@testable import UsageMenuBar

final class ResetTimelineTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1_767_225_600)
    private func account(_ id: String, _ number: Int) throws -> UsageProvider {
        let data = Data("""
        {"id":"\(id)","name":"Codex","sourceName":"Codex","shortName":"CX","accent":"#7864ff","accountNumber":\(number),
         "state":"ready","windows":[{"id":"weekly","label":"Week"},{"id":"five_hour","label":"Session"},{"id":"monthly","label":"Month"}]}
        """.utf8)
        return try JSONDecoder().decode(UsageProvider.self, from: data)
    }

    func testWeeklyZoomDoesNotMixMetersOrCombineAccounts() throws {
        let providers = try [account("codex", 1), account("codex--work", 2)]
        let items = providers.flatMap { provider in
            provider.windows.map { w in
                UpcomingReset(provider: provider, window: w, date: now.addingTimeInterval(
                    w.id == "weekly" && provider.accountNumber == 2 ? 172800 : 7200))
            }
        }
        let notice = ResetNotice(id: "post", provider: "codex", kind: .full, announcedAt: now,
            scheduled: now.addingTimeInterval(3600), observedAt: nil, expires: nil, provisional: true,
            link: nil, sources: ["si","codex"], conflict: false, signalScore: 93)
        func points(_ period: ResetPeriod) -> [ResetPoint] {
            ResetPoint.schedule(items, [notice], providers: providers, now: now, period: period)
        }
        let weekly = points(.week)
        XCTAssertEqual(weekly.map(\.id), ["post","codex/weekly","codex--work/weekly"])
        XCTAssertEqual(weekly.first?.title, "Codex")
        XCTAssertNotEqual(weekly[1].title, weekly[2].title)
        XCTAssertEqual(points(.day).map(\.id), ["post","codex/weekly"])
        XCTAssertEqual(Set(points(.month).map(\.id)), ["codex/monthly", "codex--work/monthly"])
        XCTAssertEqual(Set(points(.session).map(\.id)), ["codex/five_hour", "codex--work/five_hour"])
    }

    func testOnlyFutureRenewalsWithinHorizonAppear() throws {
        let provider = try account("codex", 1)
        let items = [-1,0,604800,604801].map {
            UpcomingReset(provider: provider, window: provider.windows[0], date: now.addingTimeInterval(Double($0)))
        }
        let result = ResetPoint.schedule(items, [], providers: [provider], now: now, period: .week)
        XCTAssertEqual(result.map(\.date), [now.addingTimeInterval(604800)])
        XCTAssertEqual(ResetPoint.schedule(items, [], providers: [provider], now: now, period: .day).count, 0)
    }

    // Claude's figures are as old as its last use in a terminal. Overview names
    // its weekly reset all the same, and so does this page.
    func testAnOldReadingCountsUntilItsReset() throws {
        func plan(_ id: String, readAgo: TimeInterval, resetIn: TimeInterval, state: String = "ready") throws -> UsageProvider {
            let data = Data("""
            {"id":"\(id)","name":"\(id)","shortName":"PL","accent":"#7864ff","state":"\(state)",
             "updatedAt":"\(now.addingTimeInterval(-readAgo).formatted(.iso8601))",
             "windows":[{"id":"weekly","label":"Week","usedPercent":41,"resetsAt":"\(now.addingTimeInterval(resetIn).formatted(.iso8601))"}]}
            """.utf8)
            return try JSONDecoder().decode(UsageProvider.self, from: data)
        }
        let old = try plan("claude", readAgo: 4 * 3600, resetIn: 86_400)
        XCTAssertTrue(old.isDegraded(at: now))
        let plans = try [plan("codex", readAgo: 60, resetIn: 2 * 86_400), old, plan("kimi", readAgo: 4 * 3600, resetIn: -60),
                         plan("grok", readAgo: 60, resetIn: 3600, state: "auth_error"), plan("zai", readAgo: 60, resetIn: 3600, state: "error")]
        XCTAssertEqual(UpcomingReset.all(of: plans, at: now).map(\.id), ["claude/weekly", "codex/weekly"])
    }

    func testExpiredPublicNoticeIsExcludedFromTimeline() throws {
        let provider = try account("codex", 1)
        let expired = ResetNotice(id: "expired-post", provider: "codex", kind: .full,
                                  announcedAt: now.addingTimeInterval(-3600),
                                  scheduled: now.addingTimeInterval(7200),
                                  observedAt: nil,
                                  expires: now.addingTimeInterval(-1),
                                  provisional: true, link: nil, sources: ["si", "codex"],
                                  conflict: false, signalScore: 95)
        XCTAssertTrue(ResetPoint.schedule([], [expired], providers: [provider], now: now, period: .week).isEmpty)
    }
}
