import Foundation

/// A zoom changes the horizon without changing the kind of allowance.
enum ResetPeriod: CaseIterable, Equatable {
    case week, day, month, session
    var weekly: Bool { self == .week || self == .day }
    var days: Int {
        switch self {
        case .week: 7
        case .day, .session: 1
        case .month: 31
        }
    }
    var span: Double { Double(days) * 86_400 }

    func includes(_ window: String, seconds: Double? = nil) -> Bool {
        let id = window.lowercased()
        if id == "weekly" || id.hasSuffix("_weekly") { return weekly }
        if id == "monthly" || id.hasSuffix("_monthly") { return self == .month }
        if id == "five_hour" || id.hasSuffix("_five_hour") || id.hasSuffix("_5h") || id == "5h" {
            return self == .session
        }
        guard let seconds, seconds.isFinite, seconds > 0 else { return false }
        if seconds == 18_000 { return self == .session }
        if seconds == 604_800 { return weekly }
        return self == .month && (27.9 * 86400 ... 31.1 * 86400).contains(seconds)
    }
}

struct ResetProjection: Equatable {
    let deadline: Date
    let confidence: Int
    /// The meter counts the time left, so both ends use the original cycle length.
    let share: Double

    static func make(notices: [ResetNotice], ring: GaugeRing, now: Date) -> Self? {
        guard ResetPeriod.week.includes(ring.windowId, seconds: ring.durationSeconds),
              let end = parseISO8601(ring.resetsAt), let span = ring.durationSeconds,
              span == 604_800, end > now, end.timeIntervalSince(now) <= span,
              let item = notices.filter({ n in
                  n.pending(for: ring.source) && n.activeScore(now) != nil && (n.scheduled ?? .distantFuture) < end
              }).min(by: { lhs, rhs in
                  let lDate = lhs.scheduled ?? .distantFuture
                  let rDate = rhs.scheduled ?? .distantFuture
                  if lDate != rDate { return lDate < rDate }
                  let lScore = lhs.activeScore(now) ?? 0
                  let rScore = rhs.activeScore(now) ?? 0
                  if lScore != rScore { return lScore > rScore }
                  return lhs.id < rhs.id
              }),
              let deadline = item.scheduled, let confidence = item.activeScore(now) else { return nil }
        return Self(deadline: deadline, confidence: confidence, share: min(1, max(0, deadline.timeIntervalSince(now) / span)))
    }
}

extension ResetNotice {
    /// Conditional score for a single named announcement. Never derived from
    /// p24/p48, a count of references, or a user's own account history.
    func activeScore(_ now: Date) -> Int? {
        guard !conflict, observedAt == nil, kind == .full, provider == "codex",
              let announcedAt, announcedAt <= now, let scheduled, scheduled > now,
              scheduled.timeIntervalSince(now) <= 48 * 3600,
              expires.map({ $0 > now }) ?? true,
              sources.contains("si"), sources.contains("codex"),
              let score = signalScore, (90...100).contains(score) else { return nil }
        return score
    }
}
