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
        min(max(640, railWidth(cards: 5, scale: scale) + 2 * sideInset), screenWidth - 24)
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
}

// What grows out of the notch. Collapsed, it shows one source at a time on
// either side of the camera housing; open, every plan's card in one row.
// Collapsed it is black, so that it reads as part of the notch. Open, it is
// black through at night; by day only a strip as tall as the notch stays
// black, and the cards lie on glass below it.
struct NotchIsland: View {
    @ObservedObject var store: UsageStore
    @ObservedObject var state: NotchState
    let openDashboard: () -> Void
    @State private var railOffset: CGFloat = 0
    @State private var railMax: CGFloat = 0
    @State private var pointedCard: String?
    @State private var cardLanding: Landing?
    @State private var pointedBalance: String?
    // The system's light or dark; the panel's window follows it.
    @Environment(\.colorScheme) private var systemScheme

    @AppStorage(KeptOrder.cardsKey) private var cardOrder = ""
    private var plans: [UsageProvider] { inKeptOrder(store.cardProviders, cardOrder) }
    private var tickerPlans: [UsageProvider] {
        plans.filter { $0.state == "ready" && $0.gauge?.value != nil }
    }
    private var prepaid: [UsageProvider] { store.providers.filter { $0.isPrepaid && $0.state == "ready" } }
    private var openHeight: CGFloat { NotchMetrics.openHeight(notchHeight: state.notchHeight, scale: state.scale) }
    private var alertAtUsed: Double { Double(store.notificationThreshold) }

    var body: some View {
        let showEars = !state.isOpen && !state.yielding && !tickerPlans.isEmpty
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
        .animation(.spring(response: 0.42, dampingFraction: 0.86), value: state.isOpen)
        .animation(.easeOut(duration: 0.2), value: showEars)
    }

    // Left of the notch the source's mark and name, right of it the limit
    // that heads its card.
    private var ears: some View {
        let provider = tickerPlans[state.tick % tickerPlans.count]
        let tint = BrandAssets.tint(id: provider.id, fallback: provider.accent, dark: true)
        // The limit on the first line of the card, in the order the user keeps.
        let order = KeptOrder.decode(UserDefaults.standard.string(forKey: KeptOrder.ringsKey(provider.id)))
        let ring = provider.gauge?.value.flatMap { gaugeArranged($0, order: order).rows.first?.ring }
        let color = (ring?.usedPercent ?? 0) >= alertAtUsed ? gaugeAlertColor : tint
        return HStack(spacing: 0) {
            HStack(spacing: 6) {
                if let image = BrandAssets.image(for: provider.id) {
                    Image(nsImage: image).resizable().renderingMode(.template).scaledToFit().frame(width: 15, height: 15)
                }
                Text(accountBaseID(provider.id) == provider.id ? gaugeShortName(provider.name) : provider.shortName + "·" + (provider.name.components(separatedBy: " · ").last ?? "")).lineLimit(1).minimumScaleFactor(0.8)
            }
            .foregroundStyle(tint)
            .frame(width: NotchMetrics.earWidth - 14, alignment: .leading)
            .padding(.leading, 14)

            Color.clear.frame(width: state.notchWidth)

            HStack(spacing: 5) {
                RingMark(remaining: ring?.remainingPercent ?? 0, color: color, lineWidth: 2.6).frame(width: 12, height: 12)
                Text(formatPercent(ring?.remainingPercent)).monospacedDigit()
            }
            .foregroundStyle(color)
            .frame(width: NotchMetrics.earWidth - 14, alignment: .trailing)
            .padding(.trailing, 14)
        }
        .font(.system(size: 12.5, weight: .semibold))
        .id(provider.id)
        .transition(.asymmetric(insertion: .opacity.combined(with: .offset(y: 5)), removal: .opacity))
        .animation(.easeOut(duration: 0.25), value: state.tick)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(provider.name + ", " + tr("%@ remaining", formatPercent(ring?.remainingPercent)))
    }

    private func sheet(byDay: Bool) -> some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                // The installation's mark, or its name where none is set.
                Text(store.displayMark)
                    .font(.system(size: 12.5 * state.scale, weight: .semibold, design: store.branding?.mark == nil ? .default : .monospaced))
                Spacer()
                Text(updatedText).font(.system(size: 12 * state.scale)).foregroundStyle(.secondary)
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

    // The cards and the line under them.
    @ViewBuilder private func cardsAndFooter(byDay: Bool) -> some View {
        if plans.isEmpty {
            Text(tr("No plans to show yet")).font(.system(size: 12)).foregroundStyle(.secondary)
                .frame(maxWidth: .infinity).frame(height: gaugeCardHeight * state.scale)
                .padding(.top, 8)
        } else {
            CardRail(count: plans.count, scale: state.scale, offset: $railOffset, maxOffset: $railMax) {
                ForEach(plans) { provider in
                    GaugeCard(
                        provider: provider,
                        merged: store.mergedSources(into: provider.id),
                        alertAtUsed: alertAtUsed,
                        openDetails: openDashboard
                    )
                    .cardScaled(state.scale)
                    .modifier(CardMove(id: provider.id, order: plans.map(\.id), scale: state.scale, pointed: $pointedCard,
                                       landing: $cardLanding, open: openDashboard) {
                        cardOrder = KeptOrder.encode($0)
                    })
                }
            }
            .padding(.top, 8)
        }

        HStack(spacing: 10) {
            if !prepaid.isEmpty {
                Text(tr("Pay-as-you-go")).foregroundStyle(.secondary)
                ForEach(prepaid) { provider in
                    HStack(spacing: 6) {
                        GlassLogo(provider: provider, size: 22 * state.scale, playing: pointedBalance == provider.id)
                        Text(provider.name).fontWeight(.semibold)
                        Text(provider.balance.map { formatBalance($0) } ?? "—")
                            .fontWeight(.semibold).monospacedDigit()
                            .foregroundStyle(BrandAssets.tint(id: provider.id, fallback: provider.accent, dark: !byDay))
                            .opacity(provider.isStale ? 0.45 : 1)
                    }
                    .contentShape(Rectangle())
                    .onHover { inside in
                        if inside { pointedBalance = provider.id } else if pointedBalance == provider.id { pointedBalance = nil }
                    }
                }
            }
            Spacer()
            Button(tr("Open %@", store.displayName)) { openDashboard() }
                .buttonStyle(.plain)
                .foregroundStyle(.secondary)
        }
        .font(.system(size: 12 * state.scale))
        .frame(height: NotchMetrics.footerHeight * state.scale)
        .padding(.horizontal, 6)
        .padding(.top, 8)
    }

    private var updatedText: String {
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
    private let openDashboard: () -> Void
    private let state = NotchState()
    private var panel: NSPanel?
    private var pollTimer: Timer?
    private var tickTimer: Timer?
    private var screenObserver: NSObjectProtocol?
    private var hoverSince: Date?
    private var awaySince: Date?
    private var pollCount = 0
    private var notchMidX: CGFloat = 0
    private var otherIslandRunning = false
    private var otherIslandPID: pid_t?
    private var otherIslandDropping = false
    private var holdUntil = Date.distantPast

    // Blurt draws its own island on the notch: hovering the notch opens it,
    // and it grows ears while it records or takes dictation. Its ears are
    // narrower than ours and sit inside them, so ours step aside for them.
    private static let otherIslandBundle = "dev.blurt.recorder"

    init(store: UsageStore, openDashboard: @escaping () -> Void) {
        self.store = store
        self.openDashboard = openDashboard
    }

    var isRunning: Bool { panel != nil }

    // The built-in display, if it has a notch. Both auxiliary areas are only
    // there when there's a camera housing to put stuff around.
    private func notchScreen() -> NSScreen? {
        NSScreen.screens.first {
            $0.safeAreaInsets.top > 0 && $0.auxiliaryTopLeftArea != nil && $0.auxiliaryTopRightArea != nil
        }
    }

    // Puts the panel up and starts the 20 Hz pointer poll. A no-op on a Mac
    // without a notch, or if it's already running.
    func start() {
        guard panel == nil, let screen = notchScreen() else { return }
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
        let host = NSHostingView(rootView: NotchIsland(store: store, state: state, openDashboard: { [weak self] in
            self?.setOpen(false)
            self?.openDashboard()
        }).modifier(SpeaksChosenLanguage()))
        host.sizingOptions = []
        panel.contentView = host
        self.panel = panel
        layout(on: screen)
        panel.orderFrontRegardless()

        pollTimer = Timer.scheduledTimer(withTimeInterval: 1.0 / 20, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.poll() }
        }
        tickTimer = Timer.scheduledTimer(withTimeInterval: NotchMetrics.tickInterval, repeats: true) { [weak self] _ in
            Task { @MainActor in
                guard let self, !self.state.isOpen, !self.state.yielding else { return }
                self.state.tick += 1
            }
        }
        screenObserver = NotificationCenter.default.addObserver(
            forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main
        ) { [weak self] _ in
            Task { @MainActor in self?.screensChanged() }
        }
    }

    // Tears it all down; safe to call more than once.
    func stop() {
        pollTimer?.invalidate()
        tickTimer?.invalidate()
        pollTimer = nil
        tickTimer = nil
        if let screenObserver { NotificationCenter.default.removeObserver(screenObserver) }
        screenObserver = nil
        panel?.orderOut(nil)
        panel = nil
        state.isOpen = false
    }

    // Lid closed, display unplugged, resolution changed: re-fit, or bail if
    // the notched screen went away.
    private func screensChanged() {
        guard let screen = notchScreen() else { stop(); return }
        layout(on: screen)
    }

    // The card size is a preference; follow it when it changes.
    func applyPreferences() {
        guard panel != nil, let screen = notchScreen() else { return }
        let scale = CardSize.stored(UserDefaults.standard.string(forKey: CardSize.preferenceKey)).scale
        if scale != state.scale { layout(on: screen) }
    }

    // Sizes the window for the *open* panel and centres it on the notch. The
    // window never resizes on open/close; SwiftUI animates inside it, and
    // `ignoresMouseEvents` keeps the closed state from eating clicks.
    private func layout(on screen: NSScreen) {
        guard let panel, let left = screen.auxiliaryTopLeftArea, let right = screen.auxiliaryTopRightArea else { return }
        let notchWidth = max(120, screen.frame.width - left.width - right.width)
        state.notchWidth = notchWidth
        state.notchHeight = screen.safeAreaInsets.top
        state.scale = CardSize.stored(UserDefaults.standard.string(forKey: CardSize.preferenceKey)).scale
        state.panelWidth = NotchMetrics.openWidth(scale: state.scale, screenWidth: screen.frame.width)
        notchMidX = left.maxX + notchWidth / 2
        let size = NSSize(
            width: state.panelWidth + 2 * NotchMetrics.margin,
            height: NotchMetrics.openHeight(notchHeight: state.notchHeight, scale: state.scale) + NotchMetrics.margin
        )
        panel.setFrame(
            NSRect(x: notchMidX - size.width / 2, y: screen.frame.maxY - size.height, width: size.width, height: size.height),
            display: true
        )
    }

    private func setOpen(_ open: Bool) {
        // Set every time: an open panel that lets the pointer through would
        // look open and do nothing.
        panel?.ignoresMouseEvents = !open
        guard state.isOpen != open else { return }
        state.isOpen = open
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
        guard let screen = notchScreen() else { return }
        pollCount += 1
        if pollCount % 10 == 0 { findOtherIsland() }
        if pollCount % 4 == 0 { refreshYielding() }
        let point = NSEvent.mouseLocation
        let now = Date()
        let top = screen.frame.maxY
        let notchHeight = state.notchHeight

        if state.isOpen {
            let height = NotchMetrics.openHeight(notchHeight: notchHeight, scale: state.scale)
            let body = NSRect(x: notchMidX - state.panelWidth / 2, y: top - height, width: state.panelWidth, height: height + 2)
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
        let band = NSRect(x: 0, y: top - notchHeight - 3, width: 0, height: notchHeight + 5)
        let leftEar = NSRect(x: notchMidX - state.notchWidth / 2 - NotchMetrics.earWidth, y: band.minY, width: NotchMetrics.earWidth, height: band.height)
        let rightEar = NSRect(x: notchMidX + state.notchWidth / 2, y: band.minY, width: NotchMetrics.earWidth, height: band.height)
        let notch = NSRect(x: notchMidX - state.notchWidth / 2, y: band.minY, width: state.notchWidth, height: band.height)
        // The notch itself belongs to the other island while that app runs.
        let mine = leftEar.contains(point) || rightEar.contains(point) || (!otherIslandRunning && notch.contains(point))
        guard mine else { hoverSince = nil; return }
        if let since = hoverSince {
            if now.timeIntervalSince(since) >= NotchMetrics.dwell { setOpen(true) }
        } else {
            hoverSince = now
        }
    }

    // Whether the other island runs, and whether something is being dragged
    // onto it: while a drag is under way it puts a window over its own panel,
    // one level up, to catch the drop. Its windows are not ours to ask, so
    // this goes by what the window server reports.
    private func findOtherIsland() {
        let app = NSRunningApplication.runningApplications(withBundleIdentifier: Self.otherIslandBundle).first
        otherIslandRunning = app != nil
        otherIslandPID = app?.processIdentifier
        guard let pid = otherIslandPID else {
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
    // way the screen draws it.
    static func demoBitmap(store: UsageStore) -> NSBitmapImageRep? {
        let state = NotchState()
        state.isOpen = true
        state.scale = CardSize.stored(UserDefaults.standard.string(forKey: CardSize.preferenceKey)).scale
        state.panelWidth = NotchMetrics.openWidth(scale: state.scale, screenWidth: 1470)
        let size = NSSize(width: state.panelWidth, height: NotchMetrics.openHeight(notchHeight: state.notchHeight, scale: state.scale))
        let window = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.borderless], backing: .buffered, defer: false)
        window.appearance = NSAppearance(named: .darkAqua)
        let host = NSHostingView(rootView: NotchIsland(store: store, state: state, openDashboard: {}).modifier(SpeaksChosenLanguage()))
        host.sizingOptions = []
        host.frame = NSRect(origin: .zero, size: size)
        window.contentView = host
        host.layoutSubtreeIfNeeded()
        guard let bitmap = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { return nil }
        host.cacheDisplay(in: host.bounds, to: bitmap)
        return bitmap
    }
}
