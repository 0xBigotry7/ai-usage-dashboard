import AppKit
import Combine
import Foundation
import ServiceManagement
import SwiftUI
import UserNotifications
import WidgetKit

private let defaultStaleInterval: TimeInterval = 10 * 60
private let claudeStaleInterval: TimeInterval = 45 * 60
private let notificationThresholdOptions = Array(stride(from: 50, through: 95, by: 5))

private enum PreferenceKey {
    static let notificationsEnabled = "usage-menu.notifications-enabled"
    static let notificationThreshold = "usage-menu.notification-threshold"
    static let deliveredNotificationCycles = "usage-menu.delivered-notification-cycles"
}

// The name and mark this installation shows (USAGE_HUB_BRAND_NAME and
// USAGE_HUB_BRAND_MARK in the collector's environment).
private struct UsageBranding: Decodable, Equatable {
    let name: String
    let mark: String?
}

private struct UsagePayload: Decodable {
    let generatedAt: String?
    let branding: UsageBranding?
    let providers: [UsageProvider]
    let skippedProviderCount: Int

    private enum CodingKeys: String, CodingKey {
        case generatedAt
        case branding
        case providers
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        generatedAt = try container.decodeIfPresent(String.self, forKey: .generatedAt)
        branding = try? container.decodeIfPresent(UsageBranding.self, forKey: .branding)
        let decoded = try container.decode(
            [LossyDecodable<UsageProvider>].self,
            forKey: .providers
        )
        providers = decoded.compactMap(\.value)
        skippedProviderCount = decoded.count - providers.count
    }
}

private struct LossyDecodable<Value: Decodable>: Decodable {
    let value: Value?

    init(from decoder: Decoder) throws {
        value = try? Value(from: decoder)
    }
}

private struct UsageProvider: Decodable, Identifiable {
    let id: String
    let name: String
    let shortName: String
    let accent: String
    let state: String
    let billing: String?
    let plan: String?
    let sourceKind: String?
    let updatedAt: String?
    let windows: [UsageWindow]
    let balance: UsageBalance?
    // Lossy: a damaged spend figure must not take the whole source with it.
    let spend: LossyDecodable<UsageSpend>?
    let usageDetails: [UsageDetail]?
    let readings: [ProviderReading]?
    let message: String?
    let tokenUsage: TokenEstimate?
    let tokenEstimates: [TokenEstimate]?
    // Lossy: a damaged gauge costs the card its rings, not the card.
    let gauge: LossyDecodable<UsageGauge>?
    // Set when this source's only limit is a ring on another source's card.
    let mergedInto: String?

    // Mirrors the web dashboard's primary-window choice (weekly, otherwise
    // the last window) while still requiring a usable percentage for the
    // menu bar's percent display.
    var primaryWindow: UsageWindow? {
        windows.first(where: { $0.id == "weekly" && $0.usedPercent != nil })
            ?? windows.last(where: { $0.usedPercent != nil })
    }

    // A pay-as-you-go balance: no total and no reset, so it is listed under
    // the plan cards instead of getting a ring of its own.
    var isPrepaid: Bool {
        billing == "prepaid"
    }

    var updatedDate: Date? {
        parseISO8601(updatedAt)
    }

    // Same rule as lib/provider-selectors.ts and the widget feed in
    // collector/desktop-preferences.mjs; keep the three in step.
    var isStale: Bool {
        // A reading taken before its window reset describes the last cycle.
        if primaryWindow?.isExpired() == true { return true }
        // A manual snapshot stays valid until its window ends.
        if sourceKind == "manual" { return false }
        guard let updatedDate else { return true }
        let threshold = id.hasPrefix("claude") ? claudeStaleInterval : defaultStaleInterval
        return Date().timeIntervalSince(updatedDate) > threshold
    }

    var isDegraded: Bool {
        state != "ready" || isStale
    }

    var effectiveTokenEstimates: [TokenEstimate] {
        if let tokenEstimates, !tokenEstimates.isEmpty {
            return tokenEstimates
        }
        return tokenUsage.map { [$0] } ?? []
    }
}

private struct UsageWindow: Decodable, Identifiable {
    let id: String
    let label: String
    let durationSeconds: Double?
    let usedPercent: Double?
    let used: Double?
    let limit: Double?
    let remaining: Double?
    let resetsAt: String?
    let resetDate: String?

    var remainingPercent: Double? {
        usedPercent.map { max(0, min(100, 100 - $0)) }
    }

    // Past its reset time, or past the end of a day-only reset date.
    func isExpired(now: Date = Date()) -> Bool {
        if let day = parseResetDate(resetDate),
           let end = Calendar.current.date(byAdding: .day, value: 1, to: day) {
            return end <= now
        }
        return parseISO8601(resetsAt).map { $0 <= now } ?? false
    }
}

private struct UsageBalance: Decodable {
    let label: String
    let value: Double
    let unit: String
    let approximate: Bool?
}

// What a prepaid balance lost over the collector's readings. `amount` is
// observed; `runwayDays` is a projection and absent until the readings span
// a full day.
private struct UsageSpend: Decodable {
    let amount: Double
    let unit: String
    let runwayDays: Double?
}

private struct UsageDetail: Decodable {
    let label: String
    let value: String
}

private struct ProviderReading: Decodable, Identifiable {
    let id: String
    let name: String
    let scope: String
    let updatedAt: String?
    let windows: [UsageWindow]
    let details: [UsageDetail]
    let message: String?
}

private struct TokenEstimate: Decodable {
    let basis: String
    let periodId: String?
    let scope: String?
    let estimated: Bool?
    let totalTokens: Double?
    let inputTokens: Double?
    let cachedInputTokens: Double?
    let outputTokens: Double?
    let reasoningOutputTokens: Double?
    let periodSeconds: Double?
    let models: [ModelTokenUsage]?
}

private struct ModelTokenUsage: Decodable {
    let id: String
    let label: String
    let estimatedTokens: Double?
    let inputTokens: Double?
    let cachedInputTokens: Double?
    let outputTokens: Double?
    let reasoningOutputTokens: Double?
    let requestCount: Double?
}

private struct ModelTokenDisplay: Identifiable {
    let id: String
    let label: String
    let tokens: Double
    let basis: String
    let periodId: String?
    let estimated: Bool
    let cachedInputTokens: Double?
}

private struct WindowPace {
    let projectedPercent: Double
    let exhaustionDate: Date?

    var level: Int {
        if projectedPercent >= 100 { return 2 }
        if projectedPercent >= 85 { return 1 }
        return 0
    }

    var summary: String {
        if let exhaustionDate {
            return "on pace to run out \(futureText(exhaustionDate))"
        }
        return "on pace for \(Int(projectedPercent.rounded()))% at cycle end"
    }
}

private func parseISO8601(_ value: String?) -> Date? {
    guard let value else { return nil }
    let fractional = ISO8601DateFormatter()
    fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return fractional.date(from: value) ?? ISO8601DateFormatter().date(from: value)
}

@MainActor
private final class UsageStore: ObservableObject {
    @Published var providers: [UsageProvider] = []
    @Published var branding: UsageBranding?
    @Published var lastUpdated: Date?
    @Published var errorMessage: String?
    @Published var isRefreshing = false
    @Published var launchAtLoginEnabled = false
    @Published var launchAtLoginMessage: String?
    @Published var notificationsEnabled = false
    @Published var notificationThreshold = 80
    @Published var notificationMessage: String?
    @Published var collectorFailure: String?

    private let endpoint = URL(string: "http://127.0.0.1:4317/api/usage")!
    private let refreshEndpoint = URL(string: "http://127.0.0.1:4317/api/refresh")!
    private let museEndpoint = URL(string: "http://127.0.0.1:4317/muse")!
    private var refreshTimer: Timer?
    private let defaults = UserDefaults.standard
    private var deliveredNotificationCycles: Set<String> = []
    private var pendingNotificationKeys: Set<String> = []

    var hasDegradedData: Bool {
        activeCollectorFailure != nil
            || errorMessage != nil
            || providers.contains(where: \.isDegraded)
    }

    // An externally launched collector (`npm run local`) can still serve
    // data on the same port; only surface the bundled-runtime failure while
    // nothing is answering there.
    var activeCollectorFailure: String? {
        guard let collectorFailure else { return nil }
        return providers.isEmpty || errorMessage != nil ? collectorFailure : nil
    }

    // The collector finishes a cycle every minute; several missed cycles mean
    // it is stuck, even though it still answers with its last snapshot.
    var collectorIsStalled: Bool {
        guard let lastUpdated else { return false }
        return Date().timeIntervalSince(lastUpdated) > 5 * 60
    }

    var displayName: String { branding?.name ?? "AI Usage Dashboard" }
    var displayMark: String { branding?.mark ?? displayName }

    // The sources that get a card: every plan, less a source whose limit is
    // drawn as a ring on another source's card.
    var cardProviders: [UsageProvider] {
        let present = Set(providers.map(\.id))
        return providers.filter { provider in
            !provider.isPrepaid && !(provider.mergedInto.map(present.contains) ?? false)
        }
    }

    func mergedSources(into id: String) -> [UsageProvider] {
        providers.filter { $0.mergedInto == id }
    }

    // Ready sources first, so a failed one never pushes a working one out of
    // the menu bar's six slots.
    // A prepaid balance has no percentage to put beside its mark.
    var menuBarProviders: [UsageProvider] {
        let plans = providers.filter { !$0.isPrepaid }
        let ready = plans.filter { $0.state == "ready" && $0.primaryWindow != nil }
        let rest = plans.filter { !($0.state == "ready" && $0.primaryWindow != nil) }
        return Array((ready + rest).prefix(6))
    }

    init() {
        if ProcessInfo.processInfo.arguments.contains("--demo") {
            loadDemo()
            return
        }
        notificationsEnabled = defaults.bool(
            forKey: PreferenceKey.notificationsEnabled
        )
        let storedThreshold = defaults.integer(
            forKey: PreferenceKey.notificationThreshold
        )
        notificationThreshold = notificationThresholdOptions.contains(storedThreshold)
            ? storedThreshold
            : 80
        deliveredNotificationCycles = Set(
            defaults.stringArray(
                forKey: PreferenceKey.deliveredNotificationCycles
            ) ?? []
        )
        refreshLaunchAtLoginStatus()
        Task {
            await synchronizeNotificationAuthorization()
            for delaySeconds in [0, 2, 4, 8, 16] {
                if delaySeconds > 0 {
                    try? await Task.sleep(
                        nanoseconds: UInt64(delaySeconds) * 1_000_000_000
                    )
                }
                await refresh()
                if !providers.isEmpty { break }
            }
        }
        refreshTimer = Timer.scheduledTimer(withTimeInterval: 60, repeats: true) { [weak self] _ in
            Task { @MainActor in
                await self?.refresh()
            }
        }
    }

    private func loadDemo() {
        if let payload = try? JSONDecoder().decode(UsagePayload.self, from: menuBarDemoData()) {
            providers = payload.providers
            branding = payload.branding
            lastUpdated = Date()
        }
    }

    // The timer reads the collector's latest snapshot. `collect` asks the
    // collector to run a cycle first (the refresh button and connection
    // changes), which also retries sources that were waiting on a sign-in.
    func refresh(collect: Bool = false) async {
        if ProcessInfo.processInfo.arguments.contains("--demo") { loadDemo(); return }
        if isRefreshing {
            guard collect else { return }
            // A requested collection must not be dropped behind a timer read.
            while isRefreshing { try? await Task.sleep(nanoseconds: 100_000_000) }
        }
        isRefreshing = true
        defer { isRefreshing = false }

        do {
            var request = URLRequest(url: collect ? refreshEndpoint : endpoint)
            request.httpMethod = collect ? "POST" : "GET"
            request.cachePolicy = .reloadIgnoringLocalCacheData
            request.timeoutInterval = collect ? 90 : 8
            let (data, response) = try await URLSession.shared.data(for: request)
            guard let httpResponse = response as? HTTPURLResponse,
                  (200..<300).contains(httpResponse.statusCode) else {
                throw URLError(.badServerResponse)
            }
            let payload = try JSONDecoder().decode(UsagePayload.self, from: data)
            providers = payload.providers
            branding = payload.branding
            // Stays nil until the collector has finished its first cycle.
            lastUpdated = parseISO8601(payload.generatedAt)
            errorMessage = payload.skippedProviderCount > 0
                ? "Skipped \(payload.skippedProviderCount) provider(s) with incompatible data"
                : nil
            evaluateQuotaNotifications()
        } catch {
            NSLog("Usage menu refresh failed: %@", String(describing: error))
            let kept = providers.isEmpty ? "" : "; showing last data"
            errorMessage = error is DecodingError
                ? "Collector data format incompatible\(kept)"
                : "Local collector disconnected\(kept)"
        }
    }

    func applyConnections() async {
        await refresh(collect: true)
        WidgetCenter.shared.reloadTimelines(ofKind: "AIUsageQuotaPools")
    }

    func openDashboard() {
        let configuredURL = Bundle.main.object(
            forInfoDictionaryKey: "UsageHubDashboardURL"
        ) as? String
        guard let url = URL(
            string: configuredURL ?? "http://localhost:3000"
        ) else { return }
        NSWorkspace.shared.open(url)
    }

    func openMuseUsage() {
        NSWorkspace.shared.open(museEndpoint)
    }

    func setLaunchAtLogin(_ enabled: Bool) {
        do {
            if enabled {
                try SMAppService.mainApp.register()
            } else {
                try SMAppService.mainApp.unregister()
            }
            refreshLaunchAtLoginStatus()
            if enabled && SMAppService.mainApp.status == .requiresApproval {
                launchAtLoginMessage = "Allow it in System Settings › General › Login Items"
            } else {
                launchAtLoginMessage = nil
            }
        } catch {
            refreshLaunchAtLoginStatus()
            launchAtLoginMessage = "Cannot change Login Items; run the app from Applications"
        }
    }

    func setNotificationsEnabled(_ enabled: Bool) async {
        if !enabled {
            notificationsEnabled = false
            notificationMessage = nil
            pendingNotificationKeys.removeAll()
            defaults.set(false, forKey: PreferenceKey.notificationsEnabled)
            return
        }

        do {
            let granted = try await UNUserNotificationCenter.current()
                .requestAuthorization(options: [.alert, .sound])
            notificationsEnabled = granted
            defaults.set(granted, forKey: PreferenceKey.notificationsEnabled)
            notificationMessage = granted ? nil : "Allow notifications in System Settings"
            if granted {
                evaluateQuotaNotifications()
            }
        } catch {
            notificationsEnabled = false
            defaults.set(false, forKey: PreferenceKey.notificationsEnabled)
            notificationMessage = "Could not enable quota alerts"
        }
    }

    func setNotificationThreshold(_ threshold: Int) {
        guard notificationThresholdOptions.contains(threshold) else { return }
        notificationThreshold = threshold
        defaults.set(threshold, forKey: PreferenceKey.notificationThreshold)
        evaluateQuotaNotifications()
    }

    private func refreshLaunchAtLoginStatus() {
        let status = SMAppService.mainApp.status
        launchAtLoginEnabled = status == .enabled || status == .requiresApproval
    }

    private func synchronizeNotificationAuthorization() async {
        guard defaults.bool(forKey: PreferenceKey.notificationsEnabled) else {
            notificationsEnabled = false
            return
        }

        let settings = await UNUserNotificationCenter.current().notificationSettings()
        switch settings.authorizationStatus {
        case .authorized, .provisional, .ephemeral:
            notificationsEnabled = true
            notificationMessage = nil
        case .denied:
            notificationsEnabled = false
            notificationMessage = "Notifications are disabled in System Settings"
            defaults.set(false, forKey: PreferenceKey.notificationsEnabled)
        case .notDetermined:
            notificationsEnabled = false
            defaults.set(false, forKey: PreferenceKey.notificationsEnabled)
        @unknown default:
            notificationsEnabled = false
            defaults.set(false, forKey: PreferenceKey.notificationsEnabled)
        }
    }

    private func evaluateQuotaNotifications() {
        guard notificationsEnabled else { return }
        let threshold = Double(notificationThreshold)
        var keysChanged = false

        for provider in providers where provider.state == "ready" && !provider.isStale {
            for window in provider.windows where !window.isExpired() {
                guard let percent = window.usedPercent else { continue }
                let prefix = "\(provider.id):\(window.id):\(notificationThreshold):"

                if percent < threshold {
                    let previousCount = deliveredNotificationCycles.count
                    deliveredNotificationCycles = Set(
                        deliveredNotificationCycles.filter {
                            !$0.hasPrefix(prefix)
                        }
                    )
                    keysChanged = keysChanged ||
                        deliveredNotificationCycles.count != previousCount
                    continue
                }

                let key = "\(prefix)\(notificationCycle(window))"
                guard
                    !deliveredNotificationCycles.contains(key),
                    !pendingNotificationKeys.contains(key)
                else {
                    continue
                }
                pendingNotificationKeys.insert(key)
                deliverQuotaNotification(
                    provider: provider,
                    window: window,
                    percent: percent,
                    key: key
                )
            }
        }

        if keysChanged {
            persistDeliveredNotificationCycles()
        }
    }

    private func deliverQuotaNotification(
        provider: UsageProvider,
        window: UsageWindow,
        percent: Double,
        key: String
    ) {
        let content = UNMutableNotificationContent()
        content.title = "\(provider.name) at \(Int(percent.rounded()))% used"
        var details = "\(window.label) quota hit the \(notificationThreshold)% alert threshold"
        if let pace = paceForWindow(window), pace.level > 0 {
            details += "; \(pace.summary)"
        }
        content.body = details
        content.sound = .default

        let request = UNNotificationRequest(
            identifier: key,
            content: content,
            trigger: nil
        )
        Task { @MainActor [weak self] in
            guard let self else { return }
            do {
                try await UNUserNotificationCenter.current().add(request)
                self.pendingNotificationKeys.remove(key)
                self.deliveredNotificationCycles.insert(key)
                self.persistDeliveredNotificationCycles()
                self.notificationMessage = nil
            } catch {
                self.pendingNotificationKeys.remove(key)
                self.notificationMessage = "Quota alert failed to send; retrying on next refresh"
                NSLog(
                    "Usage menu notification failed: %@",
                    String(describing: error)
                )
            }
        }
    }

    private func persistDeliveredNotificationCycles() {
        if deliveredNotificationCycles.count > 200 {
            deliveredNotificationCycles = Set(
                deliveredNotificationCycles.sorted().suffix(200)
            )
        }
        defaults.set(
            Array(deliveredNotificationCycles).sorted(),
            forKey: PreferenceKey.deliveredNotificationCycles
        )
    }
}

private struct MenuBarPanel: View {
    @ObservedObject var store: UsageStore
    @ObservedObject private var preferences = DesktopPreferences.shared
    @State private var showingConnections = false
    @AppStorage("showMenuBarItem") private var showMenuBar = false
    @AppStorage("showNotchPanel") private var showNotchPanel = false
    @AppStorage(CardSize.preferenceKey) private var cardSizeRaw = CardSize.large.rawValue
    @AppStorage(GlassTint.preferenceKey) private var glassTint = GlassTint.standard
    // The most room the panel may take; it is no wider than its cards need.
    var width: CGFloat = 640
    // The size choice is for the notch panel; the dashboard keeps its design size.
    private let cardScale: CGFloat = 1
    private var panelWidth: CGFloat {
        width <= 640 ? 640 : max(640, min(width, railWidth(cards: 5, scale: cardScale) + 36))
    }
    @State private var railOffset: CGFloat = 0
    @State private var railMax: CGFloat = 0
    private var planProviders: [UsageProvider] { store.cardProviders }
    private var prepaidProviders: [UsageProvider] { store.providers.filter(\.isPrepaid) }

    var body: some View {
        VStack(spacing: 0) {
            header

            if store.providers.isEmpty {
                emptyState
                    .frame(height: 220)
            } else {
                if !planProviders.isEmpty {
                    CardRail(count: planProviders.count, scale: cardScale, offset: $railOffset, maxOffset: $railMax) {
                        ForEach(planProviders) { provider in
                            GaugeCard(
                                provider: provider,
                                merged: store.mergedSources(into: provider.id),
                                alertAtUsed: Double(store.notificationThreshold)
                            )
                            .cardScaled(cardScale)
                        }
                    }
                    .padding(.horizontal, 14)
                    .padding(.bottom, 14)
                }

                if !prepaidProviders.isEmpty {
                    PrepaidBalanceStrip(providers: prepaidProviders)
                        .padding(.horizontal, 14)
                        .padding(.bottom, 14)
                }
            }

            Divider()
            footer
                .disabled(ProcessInfo.processInfo.arguments.contains("--demo"))
        }
        .frame(width: panelWidth)
        // The whole panel is black, in light mode too; the cards are panes
        // of glass on it.
        .background(Color.black)
        .environment(\.colorScheme, .dark)
    }

    private var header: some View {
        HStack(spacing: 11) {
            VStack(alignment: .leading, spacing: 2) {
                // The installation's mark, or its name where none is set.
                Text(store.displayMark)
                    .font(.system(size: 13, weight: .semibold, design: store.branding?.mark == nil ? .default : .monospaced))
                Text(statusText)
                    .font(.system(size: 10))
                    .foregroundStyle(
                        store.errorMessage == nil
                            && store.activeCollectorFailure == nil
                            && !store.collectorIsStalled
                            ? Color.secondary
                            : Color.orange
                    )
                    .fixedSize(horizontal: false, vertical: true)
            }

            Spacer()

            RailArrows(offset: $railOffset, maxOffset: railMax, scale: cardScale)

            Button {
                Task { await store.refresh(collect: true) }
            } label: {
                Image(systemName: "arrow.clockwise")
                    .frame(width: 28, height: 28)
                    .contentShape(Rectangle())
                    .rotationEffect(.degrees(store.isRefreshing ? 360 : 0))
                    .animation(
                        store.isRefreshing
                            ? .linear(duration: 0.8).repeatForever(autoreverses: false)
                            : .default,
                        value: store.isRefreshing
                    )
            }
            .buttonStyle(.borderless)
            .disabled(store.isRefreshing)
            .help("Refresh")
        }
        .padding(14)
    }

    private var statusText: String {
        if ProcessInfo.processInfo.arguments.contains("--demo") { return "Offline demo · synthetic data" }
        if let collectorFailure = store.activeCollectorFailure {
            return collectorFailure
        }
        if let errorMessage = store.errorMessage { return errorMessage }
        // This is the time of the collector's last cycle, not of any reading;
        // each card carries its own reading time.
        guard let lastUpdated = store.lastUpdated else { return "Collector is starting…" }
        if store.collectorIsStalled {
            return "Collector stalled · last cycle \(shortDateTime(lastUpdated))"
        }
        return "Collector running"
    }

    private var emptyState: some View {
        VStack(spacing: 9) {
            Image(systemName: "antenna.radiowaves.left.and.right.slash")
                .font(.system(size: 24))
                .foregroundStyle(.secondary)
            Text("No providers to show yet")
                .font(.system(size: 12, weight: .medium))
            Text(
                store.activeCollectorFailure
                    ?? store.errorMessage
                    ?? (store.lastUpdated == nil
                        ? "Waiting for the collector’s first reading…"
                        : "Turn on a source in Connections")
            )
                .font(.system(size: 10))
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 34)
    }

    private var footer: some View {
        VStack(spacing: 8) {
            HStack {
                Toggle(
                    "Quota alerts",
                    isOn: Binding(
                        get: { store.notificationsEnabled },
                        set: { enabled in
                            Task { await store.setNotificationsEnabled(enabled) }
                        }
                    )
                )
                .toggleStyle(.switch)
                .controlSize(.mini)

                Spacer()

                Toggle("Notch panel", isOn: $showNotchPanel)
                    .toggleStyle(.switch).controlSize(.mini)
                    .help("Show each plan beside the notch in turn, and open every card when the pointer rests there.")
                Toggle("Menu bar", isOn: $showMenuBar)
                    .toggleStyle(.switch).controlSize(.mini)
                AlertThresholdStepper(
                    value: store.notificationThreshold,
                    options: notificationThresholdOptions,
                    set: { store.setNotificationThreshold($0) }
                )
            }

            HStack {
                Toggle(
                    "Launch at login",
                    isOn: Binding(
                        get: { store.launchAtLoginEnabled },
                        set: { store.setLaunchAtLogin($0) }
                    )
                )
                .toggleStyle(.switch)
                .controlSize(.mini)

                Spacer()

                UsageAppShortcuts()
                if store.providers.contains(where: { $0.id == "muse" && $0.sourceKind == "manual" }) {
                    Button("Update Muse") { store.openMuseUsage() }
                        .buttonStyle(.borderless)
                }

                Button("Open Dashboard") {
                    store.openDashboard()
                }
                .buttonStyle(.borderless)

                Button("Quit") {
                    NSApplication.shared.terminate(nil)
                }
                .buttonStyle(.borderless)
                .foregroundStyle(.secondary)
            }

            HStack {
                Button("Connections…") { showingConnections = true }
                    .sheet(isPresented: $showingConnections) {
                        ConnectionSettingsView(preferences: preferences, connected: Set(store.providers.filter { $0.state == "ready" }.map(\.id))) {
                            Task { await store.applyConnections() }
                        }
                    }
                Spacer()
                HStack(spacing: 6) {
                    Text("Opacity").fixedSize()
                    Slider(value: $glassTint, in: GlassTint.range)
                        .controlSize(.small)
                        .frame(width: 96)
                        .help("How opaque the glass of the cards is, here and in the notch panel.")
                        .accessibilityLabel("Card opacity")
                        .accessibilityValue(glassTint < 0.03 ? "Clear" : glassTint > 0.14 ? "Frosted" : "Lightly frosted")
                }
                CardSizeChooser(selection: $cardSizeRaw)
                Toggle("Widget updates", isOn: Binding(get: { preferences.choices.widgetEnabled },
                    set: { flag in preferences.save { $0.widgetEnabled = flag } }))
                    .toggleStyle(.switch).controlSize(.mini)
                    .help("Right-click the desktop and choose Edit Widgets to add, resize, or remove AI Usage Dashboard. Turning updates off hides quota readings.")
            }
            if let issue = preferences.issue {
                Text(issue)
                    .font(.system(size: 9))
                    .foregroundStyle(.orange)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }

            if let launchAtLoginMessage = store.launchAtLoginMessage {
                Text(launchAtLoginMessage)
                    .font(.system(size: 9))
                    .foregroundStyle(.orange)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }

            if let notificationMessage = store.notificationMessage {
                Text(notificationMessage)
                    .font(.system(size: 9))
                    .foregroundStyle(.orange)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .font(.system(size: 11))
        .padding(12)
    }
}

// MARK: - Plan cards with rings

private let gaugeAlertColor = Color(.sRGB, red: 0.92, green: 0.38, blue: 0.39, opacity: 1)
private let gaugeCardWidth: CGFloat = 224
private let gaugeCardHeight: CGFloat = 336
private let gaugeCardSpacing: CGFloat = 10

// A source's mark in a small bead of tinted glass.
private struct GlassLogo: View {
    let id: String
    let name: String
    let shortName: String
    let accent: String
    var size: CGFloat = 28

    init(provider: UsageProvider, size: CGFloat = 28) {
        id = provider.id
        name = provider.name
        shortName = provider.shortName
        accent = provider.accent
        self.size = size
    }

    var body: some View {
        // The mark keeps its brand colour exactly; the bead under it is plain.
        let tint = BrandAssets.tint(id: id, fallback: accent, dark: true)
        ZStack {
            Circle().fill(Color.white.opacity(0.1))
            Circle().strokeBorder(Color.white.opacity(0.14), lineWidth: 1)
            if let image = BrandAssets.image(for: id) {
                Image(nsImage: image)
                    .resizable().renderingMode(.template).scaledToFit()
                    .frame(width: size * 0.58, height: size * 0.58)
                    .foregroundStyle(tint)
            } else {
                Text(shortName).font(.system(size: size * 0.34, weight: .bold)).foregroundStyle(tint)
            }
        }
        .frame(width: size, height: size)
        .help(name)
    }
}

private func ringResetText(_ ring: GaugeRing, capitalized: Bool) -> String {
    let lead = capitalized ? "Resets" : "resets"
    if let day = parseResetDate(ring.resetDate) {
        return "\(lead) \(day.formatted(.dateTime.month(.abbreviated).day()))"
    }
    guard let date = parseISO8601(ring.resetsAt) else { return capitalized ? "Not started yet" : "not started yet" }
    if date < Date() { return capitalized ? "Awaiting refresh" : "awaiting refresh" }
    return "\(lead) \(date.formatted(.dateTime.month(.abbreviated).day().hour().minute()))"
}

private func cardFreshness(_ provider: UsageProvider) -> String {
    if provider.state != "ready" { return provider.sourceKind == "manual" ? "Awaiting entry" : "Unavailable" }
    guard let date = provider.updatedDate else { return provider.isStale ? "Stale" : "Waiting" }
    // Say how old a stale reading is; the word alone hides a two-day gap.
    if provider.isStale { return "Stale · read \(shortDateTime(date))" }
    return provider.sourceKind == "manual" ? "Updated \(localDateTime(date))" : freshnessText(date)
}

// One plan as a card: its rings, the number that matters most, every other
// limit on a line of its own, then when it resets and what was used today.
// Every card is the same size whatever it holds.
private struct GaugeCard: View {
    let provider: UsageProvider
    // Sources whose only limit is a ring on this card.
    let merged: [UsageProvider]
    // The used share, in percent, at which a limit takes the alert colour.
    let alertAtUsed: Double
    // Set where the card cannot show a popover of its own (the notch panel).
    let openDetails: (() -> Void)?

    @AppStorage private var storedArrangement: String
    @AppStorage(GlassTint.preferenceKey) private var glassTint = GlassTint.standard
    @State private var highlighted: String?
    @State private var showDetails = false

    init(provider: UsageProvider, merged: [UsageProvider] = [], alertAtUsed: Double, openDetails: (() -> Void)? = nil) {
        self.provider = provider
        self.merged = merged
        self.alertAtUsed = alertAtUsed
        self.openDetails = openDetails
        _storedArrangement = AppStorage(wrappedValue: "", "gauge.arrangement.\(provider.id)")
    }

    private var gauge: UsageGauge? { provider.state == "ready" ? provider.gauge?.value : nil }
    private var tint: Color { BrandAssets.tint(id: provider.id, fallback: provider.accent, dark: true) }

    private func baseColor(pool: Int) -> Color {
        guard let gauge, gauge.pools.indices.contains(pool), let brand = gauge.pools[pool].brand else { return tint }
        return BrandAssets.tint(id: brand, fallback: provider.accent, dark: true)
    }

    private func inAlert(_ ring: GaugeRing) -> Bool { ring.usedPercent >= alertAtUsed }

    // The card's own colour, a step fainter for each ring inwards; only a
    // limit past the alert line leaves it.
    private func ringColor(pool: Int, index: Int) -> Color {
        guard let gauge, gauge.pools.indices.contains(pool), gauge.pools[pool].rings.indices.contains(index) else { return tint }
        if inAlert(gauge.pools[pool].rings[index]) { return gaugeAlertColor }
        return baseColor(pool: pool).opacity([1, 0.72, 0.52][min(index, 2)])
    }

    private func textColor(pool: Int, ring: GaugeRing) -> Color {
        inAlert(ring) ? gaugeAlertColor : baseColor(pool: pool)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            header
            if let gauge, let hero = gaugeHero(gauge, alertAtUsed: alertAtUsed) {
                GaugeDial(
                    gauge: gauge,
                    arrangement: gaugeArrangement(gauge, stored: storedArrangement),
                    color: ringColor,
                    highlighted: $highlighted
                )
                .frame(width: 136, height: 108)
                .frame(maxWidth: .infinity)
                .padding(.top, 4)
                // An old reading stays visible but must not look current.
                .opacity(provider.isStale ? 0.45 : 1)
                readouts(gauge, hero: hero)
                    .opacity(provider.isStale ? 0.45 : 1)
            } else {
                fallback
            }
            Spacer(minLength: 0)
            Rectangle().fill(Color.white.opacity(0.08)).frame(height: 1)
            infoLines
            footer
        }
        .padding(EdgeInsets(top: 13, leading: 13, bottom: 7, trailing: 13))
        .frame(width: gaugeCardWidth, height: gaugeCardHeight, alignment: .topLeading)
        .background(GlassCardBackground(tint: glassTint))
        .overlay(GlassSheen())
        .contentShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .onTapGesture {
            if let openDetails { openDetails() } else { showDetails = true }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(provider.name), \(spokenSummary)")
        .accessibilityHint("Open quota and token details")
        .popover(isPresented: $showDetails, arrowEdge: .bottom) {
            VStack(spacing: 0) {
                HStack {
                    Text("Provider details").font(.system(size: 12, weight: .semibold))
                    Spacer()
                    Button("Done") { showDetails = false }.buttonStyle(.borderless)
                }.padding(14)
                Divider()
                ScrollView {
                    VStack(spacing: 12) {
                        ProviderRow(provider: provider)
                        ForEach(merged) { ProviderRow(provider: $0) }
                    }.padding(12)
                }
                .frame(maxHeight: 420)
            }
            .frame(width: 390)
        }
    }

    private var header: some View {
        HStack(spacing: 8) {
            GlassLogo(provider: provider)
            VStack(alignment: .leading, spacing: 1) {
                Text(provider.name).font(.system(size: 13, weight: .semibold)).lineLimit(1).minimumScaleFactor(0.85)
                Text(provider.plan ?? "Usage").font(.system(size: 11)).foregroundStyle(.secondary).lineLimit(1)
            }
            Spacer(minLength: 0)
            Circle().fill(providerHealthColor(provider)).frame(width: 7, height: 7)
        }
        .frame(height: 32)
    }

    private func readouts(_ gauge: UsageGauge, hero: (pool: Int, index: Int)) -> some View {
        let heroRing = gauge.pools[hero.pool].rings[hero.index]
        let heroKey = "\(hero.pool)-\(hero.index)"
        var others: [(key: String, pool: Int, index: Int, ring: GaugeRing)] = []
        for (poolIndex, pool) in gauge.pools.enumerated() {
            for (ringIndex, ring) in pool.rings.enumerated() where "\(poolIndex)-\(ringIndex)" != heroKey {
                others.append(("\(poolIndex)-\(ringIndex)", poolIndex, ringIndex, ring))
            }
        }
        return VStack(alignment: .leading, spacing: 1) {
            HStack(alignment: .firstTextBaseline) {
                Text(gaugeHeroCaption(gauge, pool: hero.pool, ring: heroRing))
                    .font(.system(size: 12)).foregroundStyle(.secondary).lineLimit(1).minimumScaleFactor(0.85)
                Spacer(minLength: 6)
                Text(formatPercent(heroRing.remainingPercent))
                    .font(.system(size: 24, weight: .semibold)).monospacedDigit()
                    .foregroundStyle(textColor(pool: hero.pool, ring: heroRing))
            }
            .padding(.horizontal, 5)
            .background(rowHighlight(heroKey))
            .padding(.horizontal, -5)
            .onHover { hover(heroKey, $0) }

            VStack(spacing: 0) {
                ForEach(others.prefix(3), id: \.key) { item in
                    HStack(spacing: 5) {
                        RingSwatch(color: ringColor(pool: item.pool, index: item.index))
                        Text(gaugeRowLabel(gauge, pool: item.pool, ring: item.ring))
                            .foregroundStyle(.secondary).lineLimit(1)
                        Spacer(minLength: 4)
                        Text(formatPercent(item.ring.remainingPercent))
                            .fontWeight(.semibold).monospacedDigit()
                            .foregroundStyle(textColor(pool: item.pool, ring: item.ring))
                    }
                    .font(.system(size: 11.5))
                    .frame(height: 18)
                    .padding(.horizontal, 5)
                    .background(rowHighlight(item.key))
                    .padding(.horizontal, -5)
                    .onHover { hover(item.key, $0) }
                }
            }
            .frame(height: 54, alignment: .top)
        }
    }

    private func rowHighlight(_ key: String) -> some View {
        RoundedRectangle(cornerRadius: 6).fill(Color.white.opacity(highlighted == key ? 0.08 : 0))
    }

    private func hover(_ key: String, _ inside: Bool) {
        if inside { highlighted = key } else if highlighted == key { highlighted = nil }
    }

    // A source with no limit to draw: its balance or token count instead.
    private var fallback: some View {
        VStack(alignment: .leading, spacing: 4) {
            Spacer(minLength: 0)
            Text(summaryValue)
                .font(.system(size: 30, weight: .semibold)).monospacedDigit()
                .foregroundStyle(provider.state == "ready" ? tint : Color.secondary)
                .lineLimit(1).minimumScaleFactor(0.6)
            Text(summaryLabel).font(.system(size: 12)).foregroundStyle(.secondary).lineLimit(2)
            Spacer(minLength: 0)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .frame(height: 198)
    }

    private var summaryValue: String {
        guard provider.state == "ready" else { return "—" }
        if let balance = provider.balance { return formatBalance(balance) }
        if let tokens = provider.tokenUsage?.totalTokens { return formatTokens(tokens) }
        return "—"
    }

    private var summaryLabel: String {
        guard provider.state == "ready" else { return provider.sourceKind == "manual" ? "Awaiting entry" : "No reading" }
        if provider.balance != nil { return "balance" }
        if provider.tokenUsage != nil { return "tokens" }
        return "No quota window"
    }

    private var infoLines: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 6) {
                Image(systemName: "clock").font(.system(size: 10)).foregroundStyle(.secondary)
                Text(resetLine).font(.system(size: 11.5)).lineLimit(1).minimumScaleFactor(0.82)
            }
            .frame(height: 19)
            Text(detailLine)
                .font(.system(size: 11.5)).foregroundStyle(.secondary)
                .lineLimit(1).minimumScaleFactor(0.82)
                .frame(maxWidth: .infinity, minHeight: 19, maxHeight: 19, alignment: .leading)
        }
        .padding(.top, 6)
    }

    // When the headline limit resets; while the pointer is on a ring or its
    // line, that limit's name and reset instead.
    private var resetLine: String {
        guard let gauge, let hero = gaugeHero(gauge, alertAtUsed: alertAtUsed) else {
            return provider.state == "ready" ? quotaResetCaption(provider) : (provider.message ?? "No reading yet")
        }
        if let highlighted {
            let parts = highlighted.split(separator: "-").compactMap { Int($0) }
            if parts.count == 2, gauge.pools.indices.contains(parts[0]), gauge.pools[parts[0]].rings.indices.contains(parts[1]) {
                let ring = gauge.pools[parts[0]].rings[parts[1]]
                return "\(gaugeLongName(gauge, pool: parts[0], ring: ring)) · \(ringResetText(ring, capitalized: false))"
            }
        }
        return ringResetText(gauge.pools[hero.pool].rings[hero.index], capitalized: true)
    }

    private var detailLine: String {
        var parts: [String] = []
        if let token = provider.tokenUsage, let total = token.totalTokens {
            let lead = menuTokenCaption(basis: token.basis, period: token.periodId)
            let approximate = token.estimated == true && !lead.hasSuffix("≈") ? "≈" : ""
            parts.append("\(lead)\(approximate)\(formatTokens(total)) tokens")
        }
        if let balance = provider.balance, provider.sourceKind != "manual" {
            parts.append(balance.unit.uppercased() == "CREDITS" ? "\(formatBalance(balance)) credits" : formatBalance(balance))
        }
        if parts.isEmpty, provider.state == "ready", gauge != nil, let message = provider.message { parts.append(message) }
        return parts.isEmpty ? " " : parts.joined(separator: " · ")
    }

    private var footer: some View {
        HStack(spacing: 6) {
            Text(cardFreshness(provider))
                .foregroundStyle(provider.isDegraded ? Color.orange : Color.secondary)
                .lineLimit(1).minimumScaleFactor(0.85)
            Spacer(minLength: 0)
            if let gauge, gauge.views.count > 1 { arrangementDots(gauge) }
            Image(systemName: "chevron.right").foregroundStyle(tint)
        }
        .font(.system(size: 10.5))
        .frame(height: 24)
        .padding(.top, 2)
    }

    // One dot per arrangement this card offers; the choice is kept per source.
    private func arrangementDots(_ gauge: UsageGauge) -> some View {
        let current = gaugeArrangement(gauge, stored: storedArrangement)
        return HStack(spacing: 2) {
            ForEach(gauge.views.compactMap(GaugeArrangement.init(rawValue:)), id: \.rawValue) { option in
                Button { storedArrangement = option.rawValue } label: {
                    Circle()
                        .fill(option == current ? tint : Color.clear)
                        .overlay(Circle().strokeBorder(option == current ? tint : Color.secondary, lineWidth: 1.2))
                        .frame(width: 7, height: 7)
                        .frame(width: 16, height: 16)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help(option.title)
                .accessibilityLabel(option.title)
            }
        }
    }

    private var spokenSummary: String {
        guard let gauge else { return "\(summaryValue) \(summaryLabel), \(cardFreshness(provider))" }
        let limits = gauge.pools.enumerated().flatMap { poolIndex, pool in
            pool.rings.map { "\(gaugeLongName(gauge, pool: poolIndex, ring: $0)) \(formatPercent($0.remainingPercent)) remaining" }
        }
        return (limits + [cardFreshness(provider)]).joined(separator: ", ")
    }
}

// Receives scroll gestures for a rail while the pointer is on it.
@MainActor
private final class RailScroll: ObservableObject {
    var hovering = false
    var apply: ((CGFloat) -> Void)?
    private var monitor: Any?

    func start() {
        guard monitor == nil else { return }
        monitor = NSEvent.addLocalMonitorForEvents(matching: .scrollWheel) { [weak self] event in
            guard let self, self.hovering, let apply = self.apply else { return event }
            let delta = abs(event.scrollingDeltaX) > abs(event.scrollingDeltaY) ? event.scrollingDeltaX : event.scrollingDeltaY
            guard delta != 0 else { return event }
            apply(delta)
            return nil
        }
    }

    func stop() {
        if let monitor { NSEvent.removeMonitor(monitor) }
        monitor = nil
    }
}

// Cards in one row. More cards than fit do not wrap onto a second row: the
// row slides, by dragging it, by a scroll gesture, or by its owner's arrows.
private extension View {
    // A card drawn at its design size and scaled, layout included.
    func cardScaled(_ scale: CGFloat) -> some View {
        scaleEffect(scale, anchor: .topLeading)
            .frame(width: gaugeCardWidth * scale, height: gaugeCardHeight * scale, alignment: .topLeading)
    }
}

private func railWidth(cards: Int, scale: CGFloat) -> CGFloat {
    (CGFloat(cards) * gaugeCardWidth + CGFloat(max(0, cards - 1)) * gaugeCardSpacing) * scale
}

private struct CardRail<Content: View>: View {
    let count: Int
    var scale: CGFloat = 1
    @Binding var offset: CGFloat
    @Binding var maxOffset: CGFloat
    @ViewBuilder var content: () -> Content
    @State private var dragOrigin: CGFloat?
    @StateObject private var scroll = RailScroll()

    private var contentWidth: CGFloat { railWidth(cards: count, scale: scale) }

    var body: some View {
        GeometryReader { proxy in
            let limit = max(0, contentWidth - proxy.size.width)
            HStack(spacing: gaugeCardSpacing * scale) { content() }
                .offset(x: -min(offset, limit))
                .frame(width: proxy.size.width, alignment: .leading)
                .clipped()
                .contentShape(Rectangle())
                .gesture(
                    DragGesture(minimumDistance: 8)
                        .onChanged { value in
                            if dragOrigin == nil { dragOrigin = min(offset, limit) }
                            offset = max(0, min(limit, (dragOrigin ?? 0) - value.translation.width))
                        }
                        .onEnded { _ in dragOrigin = nil }
                )
                .overlay(alignment: .leading) { fade(from: .leading).opacity(offset > 2 ? 1 : 0) }
                .overlay(alignment: .trailing) { fade(from: .trailing).opacity(offset < limit - 2 ? 1 : 0) }
                .onHover { scroll.hovering = $0 }
                .onAppear {
                    maxOffset = limit
                    scroll.apply = { delta in offset = max(0, min(maxOffset, offset - delta)) }
                    scroll.start()
                }
                .onChange(of: limit) { _, updated in
                    maxOffset = updated
                    offset = min(offset, updated)
                }
        }
        .frame(height: gaugeCardHeight * scale)
        .onDisappear { scroll.stop() }
    }

    private func fade(from edge: UnitPoint) -> some View {
        LinearGradient(colors: [.black, .black.opacity(0)], startPoint: edge, endPoint: edge == .leading ? .trailing : .leading)
            .frame(width: 40)
            .allowsHitTesting(false)
    }
}

// The arrows that step a rail, drawn where its owner has room for them.
private struct RailArrows: View {
    @Binding var offset: CGFloat
    let maxOffset: CGFloat
    var scale: CGFloat = 1

    var body: some View {
        if maxOffset > 0 {
            HStack(spacing: 2) {
                arrow("chevron.left", enabled: offset > 2, step: -1)
                arrow("chevron.right", enabled: offset < maxOffset - 2, step: 1)
            }
        }
    }

    private func arrow(_ symbol: String, enabled: Bool, step: CGFloat) -> some View {
        Button {
            withAnimation(.easeOut(duration: 0.25)) {
                offset = max(0, min(maxOffset, offset + step * 2 * (gaugeCardWidth + gaugeCardSpacing) * scale))
            }
        } label: {
            Image(systemName: symbol).font(.system(size: 11, weight: .semibold)).frame(width: 22, height: 22).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .foregroundStyle(enabled ? Color.primary : Color.secondary.opacity(0.4))
        .disabled(!enabled)
        .accessibilityLabel(step < 0 ? "Earlier cards" : "More cards")
    }
}

// Pay-as-you-go sources, under the plan cards. No ring: a balance has no
// whole to take a share of.
private struct PrepaidBalanceStrip: View {
    let providers: [UsageProvider]

    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            Text("Pay-as-you-go")
                .font(.system(size: 10, weight: .semibold))
                .foregroundStyle(.secondary)
            LazyVGrid(
                columns: Array(repeating: GridItem(.flexible(), spacing: 10), count: min(3, providers.count)),
                spacing: 8
            ) {
                ForEach(providers) { provider in
                    PrepaidBalanceItem(provider: provider)
                }
            }
        }
    }
}

private struct PrepaidBalanceItem: View {
    let provider: UsageProvider
    @State private var showDetails = false
    @AppStorage(GlassTint.preferenceKey) private var glassTint = GlassTint.standard
    @Environment(\.colorScheme) private var colorScheme

    private var accent: Color { providerQuotaTint(provider, dark: colorScheme == .dark) }
    private var isReady: Bool { provider.state == "ready" }

    private var balanceText: String {
        guard isReady, let balance = provider.balance else { return "—" }
        return formatBalance(balance)
    }

    private var caption: String {
        guard isReady else { return "Unavailable" }
        // Without a balance there is no spend to track either.
        guard provider.balance != nil else { return "No balance reported" }
        let spend = provider.spend?.value
        return menuPrepaidCaption(
            runwayDays: spend?.runwayDays,
            spend: spend.map { formatBalance(value: $0.amount, unit: $0.unit) }
        )
    }

    var body: some View {
        Button { showDetails = true } label: {
            HStack(spacing: 9) {
                GlassLogo(provider: provider, size: 28)
                VStack(alignment: .leading, spacing: 2) {
                    Text(provider.name).font(.system(size: 12, weight: .semibold)).lineLimit(1).minimumScaleFactor(0.88)
                    Text(caption)
                        .font(.system(size: 10))
                        .foregroundStyle(isReady ? Color.secondary : Color.orange)
                        .lineLimit(1)
                        .minimumScaleFactor(0.85)
                }
                Spacer(minLength: 6)
                Text(balanceText)
                    .font(.system(size: 17, weight: .semibold))
                    .monospacedDigit()
                    .foregroundStyle(accent)
                    .lineLimit(1)
                    .minimumScaleFactor(0.7)
                    // An old reading stays visible but must not look current.
                    .opacity(provider.isStale ? 0.45 : 1)
                Circle().fill(providerHealthColor(provider)).frame(width: 7, height: 7)
            }
            .padding(.horizontal, 13)
            .padding(.vertical, 10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(GlassCardBackground(cornerRadius: 12, tint: glassTint))
            .overlay(GlassSheen(cornerRadius: 12))
            .contentShape(RoundedRectangle(cornerRadius: 12))
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(provider.name), balance \(balanceText), \(caption)\(provider.isStale && isReady ? ", stale" : "")")
        .accessibilityHint("Open balance details")
        .help("View \(provider.name) balance and collection details")
        .popover(isPresented: $showDetails, arrowEdge: .trailing) {
            VStack(spacing: 0) {
                HStack {
                    Text("Provider details").font(.system(size: 12, weight: .semibold))
                    Spacer()
                    Button("Done") { showDetails = false }.buttonStyle(.borderless)
                }.padding(14)
                Divider()
                ScrollView { ProviderRow(provider: provider).padding(12) }
                    .frame(maxHeight: 420)
            }
            .frame(width: 390)
        }
    }
}

private struct AppMark: View {
    let needsAttention: Bool

    var body: some View {
        ZStack(alignment: .bottomTrailing) {
            ZStack {
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(
                        LinearGradient(
                            colors: [
                                Color(red: 0.10, green: 0.13, blue: 0.14),
                                Color(red: 0.04, green: 0.07, blue: 0.08),
                            ],
                            startPoint: .topLeading,
                            endPoint: .bottomTrailing
                        )
                    )

                HStack(alignment: .bottom, spacing: 2.5) {
                    meterTrack(height: 13, fillHeight: 6, color: .green)
                    meterTrack(
                        height: 21,
                        fillHeight: 13,
                        color: Color(red: 0.14, green: 0.91, blue: 0.67)
                    )
                    meterTrack(
                        height: 16,
                        fillHeight: 8,
                        color: Color(red: 0.08, green: 0.74, blue: 0.82)
                    )
                }
                .padding(.bottom, 7)
            }
            .frame(width: 36, height: 36)
            .overlay {
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .stroke(Color.white.opacity(0.10), lineWidth: 1)
            }

            Circle()
                .fill(needsAttention ? Color.orange : Color.green)
                .frame(width: 6, height: 6)
                .overlay {
                    Circle()
                        .stroke(Color(red: 0.05, green: 0.07, blue: 0.08), lineWidth: 1.5)
                }
                .offset(x: -3, y: -3)
        }
        .frame(width: 36, height: 36)
        .shadow(color: Color.black.opacity(0.18), radius: 4, y: 2)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(
            needsAttention
                ? "AI usage; some providers need attention"
                : "AI usage; data is healthy"
        )
        .help(needsAttention ? "Some providers need attention" : "Data is healthy")
    }

    private func meterTrack(
        height: CGFloat,
        fillHeight: CGFloat,
        color: Color
    ) -> some View {
        ZStack(alignment: .bottom) {
            Capsule()
                .fill(Color.white.opacity(0.09))
            Capsule()
                .fill(color)
                .frame(height: fillHeight)
        }
        .frame(width: 5, height: height)
    }
}

private struct ProviderRow: View {
    let provider: UsageProvider
    @Environment(\.colorScheme) private var colorScheme

    private var accent: Color {
        providerQuotaTint(provider, dark: colorScheme == .dark)
    }

    // Prefer today's observed usage over a calibrated quota conversion.
    // Quota pressure remains visible in the window meters above.
    private var preferredTokenEstimate: TokenEstimate? {
        if let tokenUsage = provider.tokenUsage {
            return tokenUsage
        }
        let estimates = provider.effectiveTokenEstimates
        return estimates.first(where: {
            $0.basis == "session_logs" && $0.periodId == "today"
        })
            ?? estimates.first(where: {
                $0.basis == "api_usage" && $0.periodId == "today"
            })
            ?? estimates.first(where: { $0.basis == "api_usage" })
            ?? estimates.first(where: {
                $0.basis == "session_logs" && $0.periodId == "weekly_cycle"
            })
            ?? estimates.first(where: { $0.basis == "session_logs" })
            ?? estimates.first(where: { $0.basis == "quota_percentage" })
    }

    private var modelTokens: [ModelTokenDisplay] {
        guard let usage = preferredTokenEstimate else { return [] }
        let entries = (usage.models ?? []).compactMap { model -> ModelTokenDisplay? in
            guard let tokens = model.estimatedTokens else { return nil }
            return ModelTokenDisplay(
                id: "\(usage.basis)-\(model.id)",
                label: model.label,
                tokens: tokens,
                basis: usage.basis,
                periodId: usage.periodId,
                estimated: usage.estimated ?? (usage.basis != "api_usage"),
                cachedInputTokens: model.cachedInputTokens
            )
        }
        return Array(entries.sorted { $0.tokens > $1.tokens }.prefix(3))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 11) {
            providerHeader

            if !provider.windows.isEmpty {
                VStack(spacing: 9) {
                    ForEach(provider.windows) { window in
                        WindowRow(window: window, accent: accent,
                                  reportPace: provider.readings?.isEmpty != false && provider.id != "antigravity",
                                  showReset: provider.id != "antigravity" || window.resetsAt != nil)
                    }
                }
            }
            if let balance = provider.balance {
                HStack {
                    Label(balance.label, systemImage: "wallet.pass")
                        .foregroundStyle(.secondary)
                    Spacer()
                    Text(formatBalance(balance))
                        .font(.system(size: 12, weight: .semibold, design: .rounded))
                        .monospacedDigit()
                }
                .font(.system(size: 10))
            }
            if let details = provider.usageDetails {
                ForEach(details, id: \.label) { detail in
                    HStack {
                        Text(detail.label).foregroundStyle(.secondary)
                        Spacer()
                        Text(detail.value).monospacedDigit()
                    }
                    .font(.system(size: 10))
                }
            }

            if let readings = provider.readings, !readings.isEmpty {
                DisclosureGroup("Source readings") {
                    VStack(alignment: .leading, spacing: 12) {
                        ForEach(readings) { reading in SourceReadingView(reading: reading) }
                    }.padding(.top, 8)
                }.font(.system(size: 10))
            }

            if let message = provider.message, !message.isEmpty {
                // A note on a healthy, current source is information, not a warning.
                Label(message, systemImage: provider.isDegraded ? "clock.badge.exclamationmark" : "info.circle")
                    .font(.system(size: 9))
                    .foregroundStyle(
                        provider.state != "ready" ? Color.red
                            : provider.isStale ? Color.orange : Color.secondary
                    )
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if !modelTokens.isEmpty {
                Divider()
                    .opacity(0.55)
                VStack(alignment: .leading, spacing: 7) {
                    if let usage = preferredTokenEstimate,
                       usage.periodId == "today",
                       let total = usage.totalTokens {
                        HStack {
                            Text("OBSERVED TOKENS TODAY")
                            Spacer()
                            Text(formatTokens(total))
                                .font(.system(size: 10, weight: .semibold, design: .rounded))
                                .monospacedDigit()
                        }
                        .font(.system(size: 8, weight: .semibold))

                        if let input = usage.inputTokens,
                           let output = usage.outputTokens {
                            Text("Input \(formatTokens(input)) + output \(formatTokens(output))")
                                .font(.system(size: 8))
                                .foregroundStyle(.secondary)
                        }
                    }

                    Text(
                        preferredTokenEstimate?.periodId == "today"
                            ? "MODEL TOKENS TODAY"
                            : "MODEL TOKENS"
                    )
                        .font(.system(size: 8, weight: .semibold))
                        .tracking(0.7)
                        .foregroundStyle(.tertiary)

                    ForEach(modelTokens) { model in
                        ModelTokenRow(model: model)
                    }
                }
            }
        }
        .padding(12)
        .background(
            Color.primary.opacity(0.035),
            in: RoundedRectangle(cornerRadius: 14, style: .continuous)
        )
        .overlay {
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke(Color.primary.opacity(0.07), lineWidth: 1)
        }
    }

    private var providerHeader: some View {
        HStack(spacing: 10) {
            ProviderLogo(provider: provider)

            VStack(alignment: .leading, spacing: 2) {
                Text(provider.name)
                    .font(.system(size: 12, weight: .semibold))
                Text(
                    provider.state == "ready"
                        ? (provider.plan ?? stateLabel)
                        : stateLabel
                )
                    .font(.system(size: 9))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }

            Spacer()

            VStack(alignment: .trailing, spacing: 2) {
                Text(primaryValue)
                    .font(.system(size: 15, weight: .semibold, design: .rounded))
                    .monospacedDigit()
                Text(provider.updatedDate.map { date in
                    provider.sourceKind == "manual" ? "Updated \(localDateTime(date))" : freshnessText(date)
                } ?? "update time unknown")
                    .font(.system(size: 8))
                    .foregroundStyle(
                        provider.state != "ready"
                            ? Color.red
                            : provider.isStale ? Color.orange : Color.secondary
                    )
            }
        }
    }

    private var primaryValue: String {
        if let remaining = provider.primaryWindow?.remainingPercent {
            return "\(formatPercent(remaining)) left"
        }
        if let balance = provider.balance {
            return formatBalance(balance)
        }
        return provider.state == "ready" ? "—" : "ERR"
    }

    private var stateLabel: String {
        switch provider.state {
        case "ready": return "Live"
        case "needs_configuration": return "Needs setup"
        case "auth_error": return "Sign-in required"
        default: return "Connection error"
        }
    }
}

private struct WindowRow: View {
    let window: UsageWindow
    let accent: Color
    let reportPace: Bool
    let showReset: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            HStack(alignment: .firstTextBaseline) {
                Text(window.label)
                    .font(.system(size: 11, weight: .semibold))
                Spacer()
                if let remaining = window.remainingPercent {
                    Text("\(formatPercent(remaining)) remaining")
                        .font(.system(size: 11, weight: .semibold))
                        .monospacedDigit()
                }
            }

            if let percent = window.usedPercent, let remaining = window.remainingPercent {
                GeometryReader { geometry in
                    ZStack(alignment: .leading) {
                        Capsule().fill(Color.primary.opacity(0.15))
                        Capsule().fill(percent >= 85 ? .red : percent >= 70 ? .orange : accent)
                            .frame(width: geometry.size.width * remaining / 100)
                    }
                }
                .frame(height: 8)
                .accessibilityHidden(true)
            }

            if let used = window.used, let limit = window.limit {
                Text("\(formatCompactNumber(used)) / \(formatCompactNumber(limit))")
                    .font(.system(size: 11, weight: .medium))
                    .monospacedDigit()
            }

            if showReset {
                Label(resetLabel(window), systemImage: "clock")
                    .font(.system(size: 10))
                    .foregroundStyle(.secondary)
            }

            if reportPace, let pace = paceForWindow(window) {
                HStack(spacing: 4) {
                    Image(systemName: pace.level > 0 ? "flame.fill" : "gauge.with.dots.needle.33percent")
                    Text(pace.summary)
                }
                .font(.system(size: 8, weight: .medium))
                .foregroundStyle(paceColor(pace.level))
            }
        }
        .padding(10)
        .background(Color.primary.opacity(0.035), in: RoundedRectangle(cornerRadius: 9))
        .overlay(RoundedRectangle(cornerRadius: 9).strokeBorder(Color.primary.opacity(0.12), lineWidth: 1))
    }
}

private struct SourceReadingView: View {
    let reading: ProviderReading

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(reading.name).fontWeight(.semibold)
            Text(reading.scope).foregroundStyle(.secondary)
            if let date = parseISO8601(reading.updatedAt) {
                Text(freshnessText(date)).foregroundStyle(.secondary)
            }
            ForEach(reading.windows) { window in
                let percent = formatPercent(window.usedPercent)
                let original = window.usedPercent.map { "\($0)%" } ?? percent
                row(window.label, window.usedPercent == nil ? percent : "\(percent) used").help(original)
                if let reset = parseISO8601(window.resetsAt) {
                    row("Resets", localDateTime(reset))
                }
            }
            ForEach(reading.details, id: \.label) { detail in
                row(detail.label, detail.value)
            }
            if let message = reading.message {
                Text(message).foregroundStyle(.secondary)
            }
        }
    }

    private func row(_ label: String, _ value: String) -> some View {
        HStack {
            Text(label).foregroundStyle(.secondary)
            Spacer()
            Text(value).monospacedDigit()
        }
    }
}

private struct ModelTokenRow: View {
    let model: ModelTokenDisplay

    private var tokenText: String {
        var text = "\(model.estimated ? "≈" : "")\(formatTokens(model.tokens))"
        if model.basis == "session_logs",
           let cached = model.cachedInputTokens,
           model.tokens > 0,
           cached > 0 {
            let share = Int((cached / model.tokens * 100).rounded())
            text += " · \(share)% cached"
        }
        return text
    }

    var body: some View {
        HStack(spacing: 7) {
            Text(
                model.periodId == "today"
                    ? "Today · local"
                    : basisLabel(model.basis)
            )
                .font(.system(size: 7, weight: .semibold))
                .foregroundStyle(basisColor(model.basis))
                .padding(.horizontal, 5)
                .frame(height: 16)
                .background(
                    basisColor(model.basis).opacity(0.11),
                    in: Capsule()
                )

            Text(model.label)
                .font(.system(size: 9, weight: .medium))
                .lineLimit(1)

            Spacer(minLength: 8)

            Text(tokenText)
                .font(.system(size: 10, weight: .semibold, design: .rounded))
                .monospacedDigit()
        }
    }
}

private struct ProviderLogo: View {
    let id: String
    let name: String
    let shortName: String
    let accent: String
    let size: CGFloat

    init(provider: UsageProvider, size: CGFloat = 32) {
        self.init(id: provider.id, name: provider.name, shortName: provider.shortName, accent: provider.accent, size: size)
    }

    init(id: String, name: String, shortName: String, accent: String, size: CGFloat) {
        self.id = id
        self.name = name
        self.shortName = shortName
        self.accent = accent
        self.size = size
    }

    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let color = BrandAssets.tint(id: id, fallback: accent, dark: colorScheme == .dark)
        ZStack {
            RoundedRectangle(cornerRadius: size * 0.27).fill(color.opacity(0.12))
            if let image = BrandAssets.image(for: id) {
                Image(nsImage: image)
                    .resizable().renderingMode(.template).scaledToFit()
                    .frame(width: size * 0.64, height: size * 0.64)
                    .foregroundStyle(color)
            } else {
                Text(shortName).font(.system(size: size * 0.34, weight: .bold)).foregroundStyle(color)
            }
        }
        .frame(width: size, height: size)
        .help(name)
    }
}

private enum BrandAssets {
    private static let names = [
        "codex": "codex",
        "claude": "claude",
        "claude-fable": "claude",
        "openai-api": "openai",
        "kimi": "kimi",
        "deepseek": "deepseek",
        "openrouter": "openrouter",
        "opencode-go": "opencode",
        "github-copilot": "githubcopilot",
        // Grok Build keeps the mark of the desktop app it absorbed.
        "grok": "cursor",
        "antigravity": "antigravity-mark",
    ]
    private static let palette: [String: [String]] = {
        for base in [Bundle.main.resourceURL?.appendingPathComponent("brands"), URL(fileURLWithPath: "public/brands", isDirectory: true)].compactMap({ $0 }) {
            if let data = try? Data(contentsOf: base.appendingPathComponent("palette.json")),
               let colors = try? JSONDecoder().decode([String: [String]].self, from: data) { return colors }
        }
        return [:]
    }()

    static func tint(id: String, fallback: String, dark: Bool) -> Color {
        let colors = palette[id] ?? []
        let hex = colors.count == 2 ? colors[dark ? 0 : 1] : fallback
        return Color(hex: hex) ?? .primary
    }

    // Parsed once per mark; the cards and the menu bar ask on every redraw.
    @MainActor private static var images: [String: NSImage?] = [:]

    @MainActor static func image(for providerID: String) -> NSImage? {
        if let cached = images[providerID] { return cached }
        let image = loadImage(for: providerID)
        images[providerID] = image
        return image
    }

    private static func loadImage(for providerID: String) -> NSImage? {
        guard let name = names[providerID] else { return nil }
        let fileName = "\(name).svg"
        let candidates = [
            Bundle.main.resourceURL?
                .appendingPathComponent("brands", isDirectory: true)
                .appendingPathComponent(fileName),
            URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
                .appendingPathComponent("public/brands", isDirectory: true)
                .appendingPathComponent(fileName),
        ].compactMap { $0 }

        guard let url = candidates.first(where: {
            FileManager.default.fileExists(atPath: $0.path)
        }) else {
            return nil
        }
        return NSImage(contentsOf: url)
    }
}

// Identifies a quota cycle for alert de-duplication. Providers report the same
// reset a few milliseconds apart from poll to poll, so the reset is rounded to
// the hour instead of being compared as text.
private func notificationCycle(_ window: UsageWindow) -> String {
    guard let reset = parseISO8601(window.resetsAt) else {
        return window.resetsAt ?? "until-below-threshold"
    }
    let hour = (reset.timeIntervalSince1970 / 3_600).rounded() * 3_600
    return ISO8601DateFormatter().string(from: Date(timeIntervalSince1970: hour))
}

private func shortDateTime(_ date: Date) -> String {
    date.formatted(.dateTime.month(.abbreviated).day().hour().minute())
}

private func freshnessText(_ date: Date) -> String {
    let seconds = max(0, Date().timeIntervalSince(date))
    if seconds < 60 { return "updated just now" }
    if seconds < 3_600 { return "updated \(Int(seconds / 60))m ago" }
    if seconds < 86_400 { return "updated \(Int(seconds / 3_600))h ago" }
    return localDateTime(date)
}

private func formatPercent(_ value: Double?) -> String {
    guard let value else { return "—" }
    return "\(Int(value.rounded()))%"
}

private func resetText(_ value: String?) -> String {
    guard let date = parseISO8601(value) else {
        return "no reset time provided"
    }
    if date < Date() {
        return "awaiting refresh"
    }
    return "resets \(localDateTime(date))"
}

private func parseResetDate(_ value: String?) -> Date? {
    guard let components = value?.split(separator: "-").compactMap({ Int($0) }),
          components.count == 3 else { return nil }
    return Calendar.current.date(from: DateComponents(
        year: components[0], month: components[1], day: components[2]
    ))
}

private func resetLabel(_ window: UsageWindow) -> String {
    if let date = parseResetDate(window.resetDate) {
        return "resets \(date.formatted(.dateTime.month(.abbreviated).day()))"
    }
    return resetText(window.resetsAt)
}

private func paceForWindow(
    _ window: UsageWindow,
    now: Date = Date()
) -> WindowPace? {
    guard
        let percent = window.usedPercent,
        percent >= 0,
        let duration = window.durationSeconds,
        duration > 0,
        let resetDate = parseISO8601(window.resetsAt)
    else {
        return nil
    }

    let startDate = resetDate.addingTimeInterval(-duration)
    let elapsed = now.timeIntervalSince(startDate)
    guard elapsed > max(60, duration * 0.005), elapsed < duration else {
        return nil
    }

    let elapsedFraction = elapsed / duration
    let projectedPercent = min(999, percent / elapsedFraction)
    let exhaustionDate: Date?
    if percent > 0 {
        let secondsToFull = elapsed / (percent / 100)
        let projectedDate = startDate.addingTimeInterval(secondsToFull)
        exhaustionDate = projectedDate < resetDate && projectedDate > now
            ? projectedDate
            : nil
    } else {
        exhaustionDate = nil
    }

    return WindowPace(
        projectedPercent: projectedPercent,
        exhaustionDate: exhaustionDate
    )
}

private func futureText(_ date: Date) -> String {
    let seconds = date.timeIntervalSinceNow
    if seconds < 3_600 {
        return "in \(max(1, Int(seconds / 60)))m"
    }
    if seconds < 86_400 {
        let hours = seconds / 3_600
        return "in \(formatCompactNumber(hours))h"
    }
    return localDateTime(date)
}

private func localDateTime(_ date: Date) -> String {
    let formatter = DateFormatter()
    formatter.dateStyle = .medium
    formatter.timeStyle = .short
    return formatter.string(from: date)
}

private func providerHealthColor(_ provider: UsageProvider) -> Color {
    if provider.state != "ready" { return .red }
    if provider.isStale { return .orange }
    return .green
}

private func providerQuotaTint(_ provider: UsageProvider, dark: Bool) -> Color {
    BrandAssets.tint(id: provider.id, fallback: provider.accent, dark: dark)
}

private func paceColor(_ level: Int) -> Color {
    switch level {
    case 2: return .red
    case 1: return .orange
    default: return .secondary
    }
}

private func formatBalance(_ balance: UsageBalance) -> String {
    formatBalance(value: balance.value, unit: balance.unit, approximate: balance.approximate == true)
}

private func formatBalance(value amount: Double, unit: String, approximate: Bool = false) -> String {
    let value = formatCompactNumber(amount, maximumFractionDigits: 2)
    switch unit.uppercased() {
    case "USD": return "$\(value)"
    case "CNY": return "¥\(value)"
    case "CREDITS": return value
    case "TOKENS": return "\(approximate ? "≈" : "")\(value) tokens"
    default: return "\(value) \(unit.uppercased())"
    }
}

private func formatTokens(_ value: Double) -> String {
    if value >= 1_000_000_000 {
        return "\(formatCompactNumber(value / 1_000_000_000))B"
    }
    if value >= 1_000_000 {
        return "\(formatCompactNumber(value / 1_000_000))M"
    }
    if value >= 1_000 {
        return "\(formatCompactNumber(value / 1_000))K"
    }
    return formatCompactNumber(value, maximumFractionDigits: 0)
}

// NumberFormatter is expensive to create; all call sites are on the main
// thread, so a single shared instance with a per-call fraction setting is
// safe here.
private let compactNumberFormatter: NumberFormatter = {
    let formatter = NumberFormatter()
    formatter.numberStyle = .decimal
    return formatter
}()

private func formatCompactNumber(
    _ value: Double,
    maximumFractionDigits: Int = 1
) -> String {
    compactNumberFormatter.maximumFractionDigits = maximumFractionDigits
    return compactNumberFormatter.string(from: NSNumber(value: value)) ?? "\(value)"
}

private func basisLabel(_ basis: String) -> String {
    switch basis {
    case "api_usage": return "API · account"
    case "session_logs": return "Logs · local"
    case "quota_percentage": return "Quota · calibrated"
    default: return "Other"
    }
}

private func basisColor(_ basis: String) -> Color {
    switch basis {
    case "api_usage": return .green
    case "session_logs": return .blue
    case "quota_percentage": return .orange
    default: return .secondary
    }
}

private extension Color {
    init?(hex: String) {
        let value = hex.trimmingCharacters(in: CharacterSet.alphanumerics.inverted)
        guard value.count == 6, let integer = UInt64(value, radix: 16) else { return nil }
        self.init(
            .sRGB,
            red: Double((integer >> 16) & 0xff) / 255,
            green: Double((integer >> 8) & 0xff) / 255,
            blue: Double(integer & 0xff) / 255,
            opacity: 1
        )
    }
}

// MARK: - Collector Node.js runtime discovery

// The bundled collector uses `node:sqlite`, so runtimes older than this
// floor crash immediately on startup.
private let minimumNodeVersion = NodeVersion(major: 22, minor: 13, patch: 0)
private let collectorLogDisplayPath =
    "~/Library/Logs/AIUsageDashboard/collector.log"
private let collectorLogMaxBytes = 5 * 1024 * 1024
private let collectorHealthCheckInterval: TimeInterval = 15

private struct NodeVersion: Comparable, CustomStringConvertible {
    let major: Int
    let minor: Int
    let patch: Int

    var description: String { "v\(major).\(minor).\(patch)" }

    static func < (lhs: NodeVersion, rhs: NodeVersion) -> Bool {
        (lhs.major, lhs.minor, lhs.patch) < (rhs.major, rhs.minor, rhs.patch)
    }

    /// Parses `node --version` output ("v22.13.0") or a version-manager
    /// directory name ("22.13.0"); nil without a leading major.minor pair.
    /// Trailing pre-release or build suffixes after the patch are ignored.
    static func parse(_ text: String) -> NodeVersion? {
        var value = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if value.hasPrefix("v") { value.removeFirst() }
        let parts = value.split(
            separator: ".",
            maxSplits: 2,
            omittingEmptySubsequences: false
        )
        guard
            parts.count >= 2,
            let major = Int(parts[0]),
            let minor = Int(parts[1])
        else {
            return nil
        }
        let patch = parts.count == 3
            ? Int(parts[2].prefix(while: \.isNumber)) ?? 0
            : 0
        return NodeVersion(major: major, minor: minor, patch: patch)
    }
}

private struct NodeDiscovery {
    let nodeURL: URL?
    let nodeVersion: NodeVersion?
    let bestRejectedVersion: NodeVersion?
}

/// Locates a Node.js runtime able to run the bundled collector. Probes, in
/// order: the USAGE_HUB_NODE override, Homebrew and system paths, nvm,
/// mise, asdf, and fnm installs (newest first), then the login shell's PATH.
/// The first candidate whose `--version` meets the floor wins; the best
/// rejected version is kept for the failure message.
private func discoverNodeRuntime(
    environment: [String: String] = ProcessInfo.processInfo.environment
) -> NodeDiscovery {
    let home = FileManager.default.homeDirectoryForCurrentUser.path
    let candidateGroups: [() -> [String]] = [
        {
            let override = environment["USAGE_HUB_NODE"]?
                .trimmingCharacters(in: .whitespaces) ?? ""
            return override.isEmpty ? [] : [override]
        },
        { ["/opt/homebrew/bin/node", "/usr/local/bin/node"] },
        { versionManagerNodeCandidates(installRoot: "\(home)/.nvm/versions/node") },
        { versionManagerNodeCandidates(installRoot: "\(home)/.local/share/mise/installs/node") },
        { versionManagerNodeCandidates(installRoot: "\(home)/.asdf/installs/nodejs") },
        // fnm keeps each install under <version>/installation and hands
        // shells a per-session symlink directory that is deleted later, so
        // its installs are probed directly rather than through the shell.
        {
            [
                "\(home)/.local/share/fnm/node-versions",
                "\(home)/Library/Application Support/fnm/node-versions",
            ].flatMap {
                versionManagerNodeCandidates(
                    installRoot: $0,
                    binaryPath: "installation/bin/node"
                )
            }
        },
        { loginShellNodePath().map { [$0] } ?? [] },
    ]

    var bestRejected: NodeVersion?
    var probed = Set<String>()
    for group in candidateGroups {
        for candidate in group() {
            guard probed.insert(candidate).inserted else { continue }
            guard let version = probeNodeVersion(at: candidate) else { continue }
            if version >= minimumNodeVersion {
                return NodeDiscovery(
                    nodeURL: URL(fileURLWithPath: candidate),
                    nodeVersion: version,
                    bestRejectedVersion: bestRejected
                )
            }
            NSLog(
                "Rejected Node.js %@ at %@: the collector needs %@ or newer",
                version.description,
                candidate,
                minimumNodeVersion.description
            )
            if bestRejected.map({ version > $0 }) ?? true {
                bestRejected = version
            }
        }
    }
    return NodeDiscovery(
        nodeURL: nil,
        nodeVersion: nil,
        bestRejectedVersion: bestRejected
    )
}

/// Lists a version manager's Node installs (for example
/// ~/.nvm/versions/node/v22.13.0/bin/node) newest first, so the
/// accept-first probe prefers the latest install.
private func versionManagerNodeCandidates(
    installRoot: String,
    binaryPath: String = "bin/node"
) -> [String] {
    guard
        let entries = try? FileManager.default
            .contentsOfDirectory(atPath: installRoot)
    else {
        return []
    }
    return entries
        .compactMap { entry -> (version: NodeVersion, path: String)? in
            guard let version = NodeVersion.parse(entry) else { return nil }
            return (version, "\(installRoot)/\(entry)/\(binaryPath)")
        }
        .sorted { $0.version > $1.version }
        .map(\.path)
}

/// Runs `<candidate> --version` and parses the result; nil when the file
/// is missing, not executable, or does not behave like Node.
private func probeNodeVersion(at path: String) -> NodeVersion? {
    guard FileManager.default.isExecutableFile(atPath: path) else { return nil }
    guard let output = capturedOutput(of: path, arguments: ["--version"]) else {
        return nil
    }
    return NodeVersion.parse(output)
}

/// Resolves `node` through the user's login shell, which loads the PATH
/// set up by tools this discovery does not know about.
private func loginShellNodePath() -> String? {
    guard
        let output = capturedOutput(
            of: "/bin/zsh",
            arguments: ["-lc", "command -v node"]
        )
    else {
        return nil
    }
    let path = output.trimmingCharacters(in: .whitespacesAndNewlines)
    guard path.hasPrefix("/") else { return nil }
    // Version managers may answer with a per-session symlink (fnm's
    // fnm_multishells directory) that disappears while the collector is
    // still running; keep the real binary it points at instead.
    return URL(fileURLWithPath: path).resolvingSymlinksInPath().path
}

private func capturedOutput(
    of executablePath: String,
    arguments: [String]
) -> String? {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: executablePath)
    process.arguments = arguments
    let stdout = Pipe()
    process.standardOutput = stdout
    process.standardError = FileHandle.nullDevice
    do {
        try process.run()
    } catch {
        return nil
    }
    let data = stdout.fileHandleForReading.readDataToEndOfFile()
    process.waitUntilExit()
    guard process.terminationStatus == 0 else { return nil }
    return String(data: data, encoding: .utf8)
}

/// Opens ~/Library/Logs/AIUsageDashboard/collector.log for appending,
/// truncating first when it exceeds 5 MB.
private func openCollectorLog() -> FileHandle? {
    let fileManager = FileManager.default
    let directory = fileManager.homeDirectoryForCurrentUser
        .appendingPathComponent("Library/Logs/AIUsageDashboard", isDirectory: true)
    let logURL = directory.appendingPathComponent("collector.log")
    do {
        try fileManager.createDirectory(
            at: directory,
            withIntermediateDirectories: true
        )
        let attributes = try? fileManager.attributesOfItem(atPath: logURL.path)
        let size = (attributes?[.size] as? NSNumber)?.intValue ?? 0
        if attributes == nil || size > collectorLogMaxBytes {
            try Data().write(to: logURL)
        }
        let handle = try FileHandle(forWritingTo: logURL)
        try handle.seekToEnd()
        return handle
    } catch {
        NSLog(
            "Collector log unavailable at %@: %@",
            logURL.path,
            String(describing: error)
        )
        return nil
    }
}

private struct CollectorHealthResponse: Decodable {
    let ok: Bool
}

private struct CollectorLaunchFailure: LocalizedError {
    let message: String

    var errorDescription: String? { message }
}

private func bundledCollectorIsHealthy() async -> Bool {
    guard let url = URL(string: "http://127.0.0.1:4317/healthz") else {
        return false
    }
    var request = URLRequest(url: url)
    request.cachePolicy = .reloadIgnoringLocalCacheData
    request.timeoutInterval = 2
    do {
        let (data, response) = try await URLSession.shared.data(for: request)
        guard
            let httpResponse = response as? HTTPURLResponse,
            (200..<300).contains(httpResponse.statusCode)
        else {
            return false
        }
        return (try? JSONDecoder().decode(
            CollectorHealthResponse.self,
            from: data
        ).ok) == true
    } catch {
        return false
    }
}

private func launchBundledCollector(
    resourceURL: URL,
    id: UUID,
    onExit: @escaping CollectorExitHandler
) throws -> Process {
    let collectorURL = resourceURL
        .appendingPathComponent("collector", isDirectory: true)
        .appendingPathComponent("server.mjs")
    let discovery = discoverNodeRuntime()
    guard
        let nodeURL = discovery.nodeURL,
        let nodeVersion = discovery.nodeVersion
    else {
        let bestFound = discovery.bestRejectedVersion
            .map { " (best found: \($0))" } ?? ""
        let failure = "Node.js \(minimumNodeVersion.major)."
            + "\(minimumNodeVersion.minor)+ not found\(bestFound). "
            + "Install via Homebrew or set USAGE_HUB_NODE."
        NSLog("Bundled collector not started: %@", failure)
        throw CollectorLaunchFailure(message: failure)
    }

    let logHandle = openCollectorLog()
    if let logHandle,
       let banner = "[UsageMenuBar] \(Date()) starting collector with "
           .appending("Node.js \(nodeVersion) at \(nodeURL.path)\n")
           .data(using: .utf8) {
        try? logHandle.write(contentsOf: banner)
    }

    let process = Process()
    process.executableURL = nodeURL
    process.arguments = [
        "--enable-source-maps",
        collectorURL.path,
    ]
    process.currentDirectoryURL = resourceURL
    process.environment = ProcessInfo.processInfo.environment.merging([
        "USAGE_HUB_HOST": "127.0.0.1",
        "USAGE_HUB_PORT": "4317",
        // Lets the collector stop itself if this app is killed without the
        // chance to stop it, so a later launch never adopts stale code.
        "USAGE_HUB_OWNER_PID": String(ProcessInfo.processInfo.processIdentifier),
    ]) { _, bundledValue in bundledValue }
    process.standardOutput = logHandle ?? FileHandle.nullDevice
    process.standardError = logHandle ?? FileHandle.nullDevice
    process.terminationHandler = { child in
        onExit(id, child.terminationStatus)
    }
    do {
        try process.run()
        return process
    } catch {
        NSLog(
            "Bundled collector failed to start: %@",
            String(describing: error)
        )
        throw CollectorLaunchFailure(
            message: "Collector failed to start; see \(collectorLogDisplayPath)"
        )
    }
}

private func quotaResetCaption(_ provider: UsageProvider) -> String {
    guard let window = provider.primaryWindow else { return "No quota window" }
    if let reset = parseISO8601(window.resetsAt), reset >= Date() {
        return "Resets \(reset.formatted(.dateTime.month(.abbreviated).day().hour().minute()))"
    }
    if provider.id == "antigravity", window.resetsAt == nil { return "No active reset" }
    return resetLabel(window)
}

private struct UsageAppShortcuts: View {
    @ObservedObject private var preferences = DesktopPreferences.shared
    var body: some View {
        HStack(spacing: 9) {
            shortcut("gemini", "Gemini", "com.google.GeminiMacOS")
            shortcut("muse", "Muse", "com.meta.endo")
        }
    }

    @ViewBuilder private func shortcut(_ key: String, _ title: String, _ bundle: String) -> some View {
        if preferences.choices.shortcuts[key] == true,
           let app = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundle) {
            Button { NSWorkspace.shared.openApplication(at: app, configuration: .init()) } label: {
                HStack(spacing: 4) {
                    Image(nsImage: NSWorkspace.shared.icon(forFile: app.path))
                        .resizable().scaledToFit().frame(width: 22, height: 22)
                    Text(title)
                }
            }.buttonStyle(.borderless).help("Open " + title + " to check usage")
        }
    }
}

private struct WidgetPoolDetail: View {
    @ObservedObject var store: UsageStore
    let poolID: String
    var body: some View {
        ScrollView {
            if let provider = store.providers.first(where: { $0.id == poolID }) {
                VStack(alignment: .leading, spacing: 10) {
                    Text(provider.id == "claude-fable" ? "Claude · Fable weekly allowance" : provider.name).font(.title3.bold())
                    if provider.id == "claude" { Text("Subscription allowance · Claude Code").font(.caption) }
                    ProviderRow(provider: provider)
                }.padding(16)
            } else {
                Text(store.isRefreshing || store.lastUpdated == nil
                    ? "Loading quota pool…" : "This quota pool is no longer available.")
                    .padding()
            }
        }.frame(minWidth: 380, minHeight: 320)
    }
}

// S, M, L: the card size is the letter you click.
private struct CardSizeChooser: View {
    @Binding var selection: String

    var body: some View {
        HStack(spacing: 6) {
            Text("Notch size").fixedSize()
            HStack(spacing: 0) {
                ForEach(CardSize.allCases.reversed(), id: \.rawValue) { size in
                    let chosen = CardSize.stored(selection) == size
                    Button { selection = size.rawValue } label: {
                        Text(size.title.prefix(1))
                            .fontWeight(chosen ? .semibold : .regular)
                            .foregroundStyle(chosen ? Color.primary : Color.secondary)
                            .frame(width: 24, height: 22)
                            .background(RoundedRectangle(cornerRadius: 6).fill(Color.white.opacity(chosen ? 0.16 : 0)))
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .help("\(size.title) cards")
                    .accessibilityLabel("\(size.title) cards")
                    .accessibilityAddTraits(chosen ? .isSelected : [])
                }
            }
            .background(RoundedRectangle(cornerRadius: 6).fill(Color.white.opacity(0.08)))
        }
    }
}

// The share of a limit at which it turns red and, with alerts on, notifies.
// Step it with the buttons, or scroll over the number.
private struct AlertThresholdStepper: View {
    let value: Int
    let options: [Int]
    let set: (Int) -> Void
    @StateObject private var scroll = RailScroll()
    @State private var travelled: CGFloat = 0

    private func step(_ direction: Int) {
        guard let index = options.firstIndex(of: value) ?? options.firstIndex(where: { $0 >= value }) else { return }
        let next = min(options.count - 1, max(0, index + direction))
        if options[next] != value { set(options[next]) }
    }

    var body: some View {
        HStack(spacing: 6) {
            Text("Alert at").fixedSize()
            HStack(spacing: 0) {
                button("minus", direction: -1, enabled: value > (options.first ?? value))
                Text("\(value)%")
                    .fontWeight(.semibold).monospacedDigit()
                    .foregroundStyle(gaugeAlertColor)
                    .frame(width: 38)
                button("plus", direction: 1, enabled: value < (options.last ?? value))
            }
            .background(RoundedRectangle(cornerRadius: 6).fill(Color.white.opacity(0.08)))
            .onHover { scroll.hovering = $0 }
            .help("A limit turns red once this much of it is used. Scroll here to change it.")
        }
        // One adjustable element: pressing a merged group would step it down.
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Alert at")
        .accessibilityValue("\(value) percent used")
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
        .accessibilityLabel(direction < 0 ? "Lower the alert threshold" : "Raise the alert threshold")
    }
}

// MARK: - Notch panel

private enum NotchMetrics {
    static let earWidth: CGFloat = 118
    static let openWidth: CGFloat = 1196
    static let sideInset: CGFloat = 18
    static let footerHeight: CGFloat = 34
    // Room around the open panel for its shadow.
    static let margin: CGFloat = 40
    // A pause on the way past must not open the panel.
    static let dwell: TimeInterval = 0.18
    static let closeDelay: TimeInterval = 0.4
    static let tickInterval: TimeInterval = 7

    static func openHeight(notchHeight: CGFloat, scale: CGFloat) -> CGFloat {
        notchHeight + 8 + gaugeCardHeight * scale + 8 + footerHeight * scale + 12
    }

    // Five cards across, or as much of that as the screen has room for.
    static func openWidth(scale: CGFloat, screenWidth: CGFloat) -> CGFloat {
        min(max(640, railWidth(cards: 5, scale: scale) + 2 * sideInset), screenWidth - 24)
    }
}

@MainActor
private final class NotchState: ObservableObject {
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
// The panel is black throughout so that it reads as part of the notch.
private struct NotchIsland: View {
    @ObservedObject var store: UsageStore
    @ObservedObject var state: NotchState
    let openDashboard: () -> Void
    @State private var railOffset: CGFloat = 0
    @State private var railMax: CGFloat = 0

    private var plans: [UsageProvider] { store.cardProviders }
    private var tickerPlans: [UsageProvider] {
        plans.filter { $0.state == "ready" && $0.gauge?.value != nil }
    }
    private var prepaid: [UsageProvider] { store.providers.filter { $0.isPrepaid && $0.state == "ready" } }
    private var openHeight: CGFloat { NotchMetrics.openHeight(notchHeight: state.notchHeight, scale: state.scale) }
    private var alertAtUsed: Double { Double(store.notificationThreshold) }

    var body: some View {
        let showEars = !state.isOpen && !state.yielding && !tickerPlans.isEmpty
        let width = state.isOpen ? state.panelWidth : state.notchWidth + 2 * NotchMetrics.earWidth
        let height = state.isOpen ? openHeight : state.notchHeight
        let radius: CGFloat = state.isOpen ? 22 : 11
        ZStack(alignment: .top) {
            if state.isOpen || showEars {
                UnevenRoundedRectangle(bottomLeadingRadius: radius, bottomTrailingRadius: radius, style: .continuous)
                    .fill(Color.black)
                    .frame(width: width, height: height)
                    .shadow(color: .black.opacity(state.isOpen ? 0.55 : 0), radius: 26, y: 16)
            }
            if state.isOpen {
                sheet
                    .frame(width: state.panelWidth, height: openHeight, alignment: .top)
                    .transition(.opacity.animation(.easeOut(duration: 0.22).delay(0.12)))
            } else if showEars {
                ears
                    .frame(width: width, height: state.notchHeight)
                    .transition(.opacity)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .animation(.spring(response: 0.42, dampingFraction: 0.86), value: state.isOpen)
        .animation(.easeOut(duration: 0.2), value: showEars)
        .environment(\.colorScheme, .dark)
    }

    // Left of the notch the source's mark and name, right of it the limit
    // that heads its card.
    private var ears: some View {
        let provider = tickerPlans[state.tick % tickerPlans.count]
        let tint = BrandAssets.tint(id: provider.id, fallback: provider.accent, dark: true)
        let gauge = provider.gauge?.value
        let hero = gauge.flatMap { gaugeHero($0, alertAtUsed: alertAtUsed) }
        let ring = hero.flatMap { gauge?.pools[$0.pool].rings[$0.index] }
        let color = (ring?.usedPercent ?? 0) >= alertAtUsed ? gaugeAlertColor : tint
        return HStack(spacing: 0) {
            HStack(spacing: 6) {
                if let image = BrandAssets.image(for: provider.id) {
                    Image(nsImage: image).resizable().renderingMode(.template).scaledToFit().frame(width: 15, height: 15)
                }
                Text(gaugeShortName(provider.name)).lineLimit(1).minimumScaleFactor(0.8)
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
        .accessibilityLabel("\(provider.name), \(formatPercent(ring?.remainingPercent)) remaining")
    }

    private var sheet: some View {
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

            if plans.isEmpty {
                Text("No plans to show yet").font(.system(size: 12)).foregroundStyle(.secondary)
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
                    }
                }
                .padding(.top, 8)
            }

            HStack(spacing: 10) {
                if !prepaid.isEmpty {
                    Text("Pay-as-you-go").foregroundStyle(.secondary)
                    ForEach(prepaid) { provider in
                        HStack(spacing: 6) {
                            GlassLogo(provider: provider, size: 22 * state.scale)
                            Text(provider.name).fontWeight(.semibold)
                            Text(provider.balance.map { formatBalance($0) } ?? "—")
                                .fontWeight(.semibold).monospacedDigit()
                                .foregroundStyle(BrandAssets.tint(id: provider.id, fallback: provider.accent, dark: true))
                                .opacity(provider.isStale ? 0.45 : 1)
                        }
                    }
                }
                Spacer()
                Button("Open \(store.displayName)") { openDashboard() }
                    .buttonStyle(.plain)
                    .foregroundStyle(.secondary)
            }
            .font(.system(size: 12 * state.scale))
            .frame(height: NotchMetrics.footerHeight * state.scale)
            .padding(.horizontal, 6)
            .padding(.top, 8)
        }
        .padding(.horizontal, NotchMetrics.sideInset)
    }

    private var updatedText: String {
        guard let date = store.lastUpdated else { return "Collector is starting…" }
        let text = freshnessText(date)
        return text.prefix(1).uppercased() + text.dropFirst()
    }
}

// Owns the borderless panel under the notch. The panel is always as large as
// it gets when open and lets clicks through while collapsed; the pointer is
// polled rather than tracked so that it works over full-screen apps too.
@MainActor
private final class NotchPanelController {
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
    private var holdUntil = Date.distantPast

    // Blurt draws its own island on the notch: hovering the notch opens it,
    // and it grows ears while it records or takes dictation.
    private static let otherIslandBundle = "dev.blurt.recorder"

    init(store: UsageStore, openDashboard: @escaping () -> Void) {
        self.store = store
        self.openDashboard = openDashboard
    }

    var isRunning: Bool { panel != nil }

    private func notchScreen() -> NSScreen? {
        NSScreen.screens.first {
            $0.safeAreaInsets.top > 0 && $0.auxiliaryTopLeftArea != nil && $0.auxiliaryTopRightArea != nil
        }
    }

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
        panel.appearance = NSAppearance(named: .darkAqua)
        let host = NSHostingView(rootView: NotchIsland(store: store, state: state, openDashboard: { [weak self] in
            self?.setOpen(false)
            self?.openDashboard()
        }))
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
        guard state.isOpen != open else { return }
        state.isOpen = open
        panel?.ignoresMouseEvents = !open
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

    private func poll() {
        guard let screen = notchScreen() else { return }
        pollCount += 1
        if pollCount % 10 == 0 { refreshOtherIsland() }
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

    // Whether the other island is in use. Its windows are not ours to ask,
    // so this goes by what the window server reports: at rest its panel is
    // on screen but its topmost window is not; that window comes on screen
    // while the island is open or live. Observed, not documented.
    private func refreshOtherIsland() {
        let app = NSRunningApplication.runningApplications(withBundleIdentifier: Self.otherIslandBundle).first
        otherIslandRunning = app != nil
        guard let pid = app?.processIdentifier else {
            if state.yielding { state.yielding = false }
            return
        }
        let live = ((CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]]) ?? []).contains { window in
            (window[kCGWindowOwnerPID as String] as? pid_t) == pid
                && (window[kCGWindowLayer as String] as? Int) == Int(NSWindow.Level.statusBar.rawValue) + 2
        }
        if state.yielding != live {
            state.yielding = live
            if live { setOpen(false) }
        }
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
        let host = NSHostingView(rootView: NotchIsland(store: store, state: state, openDashboard: {}))
        host.sizingOptions = []
        host.frame = NSRect(origin: .zero, size: size)
        window.contentView = host
        host.layoutSubtreeIfNeeded()
        guard let bitmap = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { return nil }
        host.cacheDisplay(in: host.bounds, to: bitmap)
        return bitmap
    }
}

@MainActor
private final class UsageMenuBarDelegate: NSObject, NSApplicationDelegate {
    private(set) lazy var store = UsageStore()
    private var dashboardWindow: NSWindow?
    private var dashboardCloseObserver: NSObjectProtocol?
    private var hasDockIcon = false
    private var poolWindow: NSWindow?
    private var defaultsObserver: NSObjectProtocol?
    private var previewWindow: NSWindow?
    private var collectorSupervisor: CollectorSupervisor?
    private var collectorHealthTimer: Timer?
    private var statusItem: NSStatusItem?
    private var popover: NSPopover?
    private var statusUpdateCancellable: AnyCancellable?
    private var notchPanel: NotchPanelController?

    // Wide enough for five cards in a row where the screen allows it.
    private var dashboardWidth: CGFloat {
        min(1196, (NSScreen.main?.visibleFrame.width ?? 1196) - 40)
    }

    func applicationWillFinishLaunching(_ notification: Notification) {
        // The dashboard window is opened on every launch; do not also bring
        // back whatever windows were open at the last quit.
        UserDefaults.standard.register(defaults: ["NSQuitAlwaysKeepsWindows": false])
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        if !ProcessInfo.processInfo.arguments.contains("--demo") {
            configureBundledCollector(reportingTo: store)
        }
        if !ProcessInfo.processInfo.arguments.contains("--demo") {
            showDashboard()
            updateMenuVisibility()
            defaultsObserver = NotificationCenter.default.addObserver(forName: UserDefaults.didChangeNotification, object: nil, queue: .main) { [weak self] _ in
                Task { @MainActor in self?.updateMenuVisibility() }
            }
        }
        if ProcessInfo.processInfo.arguments.contains("--demo") {
            let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: dashboardWidth, height: 620), styleMask: [.titled, .closable], backing: .buffered, defer: false)
            window.title = "\(store.displayName) — Demo"
            window.contentViewController = NSHostingController(rootView: MenuBarPanel(store: store, width: dashboardWidth))
            window.center()
            window.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
            previewWindow = window
            if let flag = ProcessInfo.processInfo.arguments.firstIndex(of: "--demo-export-notch"),
               ProcessInfo.processInfo.arguments.indices.contains(flag + 1) {
                let path = ProcessInfo.processInfo.arguments[flag + 1]
                DispatchQueue.main.async { [store] in
                    guard let png = NotchPanelController.demoBitmap(store: store)?.representation(using: .png, properties: [:]),
                          (try? png.write(to: URL(fileURLWithPath: path), options: .atomic)) != nil else {
                        NSLog("Could not render the notch panel")
                        exit(1)
                    }
                    NSApp.terminate(nil)
                }
            }
            if let flag = ProcessInfo.processInfo.arguments.firstIndex(of: "--demo-export"),
               ProcessInfo.processInfo.arguments.indices.contains(flag + 1) {
                let path = ProcessInfo.processInfo.arguments[flag + 1]
                DispatchQueue.main.async {
                    window.contentView?.layoutSubtreeIfNeeded()
                    guard let view = window.contentView,
                          let bitmap = view.bitmapImageRepForCachingDisplay(in: view.bounds) else {
                        NSLog("Could not render demo preview")
                        exit(1)
                    }
                    view.cacheDisplay(in: view.bounds, to: bitmap)
                    do {
                        guard let png = bitmap.representation(using: .png, properties: [:]) else { throw CocoaError(.fileWriteUnknown) }
                        try png.write(to: URL(fileURLWithPath: path), options: .atomic)
                    } catch {
                        NSLog("Demo export failed: %@", String(describing: error))
                        exit(1)
                    }
                    NSApp.terminate(nil)
                }
            }
        }
        statusUpdateCancellable = store.objectWillChange.sink { [weak self] _ in
            DispatchQueue.main.async {
                self?.updateStatusItem()
                if let self, let window = self.dashboardWindow, window.title != self.store.displayName {
                    window.title = self.store.displayName
                }
            }
        }
    }

    private func updateNotchPanel() {
        let wanted = UserDefaults.standard.bool(forKey: "showNotchPanel")
        if wanted, notchPanel == nil {
            notchPanel = NotchPanelController(store: store, openDashboard: { [weak self] in self?.showDashboard() })
        }
        if wanted { notchPanel?.start() } else { notchPanel?.stop() }
        notchPanel?.applyPreferences()
        // The dashboard is as wide as its cards; follow a change of card size.
        if let window = dashboardWindow, let size = window.contentViewController?.view.fittingSize,
           size.width > 0, abs(size.width - window.frame.width) > 1 {
            window.setContentSize(size)
        }
    }

    private func updateMenuVisibility() {
        updateDockPresence()
        updateNotchPanel()
        if !UserDefaults.standard.bool(forKey: "showMenuBarItem") {
            if let item = statusItem {
                popover?.performClose(nil)
                NSStatusBar.system.removeStatusItem(item)
                statusItem = nil
                popover = nil
            }
            return
        }
        guard statusItem == nil else { return }
        let statusItemPositionKey =
            "NSStatusItem Preferred Position AIUsageDashboardUsage"
        if UserDefaults.standard.object(forKey: statusItemPositionKey) == nil {
            // Tahoe may otherwise place a new variable-width item underneath
            // the camera housing on a crowded MacBook menu bar. This is only
            // a first-launch position; Command-dragging the item is preserved.
            UserDefaults.standard.set(540, forKey: statusItemPositionKey)
        }
        let statusItem = NSStatusBar.system.statusItem(
            withLength: NSStatusItem.variableLength
        )
        statusItem.autosaveName = "AIUsageDashboardUsage"
        statusItem.isVisible = true
        let popover = NSPopover()
        popover.behavior = .transient
        popover.animates = false
        popover.contentSize = NSSize(width: 640, height: 620)
        popover.appearance = NSAppearance(named: .darkAqua)
        popover.contentViewController = NSHostingController(
            rootView: MenuBarPanel(store: store)
        )

        if let button = statusItem.button {
            button.target = self
            button.action = #selector(togglePopover(_:))
            button.sendAction(on: [.leftMouseUp])
            button.font = .monospacedDigitSystemFont(
                ofSize: 11,
                weight: .medium
            )
        }

        self.statusItem = statusItem
        self.popover = popover
        updateStatusItem()
    }

    // The panel has exactly one window. SwiftUI still requires a scene, and
    // macOS can open that scene's Settings window on its own (Command-comma,
    // or restoring it at launch), which used to put a second copy of the
    // panel on screen. Any such window is closed and the dashboard shown.
    fileprivate func replaceSettingsWindowWithDashboard() {
        for window in NSApp.windows where window.identifier?.rawValue == "com_apple_SwiftUI_Settings_window" {
            window.close()
        }
        if !ProcessInfo.processInfo.arguments.contains("--demo") { showDashboard() }
    }

    private func showDashboard() {
        if dashboardWindow == nil {
            let window = NSWindow(contentViewController: NSHostingController(rootView: MenuBarPanel(store: store, width: dashboardWidth)))
            window.title = store.displayName
            window.appearance = NSAppearance(named: .darkAqua)
            window.styleMask = [.titled, .closable, .miniaturizable]
            window.isReleasedWhenClosed = false
            window.center()
            dashboardWindow = window
            dashboardCloseObserver = NotificationCenter.default.addObserver(
                forName: NSWindow.willCloseNotification, object: window, queue: .main
            ) { [weak self] _ in
                // The window still counts as visible while it is closing.
                DispatchQueue.main.async { self?.updateDockPresence() }
            }
        }
        // The Dock icon has to exist before a minimized window can come back
        // out of it, so the app becomes a regular one first.
        NSApp.setActivationPolicy(.regular)
        if dashboardWindow?.isMiniaturized == true { dashboardWindow?.deminiaturize(nil) }
        NSApp.activate(ignoringOtherApps: true)
        dashboardWindow?.makeKeyAndOrderFront(nil)
        updateDockPresence()
    }

    // This is a background (accessory) app: no Dock icon and no place in
    // Command-Tab. With the menu bar item off, which is the default, a
    // minimized or closed dashboard had no way back short of launching the
    // app again. One visible way in is therefore kept at all times: the Dock
    // icon while the dashboard window exists, on screen or minimized, and
    // also whenever the menu bar item is off. Clicking it reopens the window.
    private func updateDockPresence() {
        guard !ProcessInfo.processInfo.arguments.contains("--demo") else { return }
        let windowExists = dashboardWindow.map { $0.isVisible || $0.isMiniaturized } ?? false
        let menuBarItemShown = UserDefaults.standard.bool(forKey: "showMenuBarItem")
        let wanted: NSApplication.ActivationPolicy = windowExists || !menuBarItemShown ? .regular : .accessory
        if NSApp.activationPolicy() != wanted { NSApp.setActivationPolicy(wanted) }
        if wanted == .regular, !hasDockIcon {
            // The bundle ships no icon file, so the Dock would show a blank
            // placeholder. Draw the dashboard's own mark instead.
            let renderer = ImageRenderer(content: AppMark(needsAttention: false).frame(width: 36, height: 36).scaleEffect(6).frame(width: 256, height: 256))
            renderer.scale = 2
            if let icon = renderer.nsImage {
                NSApp.applicationIconImage = icon
                hasDockIcon = true
            }
        }
    }

    func application(_ application: NSApplication, open urls: [URL]) {
        guard let url = urls.last, url.scheme == "aiusage-dashboard" else { return }
        if url.host == "settings" { showDashboard(); return }
        if url.host == "notch" { notchPanel?.open(holdingFor: 8); return }
        let id = url.lastPathComponent
        guard url.host == "pool", id.range(of: #"^[a-z0-9-]{1,64}$"#, options: .regularExpression) != nil else { return }
        let pane = NSHostingController(rootView: WidgetPoolDetail(store: store, poolID: id))
        let window = poolWindow ?? NSWindow(contentRect: NSRect(x: 0, y: 0, width: 430, height: 465),
            styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
        window.contentViewController = pane
        window.title = "Quota pool details"
        window.isReleasedWhenClosed = false
        if poolWindow == nil { window.center() }
        poolWindow = window
        NSApp.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        showDashboard()
        return true
    }

    func applicationWillTerminate(_ notification: Notification) {
        if let defaultsObserver { NotificationCenter.default.removeObserver(defaultsObserver) }
        if let dashboardCloseObserver { NotificationCenter.default.removeObserver(dashboardCloseObserver) }
        collectorHealthTimer?.invalidate()
        collectorHealthTimer = nil
        notchPanel?.stop()
        collectorSupervisor?.stop()
    }

    private func configureBundledCollector(reportingTo store: UsageStore) {
        guard let resourceURL = Bundle.main.resourceURL else { return }
        let collectorURL = resourceURL
            .appendingPathComponent("collector", isDirectory: true)
            .appendingPathComponent("server.mjs")
        guard FileManager.default.fileExists(atPath: collectorURL.path) else {
            // `swift run` intentionally keeps the collector external.
            return
        }

        let supervisor = CollectorSupervisor(
            healthCheck: bundledCollectorIsHealthy,
            launch: { id, onExit in
                try launchBundledCollector(
                    resourceURL: resourceURL,
                    id: id,
                    onExit: onExit
                )
            },
            onFailure: { message in
                let displayMessage = message.contains(collectorLogDisplayPath)
                    ? message
                    : "\(message); see \(collectorLogDisplayPath)"
                store.collectorFailure = displayMessage
                NSLog("Bundled collector unavailable: %@", message)
            },
            onRecovery: {
                store.collectorFailure = nil
                Task { @MainActor in
                    await store.refresh()
                }
            }
        )
        collectorSupervisor = supervisor
        Task { @MainActor in
            await supervisor.start()
        }
        // This is a loopback-only liveness probe. Provider polling remains
        // governed by the collector's independent refresh/backoff policy.
        collectorHealthTimer = Timer.scheduledTimer(
            withTimeInterval: collectorHealthCheckInterval,
            repeats: true
        ) { [weak supervisor] _ in
            Task { @MainActor in
                await supervisor?.checkHealth()
            }
        }
    }

    @objc
    private func togglePopover(_ sender: Any?) {
        guard
            let button = statusItem?.button,
            let popover
        else {
            return
        }

        if popover.isShown {
            popover.performClose(sender)
        } else {
            popover.show(
                relativeTo: button.bounds,
                of: button,
                preferredEdge: .minY
            )
        }
    }

    private func updateStatusItem() {
        guard let button = statusItem?.button else { return }
        let font = NSFont.monospacedDigitSystemFont(ofSize: 12.5, weight: .semibold)
        let values = store.menuBarProviders.map { provider -> (UsageProvider, String) in
            let value = provider.state == "ready"
                ? provider.primaryWindow?.remainingPercent.map { "\(Int($0.rounded()))%" } ?? "—"
                : "—"
            return (provider, value + (provider.state == "ready" && provider.isStale ? "*" : ""))
        }
        let width = values.reduce(CGFloat(8)) { total, item in
            total + 18 + 4 + (item.1 as NSString).size(withAttributes: [.font: font]).width + 10
        }
        let image = NSImage(size: NSSize(width: max(width, 36), height: 24))
        button.effectiveAppearance.performAsCurrentDrawingAppearance {
            image.lockFocus()
            var x: CGFloat = 4
            if values.isEmpty {
                ("AI" as NSString).draw(at: NSPoint(x: x, y: 4), withAttributes: [.font: font, .foregroundColor: NSColor.labelColor])
            }
            for (provider, value) in values {
                let mark = NSRect(x: x, y: 3, width: 18, height: 18)
                (BrandAssets.image(for: provider.id) ?? NSImage(systemSymbolName: "chart.bar.fill", accessibilityDescription: provider.name))?.draw(in: mark)
                // The marks are single-colour; tint them like the text so they
                // stay visible on a dark menu bar.
                NSColor.labelColor.set()
                mark.fill(using: .sourceAtop)
                x += 22
                let color: NSColor = provider.state != "ready" ? .systemRed : provider.isStale ? .systemOrange : .labelColor
                (value as NSString).draw(at: NSPoint(x: x, y: 4), withAttributes: [.font: font, .foregroundColor: color])
                x += (value as NSString).size(withAttributes: [.font: font]).width + 10
            }
            image.unlockFocus()
        }
        image.isTemplate = false
        button.attributedTitle = NSAttributedString(string: "")
        button.image = image
        button.imagePosition = .imageOnly
        button.toolTip = store.providers.map { "\($0.name): \(formatPercent($0.primaryWindow?.remainingPercent)) left\($0.isStale ? " (stale)" : "")" }.joined(separator: "\n")
        button.setAccessibilityLabel(store.providers.isEmpty ? "AI Usage Dashboard" : button.toolTip)
        statusItem?.length = NSStatusItem.variableLength
    }
}

@main
private struct UsageMenuBarApp: App {
    @NSApplicationDelegateAdaptor(UsageMenuBarDelegate.self)
    private var appDelegate

    var body: some Scene {
        Settings {
            // Never shown: see replaceSettingsWindowWithDashboard().
            Color.clear
                .frame(width: 1, height: 1)
                .onAppear {
                    DispatchQueue.main.async { appDelegate.replaceSettingsWindowWithDashboard() }
                }
        }
    }
}
