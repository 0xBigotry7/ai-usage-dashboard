import Foundation
import XCTest
@testable import UsageMenuBar

@MainActor
final class ResetAnnouncementAlertsTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1_767_225_600) // 2026-01-01 00:00 UTC

    private func makeProvider(
        id: String = "codex",
        state: String = "ready",
        weeklyUsed: Double = 66,
        weeklyResetsIn: TimeInterval = 4 * 86_400
    ) throws -> UsageProvider {
        let resetsAt = now.addingTimeInterval(weeklyResetsIn).ISO8601Format()
        let updatedAt = now.ISO8601Format()
        let json = """
        {
          "id": "\(id)",
          "name": "OpenAI Codex",
          "sourceName": "Codex",
          "shortName": "CX",
          "accent": "#7864ff",
          "state": "\(state)",
          "updatedAt": "\(updatedAt)",
          "windows": [
            {
              "id": "weekly",
              "label": "Weekly",
              "usedPercent": \(weeklyUsed),
              "resetsAt": "\(resetsAt)",
              "durationSeconds": 604800
            }
          ]
        }
        """
        return try JSONDecoder().decode(UsageProvider.self, from: Data(json.utf8))
    }

    private func makeNotice(
        id: String = "codex:x:2136995950824673692",
        provider: String = "codex",
        score: Int? = 83,
        deadlineOffset: TimeInterval? = 14 * 3600,
        observedOffset: TimeInterval? = nil,
        conflict: Bool = false,
        sources: [String] = ["si", "ai", "codex"]
    ) -> ResetNotice {
        ResetNotice(
            id: id,
            provider: provider,
            kind: .full,
            announcedAt: now.addingTimeInterval(-3600),
            scheduled: deadlineOffset.map(now.addingTimeInterval),
            observedAt: observedOffset.map(now.addingTimeInterval),
            expires: nil,
            provisional: true,
            link: URL(string: "https://x.com/thsottiaux/status/2136995950824673692"),
            sources: sources,
            conflict: conflict,
            signalScore: score
        )
    }

    private func isolatedDefaults() -> UserDefaults {
        let suite = "ResetAnnouncementAlertsTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defaults.removePersistentDomain(forName: suite)
        return defaults
    }

    func testEligibleNoticeRequiresConnectedReadyPlanAndHighConfidenceScore() throws {
        let codex = try makeProvider(id: "codex", weeklyUsed: 66)
        let claude = try makeProvider(id: "claude", weeklyUsed: 50)
        let degraded = try makeProvider(id: "codex", state: "error", weeklyUsed: 66)
        let official = makeNotice(score: 83)
        let lowScore = makeNotice(id: "low", score: 79)
        let pastDeadline = makeNotice(id: "past", deadlineOffset: -60)
        let conflicted = makeNotice(id: "conflict", conflict: true)
        let observed = makeNotice(id: "obs", observedOffset: -60)

        // Only connected ready codex matches the official promise.
        XCTAssertEqual(
            ResetAnnouncementAlertPolicy.eligibleNotices(
                from: [lowScore, pastDeadline, conflicted, observed, official],
                providers: [codex],
                now: now
            ).map(\.id),
            [official.id]
        )

        // Unconnected user (only Claude) sees nothing.
        XCTAssertTrue(
            ResetAnnouncementAlertPolicy.eligibleNotices(from: [official], providers: [claude], now: now).isEmpty
        )

        // Degraded provider does not trigger alerts.
        XCTAssertTrue(
            ResetAnnouncementAlertPolicy.eligibleNotices(from: [official], providers: [degraded], now: now).isEmpty
        )
    }

    func testNotificationCopyIncludesRemainingWeeklyQuotaWhenAvailable() throws {
        let codex = try makeProvider(id: "codex", weeklyUsed: 66) // 34% remaining
        let official = makeNotice(score: 83)
        let remaining = ResetAnnouncementAlertPolicy.remainingWeeklyPercent(for: official, in: [codex], now: now)
        XCTAssertEqual(remaining, 34)

        let defaults = UserDefaults.standard
        let priorLang = defaults.string(forKey: AppLanguage.preferenceKey)
        defer { defaults.set(priorLang, forKey: AppLanguage.preferenceKey) }
        defaults.set("en", forKey: AppLanguage.preferenceKey)

        let copy = try XCTUnwrap(ResetAnnouncementAlertPolicy.notificationCopy(for: official, providers: [codex], now: now))
        XCTAssertTrue(copy.title.contains("Codex"))
        XCTAssertTrue(copy.body.contains("83%"))
        XCTAssertTrue(copy.body.contains("34%"))
    }

    func testAlertStateEnforcesAllFourGatesAndSingleLifetimeDelivery() throws {
        let defaults = isolatedDefaults()
        let state = ResetAnnouncementAlertState(defaults: defaults)
        let codex = try makeProvider(id: "codex", weeklyUsed: 66)
        let official = makeNotice(score: 83)

        // Unread dot and banner start active for eligible notice.
        XCTAssertEqual(state.unreadNotices(from: [official], providers: [codex], now: now).map(\.id), [official.id])
        XCTAssertEqual(state.bannerNotice(from: [official], providers: [codex], now: now)?.id, official.id)

        // Gate checks: demo, feed off, system notifications off, or dedicated toggle off block push.
        XCTAssertTrue(state.pendingNotifications(from: [official], providers: [codex], feedEnabled: true, notificationsEnabled: true, isDemo: true, now: now).isEmpty)
        XCTAssertTrue(state.pendingNotifications(from: [official], providers: [codex], feedEnabled: false, notificationsEnabled: true, isDemo: false, now: now).isEmpty)
        XCTAssertTrue(state.pendingNotifications(from: [official], providers: [codex], feedEnabled: true, notificationsEnabled: false, isDemo: false, now: now).isEmpty)

        state.notifyEnabled = false
        XCTAssertTrue(state.pendingNotifications(from: [official], providers: [codex], feedEnabled: true, notificationsEnabled: true, isDemo: false, now: now).isEmpty)

        // All gates open -> due once.
        state.notifyEnabled = true
        let pending = state.pendingNotifications(from: [official], providers: [codex], feedEnabled: true, notificationsEnabled: true, isDemo: false, now: now)
        XCTAssertEqual(pending.count, 1)
        XCTAssertEqual(pending.first?.notice.id, official.id)

        // After markNotified, never sent again (even across fresh state reload from UserDefaults).
        state.markNotified(official.id)
        XCTAssertTrue(state.pendingNotifications(from: [official], providers: [codex], feedEnabled: true, notificationsEnabled: true, isDemo: false, now: now).isEmpty)
        let reloaded = ResetAnnouncementAlertState(defaults: defaults)
        XCTAssertTrue(reloaded.pendingNotifications(from: [official], providers: [codex], feedEnabled: true, notificationsEnabled: true, isDemo: false, now: now).isEmpty)

        // Opening Reset calendar clears unread amber dot; dismissing banner clears banner too.
        state.markSeen([official])
        XCTAssertTrue(state.unreadNotices(from: [official], providers: [codex], now: now).isEmpty)
        XCTAssertEqual(state.bannerNotice(from: [official], providers: [codex], now: now)?.id, official.id)
        state.dismissBanner(id: official.id)
        XCTAssertNil(state.bannerNotice(from: [official], providers: [codex], now: now))
    }
}
