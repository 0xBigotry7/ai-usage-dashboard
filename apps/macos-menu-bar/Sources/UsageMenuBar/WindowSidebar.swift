import AppKit
import SwiftUI

// The dashboard window's sidebar: the app's name, then every page the window
// has. The overview and each plan with what is left of it come first; under
// Details are the history, reset calendar and BurnBoard; under Settings its
// sections. Its edge can be dragged; at its narrowest it is a rail of icons.
//
// It is quiet on purpose: names and icons are grey until the pointer is on
// them, the open page is the one line in full strength, on a plate, and only
// a plan's own mark ever takes a colour. A line that needs a look has a sign.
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
    @ObservedObject private var resetFeed = ResetFeed.shared
    @ObservedObject private var resetAlerts = ResetAnnouncementAlertState.shared
    @AppStorage(ClosedFolders.key) private var closedFolders = ""
    @State private var pointed: String?
    @State private var edgePointed = false
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.layoutDirection) private var layoutDirection
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var hasUnreadOfficialReset: Bool {
        guard resetFeed.enabled, !store.collectionStopped else { return false }
        let now = Date()
        return !resetAlerts.unreadNotices(
            from: resetFeed.currentNotices(at: now),
            providers: store.providers,
            now: now
        ).isEmpty
    }

    private var amberDotColor: Color {
        colorScheme == .dark
            ? Color(red: 1.0, green: 0.75, blue: 0.32)
            : Color(red: 0.85, green: 0.49, blue: 0.05)
    }

    private static func planName(_ provider: UsageProvider) -> String {
        if let name = provider.localCardName { return name }
        if let number = provider.accountNumber, provider.accountAlias?.isEmpty != false {
            return provider.plainName + " #" + String(number)
        }
        return provider.nameBesideMark
    }

    // Under its device a plan needs no more than its source's name.
    private static func lineName(_ provider: UsageProvider, in group: SidebarGroup) -> String {
        group.folds && group.kind == .device ? provider.localCardName ?? provider.plainName : planName(provider)
    }

    private static func folderName(_ group: SidebarGroup) -> String {
        guard let first = group.plans.first else { return "" }
        return group.kind == .device ? first.accountLabel ?? first.name : first.plainName
    }

    // How far the lines in a folder stand in.
    private static let indent: CGFloat = 16

    private var rail: Bool { width <= SidebarWidth.rail }
    // Dragged narrower than the names need, the names get the sign's room.
    private var signOnIcon: Bool { width < 200 }

    // The window's close, minimize and zoom buttons sit over the sidebar's top.
    static let titleBarRoom: CGFloat = 46

    var body: some View {
        VStack(spacing: 0) {
            ScrollView {
                VStack(alignment: .leading, spacing: 1) {
                    if !rail { brand }
                    item(.overview, tr("Overview")) { SidebarSymbol(symbol: "square.grid.2x2", tint: .primary, lit: $0) }
                    ForEach(SidebarGroup.groups(plans)) { group in
                        if group.folds, !rail { folder(group) }
                        if rail || !group.folds || isOpen(group.id) {
                            ForEach(group.plans) { plan($0, in: group) }
                        }
                    }
                    if !prepaid.isEmpty { balances }
                    heading(tr("Details"))
                    item(.history, tr("History")) { SidebarSymbol(symbol: "chart.line.uptrend.xyaxis", tint: .primary, lit: $0) }
                    item(.resets, "NextReset", amberDot: hasUnreadOfficialReset) {
                        SidebarSymbol(symbol: "calendar.badge.clock", tint: .primary, lit: $0)
                    }
                    if leagueEnabled {
                        item(.league, "BurnBoard") { SidebarSymbol(symbol: "trophy", tint: .primary, lit: $0) }
                    }
                    heading(tr("Settings"))
                    ForEach(SettingsSection.allCases) { choice in
                        row(id: "settings." + choice.rawValue, selected: page == .settings && section == choice, title: choice.title,
                            trailing: nil, go: {
                            section = choice
                            page = .settings
                        }) { SidebarSymbol(symbol: choice.symbol, tint: .primary, lit: $0) }
                    }
                }
                .padding(.horizontal, rail ? 8 : 10)
                .padding(.bottom, 10)
            }
            Divider().opacity(0.6)
            footer
        }
        // The name can come closer to the window's buttons than a line may.
        .padding(.top, rail ? Self.titleBarRoom : Self.titleBarRoom - 8)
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

    private func isOpen(_ folder: String) -> Bool { !KeptOrder.decode(closedFolders).contains(folder) }

    private func toggle(_ folder: String) {
        withAnimation(reduceMotion ? nil : .easeOut(duration: 0.18)) { closedFolders = ClosedFolders.toggled(folder, in: closedFolders) }
    }

    private func plan(_ provider: UsageProvider, in group: SidebarGroup) -> some View {
        item(.detail(provider.id), Self.lineName(provider, in: group), full: provider.cardTitle,
             indent: group.folds && !rail ? Self.indent : 0, trailing: left(provider)) {
            SidebarMark(provider: provider, lit: $0)
        }
        .simultaneousGesture(TapGesture(count: 2).onEnded { store.renaming = Renaming(provider) })
        .contextMenu { AccountMenu(store: store, provider: provider) }
    }

    // A folder says no percentage: its accounts do, once it is open. Closed,
    // it has the sign one of them would have, and the plate of an open page.
    private func folder(_ group: SidebarGroup) -> some View {
        let open = isOpen(group.id)
        let holdsPage = group.plans.contains { page == .detail($0.id) }
        let low = group.plans.contains { left($0).low }
        return row(id: "folder." + group.id, selected: !open && holdsPage, title: Self.folderName(group),
                   trailing: !open && low ? Trailing(text: "", low: true) : nil, open: open, go: { toggle(group.id) }) { lit in
            if group.kind == .device, let first = group.plans.first {
                DeviceGlyph(mark: first.deviceMark ?? .cloud, size: 15)
                    .foregroundStyle(lit ? .primary : .secondary)
                    .frame(width: 20, height: 20)
            } else if let first = group.plans.first {
                SidebarMark(provider: first, lit: lit, numbered: false)
            }
        }
        .contextMenu {
            if group.kind == .device, let first = group.plans.first {
                DeviceMenu(store: store, provider: first)
                Divider()
            }
            PlacesMenu(store: store, providers: group.plans)
        }
    }

    // Every balance has its line; they share one page, which each line opens.
    @ViewBuilder private var balances: some View {
        let id = "prepaid", open = isOpen(id)
        row(id: "folder." + id, selected: page == .prepaid, title: tr("Pay-as-you-go"), trailing: nil,
            open: rail ? nil : open, go: {
            if rail { page = .prepaid } else { toggle(id) }
        }) { SidebarSymbol(symbol: "creditcard", tint: .primary, lit: $0) }
        if open, !rail {
            ForEach(prepaid) { provider in
                row(id: "prepaid." + provider.id, selected: false, title: provider.cardTitle, indent: Self.indent,
                    trailing: provider.state == "ready" ? provider.balance.map { Trailing(text: formatBalance($0)) } : Trailing(text: "—", color: alertText),
                    go: { page = .prepaid }) { SidebarMark(provider: provider, lit: $0) }
                    .simultaneousGesture(TapGesture(count: 2).onEnded { store.renaming = Renaming(provider) })
                    .contextMenu { AccountMenu(store: store, provider: provider) }
            }
        }
    }

    // The width at which no name is cut short: the widest line, with the
    // room `row` puts around it. Rounded up, so that a balance gaining a
    // digit does not move the page.
    static func fittingWidth(store: UsageStore, plans: [UsageProvider], prepaid: [UsageProvider]) -> CGFloat {
        func measure(_ text: String, _ size: CGFloat, _ weight: NSFont.Weight) -> CGFloat {
            (text as NSString).size(withAttributes: [.font: NSFont.monospacedDigitSystemFont(ofSize: size, weight: weight)]).width.rounded(.up)
        }
        func line(_ title: String, _ trailing: String? = nil, sign: Bool = false) -> CGFloat {
            36 + (sign ? 14 : 0) + 20 + 9 + measure(title, 13, .medium) + 13 + (trailing.map { 9 + measure($0, 11, .medium) } ?? 0) + 6
        }
        let league = UserDefaults.standard.bool(forKey: "League.feature.enabled") ? ["BurnBoard"] : []
        let pages = [tr("Overview"), tr("History"), "NextReset"] + league + SettingsSection.allCases.map(\.title)
        let widest = max(pages.map { line($0) }.max() ?? 0,
                         SidebarGroup.groups(plans).flatMap { group in
                             (group.folds ? [line(folderName(group), " ", sign: true)] : [])
                                 + group.plans.map { line(lineName($0, in: group), formatPercent(100), sign: true) + (group.folds ? indent : 0) }
                         }.max() ?? 0,
                         prepaid.map { line($0.cardTitle, $0.balance.map(formatBalance)) + indent }.max() ?? 0,
                         prepaid.isEmpty ? 0 : line(tr("Pay-as-you-go"), " "))
        return min(SidebarWidth.widest, max(200, (widest / 10).rounded(.up) * 10))
    }

    @ViewBuilder private func heading(_ title: String) -> some View {
        if rail {
            Divider().opacity(0.5).padding(.vertical, 7)
        } else {
            Text(title)
                .font(.system(size: 11))
                .foregroundStyle(.tertiary)
                .padding(.horizontal, 8)
                .padding(.top, 12)
                .padding(.bottom, 3)
                .accessibilityAddTraits(.isHeader)
        }
    }

    private var brand: some View {
        HStack(spacing: 9) {
            MeterTile(size: 24).accessibilityHidden(true)
            Text(store.displayName).font(.system(size: 15, weight: .semibold)).lineLimit(1).truncationMode(.tail)
        }
        .padding(.leading, 7)
        .frame(maxWidth: .infinity, minHeight: 28, alignment: .leading)
        .padding(.bottom, 8)
        .accessibilityAddTraits(.isHeader)
    }

    // What stands at the end of a line, behind a sign where one is due. There
    // is room for one: that a plan is low goes before the age of its reading.
    struct Trailing {
        let text: String
        var color: Color = .secondary
        var low = false
        var old = false
        var clock: Color = warningText

        @ViewBuilder var sign: some View {
            if low { LowMark(size: 9) }
            else if old { Image(systemName: "clock").font(.system(size: 9, weight: .semibold)).foregroundStyle(clock) }
        }

        var spoken: String {
            ((text.isEmpty ? [] : [text]) + (low ? [tr("At the alert line")] : []) + (old ? [tr("Last reading")] : [])).joined(separator: ", ")
        }
    }

    private func item<Icon: View>(_ target: PanelPage, _ title: String, full: String? = nil, indent: CGFloat = 0,
                                  trailing: Trailing? = nil, amberDot: Bool = false,
                                  @ViewBuilder icon: (Bool) -> Icon) -> some View {
        row(id: String(describing: target), selected: page == target, title: title, full: full, indent: indent,
            trailing: trailing, amberDot: amberDot, go: { page = target }, icon: icon)
    }

    // `full` is the name to give in the tooltip and to VoiceOver, where the
    // icon says part of it. `icon` is told whether to light up: under the
    // pointer, or the open page. `open` is set for a folder.
    private func row<Icon: View>(id: String, selected: Bool, title: String, full: String? = nil, indent: CGFloat = 0,
                                 trailing: Trailing?, amberDot: Bool = false, open: Bool? = nil,
                                 go: @escaping () -> Void, @ViewBuilder icon: (Bool) -> Icon) -> some View {
        let spoken = full ?? title
        return Button(action: go) {
            HStack(spacing: 9) {
                icon(selected || pointed == id)
                    .overlay(alignment: .topTrailing) {
                        if rail && amberDot {
                            Circle()
                                .fill(amberDotColor)
                                .frame(width: 6.5, height: 6.5)
                                .offset(x: 2, y: -2)
                        } else if signOnIcon, let trailing {
                            trailing.sign.offset(x: 5, y: -4)
                        }
                    }
                if !rail {
                    Text(title).font(.system(size: 13, weight: .medium)).lineLimit(1)
                        .foregroundStyle(selected || pointed == id ? .primary : .secondary)
                    Spacer(minLength: 4)
                    if amberDot {
                        Circle()
                            .fill(amberDotColor)
                            .frame(width: 7, height: 7)
                            .shadow(color: amberDotColor.opacity(0.45), radius: 2.5)
                    } else if let trailing {
                        HStack(spacing: 4) {
                            if !signOnIcon { trailing.sign }
                            Text(trailing.text).font(.system(size: 11, weight: .medium)).monospacedDigit().foregroundStyle(trailing.color)
                        }
                        // In a sidebar dragged narrow the name gives way.
                        .fixedSize()
                    }
                    if let open {
                        Image(systemName: "chevron.forward").font(.system(size: 9, weight: .semibold)).foregroundStyle(.tertiary)
                            .rotationEffect(.degrees(open ? (layoutDirection == .rightToLeft ? -90 : 90) : 0))
                            .frame(width: 12)
                    }
                }
            }
            .padding(.leading, indent)
            .padding(.horizontal, rail ? 0 : 8)
            .frame(maxWidth: .infinity, minHeight: 30, alignment: rail ? .center : .leading)
            .background(RoundedRectangle(cornerRadius: 8).fill(Color.primary.opacity(selected ? 0.1 : pointed == id ? 0.05 : 0)))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { inside in
            if inside { pointed = id } else if pointed == id { pointed = nil }
        }
        .help(spoken)
        .accessibilityLabel(trailing.map { spoken + ", " + $0.spoken } ?? spoken)
        .accessibilityValue(open.map { tr($0 ? "Expanded" : "Collapsed") } ?? "")
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    // What is left of a plan's first limit, as on its card. The sign is there
    // once any of its limits reaches the alert line; the number is red when
    // that is its own.
    private func left(_ provider: UsageProvider) -> Trailing {
        guard provider.state == "ready" else { return Trailing(text: "—", color: provider.isAwaited ? .secondary : alertText) }
        let line = Double(store.notificationThreshold), own = headlineIsLow(provider, alertAtUsed: line)
        let rows = keptGauge(provider, order: UserDefaults.standard.string(forKey: KeptOrder.ringsKey(provider.id)))?.rows ?? []
        return Trailing(text: formatPercent(headlineRemaining(provider)), color: own ? alertText : .secondary,
                        low: own || rows.contains { $0.ring.isLow(at: line) },
                        old: headlineIsStale(provider, merged: store.mergedSources(into: provider.id)),
                        clock: provider.needsAttention ? warningText : .secondary)
    }

    // Calm live status on the left (click to refresh, or open Sources if paused
    // or errored), and a compact circular update icon beside the GitHub icon on
    // the right whenever a newer release is available.
    private var footer: some View {
        let health = CollectorHealth(store: store)
        let updatePill = UpdatePillState(updater: updates)
        let statusButton = footerStatusButton(health: health)
        let githubButton = footerButton(mark: "github", help: tr("View the source on GitHub")) {
            if let url = URL(string: "https://github.com/\(updates.repository)") { NSWorkspace.shared.open(url) }
        }
        return Group {
            if rail {
                VStack(spacing: 6) {
                    statusButton
                    if let pill = updatePill {
                        FooterUpdatePill(state: pill) {
                            triggerUpdate(pill)
                        }
                        .transition(reduceMotion ? .opacity : .scale(scale: 0.9).combined(with: .opacity))
                    }
                    githubButton
                }
                .padding(.vertical, 10)
            } else {
                HStack(spacing: 4) {
                    statusButton
                    Spacer(minLength: 4)
                    if let pill = updatePill {
                        FooterUpdatePill(state: pill) {
                            triggerUpdate(pill)
                        }
                        .transition(reduceMotion ? .opacity : .scale(scale: 0.9).combined(with: .opacity))
                    }
                    githubButton
                }
                .padding(.leading, 10).padding(.trailing, 8)
                .frame(minHeight: 34)
            }
        }
        .animation(reduceMotion ? nil : .spring(response: 0.32, dampingFraction: 0.85), value: updatePill != nil)
        .frame(maxWidth: .infinity)
    }

    private func triggerUpdate(_ pill: UpdatePillState) {
        if pill.canDirectInstall && updates.canInstallDirectly {
            Task { await updates.installAvailableUpdate() }
        } else {
            section = .general
            page = .settings
        }
    }

    private func footerStatusButton(health: CollectorHealth) -> some View {
        let id = "footer.status"
        let lit = pointed == id
        let opensSources = store.collectionStopped || store.collectorNotAnswering || store.errorMessage != nil
        let demo = ProcessInfo.processInfo.arguments.contains("--demo")
        let starting = !demo && !store.collectionStopped && (store.lastUpdated == nil || store.awaitingCollector)
        let dotColor: Color? = {
            if store.nodeSetup != nil { return health.color }
            if store.collectorNotAnswering { return .red }
            if store.collectionStopped || store.errorMessage != nil || store.collectorIsStalled { return .orange }
            if starting { return .secondary }
            // In order, there is nothing to signal.
            return rail ? PageTint.payAsYouGo : nil
        }()
        let time = store.lastUpdated.map { $0.formatted(.dateTime.hour().minute().locale(AppLanguage.current.locale)) }
        let labelText: String = {
            if store.collectionStopped { return tr("Paused") }
            if store.nodeSetup != nil { return health.word }
            if store.collectorNotAnswering { return tr("Not answering") }
            if let time { return tr("Updated %@", time) }
            return tr("Starting")
        }()
        let actionHint = store.collectionStopped
            ? tr("Click to open Sources and resume.")
            : (opensSources ? tr("Click to inspect in Sources.") : tr("Click to refresh now."))
        // A missing Node.js is dealt with on Overview, and only there.
        let setsUpNode = store.nodeSetup != nil && !store.collectionStopped
        let tooltip = setsUpNode ? health.long : health.long + "\n" + actionHint

        return Button {
            if setsUpNode {
                page = .overview
            } else if opensSources {
                section = .sources
                page = .settings
            } else if !store.isRefreshing {
                Task { await store.refresh(collect: true) }
            }
        } label: {
            HStack(spacing: 6) {
                if store.isRefreshing && !opensSources {
                    ProgressView()
                        .controlSize(.mini)
                        .frame(width: 8, height: 8)
                } else if let dotColor {
                    Circle()
                        .fill(dotColor)
                        .frame(width: 7, height: 7)
                }
                if !rail {
                    Text(labelText)
                        .font(.system(size: 11, weight: .medium))
                        .monospacedDigit()
                        .foregroundStyle(store.collectorNotAnswering ? Color.red : (lit ? Color.primary : Color.secondary))
                        .lineLimit(1)
                        .minimumScaleFactor(0.85)
                }
            }
            .padding(.horizontal, rail ? 0 : 6)
            .frame(minWidth: rail ? 22 : nil, minHeight: 22)
            .background(RoundedRectangle(cornerRadius: 6).fill(Color.primary.opacity(lit ? 0.08 : 0)))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(tooltip)
        .accessibilityLabel("\(health.word), \(labelText)")
        .accessibilityHint(setsUpNode ? health.long : actionHint)
        .onHover { pointed = $0 ? id : (pointed == id ? nil : pointed) }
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
    var numbered = true
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let brand = BrandAssets.tint(id: provider.id, fallback: provider.accent, dark: colorScheme == .dark)
        let badge = lit ? brand : Color(white: colorScheme == .dark ? 0.66 : 0.45)
        Group {
            if let image = BrandAssets.image(for: provider.id) {
                Image(nsImage: image).resizable().renderingMode(.template).scaledToFit().frame(width: 15, height: 15)
            } else {
                Text(provider.shortName).font(.system(size: 9, weight: .bold))
            }
        }
        .foregroundStyle(lit ? AnyShapeStyle(brand) : AnyShapeStyle(.secondary))
        .frame(width: 20, height: 20)
        .accountBadge(numbered ? provider.accountNumber : nil, size: 11, fill: badge, overhang: 1.5)
        .deviceBadge(provider.deviceMark, size: 12, fill: badge, overhang: 2.5)
        .animation(.easeOut(duration: 0.12), value: lit)
    }
}

// The colour each page's icon lights up in: one hue per page, a shade
// lighter on dark backgrounds than on light ones.
enum PageTint {
    static let payAsYouGo = shade(dark: 0x55C98A, light: 0x2E9E63)
    static let tokens = shade(dark: 0xE5A04B, light: 0xC27C1A)
    static let history = shade(dark: 0x45C2E0, light: 0x1F8FB0)
    static let league = shade(dark: 0xF0B24A, light: 0xB87314)
    static let general = shade(dark: 0xFF7A70, light: 0xD9483E)
    static let appearance = shade(dark: 0x6F9BFF, light: 0x3B6FE0)
    static let display = appearance
    static let sync = shade(dark: 0x4CD4B0, light: 0x1A8F74)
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

    // The cards somebody can look at. An older Fable limit, which the status line
    // does not bring, is a ring on a card that is current.
    nonisolated static func attention(_ providers: [UsageProvider]) -> Int {
        providers.filter { card in card.needsAttention && !providers.contains { $0.id == card.mergedInto } }.count
    }

    init(store: UsageStore) {
        let time = store.lastUpdated.map { $0.formatted(.dateTime.hour().minute().locale(AppLanguage.current.locale)) }
        let attention = Self.attention(store.providers)
        stopped = store.collectionStopped
        switchedOn = !store.collectionStopped && !store.collectorNotAnswering
        if store.collectionStopped {
            (color, word) = (.secondary, tr("Collection stopped"))
            long = time.map { tr("Collection stopped · data from %@", $0) } ?? tr("Collection stopped")
            short = word
            return
        }
        let demo = ProcessInfo.processInfo.arguments.contains("--demo")
        let starting = (!demo && (store.lastUpdated == nil || store.awaitingCollector)) || store.nodeSetup != nil
        if let setup = store.nodeSetup {
            (color, word, long) = (setup.isWorking ? .secondary : .orange, tr(setup.isWorking ? "Starting" : "Needs attention"), setup.message)
        } else if demo {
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
        if store.nodeSetup != nil {
            short = word
        } else if !switchedOn {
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
            guard let (gauge, rows) = keptGauge(provider, order: UserDefaults.standard.string(forKey: KeptOrder.ringsKey(provider.id))) else { return [] }
            let merged = store.mergedSources(into: provider.id)
            return rows.compactMap { row in
                // An old reading counts until the reset, as on its card.
                if let reset = ringResetDate(row.ring), reset <= now { return nil }
                if let source = merged.first(where: { $0.id == row.ring.source }), source.state != "ready" { return nil }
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
        // What is read, wherever it is shown.
        let sources = store.cardProviders.count + store.providers.filter(\.isPrepaid).count
        let time = store.lastUpdated.map { $0.formatted(.dateTime.hour().minute().locale(AppLanguage.current.locale)) }
        cell(tr("Collector"), value: health.word, valueColor: health.color == .green || health.stopped ? .primary : health.color,
             caption: health.stopped ? time.map { tr("Data from %@", $0) } ?? health.long
                : time.map { sources == 1 ? tr("1 source · round done at %@", $0) : tr("%d sources · round done at %@", sources, $0) } ?? health.long,
             dot: health.color)
        if let (limit, date) = next {
            cell(tr("Next weekly reset"), value: limit.provider.cardTitle,
                 caption: tr("in %@ · %@", localizedShortDuration(date.timeIntervalSince(now)), ringResetWhen(limit.ring) ?? "—"))
        } else {
            // Stopped, the limits are not looked at, so nothing is said about them.
            cell(tr("Next weekly reset"), value: "—", caption: health.stopped ? nil : tr("No weekly reset scheduled"))
        }
        let alertLines = alerts.map { tr("%@ at %d%% used", "\($0.provider.cardTitle) \($0.caption)", Int($0.ring.usedPercent.rounded())) }
        cell(tr("At the alert line"), value: health.stopped ? "—" : alertPlans == 0 ? tr("None") : alertPlans == 1 ? tr("1 plan") : tr("%d plans", alertPlans), valueColor: alertPlans > 0 ? alertText : .primary,
             caption: alerts.isEmpty && !health.stopped ? tr("Every plan has room") : nil, lines: alertLines)
            .help(alertLines.joined(separator: "\n"))
        if store.collectionStopped {
            cell(tr("Auto refresh"), value: tr("Off"), caption: tr("Resume collecting in Settings › Sources"))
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
                Text(value).font(.system(size: 13, weight: .semibold)).monospacedDigit().foregroundStyle(valueColor).lineLimit(1)
            }
            if let caption {
                Text(caption).font(.system(size: 10.5)).monospacedDigit().foregroundStyle(.secondary)
                    .lineLimit(3).fixedSize(horizontal: false, vertical: true)
            }
            // A long account name gives way in its middle: the figure is at the end.
            ForEach(Array(lines.prefix(3).enumerated()), id: \.offset) { _, line in
                Text(line).font(.system(size: 10.5)).monospacedDigit().foregroundStyle(.secondary)
                    .lineLimit(1).truncationMode(.middle)
            }
        }
        .frame(minWidth: Self.cellWidth, idealWidth: Self.cellWidth, maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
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

// Pure decision model for surfacing an available update across the sidebar,
// notch panel, menu bar popover and settings tabs. Any bundled `.app` with a
// verified checksum and trusted GitHub URL installs in one click without
// detouring through Settings › General; source runs, checksum-less demo offers
// and failed installs route safely to Settings › General for diagnostics.
struct UpdatePillState: Equatable {
    enum Action: Equatable {
        case install
        case openSettings
    }

    let version: String
    let page: URL
    let phase: Updater.Phase
    let downloadProgress: Double?
    let hasIssue: Bool
    let issueDetail: String?
    let action: Action

    var isBusy: Bool { phase == .downloading || phase == .installing }
    var canDirectInstall: Bool { action == .install }

    init?(
        offer: UpdateOffer?,
        phase: Updater.Phase,
        canInstall: Bool,
        downloadProgress: Double? = nil,
        problem: String?,
        failedVersion: String?
    ) {
        guard let offer else { return nil }
        self.version = offer.version
        self.page = offer.page
        self.phase = phase
        if phase == .downloading, let downloadProgress, downloadProgress.isFinite {
            self.downloadProgress = min(1, max(0, downloadProgress))
        } else {
            self.downloadProgress = nil
        }
        let issue = problem != nil || failedVersion == offer.version
        self.hasIssue = issue
        self.issueDetail = problem
        self.action = (canInstall && offer.checksum != nil && UpdateCheck.isTrustedOffer(offer) && !issue) ? .install : .openSettings
    }

    @MainActor
    init?(updater: Updater) {
        self.init(
            offer: updater.offer,
            phase: updater.phase,
            canInstall: updater.canInstallDirectly,
            downloadProgress: updater.downloadProgress,
            problem: updater.installProblem,
            failedVersion: updater.failedVersion
        )
    }

    var title: String {
        switch phase {
        case .downloading:
            if let progress = downloadProgress {
                return tr("Downloading %@", formatPercent(progress * 100))
            }
            return tr("Downloading…")
        case .installing: return tr("Installing…")
        default:
            if hasIssue { return tr("Update %@ failed", version) }
            return canDirectInstall ? tr("Update to %@", version) : tr("Version %@ is available", version)
        }
    }

    var subtitle: String {
        switch phase {
        case .downloading, .installing: return tr("Version %@", version)
        default:
            if hasIssue { return tr("View in Settings") }
            return canDirectInstall ? tr("Click to install and reopen") : tr("View in Settings")
        }
    }

    var compactTitle: String {
        switch phase {
        case .downloading:
            if let progress = downloadProgress {
                return tr("Downloading %@", formatPercent(progress * 100))
            }
            return tr("Downloading…")
        case .installing: return tr("Installing…")
        default:
            if hasIssue { return tr("Update %@ failed", version) }
            return canDirectInstall ? tr("Update to %@", version) : tr("Update %@ available", version)
        }
    }

    var helpText: String {
        if isBusy { return "\(title) · \(tr("Version %@", version))" }
        if hasIssue {
            if let issueDetail, !issueDetail.isEmpty {
                return "\(title)\n\(issueDetail)"
            }
            return "\(title) · \(tr("Open General in Settings to update."))"
        }
        if canDirectInstall {
            return tr("Version %@ is available", version) + "\n" + tr("Updating quits the app, replaces it and opens it again. Your settings stay.")
        }
        return tr("Version %@ is available", version) + "\n" + tr("Open General in Settings to update.")
    }
}

struct UpdatePressStyle: ButtonStyle {
    var enabled = true
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(enabled && !reduceMotion && configuration.isPressed ? 0.96 : 1)
            .animation(reduceMotion ? nil : .easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

// Compact circular one-click update icon anchored in the sidebar footer beside
// the GitHub icon. Omits version text to keep the corner quiet; full version
// and progress details remain in the tooltip and VoiceOver label.
struct FooterUpdatePill: View {
    let state: UpdatePillState
    let action: () -> Void
    @State private var pointed = false
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var accentColor: Color {
        let dark = colorScheme == .dark
        if state.hasIssue {
            return dark ? Color(red: 1.0, green: 0.62, blue: 0.30) : Color(red: 0.72, green: 0.32, blue: 0.04)
        }
        if state.isBusy {
            return dark ? Color(red: 0.33, green: 0.85, blue: 0.57) : Color(red: 0.07, green: 0.52, blue: 0.32)
        }
        // Solar-amber glass circle for a newly available release.
        return dark ? Color(red: 1.0, green: 0.80, blue: 0.36) : Color(red: 0.66, green: 0.37, blue: 0.02)
    }

    private var fillColor: Color {
        let dark = colorScheme == .dark
        let base: Color = state.isBusy
            ? Color(red: 0.22, green: 0.78, blue: 0.50)
            : Color(red: 0.96, green: 0.66, blue: 0.14)
        let opacity = dark ? (pointed && !state.isBusy ? 0.26 : 0.16) : (pointed && !state.isBusy ? 0.22 : 0.13)
        return base.opacity(opacity)
    }

    private var strokeColor: Color {
        let dark = colorScheme == .dark
        let base: Color = state.isBusy
            ? Color(red: 0.30, green: 0.84, blue: 0.56)
            : Color(red: 0.96, green: 0.72, blue: 0.24)
        let opacity = dark ? (pointed && !state.isBusy ? 0.56 : 0.36) : (pointed && !state.isBusy ? 0.48 : 0.30)
        return base.opacity(opacity)
    }

    var body: some View {
        Button(action: action) {
            ZStack {
                Circle()
                    .fill(fillColor)
                Circle()
                    .strokeBorder(strokeColor, lineWidth: 1)
                if let progress = state.downloadProgress {
                    Circle()
                        .inset(by: 0.9)
                        .trim(from: 0, to: progress)
                        .stroke(accentColor, style: StrokeStyle(lineWidth: 1.8, lineCap: .round))
                        .rotationEffect(.degrees(-90))
                        .animation(reduceMotion ? nil : .easeOut(duration: 0.18), value: progress)
                    Image(systemName: "arrow.down")
                        .font(.system(size: 8.5, weight: .bold))
                        .foregroundStyle(accentColor)
                } else if state.isBusy {
                    ProgressView()
                        .controlSize(.mini)
                        .frame(width: 10, height: 10)
                } else {
                    Image(systemName: state.hasIssue ? "exclamationmark.triangle.fill" : "arrow.up")
                        .font(.system(size: state.hasIssue ? 9.5 : 10, weight: .bold))
                        .foregroundStyle(accentColor)
                        .offset(y: state.hasIssue ? -0.5 : 0)
                }
            }
            .frame(width: 22, height: 22)
            .contentShape(Circle())
        }
        .buttonStyle(UpdatePressStyle(enabled: !state.isBusy))
        .disabled(state.isBusy)
        .onHover { pointed = $0 }
        .help(state.helpText)
        .accessibilityLabel("\(state.title), \(state.subtitle)")
    }
}

// Compact capsule update pill for the notch panel, menu bar popover header,
// and narrow settings strip.
struct CompactUpdatePill: View {
    let state: UpdatePillState
    var scale: CGFloat = 1
    let action: () -> Void
    @State private var pointed = false
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var tint: Color { state.hasIssue ? .orange : .accentColor }

    var body: some View {
        let dark = colorScheme == .dark
        let fillOpacity = dark ? (pointed && !state.isBusy ? 0.24 : 0.16) : (pointed && !state.isBusy ? 0.18 : 0.11)
        Button(action: action) {
            HStack(spacing: 5 * scale) {
                if state.isBusy {
                    ProgressView().controlSize(.mini)
                } else {
                    Image(systemName: state.hasIssue ? "exclamationmark.arrow.circlepath" : "arrow.down.circle.fill")
                        .font(.system(size: 11.5 * scale, weight: .semibold))
                        .foregroundStyle(tint)
                }
                Text(state.compactTitle)
                    .font(.system(size: 11 * scale, weight: .semibold))
                    .monospacedDigit()
                    .contentTransition(reduceMotion ? .identity : .numericText())
                    .foregroundStyle(.primary)
                    .lineLimit(1)
            }
            .padding(.horizontal, 8.5 * scale)
            .frame(minHeight: 22 * scale)
            .background {
                Capsule()
                    .fill(tint.opacity(fillOpacity))
                    .overlay(alignment: .leading) {
                        if let progress = state.downloadProgress {
                            GeometryReader { proxy in
                                Rectangle()
                                    .fill(tint.opacity(dark ? 0.22 : 0.16))
                                    .frame(width: proxy.size.width * progress)
                                    .animation(reduceMotion ? nil : .easeOut(duration: 0.18), value: progress)
                            }
                        }
                    }
                    .clipShape(Capsule())
            }
            .overlay(Capsule().strokeBorder(tint.opacity(dark ? 0.36 : 0.26), lineWidth: 1))
            .contentShape(Capsule())
        }
        .fixedSize(horizontal: true, vertical: false)
        .buttonStyle(UpdatePressStyle(enabled: !state.isBusy))
        .disabled(state.isBusy)
        .onHover { pointed = $0 }
        .help(state.helpText)
        .accessibilityLabel("\(state.title), \(state.subtitle)")
    }
}
