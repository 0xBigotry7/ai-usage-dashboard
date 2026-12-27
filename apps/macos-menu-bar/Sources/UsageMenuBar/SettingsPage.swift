import AppKit
import SwiftUI

/// In-app appearance preference for the dashboard window and BurnBoard.
/// The menu bar popover and notch panel keep their own dark surface.
enum AppAppearance: String, CaseIterable, Identifiable, Sendable {
    case system
    case light
    case dark

    static let preferenceKey = "appAppearance"
    static let standard = AppAppearance.system

    var id: String { rawValue }

    var title: String {
        switch self {
        case .system: return tr("System")
        case .light: return tr("Light mode")
        case .dark: return tr("Dark mode")
        }
    }

    var help: String {
        switch self {
        case .system: return tr("Follow macOS appearance automatically")
        case .light: return tr("Always use the light frosted glass theme")
        case .dark: return tr("Always use the dark glass theme")
        }
    }

    var nsAppearanceName: NSAppearance.Name? {
        switch self {
        case .system: return nil
        case .light: return .aqua
        case .dark: return .darkAqua
        }
    }

    var nsAppearance: NSAppearance? {
        nsAppearanceName.flatMap { NSAppearance(named: $0) }
    }

    static func stored(in defaults: UserDefaults = .standard) -> AppAppearance {
        guard let raw = defaults.string(forKey: preferenceKey),
              let parsed = AppAppearance(rawValue: raw) else {
            return .system
        }
        return parsed
    }

    @MainActor
    func apply() {
        let desired = nsAppearanceName
        if NSApp?.appearance?.name != desired {
            NSApp?.appearance = nsAppearance
        }
    }

    @MainActor
    static func applyStored(in defaults: UserDefaults = .standard) {
        stored(in: defaults).apply()
    }
}

// Building blocks for the settings page: the section list (sidebar or tabs),
// the glass plate a section sits on, and the small controls the rows use.
// The page itself, which owns the state these bind to, is in MenuBarPanel.

// The groups of the settings page, in the order they are listed:
// General (basics, alerts & notifications, updates, about),
// Display (appearance, menu bar & notch, card order, advanced display),
// Sync & Privacy (network mode, online features, cloud sync),
// and Sources (collector status & per-provider connections).
enum SettingsSection: String, CaseIterable, Identifiable {
    case general, display, sync, sources

    // Legacy compatibility aliases so existing deep links, demo flags, and tests
    // referencing `.appearance` or `.otherPlaces` continue to resolve to `.display`.
    static let appearance: SettingsSection = .display
    static let otherPlaces: SettingsSection = .display

    // The narrowest page that has room for the list beside a group.
    static let sideBySideWidth: CGFloat = 700

    var id: String { rawValue }

    init?(legacyOrRawValue raw: String) {
        switch raw {
        case "appearance", "otherPlaces": self = .display
        default: self.init(rawValue: raw)
        }
    }

    var title: String {
        switch self {
        case .general: return tr("General")
        case .display: return tr("Display")
        case .sync: return tr("Sync & Privacy")
        case .sources: return tr("Sources")
        }
    }

    var symbol: String {
        switch self {
        case .general: return "gearshape"
        case .display: return "macwindow.on.rectangle"
        case .sync: return "lock.shield"
        case .sources: return "cable.connector.horizontal"
        }
    }

    var tint: Color {
        switch self {
        case .general: return PageTint.general
        case .display: return PageTint.display
        case .sync: return PageTint.sync
        case .sources: return PageTint.sources
        }
    }
}

// The groups of the settings page, down the side or as a row of tabs.
struct SettingsSectionList: View {
    // `list` is the sidebar; `tabs` is the row used when the window's narrow
    // or in the popover; `iconTabs` is that row with the titles dropped,
    // for when even the tabs don't fit (long languages, mostly).
    enum Look { case list, tabs, iconTabs }

    let sections: [SettingsSection]
    @Binding var chosen: SettingsSection
    var look = Look.list
    @ObservedObject private var updates = Updater.shared
    @State private var pointed: SettingsSection?

    var body: some View {
        let asTabs = look != .list
        let hasUpdate = updates.offer != nil
        let layout = asTabs
            ? AnyLayout(HStackLayout(spacing: 4))
            : AnyLayout(VStackLayout(alignment: .leading, spacing: 2))
        VStack(alignment: .leading, spacing: 8) {
            layout {
                ForEach(sections) { section in
                    let isChosen = section == chosen
                    let showBadge = section == .general && hasUpdate
                    Button { chosen = section } label: {
                        HStack(spacing: 9) {
                            SidebarSymbol(symbol: section.symbol, tint: section.tint, lit: isChosen || pointed == section)
                                .overlay(alignment: .topTrailing) {
                                    if showBadge && look == .iconTabs && !isChosen {
                                        Circle().fill(Color.accentColor).frame(width: 6, height: 6).offset(x: 1, y: -1)
                                    }
                                }
                            if look != .iconTabs || isChosen {
                                Text(section.title)
                                    .font(.system(size: 13))
                                    .lineLimit(1)
                                    .fixedSize(horizontal: asTabs, vertical: false)
                            }
                            if showBadge && (look != .iconTabs || isChosen) {
                                Circle().fill(Color.accentColor).frame(width: 6, height: 6)
                            }
                            if !asTabs { Spacer(minLength: 0) }
                        }
                        .padding(.horizontal, asTabs ? 7 : 8)
                        .frame(height: 30)
                        .background(RoundedRectangle(cornerRadius: 8).fill(Color.primary.opacity(isChosen ? 0.13 : pointed == section ? 0.05 : 0)))
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .onHover { inside in
                        if inside { pointed = section } else if pointed == section { pointed = nil }
                    }
                    .help(section.title)
                    .accessibilityLabel(showBadge
                        ? "\(section.title), \(updates.offer.map { tr("Version %@ is available", $0.version) } ?? "")"
                        : section.title)
                    .accessibilityAddTraits(isChosen ? .isSelected : [])
                }
            }
            .accessibilityElement(children: .contain)
            .accessibilityLabel(tr("Settings"))

            // In the popover or a narrow window, General's Updates group sits
            // far below the fold; surface a restrained one-click banner right
            // below the tab bar whenever an update is waiting.
            if asTabs, let pill = UpdatePillState(updater: updates), let offer = updates.offer {
                HStack(spacing: 10) {
                    CompactUpdatePill(state: pill) {
                        if pill.canDirectInstall && updates.canInstallDirectly {
                            Task { await updates.installAvailableUpdate() }
                        } else {
                            chosen = .general
                        }
                    }
                    if !pill.isBusy, UpdateCheck.isTrustedPageURL(offer.page) {
                        Link(tr("Release page"), destination: offer.page)
                            .font(.system(size: 11.5))
                            .foregroundStyle(.secondary)
                    }
                    Spacer(minLength: 0)
                }
            }
        }
    }
}

// One group of settings, on a plate like the cards.
struct SettingsGroup<Content: View>: View {
    let title: String?
    @ViewBuilder var content: () -> Content
    @AppStorage(GlassTint.preferenceKey) private var glassTint = GlassTint.standard

    init(_ title: String? = nil, @ViewBuilder content: @escaping () -> Content) {
        self.title = title
        self.content = content
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let title {
                Text(title).font(.system(size: 12, weight: .semibold)).foregroundStyle(.secondary)
            }
            content()
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(GlassCardBackground(tint: glassTint))
        .overlay(GlassSheen())
    }
}

// One "label ........ control" line inside a group.
struct SettingsRow<Control: View>: View {
    let label: String
    @ViewBuilder var control: () -> Control

    init(_ label: String, @ViewBuilder control: @escaping () -> Control) {
        self.label = label
        self.control = control
    }

    var body: some View {
        HStack(spacing: 12) {
            Text(label).font(.system(size: 13))
            Spacer(minLength: 12)
            control()
        }
        .frame(minHeight: 28)
    }
}

// A heads-up under a row when something didn't take (e.g. a setting that
// couldn't be saved).
struct SettingsIssue: View {
    let text: String
    init(_ text: String) { self.text = text }

    var body: some View {
        Text(text).font(.system(size: 11)).foregroundStyle(.orange)
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}

// A row of small buttons, one of which is chosen.
struct ChoiceStrip<Value: Hashable>: View {
    let options: [Value]
    let selected: Value
    let title: (Value) -> String
    let help: (Value) -> String
    let choose: (Value) -> Void
    @State private var pointed: Value?

    var body: some View {
        HStack(spacing: 0) {
            ForEach(options, id: \.self) { option in
                let chosen = option == selected
                Button { choose(option) } label: {
                    Text(title(option))
                        .lineLimit(1).fixedSize()
                        .fontWeight(chosen ? .semibold : .regular)
                        .foregroundStyle(chosen ? Color.primary : pointed == option ? Color.primary.opacity(0.85) : Color.secondary)
                        .padding(.horizontal, 6)
                        .frame(minWidth: 24, minHeight: 22)
                        .background(RoundedRectangle(cornerRadius: 6).fill(Color.primary.opacity(chosen ? 0.16 : pointed == option ? 0.06 : 0)))
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .onHover { inside in
                    if inside { pointed = option } else if pointed == option { pointed = nil }
                }
                .help(help(option))
                .accessibilityLabel(help(option))
                .accessibilityAddTraits(chosen ? .isSelected : [])
            }
        }
        .background(RoundedRectangle(cornerRadius: 6).fill(Color.primary.opacity(0.08)))
    }
}

// When the notch panel shows, for screens with a notch or for those without.
// With no such screen connected it says so: the choice then changes nothing
// you can see.
struct NotchModeRow: View {
    let notched: Bool
    @AppStorage private var raw: String
    @AppStorage(NotchMode.legacyKey) private var legacy = false
    @State private var connected = true

    init(notched: Bool) {
        self.notched = notched
        _raw = AppStorage(wrappedValue: "", notched ? NotchMode.notchedKey : NotchMode.plainKey)
    }

    private func look() { connected = NSScreen.screens.contains { NotchPlace.hasNotch($0) == notched } }

    var body: some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 1) {
                Text(tr(notched ? "Screen with a notch" : "Screens without a notch")).font(.system(size: 13))
                if !connected {
                    Text(tr("None connected now")).font(.system(size: 11)).foregroundStyle(.secondary)
                }
            }
            Spacer(minLength: 12)
            ChoiceStrip(options: NotchMode.allCases, selected: NotchMode.stored(raw, notched: notched, legacy: legacy),
                        title: \.title, help: { $0.help(notched: notched) }) { raw = $0.rawValue }
        }
        .frame(minHeight: 28)
        .onAppear(perform: look)
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didChangeScreenParametersNotification)) { _ in look() }
    }
}

// S, M, L: the card size is the letter you click.
struct CardSizeChooser: View {
    @Binding var selection: String

    var body: some View {
        ChoiceStrip(
            options: CardSize.allCases.reversed(), selected: CardSize.stored(selection),
            // S, M and L in every language, as on the preview.
            title: { $0.rawValue.prefix(1).uppercased() },
            help: { tr("\($0.rawValue.capitalized) cards") },
            choose: { selection = $0.rawValue }
        )
    }
}

// The language picker, as a native pull-down: the current language with one
// down chevron, and a checkmarked list under it. A `.menu` Picker draws the
// up/down pop-up chevrons instead, which read like a stepper; and a SwiftUI
// `Menu` here didn't open on a real mouse click at all (synthetic clicks
// were fine, go figure), so this is a plain AppKit NSPopUpButton.
// "Same as the system" sits above a divider so it doesn't look like just
// another language.
struct LanguageMenu: NSViewRepresentable {
    @Binding var selection: String

    func makeCoordinator() -> Coordinator { Coordinator(selection: $selection) }

    func makeNSView(context: Context) -> NSPopUpButton {
        let button = NSPopUpButton(frame: .zero, pullsDown: true)
        button.controlSize = .small
        button.font = .systemFont(ofSize: NSFont.systemFontSize(for: .small))
        button.setAccessibilityLabel(tr("Language"))
        return button
    }

    func updateNSView(_ button: NSPopUpButton, context: Context) {
        context.coordinator.selection = $selection
        let current = AppLanguage(rawValue: selection) ?? .system
        let menu = NSMenu()
        // A pull-down shows its first item as the button's title and never
        // lists it, so the current language goes in twice.
        menu.addItem(withTitle: current.nativeName, action: nil, keyEquivalent: "")
        for language in AppLanguage.allCases {
            if language == .english { menu.addItem(.separator()) }
            let item = NSMenuItem(title: language.nativeName, action: #selector(Coordinator.picked(_:)), keyEquivalent: "")
            item.target = context.coordinator
            item.representedObject = language.rawValue
            item.state = language == current ? .on : .off
            menu.addItem(item)
        }
        let direction: NSUserInterfaceLayoutDirection = context.environment.layoutDirection == .rightToLeft ? .rightToLeft : .leftToRight
        menu.userInterfaceLayoutDirection = direction
        button.userInterfaceLayoutDirection = direction
        button.menu = menu
    }

    // Only as wide as the current language's name, not the whole row.
    func sizeThatFits(_ proposal: ProposedViewSize, nsView: NSPopUpButton, context: Context) -> CGSize? {
        nsView.intrinsicContentSize
    }

    @MainActor final class Coordinator: NSObject {
        var selection: Binding<String>
        init(selection: Binding<String>) { self.selection = selection }

        @objc func picked(_ item: NSMenuItem) {
            if let raw = item.representedObject as? String { selection.wrappedValue = raw }
        }
    }
}

// Generic native macOS pull-down menu (same reliable NSPopUpButton pattern as
// LanguageMenu) so compact dropdown controls work identically inside both the
// dashboard window and 640px menu bar popovers without wrapping across locales.
struct SettingsPullDownMenu<Value: Equatable>: NSViewRepresentable {
    let options: [Value]
    @Binding var selection: Value
    let title: (Value) -> String
    let accessibilityLabel: String

    func makeCoordinator() -> Coordinator { Coordinator(options: options, selection: $selection) }

    func makeNSView(context: Context) -> NSPopUpButton {
        let button = NSPopUpButton(frame: .zero, pullsDown: true)
        button.controlSize = .small
        button.font = .systemFont(ofSize: NSFont.systemFontSize(for: .small))
        button.setAccessibilityLabel(accessibilityLabel)
        return button
    }

    func updateNSView(_ button: NSPopUpButton, context: Context) {
        context.coordinator.options = options
        context.coordinator.selection = $selection
        button.setAccessibilityLabel(accessibilityLabel)
        let current = options.first(where: { $0 == selection }) ?? options.first
        let menu = NSMenu()
        menu.addItem(withTitle: current.map(title) ?? "", action: nil, keyEquivalent: "")
        for (index, option) in options.enumerated() {
            let item = NSMenuItem(title: title(option), action: #selector(Coordinator.picked(_:)), keyEquivalent: "")
            item.target = context.coordinator
            item.representedObject = index
            item.state = option == current ? .on : .off
            menu.addItem(item)
        }
        let direction: NSUserInterfaceLayoutDirection = context.environment.layoutDirection == .rightToLeft ? .rightToLeft : .leftToRight
        menu.userInterfaceLayoutDirection = direction
        button.userInterfaceLayoutDirection = direction
        button.menu = menu
    }

    func sizeThatFits(_ proposal: ProposedViewSize, nsView: NSPopUpButton, context: Context) -> CGSize? {
        nsView.intrinsicContentSize
    }

    @MainActor final class Coordinator: NSObject {
        var options: [Value]
        var selection: Binding<Value>

        init(options: [Value], selection: Binding<Value>) {
            self.options = options
            self.selection = selection
        }

        @objc func picked(_ item: NSMenuItem) {
            if let index = item.representedObject as? Int, options.indices.contains(index) {
                selection.wrappedValue = options[index]
            }
        }
    }
}

// Remaining-quota alert threshold mapping.
// Stored seamlessly in `usage-menu.notification-threshold` as used = 100 - remaining
// so existing preferences (e.g. 80 used -> 20% remaining) require zero migration.
enum AlertThreshold {
    static let remainingOptions = Array(stride(from: 5, through: 50, by: 5))
    static let defaultRemaining = 20
    static let defaultUsed = 80

    static func remaining(fromUsed used: Int) -> Int {
        min(50, max(5, 100 - used))
    }

    static func used(fromRemaining remaining: Int) -> Int {
        100 - min(50, max(5, remaining))
    }
}

// 3-preset glass opacity choices mapping cleanly onto the existing `glassTint`
// Double preference (`0...0.2`) with nearest-preset fallback for legacy values.
enum GlassTintPreset: String, CaseIterable, Identifiable, Sendable {
    case subtle
    case standard
    case frosted

    var id: String { rawValue }

    var value: Double {
        switch self {
        case .subtle: return 0.02
        case .standard: return 0.075
        case .frosted: return 0.16
        }
    }

    var title: String {
        switch self {
        case .subtle: return tr("Subtle")
        case .standard: return tr("Standard")
        case .frosted: return tr("Frosted")
        }
    }

    var help: String {
        switch self {
        case .subtle: return tr("Clearer card glass")
        case .standard: return tr("Balanced card glass")
        case .frosted: return tr("More opaque frosted card glass")
        }
    }

    static func closest(to tint: Double) -> GlassTintPreset {
        guard tint.isFinite else { return .standard }
        return allCases.min { abs($0.value - tint) < abs($1.value - tint) } ?? .standard
    }
}

// The remaining quota share at which a limit turns red and, with alerts on, notifies.
// Step it with the buttons, or scroll over the number.
struct AlertThresholdStepper: View {
    let value: Int
    let options: [Int]
    let set: (Int) -> Void
    @StateObject private var scroll = RailScroll()
    @State private var travelled: CGFloat = 0

    // Moves to the next/previous allowed value. A stored value that isn't in
    // `options` (from an older build, say) snaps to the next one up first.
    private func step(_ direction: Int) {
        guard let index = options.firstIndex(of: value) ?? options.firstIndex(where: { $0 >= value }) else { return }
        let next = min(options.count - 1, max(0, index + direction))
        if options[next] != value { set(options[next]) }
    }

    var body: some View {
        HStack(spacing: 6) {
            HStack(spacing: 0) {
                button("minus", direction: -1, enabled: value > (options.first ?? value))
                Text(formatPercent(Double(value)))
                    .fontWeight(.semibold).monospacedDigit()
                    .foregroundStyle(alertText)
                    .frame(width: 38)
                button("plus", direction: 1, enabled: value < (options.last ?? value))
            }
            .background(RoundedRectangle(cornerRadius: 6).fill(Color.primary.opacity(0.08)))
            .onHover { scroll.hovering = $0 }
            .help(tr("A limit turns red when remaining quota drops to this level. Scroll here to change it."))
        }
        // One adjustable element: pressing a merged group would step it down.
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(tr("Alert when remaining drops to"))
        .accessibilityValue(tr("%d percent remaining", value))
        .accessibilityAdjustableAction { direction in step(direction == .increment ? 1 : -1) }
        .onAppear {
            scroll.apply = { delta in
                travelled += delta
                if abs(travelled) >= 10 {
                    step(travelled > 0 ? 1 : -1)
                    travelled = 0
                }
            }
            scroll.start()
        }
        .onDisappear { scroll.stop() }
    }

    private func button(_ symbol: String, direction: Int, enabled: Bool) -> some View {
        Button { step(direction) } label: {
            Image(systemName: symbol).font(.system(size: 9, weight: .bold)).frame(width: 24, height: 22).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .foregroundStyle(enabled ? Color.primary : Color.secondary.opacity(0.4))
        .disabled(!enabled)
        .accessibilityLabel(tr(direction < 0 ? "Lower the alert threshold" : "Raise the alert threshold"))
    }
}

// The cards in the order they are shown, one line for each source: its
// accounts are one stack of cards and move together.
struct CardOrderList: View {
    let providers: [UsageProvider]
    @AppStorage(KeptOrder.cardsKey) private var cardOrder = ""
    @State private var landing: Landing?

    private let lineHeight: CGFloat = 34

    var body: some View {
        let stacks = cardStacks(inKeptOrder(providers, cardOrder))
        VStack(spacing: 0) {
            ForEach(stacks) { stack in
                let provider = stack.cards[0]
                HStack(spacing: 9) {
                    // A size up from the cards' dots, for the larger names here.
                    GripDots(dot: 2.1, gap: 1.9).foregroundStyle(.tertiary)
                    GlassLogo(provider: provider, size: 22)
                    Text(stack.cards.count == 1 ? provider.nameBesideMark : provider.plainName)
                        .font(.system(size: 13, weight: .semibold))
                        .lineLimit(1)
                    Spacer(minLength: 8)
                    Text(stack.cards.count == 1 ? provider.plan ?? "" : tr("%d accounts", stack.cards.count))
                        .font(.system(size: 12)).monospacedDigit().foregroundStyle(.secondary)
                        .lineLimit(1)
                }
                .padding(.horizontal, 8)
                .frame(height: lineHeight)
                .contentShape(Rectangle())
                .modifier(LineMove(id: stack.id, order: stacks.map(\.id), lineHeight: lineHeight, landing: $landing) {
                    cardOrder = keptOrder(ofStacks: $0, in: stacks, stored: cardOrder)
                })
                .accessibilityElement(children: .combine)
                .accessibilityHint(tr("Drag to move this card"))
                .accessibilityAction(named: tr("Move up")) { move(stack, by: -1, in: stacks) }
                .accessibilityAction(named: tr("Move down")) { move(stack, by: 1, in: stacks) }
            }
        }
        .padding(.horizontal, -8)
    }

    // For VoiceOver, where a line can't be dragged.
    private func move(_ stack: CardStackGroup, by steps: Int, in stacks: [CardStackGroup]) {
        var order = stacks.map(\.id)
        guard let from = order.firstIndex(of: stack.id), order.indices.contains(from + steps) else { return }
        order.swapAt(from, from + steps)
        cardOrder = keptOrder(ofStacks: order, in: stacks, stored: cardOrder)
    }
}

// Inline 3-way network mode switcher inside Settings › Sync & Privacy.
struct PrivacyNetworkModeSettingsView: View {
    let mode: PrivacyNetworkMode
    let isDemo: Bool
    let onSelectMode: (PrivacyNetworkMode) -> Void
    let openCompareModes: () -> Void
    let openInspector: () -> Void
    @Environment(\.colorScheme) private var colorScheme

    private func compactTitle(for option: PrivacyNetworkMode) -> String {
        switch option {
        case .localOnly: return tr("Local Only")
        case .localAndFeeds: return tr("Live Feeds")
        case .cloudSync: return tr("Cloud Sync")
        }
    }

    var body: some View {
        let dark = colorScheme == .dark
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .center, spacing: 10) {
                ZStack {
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(mode.tint.opacity(dark ? 0.2 : 0.13))
                    Image(systemName: mode.symbol)
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(mode.tint)
                }
                .frame(width: 28, height: 28)

                ChoiceStrip(
                    options: PrivacyNetworkMode.allCases,
                    selected: mode,
                    title: compactTitle,
                    help: \.summary,
                    choose: { chosen in
                        guard chosen != mode else { return }
                        onSelectMode(chosen)
                    }
                )
                .disabled(isDemo)

                Spacer(minLength: 0)
            }

            Text(mode.footnote)
                .font(.system(size: 11))
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)

            HStack(spacing: 12) {
                Button {
                    openInspector()
                } label: {
                    Label(tr("Inspect outbound data"), systemImage: "doc.text.magnifyingglass")
                        .font(.system(size: 11, weight: .medium))
                }
                .buttonStyle(.bordered)
                .controlSize(.small)

                Spacer(minLength: 8)

                QuietLink(tr("Compare modes…")) {
                    openCompareModes()
                }
                .font(.system(size: 11))
            }
        }
    }
}

// Reusable one-time recovery code callout shared between the connect sheet and settings card.
struct CloudSyncRecoveryCodeCallout: View {
    let code: String
    let dismiss: () -> Void
    @Environment(\.colorScheme) private var colorScheme
    @State private var copiedCode = false

    var body: some View {
        let dark = colorScheme == .dark
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Image(systemName: "key.fill")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(Color.accentColor)
                Text(tr("Save your recovery sync code"))
                    .font(.system(size: 12, weight: .semibold))
                Spacer()
                Button(tr("I have saved it"), action: dismiss)
                    .buttonStyle(.borderless)
                    .font(.system(size: 11))
                    .foregroundStyle(.secondary)
            }
            Text(tr("Shown once. Keep it somewhere safe to link another device to this account."))
                .font(.system(size: 11))
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 8) {
                Text(code)
                    .font(.system(size: 12.5, weight: .semibold, design: .monospaced))
                    .textSelection(.enabled)
                    .lineLimit(2)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 7)
                    .background(RoundedRectangle(cornerRadius: 6, style: .continuous).fill(Color.primary.opacity(dark ? 0.1 : 0.06)))
                Button {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(code, forType: .string)
                    copiedCode = true
                    Task {
                        try? await Task.sleep(for: .seconds(2))
                        copiedCode = false
                    }
                } label: {
                    Label(copiedCode ? tr("Copied") : tr("Copy recovery code"),
                          systemImage: copiedCode ? "checkmark" : "doc.on.doc")
                        .font(.system(size: 11, weight: .medium))
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
            }
        }
        .padding(12)
        .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(Color.accentColor.opacity(dark ? 0.14 : 0.09)))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Color.accentColor.opacity(0.32), lineWidth: 1))
    }
}

// Opt-in Cloud Sync & Multi-Device section inside Settings › Sync & Privacy.
// Collapses disconnected auth setup into one clean summary row + Connect sheet;
// shows inline status, devices, toggles, and account actions once connected.
struct CloudSyncSettingsView: View {
    @ObservedObject var client: CloudSyncClient
    var localOnlyActive = false
    @Environment(\.colorScheme) private var colorScheme
    @State private var showConnectSheet = false
    @State private var confirmDelete = false

    private var isDemo: Bool { ProcessInfo.processInfo.arguments.contains("--demo") }

    init(client: CloudSyncClient = .shared, localOnlyActive: Bool = false) {
        self.client = client
        self.localOnlyActive = localOnlyActive
    }

    var body: some View {
        let dark = colorScheme == .dark
        VStack(alignment: .leading, spacing: 11) {
            if let code = client.pendingRecoveryCode {
                CloudSyncRecoveryCodeCallout(code: code) {
                    client.dismissRecoveryCode()
                }
            }

            if !client.serviceAvailable {
                HStack(spacing: 8) {
                    Image(systemName: "cloud.slash")
                        .font(.system(size: 12))
                        .foregroundStyle(.secondary)
                    Text(tr("Cloud Sync is not available on this collector version yet."))
                        .font(.system(size: 11.5))
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 6)
                    Button(tr("Retry")) {
                        Task { await client.refreshStatus() }
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .disabled(client.isLoading)
                }
                .padding(10)
                .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Color.primary.opacity(dark ? 0.055 : 0.04)))
            } else if client.status.connected {
                connectedView(dark: dark)
            } else {
                disconnectedSummaryRow(dark: dark)
            }

            if let info = client.infoMessage, !info.isEmpty {
                HStack(spacing: 6) {
                    Image(systemName: "checkmark.circle.fill")
                        .font(.system(size: 11))
                        .foregroundStyle(PageTint.payAsYouGo)
                    Text(info)
                        .font(.system(size: 11))
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }

            if let error = client.errorMessage, !error.isEmpty {
                SettingsIssue(error)
            }
        }
        .task {
            await client.refreshStatus()
        }
        .sheet(isPresented: $showConnectSheet) {
            CloudSyncConnectSheet(client: client, isDemo: isDemo)
                .environment(\.locale, AppLanguage.current.locale)
                .environment(\.layoutDirection, AppLanguage.current.layoutDirection)
        }
        .alert(tr("Delete your cloud account?"), isPresented: $confirmDelete) {
            Button(tr("Cancel"), role: .cancel) {}
            Button(tr("Delete"), role: .destructive) {
                Task { await client.deleteAccount() }
            }
        } message: {
            Text(tr("This permanently removes your synced history and linked devices from the cloud. Local logs on this Mac are untouched."))
        }
    }

    private func disconnectedSummaryRow(dark: Bool) -> some View {
        HStack(alignment: .center, spacing: 10) {
            ZStack {
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(PageTint.sync.opacity(dark ? 0.18 : 0.12))
                Image(systemName: "icloud.and.arrow.up")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(PageTint.sync)
            }
            .frame(width: 28, height: 28)

            VStack(alignment: .leading, spacing: 2) {
                Text(tr("Not connected"))
                    .font(.system(size: 13, weight: .semibold))
                Text(tr("Syncs sanitized daily totals and hourly quota history across devices."))
                    .font(.system(size: 11))
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }

            Spacer(minLength: 8)

            Button(tr("Connect account…")) {
                client.errorMessage = nil
                client.infoMessage = nil
                showConnectSheet = true
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.small)
        }
    }

    private func connectedView(dark: Bool) -> some View {
        let status = client.status
        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Circle().fill(localOnlyActive && !status.autoSync ? Color.orange : Color.green).frame(width: 7, height: 7)
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(status.displayHandle ?? "@—")
                            .font(.system(size: 13.5, weight: .semibold))
                        if let name = status.deviceName, !name.isEmpty {
                            Text("\(tr("This Mac")) · \(name)")
                                .font(.system(size: 10, weight: .medium))
                                .foregroundStyle(.secondary)
                                .padding(.horizontal, 6.5)
                                .padding(.vertical, 2)
                                .background(Capsule().fill(Color.primary.opacity(dark ? 0.09 : 0.06)))
                        }
                    }
                    Text(syncSubtitle(for: status.lastSyncedDate))
                        .font(.system(size: 10.5))
                        .monospacedDigit()
                        .foregroundStyle(.secondary)
                }
                Spacer(minLength: 8)
                Button {
                    Task { await client.syncNow() }
                } label: {
                    HStack(spacing: 5) {
                        if client.isSyncing {
                            ProgressView().controlSize(.mini)
                        } else {
                            Image(systemName: "arrow.triangle.2.circlepath")
                                .font(.system(size: 10.5, weight: .semibold))
                        }
                        Text(client.isSyncing ? tr("Syncing…") : tr("Sync now"))
                    }
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(client.isSyncing || client.isMutating)
            }

            if !status.devices.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    Text(tr("Linked devices"))
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(.secondary)
                    VStack(spacing: 0) {
                        ForEach(Array(status.devices.enumerated()), id: \.element.id) { index, device in
                            if index > 0 { Divider().opacity(0.45) }
                            HStack(spacing: 8) {
                                Image(systemName: deviceSymbol(for: device.platform))
                                    .font(.system(size: 11.5))
                                    .foregroundStyle(device.isCurrent ? Color.accentColor : Color.secondary)
                                    .frame(width: 16)
                                Text(device.name)
                                    .font(.system(size: 12, weight: device.isCurrent ? .semibold : .regular))
                                    .lineLimit(1)
                                if device.isCurrent {
                                    Text(tr("This Mac"))
                                        .font(.system(size: 9.5, weight: .semibold))
                                        .foregroundStyle(Color.accentColor)
                                        .padding(.horizontal, 5.5)
                                        .padding(.vertical, 1.5)
                                        .background(Capsule().fill(Color.accentColor.opacity(dark ? 0.18 : 0.12)))
                                }
                                Spacer(minLength: 8)
                                if let seen = device.lastSeenDate {
                                    Text(tr("Last seen %@", relativeDeviceTime(seen)))
                                        .font(.system(size: 10.5))
                                        .monospacedDigit()
                                        .foregroundStyle(.secondary)
                                }
                            }
                            .padding(.vertical, 6)
                            .padding(.horizontal, 8)
                        }
                    }
                    .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Color.primary.opacity(dark ? 0.055 : 0.04)))
                }
            }

            SettingsRow(tr("Auto-sync in background")) {
                Toggle(tr("Auto-sync in background"), isOn: Binding(
                    get: { status.autoSync },
                    set: { value in Task { await client.updatePreferences(autoSync: value, autoPublishLeague: status.autoPublishLeague) } }
                ))
            }
            if localOnlyActive && !status.autoSync {
                Text(tr("Auto-sync paused while Local Only is active."))
                    .font(.system(size: 11))
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            SettingsRow(tr("Publish combined ranking to BurnBoard")) {
                Toggle(tr("Publish combined ranking to BurnBoard"), isOn: Binding(
                    get: { status.autoPublishLeague },
                    set: { value in Task { await client.updatePreferences(autoSync: status.autoSync, autoPublishLeague: value) } }
                ))
            }

            Divider().opacity(0.45)

            HStack(spacing: 10) {
                Button(tr("Disconnect")) {
                    Task { await client.disconnect() }
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(client.isMutating)

                Spacer()

                Button(tr("Delete cloud account"), role: .destructive) {
                    confirmDelete = true
                }
                .buttonStyle(.borderless)
                .font(.system(size: 11.5))
                .foregroundStyle(alertText)
                .disabled(client.isMutating)
            }
        }
    }

    private func deviceSymbol(for platform: String?) -> String {
        let lower = (platform ?? "").lowercased()
        if lower.contains("linux") || lower.contains("server") { return "server.rack" }
        if lower.contains("win") { return "desktopcomputer" }
        return "laptopcomputer"
    }

    private func syncSubtitle(for date: Date?) -> String {
        guard let date else { return tr("Not synced yet") }
        return tr("Last synced %@", relativeDeviceTime(date))
    }

    private func relativeDeviceTime(_ date: Date) -> String {
        let seconds = max(0, Date().timeIntervalSince(date))
        if seconds < 60 { return tr("Just now") }
        return localDateTime(date)
    }
}

// Dedicated Apple-HIG sheet for creating or linking a Cloud Sync account.
struct CloudSyncConnectSheet: View {
    private enum AuthChannel: String, CaseIterable, Identifiable {
        case recoveryCode, emailOtp
        var id: String { rawValue }
        var title: String {
            switch self {
            case .recoveryCode: return tr("Recovery Code")
            case .emailOtp: return tr("Email 6-Digit Code")
            }
        }
    }

    private enum SetupMode: String, CaseIterable, Identifiable {
        case create, link
        var id: String { rawValue }
        var title: String {
            switch self {
            case .create: return tr("Create account")
            case .link: return tr("Link existing")
            }
        }
    }

    private enum OAuthProvider: String, Identifiable {
        case github, google
        var id: String { rawValue }
        var name: String {
            switch self {
            case .github: return "GitHub"
            case .google: return "Google"
            }
        }
    }

    @ObservedObject var client: CloudSyncClient
    let isDemo: Bool
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme

    @State private var channel: AuthChannel = .recoveryCode
    @State private var mode: SetupMode = .create
    @State private var handleInput = ""
    @State private var deviceNameInput: String
    @State private var recoveryCodeInput = ""
    @State private var emailInput = ""
    @State private var emailHandleInput = ""
    @State private var emailCodeInput = ""
    @State private var activeOAuth: OAuthProvider?
    @State private var oauthHandoffCode = ""
    @State private var showInspector = false

    private var defaultDevicePlaceholder: String { isDemo ? "MacBook Pro" : CloudSyncClient.defaultDeviceName }

    init(client: CloudSyncClient, isDemo: Bool) {
        self.client = client
        self.isDemo = isDemo
        _deviceNameInput = State(initialValue: isDemo ? "MacBook Pro" : CloudSyncClient.defaultDeviceName)
    }

    var body: some View {
        let dark = colorScheme == .dark
        VStack(alignment: .leading, spacing: 14) {
            HStack(alignment: .center, spacing: 10) {
                ZStack {
                    RoundedRectangle(cornerRadius: 9, style: .continuous)
                        .fill(PageTint.sync.opacity(dark ? 0.2 : 0.13))
                    Image(systemName: "icloud.and.arrow.up")
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(PageTint.sync)
                }
                .frame(width: 30, height: 30)

                VStack(alignment: .leading, spacing: 1) {
                    Text(tr("Connect Cloud Sync"))
                        .font(.system(size: 15, weight: .semibold))
                    Text(tr("Optional. Syncs only sanitized daily token totals and hourly quota history across your devices and links your BurnBoard rank. Prompts, file paths, and API keys never leave this Mac."))
                        .font(.system(size: 11))
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 8)
            }

            Divider().opacity(0.5)

            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    if let code = client.pendingRecoveryCode {
                        CloudSyncRecoveryCodeCallout(code: code) {
                            client.dismissRecoveryCode()
                            if client.status.connected { dismiss() }
                        }
                    }

                    if !client.status.connected {
                        HStack(spacing: 10) {
                            ChoiceStrip(
                                options: AuthChannel.allCases,
                                selected: channel,
                                title: \.title,
                                help: \.title,
                                choose: {
                                    channel = $0
                                    client.errorMessage = nil
                                    client.infoMessage = nil
                                }
                            )
                            .font(.system(size: 11.5))

                            Spacer(minLength: 6)

                            Button {
                                showInspector = true
                            } label: {
                                Label(tr("Inspect outbound data"), systemImage: "doc.text.magnifyingglass")
                                    .font(.system(size: 11, weight: .medium))
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                        }

                        if channel == .recoveryCode {
                            recoveryCodeChannelView(dark: dark)
                        } else {
                            emailOtpChannelView(dark: dark)
                        }

                        if client.providers.hasOAuthProviders {
                            oauthProvidersSection(dark: dark)
                        }
                    }

                    if let info = client.infoMessage, !info.isEmpty {
                        HStack(spacing: 6) {
                            Image(systemName: "checkmark.circle.fill")
                                .font(.system(size: 11))
                                .foregroundStyle(PageTint.payAsYouGo)
                            Text(info)
                                .font(.system(size: 11))
                                .foregroundStyle(.secondary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }

                    if let error = client.errorMessage, !error.isEmpty {
                        SettingsIssue(error)
                    }
                }
            }

            Divider().opacity(0.5)

            HStack {
                Spacer()
                Button(client.status.connected ? tr("Done") : tr("Cancel")) {
                    dismiss()
                }
                .keyboardShortcut(.cancelAction)
                .controlSize(.regular)
            }
        }
        .padding(18)
        .frame(width: 500, height: 460)
        .onChange(of: client.status.connected) {
            if client.status.connected && client.pendingRecoveryCode == nil {
                dismiss()
            }
        }
        .sheet(isPresented: $showInspector) {
            OutboundInspectorView(isDemo: isDemo)
                .environment(\.locale, AppLanguage.current.locale)
                .environment(\.layoutDirection, AppLanguage.current.layoutDirection)
        }
    }

    private func recoveryCodeChannelView(dark: Bool) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Text(tr("Fastest · No email needed · Direct connect"))
                    .font(.system(size: 10.5, weight: .medium))
                    .foregroundStyle(PageTint.payAsYouGo)
                    .padding(.horizontal, 7.5)
                    .padding(.vertical, 2.5)
                    .background(Capsule().fill(PageTint.payAsYouGo.opacity(dark ? 0.17 : 0.11)))

                Spacer(minLength: 6)

                ChoiceStrip(
                    options: SetupMode.allCases,
                    selected: mode,
                    title: \.title,
                    help: \.title,
                    choose: {
                        mode = $0
                        client.errorMessage = nil
                    }
                )
                .font(.system(size: 11))
            }

            VStack(alignment: .leading, spacing: 8) {
                fieldRow(tr("Handle")) {
                    TextField("@handle", text: $handleInput)
                        .textFieldStyle(.roundedBorder)
                        .frame(maxWidth: 260)
                }
                if mode == .link {
                    fieldRow(tr("Recovery sync code")) {
                        TextField("sync-…", text: $recoveryCodeInput)
                            .font(.system(size: 12, design: .monospaced))
                            .textFieldStyle(.roundedBorder)
                            .frame(maxWidth: 260)
                    }
                }
                fieldRow(tr("Device name")) {
                    TextField(defaultDevicePlaceholder, text: $deviceNameInput)
                        .textFieldStyle(.roundedBorder)
                        .frame(maxWidth: 260)
                }
            }
            .padding(10)
            .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Color.primary.opacity(dark ? 0.05 : 0.035)))

            let recoveryDisabled = client.isMutating || CloudSyncClient.normalizedHandle(handleInput).isEmpty
                || (mode == .link && recoveryCodeInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            HStack(spacing: 10) {
                cloudSyncPrimaryButton(
                    title: mode == .create ? tr("Create Cloud Sync account") : tr("Link this Mac"),
                    loading: client.isMutating,
                    disabled: recoveryDisabled,
                    dark: dark
                ) {
                    Task {
                        switch mode {
                        case .create:
                            await client.register(handle: handleInput, deviceName: deviceNameInput)
                        case .link:
                            await client.link(handle: handleInput, recoveryCode: recoveryCodeInput, deviceName: deviceNameInput)
                        }
                    }
                }
                Spacer()
            }
        }
    }

    private func emailOtpChannelView(dark: Bool) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            if !client.providers.emailOtp {
                HStack(alignment: .top, spacing: 8) {
                    Image(systemName: "envelope.badge.shield.half.filled")
                        .font(.system(size: 12.5))
                        .foregroundStyle(.secondary)
                        .padding(.top, 1)
                    Text(tr("Email sign-in is not configured on this sync server yet. Use Recovery Code for instant setup without an email."))
                        .font(.system(size: 11.5))
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Color.primary.opacity(dark ? 0.05 : 0.035)))
            } else if let sentEmail = client.emailOtpSentTo {
                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 6) {
                        Text(tr("Enter the 6-digit code sent to %@", sentEmail))
                            .font(.system(size: 11.5, weight: .medium))
                        Spacer()
                        Button(tr("Use another email")) {
                            emailCodeInput = ""
                            client.resetEmailOtp()
                        }
                        .buttonStyle(.borderless)
                        .font(.system(size: 11))
                        .foregroundStyle(.secondary)
                    }
                    fieldRow(tr("6-digit code")) {
                        TextField("000000", text: $emailCodeInput)
                            .font(.system(size: 12.5, weight: .semibold, design: .monospaced))
                            .textFieldStyle(.roundedBorder)
                            .frame(maxWidth: 180)
                    }
                    fieldRow(tr("Device name")) {
                        TextField(defaultDevicePlaceholder, text: $deviceNameInput)
                            .textFieldStyle(.roundedBorder)
                            .frame(maxWidth: 260)
                    }
                }
                .padding(10)
                .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Color.primary.opacity(dark ? 0.05 : 0.035)))

                HStack(spacing: 10) {
                    cloudSyncPrimaryButton(
                        title: tr("Verify & connect"),
                        loading: client.isMutating,
                        disabled: client.isMutating || emailCodeInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                        dark: dark
                    ) {
                        Task {
                            await client.verifyEmailOtp(
                                email: sentEmail,
                                code: emailCodeInput,
                                handle: emailHandleInput,
                                deviceName: deviceNameInput
                            )
                        }
                    }

                    Button(tr("Resend code")) {
                        Task { await client.startEmailOtp(email: sentEmail, handle: emailHandleInput) }
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .disabled(client.isMutating)

                    Spacer()
                }
            } else {
                VStack(alignment: .leading, spacing: 8) {
                    fieldRow(tr("Email")) {
                        TextField("you@example.com", text: $emailInput)
                            .textFieldStyle(.roundedBorder)
                            .frame(maxWidth: 260)
                    }
                    fieldRow(tr("Handle (optional)")) {
                        TextField("@handle", text: $emailHandleInput)
                            .textFieldStyle(.roundedBorder)
                            .frame(maxWidth: 260)
                    }
                }
                .padding(10)
                .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Color.primary.opacity(dark ? 0.05 : 0.035)))

                HStack(spacing: 10) {
                    cloudSyncPrimaryButton(
                        title: tr("Send 6-digit code"),
                        loading: client.isMutating,
                        disabled: client.isMutating || !emailInput.contains("@"),
                        dark: dark
                    ) {
                        Task {
                            await client.startEmailOtp(email: emailInput, handle: emailHandleInput)
                        }
                    }
                    Spacer()
                }
            }
        }
    }

    private func oauthProvidersSection(dark: Bool) -> some View {
        let hairline = Color.primary.opacity(dark ? 0.14 : 0.10)
        return VStack(alignment: .leading, spacing: 9) {
            HStack(spacing: 10) {
                Rectangle().fill(hairline).frame(height: 1)
                Text(tr("or continue with"))
                    .font(.system(size: 10.5))
                    .foregroundStyle(.secondary)
                    .fixedSize()
                Rectangle().fill(hairline).frame(height: 1)
            }

            HStack(spacing: 8) {
                if client.providers.github, let githubURL = client.providers.githubStartUrl {
                    Button {
                        activeOAuth = .github
                        client.errorMessage = nil
                        if !isDemo { NSWorkspace.shared.open(githubURL) }
                    } label: {
                        HStack(spacing: 6) {
                            if let image = BrandAssets.image(for: "github") {
                                Image(nsImage: image)
                                    .renderingMode(.template)
                                    .resizable()
                                    .scaledToFit()
                                    .frame(width: 13, height: 13)
                            } else {
                                Image(systemName: "chevron.left.forwardslash.chevron.right")
                                    .font(.system(size: 11, weight: .semibold))
                            }
                            Text(tr("Continue with GitHub"))
                                .font(.system(size: 11.5, weight: .medium))
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 3)
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                }

                if client.providers.google, let googleURL = client.providers.googleStartUrl {
                    Button {
                        activeOAuth = .google
                        client.errorMessage = nil
                        if !isDemo { NSWorkspace.shared.open(googleURL) }
                    } label: {
                        HStack(spacing: 6) {
                            Image(systemName: "g.circle.fill")
                                .font(.system(size: 12.5))
                            Text(tr("Continue with Google"))
                                .font(.system(size: 11.5, weight: .medium))
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 3)
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                }
            }

            if let provider = activeOAuth {
                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 6) {
                        Text(tr("Paste the handoff code from %@", provider.name))
                            .font(.system(size: 11.5, weight: .medium))
                        Spacer()
                        Button(tr("Cancel")) {
                            activeOAuth = nil
                            oauthHandoffCode = ""
                        }
                        .buttonStyle(.borderless)
                        .font(.system(size: 11))
                        .foregroundStyle(.secondary)
                    }
                    fieldRow(tr("Handoff code")) {
                        TextField("handoff-…", text: $oauthHandoffCode)
                            .font(.system(size: 12, design: .monospaced))
                            .textFieldStyle(.roundedBorder)
                            .frame(maxWidth: 260)
                    }
                    fieldRow(tr("Device name")) {
                        TextField(defaultDevicePlaceholder, text: $deviceNameInput)
                            .textFieldStyle(.roundedBorder)
                            .frame(maxWidth: 260)
                    }
                    HStack(spacing: 10) {
                        cloudSyncPrimaryButton(
                            title: tr("Finish %@ sign-in", provider.name),
                            loading: client.isMutating,
                            disabled: client.isMutating || oauthHandoffCode.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                            dark: dark
                        ) {
                            Task {
                                switch provider {
                                case .github:
                                    await client.exchangeGitHub(handoffCode: oauthHandoffCode, deviceName: deviceNameInput)
                                case .google:
                                    await client.exchangeGoogle(handoffCode: oauthHandoffCode, deviceName: deviceNameInput)
                                }
                                if client.status.connected {
                                    activeOAuth = nil
                                    oauthHandoffCode = ""
                                }
                            }
                        }
                        Spacer()
                    }
                }
                .padding(10)
                .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Color.primary.opacity(dark ? 0.055 : 0.04)))
            }
        }
    }

    private func cloudSyncPrimaryButton(title: String, loading: Bool, disabled: Bool, dark: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 6) {
                if loading { ProgressView().controlSize(.mini) }
                Text(title)
                    .font(.system(size: 11.5, weight: .semibold))
            }
            .foregroundStyle(disabled ? Color.primary.opacity(dark ? 0.45 : 0.48) : Color.white)
            .padding(.horizontal, 12)
            .padding(.vertical, 5.5)
            .background {
                if disabled {
                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                        .fill(Color.primary.opacity(dark ? 0.08 : 0.065))
                        .overlay(
                            RoundedRectangle(cornerRadius: 7, style: .continuous)
                                .strokeBorder(Color.primary.opacity(dark ? 0.14 : 0.14), lineWidth: 0.75)
                        )
                } else {
                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                        .fill(Color.accentColor)
                        .overlay(
                            RoundedRectangle(cornerRadius: 7, style: .continuous)
                                .strokeBorder(Color.white.opacity(0.22), lineWidth: 0.75)
                        )
                }
            }
            .contentShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
        }
        .buttonStyle(.plain)
        .disabled(disabled)
    }

    private func fieldRow<Field: View>(_ label: String, @ViewBuilder field: () -> Field) -> some View {
        HStack(spacing: 10) {
            Text(label)
                .font(.system(size: 12))
                .foregroundStyle(.secondary)
                .frame(minWidth: 118, alignment: .leading)
            field()
            Spacer(minLength: 0)
        }
    }
}
