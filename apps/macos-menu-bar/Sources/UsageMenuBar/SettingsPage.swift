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

// The remaining quota share at which a limit's number turns red and, with alerts on, notifies.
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
            .help(tr("The number turns red when remaining quota drops to this level. Scroll here to change it."))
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

// One row per actual account, including the cards behind the front card.
// Drafts stay keyed by ID while a refresh inserts or removes other accounts.
struct CardOrderList: View {
    @ObservedObject var store: UsageStore
    @AppStorage(KeptOrder.cardsKey) private var cardOrder = ""
    @State private var landing: Landing?
    @State private var editing: String?
    @State private var draft = ""
    @FocusState private var focused: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private let lineHeight: CGFloat = 50

    var body: some View {
        let cards = inKeptOrder(store.cardProviders, cardOrder, accountsTogether: true)
        let ids = cards.map(\.id)
        VStack(spacing: 0) {
            ForEach(cards) { provider in
                HStack(spacing: 10) {
                    GripDots(dot: 2.1, gap: 1.9)
                        .foregroundStyle(.tertiary)
                        .frame(width: 22)
                        .accessibilityElement()
                        .accessibilityLabel(provider.cardTitle)
                        .accessibilityHint(tr("Drag to move this card"))
                        .accessibilityAction(named: tr("Move up")) { move(provider, by: -1, in: cards) }
                        .accessibilityAction(named: tr("Move down")) { move(provider, by: 1, in: cards) }
                    GlassLogo(provider: provider, size: 24)
                    VStack(alignment: .leading, spacing: 2) {
                        if editing == provider.id {
                            TextField(provider.name, text: $draft)
                                .textFieldStyle(.roundedBorder)
                                .focused($focused)
                                .accessibilityLabel(tr("Rename %@", provider.name))
                                .onSubmit { save(provider) }
                                .onExitCommand { cancel() }
                                .onAppear { focused = true }
                                .onChange(of: draft) { _, value in
                                    if value.count > CardNames.limit { draft = String(value.prefix(CardNames.limit)) }
                                }
                        } else {
                            Text(provider.localCardName ?? provider.plainName)
                                .font(.system(size: 13, weight: .semibold))
                                .lineLimit(1)
                        }
                        Text(editing == provider.id ? tr("Clear to restore the original name.") : origin(provider))
                            .font(.system(size: 11)).foregroundStyle(.secondary).lineLimit(1)
                            .truncationMode(.middle)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    if editing == provider.id {
                        tool("xmark", tr("Cancel")) { cancel() }
                        tool("checkmark", tr("Save")) { save(provider) }.foregroundStyle(Color.accentColor)
                    } else {
                        tool("pencil", tr("Rename %@", provider.cardTitle)) {
                            draft = provider.localCardName ?? ""
                            editing = provider.id
                        }
                    }
                }
                .padding(.horizontal, 8)
                .frame(height: lineHeight)
                .modifier(LineMove(id: provider.id, order: ids, lineHeight: lineHeight, landing: $landing) {
                    cardOrder = keptCardOrder($0, providers: cards, stored: cardOrder)
                })
            }
        }
        .padding(.horizontal, -8)
        .onChange(of: ids) { _, current in
            if let editing, !current.contains(editing) { cancel() }
        }
    }

    private func origin(_ provider: UsageProvider) -> String {
        let remote = provider.sourceKind == "remote_snapshot"
        let source = remote ? tr("Cloud Sync") : tr("This Mac")
        let original = provider.localCardName != nil ? provider.name : provider.accountLabel
            ?? (provider.name != provider.plainName ? provider.name : nil)
        return [source, original, provider.plan].compactMap { $0 }.joined(separator: " · ")
    }

    private func tool(_ symbol: String, _ label: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol).font(.system(size: 13, weight: .medium))
                .frame(width: 28, height: 28).contentShape(Rectangle())
        }
        .buttonStyle(.borderless)
        .accessibilityLabel(label)
        .help(label)
    }

    private func save(_ provider: UsageProvider) {
        store.cardNames.set(draft, for: provider.id)
        cancel()
    }

    private func cancel() {
        editing = nil
        draft = ""
    }

    private func move(_ provider: UsageProvider, by steps: Int, in cards: [UsageProvider]) {
        var ids = cards.map(\.id)
        guard let from = ids.firstIndex(of: provider.id), ids.indices.contains(from + steps) else { return }
        ids.swapAt(from, from + steps)
        withAnimation(reduceMotion ? nil : .easeOut(duration: 0.18)) {
            cardOrder = keptCardOrder(ids, providers: cards, stored: cardOrder)
        }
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

// Cloud Sync & Multi-Device section inside Settings › Sync & Privacy. Signed
// out it is one row and the sign-in sheet, in every network mode. Signed in,
// everything syncs: one switch pauses it, and the rest is out of the way.
struct CloudSyncSettingsView: View {
    private enum HandleFocus: Hashable { case customHandle }

    @ObservedObject var client: CloudSyncClient
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var showConnectSheet = false
    @State private var showOptions = false
    @State private var confirmDelete = false
    @State private var removing: CloudSyncDevice?
    @State private var isEditingHandle = false
    @State private var handleDraft = ""
    // What is typed as this Mac's new name, while it is being changed.
    @State private var nameDraft: String?
    @FocusState private var focusedHandleField: HandleFocus?

    private var isDemo: Bool { ProcessInfo.processInfo.arguments.contains("--demo") }

    let mode: PrivacyNetworkMode
    // Set in the menu bar panel, which closes as soon as the browser comes
    // forward and would take the sign-in with it. The window takes over.
    let signInInWindow: (() -> Void)?

    init(client: CloudSyncClient = .shared, mode: PrivacyNetworkMode, signInInWindow: (() -> Void)? = nil) {
        self.client = client
        self.mode = mode
        self.signInInWindow = signInInWindow
    }

    var body: some View {
        let dark = colorScheme == .dark
        VStack(alignment: .leading, spacing: 11) {
            if let code = client.pendingRecoveryCode {
                CloudSyncRecoveryCodeCallout(code: code) {
                    client.dismissRecoveryCode()
                }
            }

            if client.collectorUnreachable || !client.serviceAvailable {
                HStack(spacing: 8) {
                    Image(systemName: "cloud.slash")
                        .font(.system(size: 12))
                        .foregroundStyle(.secondary)
                    Text(client.collectorUnreachable ? tr("Could not reach the local collector.")
                         : tr("Cloud Sync is not available on this collector version yet."))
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
            } else if client.status.connected, mode != .cloudSync {
                summaryRow(tr("Sync is off in this network mode"), suspendedRowText,
                           button: tr("Resume sync"), dark: dark) { Task { await client.resume() } }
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

            // A signed-in Mac says it next to its button, not at the end of a long card.
            if let error = client.errorMessage, !error.isEmpty, !client.status.connected || mode != .cloudSync {
                SettingsIssue(error)
            }
        }
        .task {
            await client.refreshStatus()
            if isDemo, CloudSyncClient.demoSync == "removing" { removing = client.status.devices.last }
            await client.watch()
        }
        .onChange(of: client.signInRequested, initial: true) {
            guard client.signInRequested, signInInWindow == nil else { return }
            client.signInRequested = false
            showConnectSheet = !client.status.connected
        }
        .sheet(isPresented: $showConnectSheet, onDismiss: {
            if !client.status.connected { Task { await client.cancelBrowserSignIn() } }
        }) {
            CloudSyncConnectSheet(client: client, isDemo: isDemo, mode: mode)
                .environment(\.locale, AppLanguage.current.locale)
                .environment(\.layoutDirection, AppLanguage.current.layoutDirection)
        }
        .alert(tr("Replace this Mac’s cloud totals?"), isPresented: Binding(
            get: { client.replacePreview != nil },
            set: { if !$0 { client.replacePreview = nil } }
        ), presenting: client.replacePreview) { preview in
            Button(tr("Cancel"), role: .cancel) {}
            Button(tr("Replace"), role: .destructive) {
                Task { await client.replaceCloudTotals(preview) }
            }
        } message: { preview in
            Text(Self.replacementMessage(preview))
        }
        .alert(tr("Remove %@?", removing?.name ?? ""), isPresented: Binding(
            get: { removing != nil }, set: { if !$0 { removing = nil } }
        ), presenting: removing) { device in
            Button(tr("Cancel"), role: .cancel) {}
            Button(tr("Remove"), role: .destructive) { Task { await client.removeDevice(device) } }
        } message: { _ in
            Text(tr("It is signed out at once, and its rings and tokens disappear from your other computers. What it uploaded stays in the cloud, and scores on BurnBoard and in circles do not go down."))
        }
        .alert(tr("Delete your cloud account?"), isPresented: $confirmDelete) {
            Button(tr("Cancel"), role: .cancel) {}
            Button(tr("Delete"), role: .destructive) {
                Task { await client.deleteAccount() }
            }
        } message: {
            Text(tr("This permanently removes your synced history and linked devices from the cloud. Local logs on this Mac are untouched."))
        }
        // A demo disables this page, and a question with disabled answers gets
        // an "OK" that the real one does not have.
        .transformEnvironment(\.isEnabled) { if CloudSyncClient.demoSync == "removing" { $0 = true } }
    }

    static func replacementMessage(_ preview: CloudReplacePreview) -> String {
        [
            tr("In the cloud from this Mac: %@ tokens (days: %d)", formatTokens(Double(preview.cloud.totalTokens)), preview.cloud.activeDays),
            tr("Ready to upload: %@ tokens (days: %d)", formatTokens(Double(preview.local.totalTokens)), preview.local.activeDays),
            "",
            tr("The cloud copy is deleted first and cannot be restored. Other devices keep theirs."),
        ].joined(separator: "\n")
    }

    private func disconnectedSummaryRow(dark: Bool) -> some View {
        let status = client.status
        var text = [status.signedOut ? tr("Nothing syncs until you sign in again.") : status.signInExpired
            ? tr("Sign in again to continue. What was synced is kept.")
            : tr("Sign in and your Macs sync by themselves: usage adds up, and each shows the others’ rings.")]
        if status.staysPaused { text.append(tr("This Mac was paused and stays paused until you turn sync on.")) }
        // Every sign-in turns it off, so that nothing goes public unasked.
        if status.signInExpired, status.autoPublishLeague {
            text.append(tr("Automatic publishing to BurnBoard has to be turned on again."))
        }
        if mode != .cloudSync { text.append(tr("Signing in changes the network mode from %@ to Cloud Sync.", mode.shortTitle)) }
        return summaryRow(status.signedOut ? tr("This Mac was signed out on another computer")
                          : status.signInExpired ? tr("Your BurnRings sign-in has expired") : tr("Not connected"),
                          sentences(text),
                          button: status.signInExpired ? tr("Sign in again") : tr("Connect account…"), dark: dark) {
            client.errorMessage = nil
            client.infoMessage = nil
            if let signInInWindow {
                client.signInRequested = true
                signInInWindow()
            } else {
                showConnectSheet = true
            }
        }
    }

    private var suspendedRowText: String {
        var text = [tr("You are still signed in. Resuming changes the network mode to Cloud Sync.")]
        if !isDemo, CircleBackground.waitsForCloud() {
            text.append(tr("Automatic updates to your private circles resume too."))
        }
        return sentences(text)
    }

    // Chinese and Japanese put no space between them.
    private func sentences(_ list: [String]) -> String {
        list.joined(separator: [.simplifiedChinese, .traditionalChinese, .japanese].contains(AppLanguage.current) ? "" : " ")
    }

    private func summaryRow(_ title: String, _ text: String, button: String, dark: Bool,
                            action: @escaping () -> Void) -> some View {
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
                Text(title)
                    .font(.system(size: 13, weight: .semibold))
                Text(text)
                    .font(.system(size: 11))
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }

            Spacer(minLength: 8)

            Button(button, action: action)
            .buttonStyle(.borderedProminent)
            .controlSize(.small)
        }
    }

    private func connectedView(dark: Bool) -> some View {
        let status = client.status
        let syncing = client.isSyncing || status.upload != nil
        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Circle().fill(status.autoSync ? Color.green : Color.secondary).frame(width: 7, height: 7)
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(status.displayHandle ?? "@—")
                            .font(.system(size: 13.5, weight: .semibold))
                            .lineLimit(1)
                        if let name = status.deviceName, !name.isEmpty {
                            Text("\(tr("This Mac")) · \(name)")
                                .font(.system(size: 10, weight: .medium))
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                                .padding(.horizontal, 6.5)
                                .padding(.vertical, 2)
                                .background(Capsule().fill(Color.primary.opacity(dark ? 0.09 : 0.06)))
                        }
                    }
                    Text(status.upload?.text ?? (status.paused ? tr("Paused") + " · " : "") + syncSubtitle(for: status.lastSyncedDate))
                        .font(.system(size: 10.5))
                        .monospacedDigit()
                        .foregroundStyle(.secondary)
                }
                Spacer(minLength: 8)
                Button {
                    Task { await client.syncNow() }
                } label: {
                    HStack(spacing: 5) {
                        if syncing {
                            ProgressView().controlSize(.mini)
                        } else {
                            Image(systemName: "arrow.triangle.2.circlepath")
                                .font(.system(size: 10.5, weight: .semibold))
                        }
                        Text(syncing ? tr("Syncing…") : tr("Sync now"))
                    }
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(syncing || client.isMutating)
            }
            if let error = client.errorMessage, !error.isEmpty { SettingsIssue(error) }

            Divider().opacity(0.45)
            SettingsRow(tr("Sync across my devices")) {
                Toggle(tr("Sync across my devices"), isOn: Binding(
                    get: { status.autoSync },
                    set: { value in Task { await client.updatePreferences(autoSync: value) } }
                ))
            }
            .disabled(client.isMutating || client.isSyncing)
            Text(status.paused
                 ? tr("Paused. Sync between your devices stops in both directions. What was already synced stays.")
                 : tr("On. Turn it off to pause this Mac."))
                .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            if status.quotaOffer { quotaOffer(dark: dark) }
            Divider().opacity(0.45)

            if isEditingHandle {
                displayNameEditor(status: status, dark: dark)
                    .transition(.opacity.combined(with: .scale(scale: 0.98, anchor: .top)))
            } else {
                displayNameQuickStrip(status: status, dark: dark)
                    .transition(.opacity)
            }

            if !status.devices.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    Text(tr("Linked devices"))
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(.secondary)
                    VStack(spacing: 0) {
                        ForEach(Array(status.devices.enumerated()), id: \.element.id) { index, device in
                            if index > 0 { Divider().opacity(0.45) }
                            deviceRow(device, status: status, dark: dark)
                            .padding(.vertical, 6)
                            .padding(.horizontal, 8)
                        }
                    }
                    .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Color.primary.opacity(dark ? 0.055 : 0.04)))
                    if status.devices.contains(where: { $0.activeDays == 0 }) {
                        Text(tr("Update BurnRings on older devices. Totals sync automatically once Overview shows token usage."))
                            .font(.caption).foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }

            DisclosureGroup(isExpanded: $showOptions) {
                VStack(alignment: .leading, spacing: 8) {
                    SettingsRow(tr("Include remaining quota")) {
                        Toggle(tr("Include remaining quota"), isOn: Binding(
                            get: { status.includeQuota },
                            set: { value in Task { await client.updatePreferences(includeQuota: value) } }
                        ))
                    }
                    .disabled(client.isMutating || client.isSyncing)
                    Text(tr("Sends this Mac’s rings and prepaid balances to your other devices and shows theirs here. Without it, only token totals sync."))
                        .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                }
                .padding(.top, 2)
            } label: {
                Text(tr("Advanced"))
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(.secondary)
            }
            .disclosureGroupStyle(WholeLineDisclosure())

            Divider().opacity(0.45)
            SettingsRow(tr("Publish combined ranking to BurnBoard")) {
                Toggle(tr("Publish combined ranking to BurnBoard"), isOn: Binding(
                    get: { status.autoPublishLeague },
                    set: { value in Task { await client.setRankingEnabled(value) } }
                ))
                .disabled(status.displayHandle == nil || client.isMutating || client.isSyncing)
            }
            if let handle = status.displayHandle {
                Text(tr("When on, each sync publishes rounded token totals under %@ on the public board.", handle))
                    .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }

            Divider().opacity(0.45)

            HStack(spacing: 10) {
                Button(tr("Disconnect")) {
                    Task { await client.disconnect() }
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(client.isMutating)

                Button(tr("Replace cloud totals…")) {
                    Task { await client.previewReplacement() }
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(client.isMutating || client.isSyncing)
                .help(tr("Use this when the cloud shows more tokens than this Mac counts."))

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

    // The dates go below the name where both do not fit.
    private func deviceRow(_ device: CloudSyncDevice, status: CloudSyncStatus, dark: Bool) -> some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 8) {
                deviceName(device, status: status, dark: dark).layoutPriority(1)
                Spacer(minLength: 8)
                deviceDates(device)
            }
            VStack(alignment: .leading, spacing: 3) {
                deviceName(device, status: status, dark: dark)
                HStack(spacing: 8) { deviceDates(device) }.padding(.leading, 24)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func deviceName(_ device: CloudSyncDevice, status: CloudSyncStatus, dark: Bool) -> some View {
        HStack(spacing: 8) {
            Image(systemName: deviceSymbol(for: device.platform))
                .font(.system(size: 11.5))
                .foregroundStyle(device.isCurrent ? Color.accentColor : Color.secondary)
                .frame(width: 16)
            if device.isCurrent, nameDraft != nil {
                nameEditor
            } else {
                // The list is the service's, which learns a new name a little later.
                let name = device.isCurrent ? status.deviceName ?? device.name : device.name
                Text(name)
                    .font(.system(size: 12, weight: device.isCurrent ? .semibold : .regular))
                    .lineLimit(1)
                if device.isCurrent {
                    Text(tr("This Mac"))
                        .font(.system(size: 9.5, weight: .semibold))
                        .foregroundStyle(Color.accentColor)
                        .padding(.horizontal, 5.5)
                        .padding(.vertical, 1.5)
                        .background(Capsule().fill(Color.accentColor.opacity(dark ? 0.18 : 0.12)))
                    Button { nameDraft = name } label: {
                        Image(systemName: "pencil")
                            .font(.system(size: 10.5, weight: .semibold))
                            .foregroundStyle(.secondary)
                            .frame(width: 20, height: 18)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(client.isMutating || client.isSyncing)
                    .help(tr("Rename %@", name))
                    .accessibilityLabel(tr("Rename %@", name))
                } else {
                    QuietLink(tr("Remove…")) { removing = device }
                        .font(.system(size: 10.5))
                        .fixedSize()
                        .disabled(client.isMutating)
                        .accessibilityLabel(tr("Remove %@", name))
                }
            }
        }
    }

    @ViewBuilder
    private func deviceDates(_ device: CloudSyncDevice) -> some View {
        Group {
            if device.activeDays == 0 {
                Text(tr("No synced tokens yet")).fontWeight(.medium)
            } else if let day = device.lastTokenDay {
                Text(tr("Latest tokens · %@ UTC", day))
            }
            if let seen = device.lastSeenDate {
                Text(tr("Last seen %@", device.isCurrent ? relativeDeviceTime(seen) : coarseAge(since: seen)))
            }
        }
        .font(.system(size: 10.5))
        .monospacedDigit()
        .foregroundStyle(.secondary)
        .lineLimit(1)
    }

    // Two Macs of one model start out with the same name.
    private var nameEditor: some View {
        let save = {
            guard let name = nameDraft, !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
            Task { if await client.renameThisMac(name) { nameDraft = nil } }
        }
        return HStack(spacing: 6) {
            TextField(CloudSyncClient.defaultDeviceName, text: Binding(
                get: { nameDraft ?? "" }, set: { nameDraft = String($0.prefix(48)) }
            ))
            .textFieldStyle(.roundedBorder)
            .frame(minWidth: 90, maxWidth: 190)
            .onSubmit(save)
            Button(tr("Save"), action: save)
                .disabled((nameDraft ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            Button(tr("Cancel")) { nameDraft = nil }
        }
        .controlSize(.small)
        .disabled(client.isMutating || client.isSyncing)
    }

    // Asked once, of a Mac connected before quota synced by default: what it
    // sends must not grow without a word.
    private func quotaOffer(dark: Bool) -> some View {
        HStack(alignment: .center, spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                Text(tr("Show this Mac’s rings on your other devices too?"))
                    .font(.system(size: 12, weight: .semibold))
                Text(tr("New: remaining quotas, prepaid balances and reset times can sync along with token totals."))
                    .font(.system(size: 11)).foregroundStyle(.secondary)
            }
            .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 8)
            Button(tr("Not now")) { Task { await client.updatePreferences(includeQuota: false) } }
                .buttonStyle(.bordered)
            Button(tr("Turn on")) { Task { await client.updatePreferences(includeQuota: true) } }
                .buttonStyle(.borderedProminent)
        }
        .controlSize(.small)
        .disabled(client.isMutating || client.isSyncing)
        .padding(10)
        .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(PageTint.sync.opacity(dark ? 0.16 : 0.10)))
    }

    private func openHandleEditor(for status: CloudSyncStatus) {
        let toggle = {
            if isEditingHandle {
                isEditingHandle = false
                focusedHandleField = nil
            } else {
                handleDraft = status.isAnonymousHandle ? (status.suggestedHandle ?? "") : (status.handle ?? "")
                client.errorMessage = nil
                client.infoMessage = nil
                isEditingHandle = true
                focusedHandleField = .customHandle
            }
        }
        if reduceMotion { toggle() }
        else { withAnimation(.spring(response: 0.28, dampingFraction: 1.0), toggle) }
    }

    @ViewBuilder
    private func providerIcon(for provider: String?) -> some View {
        switch provider {
        case "github":
            GitHubOctocatMark(size: 12)
        case "google":
            GoogleGMark(size: 12)
        default:
            Image(systemName: "person.crop.circle")
                .font(.system(size: 12, weight: .medium))
        }
    }

    private func displayNameBadgeLabel(for status: CloudSyncStatus) -> String {
        if status.isAnonymousHandle { return tr("Anonymous") }
        if status.isUsingSuggestedHandle {
            if status.provider == "github" { return tr("GitHub username") }
            if status.provider == "google" { return tr("Google name") }
        }
        return tr("Custom nickname")
    }

    private func displayNameQuickStrip(status: CloudSyncStatus, dark: Bool) -> some View {
        HStack(spacing: 8) {
            providerIcon(for: status.provider)
                .foregroundStyle(.secondary)
            HStack(spacing: 6) {
                Text(tr("Display name"))
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(.secondary)
                Text(displayNameBadgeLabel(for: status))
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(status.isAnonymousHandle ? Color.secondary : Color.accentColor)
                    .padding(.horizontal, 6.5)
                    .padding(.vertical, 2)
                    .background(
                        Capsule().fill(
                            status.isAnonymousHandle
                                ? Color.primary.opacity(dark ? 0.08 : 0.055)
                                : Color.accentColor.opacity(dark ? 0.16 : 0.10)
                        )
                    )
            }
            Spacer(minLength: 6)
            if status.canUseSuggestedHandle, let suggested = status.displaySuggestedHandle {
                Button {
                    Task {
                        let ok = await client.useAccountName()
                        if ok { isEditingHandle = false }
                    }
                } label: {
                    HStack(spacing: 5) {
                        if client.isMutating {
                            ProgressView().controlSize(.mini)
                        }
                        Text(tr("Use %@", suggested))
                            .font(.system(size: 11, weight: .semibold))
                            .lineLimit(1)
                    }
                    .padding(.horizontal, 9)
                    .padding(.vertical, 4)
                    .background(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .fill(Color.accentColor.opacity(dark ? 0.22 : 0.14))
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .strokeBorder(Color.accentColor.opacity(dark ? 0.42 : 0.30), lineWidth: 0.8)
                    )
                }
                .buttonStyle(TactileSignInButtonStyle(pressScale: 0.96))
                .foregroundStyle(Color.accentColor)
                .disabled(client.isMutating)
            }
            Button {
                openHandleEditor(for: status)
            } label: {
                Text(tr("Custom nickname"))
                    .font(.system(size: 11, weight: .medium))
                    .padding(.horizontal, 8.5)
                    .padding(.vertical, 4)
                    .background(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .fill(Color.primary.opacity(dark ? 0.08 : 0.055))
                    )
            }
            .buttonStyle(TactileSignInButtonStyle(pressScale: 0.96))
            .foregroundStyle(.primary)
            .disabled(client.isMutating)
            if !status.isAnonymousHandle {
                Button {
                    Task {
                        let ok = await client.useAnonymousHandle()
                        if ok { isEditingHandle = false }
                    }
                } label: {
                    Text(tr("Use anonymous alias"))
                        .font(.system(size: 11, weight: .medium))
                        .padding(.horizontal, 8.5)
                        .padding(.vertical, 4)
                        .background(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .fill(Color.primary.opacity(dark ? 0.065 : 0.045))
                        )
                }
                .buttonStyle(TactileSignInButtonStyle(pressScale: 0.96))
                .foregroundStyle(.secondary)
                .disabled(client.isMutating)
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
        .background(
            RoundedRectangle(cornerRadius: 9, style: .continuous)
                .fill(Color.primary.opacity(dark ? 0.045 : 0.032))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 9, style: .continuous)
                .strokeBorder(Color.primary.opacity(dark ? 0.085 : 0.07), lineWidth: 0.8)
        )
    }

    private func displayNameEditor(status: CloudSyncStatus, dark: Bool) -> some View {
        let cleanDraft = CloudSyncClient.normalizedHandle(handleDraft)
        let charCount = cleanDraft.count
        let countValid = charCount >= 2 && charCount <= 24
        return VStack(alignment: .leading, spacing: 9) {
            HStack(spacing: 8) {
                Text(tr("Change display name"))
                    .font(.system(size: 11.5, weight: .semibold))
                Spacer()
                Text("\(charCount)/24")
                    .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                    .monospacedDigit()
                    .foregroundStyle(charCount > 24 ? alertText : Color.secondary)
            }

            if status.canUseSuggestedHandle, let suggested = status.displaySuggestedHandle {
                Button {
                    Task {
                        let ok = await client.useAccountName()
                        if ok {
                            isEditingHandle = false
                            focusedHandleField = nil
                        }
                    }
                } label: {
                    HStack(spacing: 6) {
                        providerIcon(for: status.provider)
                        Text(tr("Use %@", suggested))
                            .font(.system(size: 11.5, weight: .semibold))
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .background(
                        RoundedRectangle(cornerRadius: 7, style: .continuous)
                            .fill(Color.accentColor.opacity(dark ? 0.18 : 0.11))
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 7, style: .continuous)
                            .strokeBorder(Color.accentColor.opacity(dark ? 0.36 : 0.25), lineWidth: 0.8)
                    )
                }
                .buttonStyle(TactileSignInButtonStyle(pressScale: 0.96))
                .foregroundStyle(Color.accentColor)
                .disabled(client.isMutating)
            }

            GlassInputField(
                icon: "at",
                placeholder: tr("2–24 characters (letters, numbers, spaces, _ . -)"),
                text: $handleDraft,
                focusBinding: $focusedHandleField,
                focusValue: .customHandle
            ) {
                guard countValid, !client.isMutating else { return }
                Task {
                    let ok = await client.updateHandle(handleDraft)
                    if ok {
                        isEditingHandle = false
                        focusedHandleField = nil
                    }
                }
            }

            HStack(spacing: 8) {
                Button {
                    Task {
                        let ok = await client.updateHandle(handleDraft)
                        if ok {
                            isEditingHandle = false
                            focusedHandleField = nil
                        }
                    }
                } label: {
                    HStack(spacing: 5) {
                        if client.isMutating {
                            ProgressView().controlSize(.mini)
                        }
                        Text(tr("Save"))
                    }
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .disabled(!countValid || client.isMutating)

                Button(tr("Cancel")) {
                    openHandleEditor(for: status)
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(client.isMutating)

                Spacer(minLength: 6)

                if !status.isAnonymousHandle {
                    Button(tr("Use anonymous alias")) {
                        Task {
                            let ok = await client.useAnonymousHandle()
                            if ok {
                                isEditingHandle = false
                                focusedHandleField = nil
                            }
                        }
                    }
                    .buttonStyle(.borderless)
                    .font(.system(size: 11))
                    .foregroundStyle(.secondary)
                    .disabled(client.isMutating)
                }
            }

            Text(tr("Checked for prohibited words and shown on BurnBoard if you publish."))
                .font(.system(size: 10.5))
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(11)
        .background(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(Color.primary.opacity(dark ? 0.05 : 0.032))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(Color.primary.opacity(dark ? 0.10 : 0.08), lineWidth: 0.85)
        )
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

// Tactile press-scale button style for primary and OAuth sign-in controls.
private struct TactileSignInButtonStyle: ButtonStyle {
    var pressScale: CGFloat = 0.97
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(!reduceMotion && configuration.isPressed ? pressScale : 1)
            .opacity(configuration.isPressed ? 0.92 : 1)
            .animation(reduceMotion ? nil : .spring(response: 0.22, dampingFraction: 0.86), value: configuration.isPressed)
    }
}

// Crisp 4-color official Google "G" vector emblem (24×24 canonical grid).
private struct GoogleGMark: View {
    var size: CGFloat = 15

    var body: some View {
        Canvas { context, canvasSize in
            let s = min(canvasSize.width, canvasSize.height) / 24.0
            func pt(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: x * s, y: y * s) }

            var blue = Path()
            blue.move(to: pt(22.56, 12.25))
            blue.addCurve(to: pt(22.36, 10.00), control1: pt(22.56, 11.47), control2: pt(22.49, 10.72))
            blue.addLine(to: pt(12.00, 10.00))
            blue.addLine(to: pt(12.00, 14.26))
            blue.addLine(to: pt(17.92, 14.26))
            blue.addCurve(to: pt(15.71, 17.57), control1: pt(17.66, 15.63), control2: pt(16.88, 16.79))
            blue.addLine(to: pt(15.71, 20.34))
            blue.addLine(to: pt(19.28, 20.34))
            blue.addCurve(to: pt(22.56, 12.25), control1: pt(21.36, 18.42), control2: pt(22.56, 15.60))
            blue.closeSubpath()
            context.fill(blue, with: .color(Color(red: 0.259, green: 0.522, blue: 0.957)))

            var green = Path()
            green.move(to: pt(12.00, 23.00))
            green.addCurve(to: pt(19.28, 20.34), control1: pt(14.97, 23.00), control2: pt(17.46, 22.02))
            green.addLine(to: pt(15.71, 17.57))
            green.addCurve(to: pt(12.00, 18.63), control1: pt(14.73, 18.23), control2: pt(13.48, 18.63))
            green.addCurve(to: pt(5.84, 14.10), control1: pt(9.14, 18.63), control2: pt(6.71, 16.70))
            green.addLine(to: pt(2.18, 14.10))
            green.addLine(to: pt(2.18, 16.94))
            green.addCurve(to: pt(12.00, 23.00), control1: pt(3.99, 20.53), control2: pt(7.70, 23.00))
            green.closeSubpath()
            context.fill(green, with: .color(Color(red: 0.204, green: 0.659, blue: 0.325)))

            var yellow = Path()
            yellow.move(to: pt(5.84, 14.09))
            yellow.addCurve(to: pt(5.49, 12.00), control1: pt(5.62, 13.43), control2: pt(5.49, 12.73))
            yellow.addCurve(to: pt(5.84, 9.91), control1: pt(5.49, 11.27), control2: pt(5.62, 10.57))
            yellow.addLine(to: pt(5.84, 7.07))
            yellow.addLine(to: pt(2.18, 7.07))
            yellow.addCurve(to: pt(1.00, 12.00), control1: pt(1.43, 8.55), control2: pt(1.00, 10.22))
            yellow.addCurve(to: pt(2.18, 16.93), control1: pt(1.00, 13.78), control2: pt(1.43, 15.45))
            yellow.addLine(to: pt(5.03, 14.71))
            yellow.addLine(to: pt(5.84, 14.09))
            yellow.closeSubpath()
            context.fill(yellow, with: .color(Color(red: 0.984, green: 0.737, blue: 0.020)))

            var red = Path()
            red.move(to: pt(12.00, 5.38))
            red.addCurve(to: pt(16.21, 7.02), control1: pt(13.62, 5.38), control2: pt(15.06, 5.94))
            red.addLine(to: pt(19.36, 3.87))
            red.addCurve(to: pt(12.00, 1.00), control1: pt(17.45, 2.09), control2: pt(14.97, 1.00))
            red.addCurve(to: pt(2.18, 7.07), control1: pt(7.70, 1.00), control2: pt(3.99, 3.47))
            red.addLine(to: pt(5.84, 9.91))
            red.addCurve(to: pt(12.00, 5.38), control1: pt(6.71, 7.31), control2: pt(9.14, 5.38))
            red.closeSubpath()
            context.fill(red, with: .color(Color(red: 0.918, green: 0.263, blue: 0.208)))
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

// Crisp official GitHub Octocat vector mark (24×24 canonical grid, fallback when bundle assets aren't loaded).
private struct GitHubOctocatMark: View {
    var size: CGFloat = 15.5

    var body: some View {
        Canvas { context, canvasSize in
            let s = min(canvasSize.width, canvasSize.height) / 24.0
            func pt(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: x * s, y: y * s) }

            var p = Path()
            p.move(to: pt(12.000, 0.000))
            p.addCurve(to: pt(24.000, 11.790), control1: pt(18.630, 0.000), control2: pt(24.000, 5.276))
            p.addCurve(to: pt(15.825, 22.977), control1: pt(23.999, 16.857), control2: pt(20.710, 21.357))
            p.addCurve(to: pt(15.000, 22.417), control1: pt(15.225, 23.095), control2: pt(15.000, 22.727))
            p.addCurve(to: pt(15.015, 19.175), control1: pt(15.000, 22.019), control2: pt(15.015, 20.752))
            p.addCurve(to: pt(14.205, 16.994), control1: pt(15.015, 18.070), control2: pt(14.640, 17.362))
            p.addCurve(to: pt(19.680, 11.172), control1: pt(16.875, 16.699), control2: pt(19.680, 15.697))
            p.addCurve(to: pt(18.450, 8.003), control1: pt(19.680, 9.875), control2: pt(19.215, 8.828))
            p.addCurve(to: pt(18.330, 4.878), control1: pt(18.570, 7.708), control2: pt(18.990, 6.500))
            p.addCurve(to: pt(15.030, 6.087), control1: pt(18.330, 4.878), control2: pt(17.325, 4.554))
            p.addQuadCurve(to: pt(12.030, 5.689), control: pt(13.530, 5.748))
            p.addCurve(to: pt(9.030, 6.087), control1: pt(11.010, 5.689), control2: pt(9.990, 5.822))
            p.addCurve(to: pt(5.730, 4.878), control1: pt(6.735, 4.569), control2: pt(5.730, 4.878))
            p.addCurve(to: pt(5.610, 8.003), control1: pt(5.070, 6.500), control2: pt(5.490, 7.708))
            p.addCurve(to: pt(4.380, 11.172), control1: pt(4.845, 8.828), control2: pt(4.380, 9.890))
            p.addCurve(to: pt(9.840, 16.994), control1: pt(4.380, 15.682), control2: pt(7.170, 16.699))
            p.addCurve(to: pt(9.075, 18.571), control1: pt(9.495, 17.288), control2: pt(9.180, 17.804))
            p.addCurve(to: pt(5.580, 17.598), control1: pt(8.385, 18.881), control2: pt(6.660, 19.381))
            p.addCurve(to: pt(3.735, 16.389), control1: pt(5.355, 17.244), control2: pt(4.680, 16.375))
            p.addCurve(to: pt(3.750, 17.170), control1: pt(2.730, 16.404), control2: pt(3.330, 16.949))
            p.addCurve(to: pt(4.980, 18.836), control1: pt(4.260, 17.450), control2: pt(4.845, 18.497))
            p.addCurve(to: pt(9.015, 20.221), control1: pt(5.220, 19.499), control2: pt(6.000, 20.766))
            p.addCurve(to: pt(9.030, 22.417), control1: pt(9.015, 21.209), control2: pt(9.030, 22.137))
            p.addCurve(to: pt(8.205, 22.977), control1: pt(9.030, 22.727), control2: pt(8.805, 23.081))
            p.addCurve(to: pt(0.000, 11.791), control1: pt(3.303, 21.374), control2: pt(-0.003, 16.867))
            p.addCurve(to: pt(12.000, 0.000), control1: pt(0.000, 5.276), control2: pt(5.370, 0.000))
            p.closeSubpath()
            context.fill(p, with: .foreground)
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

// Reusable Liquid Glass input well replacing `.textFieldStyle(.roundedBorder)`.
private struct GlassInputField<FocusValue: Hashable>: View {
    let icon: String
    let placeholder: String
    @Binding var text: String
    var isMonospaced: Bool = false
    var focusBinding: FocusState<FocusValue?>.Binding
    var focusValue: FocusValue
    var submitAction: (() -> Void)? = nil

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var isFocused: Bool { focusBinding.wrappedValue == focusValue }

    var body: some View {
        let dark = colorScheme == .dark
        let accentFocus = dark
            ? Color(red: 0.97, green: 0.64, blue: 0.16)
            : Color(red: 0.88, green: 0.45, blue: 0.08)
        let shape = RoundedRectangle(cornerRadius: 10, style: .continuous)

        HStack(spacing: 9) {
            Image(systemName: icon)
                .font(.system(size: 12.5, weight: .medium))
                .foregroundStyle(isFocused ? accentFocus : Color.secondary.opacity(dark ? 0.78 : 0.72))
                .frame(width: 16, alignment: .center)

            TextField(
                "",
                text: $text,
                prompt: Text(placeholder).foregroundStyle(Color.secondary.opacity(dark ? 0.74 : 0.68))
            )
            .textFieldStyle(.plain)
            .font(isMonospaced
                ? .system(size: 13, weight: .medium, design: .monospaced)
                : .system(size: 13))
            .focused(focusBinding, equals: focusValue)
            .onSubmit { submitAction?() }
        }
        .padding(.horizontal, 12)
        .frame(height: 36)
        .background {
            shape.fill(
                dark
                    ? Color.white.opacity(isFocused ? 0.085 : 0.06)
                    : (isFocused ? Color.white.opacity(0.95) : Color.black.opacity(0.032))
            )
        }
        .overlay {
            shape.strokeBorder(
                isFocused
                    ? accentFocus.opacity(dark ? 0.82 : 0.75)
                    : (dark ? Color.white.opacity(0.115) : Color.black.opacity(0.088)),
                lineWidth: isFocused ? 1.25 : 0.85
            )
        }
        .shadow(
            color: isFocused ? accentFocus.opacity(dark ? 0.20 : 0.14) : .clear,
            radius: isFocused ? 4 : 0
        )
        .contentShape(shape)
        .onTapGesture {
            focusBinding.wrappedValue = focusValue
        }
        .animation(reduceMotion ? nil : .easeOut(duration: 0.14), value: isFocused)
    }
}

// Studio-grade Liquid Glass sign-in modal for creating or linking a Cloud Sync account.
struct CloudSyncConnectSheet: View {
    private enum AuthChannel: String, CaseIterable, Identifiable {
        case emailOtp, recoveryCode
        var id: String { rawValue }
        var title: String {
            switch self {
            case .emailOtp: return tr("Email 6-Digit Code")
            case .recoveryCode: return tr("Recovery Code")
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

    private enum InputField: Hashable {
        case email, emailHandle, emailCode, handle, recoveryCode, deviceName, handoffCode
    }

    @ObservedObject var client: CloudSyncClient
    let isDemo: Bool
    var onClose: (() -> Void)? = nil

    // The network mode it was opened in. One that doesn't sync changes only
    // when a sign-in button is pressed, and the service is asked nothing before.
    @State private var openedIn: PrivacyNetworkMode
    @State private var resumesCircles: Bool

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @State private var channel: AuthChannel
    @State private var userSelectedChannel = false
    @State private var mode: SetupMode = .create
    @State private var handleInput = ""
    @State private var deviceNameInput: String
    @State private var recoveryCodeInput = ""
    @State private var emailInput = ""
    @State private var emailHandleInput = ""
    @State private var emailCodeInput = ""
    @State private var activeOAuth: OAuthProvider?
    @State private var oauthHandoffCode = ""
    // The page shows a code to paste, instead of returning by itself.
    @State private var pastesCode = false
    @State private var showInspector = false
    @State private var hoveredOAuth: OAuthProvider?
    @State private var hoveredClose = false
    @State private var hoveredInspector = false
    @FocusState private var focusedField: InputField?
    @Namespace private var channelSwitcherNS
    @Namespace private var modeSwitcherNS

    private var defaultDevicePlaceholder: String { isDemo ? "MacBook Pro" : CloudSyncClient.defaultDeviceName }
    private var showsGitHub: Bool { isDemo || client.providers.github }
    private var showsGoogle: Bool { isDemo || client.providers.google }
    private var showsSocialSection: Bool { showsGitHub || showsGoogle || activeOAuth != nil }
    private var emailOtpEnabled: Bool { isDemo || client.providers.emailOtp }

    init(client: CloudSyncClient, isDemo: Bool, mode: PrivacyNetworkMode, onClose: (() -> Void)? = nil) {
        self.client = client
        self.isDemo = isDemo
        self.onClose = onClose
        _openedIn = State(initialValue: mode)
        _resumesCircles = State(initialValue: !isDemo && CircleBackground.waitsForCloud())
        _deviceNameInput = State(initialValue: isDemo ? "MacBook Pro" : CloudSyncClient.defaultDeviceName)
        // Reopened while the browser is still at it.
        _activeOAuth = State(initialValue: client.browserSignInURL.map { $0.path.contains("google") ? .google : .github })
        _channel = State(initialValue: (isDemo || client.providers.emailOtp) ? .emailOtp : .recoveryCode)
    }

    private func closeSheet() {
        if let onClose { onClose() } else { dismiss() }
    }

    var body: some View {
        let dark = colorScheme == .dark
        let surfaceFill = dark
            ? Color(red: 0.082, green: 0.094, blue: 0.122)
            : Color(red: 0.986, green: 0.988, blue: 0.994)

        ZStack(alignment: .topTrailing) {
            VStack(spacing: 0) {
                VStack(spacing: 0) {
                    heroHeader(dark: dark)

                    if let code = client.pendingRecoveryCode {
                        CloudSyncRecoveryCodeCallout(code: code) {
                            client.dismissRecoveryCode()
                            if client.status.connected { closeSheet() }
                        }
                        .padding(.top, 18)
                    }

                    if !client.status.connected {
                        if showsSocialSection {
                            socialSignInSection(dark: dark)
                                .padding(.top, 20)
                        }
                        if activeOAuth == nil {
                            if showsSocialSection {
                                hairlineDivider(label: tr("or continue without a password"), dark: dark)
                                    .padding(.top, 18)
                                    .padding(.bottom, 15)
                            } else {
                                Spacer().frame(height: 18)
                            }
                            channelPillSwitcher(dark: dark)
                            Group {
                                if channel == .emailOtp {
                                    emailOtpChannelView(dark: dark)
                                } else {
                                    recoveryCodeChannelView(dark: dark)
                                }
                            }
                            .padding(.top, 14)
                        }
                    }

                    if let info = client.infoMessage, !info.isEmpty {
                        HStack(alignment: .top, spacing: 7) {
                            Image(systemName: "checkmark.circle.fill")
                                .font(.system(size: 11.5))
                                .foregroundStyle(PageTint.payAsYouGo)
                                .padding(.top, 1)
                            Text(info)
                                .font(.system(size: 11.5))
                                .foregroundStyle(.secondary)
                                .fixedSize(horizontal: false, vertical: true)
                            Spacer(minLength: 0)
                        }
                        .padding(.horizontal, 11)
                        .padding(.vertical, 8)
                        .background(
                            RoundedRectangle(cornerRadius: 9, style: .continuous)
                                .fill(PageTint.payAsYouGo.opacity(dark ? 0.13 : 0.09))
                        )
                        .padding(.top, 12)
                        .transition(.opacity)
                    }

                    if let error = client.errorMessage, !error.isEmpty {
                        HStack(alignment: .top, spacing: 7) {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .font(.system(size: 11))
                                .foregroundStyle(warningText)
                                .padding(.top, 1)
                            Text(error)
                                .font(.system(size: 11.5))
                                .foregroundStyle(warningText)
                                .fixedSize(horizontal: false, vertical: true)
                            Spacer(minLength: 0)
                        }
                        .padding(.horizontal, 11)
                        .padding(.vertical, 8)
                        .background(
                            RoundedRectangle(cornerRadius: 9, style: .continuous)
                                .fill(warningText.opacity(dark ? 0.12 : 0.08))
                        )
                        .padding(.top, 12)
                        .transition(.opacity)
                    }
                }
                .padding(.horizontal, 24)
                .padding(.top, 28)
                .padding(.bottom, 18)

                privacyTrustFooter(dark: dark)
            }

            // Quiet circular dismiss control anchored top-right (replaces clunky footer Cancel bar).
            Button {
                closeSheet()
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(hoveredClose ? Color.primary : Color.secondary)
                    .frame(width: 26, height: 26)
                    .background(
                        Circle()
                            .fill(Color.primary.opacity(hoveredClose ? (dark ? 0.15 : 0.11) : (dark ? 0.085 : 0.055)))
                    )
                    .overlay(
                        Circle()
                            .strokeBorder(Color.primary.opacity(dark ? 0.12 : 0.07), lineWidth: 0.6)
                    )
                    .frame(width: 36, height: 36)
                    .contentShape(Circle())
            }
            .buttonStyle(TactileSignInButtonStyle(pressScale: 0.96))
            .keyboardShortcut(.cancelAction)
            .onHover { hoveredClose = $0 }
            .help(tr("Close"))
            .accessibilityLabel(tr("Close"))
            .padding(.top, 10)
            .padding(.trailing, 10)
        }
        .frame(width: 440)
        .background {
            ZStack(alignment: .top) {
                surfaceFill

                // Restrained Liquid Glass ambient bloom behind the Solar Ring Mark (zero disco glare).
                RadialGradient(
                    colors: [
                        Color(red: 0.96, green: 0.60, blue: 0.08).opacity(dark ? 0.12 : 0.08),
                        Color(red: 0.94, green: 0.44, blue: 0.10).opacity(dark ? 0.04 : 0.025),
                        Color.clear,
                    ],
                    center: UnitPoint(x: 0.42, y: 0.04),
                    startRadius: 8,
                    endRadius: 210
                )
                .frame(height: 230)
                .allowsHitTesting(false)

                RadialGradient(
                    colors: [
                        Color(red: 0.24, green: 0.56, blue: 0.98).opacity(dark ? 0.10 : 0.06),
                        Color.clear,
                    ],
                    center: UnitPoint(x: 0.64, y: 0.07),
                    startRadius: 6,
                    endRadius: 190
                )
                .frame(height: 220)
                .allowsHitTesting(false)
            }
        }
        .task { if !isDemo, openedIn == .cloudSync { await client.refreshProviders() } }
        .onAppear {
            if !userSelectedChannel {
                channel = emailOtpEnabled ? .emailOtp : .recoveryCode
            }
        }
        .onChange(of: client.providers.emailOtp) { _, enabled in
            if !userSelectedChannel { channel = enabled ? .emailOtp : .recoveryCode }
        }
        .onChange(of: client.status.connected) {
            if client.status.connected && client.pendingRecoveryCode == nil {
                closeSheet()
            }
        }
        .sheet(isPresented: $showInspector) {
            OutboundInspectorView(isDemo: isDemo, deviceName: deviceNameInput)
                .environment(\.locale, AppLanguage.current.locale)
                .environment(\.layoutDirection, AppLanguage.current.layoutDirection)
        }
    }

    // MARK: - Hero Header

    private func heroHeader(dark: Bool) -> some View {
        VStack(spacing: 0) {
            MeterTile(size: 52, cornerRadius: 13)
                .overlay(
                    RoundedRectangle(cornerRadius: 13, style: .continuous)
                        .strokeBorder(Color.white.opacity(dark ? 0.22 : 0.42), lineWidth: 0.75)
                )
                .shadow(color: Color.black.opacity(dark ? 0.48 : 0.14), radius: 5, y: 2)
                .shadow(color: Color(red: 0.95, green: 0.56, blue: 0.08).opacity(dark ? 0.24 : 0.16), radius: 16, y: 7)

            Text(tr("Sign in to BurnRings"))
                .font(.system(size: 20, weight: .semibold))
                .tracking(-0.3)
                .multilineTextAlignment(.center)
                .padding(.top, 14)

            Text(client.status.staysPaused
                 ? tr("This Mac was paused and stays paused until you turn sync on.")
                 : tr("Your Macs sync as soon as you sign in. You can pause at any time."))
                .font(.system(size: 12))
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .lineSpacing(2)
                .frame(maxWidth: 320)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.top, 5)
        }
        .frame(maxWidth: .infinity)
    }

    // MARK: - Promoted Social Sign-In

    private func socialSignInSection(dark: Bool) -> some View {
        VStack(spacing: 9) {
            if activeOAuth == nil && showsGitHub {
                githubSignInButton(dark: dark)
            }
            if activeOAuth == nil && showsGoogle {
                googleSignInButton(dark: dark)
            }
            if let provider = activeOAuth {
                Group {
                    if pastesCode { oauthHandoffCard(provider: provider, dark: dark) }
                    else { browserCard(provider: provider, dark: dark) }
                }
                    .transition(reduceMotion ? .opacity : .opacity.combined(with: .move(edge: .top)))
            }
        }
    }

    private func signIn(with provider: OAuthProvider) {
        withAnimation(reduceMotion ? nil : .spring(response: 0.3, dampingFraction: 0.9)) {
            activeOAuth = provider
            pastesCode = false
        }
        guard !isDemo else { return }
        let deviceName = deviceNameInput
        Task {
            let outcome = await client.signInWithBrowser(
                provider: provider.rawValue, deviceName: deviceName,
                open: { url in
                    #if DEBUG
                    if DemoDriver.takesPage(url) { return }
                    #endif
                    NSWorkspace.shared.open(url)
                },
                connected: Self.comeForward
            )
            if outcome == .unsupported { pasteCode(from: provider) }
            else if client.browserSignInURL == nil, !pastesCode { activeOAuth = nil }
        }
    }

    // Asking the system to open this app brings it over the browser, which
    // `activate` alone may not do for an app in the background.
    private static func comeForward() {
        let configuration = NSWorkspace.OpenConfiguration()
        configuration.activates = true
        NSWorkspace.shared.openApplication(at: Bundle.main.bundleURL, configuration: configuration)
    }

    // The way that needs nothing from the browser but its page: for one on
    // another computer, or one that may not reach this computer.
    private func pasteCode(from provider: OAuthProvider) {
        pastesCode = true
        activeOAuth = provider
        guard !isDemo else { return }
        Task {
            await client.cancelBrowserSignIn()
            if let page = await client.codePage(for: provider.rawValue) { NSWorkspace.shared.open(page) }
        }
    }

    private func browserCard(provider: OAuthProvider, dark: Bool) -> some View {
        let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
        return VStack(alignment: .leading, spacing: 11) {
            HStack(alignment: .top, spacing: 10) {
                ProgressView().controlSize(.small).padding(.top, 1)
                VStack(alignment: .leading, spacing: 3) {
                    Text(tr("Continue with %@ in your browser", provider.name))
                        .font(.system(size: 12.5, weight: .semibold))
                    Text(tr("BurnRings comes back by itself once you approve."))
                        .font(.system(size: 11.5)).foregroundStyle(.secondary)
                }
                .fixedSize(horizontal: false, vertical: true)
            }
            HStack(spacing: 14) {
                Button(tr("Open the page again")) {
                    if !isDemo, let page = client.browserSignInURL { NSWorkspace.shared.open(page) }
                }
                Button(tr("Use a code instead")) { pasteCode(from: provider) }
                Spacer(minLength: 0)
                Button(tr("Cancel")) {
                    Task { await client.cancelBrowserSignIn() }
                    withAnimation(reduceMotion ? nil : .spring(response: 0.28, dampingFraction: 0.9)) { activeOAuth = nil }
                }
            }
            .buttonStyle(.borderless)
            .font(.system(size: 11, weight: .medium))
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(shape.fill(Color.primary.opacity(dark ? 0.055 : 0.038)))
        .overlay(shape.strokeBorder(Color.primary.opacity(dark ? 0.11 : 0.085), lineWidth: 0.85))
    }

    private func githubSignInButton(dark: Bool) -> some View {
        let hovered = hoveredOAuth == .github
        let shape = RoundedRectangle(cornerRadius: 11, style: .continuous)

        return Button {
            signIn(with: .github)
        } label: {
            HStack(spacing: 9) {
                if let image = BrandAssets.image(for: "github") {
                    Image(nsImage: image)
                        .renderingMode(.template)
                        .resizable()
                        .scaledToFit()
                        .frame(width: 15.5, height: 15.5)
                } else {
                    GitHubOctocatMark(size: 15.5)
                }
                Text(tr("Continue with GitHub"))
                    .font(.system(size: 13, weight: .semibold))
                    .tracking(-0.1)
            }
            .foregroundStyle(Color.white)
            .frame(maxWidth: .infinity)
            .frame(height: 40)
            .background {
                if dark {
                    shape.fill(Color.white.opacity(hovered ? 0.15 : 0.11))
                } else {
                    shape.fill(
                        hovered
                            ? Color(red: 0.145, green: 0.153, blue: 0.180)
                            : Color(red: 0.110, green: 0.114, blue: 0.133)
                    )
                }
            }
            .overlay {
                shape.strokeBorder(
                    LinearGradient(
                        colors: [
                            Color.white.opacity(dark ? 0.24 : 0.18),
                            Color.white.opacity(dark ? 0.08 : 0.04),
                        ],
                        startPoint: .top,
                        endPoint: .bottom
                    ),
                    lineWidth: 1
                )
            }
            .shadow(
                color: Color.black.opacity(dark ? (hovered ? 0.34 : 0.24) : (hovered ? 0.18 : 0.12)),
                radius: hovered ? 8 : 5,
                y: hovered ? 3 : 2
            )
            .contentShape(shape)
        }
        .buttonStyle(TactileSignInButtonStyle())
        .onHover { inside in
            withAnimation(reduceMotion ? nil : .easeOut(duration: 0.14)) {
                hoveredOAuth = inside ? .github : (hoveredOAuth == .github ? nil : hoveredOAuth)
            }
        }
    }

    private func googleSignInButton(dark: Bool) -> some View {
        let hovered = hoveredOAuth == .google
        let shape = RoundedRectangle(cornerRadius: 11, style: .continuous)

        return Button {
            signIn(with: .google)
        } label: {
            HStack(spacing: 9) {
                GoogleGMark(size: 15.5)
                Text(tr("Continue with Google"))
                    .font(.system(size: 13, weight: .semibold))
                    .tracking(-0.1)
            }
            .foregroundStyle(dark ? Color.white.opacity(0.95) : Color(red: 0.110, green: 0.114, blue: 0.133))
            .frame(maxWidth: .infinity)
            .frame(height: 40)
            .background {
                if dark {
                    shape.fill(Color.white.opacity(hovered ? 0.135 : 0.10))
                } else {
                    shape.fill(hovered ? Color(red: 0.980, green: 0.984, blue: 0.992) : Color.white)
                }
            }
            .overlay {
                shape.strokeBorder(
                    dark ? Color.white.opacity(hovered ? 0.20 : 0.14) : Color.black.opacity(hovered ? 0.14 : 0.10),
                    lineWidth: 1
                )
            }
            .shadow(
                color: Color.black.opacity(dark ? 0.22 : (hovered ? 0.085 : 0.055)),
                radius: hovered ? 8 : 5,
                y: hovered ? 3 : 2
            )
            .shadow(
                color: dark ? .clear : Color.black.opacity(0.03),
                radius: 1.5,
                y: 0.5
            )
            .contentShape(shape)
        }
        .buttonStyle(TactileSignInButtonStyle())
        .onHover { inside in
            withAnimation(reduceMotion ? nil : .easeOut(duration: 0.14)) {
                hoveredOAuth = inside ? .google : (hoveredOAuth == .google ? nil : hoveredOAuth)
            }
        }
    }

    private func oauthHandoffCard(provider: OAuthProvider, dark: Bool) -> some View {
        let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
        return VStack(alignment: .leading, spacing: 9) {
            HStack(spacing: 6) {
                Text(tr("Paste the handoff code from %@", provider.name))
                    .font(.system(size: 11.5, weight: .semibold))
                Spacer()
                Button(tr("Cancel")) {
                    withAnimation(reduceMotion ? nil : .spring(response: 0.28, dampingFraction: 0.9)) {
                        activeOAuth = nil
                        pastesCode = false
                        oauthHandoffCode = ""
                    }
                }
                .buttonStyle(.borderless)
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(.secondary)
            }

            Text(tr("Use the code within 5 minutes. If it expires, cancel and sign in again."))
                .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            GlassInputField(
                icon: "key.fill",
                placeholder: "handoff-…",
                text: $oauthHandoffCode,
                isMonospaced: true,
                focusBinding: $focusedField,
                focusValue: .handoffCode
            )

            GlassInputField(
                icon: "laptopcomputer",
                placeholder: defaultDevicePlaceholder,
                text: $deviceNameInput,
                focusBinding: $focusedField,
                focusValue: .deviceName
            )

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
        }
        .padding(12)
        .background(shape.fill(Color.primary.opacity(dark ? 0.055 : 0.038)))
        .overlay(shape.strokeBorder(Color.primary.opacity(dark ? 0.11 : 0.085), lineWidth: 0.85))
    }

    // MARK: - Divider & Switcher

    private func hairlineDivider(label: String, dark: Bool) -> some View {
        let lineColor = Color.primary.opacity(dark ? 0.20 : 0.13)
        return HStack(spacing: 11) {
            LinearGradient(
                stops: [
                    .init(color: Color.clear, location: 0),
                    .init(color: lineColor, location: 0.35),
                    .init(color: lineColor, location: 1),
                ],
                startPoint: .leading,
                endPoint: .trailing
            )
            .frame(height: 0.75)
            Text(label)
                .font(.system(size: 11))
                .foregroundStyle(.secondary)
                .fixedSize()
            LinearGradient(
                stops: [
                    .init(color: lineColor, location: 0),
                    .init(color: lineColor, location: 0.65),
                    .init(color: Color.clear, location: 1),
                ],
                startPoint: .leading,
                endPoint: .trailing
            )
            .frame(height: 0.75)
        }
    }

    private func channelPillSwitcher(dark: Bool) -> some View {
        HStack(spacing: 3) {
            ForEach(AuthChannel.allCases) { option in
                let selected = channel == option
                Button {
                    userSelectedChannel = true
                    client.errorMessage = nil
                    client.infoMessage = nil
                    withAnimation(reduceMotion ? nil : .spring(response: 0.28, dampingFraction: 0.9)) {
                        channel = option
                    }
                } label: {
                    Text(option.title)
                        .font(.system(size: 11.5, weight: selected ? .semibold : .medium))
                        .foregroundStyle(selected ? Color.primary : Color.secondary)
                        .lineLimit(1)
                        .minimumScaleFactor(0.85)
                        .frame(maxWidth: .infinity)
                        .frame(height: 28)
                        .background {
                            if selected {
                                Capsule()
                                    .fill(dark ? Color.white.opacity(0.14) : Color.white)
                                    .overlay(
                                        Capsule()
                                            .strokeBorder(
                                                dark ? Color.white.opacity(0.16) : Color.black.opacity(0.06),
                                                lineWidth: 0.65
                                            )
                                    )
                                    .shadow(
                                        color: Color.black.opacity(dark ? 0.28 : 0.08),
                                        radius: 3.5,
                                        y: 1
                                    )
                                    .matchedGeometryEffect(id: "activeChannelPill", in: channelSwitcherNS)
                            }
                        }
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(selected ? .isSelected : [])
            }
        }
        .padding(3)
        .background(Capsule().fill(Color.primary.opacity(dark ? 0.075 : 0.055)))
        .overlay(Capsule().strokeBorder(Color.primary.opacity(dark ? 0.09 : 0.065), lineWidth: 0.65))
    }

    // MARK: - Passwordless Channels

    private func emailOtpChannelView(dark: Bool) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            if !emailOtpEnabled {
                VStack(alignment: .leading, spacing: 10) {
                    HStack(alignment: .top, spacing: 8) {
                        Image(systemName: "envelope.badge.shield.half.filled")
                            .font(.system(size: 13))
                            .foregroundStyle(.secondary)
                            .padding(.top, 1)
                        Text(tr("Email sign-in is not configured on this sync server yet. Use Recovery Code for instant setup without an email."))
                            .font(.system(size: 11.5))
                            .foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    Button(tr("Switch to Recovery Code")) {
                        userSelectedChannel = true
                        withAnimation(reduceMotion ? nil : .spring(response: 0.28, dampingFraction: 0.9)) {
                            channel = .recoveryCode
                        }
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                }
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(RoundedRectangle(cornerRadius: 11, style: .continuous).fill(Color.primary.opacity(dark ? 0.055 : 0.038)))
            } else if let sentEmail = client.emailOtpSentTo {
                HStack(spacing: 6) {
                    Text(tr("Enter the 6-digit code sent to %@", sentEmail))
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(.secondary)
                    Spacer(minLength: 4)
                    Button(tr("Use another email")) {
                        emailCodeInput = ""
                        client.resetEmailOtp()
                    }
                    .buttonStyle(.borderless)
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(Color.accentColor)
                }

                GlassInputField(
                    icon: "number",
                    placeholder: "000000",
                    text: $emailCodeInput,
                    isMonospaced: true,
                    focusBinding: $focusedField,
                    focusValue: .emailCode
                )

                GlassInputField(
                    icon: "laptopcomputer",
                    placeholder: defaultDevicePlaceholder,
                    text: $deviceNameInput,
                    focusBinding: $focusedField,
                    focusValue: .deviceName
                )

                cloudSyncPrimaryButton(
                    title: tr("Verify & connect"),
                    loading: client.isMutating,
                    disabled: client.isMutating,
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
                .padding(.top, 2)

                HStack {
                    Spacer()
                    Button(tr("Resend code")) {
                        Task { await client.startEmailOtp(email: sentEmail, handle: emailHandleInput) }
                    }
                    .buttonStyle(.borderless)
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(.secondary)
                    .disabled(client.isMutating)
                    Spacer()
                }
            } else {
                GlassInputField(
                    icon: "envelope",
                    placeholder: "you@example.com",
                    text: $emailInput,
                    focusBinding: $focusedField,
                    focusValue: .email,
                    submitAction: submitEmailOtpStart
                )

                GlassInputField(
                    icon: "at",
                    placeholder: tr("Handle (optional)"),
                    text: $emailHandleInput,
                    focusBinding: $focusedField,
                    focusValue: .emailHandle,
                    submitAction: submitEmailOtpStart
                )

                cloudSyncPrimaryButton(
                    title: tr("Send 6-digit code"),
                    loading: client.isMutating,
                    disabled: client.isMutating,
                    dark: dark,
                    action: submitEmailOtpStart
                )
                .padding(.top, 2)
            }
        }
    }

    private func submitEmailOtpStart() {
        Task {
            await client.startEmailOtp(email: emailInput, handle: emailHandleInput)
        }
    }

    private func recoveryCodeChannelView(dark: Bool) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                HStack(spacing: 4) {
                    Image(systemName: "bolt.fill")
                        .font(.system(size: 8.5, weight: .bold))
                    Text(tr("Fastest · No email needed"))
                        .font(.system(size: 10.5, weight: .semibold))
                        .lineLimit(1)
                }
                .foregroundStyle(PageTint.payAsYouGo)
                .padding(.horizontal, 8)
                .padding(.vertical, 3.5)
                .background(Capsule().fill(PageTint.payAsYouGo.opacity(dark ? 0.17 : 0.11)))

                Spacer(minLength: 4)

                HStack(spacing: 2) {
                    ForEach(SetupMode.allCases) { option in
                        let chosen = mode == option
                        Button {
                            client.errorMessage = nil
                            withAnimation(reduceMotion ? nil : .spring(response: 0.25, dampingFraction: 0.9)) {
                                mode = option
                            }
                        } label: {
                            Text(option.title)
                                .font(.system(size: 10.5, weight: chosen ? .semibold : .medium))
                                .foregroundStyle(chosen ? Color.primary : Color.secondary)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 3.5)
                                .background {
                                    if chosen {
                                        Capsule()
                                            .fill(dark ? Color.white.opacity(0.13) : Color.white)
                                            .shadow(color: Color.black.opacity(dark ? 0.22 : 0.07), radius: 2, y: 0.5)
                                            .matchedGeometryEffect(id: "activeModePill", in: modeSwitcherNS)
                                    }
                                }
                                .contentShape(Capsule())
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(2)
                .background(Capsule().fill(Color.primary.opacity(dark ? 0.07 : 0.05)))
            }

            GlassInputField(
                icon: "at",
                placeholder: "@handle",
                text: $handleInput,
                focusBinding: $focusedField,
                focusValue: .handle,
                submitAction: submitRecoveryCode
            )

            if mode == .link {
                GlassInputField(
                    icon: "key.fill",
                    placeholder: "sync-…",
                    text: $recoveryCodeInput,
                    isMonospaced: true,
                    focusBinding: $focusedField,
                    focusValue: .recoveryCode,
                    submitAction: submitRecoveryCode
                )
            }

            GlassInputField(
                icon: "laptopcomputer",
                placeholder: defaultDevicePlaceholder,
                text: $deviceNameInput,
                focusBinding: $focusedField,
                focusValue: .deviceName,
                submitAction: submitRecoveryCode
            )

            cloudSyncPrimaryButton(
                title: mode == .create ? tr("Create Cloud Sync account") : tr("Link this Mac"),
                loading: client.isMutating,
                disabled: client.isMutating,
                dark: dark,
                action: submitRecoveryCode
            )
            .padding(.top, 2)
        }
    }

    private func submitRecoveryCode() {
        Task {
            switch mode {
            case .create:
                await client.register(handle: handleInput, deviceName: deviceNameInput)
            case .link:
                await client.link(handle: handleInput, recoveryCode: recoveryCodeInput, deviceName: deviceNameInput)
            }
        }
    }

    // MARK: - Primary CTA & Privacy Trust Footer

    private func cloudSyncPrimaryButton(title: String, loading: Bool, disabled: Bool, dark: Bool, action: @escaping () -> Void) -> some View {
        let shape = RoundedRectangle(cornerRadius: 10, style: .continuous)

        return Button(action: action) {
            HStack(spacing: 7) {
                if loading {
                    ProgressView()
                        .controlSize(.mini)
                        .tint(.white)
                }
                Text(title)
                    .font(.system(size: 13, weight: .semibold))
                    .tracking(-0.1)
            }
            .foregroundStyle(Color.white.opacity(disabled ? 0.65 : 1))
            .frame(maxWidth: .infinity)
            .frame(height: 38)
            .background {
                shape.fill(
                    LinearGradient(
                        colors: [
                            Color(red: 0.961, green: 0.565, blue: 0.098),
                            Color(red: 0.902, green: 0.365, blue: 0.125),
                        ],
                        startPoint: .top,
                        endPoint: .bottom
                    )
                )
                .opacity(disabled ? 0.55 : 1)
            }
            .overlay {
                shape.strokeBorder(
                    LinearGradient(
                        colors: [
                            Color.white.opacity(0.36),
                            Color.white.opacity(0.06),
                        ],
                        startPoint: .top,
                        endPoint: .bottom
                    ),
                    lineWidth: 1
                )
            }
            .shadow(
                color: Color(red: 0.918, green: 0.400, blue: 0.110).opacity(disabled ? 0 : (dark ? 0.30 : 0.24)),
                radius: 9,
                y: 4
            )
            .contentShape(shape)
        }
        .buttonStyle(TactileSignInButtonStyle())
        .disabled(disabled)
    }

    private func promise(_ symbol: String, _ tint: Color, _ text: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 7) {
            Image(systemName: symbol)
                .font(.system(size: 9.5, weight: .semibold))
                .foregroundStyle(tint)
                .frame(width: 12)
                .accessibilityHidden(true)
            Text(text)
                .font(.system(size: 11))
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func privacyTrustFooter(dark: Bool) -> some View {
        let linkTint = dark
            ? Color(red: 0.98, green: 0.69, blue: 0.28)
            : Color(red: 0.78, green: 0.39, blue: 0.05)

        return VStack(spacing: 0) {
            Rectangle()
                .fill(Color.primary.opacity(dark ? 0.09 : 0.075))
                .frame(height: 0.5)

            VStack(spacing: 8) {
                VStack(alignment: .leading, spacing: 6) {
                    promise("checkmark", PageTint.payAsYouGo,
                            tr("Syncs: daily token counts by tool and model (this month and any saved history), remaining quotas, prepaid balances and reset times (up to the last 31 days), and this Mac’s model name."))
                    promise("lock.fill", PageTint.payAsYouGo,
                            tr("Never uploaded to BurnRings: prompts, file names, API keys and your tools’ sign-in tokens."))
                    promise("trophy", .secondary, resumesCircles
                            ? tr("Signing in puts nothing on the public board. Automatic updates to your private circles resume.")
                            : tr("BurnBoard is separate. Signing in does not join or publish anything."))
                    if openedIn != .cloudSync {
                        promise("network", .secondary, tr("Signing in changes the network mode from %@ to Cloud Sync.", openedIn.shortTitle))
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                Button {
                    showInspector = true
                } label: {
                    HStack(spacing: 3) {
                        Text(tr("Inspect outbound data"))
                            .font(.system(size: 10.5, weight: .semibold))
                        Image(systemName: "arrow.up.right")
                            .font(.system(size: 8.5, weight: .bold))
                    }
                    .foregroundStyle(linkTint.opacity(hoveredInspector ? 1 : 0.88))
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .onHover { hoveredInspector = $0 }
            }
            .padding(.horizontal, 20)
            .padding(.vertical, 13)
            .frame(maxWidth: .infinity)
            .background(Color.primary.opacity(dark ? 0.025 : 0.018))
        }
    }
}
