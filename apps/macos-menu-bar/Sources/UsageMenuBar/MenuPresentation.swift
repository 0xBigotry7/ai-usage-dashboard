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

// The one line under a prepaid source's name. A runway is a projection, so
// it always opens with "≈"; without one the observed spend is shown, and
// before two balance readings exist there is nothing to report yet.
func menuPrepaidCaption(runwayDays: Double?, spend: String?) -> String {
    if let days = runwayDays, days.isFinite, days >= 0 {
        if days < 1 { return "≈ under 1 day left" }
        if days > 365 { return "≈ 365+ days left" }
        let rounded = Int(days.rounded())
        return "≈ \(rounded) day\(rounded == 1 ? "" : "s") left"
    }
    if let spend { return "7-day spend \(spend)" }
    return "Tracking spend"
}
