import Foundation

// `say` puts the words into the language in use; plain English without it.
func menuTokenCaption(basis: String, period: String?, say: (String) -> String = { $0 }) -> String {
    if basis == "quota_percentage" { return say("Cycle estimate") + " ≈" }
    return say(period == "today" ? "Today" : "Cycle") + " · "
}

// The one line under a prepaid source's name: what was spent, then how long
// the balance lasts at that pace. A runway is a projection, so it always
// opens with "≈"; before two balance readings exist there is nothing to
// report yet.
func menuPrepaidCaption(runwayDays: Double?, spend: String?, say: (String) -> String = { $0 }) -> String {
    var parts: [String] = []
    if let spend { parts.append(String(format: say("7-day spend %@"), spend)) }
    if let days = runwayDays, days.isFinite, days >= 0 {
        if days < 1 {
            parts.append(say("≈ under 1 day left"))
        } else if days > 365 {
            parts.append(say("≈ 365+ days left"))
        } else {
            let rounded = Int(days.rounded())
            parts.append(rounded == 1 ? say("≈ 1 day left") : String(format: say("≈ %d days left"), rounded))
        }
    }
    return parts.isEmpty ? say("Tracking spend") : parts.joined(separator: " · ")
}
