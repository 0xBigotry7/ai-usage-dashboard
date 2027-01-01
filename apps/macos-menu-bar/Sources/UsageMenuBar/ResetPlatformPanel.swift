import SwiftUI

/// A public platform appears once even if the user has multiple accounts.
/// The Worker never receives the provider filter or the local recovery list.
struct ResetPlatformPanel: View {
    @ObservedObject var feed: ResetFeed
    let providers: [UsageProvider]
    let notices: [ResetNotice]
    let events: [ResetEvent]?
    let now: Date
    let stopped: Bool
    let wide: Bool
    var openSyncSettings: (() -> Void)? = nil

    @State private var horizon = 24
    @State private var opened: String?
    @State private var hovering: String?
    @State private var badgeHovered = false
    @Environment(\.colorScheme) private var scheme
    @Environment(\.accessibilityReduceMotion) private var reduced
    @Environment(\.layoutDirection) private var layoutDirection

    private var active: Bool { feed.enabled && !stopped }
    private var blue: Color { scheme == .dark ? PageTint.history : Color(red: 0.03, green: 0.36, blue: 0.59) }
    private var green: Color { scheme == .dark ? PageTint.payAsYouGo : Color(red: 0, green: 0.41, blue: 0.28) }
    private var amber: Color { scheme == .dark ? Color(red: 1, green: 0.77, blue: 0.42) : Color(red: 0.56, green: 0.31, blue: 0.04) }
    private var privacy: String { tr("Every 5 minutes, %@ receives a request from your IP. No accounts, usage or credentials are sent.", ServiceAddress.host(ServiceAddress.resets)) }
    private var motion: Animation? { reduced ? nil : .easeOut(duration: 0.16) }

    private struct Row: Identifiable {
        let id: String
        let provider: UsageProvider
        let rounds: [ResetNotice]
        let estimate: ResetEstimate?
        var title: String { ResetNotice.services[id] ?? id }
    }
    private var rows: [Row] {
        (["codex","claude","gemini","kimi","grok"]).compactMap { id in
            guard let provider = providers.first(where: { ResetNotice.matches(id, account: $0.id) }) else { return nil }
            let rounds = notices.filter { $0.provider == id }
            let estimate = feed.forecasts.first { $0.provider == id && (-300..<43_200).contains(now.timeIntervalSince($0.asOf)) }
            guard !rounds.isEmpty || estimate != nil else { return nil }
            return Row(id: id, provider: provider, rounds: rounds, estimate: estimate)
        }
    }
    private func note(_ value: String) -> some View {
        Text(value).font(.system(size: 11)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
    }

    private func disclaimer(_ list: [Row]) -> String {
        let limited = list.contains { $0.estimate?.lowConfidence == true }
        return (limited ? tr("Limited sample") + " · " : "") + tr("Estimated from public history, not an account timer.")
    }

    var body: some View {
        let list = rows
        let hasData = active && !list.isEmpty
        SettingsGroup {
            HStack(spacing: 10) {
                Text(tr("Platform resets")).font(.system(size: 15, weight: .semibold))
                if active && (feed.failed || feed.delayed) {
                    let warning = tr(feed.failed ? "Announcements unavailable" : "Some sources delayed")
                    Image(systemName: "exclamationmark.triangle").foregroundStyle(amber)
                        .help(warning)
                        .accessibilityLabel(warning)
                }
                if hasData && wide { note(disclaimer(list)) }
                Spacer(minLength: 0)
                if hasData {
                    Text(tr("Historical baseline")).font(.system(size: 11, weight: .medium)).foregroundStyle(.secondary)
                    Picker(tr("Forecast"), selection: $horizon) {
                        Text(wide ? tr("Next 24h") : "24h").tag(24)
                        Text(wide ? tr("Next 48h") : "48h").tag(48)
                    }
                    .pickerStyle(.segmented).controlSize(.small).labelsHidden().fixedSize()
                    .accessibilityLabel(tr("Forecast"))
                }
                if feed.enabled {
                    if let openSyncSettings {
                        Button(action: openSyncSettings) {
                            HStack(spacing: 5) {
                                Circle()
                                    .fill(stopped ? Color.orange : green)
                                    .frame(width: 6, height: 6)
                                Text(tr("Live feed"))
                                    .font(.system(size: 10.5, weight: .medium))
                                    .foregroundStyle(badgeHovered ? Color.primary : Color.secondary)
                            }
                            .padding(.horizontal, 7.5)
                            .padding(.vertical, 3.5)
                            .background(
                                Capsule().fill(Color.primary.opacity(badgeHovered ? 0.095 : 0.055))
                            )
                            .contentShape(Capsule())
                        }
                        .buttonStyle(.plain)
                        .onHover { badgeHovered = $0 }
                        .help(tr("Manage in Sync & Privacy") + "\n" + privacy)
                        .accessibilityLabel(tr("Live feed") + " · " + tr("Manage in Sync & Privacy"))
                    }
                } else {
                    Button(tr("Enable")) {
                        feed.setEnabled(true)
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .disabled(ProcessInfo.processInfo.arguments.contains("--demo"))
                    .help(privacy)
                }
            }
            if !active {
                note(stopped ? tr("Collection stopped") : privacy)
            } else if !hasData {
                if feed.failed { note(tr("Announcements unavailable")) }
                else if feed.updated == nil { ProgressView().controlSize(.small) }
                else { note(tr("No recent announcements")) }
            } else {
                if !wide { note(disclaimer(list)) }
                VStack(spacing: 0) {
                    ForEach(list) { row in
                        if row.id != list.first?.id { Divider().opacity(0.5).padding(.leading, 41) }
                        summary(row)
                        if opened == row.id { details(row) }
                    }
                }
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 10) {
                        attribution
                        Spacer(minLength: 0)
                        timestamp
                    }.fixedSize(horizontal: false, vertical: true)
                    VStack(alignment: .leading, spacing: 5) { attribution; timestamp }
                }
            }
        }
        .onChange(of: active) { if !active { opened = nil } }
    }

    @ViewBuilder private var timestamp: some View {
        if let stamp = feed.updated {
            note(tr("Updated %@", resetDateTime(stamp))).monospacedDigit().fixedSize()
        }
    }

    private var attribution: some View {
        HStack(spacing: 9) {
            Link("SI Resets", destination: URL(string: "https://si-resets.com/")!)
            Link("AI Resets", destination: URL(string: "https://airesets.dev/forecast/")!)
            Link("CC BY 4.0", destination: URL(string: "https://creativecommons.org/licenses/by/4.0/")!)
            Divider().frame(height: 10)
            Link("codex-reset.com", destination: URL(string: "https://codex-reset.com/")!)
        }
        .fixedSize().font(.system(size: 10.5, weight: .medium)).foregroundStyle(.secondary)
    }

    private func recovered(_ item: ResetNotice) -> Bool {
        guard item.scheduled != nil else { return false }
        let ids = Set(providers.filter { item.matches($0.id) }.map(\.id))
        return !ids.isEmpty && ids.isSubset(of: item.recoveredAccounts.union(recoveries(item).map(\.providerId)))
    }

    private func summary(_ row: Row) -> some View {
        let expanded = opened == row.id
        return Button {
            withAnimation(motion) { opened = expanded ? nil : row.id }
        } label: {
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 9) {
                    ProviderLogo(id: row.provider.id, name: row.title, shortName: row.provider.shortName,
                                 accent: row.provider.accent, size: 26)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(row.title).font(.system(size: 13, weight: .semibold)).lineLimit(1)
                        if let round = row.rounds.first {
                            note(caption(round)).fixedSize(horizontal: false, vertical: true)
                        }
                    }.frame(minWidth: wide ? 165 : 65, alignment: .leading)
                    Spacer(minLength: 0)
                    if wide {
                        if let item = row.rounds.first { stages(item) }
                        Spacer(minLength: 0)
                    }
                    if let current = row.rounds.first, recovered(current) {
                        Label(tr("Recovered locally"), systemImage: "checkmark.circle")
                            .foregroundStyle(green).font(.system(size: 12, weight: .medium))
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(width: wide ? 180 : 108, alignment: .trailing)
                    } else if let current = row.rounds.first, let score = current.activeScore(now) {
                        HStack(spacing: 8) {
                            Text(tr("Announcement confidence")).font(.system(size: 11, weight: .medium))
                                .fixedSize(horizontal: false, vertical: true)
                            Text(formatPercent(Double(score))).font(.system(size: wide ? 18 : 15, weight: .semibold, design: .rounded))
                                .monospacedDigit()
                        }
                        .foregroundStyle(amber)
                        .frame(width: wide ? 180 : 108, alignment: .trailing)
                        .help(tr("Based on a dated announcement, not a personal guarantee.") + " · codex-reset.com")
                    } else if let current = row.rounds.first, let deadline = current.scheduled, current.observedAt == nil, !current.conflict {
                        Text(tr(deadline > now ? "Scheduled reset" : "Expired"))
                            .foregroundStyle(deadline > now ? amber : Color.secondary).font(.system(size: 12, weight: .medium))
                            .frame(width: wide ? 180 : 108, alignment: .trailing)
                    } else {
                        probability(row.estimate)
                    }
                    Image(systemName: "chevron.forward")
                        .font(.system(size: 10, weight: .semibold)).foregroundStyle(.secondary)
                        .rotationEffect(.degrees(expanded ? (layoutDirection == .rightToLeft ? -90 : 90) : 0))
                }
                if !wide, let item = row.rounds.first { stages(item).padding(.leading, 35) }
            }
            .padding(.horizontal, 6).padding(.vertical, 9)
            .background(RoundedRectangle(cornerRadius: 9).fill(blue.opacity(expanded ? 0.09 : hovering == row.id ? 0.055 : 0)))
            .contentShape(Rectangle())
        }.buttonStyle(.plain)
        .onHover { inside in
            if inside { hovering = row.id } else if hovering == row.id { hovering = nil }
        }
        .accessibilityAddTraits(expanded ? .isSelected : [])
        .accessibilityHint(tr(expanded ? "Hide announcements" : "View announcements"))
    }

    private func caption(_ item: ResetNotice) -> String {
        if item.conflict { return tr("Sources disagree") }
        if recovered(item) { return tr("Weekly quota") + " · " + tr("On this Mac") }
        if let d = item.scheduled, item.observedAt == nil {
            return d > now ? tr("Check by %@", resetDateTime(d)) : tr("Awaiting observation")
        }
        if let d = item.expires, d < now { return item.category + " · " + tr("Expired") }
        if item.kind == .boost && item.provider == "grok" { return "Grok Bot · " + tr("Boost") }
        return [item.category, item.announcedAt.map { resetDateTime($0) }].compactMap { $0 }.joined(separator: " · ")
    }

    @ViewBuilder private func probability(_ forecast: ResetEstimate?) -> some View {
        if let f = forecast {
            let n = min(100, max(0, horizon == 24 ? f.p24 : f.p48))
            let percentText = formatPercent(Double(n))
            HStack(spacing: 10) {
                Capsule().fill(blue.opacity(0.15)).frame(width: wide ? 117 : 46, height: 5)
                    .overlay(alignment: .leading) {
                        Capsule().fill(blue).frame(width: (wide ? 117.0 : 46.0) * CGFloat(n) / 100)
                    }
                Text(percentText).font(.system(size: wide ? 18 : 15, weight: .semibold, design: .rounded))
                    .monospacedDigit().contentTransition(.numericText()).foregroundStyle(blue)
                    .frame(width: wide ? 53 : 46, alignment: .trailing)
            }
            .animation(motion, value: n)
            .help(model(f)).accessibilityLabel(tr("Forecast") + " · \(horizon)h · " + percentText)
        } else {
            note(tr("No forecast yet")).frame(width: wide ? 180 : 102, alignment: .trailing)
        }
    }


    private func recoveries(_ item: ResetNotice) -> [ResetEvent] {
        guard let events else { return [] }
        let local = events.filter { event in providers.contains { $0.id == event.providerId } }
        return ResetMatch.candidates(for: item, notices: notices, events: local, now: now)
    }

    private func stages(_ item: ResetNotice) -> some View {
        let match = recoveries(item).last
        let tracked = !item.conflict && (item.kind == .full || item.kind == .partial)
        return HStack(spacing: wide ? 6 : 5) {
            stage(tr("Announcement"), item.announcedAt, amber)
                .layoutPriority(1)
            if tracked {
                connector
                stage(tr("Observed elsewhere"), item.observedAt, blue)
                connector
                stage(tr("On this Mac"), match?.date, green)
            } else {
                connector
                if item.conflict { note(tr("Sources disagree")) }
                else if let end = item.expires { note(tr("Use by %@", resetDateTime(end))) }
                else { note(item.category) }
                Spacer(minLength: 0)
            }
        }.frame(width: wide ? 331 : nil, alignment: .leading)
    }
    private var connector: some View {
        Capsule().fill(Color.secondary.opacity(0.25)).frame(minWidth: 7, maxWidth: 14, minHeight: 1, maxHeight: 1)
    }
    private func stage(_ text: String, _ date: Date?, _ color: Color) -> some View {
        HStack(spacing: 5) {
            Image(systemName: date == nil ? "circle" : "checkmark.circle.fill")
                .font(.system(size: 12, weight: .medium))
            Text(text).font(.system(size: 11, weight: .medium))
                .fixedSize(horizontal: false, vertical: true)
                .multilineTextAlignment(.leading)
                .layoutPriority(1)
        }.foregroundStyle(date == nil ? Color.secondary : color)
          .help(text + " · " + (date.map { resetDateTime($0) } ?? "—"))
          .accessibilityElement(children: .combine)
          .accessibilityLabel(text + " · " + (date.map { resetDateTime($0) } ?? "—"))
    }
    private func model(_ f: ResetEstimate) -> String {
        let name = f.source == .codex ? "codex-reset.com" : "AI Resets"
        let scope = tr(f.scope == .full ? "Full resets only" : "Includes banked resets")
        let sample = f.samples.map { "n = \($0)" }
        let baseline: String? = if f.basis == .official_announcement, let h24 = f.historicalP24, let h48 = f.historicalP48 {
            "\(tr("Historical baseline")) 24h \(formatPercent(Double(h24))) · 48h \(formatPercent(Double(h48)))"
        } else {
            nil
        }
        return [name, baseline, f.source == .history ? tr("90-day frequency") : nil, scope, sample,
                f.lowConfidence ? tr("Limited sample") : nil, resetDateTime(f.asOf)]
            .compactMap { $0 }.joined(separator: " · ")
    }

    private func details(_ row: Row) -> some View {
        let layout = wide && row.rounds.count == 2
            ? AnyLayout(HStackLayout(alignment: .top, spacing: 20))
            : AnyLayout(VStackLayout(alignment: .leading, spacing: 10))
        return VStack(alignment: .leading, spacing: 9) {
            layout {
                ForEach(row.rounds) { item in
                    roundDetails(item, previous: item.id != row.rounds.first?.id)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            if let f = row.estimate {
                if !row.rounds.isEmpty { Divider().opacity(0.6) }
                let isOfficial = f.basis == .official_announcement
                let label = tr(isOfficial ? "Official announcement" : "Historical baseline")
                let axis = wide ? AnyLayout(HStackLayout(spacing: 13)) : AnyLayout(VStackLayout(alignment: .leading, spacing: 5))
                axis {
                    Text("\(label)   24h  \(formatPercent(Double(f.p24)))   ·   48h  \(formatPercent(Double(f.p48)))")
                        .fontWeight(.semibold).foregroundStyle(isOfficial ? amber : blue).fixedSize()
                    note(model(f))
                }
            }
        }
        .font(.system(size: 12)).monospacedDigit()
        .padding(.leading, wide ? 41 : 6).padding(.trailing, 7).padding(.vertical, 10)
    }

    private func roundDetails(_ item: ResetNotice, previous: Bool) -> some View {
        let match = recoveries(item)
        let sources = item.sources.map { $0 == "si" ? "SI Resets" : ($0 == "ai" ? "AI Resets" : "codex-reset.com") }
        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                if previous { Text(tr("Earlier round")).foregroundStyle(.secondary) }
                Text(item.category).fontWeight(.semibold)
                if item.conflict { note(tr("Sources disagree")) }
                else if recovered(item) { Text(tr("Recovered locally")).foregroundStyle(green) }
                else if let score = item.activeScore(now) {
                    Text(tr("Announcement confidence") + " · " + formatPercent(Double(score))).foregroundStyle(amber)
                } else if item.provisional { note(tr("Waiting for confirmation")) }
                Spacer(minLength: 0)
                if let url = item.link {
                    Link(destination: url) {
                        Label(tr("Original post"), systemImage: "arrow.up.right").foregroundStyle(blue)
                    }
                }
            }
            let announcement = item.announcedAt.map { resetDateTime($0) } ?? "—"
            note(tr("Announcement") + " · " + announcement + "  ·  " + sources.joined(separator: " + "))
            if let t = item.scheduled { note(tr("Announced deadline") + " · " + resetDateTime(t)) }
            if !recovered(item), item.activeScore(now) != nil {
                note("codex-reset.com · " + tr("Based on a dated announcement, not a personal guarantee."))
            }
            if let t = item.expires { note(tr("Use by %@", resetDateTime(t)) + (t <= now ? " · " + tr("Expired") : "")) }
            if !item.conflict && (item.kind == .full || item.kind == .partial) {
                let observed = item.observedAt.map { resetDateTime($0) } ?? "—"
                let waiting = (item.provisional || (item.scheduled.map { $0 > now } ?? false)) && item.observedAt == nil
                let local = match.isEmpty ? (events == nil || waiting ? "—" : tr("No matching recovery")) : tr("Same window as a local recovery")
                note(tr("Observed elsewhere") + " · " + observed + "    " + tr("On this Mac") + " · " + local)
                ForEach(match) { event in
                    let name = providers.first { $0.id == event.providerId }?.nameBesideMark ?? item.title
                    let change = "\u{2066}\(formatPercent(Double(event.beforeRemaining))) → \(formatPercent(Double(event.afterRemaining)))\u{2069}"
                    Text("\(name) · \(meterName(event.windowId)) · \(change) · \(resetDateTime(event.date))")
                        .font(.system(size: 11, weight: .medium)).foregroundStyle(green)
                }
            }
        }
    }
}
