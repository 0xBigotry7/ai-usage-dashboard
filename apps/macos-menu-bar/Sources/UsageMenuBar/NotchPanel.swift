import AppKit
import OSLog
import SwiftUI

// The panel that lives in the notch: two "ears" either side of the camera
// housing that cycle through the plans, and a row of full cards that drops
// down when the pointer rests there. It gets out of Blurt's way while Blurt
// is listening (see AudioActivity.swift).
//
// Open/close and yield events are logged; to watch them live:
//   log stream --predicate 'subsystem == "dev.aiusage.dashboard.menubar"'

private let panelLog = Logger(subsystem: "dev.aiusage.dashboard.menubar", category: "notch")

// Sizes and timings for the notch panel, in points and seconds. Everything
// here is at card size 1; callers multiply by the card-size scale.
enum NotchMetrics {
    static let earWidth: CGFloat = 118
    static let openWidth: CGFloat = 1196
    static let sideInset: CGFloat = 18
    static let footerHeight: CGFloat = 34
    // Room around the open panel, so that the spring that opens it is not
    // cut off at the window's edge. The panel casts no shadow: the window
    // would cut one off square.
    static let margin: CGFloat = 40
    // A pause on the way past must not open the panel.
    static let dwell: TimeInterval = 0.18
    static let closeDelay: TimeInterval = 0.4
    static let tickInterval: TimeInterval = 7

    // Notch strip + gap + one row of cards + footer, top to bottom.
    static func openHeight(notchHeight: CGFloat, scale: CGFloat) -> CGFloat {
        notchHeight + 8 + gaugeCardHeight * scale + 8 + footerHeight * scale + 12
    }

    // Five cards across, or as much of that as the screen has room for.
    static func openWidth(scale: CGFloat, screenWidth: CGFloat) -> CGFloat {
        min(max(640, railWidth(cards: 5, scale: scale) + 2 * sideInset), max(320, screenWidth - 24))
    }
}

// The bits of panel state that both the AppKit side (NotchPanelController,
// which owns the window and does the hit-testing) and the SwiftUI side
// (NotchIsland, which draws) need to agree on.
@MainActor
final class NotchState: ObservableObject {
    @Published var isOpen = false
    // Which source the collapsed panel is showing beside the notch.
    @Published var tick = 0
    // Another app is using the notch right now; stay out of its way.
    @Published var yielding = false
    @Published var notchWidth: CGFloat = 195
    @Published var notchHeight: CGFloat = 33
    @Published var panelWidth: CGFloat = NotchMetrics.openWidth
    @Published var scale: CGFloat = 1
    // Whether the closed panel is drawn, or waits unseen for the pointer.
    @Published var drawnClosed = true
}

// What grows out of the notch. Collapsed, it shows one source at a time on
// either side of the camera housing; open, every plan's card in one row.
// Collapsed it is black, so that it reads as part of the notch. Open, it is
// black through at night; by day only a strip as tall as the notch stays
// black, and the cards lie on glass below it.
struct NotchIsland: View {
    @ObservedObject var store: UsageStore
    @ObservedObject var state: NotchState
    // Opens the app's window: at a plan's page, or where it was.
    let openWindow: (PanelPage?) -> Void
    var openSettings: () -> Void = {}
    @ObservedObject private var updates = Updater.shared
    @State private var railOffset: CGFloat = 0
    @State private var railMax: CGFloat = 0
    @State private var pointedCard: String?
    @State private var cardLanding: Landing?
    @State private var movingStack: String?
    @State private var pointedBalance: String?
    @State private var openPointed = false
    // The system's light or dark; the panel's window follows it.
    @Environment(\.colorScheme) private var systemScheme
    // With Reduce Motion on, the panel and its ears fade instead of moving.
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @AppStorage(KeptOrder.cardsKey) private var cardOrder = ""
    private var planStacks: [CardStackGroup] { cardStacks(store.cards(in: .notch), order: cardOrder) }
    private var plans: [UsageProvider] { planStacks.flatMap(\.cards) }
    private var tickerPlans: [UsageProvider] {
        plans.filter { $0.state == "ready" && $0.gauge?.value != nil }
    }
    private var prepaid: [UsageProvider] { store.presentedProviders.filter { $0.isPrepaid && $0.state == "ready" && store.isShown($0, in: .notch) } }
    private var openHeight: CGFloat { NotchMetrics.openHeight(notchHeight: state.notchHeight, scale: state.scale) }
    private var alertAtUsed: Double { Double(store.notificationThreshold) }

    var body: some View {
        let showEars = !state.isOpen && !state.yielding && state.drawnClosed && (store.collectionStopped || !tickerPlans.isEmpty)
        let byDay = state.isOpen && systemScheme == .light
        let width = state.isOpen ? state.panelWidth : state.notchWidth + 2 * NotchMetrics.earWidth
        let height = state.isOpen ? openHeight : state.notchHeight
        let radius: CGFloat = state.isOpen ? 22 : 11
        ZStack(alignment: .top) {
            if byDay {
                // The desktop shows through, lightened the way the dashboard
                // window's glass is by day.
                NotchGlass(bottomRadius: radius)
                    .overlay(UnevenRoundedRectangle(bottomLeadingRadius: radius, bottomTrailingRadius: radius, style: .continuous)
                        .fill(Color.white.opacity(0.48)))
                    .frame(width: width, height: height)
                    .transition(.opacity.animation(.easeOut(duration: 0.2)))
            }
            if state.isOpen || showEars {
                UnevenRoundedRectangle(bottomLeadingRadius: byDay ? 0 : radius, bottomTrailingRadius: byDay ? 0 : radius, style: .continuous)
                    .fill(Color.black)
                    .frame(width: width, height: byDay ? state.notchHeight : height)
                    // A panel not drawn while closed comes out of the notch.
                    .transition(state.drawnClosed || reduceMotion ? .opacity : .scale(scale: 0.16, anchor: .top).combined(with: .opacity))
            }
            if state.isOpen {
                sheet(byDay: byDay)
                    .frame(width: state.panelWidth, height: openHeight, alignment: .top)
                    .transition(.opacity.animation(.easeOut(duration: 0.22).delay(0.12)))
            } else if showEars {
                ears
                    .frame(width: width, height: state.notchHeight)
                    .environment(\.colorScheme, .dark)
                    .transition(.opacity)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .animation(reduceMotion ? nil : .spring(response: 0.42, dampingFraction: 0.86), value: state.isOpen)
        .animation(.easeOut(duration: 0.2), value: showEars)
    }

    // One plan at a time beside the notch. With collecting switched off,
    // the turn also comes to a line saying so, and the plans' last
    // readings are dimmed.
    @ViewBuilder private var ears: some View {
        let turn = state.tick % (tickerPlans.count + (store.collectionStopped ? 1 : 0))
        if turn == tickerPlans.count {
            stoppedEars
        } else {
            planEars(tickerPlans[turn]).opacity(store.collectionStopped ? 0.55 : 1)
        }
    }

    private var turnTransition: AnyTransition {
        reduceMotion ? .opacity : .asymmetric(insertion: .opacity.combined(with: .offset(y: 5)), removal: .opacity)
    }

    private var stoppedEars: some View {
        let time = store.lastUpdated.map { $0.formatted(.dateTime.hour().minute().locale(AppLanguage.current.locale)) }
        return HStack(spacing: 0) {
            HStack(spacing: 6) {
                Image(systemName: "pause.circle").frame(width: 15, height: 15)
                // Short: the ear is narrow, and the pause sign says the rest.
                Text(tr("Stopped")).lineLimit(1).minimumScaleFactor(0.7)
            }
            .frame(width: NotchMetrics.earWidth - 14, alignment: .leading)
            .padding(.leading, 14)

            Color.clear.frame(width: state.notchWidth)

            // The time alone: with its words in front it had to shrink to
            // fit the ear, and stood smaller than the word on the other side.
            Text(time ?? "—").monospacedDigit().lineLimit(1).minimumScaleFactor(0.7)
                .accessibilityLabel(time.map { tr("Data from %@", $0) } ?? "—")
                .frame(width: NotchMetrics.earWidth - 14, alignment: .trailing)
                .padding(.trailing, 14)
        }
        .foregroundStyle(.secondary)
        .font(.system(size: 12.5, weight: .semibold))
        .id("collection-stopped")
        .transition(turnTransition)
        .animation(.easeOut(duration: 0.25), value: state.tick)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(CollectorHealth(store: store).long)
    }

    // Left of the notch the source's mark and name, right of it the limit
    // that heads its card.
    private func planEars(_ provider: UsageProvider) -> some View {
        let tint = BrandAssets.tint(id: provider.id, fallback: provider.accent, dark: true)
        // The limit on the first line of the card, in the order the user keeps.
        let order = KeptOrder.decode(UserDefaults.standard.string(forKey: KeptOrder.ringsKey(provider.id)))
        let ring = provider.gauge?.value.flatMap { gaugeArranged($0, order: order).rows.first?.ring }
        let expired = ring.flatMap { ringResetDate($0) }.map { $0 <= Date() } ?? false
        // A limit older than its card is as old here as there, and no warning.
        let older = ring.flatMap { provider.olderSource(of: $0, merged: store.mergedSources(into: provider.id)) } != nil
        let stale = older || provider.isStale(forExpiredWindow: expired)
        let low = ring?.isLow(at: alertAtUsed) ?? false
        return HStack(spacing: 0) {
            HStack(spacing: 6) {
                if let image = BrandAssets.image(for: provider.id) {
                    Image(nsImage: image).resizable().renderingMode(.template).scaledToFit().frame(width: 15, height: 15)
                        .accountBadge(provider.accountNumber, size: 9, fill: tint, overhang: 2)
                        .deviceBadge(provider.deviceMark, size: 9.5, fill: tint, overhang: 2.5)
                }
                Text(earName(provider)).lineLimit(1).minimumScaleFactor(0.8)
            }
            .foregroundStyle(tint)
            .frame(width: NotchMetrics.earWidth - 14, alignment: .leading)
            .padding(.leading, 14)

            Color.clear.frame(width: state.notchWidth)

            HStack(spacing: 5) {
                if stale || provider.olderReading {
                    Image(systemName: "clock").font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(stale && !older && provider.passive != true ? Color.orange : Color.secondary)
                }
                if low { LowMark(size: 10) }
                // Dimmed as on its card, and so is the number unless it is low.
                RingMark(remaining: ring?.remainingPercent ?? 0, color: tint, lineWidth: 2.6).frame(width: 12, height: 12)
                    .opacity(stale ? 0.45 : 1)
                Text((expired ? tr("Prior") + " " : "") + formatPercent(ring?.remainingPercent)).monospacedDigit().lineLimit(1).minimumScaleFactor(0.75)
            }
            .foregroundStyle(low ? alertTextColor(dark: true) : stale ? .secondary : tint)
            .frame(width: NotchMetrics.earWidth - 14, alignment: .trailing)
            .padding(.trailing, 14)
        }
        .font(.system(size: 12.5, weight: .semibold))
        .id(provider.id)
        .transition(turnTransition)
        .animation(.easeOut(duration: 0.25), value: state.tick)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(([provider.cardTitle, tr("%@ remaining", formatPercent(ring?.remainingPercent))]
            + (low ? [tr("At the alert line")] : []) + (stale ? [tr("Stale data")] : [])).joined(separator: ", "))
    }

    // The source's short name, whose mark carries the account's number; for a
    // local or remote slot the source's initials and the slot's name.
    private func earName(_ provider: UsageProvider) -> String {
        if let name = provider.localCardName { return name }
        return accountBaseID(provider.id) == provider.id || provider.accountNumber != nil || provider.deviceMark != nil ? gaugeShortName(provider.plainName)
            : provider.shortName + "·" + (provider.name.components(separatedBy: " · ").last ?? "")
    }

    private func sheet(byDay: Bool) -> some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                // The installation's mark, or its name where none is set.
                HStack(spacing: 10 * state.scale) {
                    Text(store.displayMark)
                        .font(.system(size: 12.5 * state.scale, weight: .semibold, design: store.branding?.mark == nil ? .default : .monospaced))
                        .fixedSize()
                    if let (lines, pace, old) = verdict { verdictLine(lines, pace, old) }
                }
                // As far as the camera housing and no further.
                .frame(maxWidth: max(0, (state.panelWidth - state.notchWidth) / 2 - NotchMetrics.sideInset - 14), alignment: .leading)
                Spacer(minLength: 0)
                Text(updatedText).font(.system(size: 12 * state.scale)).monospacedDigit().foregroundStyle(.secondary).lineLimit(1)
                if let shown = railPage {
                    Text(verbatim: shown).font(.system(size: 12 * state.scale)).monospacedDigit().foregroundStyle(.secondary)
                        .accessibilityHidden(true)
                }
                RailArrows(offset: $railOffset, maxOffset: railMax, scale: state.scale)
            }
            .frame(height: state.notchHeight)
            .padding(.horizontal, 6)
            // The strip beside the notch is black by day too.
            .environment(\.colorScheme, .dark)

            cardsAndFooter(byDay: byDay)
                .environment(\.colorScheme, byDay ? .light : .dark)
                .environment(\.panelSurface, byDay ? .glass : .black)
        }
        .padding(.horizontal, NotchMetrics.sideInset)
    }

    // The one plan that needs a thought now, or nothing: a panel with every
    // plan in order has only its name up there. Bad news holds until the reset,
    // also from an old reading.
    private var verdict: (lines: [String], pace: LimitPace, old: Bool)? {
        guard !store.collectionStopped else { return nil }
        let now = Date()
        let limits = plans.filter { $0.sourceKind != "manual" }.flatMap { provider -> [(plan: UsageProvider, part: String?, pace: LimitPace, old: Bool)] in
            guard let (gauge, rows) = keptGauge(provider, order: UserDefaults.standard.string(forKey: KeptOrder.ringsKey(provider.id))) else { return [] }
            let merged = store.mergedSources(into: provider.id)
            return limitPaces(rows, merged: merged, alertAtUsed: alertAtUsed, now: now).filter(\.pace.isNews).map {
                (provider, gaugePart(gauge, pool: $0.row.pool, ring: $0.row.ring), $0.pace, provider.isStale($0.row.ring, merged: merged, at: now))
            }
        }
        guard let index = tightest(limits.map(\.pace)) else { return nil }
        let (plan, part, pace, old) = limits[index]
        // A name of the user's own is not cut.
        if let name = plan.localCardName { return ([pace.sentence(about: [name, part].compactMap { $0 }.joined(separator: " "))], pace, old) }
        return (pace.sentences(about: plan.name, part: part, number: plan.accountNumber), pace, old)
    }

    // Beside the camera housing small cards leave less room: what is left goes
    // first, since the card has it in large. An old number stays on the card,
    // beside its age.
    private func verdictLine(_ lines: [String], _ pace: LimitPace, _ old: Bool) -> some View {
        let full = pace.state == .out || old ? [] : [lines[0] + " · " + tr("%@ left", formatPercent(pace.remaining))]
        return HStack(spacing: 5 * state.scale) {
            if pace.state.marked { LowMark(size: 10 * state.scale) }
            ViewThatFits(in: .horizontal) {
                ForEach(full + lines, id: \.self) { Text($0) }
            }
            .monospacedDigit().lineLimit(1)
        }
        .font(.system(size: 12 * state.scale))
        .foregroundStyle(.secondary)
        .help(lines[0])
        .accessibilityElement(children: .ignore)
        .accessibilityLabel((full.first ?? lines[0]))
    }

    // Which cards of how many are in view, once some are not: "1–5 / 6".
    private var railPage: String? {
        let count = planStacks.count, step = railWidth(cards: 2, scale: state.scale) - railWidth(cards: 1, scale: state.scale)
        guard railMax > 0, count > 1 else { return nil }
        let room = state.panelWidth - 2 * NotchMetrics.sideInset
        let first = min(count, Int((railOffset / step).rounded(.up)) + 1)
        let last = min(count, Int(((railOffset + room + gaugeCardSpacing * state.scale + 1) / step).rounded(.down)))
        return first < last ? "\u{2066}\(first)–\(last) / \(count)\u{2069}" : "\u{2066}\(first) / \(count)\u{2069}"
    }

    // The cards and the line under them.
    @ViewBuilder private func cardsAndFooter(byDay: Bool) -> some View {
        if plans.isEmpty {
            Text(store.cardProviders.isEmpty ? tr("No plans to show yet") : CardPlace.allHiddenText)
                .font(.system(size: 12 * state.scale)).foregroundStyle(.secondary).multilineTextAlignment(.center)
                .frame(maxWidth: .infinity).frame(height: gaugeCardHeight * state.scale)
                .padding(.top, 8)
        } else {
            let stacks = planStacks
            CardRail(count: stacks.count, scale: state.scale, headroom: StackFront.headroom * state.scale,
                     offset: $railOffset, maxOffset: $railMax) {
                ForEach(stacks) { group in
                    CardStack(group: group, motion: .fan, scale: state.scale, moving: $movingStack) { provider in
                        GaugeCard(
                            provider: provider,
                            merged: store.mergedSources(into: provider.id),
                            alertAtUsed: alertAtUsed,
                            openDetails: { openWindow(.detail(provider.id)) }
                        )
                        .cardScaled(state.scale)
                    }
                    .modifier(CardMove(id: group.id, order: stacks.map(\.id), scale: state.scale, pointed: $pointedCard,
                                       landing: $cardLanding, moving: $movingStack,
                                       open: { openWindow(StackFront.card(in: group).map { .detail($0.id) }) }) {
                        cardOrder = keptOrder(ofStacks: $0, in: stacks, stored: cardOrder)
                    })
                }
            }
            .padding(.top, 8)
        }

        HStack(spacing: 10) {
            if !prepaid.isEmpty {
                Text(tr("Pay-as-you-go")).foregroundStyle(.secondary)
                ForEach(prepaid) { provider in
                    Button { openWindow(.prepaid) } label: {
                        HStack(spacing: 6) {
                            GlassLogo(provider: provider, size: 22 * state.scale, playing: pointedBalance == provider.id)
                            Text(provider.cardTitle).fontWeight(.semibold).lineLimit(1)
                            Text(provider.balance.map { formatBalance($0) } ?? "—")
                                .fontWeight(.semibold).monospacedDigit()
                                .foregroundStyle(BrandAssets.tint(id: provider.id, fallback: provider.accent, dark: !byDay))
                                .opacity(provider.isStale ? 0.45 : 1)
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .onHover { inside in
                        if inside { pointedBalance = provider.id } else if pointedBalance == provider.id { pointedBalance = nil }
                    }
                    .help(tr("View %@ balance and collection details", provider.cardTitle))
                    .accessibilityLabel("\(provider.cardTitle), \(provider.balance.map { formatBalance($0) } ?? "—")")
                }
            }
            Spacer()
            if let pill = UpdatePillState(updater: updates) {
                CompactUpdatePill(state: pill, scale: state.scale) {
                    if pill.canDirectInstall && updates.canInstallDirectly {
                        Task { await updates.installAvailableUpdate() }
                    } else {
                        openSettings()
                    }
                }
            }
            // A button to look at, though fainter than any ring.
            Button { openWindow(nil) } label: {
                HStack(spacing: 6 * state.scale) {
                    Image(systemName: "macwindow").font(.system(size: 11 * state.scale, weight: .medium))
                    Text(tr("Open %@", store.displayName)).fontWeight(.medium)
                }
                .padding(.horizontal, 11 * state.scale)
                .frame(height: 24 * state.scale)
                .background(Capsule().fill(Color.primary.opacity(openPointed ? 0.18 : 0.1)))
                .contentShape(Capsule())
            }
            .buttonStyle(.plain)
            .onHover { openPointed = $0 }
        }
        .font(.system(size: 12 * state.scale))
        .frame(height: NotchMetrics.footerHeight * state.scale)
        .padding(.horizontal, 6)
        .padding(.top, 8)
    }

    private var updatedText: String {
        // Anything but a collector at work is said the way the window says it.
        if store.collectionStopped || store.nodeSetup != nil || store.collectorNotAnswering || store.collectorIsStalled || store.errorMessage != nil {
            return CollectorHealth(store: store).long
        }
        guard let date = store.lastUpdated else { return tr("Collector is starting…") }
        let text = freshnessText(date)
        return text.prefix(1).uppercased() + text.dropFirst()
    }
}

// The notch panel's glass by day: the system material, blurring the desktop
// behind the panel, cut to the panel's rounded bottom corners. The cut is a
// mask on the view itself; the system draws this glass outside SwiftUI.
struct NotchGlass: NSViewRepresentable {
    let bottomRadius: CGFloat

    func makeNSView(context: Context) -> NSVisualEffectView {
        let view = NSVisualEffectView()
        view.material = .hudWindow
        view.blendingMode = .behindWindow
        view.state = .active
        view.maskImage = Self.mask(radius: bottomRadius)
        return view
    }

    func updateNSView(_ view: NSVisualEffectView, context: Context) {
        view.maskImage = Self.mask(radius: bottomRadius)
    }

    // Square at the top, round at the bottom, stretched to any size.
    private static func mask(radius: CGFloat) -> NSImage {
        let edge = 2 * radius + 1
        let image = NSImage(size: NSSize(width: edge, height: edge), flipped: false) { rect in
            NSColor.black.setFill()
            NSBezierPath(roundedRect: rect, xRadius: radius, yRadius: radius).fill()
            NSBezierPath(rect: NSRect(x: 0, y: radius, width: edge, height: edge - radius)).fill()
            return true
        }
        image.capInsets = NSEdgeInsets(top: radius, left: radius, bottom: radius, right: radius)
        image.resizingMode = .stretch
        return image
    }
}

// Owns the borderless panel under the notch. The panel is always as large as
// it gets when open and lets clicks through while collapsed; the pointer is
// polled rather than tracked so that it works over full-screen apps too.
@MainActor
final class NotchPanelController {
    private let store: UsageStore
    private let state = NotchState()
    private var panel: NSPanel?
    private var pollTimer: Timer?
    private var tickTimer: Timer?
    private var screenObserver: NSObjectProtocol?
    private var hoverSince: Date?
    private var awaySince: Date?
    private var pollCount = 0
    // Where the panel is now, and on which screen.
    private var place = NotchPlace(frame: .zero, visibleFrame: .zero, safeTop: 0, left: nil, right: nil)
    private var placedOn: CGDirectDisplayID?
    private var closedAt = Date.distantPast
    var onOpen: (() -> Void)?
    private var otherIslandRunning = false
    private var otherIslandPID: pid_t?
    private var otherIslandDropping = false
    private var holdUntil = Date.distantPast

    // Blurt draws its own island on the notch: hovering the notch opens it,
    // and it grows ears while it records or takes dictation. Its ears are
    // narrower than ours and sit inside them, so ours step aside for them.
    private static let otherIslandBundle = "dev.blurt.recorder"

    // A demo script works the panel on whatever screen there is, though the
    // settings give it none.
    private let onAnyScreen: Bool

    init(store: UsageStore, onAnyScreen: Bool = false) {
        self.store = store
        self.onAnyScreen = onAnyScreen
    }

    var isRunning: Bool { panel != nil }
    var isOpen: Bool { state.isOpen }

    // The screen the closed panel lives on: the one with a notch, or else the
    // first without, which is the one with the menu bar. A kind of screen
    // that is switched off is passed over.
    private func homeScreen() -> NSScreen? {
        let screens = onAnyScreen ? NSScreen.screens : NSScreen.screens.filter { NotchMode.on($0) != .off }
        return screens.first(where: NotchPlace.hasNotch) ?? screens.first
    }

    // Puts the panel up and starts the 20 Hz pointer poll. A no-op if it's
    // already running. Where no connected screen is to have it, it waits for
    // one that is.
    func start() {
        if screenObserver == nil {
            screenObserver = NotificationCenter.default.addObserver(
                forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main
            ) { [weak self] _ in
                Task { @MainActor in self?.screensChanged() }
            }
        }
        guard panel == nil, let screen = homeScreen() else { return }
        let panel = NSPanel(
            contentRect: .zero,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = false
        panel.isMovable = false
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.ignoresMouseEvents = true
        // Above the menu bar and above another island's windows, so that the
        // open panel is never drawn half under them.
        panel.level = NSWindow.Level(rawValue: NSWindow.Level.statusBar.rawValue + 3)
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        // The panel follows the system's light and dark: it is glass by day.
        let host = NSHostingView(rootView: NotchIsland(
            store: store,
            state: state,
            openWindow: { [weak self, store] page in
                self?.setOpen(false)
                store.openWindow(at: page)
            },
            openSettings: { [weak self, store] in
                self?.setOpen(false)
                store.openWindow(at: .settings, section: .general)
            }
        ).modifier(SpeaksChosenLanguage()))
        host.sizingOptions = []
        panel.contentView = host
        self.panel = panel
        layout(on: screen)
        panel.orderFrontRegardless()

        pollTimer = Timer.scheduledTimer(withTimeInterval: 1.0 / 20, repeats: true) { [weak self] _ in
            // On the main run loop, so on the main actor: no task for each turn.
            MainActor.assumeIsolated { self?.poll() }
        }
        pollTimer?.tolerance = 0.01
        tickTimer = Timer.scheduledTimer(withTimeInterval: NotchMetrics.tickInterval, repeats: true) { [weak self] _ in
            Task { @MainActor in
                guard let self, !self.state.isOpen, !self.state.yielding else { return }
                self.state.tick += 1
            }
        }
    }

    // Tears it all down; safe to call more than once.
    func stop() {
        if let screenObserver { NotificationCenter.default.removeObserver(screenObserver) }
        screenObserver = nil
        takeDown()
    }

    private func takeDown() {
        pollTimer?.invalidate()
        tickTimer?.invalidate()
        pollTimer = nil
        tickTimer = nil
        panel?.orderOut(nil)
        panel = nil
        state.isOpen = false
    }

    // Lid closed, display plugged in or out, resolution changed: re-fit, or
    // take the panel down until a screen that is to have it is there.
    private func screensChanged() {
        guard let screen = homeScreen() else { takeDown(); return }
        if panel == nil { start() } else { layout(on: screen) }
    }

    // The card size, and when the panel shows, are preferences; follow them
    // when they change.
    func applyPreferences() {
        guard panel != nil else { return }
        guard let screen = homeScreen() else { takeDown(); return }
        let scale = CardSize.stored(UserDefaults.standard.string(forKey: CardSize.preferenceKey)).scale
        let drawn = NotchMode.on(screen) == .always
        if scale != state.scale || (!state.isOpen && (screen.displayID != placedOn || drawn != state.drawnClosed)) {
            layout(on: screen)
        } else if state.isOpen, let here = NSScreen.screens.first(where: { $0.displayID == placedOn }) {
            // Not laid out again under the pointer; this is for when it closes.
            state.drawnClosed = NotchMode.on(here) == .always
        }
    }

    // Sizes the window for the *open* panel and centres it on the notch. The
    // window never resizes on open/close; SwiftUI animates inside it, and
    // `ignoresMouseEvents` keeps the closed state from eating clicks.
    private func layout(on screen: NSScreen) {
        guard let panel else { return }
        place = NotchPlace(screen)
        placedOn = screen.displayID
        state.notchWidth = place.notchWidth
        state.notchHeight = place.notchHeight
        state.drawnClosed = NotchMode.on(screen) == .always
        state.scale = CardSize.stored(UserDefaults.standard.string(forKey: CardSize.preferenceKey)).scale
        state.panelWidth = NotchMetrics.openWidth(scale: state.scale, screenWidth: screen.frame.width)
        let size = NSSize(
            width: state.panelWidth + 2 * NotchMetrics.margin,
            height: NotchMetrics.openHeight(notchHeight: state.notchHeight, scale: state.scale) + NotchMetrics.margin
        )
        let centerX = place.clampedPanelMidX(panelWidth: state.panelWidth)
        panel.setFrame(
            NSRect(x: centerX - size.width / 2, y: place.top - size.height, width: size.width, height: size.height),
            display: true
        )
    }

    private func setOpen(_ open: Bool) {
        // Set every time: an open panel that lets the pointer through would
        // look open and do nothing.
        panel?.ignoresMouseEvents = !open
        guard state.isOpen != open else { return }
        state.isOpen = open
        if open { onOpen?() } else { closedAt = Date() }
        panelLog.notice("notch panel \(open ? "opened" : "closed", privacy: .public)")
        hoverSince = nil
        awaySince = nil
    }

    // Opens the panel without the pointer, and keeps it open that long even
    // though the pointer is elsewhere.
    func open(holdingFor seconds: TimeInterval) {
        guard panel != nil, !state.yielding else { return }
        holdUntil = Date().addingTimeInterval(seconds)
        setOpen(true)
    }

    // Runs 20x a second. We poll the pointer instead of using a tracking
    // area because the window ignores mouse events while closed, so it'd
    // never get the enter event in the first place.
    private func poll() {
        guard let home = homeScreen() else { return }
        pollCount += 1
        // Twice a second and five times a second: these ask the system for its
        // windows and its audio, which is slow next to reading the pointer.
        if pollCount % 10 == 0 { findOtherIsland() }
        if pollCount % 4 == 0 { refreshYielding() }
        let point = NSEvent.mouseLocation
        let now = Date()
        if !state.isOpen { followPointer(point, home: home, now: now) }

        if state.isOpen {
            let height = NotchMetrics.openHeight(notchHeight: state.notchHeight, scale: state.scale)
            let centerX = place.clampedPanelMidX(panelWidth: state.panelWidth)
            let body = NSRect(x: centerX - state.panelWidth / 2, y: place.top - height, width: state.panelWidth, height: height + 2)
                .insetBy(dx: -8, dy: -8)
            // A drag that leaves the panel is still a drag on the panel.
            if body.contains(point) || NSEvent.pressedMouseButtons != 0 || now < holdUntil {
                awaySince = nil
            } else if let since = awaySince {
                if now.timeIntervalSince(since) >= NotchMetrics.closeDelay { setOpen(false) }
            } else {
                awaySince = now
            }
            return
        }

        guard !state.yielding else { hoverSince = nil; return }
        guard place.opens(at: point, drawn: state.drawnClosed, notchTaken: otherIslandRunning) else { hoverSince = nil; return }
        if let since = hoverSince {
            if now.timeIntervalSince(since) >= NotchMetrics.dwell { setOpen(true) }
        } else {
            hoverSince = now
        }
    }

    // The closed panel waits on its home screen. The pointer pushed against
    // the middle of another screen's top edge takes it there, and it goes
    // home again once it has closed.
    private func followPointer(_ point: CGPoint, home: NSScreen, now: Date) {
        var wanted = home
        if let under = NSScreen.at(point), under.displayID != home.displayID, NotchMode.on(under) != .off,
           NotchPlace(under).edge.contains(point) {
            wanted = under
        }
        guard wanted.displayID != placedOn else { return }
        // Not before the panel has finished closing where it is.
        if wanted.displayID == home.displayID, now.timeIntervalSince(closedAt) < 0.6 { return }
        hoverSince = nil
        layout(on: wanted)
    }

    // Whether the other island runs, and whether something is being dragged
    // onto it: while a drag is under way it puts a window over its own panel,
    // one level up, to catch the drop. Its windows are not ours to ask, so
    // this goes by what the window server reports.
    private func findOtherIsland() {
        let app = NSRunningApplication.runningApplications(withBundleIdentifier: Self.otherIslandBundle).first
        otherIslandRunning = app != nil
        otherIslandPID = app?.processIdentifier
        // Listing the windows is not free, and only a held button can drag.
        guard let pid = otherIslandPID, NSEvent.pressedMouseButtons != 0 else {
            otherIslandDropping = false
            return
        }
        otherIslandDropping = ((CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]]) ?? []).contains { window in
            (window[kCGWindowOwnerPID as String] as? pid_t) == pid
                && (window[kCGWindowLayer as String] as? Int) == Int(NSWindow.Level.statusBar.rawValue) + 2
        }
    }

    // The other island grows its ears while it listens: dictation, a voice
    // note, a recording. Its microphone is on for exactly that long, and the
    // audio server says so without asking any permission. Ours fade out for
    // that time and come back after.
    private func refreshYielding() {
        let listening = otherIslandPID.map { AudioActivity.isRunning(.input, pid: $0) } ?? false
        let yield = otherIslandDropping || listening
        if state.yielding != yield {
            state.yielding = yield
            panelLog.notice("stepping aside \(yield ? "begins" : "ends", privacy: .public)")
        }
        // Stepping aside closes the open panel, though never under a held
        // button: a card being dragged would be dropped halfway.
        if yield, state.isOpen, NSEvent.pressedMouseButtons == 0 { setOpen(false) }
    }

    // For the demo export: the open panel in a window of its own, drawn the
    // way the screen draws it. `--demo-notch-ears` draws the closed panel
    // instead, at the turn of the line that says collecting is off when it is.
    static func demoBitmap(store: UsageStore) -> NSBitmapImageRep? {
        let state = NotchState()
        let ears = ProcessInfo.processInfo.arguments.contains("--demo-notch-ears")
        // `--demo-plain-screen` draws it as on a screen without a notch.
        if ProcessInfo.processInfo.arguments.contains("--demo-plain-screen") {
            state.notchWidth = NotchPlace.standInWidth
            state.notchHeight = NotchPlace.standInHeight
        }
        state.isOpen = !ears
        state.tick = store.cards(in: .notch).filter { $0.state == "ready" && $0.gauge?.value != nil }.count
        state.scale = CardSize.stored(UserDefaults.standard.string(forKey: CardSize.preferenceKey)).scale
        state.panelWidth = NotchMetrics.openWidth(scale: state.scale, screenWidth: 1470)
        let size = ears
            ? NSSize(width: state.notchWidth + 2 * NotchMetrics.earWidth, height: state.notchHeight)
            : NSSize(width: state.panelWidth, height: NotchMetrics.openHeight(notchHeight: state.notchHeight, scale: state.scale))
        let window = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.borderless], backing: .buffered, defer: false)
        window.appearance = NSAppearance(named: .darkAqua)
        let host = NSHostingView(rootView: NotchIsland(store: store, state: state, openWindow: { _ in }).modifier(SpeaksChosenLanguage()))
        host.sizingOptions = []
        host.frame = NSRect(origin: .zero, size: size)
        window.contentView = host
        host.layoutSubtreeIfNeeded()
        guard let bitmap = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { return nil }
        host.cacheDisplay(in: host.bounds, to: bitmap)
        return bitmap
    }
}
