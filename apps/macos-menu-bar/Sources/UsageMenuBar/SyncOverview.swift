import SwiftUI

// What Cloud Sync adds to Overview: the total of all linked devices, and why
// they are gone once a session has ended.

// From the collector's `/api/cost`. Absent while no other device is linked.
// Synced usage is counted in UTC days, this Mac's own figures in local ones.
struct AllDevicesUsage: Codable, Equatable, Sendable {
    struct Period: Codable, Equatable, Sendable {
        let totalTokens: Double
        let apiEquivalentUsd: Double
        let apiEquivalentDisplay: String
        // Some of these tokens have no public price.
        let unpriced: Bool
        var grossCacheSavingsUsd: Double? = nil
        var netCacheSavingsUsd: Double? = nil
        var netCacheSavingsDisplay: String? = nil
        var cacheHitRate: Double? = nil

        init(
            totalTokens: Double,
            apiEquivalentUsd: Double,
            apiEquivalentDisplay: String,
            unpriced: Bool,
            grossCacheSavingsUsd: Double? = nil,
            netCacheSavingsUsd: Double? = nil,
            netCacheSavingsDisplay: String? = nil,
            cacheHitRate: Double? = nil
        ) {
            self.totalTokens = totalTokens
            self.apiEquivalentUsd = apiEquivalentUsd
            self.apiEquivalentDisplay = apiEquivalentDisplay
            self.unpriced = unpriced
            self.grossCacheSavingsUsd = grossCacheSavingsUsd
            self.netCacheSavingsUsd = netCacheSavingsUsd
            self.netCacheSavingsDisplay = netCacheSavingsDisplay
            self.cacheHitRate = cacheHitRate
        }

        // An incomplete count is a lower bound, and so is its value.
        func tokensText(partial: Bool) -> String {
            (partial ? "≥ " : "") + tr("%@ tokens", formatTokens(totalTokens))
        }

        func valueText(partial: Bool) -> String? {
            guard apiEquivalentUsd > 0 else { return nil }
            return (partial || unpriced ? "≥ " : "≈ ") + apiEquivalentDisplay
        }

        func asCostPeriodMetrics(currency: String, symbol: String, rate: Double) -> CostPeriodMetrics {
            let netCache = netCacheSavingsUsd ?? 0
            let displayCache = netCacheSavingsDisplay
                ?? CostFormatting.formatCurrency(netCache * rate, currency: currency, symbol: symbol)
            return CostPeriodMetrics(
                apiEquivalentUsd: apiEquivalentUsd,
                apiEquivalentDisplay: apiEquivalentDisplay,
                grossCacheSavingsUsd: grossCacheSavingsUsd ?? netCache,
                netCacheSavingsUsd: netCache,
                netCacheSavingsDisplay: displayCache,
                cacheHitRate: cacheHitRate,
                totalTokens: totalTokens
            )
        }
    }

    let utcDate: String
    let today, month: Period
    let partial, paused: Bool
    let lastSyncAt: String?
    // Tools whose tokens do not sync. Only this Mac's are in the total.
    var notSynced: [String]? = nil
    var deviceCount: Int? = nil
    var weekly: Period? = nil
    var rolling30d: Period? = nil
    var activeSources: [String]? = nil

    init(
        utcDate: String,
        today: Period,
        month: Period,
        partial: Bool,
        paused: Bool,
        lastSyncAt: String?,
        notSynced: [String]? = nil,
        deviceCount: Int? = nil,
        weekly: Period? = nil,
        rolling30d: Period? = nil,
        activeSources: [String]? = nil
    ) {
        self.utcDate = utcDate
        self.today = today
        self.month = month
        self.partial = partial
        self.paused = paused
        self.lastSyncAt = lastSyncAt
        self.notSynced = notSynced
        self.deviceCount = deviceCount
        self.weekly = weekly
        self.rolling30d = rolling30d
        self.activeSources = activeSources
    }

    // Where this Mac's day stands when the synced one begins.
    var explanation: String {
        let start = UsageTimestamp.parse(utcDate + "T00:00:00Z") ?? Date()
        var text = tr("Your linked devices together. Synced usage is counted in UTC days: today began at %@ here. The figures above are this Mac alone.",
                      start.formatted(.dateTime.hour().minute().locale(AppLanguage.current.locale)))
        if let notSynced, !notSynced.isEmpty {
            text += "\n" + tr("Not included from the other devices: %@.",
                              notSynced.formatted(.list(type: .and).locale(AppLanguage.current.locale)))
        }
        if let last = UsageTimestamp.parse(lastSyncAt) { text += "\n" + tr("Last synced %@", localDateTime(last)) }
        return text
    }

    // The synced month changes at midnight UTC. While this Mac is in another
    // month, the total goes by the name of the month it covers.
    func monthName(now: Date = Date(), timeZone: TimeZone = .current) -> String {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = timeZone
        guard let start = UsageTimestamp.parse(utcDate + "T00:00:00Z"),
              calendar.component(.month, from: now) != Int(utcDate.dropFirst(5).prefix(2)) else { return tr("This month") }
        calendar.timeZone = .gmt
        return start.formatted(Date.FormatStyle(locale: AppLanguage.current.locale, calendar: calendar, timeZone: .gmt).month(.abbreviated))
    }
}

struct AllDevicesLine: View {
    let usage: AllDevicesUsage

    private var summaryPeriod: (label: String, period: AllDevicesUsage.Period) {
        if let rolling30d = usage.rolling30d {
            return (tr("Last 30 days"), rolling30d)
        }
        return (usage.monthName(), usage.month)
    }

    var body: some View {
        let summary = summaryPeriod
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 18) {
                title
                Spacer(minLength: 0)
                period(tr("Today") + " · UTC", usage.today)
                period(summary.label, summary.period)
            }
            VStack(alignment: .leading, spacing: 6) {
                title
                HStack(spacing: 18) {
                    period(tr("Today") + " · UTC", usage.today)
                    period(summary.label, summary.period)
                }
            }
            VStack(alignment: .leading, spacing: 6) {
                title
                period(tr("Today") + " · UTC", usage.today)
                period(summary.label, summary.period)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
        .help(usage.explanation)
        .accessibilityElement(children: .combine)
        .accessibilityHint(usage.explanation)
    }

    private var title: some View {
        HStack(spacing: 6) {
            Image(systemName: usage.paused ? "pause.circle.fill" : "icloud.fill")
                .font(.system(size: 10.5, weight: .semibold))
                .foregroundStyle(usage.paused ? Color.secondary : PageTint.sync)
                .accessibilityHidden(true)
            Text(tr("All my devices") + (usage.paused ? " · " + tr("Paused") : ""))
                .font(.system(size: 11.5, weight: .medium))
        }
        .lineLimit(1)
        .fixedSize()
    }

    private func period(_ name: String, _ period: AllDevicesUsage.Period) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Text(name)
                .font(.system(size: 10.5))
                .foregroundStyle(.secondary)
            Text(period.tokensText(partial: usage.partial))
                .font(.system(size: 12.5, weight: .semibold, design: .rounded))
            if let value = period.valueText(partial: usage.partial) {
                Text(value)
                    .font(.system(size: 11))
                    .foregroundStyle(.secondary)
            }
        }
        .monospacedDigit()
        .lineLimit(1)
        .fixedSize()
    }
}

// A session ends after 90 days without a sync, or when this Mac is removed on
// another. The other Macs' rings go with it.
struct SignInExpiredBanner: View {
    let signedOut: Bool
    let signIn: () -> Void
    let dismiss: () -> Void
    @AppStorage(GlassTint.preferenceKey) private var glassTint = GlassTint.standard

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: "icloud.slash")
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(warningText)
                .frame(width: 28)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(signedOut ? tr("This Mac was signed out on another computer") : tr("Your BurnRings sign-in has expired"))
                    .font(.system(size: 12.5, weight: .semibold))
                Text(signedOut ? tr("Nothing syncs until you sign in again.")
                     : tr("The rings and usage of your other Macs are back as soon as you sign in again."))
                    .font(.system(size: 11))
                    .foregroundStyle(.secondary)
            }
            .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 8)
            Button(tr("Sign in again"), action: signIn)
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
            Button(action: dismiss) {
                Image(systemName: "xmark")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(.secondary)
                    .frame(width: 22, height: 22)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help(tr("Dismiss"))
            .accessibilityLabel(tr("Dismiss"))
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(GlassCardBackground(tint: glassTint))
        .overlay(GlassSheen())
    }
}
