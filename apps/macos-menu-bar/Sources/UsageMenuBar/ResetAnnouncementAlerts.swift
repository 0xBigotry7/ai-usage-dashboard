import Foundation
import SwiftUI
import UserNotifications

// Restrained, high-signal alerting for verified official platform resets.
//
// Policy:
// 1. Only verified official vendor announcements with an explicit future
//    deadline (`activeScore(now) != nil`, >= 80% confidence, non-conflicted,
//    not yet observed) qualify. Pure historical probability models (e.g. 18%
//    / 33%) NEVER trigger a sidebar dot, banner, or system notification.
// 2. Only plans actually connected and ready on this Mac qualify.
// 3. Visual cues use a warm amber dot (never an alarming red badge) on the
//    Reset calendar sidebar row plus a single dismissible banner on Overview;
//    opening Reset calendar clears the unread dot immediately.
// 4. Native macOS notifications require feed enabled + the dedicated
//    reset-announcement toggle enabled (decoupled from quota alerts),
//    and fire strictly once per notice ID.
enum ResetAnnouncementAlertPolicy {
    static func eligibleNotices(
        from notices: [ResetNotice],
        providers: [UsageProvider],
        now: Date
    ) -> [ResetNotice] {
        notices.filter { notice in
            guard notice.activeScore(now) != nil, let deadline = notice.scheduled else { return false }
            return providers.contains { provider in
                guard notice.pending(for: provider.id), provider.state == "ready", !provider.isDegraded(at: now) else {
                    return false
                }
                let weeklyWindows = provider.windows.filter {
                    ResetPeriod.week.includes($0.id, seconds: $0.durationSeconds)
                }
                if weeklyWindows.isEmpty { return true }
                return weeklyWindows.contains { window in
                    guard let resetsAt = parseISO8601(window.resetsAt) else { return true }
                    return resetsAt > deadline
                }
            }
        }
        .sorted { lhs, rhs in
            let lScore = lhs.activeScore(now) ?? 0
            let rScore = rhs.activeScore(now) ?? 0
            if lScore != rScore { return lScore > rScore }
            let lDate = lhs.scheduled ?? .distantFuture
            let rDate = rhs.scheduled ?? .distantFuture
            if lDate != rDate { return lDate < rDate }
            return lhs.id < rhs.id
        }
    }

    static func remainingWeeklyPercent(
        for notice: ResetNotice,
        in providers: [UsageProvider],
        now: Date
    ) -> Int? {
        let matching = providers.filter {
            notice.pending(for: $0.id) && $0.state == "ready" && !$0.isDegraded(at: now)
        }
        guard !matching.isEmpty else { return nil }
        var weeklyRemainders: [Double] = []
        for provider in matching {
            for window in provider.windows where !window.isExpired(now: now) {
                guard ResetPeriod.week.includes(window.id, seconds: window.durationSeconds),
                      let used = window.usedPercent, used.isFinite else { continue }
                weeklyRemainders.append(min(100, max(0, 100 - used)))
            }
        }
        if let maxWeekly = weeklyRemainders.max() {
            return Int(maxWeekly.rounded())
        }
        let fallback = matching.compactMap { provider -> Double? in
            guard let rem = headlineRemaining(provider), rem.isFinite else { return nil }
            return min(100, max(0, rem))
        }
        return fallback.max().map { Int($0.rounded()) }
    }

    static func notificationCopy(
        for notice: ResetNotice,
        providers: [UsageProvider],
        now: Date
    ) -> (title: String, body: String)? {
        guard let score = notice.activeScore(now), let deadline = notice.scheduled else { return nil }
        let title = tr("%@ official reset announced", notice.title)
        var body = tr("Expected by %@ (%@ confidence).", resetDateTime(deadline, now: now), formatPercent(Double(score)))
        if let remaining = remainingWeeklyPercent(for: notice, in: providers, now: now), remaining > 0 {
            body += " " + tr("You have %@ weekly quota left — feel free to use it before the reset.", formatPercent(Double(remaining)))
        }
        return (title, body)
    }
}

@MainActor
final class ResetAnnouncementAlertState: ObservableObject {
    static let shared = ResetAnnouncementAlertState()
    static let notificationIDPrefix = "usage-menu.reset-announcement."

    private enum Keys {
        static let notifyEnabled = "usage-menu.reset-announcements-notify"
        static let seenIDs = "usage-menu.seen-reset-announcements"
        static let dismissedBannerIDs = "usage-menu.dismissed-reset-banners"
        static let notifiedIDs = "usage-menu.notified-reset-announcements"
    }

    private static let maxStoredIDs = 50
    private let defaults: UserDefaults
    private var pendingDeliveryIDs: Set<String> = []

    @Published var notifyEnabled: Bool {
        didSet {
            defaults.set(notifyEnabled, forKey: Keys.notifyEnabled)
        }
    }
    @Published private(set) var seenIDs: Set<String>
    @Published private(set) var dismissedBannerIDs: Set<String>
    @Published private(set) var notifiedIDs: Set<String>

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        if defaults.object(forKey: Keys.notifyEnabled) == nil {
            self.notifyEnabled = true
        } else {
            self.notifyEnabled = defaults.bool(forKey: Keys.notifyEnabled)
        }
        self.seenIDs = Set(defaults.stringArray(forKey: Keys.seenIDs) ?? [])
        self.dismissedBannerIDs = Set(defaults.stringArray(forKey: Keys.dismissedBannerIDs) ?? [])
        self.notifiedIDs = Set(defaults.stringArray(forKey: Keys.notifiedIDs) ?? [])
    }

    func unreadNotices(
        from notices: [ResetNotice],
        providers: [UsageProvider],
        now: Date = Date()
    ) -> [ResetNotice] {
        ResetAnnouncementAlertPolicy.eligibleNotices(from: notices, providers: providers, now: now)
            .filter { !seenIDs.contains($0.id) }
    }

    func bannerNotice(
        from notices: [ResetNotice],
        providers: [UsageProvider],
        now: Date = Date()
    ) -> ResetNotice? {
        ResetAnnouncementAlertPolicy.eligibleNotices(from: notices, providers: providers, now: now)
            .first { !dismissedBannerIDs.contains($0.id) }
    }

    func markSeen(_ notices: [ResetNotice]) {
        let ids = notices.map(\.id)
        guard !ids.isEmpty else { return }
        var changed = false
        for id in ids where seenIDs.insert(id).inserted {
            changed = true
        }
        if changed {
            persist(seenIDs, forKey: Keys.seenIDs)
        }
    }

    func dismissBanner(id: String) {
        var changedDismissed = false
        if dismissedBannerIDs.insert(id).inserted {
            changedDismissed = true
            persist(dismissedBannerIDs, forKey: Keys.dismissedBannerIDs)
        }
        if seenIDs.insert(id).inserted {
            persist(seenIDs, forKey: Keys.seenIDs)
        }
        if !changedDismissed {
            objectWillChange.send()
        }
    }

    func pendingNotifications(
        from notices: [ResetNotice],
        providers: [UsageProvider],
        feedEnabled: Bool,
        isDemo: Bool,
        now: Date = Date()
    ) -> [(notice: ResetNotice, title: String, body: String)] {
        guard !isDemo, feedEnabled, notifyEnabled else { return [] }
        return ResetAnnouncementAlertPolicy.eligibleNotices(from: notices, providers: providers, now: now)
            .compactMap { notice in
                guard !notifiedIDs.contains(notice.id), !pendingDeliveryIDs.contains(notice.id),
                      let copy = ResetAnnouncementAlertPolicy.notificationCopy(for: notice, providers: providers, now: now)
                else { return nil }
                return (notice, copy.title, copy.body)
            }
    }

    func markNotified(_ id: String) {
        pendingDeliveryIDs.remove(id)
        if notifiedIDs.insert(id).inserted {
            persist(notifiedIDs, forKey: Keys.notifiedIDs)
        }
    }

    func deliverPendingNotifications(
        from notices: [ResetNotice],
        providers: [UsageProvider],
        feedEnabled: Bool,
        isDemo: Bool = ProcessInfo.processInfo.arguments.contains("--demo"),
        now: Date = Date()
    ) {
        let due = pendingNotifications(
            from: notices,
            providers: providers,
            feedEnabled: feedEnabled,
            isDemo: isDemo,
            now: now
        )
        guard !due.isEmpty else { return }
        for item in due {
            let noticeId = item.notice.id
            guard pendingDeliveryIDs.insert(noticeId).inserted else { continue }
            let content = UNMutableNotificationContent()
            content.title = item.title
            content.body = item.body
            content.sound = .default
            let request = UNNotificationRequest(
                identifier: Self.notificationIDPrefix + noticeId,
                content: content,
                trigger: nil
            )
            Task { @MainActor [weak self] in
                guard let self else { return }
                let center = UNUserNotificationCenter.current()
                let status = await center.notificationSettings().authorizationStatus
                switch status {
                case .authorized, .provisional, .ephemeral:
                    break
                case .notDetermined:
                    let granted = (try? await center.requestAuthorization(options: [.alert, .sound])) ?? false
                    guard granted else {
                        self.pendingDeliveryIDs.remove(noticeId)
                        return
                    }
                case .denied:
                    self.pendingDeliveryIDs.remove(noticeId)
                    return
                @unknown default:
                    self.pendingDeliveryIDs.remove(noticeId)
                    return
                }
                do {
                    try await center.add(request)
                    self.markNotified(noticeId)
                } catch {
                    self.pendingDeliveryIDs.remove(noticeId)
                    NSLog("Reset announcement notification failed: %@", String(describing: error))
                }
            }
        }
    }

    private func persist(_ set: Set<String>, forKey key: String) {
        let existing = defaults.stringArray(forKey: key) ?? []
        var ordered = existing.filter { set.contains($0) }
        for item in set.sorted() where !ordered.contains(item) {
            ordered.append(item)
        }
        if ordered.count > Self.maxStoredIDs {
            ordered = Array(ordered.suffix(Self.maxStoredIDs))
        }
        defaults.set(ordered, forKey: key)
    }
}

/// Sleek, dismissible warm-amber strip shown at the top of Overview only while
/// a verified official reset announcement is active for a connected plan.
struct OverviewResetAnnouncementBanner: View {
    let notice: ResetNotice
    let providers: [UsageProvider]
    let now: Date
    let openResetCalendar: () -> Void
    let dismiss: () -> Void

    @Environment(\.colorScheme) private var scheme

    private var dark: Bool { scheme == .dark }
    private var amber: Color {
        dark ? Color(red: 1.0, green: 0.77, blue: 0.36) : Color(red: 0.62, green: 0.34, blue: 0.03)
    }

    var body: some View {
        let score = notice.activeScore(now)
        let remaining = ResetAnnouncementAlertPolicy.remainingWeeklyPercent(for: notice, in: providers, now: now)
        HStack(spacing: 10) {
            ZStack {
                Circle()
                    .fill(amber.opacity(dark ? 0.18 : 0.13))
                    .frame(width: 26, height: 26)
                Image(systemName: "calendar.badge.clock")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(amber)
            }

            HStack(spacing: 7) {
                Text(tr("%@ official reset", notice.title))
                    .font(.system(size: 12, weight: .semibold))
                    .lineLimit(1)
                if let deadline = notice.scheduled {
                    Text("·").foregroundStyle(.secondary)
                    Text(tr("Check by %@", resetDateTime(deadline, now: now)))
                        .font(.system(size: 11.5))
                        .foregroundStyle(.secondary)
                        .monospacedDigit()
                        .lineLimit(1)
                }
                if let score {
                    Text(formatPercent(Double(score)))
                        .font(.system(size: 10.5, weight: .semibold, design: .rounded))
                        .monospacedDigit()
                        .foregroundStyle(amber)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Capsule().fill(amber.opacity(dark ? 0.17 : 0.12)))
                }
                if let remaining, remaining > 0 {
                    Text("·").foregroundStyle(.secondary)
                    Text(tr("%@ left", formatPercent(Double(remaining))))
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(.secondary)
                        .monospacedDigit()
                        .lineLimit(1)
                }
            }
            .minimumScaleFactor(0.84)

            Spacer(minLength: 6)

            Button(action: openResetCalendar) {
                HStack(spacing: 4) {
                    Text(tr("View"))
                    Image(systemName: "arrow.right")
                        .font(.system(size: 9.5, weight: .semibold))
                }
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(amber)
                .padding(.horizontal, 9)
                .padding(.vertical, 4)
                .background(
                    Capsule()
                        .fill(amber.opacity(dark ? 0.16 : 0.11))
                        .overlay(Capsule().strokeBorder(amber.opacity(dark ? 0.30 : 0.24), lineWidth: 0.75))
                )
            }
            .buttonStyle(.plain)

            Button(action: dismiss) {
                Image(systemName: "xmark")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(.secondary)
                    .frame(width: 22, height: 22)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help(tr("Dismiss"))
            .accessibilityLabel(tr("Dismiss"))
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8.5)
        .background {
            RoundedRectangle(cornerRadius: 11, style: .continuous)
                .fill(amber.opacity(dark ? 0.10 : 0.075))
                .overlay(
                    RoundedRectangle(cornerRadius: 11, style: .continuous)
                        .strokeBorder(amber.opacity(dark ? 0.26 : 0.22), lineWidth: 0.75)
                )
        }
    }
}
