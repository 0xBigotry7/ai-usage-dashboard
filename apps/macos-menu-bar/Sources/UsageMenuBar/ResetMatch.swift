import Foundation

/// Correlates already-confirmed local recoveries with a single public round.
/// Temporal proximity is not evidence that the announcement caused the refill.
enum ResetMatch {
    private struct Meter: Hashable {
        let providerId: String
        let windowId: String
    }

    // Bound the delay to the collector's longest gap between valid readings.
    // A deadline alone can rule out an ambiguous match, never establish one.
    private static func interval(for notice: ResetNotice) -> Range<Date>? {
        guard notice.kind == .full || notice.kind == .partial,
              let start = notice.observedAt ?? notice.scheduled ?? notice.announcedAt else { return nil }
        return start..<start.addingTimeInterval(12 * 3600)
    }

    // There can be an immediate round and a separate dated round announced
    // seconds apart. Never credit an earlier round to the deadline. Keep
    // the public observation independent even if a local recovery comes first.
    private static func datedWindow(_ n: ResetNotice) -> Range<Date>? {
        guard n.provider == "codex", n.kind == .full, !n.conflict,
              n.sources.contains("si"), n.sources.contains("codex"),
              let start = n.announcedAt, let deadline = n.scheduled, deadline >= start else { return nil }
        return max(start, deadline.addingTimeInterval(-12 * 3600))..<deadline.addingTimeInterval(12 * 3600)
    }

    static func nearDeadline(_ n: ResetNotice, at now: Date) -> Bool {
        datedWindow(n)?.contains(now) == true
    }

    static func applying(_ events: [ResetEvent], to notices: [ResetNotice], now: Date) -> [ResetNotice] {
        notices.map { original in
            var item = original
            guard datedWindow(item) != nil else {
                item.recoveredAccounts = []
                return item
            }
            let matches = candidates(for: item, notices: notices, events: events, now: now)
            item.recoveredAccounts = Set(matches.map(\.providerId))
            return item
        }
    }

    static func candidates(for notice: ResetNotice, notices: [ResetNotice],
                           events: [ResetEvent], now: Date) -> [ResetEvent] {
        let dated = datedWindow(notice)
        guard !notice.conflict, notice.expires.map({ $0 > now }) ?? true,
              dated != nil || notice.observedAt != nil || (notice.scheduled == nil && !notice.provisional),
              let period = dated ?? interval(for: notice), period.lowerBound <= now,
              period.lowerBound >= now.addingTimeInterval(-30 * 86400) else { return [] }

        // A conflicting or unconfirmed round can still make attribution ambiguous.
        // Never resolve a tie by the feed's sort order or the nearest timestamp.
        let others = notices.filter { $0.provider == notice.provider && $0.id != notice.id }
            .compactMap { datedWindow($0) ?? interval(for: $0) }
        var first = [Meter: (date: Date, event: ResetEvent)]()
        for event in events where notice.matches(event.providerId) {
            guard let date = parseISO8601(event.observedAt) else { continue }
            if dated != nil && event.windowId != "weekly" { continue }
            guard !event.windowId.isEmpty, event.kind == "early" || event.kind == "refill",
                  event.afterRemaining > event.beforeRemaining, date <= now, period.contains(date),
                  !others.contains(where: { $0.contains(date) }) else { continue }
            let meter = Meter(providerId: event.providerId, windowId: event.windowId)
            if let previous = first[meter], previous.date <= date { continue }
            first[meter] = (date, event)
        }
        return first.values.sorted {
            $0.date == $1.date ? $0.event.id < $1.event.id : $0.date > $1.date
        }.map(\.event)
    }
}
