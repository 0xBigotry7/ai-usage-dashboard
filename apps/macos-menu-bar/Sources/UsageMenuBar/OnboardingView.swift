import SwiftUI

// First-run 3-mode privacy onboarding model & Liquid Glass view.
// Never blocks `--demo`, never forces registration, and lets developers inspect
// the exact sanitized outbound JSON before choosing a mode.

enum PrivacyNetworkMode: String, CaseIterable, Identifiable, Sendable {
    case localOnly
    case localAndFeeds
    case cloudSync

    static let storageKey = "onboarding.mode.v1"
    static let leagueFeatureKey = "League.feature.enabled"
    static let publicResetFeedKey = "publicResetAnnouncements"
    static let cloudSyncBannerDismissedKey = "onboarding.cloudSyncBannerDismissed.v1"

    var id: String { rawValue }

    var title: String {
        switch self {
        case .localOnly: return tr("Local Only")
        case .localAndFeeds: return tr("Local + Live Feeds")
        case .cloudSync: return tr("Cloud Sync & Community")
        }
    }

    var shortTitle: String {
        switch self {
        case .localOnly: return tr("Local Only")
        case .localAndFeeds: return tr("Local + Live Feeds")
        case .cloudSync: return tr("Cloud Sync")
        }
    }

    var badge: String {
        switch self {
        case .localOnly: return tr("Zero network")
        case .localAndFeeds: return tr("Recommended")
        case .cloudSync: return tr("Try first, sign in anytime")
        }
    }

    var summary: String {
        switch self {
        case .localOnly:
            return tr("Zero external server requests. Local quota monitoring, local session-log token totals, and permanent local history only.")
        case .localAndFeeds:
            return tr("Everything local, plus public reset announcements and forecasts, and read-only Global Leaderboard comparison.")
        case .cloudSync:
            return tr("Provider quota checks, public feeds, and optional cloud backup, device sync and ranking.")
        }
    }

    var footnote: String {
        switch self {
        case .localOnly:
            return tr("100% offline-first. Nothing is downloaded from or uploaded to external servers.")
        case .localAndFeeds:
            return tr("Checks provider quotas when local readings are missing or stale. No usage uploads.")
        case .cloudSync:
            return tr("Enters the dashboard immediately — connect an account anytime when you are ready.")
        }
    }

    var highlights: [String] {
        switch self {
        case .localOnly:
            return [
                tr("Local quota & session-log tokens"),
                tr("Unlimited local history on this Mac"),
                tr("No external feeds or cloud uploads"),
            ]
        case .localAndFeeds:
            return [
                tr("Everything in Local Only"),
                tr("Public reset news & forecasts"),
                tr("Read-only Global Leaderboard"),
            ]
        case .cloudSync:
            return [
                tr("Everything in Local + Live Feeds"),
                tr("Multi-device history backup & merge"),
                tr("Account-backed BurnBoard rank"),
            ]
        }
    }

    var symbol: String {
        switch self {
        case .localOnly: return "lock.shield.fill"
        case .localAndFeeds: return "antenna.radiowaves.left.and.right"
        case .cloudSync: return "icloud.and.arrow.up"
        }
    }

    var tint: Color {
        switch self {
        case .localOnly: return PageTint.payAsYouGo
        case .localAndFeeds: return PageTint.history
        case .cloudSync: return PageTint.appearance
        }
    }

    var enablesPublicResetFeed: Bool {
        switch self {
        case .localOnly: return false
        case .localAndFeeds, .cloudSync: return true
        }
    }

    var enablesLeague: Bool {
        switch self {
        case .localOnly: return false
        case .localAndFeeds, .cloudSync: return true
        }
    }

    static func stored(in defaults: UserDefaults = .standard) -> PrivacyNetworkMode? {
        guard let raw = defaults.string(forKey: storageKey), !raw.isEmpty else { return nil }
        return PrivacyNetworkMode(rawValue: raw)
    }

    static let automaticStartKey = "onboarding.automaticStart.v1"

    // Rings come before questions: a Mac on which nothing was ever chosen
    // starts with provider queries, and Overview says so until that is
    // dismissed. The public reset feed is nobody's ring, so it stays off until
    // it is switched on. An earlier choice, Local Only included, is kept. Lost
    // preferences don't undo one: the collector's own file still has it.
    @discardableResult
    static func startAutomatically(in defaults: UserDefaults = .standard, policy: URL) -> Bool {
        guard defaults.string(forKey: storageKey)?.isEmpty != false else { return false }
        switch NetworkConsent.restricted(in: policy) {
        case .localOnly:
            defaults.set(PrivacyNetworkMode.localOnly.rawValue, forKey: storageKey)
            for key in [leagueFeatureKey, publicResetFeedKey] { defaults.set(false, forKey: key) }
            return false
        case .localAndFeeds, .cloudSync:
            defaults.set(false, forKey: NetworkConsent.vendorKey)
        case nil:
            break
        }
        defaults.set(PrivacyNetworkMode.localAndFeeds.rawValue, forKey: storageKey)
        // Shows the page. BurnBoard asks before it downloads anything.
        if defaults.object(forKey: leagueFeatureKey) == nil { defaults.set(true, forKey: leagueFeatureKey) }
        defaults.set(true, forKey: automaticStartKey)
        return true
    }

    static func needsOnboarding(storedRaw: String, isDemo: Bool) -> Bool {
        !isDemo && PrivacyNetworkMode(rawValue: storedRaw) == nil
    }

    @MainActor
    func apply(to defaults: UserDefaults = .standard, setResetFeed: ((Bool) -> Void)? = nil) {
        defaults.set(rawValue, forKey: Self.storageKey)
        defaults.set(enablesLeague, forKey: Self.leagueFeatureKey)
        defaults.set(enablesPublicResetFeed, forKey: Self.publicResetFeedKey)
        if self == .cloudSync {
            defaults.set(false, forKey: Self.cloudSyncBannerDismissedKey)
        }
        if let setResetFeed {
            setResetFeed(enablesPublicResetFeed)
        } else if defaults === UserDefaults.standard {
            ResetFeed.shared.setEnabled(enablesPublicResetFeed)
        }
    }
}

private struct OnboardingCardPressStyle: ButtonStyle {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(!reduceMotion && configuration.isPressed ? 0.985 : 1)
            .animation(reduceMotion ? nil : .spring(duration: 0.24, bounce: 0), value: configuration.isPressed)
    }
}

struct OnboardingView: View {
    @State private var selection: PrivacyNetworkMode
    @State private var hovered: PrivacyNetworkMode?
    @State private var showInspector = false
    @State private var availableWidth: CGFloat = 960
    @AppStorage(GlassTint.preferenceKey) private var glassTint = GlassTint.standard
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let isDemo: Bool
    let isReopening: Bool
    let onComplete: (PrivacyNetworkMode) -> Void
    let onCancel: (() -> Void)?

    init(
        initialSelection: PrivacyNetworkMode = .localOnly,
        isDemo: Bool = ProcessInfo.processInfo.arguments.contains("--demo"),
        isReopening: Bool = false,
        onComplete: @escaping (PrivacyNetworkMode) -> Void,
        onCancel: (() -> Void)? = nil
    ) {
        _selection = State(initialValue: initialSelection)
        self.isDemo = isDemo
        self.isReopening = isReopening
        self.onComplete = onComplete
        self.onCancel = onCancel
    }

    var body: some View {
        let dark = colorScheme == .dark
        let wide = availableWidth >= 760
        VStack(spacing: 0) {
            if !isReopening {
                Color.clear.frame(height: 34)
            }
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    header(dark: dark)
                    modeCards(wide: wide, dark: dark)
                    privacyPromiseCard(dark: dark)
                    actionBar
                }
                .frame(maxWidth: 960, alignment: .leading)
                .frame(maxWidth: .infinity, alignment: .center)
                .padding(.horizontal, 32)
                .padding(.top, isReopening ? 24 : 18)
                .padding(.bottom, 28)
            }
        }
        .frame(minWidth: 520, maxWidth: .infinity, minHeight: 420, maxHeight: .infinity, alignment: .top)
        .onGeometryChange(for: CGFloat.self, of: \.size.width) { width in
            if width > 0 { availableWidth = width }
        }
        .sheet(isPresented: $showInspector) {
            OutboundInspectorView(isDemo: isDemo)
                .environment(\.locale, AppLanguage.current.locale)
                .environment(\.layoutDirection, AppLanguage.current.layoutDirection)
        }
    }

    private func header(dark: Bool) -> some View {
        HStack(alignment: .center, spacing: 14) {
            MeterTile(cornerRadius: 11)
                .overlay(
                    RoundedRectangle(cornerRadius: 11, style: .continuous)
                        .strokeBorder(Color.white.opacity(dark ? 0.16 : 0.22), lineWidth: 1)
                )
                .shadow(color: .black.opacity(dark ? 0.35 : 0.14), radius: 8, y: 3)

            VStack(alignment: .leading, spacing: 4) {
                Text(tr("Choose how BurnRings uses the network"))
                    .font(.system(size: 20, weight: .semibold))
                    .tracking(-0.25)
                    .fixedSize(horizontal: false, vertical: true)
                Text(tr("Your AI quota and local logs always work on this Mac. Pick the network mode that fits you — you can change it anytime in Settings."))
                    .font(.system(size: 12.5))
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    @ViewBuilder
    private func modeCards(wide: Bool, dark: Bool) -> some View {
        if wide {
            HStack(alignment: .top, spacing: 12) {
                ForEach(PrivacyNetworkMode.allCases) { mode in
                    modeCard(mode, wide: true, dark: dark)
                }
            }
        } else {
            VStack(spacing: 10) {
                ForEach(PrivacyNetworkMode.allCases) { mode in
                    modeCard(mode, wide: false, dark: dark)
                }
            }
        }
    }

    private func modeCard(_ mode: PrivacyNetworkMode, wide: Bool, dark: Bool) -> some View {
        let isSelected = selection == mode
        let isHovered = hovered == mode
        let highlightTint = mode.tint
        let isRecommended = mode == .localAndFeeds
        let cardMinHeight: CGFloat? = wide ? 284 : nil

        return Button {
            withAnimation(reduceMotion ? nil : .spring(duration: 0.28, bounce: 0)) {
                selection = mode
            }
        } label: {
            VStack(alignment: .leading, spacing: 12) {
                HStack(alignment: .top, spacing: 10) {
                    ZStack {
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            .fill(highlightTint.opacity(isSelected ? (dark ? 0.24 : 0.16) : (dark ? 0.13 : 0.10)))
                        Image(systemName: mode.symbol)
                            .font(.system(size: 15, weight: .semibold))
                            .foregroundStyle(highlightTint)
                    }
                    .frame(width: 34, height: 34)

                    VStack(alignment: .leading, spacing: 4) {
                        Text(mode.title)
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(.primary)
                            .lineLimit(2)
                            .fixedSize(horizontal: false, vertical: true)
                        badgePill(mode.badge, accent: highlightTint, prominent: isRecommended, dark: dark)
                    }

                    Spacer(minLength: 4)

                    Image(systemName: isSelected ? "checkmark.circle.fill" : "circle")
                        .font(.system(size: 17, weight: .medium))
                        .foregroundStyle(isSelected ? highlightTint : Color.secondary.opacity(0.45))
                        .padding(.top, 1)
                }

                Text(mode.summary)
                    .font(.system(size: 12))
                    .foregroundStyle(.primary.opacity(dark ? 0.86 : 0.82))
                    .lineSpacing(2)
                    .fixedSize(horizontal: false, vertical: true)

                VStack(alignment: .leading, spacing: 5.5) {
                    ForEach(mode.highlights, id: \.self) { bullet in
                        HStack(alignment: .firstTextBaseline, spacing: 6) {
                            Image(systemName: "checkmark")
                                .font(.system(size: 9.5, weight: .bold))
                                .foregroundStyle(highlightTint)
                                .frame(width: 11)
                            Text(bullet)
                                .font(.system(size: 11.5))
                                .foregroundStyle(.secondary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }

                Spacer(minLength: 4)

                Text(mode.footnote)
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(isSelected ? highlightTint : .secondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 7)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(
                        RoundedRectangle(cornerRadius: 9, style: .continuous)
                            .fill(isSelected ? highlightTint.opacity(dark ? 0.14 : 0.09) : Color.primary.opacity(dark ? 0.05 : 0.04))
                    )
            }
            .padding(16)
            .frame(maxWidth: .infinity, minHeight: cardMinHeight, alignment: .topLeading)
            .background {
                ZStack {
                    GlassCardBackground(cornerRadius: 16, tint: glassTint)
                    if isSelected {
                        RoundedRectangle(cornerRadius: 16, style: .continuous)
                            .fill(highlightTint.opacity(dark ? 0.10 : 0.06))
                    } else if isHovered {
                        RoundedRectangle(cornerRadius: 16, style: .continuous)
                            .fill(Color.primary.opacity(dark ? 0.035 : 0.025))
                    }
                }
            }
            .overlay(GlassSheen(cornerRadius: 16))
            .overlay {
                RoundedRectangle(cornerRadius: 16, style: .continuous)
                    .strokeBorder(
                        isSelected ? highlightTint.opacity(dark ? 0.78 : 0.68) : (isHovered ? Color.primary.opacity(0.18) : Color.clear),
                        lineWidth: isSelected ? 1.5 : 1
                    )
            }
            .contentShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
        }
        .buttonStyle(OnboardingCardPressStyle())
        .onHover { inside in
            if inside { hovered = mode } else if hovered == mode { hovered = nil }
        }
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(isSelected ? [.isButton, .isSelected] : [.isButton])
    }

    private func badgePill(_ text: String, accent: Color, prominent: Bool, dark: Bool) -> some View {
        Text(text)
            .font(.system(size: 10, weight: .semibold))
            .foregroundStyle(prominent ? accent : Color.secondary)
            .lineLimit(1)
            .padding(.horizontal, 7)
            .padding(.vertical, 2)
            .background(
                Capsule().fill(
                    prominent
                        ? accent.opacity(dark ? 0.22 : 0.13)
                        : Color.primary.opacity(dark ? 0.09 : 0.06)
                )
            )
    }

    private func privacyPromiseCard(dark: Bool) -> some View {
        VStack(alignment: .leading, spacing: 9) {
            promiseRow(
                symbol: "xmark.circle.fill",
                tint: alertText,
                label: tr("Never uploaded"),
                items: tr("Prompts & replies · File paths · API keys & OAuth tokens · Raw session IDs · Hostname")
            )
            Divider().opacity(dark ? 0.28 : 0.4)
            promiseRow(
                symbol: "checkmark.circle.fill",
                tint: PageTint.payAsYouGo,
                label: tr("Only uploaded (Cloud Sync only)"),
                items: tr("UTC date · Tool & model · Token totals · One-way dedup fingerprint · Hourly quota %, reset times & balances · Mac model name")
            )
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(GlassCardBackground(cornerRadius: 14, tint: glassTint))
        .overlay(GlassSheen(cornerRadius: 14))
    }

    private func promiseRow(symbol: String, tint: Color, label: String, items: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 9) {
            Image(systemName: symbol)
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(tint)
                .frame(width: 14)
            Text(label)
                .font(.system(size: 11.5, weight: .semibold))
                .foregroundStyle(.primary)
                .fixedSize(horizontal: true, vertical: false)
            Text(items)
                .font(.system(size: 11.5))
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
    }

    private var actionBar: some View {
        let dark = colorScheme == .dark
        return HStack(alignment: .center, spacing: 12) {
            Button {
                showInspector = true
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "doc.text.magnifyingglass")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(PageTint.history)
                    Text(tr("Inspect exact outbound JSON…"))
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(.primary.opacity(dark ? 0.88 : 0.84))
                }
                .padding(.horizontal, 11)
                .padding(.vertical, 7)
                .background(
                    Capsule().fill(Color.primary.opacity(dark ? 0.08 : 0.055))
                )
                .overlay(
                    Capsule().strokeBorder(Color.primary.opacity(dark ? 0.12 : 0.09), lineWidth: 1)
                )
                .contentShape(Capsule())
            }
            .buttonStyle(OnboardingCardPressStyle())

            Spacer(minLength: 12)

            if let onCancel {
                Button(tr("Cancel")) {
                    onCancel()
                }
                .buttonStyle(.bordered)
                .controlSize(.large)
                .keyboardShortcut(.cancelAction)
            }

            Button {
                onComplete(selection)
            } label: {
                HStack(spacing: 7) {
                    Text(isReopening ? tr("Save network mode") : tr("Start using dashboard"))
                        .font(.system(size: 13, weight: .semibold))
                    if !isReopening {
                        Image(systemName: "arrow.forward")
                            .font(.system(size: 11.5, weight: .semibold))
                    }
                }
                .foregroundStyle(.white)
                .padding(.horizontal, 18)
                .padding(.vertical, 9)
                .background(
                    Capsule().fill(
                        LinearGradient(
                            colors: [
                                Color.accentColor,
                                Color.accentColor.opacity(dark ? 0.86 : 0.92),
                            ],
                            startPoint: .top,
                            endPoint: .bottom
                        )
                    )
                )
                .overlay(
                    Capsule().strokeBorder(Color.white.opacity(dark ? 0.22 : 0.30), lineWidth: 1)
                )
                .shadow(color: Color.accentColor.opacity(dark ? 0.32 : 0.24), radius: 8, y: 3)
                .contentShape(Capsule())
            }
            .buttonStyle(OnboardingCardPressStyle())
            .keyboardShortcut(.defaultAction)
        }
        .padding(.top, 2)
    }
}

// Shown on Overview after the first start: what is read without having been
// set up, and where to change it.
struct AutomaticStartBanner: View {
    // Whether Claude Code's settings get a line meanwhile, which is said here too.
    var addsClaudeLine = false
    let openSettings: () -> Void
    let openSources: () -> Void
    let dismiss: () -> Void
    @AppStorage(GlassTint.preferenceKey) private var glassTint = GlassTint.standard

    // Only while every sentence in it is true: vendors are asked, Claude is
    // not, and nobody is signed in to sync.
    static func isDue(started: Bool, mode: PrivacyNetworkMode, asksVendors: Bool, signedIn: Bool, sources: [UsageProvider]) -> Bool {
        started && mode == .localAndFeeds && asksVendors && !signedIn
            && !sources.contains { $0.id.hasPrefix("claude") && asked($0) }
    }

    // A question that failed leaves its error on the card of the local logs.
    // What is only read from this Mac is there or still awaited.
    private static func asked(_ claude: UsageProvider) -> Bool {
        ["cli", "oauth_usage"].contains(claude.sourceKind) || (claude.state != "ready" && !claude.isAwaited)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            automaticStart
            if addsClaudeLine {
                Divider().opacity(0.45).padding(.leading, 40)
                ClaudeLineNote().padding(.leading, 40)
            }
        }
        .noteCard(tint: glassTint)
    }

    private var automaticStart: some View {
        HStack(spacing: 12) {
            Image(systemName: PrivacyNetworkMode.localAndFeeds.symbol)
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(PageTint.history)
                .frame(width: 28, height: 28)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(tr("Your quotas are read automatically"))
                    .font(.system(size: 12.5, weight: .semibold))
                Text(tr("BurnRings uses the tools already signed in on this Mac and asks each vendor only for your quota. Claude is not asked. No usage is uploaded. Switch any of them off in Sources."))
                    .font(.system(size: 11))
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 8)
            Button(tr("Sources"), action: openSources).controlSize(.small)
            Button(tr("Compare modes…"), action: openSettings).controlSize(.small)
            DismissButton(action: dismiss)
        }
    }
}

// The same about Claude Code's settings alone, for somebody who updated.
struct ClaudeLineBanner: View {
    let dismiss: () -> Void
    @AppStorage(GlassTint.preferenceKey) private var glassTint = GlassTint.standard

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: "arrow.triangle.2.circlepath")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(PageTint.history)
                .frame(width: 28, height: 28)
                .accessibilityHidden(true)
            ClaudeLineNote()
            DismissButton(action: dismiss)
        }
        .noteCard(tint: glassTint)
    }
}

private struct DismissButton: View {
    let action: () -> Void

    var body: some View {
        Button(action: action) {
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
}

private extension View {
    func noteCard(tint: Double) -> some View {
        padding(.horizontal, 14)
            .padding(.vertical, 10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(GlassCardBackground(cornerRadius: 14, tint: tint))
            .overlay(GlassSheen(cornerRadius: 14))
    }
}

// Non-intrusive banner surfaced on Overview when the user picked Cloud Sync &
// Community mode in onboarding but has not connected an account yet.
struct CloudSyncWelcomeBanner: View {
    let openSettings: () -> Void
    let openInspector: () -> Void
    let dismissBanner: () -> Void
    @AppStorage(GlassTint.preferenceKey) private var glassTint = GlassTint.standard
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let dark = colorScheme == .dark
        HStack(spacing: 12) {
            ZStack {
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(PageTint.appearance.opacity(dark ? 0.2 : 0.13))
                Image(systemName: "icloud.and.arrow.up")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(PageTint.appearance)
            }
            .frame(width: 28, height: 28)

            VStack(alignment: .leading, spacing: 2) {
                Text(tr("Cloud Sync & Community is ready whenever you are"))
                    .font(.system(size: 12.5, weight: .semibold))
                Text(tr("Sign in and your Macs sync by themselves: usage adds up, and each shows the others’ rings."))
                    .font(.system(size: 11))
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }

            Spacer(minLength: 8)

            Button(tr("Inspect outbound data")) {
                openInspector()
            }
            .buttonStyle(.bordered)
            .controlSize(.small)

            Button(tr("Connect account…")) {
                openSettings()
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.small)

            Button {
                dismissBanner()
            } label: {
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
        .background(GlassCardBackground(cornerRadius: 14, tint: glassTint))
        .overlay(GlassSheen(cornerRadius: 14))
    }
}
