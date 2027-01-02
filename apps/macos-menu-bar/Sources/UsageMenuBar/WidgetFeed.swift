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
    // Only of a limit with a reading of its own that is older than the plan's,
    // as Claude's Fable can be: that it is old, and when it was read.
    var stale: Bool?
    var readAt: String?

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
    // How long a reading counts that was good when the collector gave it.
    // WidgetKit lets a widget ask again after 15 to 60 minutes, while most
    // readings are old after ten: by that rule alone every plan would look old
    // between two answers, with nothing wrong.
    static let patience: TimeInterval = 5_400

    let id: String
    let name: String
    var plan: String?
    var accent: String?
    let remaining: Double
    let reset: String?
    let dayOnly: Bool
    var stale: Bool
    // When the collector calls the reading old: by its age, or once a quota
    // that only knows its last day is over.
    var staleAt: String?
    var readAt: String?
    var limits: [WidgetLimit]?
    // Nobody here asks for this reading; its own tool brings the next one.
    var passive: Bool?

    var expiry: Date? { widgetReset(reset, dayOnly: dayOnly) }
    var staleDate: Date? { UsageTimestamp.parse(staleAt) }
    var readDate: Date? { UsageTimestamp.parse(readAt) }

    // When a reading given at `answered` turns old here; nil for one that is
    // old already, and for one that never is.
    func turnsOld(given answered: Date?) -> Date? {
        guard !stale, let staleDate else { return nil }
        return answered.map { max(staleDate, $0.addingTimeInterval(Self.patience)) } ?? staleDate
    }

    // The plan as it is at `date`: a limit renewed by then is left out, and a
    // plan with none left is gone. A reading grows old by itself.
    func at(_ date: Date, given answered: Date?) -> WidgetPool? {
        var pool = self
        if let old = turnsOld(given: answered), old <= date { pool.stale = true }
        if let limits, !limits.isEmpty {
            pool.limits = limits.filter { $0.resetDate.map { $0 > date } ?? true }
            return pool.limits?.isEmpty == true ? nil : pool
        }
        return expiry.map { $0 > date } ?? true ? pool : nil
    }

    func changes(given answered: Date?) -> [Date] {
        [expiry, turnsOld(given: answered)].compactMap { $0 } + (limits ?? []).compactMap(\.resetDate)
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
    // The plan's one figure is as old as the limit it is about.
    var stale: Bool { pool.stale || lead.stale == true }
    var readDate: Date? { lead.stale == true ? UsageTimestamp.parse(lead.readAt) : pool.readDate }
    // Whether nobody here asks for that reading. Then its age is no warning.
    var passive: Bool { pool.passive == true || !pool.stale }
    // Said of an old reading as well. Until its reset a limit only runs down,
    // so one that was low, used up or spent too fast is no better now. Only
    // that all is well can't be said of it any more.
    var state: LimitState { pace.state }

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

    // The plans at `date`, those that need a look first, whatever their age:
    // see `WidgetPlan.state`. Of the others the old readings come last.
    var plans: [WidgetPlan] {
        pools.compactMap { $0.at(date, given: answered) }.map { WidgetPlan($0, at: date) }.sorted { left, right in
            if left.state == .steady, right.state == .steady, left.stale != right.stale { return right.stale }
            if left.pace.isTighter(than: right.pace) { return true }
            if right.pace.isTighter(than: left.pace) { return false }
            return left.id < right.id
        }
    }

    // The moments at which to draw the widget again without asking anyone.
    // WidgetKit may put the next fetch off for hours, while a countdown, an
    // age and a pace keep moving: every five minutes for the first half hour,
    // by quarters of an hour for two, then by the hour, and whenever a limit
    // is renewed or a reading turns old. Never less than five minutes apart,
    // which WidgetKit asks for: what comes sooner is drawn together, late
    // rather than early, since a limit must not look renewed before it is.
    func moments(until end: TimeInterval = 86_400) -> [Date] {
        var changes: [Date] = []
        for change in Set(pools.flatMap { $0.changes(given: answered) }).sorted() where change > changes.last ?? date {
            changes.append(max(change, (changes.last ?? date).addingTimeInterval(Self.apart)))
        }
        let steps = [stride(from: Self.apart, through: 1_800, by: Self.apart), stride(from: 2_700, through: 7_200, by: 900),
                     stride(from: 10_800, through: end, by: 3_600)].joined().map { date.addingTimeInterval($0) }
        return (changes + steps.filter { step in changes.allSatisfy { abs($0.timeIntervalSince(step)) >= Self.apart } }).sorted()
    }

    static let apart: TimeInterval = 300

    // Whether a plan's line in a list says how old its reading is. With the
    // collector away the line over the list says it for all, but for those
    // that were old already when it gave its last answer.
    func dates(_ plan: WidgetPlan) -> Bool {
        guard plan.stale, offline, plan.lead.stale != true else { return plan.stale }
        guard let answered, let old = plan.pool.staleDate else { return false }
        return old <= answered
    }

    // The line over a list: the plan it opens with, if that needs a thought.
    // That all is well is said only when every plan was read lately and lasts
    // until its reset.
    var heading: WidgetHeading? {
        let plans = plans
        guard let first = plans.first else { return nil }
        if first.pace.isNews {
            // Under a long name the bare line has to do: the first row is the
            // plan. Its own reading is what the words go by.
            return WidgetHeading(words: first.pace.sentences(about: first.pool.name, part: first.lead.part) + [first.pace.line],
                                 marked: first.state.marked, old: first.stale,
                                 time: first.stale ? first.readDate ?? (offline ? answered : nil) : answered,
                                 passive: first.stale && first.passive)
        }
        // The collector's answer dates the list only while it is away. An
        // answer of just now can be all old readings, and then they do.
        if offline || plans.allSatisfy(\.stale) {
            return WidgetHeading(words: [tr("Last reading")], old: true,
                                 time: offline ? answered : plans.compactMap(\.readDate).max(),
                                 passive: plans.allSatisfy { offline ? $0.pool.passive == true : $0.passive })
        }
        let calm = plans.allSatisfy { !$0.stale && $0.state == .steady }
        return WidgetHeading(words: [calm ? tr("All on pace") : tr("Quota remaining")], old: false, time: answered)
    }
}

struct WidgetHeading: Equatable {
    // The longest wording first; the view takes the first that fits.
    let words: [String]
    // Whether they are about a plan that is low or used up.
    var marked = false
    // Whether they go by an old reading, and the time of what they go by. An
    // old one gives its age beside them, any other the time of day.
    let old: Bool
    let time: Date?
    // Whether nobody here asks for that reading. Then its age is no warning.
    var passive = false
}

// What a plan has to say, in words.
extension WidgetPlan {
    // How old its reading is.
    func age(at date: Date) -> String {
        guard let readDate, readDate < date else { return tr("Last reading") }
        return readingAge(date.timeIntervalSince(readDate))
    }

    // The lines under the number of a plan that stands alone: how it is doing,
    // when it is renewed and, of an old reading, how old it is. That comes
    // first where it was in order, for nobody knows whether it still is.
    func lines(at date: Date) -> [String] {
        let steady = state == .steady
        let doing = state == .out ? tr("Used up") : steady && (stale || !pace.measured) ? "" : pace.line
        let age = stale ? age(at: date) : ""
        return (steady ? [age, doing, resetLine(at: date)] : [doing, resetLine(at: date), age]).filter { !$0.isEmpty }
    }

    func resetLine(at date: Date) -> String {
        guard let reset = lead.resetDate else { return lead.remaining >= 99.5 ? "" : tr("Reset time unavailable") }
        // Only the day is known: name it, and count nothing down.
        if lead.dayOnly { return tr("Resets %@", day(before: reset)) }
        let left = localizedShortDuration(reset.timeIntervalSince(date))
        return state == .out ? tr("Back in %@", left) : tr("Resets in %@", left)
    }

    // The same as short as it goes, for a column under a number.
    func resetIn(at date: Date) -> String? {
        guard let reset = lead.resetDate, reset > date else { return nil }
        return lead.dayOnly ? day(before: reset) : localizedShortDuration(reset.timeIntervalSince(date))
    }

    // A limit that only knows the day of its reset counts until that day is
    // over; its date is the day itself.
    private func day(before end: Date) -> String {
        (Calendar.current.date(byAdding: .day, value: -1, to: end) ?? end)
            .formatted(.dateTime.month(.abbreviated).day().locale(AppLanguage.current.locale))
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

    // An answer kept from earlier is old whatever its plans say, and never calm:
    // the collector is away.
    init(_ snapshot: WidgetSnapshot, answered: Date?, offline: Bool = false, now: Date = Date()) {
        self.init(enabled: snapshot.enabled, offline: offline, starting: snapshot.initializing == true, date: now, answered: answered,
                  pools: snapshot.pools.map { pool in
                      var pool = pool
                      if offline { (pool.stale, pool.passive) = (true, nil) }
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
