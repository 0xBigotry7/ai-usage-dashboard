import Foundation

// Where one limit stands: what is left of it, weighed against the time left
// in its window. The cards, the line beside the notch and the desktop widget
// all go by this, so that they never disagree. Also compiled into the widget
// (see scripts/build-menu-bar.mjs).

enum LimitState: Int, Comparable {
    // Lasts until its reset at this rate, or nothing says otherwise.
    case steady
    // Spent faster than its window passes.
    case fast
    // At the alert line the user set.
    case low
    // Nothing left.
    case out

    static func < (left: LimitState, right: LimitState) -> Bool { left.rawValue < right.rawValue }

    // Low and used up carry a mark as well as a colour, since a colour is
    // lost on some eyes and in the desktop's one-colour widgets.
    var marked: Bool { self >= .low }
}

struct LimitPace: Equatable {
    let state: LimitState
    let remaining: Double
    // Seconds to the reset; nil where no moment is known, or it has passed.
    let resetIn: TimeInterval?
    // How long before the reset the limit runs dry at the rate of its window
    // so far; nil where it lasts, or where that can't be said yet.
    let early: TimeInterval?
    // How long it lasts at that rate.
    let lasts: TimeInterval?
    let window: TimeInterval?
    // Whether there is a pace to speak of. A limit that only knows the day of
    // its reset has none.
    let measured: Bool

    // Points of slack before a limit counts as spent too fast: a morning's
    // work must not raise a warning about the week.
    static let slack = 8.0
    // The share of the window that has to pass before its rate means much.
    static let settled = 0.1

    init(remaining: Double, resetsAt: Date?, windowSeconds: Double?, alertAtUsed: Double, now: Date = Date()) {
        let left = remaining.isFinite ? max(0, min(100, remaining)) : 0
        let window = windowSeconds.flatMap { $0.isFinite && $0 > 0 ? $0 : nil }
        let resetIn = resetsAt.map { $0.timeIntervalSince(now) }.flatMap { $0 > 0 ? $0 : nil }
        self.remaining = left
        self.window = window
        self.resetIn = resetIn

        var early: TimeInterval?, lasts: TimeInterval?, share: Double?
        // A calendar month can have more left than the 30 days it is taken for.
        if let window, let resetIn, resetIn <= max(window, window == 30 * 86_400 ? 31 * 86_400 : 0) {
            let elapsed = window - resetIn
            share = min(1, resetIn / window)
            // A limit that is nearly gone is on its way out however new its window.
            let settled = elapsed >= window * Self.settled || left <= 100 - alertAtUsed
            if left > 0, left < 100, elapsed > 0, settled {
                let dry = left / ((100 - left) / elapsed)
                lasts = dry
                // A few minutes on five hours, or an hour on a month, is noise.
                if resetIn - dry > max(900, window * 0.02) { early = resetIn - dry }
            }
        }
        // By the whole number shown: a limit that reads 0% is used up.
        if left.rounded() <= 0 {
            state = .out
        } else if left <= 100 - alertAtUsed {
            state = .low
        } else if let share, left < share * 100 - Self.slack {
            state = .fast
        } else {
            state = .steady
        }
        self.early = state == .steady || state == .out ? nil : early
        self.lasts = lasts
        measured = share != nil || left >= 99.5
    }

    // Which of two limits to speak of: the worse one, then the one that runs
    // dry sooner, then the one with less left. One without a forecast comes
    // after those that have one, so that any number of limits can be sorted.
    func isTighter(than other: LimitPace) -> Bool {
        if state != other.state { return state > other.state }
        let mine = lasts ?? .infinity, theirs = other.lasts ?? .infinity
        if state > .steady, mine != theirs { return mine < theirs }
        return remaining < other.remaining
    }

    // Whether it is worth a line of its own over every other plan. A five-hour
    // window spent fast comes and goes several times a day; that stays on its
    // card until it is low.
    var isNews: Bool {
        state >= .low || (state == .fast && early != nil && (window ?? 0) >= 86_400)
    }

    // The line under a card's bar: what the ring and its bead say, in words.
    var line: String {
        switch state {
        case .out: resetIn.map { tr("Used up · back in %@", localizedShortDuration($0)) } ?? tr("Used up")
        case .low: early.map { tr("Runs out ≈ %@ early", roughDuration($0)) } ?? tr("At the alert line")
        case .fast: early.map { tr("Runs out ≈ %@ early", roughDuration($0)) } ?? tr("Burning fast")
        case .steady: tr("Keeping pace")
        }
    }

    // The same about a plan by name, where it stands on its own.
    func sentence(about plan: String) -> String {
        switch state {
        case .out: resetIn.map { tr("%@ is used up, back in %@", plan, localizedShortDuration($0)) } ?? tr("%@ is used up", plan)
        case .low: early.map { tr("%@ runs out %@ early", plan, roughDuration($0)) } ?? tr("%@ is at the alert line", plan)
        case .fast: early.map { tr("%@ runs out %@ early", plan, roughDuration($0)) } ?? tr("%@ is burning fast", plan)
        case .steady: line
        }
    }

    // That sentence, and a shorter one where the name also tells two accounts
    // apart: a narrow place has the number on the account's mark instead, or
    // leaves it to the line below.
    func sentences(about name: String, part: String? = nil, number: Int? = nil) -> [String] {
        let full = sentence(about: cardShortName(name, part: part))
        let short = sentence(about: cardShortName(name, part: part, account: false) + (number.map { " #\($0)" } ?? ""))
        return full == short ? [full] : [full, short]
    }
}

// The place of the tightest limit. On a tie it is the first, which on a card
// is the line that leads it.
func tightest(_ paces: [LimitPace]) -> Int? {
    guard var best = paces.indices.first else { return nil }
    for index in paces.indices.dropFirst() where paces[index].isTighter(than: paces[best]) { best = index }
    return best
}

// The limit that speaks for one plan. Healthy ones leave that to the first
// line: a five-hour limit at 70% says nothing the week's 82% has to give way to.
func speaking(_ paces: [LimitPace]) -> Int? {
    guard let best = tightest(paces) else { return nil }
    return paces[best].state == .steady ? 0 : best
}

// An estimate in one unit: "2 days", "5 hours", "40 minutes". A forecast that
// names the minute claims more than it knows.
func roughDuration(_ seconds: Double) -> String {
    let formatter = DateComponentsFormatter()
    var calendar = Calendar.current
    calendar.locale = AppLanguage.current.locale
    formatter.calendar = calendar
    formatter.unitsStyle = .full
    let unit: Double
    if seconds >= 36 * 3_600 {
        formatter.allowedUnits = .day
        unit = 86_400
    } else if seconds >= 5_400 {
        formatter.allowedUnits = .hour
        unit = 3_600
    } else {
        formatter.allowedUnits = .minute
        unit = 300
    }
    return formatter.string(from: max(1, (seconds / unit).rounded()) * unit) ?? shortDuration(seconds)
}

// How old a reading is, said the same way on a card and in the widget.
func readingAge(_ seconds: Double) -> String { tr("Read %@ ago", roughDuration(seconds)) }
