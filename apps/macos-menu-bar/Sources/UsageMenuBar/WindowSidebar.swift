import SwiftUI

// The dashboard window's sidebar: every page the window has, in three
// groups. Usage lists each plan with what is left of it; Details holds the
// token and history pages; Settings lists the settings sections. Narrow
// windows get it as a rail of icons.
struct WindowSidebar: View {
    @ObservedObject var store: UsageStore
    @Binding var page: PanelPage
    @Binding var section: SettingsSection
    let plans: [UsageProvider]
    let prepaid: [UsageProvider]
    let rail: Bool

    static let width: CGFloat = 200
    static let railWidth: CGFloat = 56
    // The window's close, minimize and zoom buttons sit over the sidebar's top.
    static let titleBarRoom: CGFloat = 46

    var body: some View {
        VStack(spacing: 0) {
            ScrollView {
                VStack(alignment: .leading, spacing: 1) {
                    heading(tr("Usage"))
                    item(.overview, tr("Overview")) { SymbolTile(symbol: "square.grid.2x2.fill", tint: Color(white: 0.42)) }
                    ForEach(plans) { provider in
                        item(.detail(provider.id), provider.name, trailing: left(provider)) { ProviderLogo(provider: provider, size: 20) }
                    }
                    if let first = prepaid.first {
                        item(.prepaid, tr("Pay-as-you-go"), trailing: balance) { ProviderLogo(provider: first, size: 20) }
                    }
                    heading(tr("Details"))
                    item(.tokens, tr("Token usage")) { SymbolTile(symbol: "sum", tint: Color(red: 0.76, green: 0.48, blue: 0.17)) }
                    item(.history, tr("History")) { SymbolTile(symbol: "chart.xyaxis.line", tint: Color(red: 0.18, green: 0.56, blue: 0.51)) }
                    row(selected: false, title: "AI Usage League", trailing: nil, go: {
                        if let url = URL(string: "http://127.0.0.1:4317/league/") { NSWorkspace.shared.open(url) }
                    }) { SymbolTile(symbol: "trophy.fill", tint: Color(red: 0.76, green: 0.48, blue: 0.17)) }
                    heading(tr("Settings"))
                    ForEach(SettingsSection.allCases) { choice in
                        row(selected: page == .settings && section == choice, title: choice.title, trailing: nil, go: {
                            section = choice
                            page = .settings
                        }) { SymbolTile(symbol: choice.symbol, tint: choice.tint) }
                    }
                }
                .padding(.horizontal, rail ? 8 : 10)
                .padding(.bottom, 10)
            }
            Divider().opacity(0.6)
            footer
        }
        .padding(.top, Self.titleBarRoom)
        .frame(width: rail ? Self.railWidth : Self.width)
        .background(Color.primary.opacity(0.035))
        .overlay(alignment: .trailing) { Rectangle().fill(Color.primary.opacity(0.08)).frame(width: 1) }
    }

    @ViewBuilder private func heading(_ title: String) -> some View {
        if rail {
            Divider().opacity(0.5).padding(.vertical, 7)
        } else {
            Text(title)
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(.secondary)
                .padding(.horizontal, 8)
                .padding(.top, 12)
                .padding(.bottom, 4)
        }
    }

    private func item<Icon: View>(_ target: PanelPage, _ title: String, trailing: (String, Color)? = nil,
                                  @ViewBuilder icon: () -> Icon) -> some View {
        row(selected: page == target, title: title, trailing: trailing, go: { page = target }, icon: icon)
    }

    private func row<Icon: View>(selected: Bool, title: String, trailing: (String, Color)?, go: @escaping () -> Void,
                                 @ViewBuilder icon: () -> Icon) -> some View {
        Button(action: go) {
            HStack(spacing: 9) {
                icon()
                if !rail {
                    Text(title).font(.system(size: 13)).lineLimit(1)
                    Spacer(minLength: 4)
                    if let (text, color) = trailing {
                        Text(text).font(.system(size: 11, weight: .medium)).monospacedDigit().foregroundStyle(color)
                    }
                }
            }
            .padding(.horizontal, rail ? 0 : 8)
            .frame(maxWidth: .infinity, minHeight: 30, alignment: rail ? .center : .leading)
            .background(RoundedRectangle(cornerRadius: 8).fill(Color.primary.opacity(selected ? 0.13 : 0)))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(title)
        .accessibilityLabel(trailing.map { "\(title), \($0.0)" } ?? title)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    // What is left of a plan's first limit, as on its card; red once any of
    // its limits reaches the alert line.
    private func left(_ provider: UsageProvider) -> (String, Color) {
        guard provider.state == "ready" else { return ("—", .orange) }
        let rows = keptGauge(provider, order: UserDefaults.standard.string(forKey: KeptOrder.ringsKey(provider.id)))?.rows ?? []
        let first = rows.first?.ring.remainingPercent ?? provider.primaryWindow?.remainingPercent
        let alert = rows.contains { $0.ring.usedPercent >= Double(store.notificationThreshold) }
        return (formatPercent(first), alert ? gaugeAlertColor : provider.isStale ? .orange : .secondary)
    }

    private var balance: (String, Color)? {
        guard prepaid.count == 1, let balance = prepaid.first?.balance else { return nil }
        return (formatBalance(balance), .secondary)
    }

    private var footer: some View {
        let health = CollectorHealth(store: store)
        return Button {
            section = .sources
            page = .settings
        } label: {
            HStack(spacing: 7) {
                Circle().fill(health.color).frame(width: 7, height: 7)
                if !rail {
                    Text(health.short).font(.system(size: 11)).foregroundStyle(.secondary).lineLimit(1)
                    Spacer(minLength: 0)
                }
            }
            .frame(maxWidth: .infinity, minHeight: 34, alignment: rail ? .center : .leading)
            .padding(.horizontal, rail ? 0 : 18)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(health.long)
    }
}

// A white symbol on a small coloured square, as in System Settings.
struct SymbolTile: View {
    let symbol: String
    let tint: Color

    var body: some View {
        Image(systemName: symbol)
            .font(.system(size: 10.5, weight: .semibold))
            .foregroundStyle(.white)
            .frame(width: 20, height: 20)
            .background(RoundedRectangle(cornerRadius: 5).fill(tint))
            .overlay(RoundedRectangle(cornerRadius: 5).strokeBorder(Color.white.opacity(0.16), lineWidth: 0.5))
    }
}

// How the collector is doing: a colour, a word, the word with the time of
// the last round (for the sidebar), and a sentence.
@MainActor
struct CollectorHealth {
    let color: Color
    let word: String
    let short: String
    let long: String

    init(store: UsageStore) {
        let time = store.lastUpdated.map { $0.formatted(.dateTime.hour().minute().locale(AppLanguage.current.locale)) } ?? ""
        let attention = store.providers.filter(\.isDegraded).count
        if ProcessInfo.processInfo.arguments.contains("--demo") {
            (color, word, long) = (.green, tr("Collecting normally"), tr("Offline demo · synthetic data"))
        } else if let failure = store.activeCollectorFailure ?? store.errorMessage {
            (color, word, long) = (.red, tr("Not answering"), failure)
        } else if store.lastUpdated == nil {
            (color, word, long) = (.secondary, tr("Starting"), tr("Collector is starting…"))
        } else if store.collectorIsStalled {
            (color, word, long) = (.orange, tr("Stalled"), tr("Collector stalled · last cycle %@", time))
        } else if attention > 0 {
            (color, word, long) = (.orange, tr("%d need attention", attention), tr("Collector running"))
        } else {
            (color, word, long) = (.green, tr("Collecting normally"), tr("Collector running"))
        }
        short = time.isEmpty || store.lastUpdated == nil ? word : "\(word) · \(time)"
    }
}

// Classify by the full allowance period, never by the time left.
func upcomingWeeklyReset(_ ring: GaugeRing, now: Date) -> Date? {
    if let seconds = ring.durationSeconds {
        guard seconds == 7 * 86_400 else { return nil }
    } else {
        guard ring.windowId == "weekly" || ring.windowId.hasSuffix("_weekly") else { return nil }
    }
    guard let date = ringResetDate(ring), date > now else { return nil }
    return date
}

// Above the cards in the window: is collection working, which weekly limit resets
// next, which have reached the alert line, and when the next read is.
struct OverviewStatusStrip: View {
    @ObservedObject var store: UsageStore
    let plans: [UsageProvider]
    let prepaid: [UsageProvider]
    @AppStorage(GlassTint.preferenceKey) private var glassTint = GlassTint.standard

    private struct Limit {
        let provider: UsageProvider
        let caption: String
        let ring: GaugeRing
    }

    private var limits: [Limit] {
        plans.flatMap { provider -> [Limit] in
            guard let (gauge, rows) = keptGauge(provider, order: UserDefaults.standard.string(forKey: KeptOrder.ringsKey(provider.id))) else { return [] }
            return rows.map { Limit(provider: provider, caption: gaugeHeroCaption(gauge, pool: $0.pool, ring: $0.ring), ring: $0.ring) }
        }
    }

    var body: some View {
        let health = CollectorHealth(store: store)
        let limits = limits
        let now = Date()
        let next = limits.compactMap { limit in
            upcomingWeeklyReset(limit.ring, now: now).map { (limit, $0) }
        }
            .min { $0.1 < $1.1 }
        let threshold = Double(store.notificationThreshold)
        let alerts = limits.filter { $0.ring.usedPercent >= threshold }
        let alertPlans = Set(alerts.map(\.provider.id)).count
        let sources = plans.count + prepaid.count
        LazyVGrid(columns: [GridItem(.adaptive(minimum: 180), spacing: 16, alignment: .topLeading)], alignment: .leading, spacing: 12) {
            cell(tr("Collector"), value: health.word, valueColor: health.color == .green ? .primary : health.color,
                 caption: store.lastUpdated.map { tr("%d sources · round done at %@", sources, $0.formatted(.dateTime.hour().minute().locale(AppLanguage.current.locale))) } ?? health.long,
                 dot: health.color)
            if let (limit, date) = next {
                cell(tr("Next weekly reset"), value: limit.provider.name,
                     caption: tr("in %@ · %@", localizedShortDuration(date.timeIntervalSince(now)),
                                 date.formatted(.dateTime.month(.abbreviated).day().hour().minute().locale(AppLanguage.current.locale))))
            } else {
                cell(tr("Next weekly reset"), value: "—", caption: tr("No weekly reset scheduled"))
            }
            cell(tr("At the alert line"), value: alertPlans == 0 ? tr("None") : alertPlans == 1 ? tr("1 plan") : tr("%d plans", alertPlans), valueColor: alertPlans > 0 ? gaugeAlertColor : .primary,
                 caption: alerts.isEmpty ? tr("Every plan has room")
                    : alerts.map { tr("%@ at %d%% used", "\($0.provider.name) \($0.caption)", Int($0.ring.usedPercent.rounded())) }.joined(separator: "\n"))
            TimelineView(.periodic(from: .now, by: 1)) { context in
                let seconds = store.nextTimedRead.map { max(0, Int($0.timeIntervalSince(context.date).rounded())) }
                cell(tr("Auto refresh"), value: tr("Every 60 seconds"),
                     caption: seconds.map { tr("Next read in %ds", $0) } ?? "—")
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(GlassCardBackground(tint: glassTint))
        .overlay(GlassSheen())
    }

    private func cell(_ title: String, value: String, valueColor: Color = .primary, caption: String, dot: Color? = nil) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(title).font(.system(size: 10.5)).foregroundStyle(.secondary)
            HStack(spacing: 6) {
                if let dot { Circle().fill(dot).frame(width: 7, height: 7) }
                Text(value).font(.system(size: 13, weight: .semibold)).foregroundStyle(valueColor).lineLimit(1)
            }
            Text(caption).font(.system(size: 10.5)).foregroundStyle(.secondary)
                .lineLimit(3).fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

// The window's pay-as-you-go page: each balance with what it has cost lately.
struct PrepaidPage: View {
    let providers: [UsageProvider]

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            ForEach(providers) { provider in
                VStack(alignment: .leading, spacing: 8) {
                    PrepaidBalanceItem(provider: provider)
                    ProviderRow(provider: provider)
                }
            }
        }
        .frame(maxWidth: 560, alignment: .leading)
    }
}
