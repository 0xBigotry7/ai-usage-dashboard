extension GaugeRing {
    var billingCaption: String? {
        guard let duration = durationSeconds, duration.isFinite, duration >= 27 * 86_400 else { return nil }
        if let start = parseISO8601(cycleStartAt), let end = parseISO8601(resetsAt), start < end {
            let span = end.timeIntervalSince(start)
            if span.isFinite, abs(span - duration) < 1 {
                let days = tr("%d days", max(1, Int((span / 86_400).rounded())))
                let basis = cycleSource == "history" ? tr("Based on consecutive resets") : tr("Billing period")
                return "\(basis) · \(days)\n\(resetDateTime(start)) – \(resetDateTime(end))"
            }
        }
        return duration == 30 * 86_400 ? tr("Estimated 30-day cycle") : nil
    }
}

extension QuotaPace {
    var targetText: String {
        approximate ? tr("Expected ≈%d%% left", expectedPercent) : tr("Expected %d%% left", expectedPercent)
    }

    var gapText: String {
        if deltaPoints == 0 { return tr("On pace") }
        return deltaPoints > 0 ? tr("Used %d pp more", deltaPoints) : tr("Used %d pp less", -deltaPoints)
    }
}
