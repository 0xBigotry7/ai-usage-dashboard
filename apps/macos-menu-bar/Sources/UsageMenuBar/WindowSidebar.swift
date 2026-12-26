import AppKit
import SwiftUI

// The dashboard window's sidebar: every page the window has, in three
// groups. Usage lists each plan with what is left of it; Details holds the
// token and history pages; Settings lists the settings sections. Its edge
// can be dragged; at its narrowest it is a rail of icons.
//
// Every icon is a plain grey outline, a plan's mark included. The line under
// the pointer shows its icon in colour; the open page's line also gets a
// plate behind it.
struct WindowSidebar: View {
    @ObservedObject var store: UsageStore
    @AppStorage("League.feature.enabled") private var leagueEnabled = false
    @Binding var page: PanelPage
    @Binding var section: SettingsSection
    let plans: [UsageProvider]
    let prepaid: [UsageProvider]
    let width: CGFloat
    let dragEdge: (CGFloat) -> Void
    let dropEdge: () -> Void
    let fitEdge: () -> Void
    @ObservedObject private var updates = Updater.shared
    @State private var pointed: String?
    @State private var edgePointed = false
    @Environment(\.layoutDirection) private var layoutDirection

    private static func planName(_ provider: UsageProvider) -> String {
        if let number = provider.accountNumber, provider.accountAlias?.isEmpty != false {
            return provider.plainName + " #" + String(number)
        }
        return provider.nameBesideMark
    }

    private var rail: Bool { width <= SidebarWidth.rail }

    // The window's close, minimize and zoom buttons sit over the sidebar's top.
    static let titleBarRoom: CGFloat = 46

    var body: some View {
        VStack(spacing: 0) {
            ScrollView {
                VStack(alignment: .leading, spacing: 1) {
                    heading(tr("Usage"))
                    item(.overview, tr("Overview")) { SidebarSymbol(symbol: "square.grid.2x2", tint: PageTint.overview, lit: $0) }
                    ForEach(plans) { provider in
                        item(.detail(provider.id), Self.planName(provider), full: provider.name, trailing: left(provider)) {
                            SidebarMark(provider: provider, lit: $0)
                        }
                    }
                    if !prepaid.isEmpty {
                        item(.prepaid, tr("Pay-as-you-go"), trailing: Self.balance(prepaid)) { SidebarSymbol(symbol: "creditcard", tint: PageTint.payAsYouGo, lit: $0) }
                    }
                    heading(tr("Details"))
                    item(.tokens, tr("Token usage")) { SidebarSymbol(symbol: "chart.bar.xaxis", tint: PageTint.tokens, lit: $0) }
                    item(.history, tr("History")) { SidebarSymbol(symbol: "chart.line.uptrend.xyaxis", tint: PageTint.history, lit: $0) }
                    item(.resets, tr("Reset calendar")) { SidebarSymbol(symbol: "calendar.badge.clock", tint: PageTint.history, lit: $0) }
                    if leagueEnabled {
                        item(.league, "AI Usage League") { SidebarSymbol(symbol: "trophy", tint: Color(red: 0.76, green: 0.48, blue: 0.17), lit: $0) }
                    }
                    heading(tr("Settings"))
                    ForEach(SettingsSection.allCases) { choice in
                        row(id: "settings." + choice.rawValue, selected: page == .settings && section == choice, title: choice.title,
                            trailing: nil, go: {
                            section = choice
                            page = .settings
                        }) { SidebarSymbol(symbol: choice.symbol, tint: choice.tint, lit: $0) }
                    }
                }
                .padding(.horizontal, rail ? 8 : 10)
                .padding(.bottom, 10)
            }
            Divider().opacity(0.6)
            footer
        }
        .padding(.top, Self.titleBarRoom)
        .frame(width: width)
        .background(Color.primary.opacity(0.035))
        .overlay(alignment: .trailing) {
            Rectangle().fill(Color.primary.opacity(edgePointed ? 0.3 : 0.08)).frame(width: 1)
                // The rail's edge would run through the zoom button.
                .padding(.top, rail && layoutDirection == .leftToRight ? Self.titleBarRoom : 0)
                .animation(.easeOut(duration: 0.12), value: edgePointed)
        }
        .overlay(alignment: .trailing) {
            SidebarEdge(width: width, dragged: dragEdge, dropped: dropEdge, fit: fitEdge) { edgePointed = $0 }
                .frame(width: 9)
                .offset(x: 4)
                .help(tr("Drag to resize; double-click to fit the names"))
                .accessibilityElement()
                .accessibilityLabel(tr("Sidebar width"))
                .accessibilityValue("\(Int(width))")
                .accessibilityAdjustableAction { direction in
                    guard direction == .increment || direction == .decrement else { return }
                    dragEdge(SidebarWidth.stepped(from: width, wider: direction == .increment))
                    dropEdge()
                }
                .accessibilityAction(named: tr("Fit the names"), fitEdge)
        }
    }

    // The width at which no name is cut short: the widest line, with the
    // room `row` puts around it. Rounded up, so that a balance gaining a
    // digit does not move the page.
    static func fittingWidth(store: UsageStore, plans: [UsageProvider], prepaid: [UsageProvider]) -> CGFloat {
        func measure(_ text: String, _ size: CGFloat, _ weight: NSFont.Weight) -> CGFloat {
            (text as NSString).size(withAttributes: [.font: NSFont.monospacedDigitSystemFont(ofSize: size, weight: weight)]).width.rounded(.up)
        }
        func line(_ title: String, _ trailing: String? = nil) -> CGFloat {
            36 + 20 + 9 + measure(title, 13, .regular) + 13 + (trailing.map { 9 + measure($0, 11, .medium) } ?? 0) + 6
        }
        let league = UserDefaults.standard.bool(forKey: "League.feature.enabled") ? ["AI Usage League"] : []
        let pages = [tr("Overview"), tr("Token usage"), tr("History"), tr("Reset calendar")] + league + SettingsSection.allCases.map(\.title)
        let widest = max(pages.map { line($0) }.max() ?? 0,
                         plans.map { line(Self.planName($0), formatPercent(100)) }.max() ?? 0,
                         prepaid.isEmpty ? 0 : line(tr("Pay-as-you-go"), balance(prepaid)?.0))
        return min(SidebarWidth.widest, max(200, (widest / 10).rounded(.up) * 10))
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

    private func item<Icon: View>(_ target: PanelPage, _ title: String, full: String? = nil, trailing: (String, Color)? = nil,
                                  @ViewBuilder icon: (Bool) -> Icon) -> some View {
        row(id: String(describing: target), selected: page == target, title: title, full: full, trailing: trailing, go: { page = target }, icon: icon)
    }

    // `full` is the name to give in the tooltip and to VoiceOver, where the
    // icon says part of it. `icon` is told whether to light up: under the
    // pointer, or the open page.
    private func row<Icon: View>(id: String, selected: Bool, title: String, full: String? = nil, trailing: (String, Color)?,
                                 go: @escaping () -> Void, @ViewBuilder icon: (Bool) -> Icon) -> some View {
        let spoken = full ?? title
        return Button(action: go) {
            HStack(spacing: 9) {
                icon(selected || pointed == id)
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
        .onHover { inside in
            if inside { pointed = id } else if pointed == id { pointed = nil }
        }
        .help(spoken)
        .accessibilityLabel(trailing.map { "\(spoken), \($0.0)" } ?? spoken)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    // What is left of a plan's first limit, as on its card; red once any of
    // its limits reaches the alert line.
    private func left(_ provider: UsageProvider) -> (String, Color) {
        guard provider.state == "ready" else { return ("—", .orange) }
        let rows = keptGauge(provider, order: UserDefaults.standard.string(forKey: KeptOrder.ringsKey(provider.id)))?.rows ?? []
        let alert = rows.contains { $0.ring.usedPercent >= Double(store.notificationThreshold) }
        return (formatPercent(headlineRemaining(provider)), alert ? alertText : provider.isStale ? warningText : .secondary)
    }

    private static func balance(_ prepaid: [UsageProvider]) -> (String, Color)? {
        guard prepaid.count == 1, let balance = prepaid.first?.balance else { return nil }
        return (formatBalance(balance), .secondary)
    }

    // The switch that starts and stops collecting, with how it is going,
    // then a few things to reach from anywhere: a waiting update and the
    // project's source. A narrow window stacks them.
    private var footer: some View {
        let health = CollectorHealth(store: store)
        let toggle = Toggle(tr("Collect usage"), isOn: Binding(
            get: { health.switchedOn },
            set: { store.setCollecting($0) }
        ))
        .toggleStyle(.switch)
        .controlSize(.mini)
        .labelsHidden()
        .help(health.switchHelp)
        let buttons = Group {
            if let offer = updates.offer {
                footerButton("arrow.down.circle.fill", tint: .accentColor,
                             help: tr("Version %@ is available", offer.version)) {
                    section = .general
                    page = .settings
                }
            }
            footerButton(mark: "github", help: tr("View the source on GitHub")) {
                if let url = URL(string: "https://github.com/\(updates.repository)") { NSWorkspace.shared.open(url) }
            }
        }
        return Group {
            if rail {
                VStack(spacing: 6) {
                    toggle.padding(.bottom, 2)
                    buttons
                }
                .padding(.vertical, 10)
            } else {
                HStack(spacing: 2) {
                    toggle
                    Text(health.short).font(.system(size: 11))
                        .foregroundStyle(health.switchedOn || health.stopped ? Color.secondary : Color.red)
                        .lineLimit(1).minimumScaleFactor(0.85).padding(.leading, 6)
                        .help(health.switchHelp)
                    Spacer(minLength: 2)
                    buttons
                }
                .padding(.leading, 14).padding(.trailing, 8)
                .frame(minHeight: 34)
            }
        }
        .frame(maxWidth: .infinity)
    }

    private func footerButton(_ symbol: String? = nil, mark: String? = nil, tint: Color? = nil, help: String,
                              action: @escaping () -> Void) -> some View {
        let id = "footer." + (symbol ?? mark ?? "")
        let lit = pointed == id
        return Button(action: action) {
            Group {
                if let symbol {
                    Image(systemName: symbol).font(.system(size: 13, weight: .regular))
                } else if let mark, let image = BrandAssets.image(for: mark) {
                    Image(nsImage: image).renderingMode(.template).resizable().scaledToFit().frame(width: 13, height: 13)
                }
            }
            .foregroundStyle(tint ?? (lit ? Color.primary : Color.secondary))
            .frame(width: 22, height: 22)
            .background(RoundedRectangle(cornerRadius: 6).fill(Color.primary.opacity(lit ? 0.08 : 0)))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(help)
        .accessibilityLabel(help)
        .onHover { pointed = $0 ? id : (pointed == id ? nil : pointed) }
    }
}

// A page's symbol in a sidebar or a row of tabs: a plain outline, grey until
// `lit`, then in the page's own colour.
struct SidebarSymbol: View {
    let symbol: String
    let tint: Color
    let lit: Bool

    var body: some View {
        Image(systemName: symbol)
            .font(.system(size: 14))
            .foregroundStyle(lit ? AnyShapeStyle(tint) : AnyShapeStyle(.secondary))
            .frame(width: 20, height: 20)
            .animation(.easeOut(duration: 0.12), value: lit)
    }
}

// A plan's mark in the sidebar: grey like the other icons until `lit`, then
// in the brand's colour. No plate, unlike the mark on the cards.
struct SidebarMark: View {
    let provider: UsageProvider
    let lit: Bool
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let brand = BrandAssets.tint(id: provider.id, fallback: provider.accent, dark: colorScheme == .dark)
        Group {
            if let image = BrandAssets.image(for: provider.id) {
                Image(nsImage: image).resizable().renderingMode(.template).scaledToFit().frame(width: 15, height: 15)
            } else {
                Text(provider.shortName).font(.system(size: 9, weight: .bold))
            }
        }
        .foregroundStyle(lit ? AnyShapeStyle(brand) : AnyShapeStyle(.secondary))
        .frame(width: 20, height: 20)
        .accountBadge(provider.accountNumber, size: 11, fill: lit ? brand : Color(white: colorScheme == .dark ? 0.66 : 0.45), overhang: 1.5)
        .animation(.easeOut(duration: 0.12), value: lit)
    }
}

// The colour each page's icon lights up in: one hue per page, a shade
// lighter on dark backgrounds than on light ones.
enum PageTint {
    static let overview = Color.primary
    static let payAsYouGo = shade(dark: 0x55C98A, light: 0x2E9E63)
    static let tokens = shade(dark: 0xE5A04B, light: 0xC27C1A)
    static let history = shade(dark: 0x45C2E0, light: 0x1F8FB0)
    static let general = shade(dark: 0xFF7A70, light: 0xD9483E)
    static let appearance = shade(dark: 0x6F9BFF, light: 0x3B6FE0)
    static let otherPlaces = shade(dark: 0xF27EC2, light: 0xC8479A)
    static let sources = shade(dark: 0xB07CF0, light: 0x8A52CF)

    private static func shade(dark: Int, light: Int) -> Color {
        func color(_ rgb: Int) -> NSColor {
            NSColor(srgbRed: CGFloat((rgb >> 16) & 0xFF) / 255, green: CGFloat((rgb >> 8) & 0xFF) / 255,
                    blue: CGFloat(rgb & 0xFF) / 255, alpha: 1)
        }
        return Color(nsColor: NSColor(name: nil) { appearance in
            appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? color(dark) : color(light)
        })
    }
}

// How the collector is doing: a colour, a word, a short line for the
// sidebar's switch, and a sentence. A collector the user stopped is never
// an error; it says so and when its last reading is from.
@MainActor
struct CollectorHealth {
    let color: Color
    let word: String
    let short: String
    let long: String
    let stopped: Bool
    // Off when the user stopped collecting, and when the collector isn't
    // answering; turning it on then starts the collector again.
    let switchedOn: Bool

    init(store: UsageStore) {
        let time = store.lastUpdated.map { $0.formatted(.dateTime.hour().minute().locale(AppLanguage.current.locale)) }
        let attention = store.providers.filter(\.isDegraded).count
        stopped = store.collectionStopped
        switchedOn = !store.collectionStopped && !store.collectorNotAnswering
        if store.collectionStopped {
            (color, word) = (.secondary, tr("Collection stopped"))
            long = time.map { tr("Collection stopped · data from %@", $0) } ?? tr("Collection stopped")
            short = word
            return
        }
        let demo = ProcessInfo.processInfo.arguments.contains("--demo")
        let starting = !demo && (store.lastUpdated == nil || store.awaitingCollector)
        if demo {
            (color, word, long) = (.green, tr("Collecting normally"), tr("Offline demo · synthetic data"))
        } else if store.collectorNotAnswering {
            (color, word, long) = (.red, tr("Not answering"),
                                   store.activeCollectorFailure ?? store.errorMessage ?? tr("Local collector disconnected"))
        } else if let problem = store.errorMessage {
            (color, word, long) = (.orange, tr("Needs attention"), problem)
        } else if starting {
            (color, word, long) = (.secondary, tr("Starting"), DesktopPreferences.shared.issue ?? tr("Collector is starting…"))
        } else if store.collectorIsStalled {
            (color, word, long) = (.orange, tr("Stalled"), tr("Collector stalled · last cycle %@", time ?? "—"))
        } else if attention > 0 {
            (color, word, long) = (.orange, attention == 1 ? tr("%d needs attention", 1) : tr("%d need attention", attention), tr("Collector running"))
        } else {
            (color, word, long) = (.green, tr("Collecting normally"), tr("Collector running"))
        }
        // The sidebar's line is about the switch; each card shows its own trouble.
        if !switchedOn {
            short = tr("Not answering")
        } else if starting {
            short = tr("Starting")
        } else if store.collectorIsStalled, let time {
            short = "\(tr("Stalled")) · \(time)"
        } else {
            short = time.map { tr("Collecting · %@", $0) } ?? tr("Starting")
        }
    }

    // What the switch does from here.
    var switchHelp: String {
        if stopped { return long + "\n" + tr("Turn on to start the collector again.") }
        if !switchedOn { return long + "\n" + tr("Turn on to restart the collector.") }
        return long + "\n" + tr("Turn off to stop the collector; the cards keep their last reading.")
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
        guard !store.collectionStopped else { return [] }
        let now = Date()
        return plans.flatMap { provider -> [Limit] in
            guard !provider.isDegraded, let (gauge, rows) = keptGauge(provider, order: UserDefaults.standard.string(forKey: KeptOrder.ringsKey(provider.id))) else { return [] }
            let merged = store.mergedSources(into: provider.id)
            return rows.compactMap { row in
                if let reset = ringResetDate(row.ring), reset <= now { return nil }
                if merged.first(where: { $0.id == row.ring.source })?.isDegraded == true { return nil }
                return Limit(provider: provider, caption: gaugeCaptionInSentence(gauge, pool: row.pool, ring: row.ring), ring: row.ring)
            }
        }
    }

    // One row that fills the strip where four cells fit, as many as fit to a
    // row where they don't.
    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(alignment: .top, spacing: 16) { cells }
            LazyVGrid(columns: [GridItem(.adaptive(minimum: Self.cellWidth), spacing: 16, alignment: .topLeading)], alignment: .leading, spacing: 12) { cells }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(GlassCardBackground(tint: glassTint))
        .overlay(GlassSheen())
    }

    private static let cellWidth: CGFloat = 180

    @ViewBuilder private var cells: some View {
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
        let time = store.lastUpdated.map { $0.formatted(.dateTime.hour().minute().locale(AppLanguage.current.locale)) }
        cell(tr("Collector"), value: health.word, valueColor: health.color == .green || health.stopped ? .primary : health.color,
             caption: health.stopped ? time.map { tr("Data from %@", $0) } ?? health.long
                : time.map { sources == 1 ? tr("1 source · round done at %@", $0) : tr("%d sources · round done at %@", sources, $0) } ?? health.long,
             dot: health.color)
        if let (limit, date) = next {
            cell(tr("Next weekly reset"), value: limit.provider.name,
                 caption: tr("in %@ · %@", localizedShortDuration(date.timeIntervalSince(now)), ringResetWhen(limit.ring) ?? "—"))
        } else {
            cell(tr("Next weekly reset"), value: "—", caption: tr("No weekly reset scheduled"))
        }
        let alertLines = alerts.map { tr("%@ at %d%% used", "\($0.provider.name) \($0.caption)", Int($0.ring.usedPercent.rounded())) }
        cell(tr("At the alert line"), value: alertPlans == 0 ? tr("None") : alertPlans == 1 ? tr("1 plan") : tr("%d plans", alertPlans), valueColor: alertPlans > 0 ? alertText : .primary,
             caption: alerts.isEmpty ? tr("Every plan has room") : nil, lines: alertLines)
            .help(alertLines.joined(separator: "\n"))
        if store.collectionStopped {
            cell(tr("Auto refresh"), value: tr("Off"), caption: tr("Turn it on at the bottom of the sidebar"))
        } else {
            TimelineView(.periodic(from: .now, by: 1)) { context in
                let seconds = store.nextTimedRead.map { max(0, Int($0.timeIntervalSince(context.date).rounded())) }
                cell(tr("Auto refresh"), value: tr("Every 60 seconds"),
                     caption: seconds.map { tr("Next read in %ds", $0) } ?? "")
            }
        }
    }

    private func cell(_ title: String, value: String, valueColor: Color = .primary, caption: String?, lines: [String] = [], dot: Color? = nil) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(title).font(.system(size: 10.5)).foregroundStyle(.secondary)
            HStack(spacing: 6) {
                if let dot { Circle().fill(dot).frame(width: 7, height: 7) }
                Text(value).font(.system(size: 13, weight: .semibold)).foregroundStyle(valueColor).lineLimit(1)
            }
            if let caption {
                Text(caption).font(.system(size: 10.5)).foregroundStyle(.secondary)
                    .lineLimit(3).fixedSize(horizontal: false, vertical: true)
            }
            // A long account name gives way in its middle: the figure is at the end.
            ForEach(Array(lines.prefix(3).enumerated()), id: \.offset) { _, line in
                Text(line).font(.system(size: 10.5)).foregroundStyle(.secondary)
                    .lineLimit(1).truncationMode(.middle)
            }
        }
        .frame(minWidth: Self.cellWidth, idealWidth: Self.cellWidth, maxWidth: .infinity, alignment: .leading)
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
        // A page narrower than the window is otherwise centred in it.
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}
