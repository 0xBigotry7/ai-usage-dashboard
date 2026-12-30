import Foundation

// `say` puts the words into the language in use; plain English without it.
func menuTokenCaption(basis: String, period: String?, say: (String) -> String = { $0 }) -> String {
    if basis == "synced_logs" { return say(period == "today" ? "Today" : "Last 7 days") + " · UTC · " }
    if basis == "quota_percentage" { return say("Cycle estimate") + " ≈" }
    return say(period == "today" ? "Today" : "Cycle") + " · "
}

// The collector sums seven days, but its readings land on five-minute buckets
// and a sleeping Mac skips some: half a day short still reads as the week. The
// web dashboard draws the same line (lib/format.ts).
private let fullWeekSeconds = 6.5 * 86_400

// The one line under a prepaid source's name: what was spent, then how long
// the balance lasts at that pace. The spend is called seven days' only when
// the readings span them; in a source's first week it is what was spent since
// the first reading, on the day `since` names. A runway is a projection, so it
// always opens with "≈"; before two balance readings exist there is nothing
// to report yet. `locale` is the language's: with it an amount keeps its own
// order inside right-to-left wording, "$4.90" and not "4.90$".
func menuPrepaidCaption(runwayDays: Double?, spend: String?, periodSeconds: Double? = nil, since: String? = nil,
                        say: (String) -> String = { $0 }, locale: Locale? = nil) -> String {
    var parts: [String] = []
    if let spend {
        if let periodSeconds, periodSeconds >= fullWeekSeconds {
            parts.append(String(format: say("7-day spend %@"), locale: locale, spend))
        } else if let since {
            parts.append(String(format: say("Spent %@ since %@"), locale: locale, spend, since))
        } else {
            parts.append(String(format: say("Spent %@"), locale: locale, spend))
        }
    }
    if let days = runwayDays, days.isFinite, days >= 0 {
        if days < 1 {
            parts.append(say("≈ under 1 day left"))
        } else if days > 365 {
            parts.append(say("≈ 365+ days left"))
        } else {
            let rounded = Int(days.rounded())
            parts.append(rounded == 1 ? say("≈ 1 day left") : String(format: say("≈ %d days left"), locale: locale, rounded))
        }
    }
    return parts.isEmpty ? say("Tracking spend") : parts.joined(separator: " · ")
}
