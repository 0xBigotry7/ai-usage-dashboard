import Foundation

func menuPageRange(count: Int, page: Int, size: Int = 6) -> Range<Int> {
    guard count > 0, size > 0 else { return 0..<0 }
    let lastPage = (count - 1) / size
    let start = min(max(0, page), lastPage) * size
    return start..<min(count, start + size)
}

func menuTokenCaption(basis: String, period: String?) -> String {
    if basis == "quota_percentage" { return "Cycle estimate ≈" }
    return period == "today" ? "Today · " : "Cycle · "
}

// The one line under a prepaid source's name: what was spent, then how long
// the balance lasts at that pace. A runway is a projection, so it always
// opens with "≈"; before two balance readings exist there is nothing to
// report yet.
func menuPrepaidCaption(runwayDays: Double?, spend: String?) -> String {
    var parts: [String] = []
    if let spend { parts.append("7-day spend \(spend)") }
    if let days = runwayDays, days.isFinite, days >= 0 {
        if days < 1 {
            parts.append("≈ under 1 day left")
        } else if days > 365 {
            parts.append("≈ 365+ days left")
        } else {
            let rounded = Int(days.rounded())
            parts.append("≈ \(rounded) day\(rounded == 1 ? "" : "s") left")
        }
    }
    return parts.isEmpty ? "Tracking spend" : parts.joined(separator: " · ")
}
