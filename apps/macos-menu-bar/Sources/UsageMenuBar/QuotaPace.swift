import Foundation

/// The point on a remaining-quota ring if the allowance were spent evenly.
/// This is a reference for the current cycle, not a forecast of future usage.
struct QuotaPace: Equatable {
    static let preferenceKey = "showQuotaPace"
    static let standard = true

    let timeRemaining: Double
    let expectedPercent: Int
    let deltaPoints: Int  // Positive means more spent than at an even pace.
    let approximate: Bool

    init?(ring: GaugeRing, now: Date = Date()) {
        // A date alone (or the reset bar's full-width fallback for an
        // unstarted window) cannot locate a point on a clock.
        guard let duration = ring.durationSeconds, duration.isFinite, duration > 0,
              (0...100).contains(ring.usedPercent),
              let reset = parseISO8601(ring.resetsAt) else { return nil }
        // If an older reading supplies both fields, resetMoment gives the
        // user's local day priority. An exact marker would contradict it.
        if let day = ring.resetDate, UsageTimestamp.localDate(day) != nil { return nil }

        let left = reset.timeIntervalSince(now)
        // A verified 30-day window and a 30-day fallback can have the
        // same length. Only the latter should say "approximately".
        let span: Double
        if ring.cycleStartAt != nil {
            guard let start = parseISO8601(ring.cycleStartAt), start <= now,
                  start < reset else { return nil }
            span = reset.timeIntervalSince(start)
            guard abs(span - duration) < 1 else { return nil }
            approximate = false
        } else {
            span = duration
            approximate = duration == 30 * 86_400
        }
        guard left > 0, left <= (approximate ? 31 * 86_400 : span) else { return nil }
        timeRemaining = min(1, left / span)
        expectedPercent = Int((timeRemaining * 100).rounded())
        // Subtract what the user actually sees, including the ring's rounding.
        deltaPoints = expectedPercent - Int(ring.remainingPercent.rounded())
    }
}
