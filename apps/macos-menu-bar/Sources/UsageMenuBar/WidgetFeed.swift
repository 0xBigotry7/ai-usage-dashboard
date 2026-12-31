import Foundation

// What `/api/widget` answers (collector/desktop-preferences.mjs) and what the
// desktop widget makes of it at a given moment. Compiled into the widget too
// (see scripts/build-menu-bar.mjs); it is here so that the app's tests cover it.

// One limit of a plan. A collector older than the widget sends none.
struct WidgetLimit: Decodable, Equatable {
    // Limits with the same number draw on the same allowance.
    let pool: Int
    var allowance: String?
    // The model whose own share of the plan this is.
    var scope: String?
    let caption: String
    let tag: String
    let remaining: Double
    let reset: String?
    let dayOnly: Bool
    var seconds: Double?

    var resetDate: Date? { widgetReset(reset, dayOnly: dayOnly) }

    // The allowance is named where the plan has more than one.
    var name: String { named(caption) }
    var shortName: String { named(tag) }
    // What it is about, where that isn't the whole plan (see gaugePart).
    var part: String? {
        let parts = [allowance, scope].compactMap { $0 }
        return parts.isEmpty ? nil : parts.joined(separator: " ")
    }

    private func named(_ words: String) -> String {
        guard let allowance else { return trLimitName(words) }
        return allowance + " " + trLimitName(words).lowercased()
    }
}

// When the limit is renewed and the reading stops counting. One that only
// knows the day holds until that day is over, as in the collector.
private func widgetReset(_ value: String?, dayOnly: Bool) -> Date? {
    guard dayOnly else { return UsageTimestamp.parse(value) }
    return UsageTimestamp.localDate(value).flatMap { Calendar.current.date(byAdding: .day, value: 1, to: $0) }
}

struct WidgetPool: Decodable, Identifiable, Equatable {
    let id: String
    let name: String
    var plan: String?
    var accent: String?
    let remaining: Double
    let reset: String?
    let dayOnly: Bool
    var stale: Bool
    // When the reading turns stale by age or its date-only quota ends.
    var staleAt: String?
    var readAt: String?
    var limits: [WidgetLimit]?

    var expiry: Date? { widgetReset(reset, dayOnly: dayOnly) }
    var staleDate: Date? { UsageTimestamp.parse(staleAt) }
    var readDate: Date? { UsageTimestamp.parse(readAt) }

    // The plan as it is at `date`: a limit renewed by then is left out, and a
    // plan with none left is gone. A reading grows old by itself.
    func at(_ date: Date) -> WidgetPool? {
        var pool = self
        if let staleDate, staleDate <= date { pool.stale = true }
        if let limits, !limits.isEmpty {
            pool.limits = limits.filter { $0.resetDate.map { $0 > date } ?? true }
            return pool.limits?.isEmpty == true ? nil : pool
        }
        return expiry.map { $0 > date } ?? true ? pool : nil
    }

    var changes: [Date] {
        [expiry, stale ? nil : staleDate].compactMap { $0 } + (limits ?? []).compactMap(\.resetDate)
    }
}

struct WidgetBalance: Decodable, Identifiable, Equatable {
    let id: String
    let name: String
    let value: Double
    let unit: String
}

struct WidgetSnapshot: Decodable {
    let enabled: Bool
    let language: String?
    let pools: [WidgetPool]
    // How many plans answer at all, so that "none yet" is not said of plans
    // that are only between two windows. Left out by an older collector.
    var plans: Int?
    var balances: [WidgetBalance]?
    // The collector has just started and is still taking its first readings.
    var initializing: Bool?
}

// A plan ready to draw: the limit that speaks for it, and the others.
struct WidgetPlan: Identifiable {
    // The widget can't read the app's settings, so it goes by the alert line
    // the app starts with.
    static let alertAtUsed = 80.0

    let pool: WidgetPool
    let lead: WidgetLimit
    let pace: LimitPace
    // The limits on the lead's allowance, longest first: the rings to draw.
    let rings: [WidgetLimit]
    // The tightest first: the last ones go when there is no room for all.
    let others: [WidgetLimit]

    var id: String { pool.id }
    var stale: Bool { pool.stale }
    // Low and out are said of a reading that still counts.
    var state: LimitState { stale ? .steady : pace.state }

    init(_ pool: WidgetPool, at date: Date) {
        let limits = pool.limits.flatMap { $0.isEmpty ? nil : $0 }
            ?? [WidgetLimit(pool: 0, caption: "", tag: "", remaining: pool.remaining, reset: pool.reset, dayOnly: pool.dayOnly)]
        let paces = limits.map {
            LimitPace(remaining: $0.remaining, resetsAt: $0.resetDate, windowSeconds: $0.dayOnly ? nil : $0.seconds,
                      alertAtUsed: Self.alertAtUsed, now: date)
        }
        let index = speaking(paces) ?? 0
        self.pool = pool
        lead = limits[index]
        pace = paces[index]
        rings = Array(limits.filter { $0.pool == limits[index].pool }.prefix(3))
        others = limits.indices.filter { $0 != index }.sorted { left, right in
            paces[left].isTighter(than: paces[right]) || (left < right && !paces[right].isTighter(than: paces[left]))
        }.map { limits[$0] }
    }
}

struct WidgetReading {
    var enabled = true
    var offline = false
    var starting = false
    var date = Date()
    // When the collector gave this answer.
    var answered: Date?
    var pools: [WidgetPool] = []
    var connected: Int?
    var balances: [WidgetBalance] = []

    // The plans at `date`, those that need a look first. An old reading comes
    // last: what it says may no longer be so.
    var plans: [WidgetPlan] {
        pools.compactMap { $0.at(date) }.map { WidgetPlan($0, at: date) }.sorted { left, right in
            if left.stale != right.stale { return right.stale }
            if left.stale { return left.lead.remaining < right.lead.remaining }
            if left.pace.isTighter(than: right.pace) { return true }
            if right.pace.isTighter(than: left.pace) { return false }
            return left.id < right.id
        }
    }

    // The moments at which to draw the widget again without asking anyone.
    // WidgetKit may put the next fetch off for hours, while a countdown and a
    // pace keep moving: every quarter of an hour at first, then every hour,
    // and whenever a limit is renewed or a reading turns old.
    func moments(until end: TimeInterval = 86_400) -> [Date] {
        var steps = stride(from: 900.0, through: 7_200, by: 900).map { date.addingTimeInterval($0) }
        steps += stride(from: 10_800.0, through: end, by: 3_600).map { date.addingTimeInterval($0) }
        return Set(steps + pools.flatMap(\.changes).filter { $0 > date }).sorted()
    }
}

extension WidgetReading {
    // With the collector away the cards keep their last reading, marked as
    // such, and so does the widget. Also while it is starting: its first
    // readings come in one by one, and until all are there a last answer with
    // plans in it says more.
    init(answer: WidgetSnapshot?, last: WidgetSnapshot?, lastAt: Date?, now: Date = Date()) {
        if let answer, answer.initializing != true || last?.pools.isEmpty != false { self.init(answer, answered: now, now: now) }
        else if let last { self.init(last, answered: lastAt, offline: true, now: now) }
        else { self.init(offline: true, date: now) }
    }

    // An answer kept from earlier is old whatever its plans say.
    init(_ snapshot: WidgetSnapshot, answered: Date?, offline: Bool = false, now: Date = Date()) {
        self.init(enabled: snapshot.enabled, offline: offline, starting: snapshot.initializing == true, date: now, answered: answered,
                  pools: snapshot.pools.map { pool in
                      var pool = pool
                      if offline { pool.stale = true }
                      return pool
                  },
                  connected: snapshot.plans, balances: snapshot.balances ?? [])
    }

    // What the widget gallery shows. Made up, and so are the numbers.
    static func example(now: Date = Date()) -> WidgetReading {
        func limit(_ caption: String, _ tag: String, _ remaining: Double, hours: Double, of window: Double) -> WidgetLimit {
            WidgetLimit(pool: 0, caption: caption, tag: tag, remaining: remaining,
                        reset: now.addingTimeInterval(hours * 3_600).formatted(.iso8601), dayOnly: false, seconds: window * 3_600)
        }
        func pool(_ id: String, _ name: String, _ limits: [WidgetLimit]) -> WidgetPool {
            WidgetPool(id: id, name: name, remaining: limits[0].remaining, reset: limits[0].reset, dayOnly: false, stale: false, limits: limits)
        }
        return WidgetReading(date: now, answered: now, pools: [
            pool("codex", "OpenAI Codex", [limit("This week", "Wk", 62, hours: 94, of: 168), limit("This session", "5h", 88, hours: 4, of: 5)]),
            pool("claude", "Claude Code", [limit("This week", "Wk", 71, hours: 102, of: 168), limit("This session", "5h", 80, hours: 3, of: 5)]),
            pool("kimi", "Kimi Code", [limit("This week", "Wk", 84, hours: 130, of: 168)]),
            pool("antigravity", "Antigravity", [limit("This week", "Wk", 97, hours: 150, of: 168)]),
            pool("opencode-go", "OpenCode Go", [limit("This month", "Mo", 74, hours: 290, of: 720)]),
        ], connected: 5)
    }
}
