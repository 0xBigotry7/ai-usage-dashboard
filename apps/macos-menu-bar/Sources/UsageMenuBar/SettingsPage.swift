import AppKit
import SwiftUI

// Building blocks for the settings page: the section list (sidebar or tabs),
// the glass plate a section sits on, and the small controls the rows use.
// The page itself, which owns the state these bind to, is in MenuBarPanel.

// The groups of the settings page, in the order they are listed. General
// holds the alerts, launch at login, the League and updates; the card order is
// part of Appearance; the notch panel, the menu bar item and the desktop widget are
// all under Other places, being other ways of showing the same cards.
enum SettingsSection: String, CaseIterable, Identifiable {
    case general, appearance, otherPlaces, sources

    // The narrowest page that has room for the list beside a group.
    static let sideBySideWidth: CGFloat = 700

    var id: String { rawValue }

    var title: String {
        switch self {
        case .general: return tr("General")
        case .appearance: return tr("Appearance")
        case .otherPlaces: return tr("Other places")
        case .sources: return tr("Sources")
        }
    }

    var symbol: String {
        switch self {
        case .general: return "gearshape"
        case .appearance: return "paintpalette"
        case .otherPlaces: return "macwindow.on.rectangle"
        case .sources: return "cable.connector.horizontal"
        }
    }

    var tint: Color {
        switch self {
        case .general: return PageTint.general
        case .appearance: return PageTint.appearance
        case .otherPlaces: return PageTint.otherPlaces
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

// The share of a limit at which it turns red and, with alerts on, notifies.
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
            .help(tr("A limit turns red once this much of it is used. Scroll here to change it."))
        }
        // One adjustable element: pressing a merged group would step it down.
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(tr("Alert when used"))
        .accessibilityValue(tr("%d percent used", value))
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

// Opt-in Cloud Sync & Multi-Device section inside Settings › General.
struct CloudSyncSettingsView: View {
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

    @ObservedObject var client: CloudSyncClient
    @Environment(\.colorScheme) private var colorScheme
    @State private var mode: SetupMode = .create
    @State private var handleInput = ""
    @State private var deviceNameInput = CloudSyncClient.defaultDeviceName
    @State private var recoveryCodeInput = ""
    @State private var copiedCode = false
    @State private var confirmDelete = false

    init(client: CloudSyncClient = .shared) {
        self.client = client
    }

    var body: some View {
        let dark = colorScheme == .dark
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .top, spacing: 8) {
                Image(systemName: "lock.shield")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(PageTint.history)
                    .padding(.top, 1)
                Text(tr("Optional. Syncs only sanitized daily token totals and hourly quota history across your devices and links your AI Usage League rank. Prompts, file paths, and API keys never leave this Mac."))
                    .font(.system(size: 11))
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if let code = client.pendingRecoveryCode {
                recoveryCodeCallout(code, dark: dark)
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
                disconnectedForm(dark: dark)
            }

            if let error = client.errorMessage, !error.isEmpty {
                SettingsIssue(error)
            }
        }
        .task {
            await client.refreshStatus()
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

    private func recoveryCodeCallout(_ code: String, dark: Bool) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Image(systemName: "key.fill")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(Color.accentColor)
                Text(tr("Save your recovery sync code"))
                    .font(.system(size: 12, weight: .semibold))
                Spacer()
                Button(tr("I have saved it")) {
                    client.dismissRecoveryCode()
                }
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

    private func disconnectedForm(dark: Bool) -> some View {
        VStack(alignment: .leading, spacing: 10) {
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
            .font(.system(size: 11.5))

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
                    TextField(CloudSyncClient.defaultDeviceName, text: $deviceNameInput)
                        .textFieldStyle(.roundedBorder)
                        .frame(maxWidth: 260)
                }
            }
            .padding(10)
            .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Color.primary.opacity(dark ? 0.05 : 0.035)))

            HStack(spacing: 10) {
                Button {
                    Task {
                        switch mode {
                        case .create:
                            await client.register(handle: handleInput, deviceName: deviceNameInput)
                        case .link:
                            await client.link(handle: handleInput, recoveryCode: recoveryCodeInput, deviceName: deviceNameInput)
                        }
                    }
                } label: {
                    HStack(spacing: 6) {
                        if client.isMutating {
                            ProgressView().controlSize(.mini)
                        }
                        Text(mode == .create ? tr("Create Cloud Sync account") : tr("Link this Mac"))
                    }
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .disabled(client.isMutating || CloudSyncClient.normalizedHandle(handleInput).isEmpty
                          || (mode == .link && recoveryCodeInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty))
                Spacer()
            }
        }
    }

    private func connectedView(dark: Bool) -> some View {
        let status = client.status
        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Circle().fill(Color.green).frame(width: 7, height: 7)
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
            SettingsRow(tr("Publish merged rank to Open League")) {
                Toggle(tr("Publish merged rank to Open League"), isOn: Binding(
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
