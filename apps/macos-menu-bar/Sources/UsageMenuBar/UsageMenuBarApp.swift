import AppKit
import Combine
import Foundation
import ServiceManagement
import SwiftUI
import UserNotifications
import WidgetKit

// How old a reading may get before its card says so. Claude's gets longer: one of
// its sources is a snapshot that Claude Code writes only while it is in use.
private let defaultStaleInterval: TimeInterval = 10 * 60
private let claudeStaleInterval: TimeInterval = 45 * 60
private let notificationThresholdOptions = Array(stride(from: 50, through: 95, by: 5))

private enum PreferenceKey {
    static let notificationsEnabled = "usage-menu.notifications-enabled"
    static let notificationThreshold = "usage-menu.notification-threshold"
    // Before the alerts were kept as a QuotaAlertLog: "provider:window:threshold:reset".
    static let deliveredNotificationCycles = "usage-menu.delivered-notification-cycles"
    static let sentQuotaAlerts = "usage-menu.sent-quota-alerts"
}

// Collecting is switched on and off at the bottom of the sidebar.
enum CollectorSwitch {
    static let stoppedKey = "collector.stopped"
    // The last reading, kept beside the collector's history while it is off.
    static var keptReadingURL: URL {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".usage-hub", isDirectory: true)
            .appendingPathComponent("last-reading.json")
    }
}

// The name and mark this installation shows (USAGE_HUB_BRAND_NAME and
// USAGE_HUB_BRAND_MARK in the collector's environment).
struct UsageBranding: Decodable, Equatable {
    let name: String
    let mark: String?
}

// The collector's answer to GET /api/usage. Only what the app uses is read, and
// anything else is ignored, so a newer collector doesn't break an older app.
// The shapes are those of lib/usage-types.ts; keep the two in step.
struct UsagePayload: Decodable {
    let generatedAt: String?
    let branding: UsageBranding?
    let providers: [UsageProvider]
    let skippedProviderCount: Int
    // How often the collector makes a round. An older one does not say.
    let pollIntervalMs: Double?
    let historyDays: Int?
    let collectorInitializing: Bool
    var isComplete: Bool { generatedAt != nil && !collectorInitializing }
    // Why the collector reads no source, while it cannot read its settings.
    let collectorMessage: String?

    private enum CodingKeys: String, CodingKey {
        case generatedAt
        case branding
        case providers
        case collector
    }

    private struct Collector: Decodable {
        let pollIntervalMs: Double?
        let historyDays: Int?
        let initializing: Bool?
        let message: String?
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        generatedAt = try container.decodeIfPresent(String.self, forKey: .generatedAt)
        branding = try? container.decodeIfPresent(UsageBranding.self, forKey: .branding)
        let collector = try? container.decodeIfPresent(Collector.self, forKey: .collector)
        historyDays = collector?.historyDays
        pollIntervalMs = collector?.pollIntervalMs
        collectorInitializing = collector?.initializing == true
        collectorMessage = collector?.message
        let decoded = try container.decode(
            [LossyDecodable<UsageProvider>].self,
            forKey: .providers
        )
        providers = decoded.compactMap(\.value)
        skippedProviderCount = decoded.count - providers.count
    }
}

// Decodes to nil instead of throwing, so one malformed provider from the
// collector drops just that provider rather than the whole snapshot.
struct LossyDecodable<Value: Decodable>: Decodable {
    let value: Value?

    init(from decoder: Decoder) throws {
        value = try? Value(from: decoder)
    }
}

// What the collector answers when it cannot do what was asked.
private struct CollectorRefusal: Decodable, Error {
    let message: String
}

// One source, or one account of a source, with its latest reading.
struct UsageProvider: Decodable, Identifiable {
    // Set only on a display copy. The collector name remains authoritative.
    var localCardName: String?
    // The same for the device of a cloud account, and its mark.
    var localDeviceName: String?
    var deviceMark: DeviceMark?
    let id: String
    let name: String
    let shortName: String
    let accent: String
    let state: String
    let billing: String?
    let plan: String?
    let sourceKind: String?
    // How the collector read it, such as "Codex CLI".
    let source: String?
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
    // Set when a source has more than one account: the source's own name,
    // this account's number, from 1, and what the user calls it, if anything.
    // The name already ends in the alias or else the number.
    let sourceName: String?
    let accountNumber: Int?
    let accountAlias: String?
    let attentionAfterSeconds: Double?
    let historyOnly: Bool?
    // Nobody here asks for this reading; its own tool brings the next one.
    let passive: Bool?
    let syncedCost: LossyDecodable<SyncedCost>?

    // A local card name is never part of the wire format.
    private enum CodingKeys: String, CodingKey {
        case id, name, shortName, accent, state, billing, plan, sourceKind, source, updatedAt
        case windows, balance, spend, usageDetails, readings, message, tokenUsage, tokenEstimates
        case gauge, mergedInto, sourceName, accountNumber, accountAlias, attentionAfterSeconds
        case historyOnly, passive, syncedCost
    }

    var lastObservation: Bool { isStale || olderReading }

    var olderReading: Bool {
        guard let updatedDate, let attentionAfterSeconds else { return false }
        if sourceKind == "remote_snapshot" { return Date().timeIntervalSince(updatedDate) > attentionAfterSeconds }
        return Date().timeIntervalSince(updatedDate) > defaultStaleInterval
    }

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

    // No reading yet, and nothing wrong: the collector is taking the first
    // one, or a tool only has to be opened once. The card's message says so.
    var isAwaited: Bool { state == "waiting" || (state == "needs_configuration" && sourceKind == "local_cache") }
    var isFirstReading: Bool { state == "waiting" && sourceKind == "first_reading" }
    var awaitedText: String { tr(isFirstReading ? "Reading…" : "No reading yet") }

    // Same rule as lib/provider-selectors.ts and the widget feed in
    // collector/desktop-preferences.mjs; keep the three in step.
    var isStale: Bool {
        isStale(at: Date())
    }

    func isStale(at now: Date) -> Bool {
        isStale(forExpiredWindow: primaryWindow?.isExpired(now: now) == true, at: now)
    }

    func isStale(forExpiredWindow expired: Bool, at now: Date = Date()) -> Bool {
        if expired || historyOnly == true { return true }
        // A manual snapshot stays valid until its window ends.
        if sourceKind == "manual" { return false }
        guard let updatedDate else { return true }
        let threshold = attentionAfterSeconds ?? (id.hasPrefix("claude") ? claudeStaleInterval : defaultStaleInterval)
        return now.timeIntervalSince(updatedDate) > threshold
    }

    // A limit is as old as its own reading. One that another source reads, as
    // Claude's Fable is, can be hours older than the card it is a ring on. This
    // is that source then; nil where the card's own age holds for the limit.
    func olderSource(of ring: GaugeRing, merged: [UsageProvider], at now: Date = Date()) -> UsageProvider? {
        guard let source = merged.first(where: { $0.id == ring.source }), source.isStale(at: now), !isStale(at: now) else { return nil }
        return source
    }

    func isStale(_ ring: GaugeRing, merged: [UsageProvider], at now: Date = Date()) -> Bool {
        isStale(at: now) || olderSource(of: ring, merged: merged, at: now) != nil
    }

    var isDegraded: Bool {
        isDegraded(at: Date())
    }

    func isDegraded(at now: Date) -> Bool {
        state != "ready" || isStale(at: now)
    }

    // A reading that is still on its way is missing, but nothing to act on. Nor
    // is the age of one that only its own tool can renew.
    var needsAttention: Bool { isDegraded && !isAwaited && !(state == "ready" && passive == true) }

    var effectiveTokenEstimates: [TokenEstimate] {
        if let tokenEstimates, !tokenEstimates.isEmpty {
            return tokenEstimates
        }
        return tokenUsage.map { [$0] } ?? []
    }
}

// One limit: how much of it is used and when it is renewed.
struct UsageWindow: Decodable, Identifiable {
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
        usedPercent.flatMap { $0.isFinite ? max(0, min(100, 100 - $0)) : nil }
    }

    func isExpired(now: Date = Date()) -> Bool {
        resetMoment(day: resetDate, time: resetsAt).map { $0 <= now } ?? false
    }
}

// Money or credits left. Never a percentage: nobody knows what full would be.
struct UsageBalance: Decodable {
    let label: String
    let value: Double
    let unit: String
    let approximate: Bool?
}

// What a prepaid balance lost over the collector's readings, which began at
// `since` and span `periodSeconds`: seven days at most, less in a source's
// first week. `amount` is observed; `runwayDays` is a projection and absent
// until the readings span a full day.
struct UsageSpend: Decodable {
    let amount: Double
    let unit: String
    let since: String?
    let periodSeconds: Double?
    let runwayDays: Double?
}

struct UsageDetail: Decodable {
    let label: String
    let value: String
}

// A source's figures in its own terms, for "Source readings" on a plan's page.
struct ProviderReading: Decodable, Identifiable {
    let id: String
    let name: String
    let scope: String
    let updatedAt: String?
    let windows: [UsageWindow]
    let details: [UsageDetail]
    let message: String?
}

// One layer of token use. `basis` says how it was come by: counted in this Mac's
// logs, reported by the provider's API, or worked out from a limit's percentage.
struct TokenEstimate: Decodable {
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
    let periodStartAt: String?
    let sessionCount: Double?
    // Only on a `quota_percentage` layer: the calibrated weekly capacity.
    let capacityTokens: Double?
    // Why a count from logs carries "≈": some of them could not be read.
    let coverageNote: String?
    let models: [ModelTokenUsage]?
}

struct ModelTokenUsage: Decodable {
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

// Where a limit is heading at the rate of its cycle so far.
struct WindowPace {
    let projectedPercent: Double
    let exhaustionDate: Date?

    var level: Int {
        if projectedPercent >= 100 { return 2 }
        if projectedPercent >= 85 { return 1 }
        return 0
    }

    var summary: String {
        if let exhaustionDate {
            return tr("on pace to run out %@", futureText(exhaustionDate))
        }
        return tr("at this rate, %d%% used by the reset", Int(projectedPercent.rounded()))
    }
}

// How long after its last round a collector counts as stalled. It makes one a
// minute unless USAGE_HUB_POLL_INTERVAL_MS says otherwise, and reports that
// interval: three of them missed, and never less than five minutes.
func collectorStallInterval(pollIntervalMs: Double?) -> TimeInterval {
    max(5 * 60, 3 * (pollIntervalMs ?? 0) / 1000)
}

func parseISO8601(_ value: String?) -> Date? {
    UsageTimestamp.parse(value)
}

enum CollectorRead {
    case scheduled, manual, startupProgress

    var checksFeeds: Bool { self != .startupProgress }

    var request: URLRequest {
        let path = self == .manual ? "refresh" : "usage"
        var request = URLRequest(url: URL(string: "\(collectorOrigin)/api/\(path)")!)
        request.httpMethod = self == .manual ? "POST" : "GET"
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.timeoutInterval = self == .manual ? 90 : 8
        return request
    }

    // The first cards are visible already. Pick up late arrivals without
    // starting a second round, even if the collector never clears the flag.
    @MainActor
    static func followStartup(
        whilePending pending: () -> Bool,
        pause: (Duration) async throws -> Void = { try await Task.sleep(for: $0) },
        read: (CollectorRead) async -> Void
    ) async {
        let deadline = ContinuousClock.now + .seconds(45)
        for seconds in [1, 2, 2, 2, 3, 5, 5, 5, 5, 5, 5] {
            guard !Task.isCancelled, pending() else { return }
            do { try await pause(.seconds(seconds)) } catch { return }
            guard !Task.isCancelled, pending(), ContinuousClock.now < deadline else { return }
            await read(.startupProgress)
        }
    }

    // How long until an extra read, if one is due before the minute timer's.
    // A first reading on its way, or a tool signed in to while the window had
    // none, should be seen when the collector has it, not up to a minute later.
    static func soon(after providers: [UsageProvider]) -> Duration? {
        providers.contains { $0.state == "ready" } && !providers.contains { $0.state == "waiting" }
            ? nil : .seconds(5)
    }
}

// The app's single source of truth: polls the local collector, holds the
// latest snapshot, and owns the app-level toggles (login item, alerts).
// Every window and panel observes the same instance.
@MainActor
final class UsageStore: ObservableObject {
    @Published var providers: [UsageProvider] = []
    @Published var cardNames = CardNames(defaults: ProcessInfo.processInfo.arguments.contains("--demo") ? nil : .standard)
    @Published var deviceMarks = DeviceMarks(defaults: ProcessInfo.processInfo.arguments.contains("--demo") ? nil : .standard)
    @Published var hiddenCards = HiddenCards(defaults: ProcessInfo.processInfo.arguments.contains("--demo") ? nil : .standard)
    // The account or device whose name the window is asking for.
    @Published var renaming: Renaming?
    var presentedProviders: [UsageProvider] { providers.map { deviceMarks.presenting(cardNames.presenting($0)) } }
    @Published var branding: UsageBranding?
    @Published var lastUpdated: Date?
    @Published var errorMessage: String?
    @Published var isRefreshing = false
    @Published var launchAtLoginEnabled = false
    // macOS holds a new login item back until it is allowed in System Settings.
    @Published private var launchAtLoginNeedsApproval = false
    @Published private var launchAtLoginFailed = false
    @Published var notificationsEnabled = false
    @Published var notificationThreshold = 80
    @Published var notificationMessage: String?
    @Published var notificationNeedsSystemSettings = false
    @Published var collectorFailure: CollectorFailure? {
        didSet { if oldValue == nil, collectorFailure != nil { collectorFailedAt = Date() } }
    }
    private var collectorFailedAt: Date?
    // What is done about a missing Node.js; see PrivateNode.swift.
    @Published var nodeSetup: NodeSetup?
    var startNodeDownload: () -> Void = {}
    // The switch at the bottom of the sidebar. Off stops the collector this
    // app started, not only the reads, and stays off across launches. One
    // started another way, such as `npm run collector`, is left running.
    @Published private(set) var collectionStopped = UserDefaults.standard.bool(forKey: CollectorSwitch.stoppedKey)
    // Reads stopped reaching the collector; the next good read clears it.
    @Published private(set) var collectorUnreachable = false
    // True from launch, and from switching collection back on, until the
    // collector's first round is in (or we give up waiting for it), while
    // connection refusals are just the collector booting.
    @Published private(set) var awaitingCollector = true
    // Starts (true) or stops (false) the bundled collector. Set by the app
    // delegate; nil in `swift run`, where the collector runs on its own.
    var collectorSwitch: ((Bool) -> Void)?

    private let museEndpoint = URL(string: "\(collectorOrigin)/muse")!
    fileprivate let circleBackground = CircleBackground()
    private var refreshTimer: Timer?
    private var firstRound: Task<Void, Never>?
    private var collectorInitializing = false
    private var readingSnapshot = false
    private var wakeObserver: NSObjectProtocol?
    private var readsAfterWake: Task<Void, Never>?
    private var soonRead: Task<Void, Never>?
    // The last good answer, kept on disk while collection is off so the
    // cards still have something to show after a relaunch.
    private var lastPayload: Data?
    // The collector's own interval between rounds, from its latest answer.
    private(set) var historyDays: Int?
    private var pollIntervalMs: Double?
    private let defaults = UserDefaults.standard
    private var sentQuotaAlerts = QuotaAlertLog()
    private var pendingNotificationKeys: Set<String> = []
    private var pendingNotificationEnableForQuota = false
    private var pendingNotificationEnableForResets = false
    private var resetNoticeCancellable: AnyCancellable?

    var hasDegradedData: Bool {
        activeCollectorFailure != nil
            || errorMessage != nil
            || providers.contains(where: \.isDegraded)
    }

    // An externally launched collector (`npm run local`) can still serve
    // data on the same port; only surface the bundled-runtime failure while
    // nothing is answering there.
    var activeCollectorFailure: String? {
        if let nodeSetup, !collectionStopped { return nodeSetup.message }
        guard let collectorFailure, !collectionStopped else { return nil }
        return awaitingCollector || providers.isEmpty || errorMessage != nil ? collectorFailure.message : nil
    }

    // Collecting is on but nothing is answering: the sidebar's switch shows
    // off until the collector is back.
    var collectorNotAnswering: Bool {
        !collectionStopped && nodeSetup == nil
            && (activeCollectorFailure != nil || (!awaitingCollector && collectorUnreachable))
    }

    // Several missed cycles mean the collector is stuck, even though it still
    // answers with its last snapshot. A collector the user stopped is not stuck.
    var collectorIsStalled: Bool {
        guard let lastUpdated, !collectionStopped, !awaitingCollector else { return false }
        return Date().timeIntervalSince(lastUpdated) > collectorStallInterval(pollIntervalMs: pollIntervalMs)
    }

    // When the minute timer reads the collector next.
    var nextTimedRead: Date? { refreshTimer?.fireDate }

    var displayName: String { branding?.name ?? "BurnRings" }
    var displayMark: String { branding?.mark ?? displayName }

    // The sources that get a card: every plan, less a source whose limit is
    // drawn as a ring on another source's card.
    var cardProviders: [UsageProvider] {
        let present = Set(providers.map(\.id))
        return presentedProviders.filter { provider in
            !provider.isPrepaid && !(provider.mergedInto.map(present.contains) ?? false)
        }
    }

    func mergedSources(into id: String) -> [UsageProvider] {
        providers.filter { $0.mergedInto == id }
    }

    // The plans in the menu bar: the cards, in the order the user keeps them.
    // Ready ones come first, so a failed one never pushes a working one out of
    // the six slots.
    var menuBarProviders: [UsageProvider] {
        let plans = inKeptOrder(cards(in: .menuBar), defaults.string(forKey: KeptOrder.cardsKey) ?? "", accountsTogether: true)
        let ready = plans.filter { $0.state == "ready" && headlineRemaining($0) != nil }
        let rest = plans.filter { !($0.state == "ready" && headlineRemaining($0) != nil) }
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
        if let earlier = defaults.stringArray(forKey: PreferenceKey.deliveredNotificationCycles) {
            sentQuotaAlerts = QuotaAlertLog(earlier: earlier)
            defaults.removeObject(forKey: PreferenceKey.deliveredNotificationCycles)
            defaults.set(sentQuotaAlerts.sent, forKey: PreferenceKey.sentQuotaAlerts)
        } else {
            sentQuotaAlerts = QuotaAlertLog(sent: defaults.dictionary(forKey: PreferenceKey.sentQuotaAlerts) as? [String: Double] ?? [:])
        }
        refreshLaunchAtLoginStatus()
        Task { await synchronizeNotificationAuthorization() }
        ResetFeed.shared.setPaused(collectionStopped)
        if collectionStopped {
            awaitingCollector = false
            loadKeptReading()
        } else {
            waitForFirstRound(since: nil)
        }
        refreshTimer = Timer.scheduledTimer(withTimeInterval: 60, repeats: true) { [weak self] _ in
            Task { @MainActor in
                await self?.timedRefresh()
            }
        }
        // The collector this app starts runs its rounds a minute apart too, from
        // almost the same moment. Read after a round, not just before it, or
        // everything would be seen a minute late.
        refreshTimer?.fireDate = Date(timeIntervalSinceNow: 70)
        // Room for macOS to fire it together with other timers.
        refreshTimer?.tolerance = 6
        wakeObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didWakeNotification, object: nil, queue: .main
        ) { [weak self] _ in
            Task { @MainActor in self?.readAfterWake() }
        }
        resetNoticeCancellable = ResetFeed.shared.$notices.sink { [weak self] _ in
            Task { @MainActor in self?.evaluateResetAnnouncementNotifications() }
        }
    }

    private func timedRefresh() async {
        await refresh()
        guard refreshTimer != nil else { return }
        circleBackground.tick(collectorReady: !collectionStopped && !awaitingCollector &&
            !collectorInitializing && lastUpdated != nil && !collectorIsStalled &&
            !collectorUnreachable && collectorFailure == nil)
    }

    // The collector asks its sources again as soon as the Mac wakes. Read it
    // every so often until it is through, or the cards would show the reading
    // from before the sleep until the minute timer comes round.
    private func readAfterWake() {
        readsAfterWake?.cancel()
        guard !collectionStopped else {
            readsAfterWake = nil
            return
        }
        readsAfterWake = Task {
            for pause in [3, 5, 7, 10, 10, 10, 10, 10, 10] {
                try? await Task.sleep(for: .seconds(pause))
                guard !Task.isCancelled, !collectionStopped else { return }
                await refresh()
            }
        }
    }

    func shutdown() {
        circleBackground.stop()
        refreshTimer?.invalidate()
        refreshTimer = nil
        firstRound?.cancel()
        firstRound = nil
        readsAfterWake?.cancel()
        readsAfterWake = nil
        soonRead?.cancel()
        soonRead = nil
        if let wakeObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(wakeObserver)
            self.wakeObserver = nil
        }
    }

    private func loadDemo() {
        awaitingCollector = false
        // `--demo-state full` shows another set of sources; see DemoData.
        let arguments = ProcessInfo.processInfo.arguments
        if let flag = arguments.firstIndex(of: "--demo-node"), arguments.indices.contains(flag + 1) {
            nodeSetup = NodeSetup(demo: arguments[flag + 1])
            if nodeSetup != nil { return }
        }
        let state = arguments.firstIndex(of: "--demo-state").flatMap { arguments.indices.contains($0 + 1) ? arguments[$0 + 1] : nil }
        if let payload = try? JSONDecoder().decode(UsagePayload.self, from: menuBarDemoData(state: state, linked: CloudSyncClient.demoShowsOtherMac, say: tr)) {
            providers = payload.providers
            branding = payload.branding
            lastUpdated = Date()
        }
    }

    // Ask every second until the collector has a first reading. A quota
    // preview can be visible even before a round has a timestamp.
    private func waitForFirstRound(since: Date?) {
        firstRound?.cancel()
        collectorInitializing = false
        awaitingCollector = true
        firstRound = Task {
            let start = Date()
            var fresh: Bool {
                guard let lastUpdated else { return collectorInitializing && !providers.isEmpty }
                return since.map { lastUpdated >= $0 } ?? true
            }
            while Date().timeIntervalSince(start) < 180, !Task.isCancelled {
                await refresh()
                if fresh { break }
                try? await Task.sleep(for: .seconds(1))
            }
            guard !Task.isCancelled else { return }
            awaitingCollector = false
            // If no round came, asking for one reports why (the collector is
            // not there, or it answers with what stops it) instead of leaving
            // the window quietly empty.
            if !fresh {
                if !collectorInitializing { await refresh(collect: true) }
                return
            }
            await CollectorRead.followStartup(whilePending: { collectorInitializing && !collectionStopped }) {
                await readSnapshot($0)
            }
        }
    }

    // A collector started again has no round yet; read it until it has, as
    // at launch, so the cards don't wait for the minute's read. It is known to
    // be back only after a health check, when that round may be over already.
    func collectorCameBack() {
        guard !collectionStopped else { return }
        waitForFirstRound(since: collectorFailedAt ?? Date())
        collectorFailedAt = nil
    }

    // Node.js is there: fetched, or found after all. The time of the failure is kept: a
    // round that is in by then needs no second one.
    func nodeIsReady() {
        guard !collectionStopped else { return }
        collectorFailure = nil
        collectorUnreachable = false
        errorMessage = nil
        waitForFirstRound(since: collectorFailedAt ?? Date())
    }

    // The sidebar's switch. Off stops the collector and keeps the last
    // reading on screen; on starts it again, which is also how a collector
    // that stopped answering gets restarted.
    func setCollecting(_ on: Bool) {
        ResetFeed.shared.setPaused(!on)
        if ProcessInfo.processInfo.arguments.contains("--demo") {
            collectionStopped = !on
            return
        }
        if on {
            collectionStopped = false
            defaults.set(false, forKey: CollectorSwitch.stoppedKey)
            collectorFailure = nil
            collectorUnreachable = false
            errorMessage = nil
            try? FileManager.default.removeItem(at: CollectorSwitch.keptReadingURL)
            collectorSwitch?(true)
            waitForFirstRound(since: Date())
        } else {
            firstRound?.cancel()
            firstRound = nil
            readsAfterWake?.cancel()
            readsAfterWake = nil
            soonRead?.cancel()
            soonRead = nil
            circleBackground.stop()
            collectionStopped = true
            awaitingCollector = false
            defaults.set(true, forKey: CollectorSwitch.stoppedKey)
            collectorFailure = nil
            collectorUnreachable = false
            errorMessage = nil
            keepReading()
            collectorSwitch?(false)
        }
    }

    private func keepReading() {
        guard let lastPayload else { return }
        do {
            try writePrivateAtomically(lastPayload, to: CollectorSwitch.keptReadingURL)
        } catch {
            NSLog("Could not keep the last reading: %@", String(describing: error))
        }
    }

    private func loadKeptReading() {
        guard let data = try? Data(contentsOf: CollectorSwitch.keptReadingURL),
              let payload = try? JSONDecoder().decode(UsagePayload.self, from: data) else { return }
        lastPayload = data
        providers = payload.providers
        branding = payload.branding
        lastUpdated = parseISO8601(payload.generatedAt)
    }

    // The timer reads the collector's latest snapshot. `collect` asks the
    // collector to run a cycle first (the refresh button and connection
    // changes), which also retries sources that were waiting on a sign-in.
    func refresh(collect: Bool = false) async {
        await readSnapshot(collect ? .manual : .scheduled)
    }

    private func readSoonIfNeeded() {
        soonRead?.cancel()
        soonRead = CollectorRead.soon(after: providers).map { pause in
            Task { [weak self] in
                try? await Task.sleep(for: pause)
                guard !Task.isCancelled else { return }
                // The read replaces this task; it must not cancel itself.
                self?.soonRead = nil
                await self?.readSnapshot(.startupProgress)
            }
        }
    }

    private func readSnapshot(_ kind: CollectorRead) async {
        if ProcessInfo.processInfo.arguments.contains("--demo") { loadDemo(); return }
        guard !Task.isCancelled, !collectionStopped else { return }
        if kind.checksFeeds { ResetFeed.shared.refreshIfDue() }
        if readingSnapshot {
            guard kind == .manual else { return }
            // A requested collection must not be dropped behind a timer read.
            while readingSnapshot {
                do { try await Task.sleep(for: .milliseconds(100)) } catch { return }
                guard !collectionStopped else { return }
            }
        }
        readingSnapshot = true
        if kind != .startupProgress { isRefreshing = true }
        defer {
            readingSnapshot = false
            if kind != .startupProgress { isRefreshing = false }
        }

        do {
            let (data, response) = try await URLSession.shared.data(for: kind.request)
            // Collecting was switched off while this read was under way.
            guard !Task.isCancelled, !collectionStopped else { return }
            guard let httpResponse = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
            guard (200..<300).contains(httpResponse.statusCode) else {
                throw (try? JSONDecoder().decode(CollectorRefusal.self, from: data)) ?? URLError(.badServerResponse)
            }
            let payload = try JSONDecoder().decode(UsagePayload.self, from: data)
            collectorUnreachable = false
            collectorInitializing = payload.collectorInitializing
            // A collector that has just started has no round yet; keep the
            // last reading on screen until it does, without the word that it
            // was disconnected.
            guard payload.generatedAt != nil || lastUpdated == nil else {
                errorMessage = nil
                return
            }
            providers = payload.providers
            Task { await SourcesModel.shared.lookForClaudeLines() }
            readSoonIfNeeded()
            if kind.checksFeeds { ResetFeed.shared.refreshRecoveriesIfDue() }
            branding = payload.branding
            historyDays = payload.historyDays
            pollIntervalMs = payload.pollIntervalMs
            // The collector can publish a partial first cycle.
            lastUpdated = parseISO8601(payload.generatedAt)
            errorMessage = payload.collectorMessage.map(trCollectorMessage) ?? (payload.skippedProviderCount > 0
                ? tr("Skipped %d provider(s) with incompatible data", payload.skippedProviderCount)
                : nil)
            if payload.isComplete {
                lastPayload = data
                evaluateQuotaNotifications()
                evaluateResetAnnouncementNotifications()
                Task { await SourcesModel.shared.lookForUpdates() }
                SignInNotices.shared.look(at: providers, choices: DesktopPreferences.shared.choices)
            }
        } catch {
            // An optional progress check must not replace a good reading
            // with a disconnection warning. The minute timer checks again.
            if kind == .startupProgress { return }
            if collectionStopped || Task.isCancelled || error is CancellationError || (error as? URLError)?.code == .cancelled {
                return
            }
            // The collector boots alongside us and isn't listening yet for the
            // first several seconds. That's expected, not "disconnected", so
            // don't say so (or log it) until the startup wait is over.
            if awaitingCollector, (error as? URLError)?.code == .cannotConnectToHost { return }
            NSLog("Usage menu refresh failed: %@", String(describing: error))
            let kept = providers.isEmpty ? "" : tr("; showing last data")
            switch error {
            case is DecodingError:
                errorMessage = tr("Collector data format incompatible") + kept
            // It answered, with what stopped it: it is not disconnected.
            case let refusal as CollectorRefusal:
                collectorUnreachable = false
                errorMessage = tr("The collector reported a problem: %@", trCollectorMessage(refusal.message)) + kept
            default:
                collectorUnreachable = true
                errorMessage = tr("Local collector disconnected") + kept
            }
        }
    }

    func applyConnections() async {
        await refresh(collect: true)
        WidgetCenter.shared.reloadTimelines(ofKind: "AIUsageQuotaPools")
    }

    // The app's own window, brought forward by the app delegate, and the page
    // it is asked to turn to; the window takes the page once it has it.
    var showWindow: () -> Void = {}
    @Published var requestedPage: PanelPage?
    // Which of the settings, when that is the page.
    var requestedSection: SettingsSection?
    // The card whose sign-in steps the Sources page is asked to open.
    @Published var requestedSignIn: String?

    func openWindow(at page: PanelPage? = nil, section: SettingsSection? = nil, signIn card: String? = nil) {
        requestedSection = section
        requestedSignIn = card
        requestedPage = page
        showWindow()
    }

    // The web dashboard is a separate install (npm), so its address is offered
    // only while something answers there.
    @Published private(set) var webDashboardAnswers = false
    private let webDashboardURL = (Bundle.main.object(forInfoDictionaryKey: "UsageHubDashboardURL") as? String)
        .flatMap(URL.init(string:))

    func lookForWebDashboard() async {
        guard let webDashboardURL else { return }
        var request = URLRequest(url: webDashboardURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 2)
        request.httpMethod = "HEAD"
        guard let (_, response) = try? await URLSession.shared.data(for: request),
              let http = response as? HTTPURLResponse
        else {
            webDashboardAnswers = false
            return
        }
        webDashboardAnswers = (200..<400).contains(http.statusCode)
    }

    func openWebDashboard() {
        if let webDashboardURL { NSWorkspace.shared.open(webDashboardURL) }
    }

    func openMuseUsage() {
        NSWorkspace.shared.open(museEndpoint)
    }

    var launchAtLoginMessage: String? {
        if launchAtLoginNeedsApproval { return tr("Allow it in System Settings › General › Login Items") }
        return launchAtLoginFailed ? tr("Cannot change Login Items; run the app from Applications") : nil
    }

    func setLaunchAtLogin(_ enabled: Bool) {
        do {
            if enabled {
                try SMAppService.mainApp.register()
            } else {
                try SMAppService.mainApp.unregister()
            }
            launchAtLoginFailed = false
        } catch {
            NSLog("Could not change the login item: %@", String(describing: error))
            launchAtLoginFailed = true
        }
        refreshLaunchAtLoginStatus()
    }

    nonisolated static func isNotificationsNotAllowedError(_ error: Error) -> Bool {
        let nsError = error as NSError
        return nsError.domain == UNErrorDomain && nsError.code == UNError.Code.notificationsNotAllowed.rawValue
    }

    func openNotificationSettings() {
        let bundleID = Bundle.main.bundleIdentifier ?? "dev.aiusage.dashboard.menubar"
        let encoded = bundleID.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? bundleID
        let urls = [
            URL(string: "x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=\(encoded)"),
            URL(string: "x-apple.systempreferences:com.apple.Notifications-Settings.extension"),
        ].compactMap { $0 }
        for url in urls where NSWorkspace.shared.open(url) { return }
    }

    func setNotificationsEnabled(_ enabled: Bool) async {
        if !enabled {
            notificationsEnabled = false
            pendingNotificationEnableForQuota = false
            if !pendingNotificationEnableForResets {
                notificationMessage = nil
                notificationNeedsSystemSettings = false
            }
            pendingNotificationKeys.removeAll()
            defaults.set(false, forKey: PreferenceKey.notificationsEnabled)
            return
        }

        let center = UNUserNotificationCenter.current()
        let currentSettings = await center.notificationSettings()
        switch currentSettings.authorizationStatus {
        case .authorized, .provisional, .ephemeral:
            notificationsEnabled = true
            pendingNotificationEnableForQuota = false
            notificationMessage = nil
            notificationNeedsSystemSettings = false
            defaults.set(true, forKey: PreferenceKey.notificationsEnabled)
            evaluateQuotaNotifications()
            return
        case .denied:
            notificationsEnabled = false
            pendingNotificationEnableForQuota = true
            notificationNeedsSystemSettings = true
            defaults.set(false, forKey: PreferenceKey.notificationsEnabled)
            notificationMessage = tr("Allow notifications in System Settings")
            return
        case .notDetermined:
            break
        @unknown default:
            break
        }

        do {
            let granted = try await center.requestAuthorization(options: [.alert, .sound])
            notificationsEnabled = granted
            defaults.set(granted, forKey: PreferenceKey.notificationsEnabled)
            pendingNotificationEnableForQuota = !granted
            notificationNeedsSystemSettings = !granted
            notificationMessage = granted ? nil : tr("Allow notifications in System Settings")
            if granted {
                evaluateQuotaNotifications()
            }
        } catch {
            notificationsEnabled = false
            defaults.set(false, forKey: PreferenceKey.notificationsEnabled)
            if Self.isNotificationsNotAllowedError(error) {
                pendingNotificationEnableForQuota = true
                notificationNeedsSystemSettings = true
                notificationMessage = tr("Allow notifications in System Settings")
            } else {
                pendingNotificationEnableForQuota = false
                notificationNeedsSystemSettings = false
                notificationMessage = tr("Could not enable quota alerts")
            }
            NSLog("Usage menu notification authorization failed: %@", String(describing: error))
        }
    }

    // Enables or disables verified official reset announcement notifications
    // independently of quota alerts, requesting UNUserNotificationCenter permission on its own.
    func setResetAnnouncementNotificationsEnabled(_ enabled: Bool) async {
        let alerts = ResetAnnouncementAlertState.shared
        if !enabled {
            alerts.notifyEnabled = false
            pendingNotificationEnableForResets = false
            if !pendingNotificationEnableForQuota {
                notificationMessage = nil
                notificationNeedsSystemSettings = false
            }
            return
        }

        let center = UNUserNotificationCenter.current()
        let currentSettings = await center.notificationSettings()
        switch currentSettings.authorizationStatus {
        case .authorized, .provisional, .ephemeral:
            alerts.notifyEnabled = true
            pendingNotificationEnableForResets = false
            notificationMessage = nil
            notificationNeedsSystemSettings = false
            evaluateResetAnnouncementNotifications()
            return
        case .denied:
            alerts.notifyEnabled = false
            pendingNotificationEnableForResets = true
            notificationNeedsSystemSettings = true
            notificationMessage = tr("Allow notifications in System Settings")
            return
        case .notDetermined:
            break
        @unknown default:
            break
        }

        do {
            let granted = try await center.requestAuthorization(options: [.alert, .sound])
            alerts.notifyEnabled = granted
            pendingNotificationEnableForResets = !granted
            notificationNeedsSystemSettings = !granted
            notificationMessage = granted ? nil : tr("Allow notifications in System Settings")
            if granted {
                evaluateResetAnnouncementNotifications()
            }
        } catch {
            alerts.notifyEnabled = false
            if Self.isNotificationsNotAllowedError(error) {
                pendingNotificationEnableForResets = true
                notificationNeedsSystemSettings = true
                notificationMessage = tr("Allow notifications in System Settings")
            } else {
                pendingNotificationEnableForResets = false
                notificationNeedsSystemSettings = false
                notificationMessage = tr("Could not enable quota alerts")
            }
            NSLog("Reset announcement notification authorization failed: %@", String(describing: error))
        }
    }

    func refreshNotificationAuthorizationOnActivation() async {
        guard notificationNeedsSystemSettings
            || pendingNotificationEnableForQuota
            || pendingNotificationEnableForResets
            || defaults.bool(forKey: PreferenceKey.notificationsEnabled)
        else { return }
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        switch settings.authorizationStatus {
        case .authorized, .provisional, .ephemeral:
            let enableQuota = pendingNotificationEnableForQuota || defaults.bool(forKey: PreferenceKey.notificationsEnabled)
            let enableResets = pendingNotificationEnableForResets || ResetAnnouncementAlertState.shared.notifyEnabled
            pendingNotificationEnableForQuota = false
            pendingNotificationEnableForResets = false
            notificationMessage = nil
            notificationNeedsSystemSettings = false
            if enableQuota {
                notificationsEnabled = true
                defaults.set(true, forKey: PreferenceKey.notificationsEnabled)
                evaluateQuotaNotifications()
            }
            if enableResets {
                ResetAnnouncementAlertState.shared.notifyEnabled = true
                evaluateResetAnnouncementNotifications()
            }
        case .denied:
            notificationsEnabled = false
            notificationNeedsSystemSettings = true
            notificationMessage = tr("Allow notifications in System Settings")
            defaults.set(false, forKey: PreferenceKey.notificationsEnabled)
        case .notDetermined:
            if !notificationNeedsSystemSettings {
                notificationsEnabled = false
                defaults.set(false, forKey: PreferenceKey.notificationsEnabled)
            }
        @unknown default:
            break
        }
    }

    func setNotificationThreshold(_ threshold: Int) {
        guard notificationThresholdOptions.contains(threshold) else { return }
        notificationThreshold = threshold
        defaults.set(threshold, forKey: PreferenceKey.notificationThreshold)
        evaluateQuotaNotifications()
    }

    func setSignInNoticesEnabled(_ enabled: Bool) async {
        SignInNotices.shared.enabled = enabled
        if enabled, await !SignInNotices.mayNotify() {
            notificationNeedsSystemSettings = true
            notificationMessage = tr("Allow notifications in System Settings")
        } else if !pendingNotificationEnableForQuota, !pendingNotificationEnableForResets {
            notificationNeedsSystemSettings = false
            notificationMessage = nil
        }
    }

    // Read again when the app comes forward: the approval is given, or taken
    // back, in System Settings.
    func refreshLaunchAtLoginStatus() {
        let status = SMAppService.mainApp.status
        launchAtLoginEnabled = status == .enabled || status == .requiresApproval
        launchAtLoginNeedsApproval = status == .requiresApproval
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
            notificationNeedsSystemSettings = true
            notificationMessage = tr("Notifications are disabled in System Settings")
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
        let before = sentQuotaAlerts
        for provider in providers where provider.state == "ready" && !provider.lastObservation {
            for window in provider.windows where !window.isExpired() {
                guard let percent = window.usedPercent, percent.isFinite else { continue }
                let key = QuotaAlertLog.key(provider: provider.id, window: window.id, threshold: notificationThreshold)
                let reset = resetMoment(day: window.resetDate, time: window.resetsAt)
                guard sentQuotaAlerts.isDue(key, usedPercent: percent, threshold: Double(notificationThreshold), reset: reset),
                      pendingNotificationKeys.insert(key).inserted else { continue }
                deliverQuotaNotification(provider: provider, window: window, percent: percent, key: key, reset: reset)
            }
        }
        if sentQuotaAlerts != before { persistSentQuotaAlerts() }
    }

    private func deliverQuotaNotification(
        provider: UsageProvider,
        window: UsageWindow,
        percent: Double,
        key: String,
        reset: Date?
    ) {
        let content = UNMutableNotificationContent()
        let remainingNow = max(0, 100 - percent)
        let remainingThreshold = AlertThreshold.remaining(fromUsed: notificationThreshold)
        content.title = "\(provider.name) · \(tr("%@ left", formatPercent(remainingNow)))"
        var details = tr("%@ quota dropped to %@ remaining", trLimitName(window.label), formatPercent(Double(remainingThreshold)))
        if let pace = paceForWindow(window), pace.level > 0 {
            details += "; \(pace.summary)"
        }
        content.body = details
        content.sound = .default

        let request = UNNotificationRequest(
            identifier: "\(key):\(Int(reset?.timeIntervalSince1970 ?? 0))",
            content: content,
            trigger: nil
        )
        Task { @MainActor [weak self] in
            guard let self else { return }
            do {
                try await UNUserNotificationCenter.current().add(request)
                self.pendingNotificationKeys.remove(key)
                self.sentQuotaAlerts.noteSent(key, reset: reset)
                self.persistSentQuotaAlerts()
                self.notificationMessage = nil
            } catch {
                self.pendingNotificationKeys.remove(key)
                self.notificationMessage = tr("Quota alert failed to send; retrying on next refresh")
                NSLog(
                    "Usage menu notification failed: %@",
                    String(describing: error)
                )
            }
        }
    }

    private func evaluateResetAnnouncementNotifications() {
        guard !collectorInitializing, !collectionStopped, ResetFeed.shared.enabled else { return }
        let now = Date()
        ResetAnnouncementAlertState.shared.deliverPendingNotifications(
            from: ResetFeed.shared.currentNotices(at: now),
            providers: providers,
            feedEnabled: ResetFeed.shared.enabled,
            now: now
        )
    }

    private func persistSentQuotaAlerts() {
        defaults.set(sentQuotaAlerts.sent, forKey: PreferenceKey.sentQuotaAlerts)
    }
}

// Where the panel is shown: under the menu bar item, or as the dashboard window.
enum PanelStyle {
    case popover, window
}

// Which page the panel's on. `detail` carries the provider id. Pay-as-you-go,
// tokens and history are reached from the window's sidebar only; the popover has
// the overview, a plan's page and the settings.
enum PanelPage: Equatable {
    case overview
    case detail(String)
    case prepaid
    case tokens
    case history
    case resets
    case league
    case settings
    case onboarding
    case inspector
    case connect
}

// Every page of the app. The same view serves the menu bar popover, which is
// black like the notch panel, and the dashboard window, which is glass, can be
// resized and has the sidebar.
private struct MenuBarPanel: View {
    @ObservedObject var store: UsageStore
    let style: PanelStyle
    @ObservedObject private var preferences = DesktopPreferences.shared
    @ObservedObject private var cloudSync = CloudSyncClient.shared
    @ObservedObject private var costModel = CostAndExportModel.shared
    @ObservedObject private var resetFeed = ResetFeed.shared
    @ObservedObject private var resetAlerts = ResetAnnouncementAlertState.shared
    @ObservedObject private var signInNotices = SignInNotices.shared
    @ObservedObject private var sources = SourcesModel.shared
    @AppStorage("League.feature.enabled") private var leagueEnabled = false
    @AppStorage("sync.signInExpiredDismissed") private var signInExpiredDismissed = false
    @AppStorage(PrivacyNetworkMode.storageKey) private var onboardingModeRaw = ""
    @AppStorage(PrivacyNetworkMode.cloudSyncBannerDismissedKey) private var cloudSyncBannerDismissed = false
    @AppStorage(PrivacyNetworkMode.automaticStartKey) private var startedAutomatically = false
    @State private var leagueReport = LeagueReport()
    @State private var page: PanelPage
    @State private var showPrivacyModeSheet = false
    @State private var showOutboundInspectorSheet = false
    @AppStorage("showMenuBarItem") private var showMenuBar = false
    @AppStorage(NotchMode.notchedKey) private var notchModeNotchedRaw = ""
    @AppStorage(NotchMode.plainKey) private var notchModePlainRaw = ""
    @AppStorage(NotchMode.legacyKey) private var notchModeLegacy = false
    @AppStorage(CardSize.preferenceKey) private var cardSizeRaw = CardSize.large.rawValue
    @AppStorage(AppAppearance.preferenceKey) private var appAppearanceRaw = AppAppearance.standard.rawValue
    @AppStorage(GlassTint.preferenceKey) private var glassTint = GlassTint.standard
    @AppStorage(ResetCycle.preferenceKey) private var resetCycle = ResetCycle.standard
    @AppStorage(QuotaPace.preferenceKey) private var showQuotaPace = QuotaPace.standard
    @AppStorage(KeptOrder.cardsKey) private var cardOrder = ""
    @AppStorage(AppLanguage.preferenceKey) private var language = AppLanguage.system.rawValue
    @State private var showDisplayAdvanced = false
    @State private var railOffset: CGFloat = 0
    @State private var railMax: CGFloat = 0
    @State private var overviewScale: CGFloat = 1
    @State private var pointedCard: String?
    @State private var cardLanding: Landing?
    @State private var movingStack: String?
    // An open stack lies past the row, over the sidebar.
    @State private var stackSpills = false
    @State private var settingsSection: SettingsSection
    @State private var settingsWidth: CGFloat = 0
    @State private var windowWidth: CGFloat = 0
    @AppStorage("windowSidebarHidden") private var sidebarHidden = false
    @AppStorage(SidebarWidth.preferenceKey) private var storedSidebarWidth = SidebarWidth.fitted
    // While its edge is being dragged; stored once it is let go.
    @State private var draggedSidebarWidth: CGFloat?
    @State private var sidebarHeldOpen = false
    @AppStorage(HistoryRange.preferenceKey) private var historyRange = HistoryRange.week.rawValue
    @ObservedObject private var history = UsageHistory.shared
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private let popoverWidth: CGFloat = 640

    init(store: UsageStore, style: PanelStyle = .popover, opening page: PanelPage = .overview,
         section: SettingsSection = .general) {
        self.store = store
        self.style = style
        _page = State(initialValue: page == .tokens ? .overview : page)
        _settingsSection = State(initialValue: section)
    }

    // The popover hangs from the menu bar and leaves out what is hidden there;
    // the window has an overview of its own.
    private var place: CardPlace { style == .popover ? .menuBar : .overview }
    private var planStacks: [CardStackGroup] { cardStacks(store.cards(in: place), order: cardOrder) }
    private var planProviders: [UsageProvider] { planStacks.flatMap(\.cards) }
    private var prepaidProviders: [UsageProvider] { allPrepaid.filter { store.isShown($0, in: place) } }
    // Hidden or not, as the sidebar and the pages it leads to have them.
    private var allPlans: [UsageProvider] { cardStacks(store.cardProviders, order: cardOrder).flatMap(\.cards) }
    private var allPrepaid: [UsageProvider] { store.presentedProviders.filter(\.isPrepaid) }
    private var isDemo: Bool { ProcessInfo.processInfo.arguments.contains("--demo") }
    private var currentPrivacyMode: PrivacyNetworkMode {
        PrivacyNetworkMode(rawValue: onboardingModeRaw) ?? .localOnly
    }
    private var showingOnboarding: Bool {
        style == .window && (page == .onboarding || PrivacyNetworkMode.needsOnboarding(storedRaw: onboardingModeRaw, isDemo: isDemo))
    }
    private var showingInspectorPage: Bool {
        style == .window && page == .inspector
    }
    private var showingConnectPreview: Bool {
        style == .window && page == .connect
    }

    private var notchPanelEnabled: Bool {
        NotchMode.stored(notchModeNotchedRaw, notched: true, legacy: notchModeLegacy) != .off
            || NotchMode.stored(notchModePlainRaw, notched: false, legacy: notchModeLegacy) != .off
    }

    @AppStorage(NetworkConsent.vendorKey) private var vendorQueries = NetworkConsent.defaultVendorQueries
    @State private var policyIssue = false

    private func publishConsent(_ mode: PrivacyNetworkMode, vendors: Bool) -> Bool {
        guard !isDemo else { return false }
        do {
            try NetworkConsent(mode, vendors: vendors).save()
            policyIssue = false
            return true
        } catch {
            policyIssue = true
            return false
        }
    }

    private func applyPrivacyMode(_ mode: PrivacyNetworkMode) {
        guard publishConsent(mode, vendors: vendorQueries) else { return }
        SignInConsent.shared.forget()
        applyPrivacyNetworkMode(
            mode,
            setResetFeed: { ResetFeed.shared.setEnabled($0) },
            pauseCloudSyncIfConnected: {
                Task { await cloudSync.pause() }
            }
        )
        if mode == .localOnly { Updater.shared.stop() } else { Updater.shared.start() }
        Task { await store.refresh(collect: true) }
        onboardingModeRaw = mode.rawValue
        startedAutomatically = false
        leagueEnabled = mode.enablesLeague
        if !mode.enablesLeague {
            leagueReport = LeagueReport()
            if page == .league { page = .overview }
        }
        if mode == .cloudSync {
            cloudSyncBannerDismissed = false
        }
    }

    // In the window: the panel closes as soon as the browser comes forward.
    private func openSignIn() {
        cloudSync.signInRequested = true
        if style == .window { settingsSection = .sync; page = .settings }
        else { store.openWindow(at: .settings, section: .sync) }
    }

    private var isPlayedByScript: Bool {
        #if DEBUG
        DemoDriver.isRequested
        #else
        false
        #endif
    }
    // The window lists its pages down a sidebar, which can be hidden, dragged
    // wider and narrower, and reduced to a rail of icons.
    private var showsSidebar: Bool { style == .window && !sidebarHidden }
    private var sidebarWidth: CGFloat {
        draggedSidebarWidth ?? SidebarWidth.drawn(
            stored: storedSidebarWidth,
            fitting: WindowSidebar.fittingWidth(store: store, plans: allPlans, prepaid: allPrepaid),
            window: windowWidth, heldOpen: sidebarHeldOpen)
    }
    private var sidebarIsRail: Bool { sidebarWidth <= SidebarWidth.rail }

    private func dragSidebar(to x: CGFloat) {
        let width = SidebarWidth.dragged(to: x, in: windowWidth)
        let turns = (width == SidebarWidth.rail) != sidebarIsRail
        withAnimation(turns ? .easeOut(duration: 0.16) : nil) { draggedSidebarWidth = width }
    }

    private func dropSidebar() {
        guard let width = draggedSidebarWidth else { return }
        let narrow = windowWidth < SidebarWidth.narrowWindow
        if narrow { sidebarHeldOpen = width != SidebarWidth.rail }
        // A narrow window shows the rail anyway, so closing the sidebar there
        // says nothing about how wide it should be in a wide one.
        if !(narrow && width == SidebarWidth.rail) { storedSidebarWidth = Double(width) }
        draggedSidebarWidth = nil
    }

    private func fitSidebar() {
        withAnimation(.easeOut(duration: 0.16)) {
            storedSidebarWidth = SidebarWidth.fitted
            sidebarHeldOpen = windowWidth < SidebarWidth.narrowWindow
        }
    }

    // The plan whose page is open, while it still exists.
    private var detailProvider: UsageProvider? {
        guard case .detail(let id) = page else { return nil }
        return store.cardProviders.first { $0.id == id }
    }

    var body: some View {
        let content = Group {
            if showingOnboarding {
                OnboardingView(
                    initialSelection: PrivacyNetworkMode(rawValue: onboardingModeRaw) ?? .localAndFeeds,
                    isDemo: isDemo,
                    isReopening: false,
                    onComplete: { chosen in
                        applyPrivacyMode(chosen)
                        withAnimation(reduceMotion ? nil : .easeOut(duration: 0.22)) {
                            if page == .onboarding { page = .overview }
                        }
                    }
                )
            } else if showingInspectorPage {
                OutboundInspectorView(isDemo: isDemo, onClose: { page = .overview })
                    .padding(.top, 26)
            } else if showingConnectPreview {
                let dark = colorScheme == .dark
                let modalShape = RoundedRectangle(cornerRadius: 18, style: .continuous)
                ZStack {
                    // Subtle ambient Liquid Glass backdrop framing the floating sign-in modal.
                    LinearGradient(
                        colors: dark
                            ? [Color(red: 0.045, green: 0.055, blue: 0.080), Color(red: 0.025, green: 0.032, blue: 0.050)]
                            : [Color(red: 0.915, green: 0.928, blue: 0.955), Color(red: 0.955, green: 0.960, blue: 0.975)],
                        startPoint: .topLeading,
                        endPoint: .bottomTrailing
                    )
                    .opacity(0.72)

                    RadialGradient(
                        colors: [
                            Color(red: 0.96, green: 0.60, blue: 0.10).opacity(dark ? 0.10 : 0.08),
                            Color.clear,
                        ],
                        center: UnitPoint(x: 0.35, y: 0.22),
                        startRadius: 20,
                        endRadius: 340
                    )

                    CloudSyncConnectSheet(client: cloudSync, isDemo: true, mode: .cloudSync, onClose: { page = .overview })
                        .clipShape(modalShape)
                        .overlay(
                            modalShape.strokeBorder(
                                LinearGradient(
                                    colors: [
                                        Color.white.opacity(dark ? 0.22 : 0.85),
                                        Color.white.opacity(dark ? 0.07 : 0.35),
                                    ],
                                    startPoint: .top,
                                    endPoint: .bottom
                                ),
                                lineWidth: 1
                            )
                        )
                        .shadow(color: Color.black.opacity(dark ? 0.56 : 0.14), radius: 28, y: 14)
                        .shadow(color: Color.black.opacity(dark ? 0.30 : 0.06), radius: 5, y: 2)
                        .padding(.horizontal, 28)
                        .padding(.vertical, 36)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                HStack(alignment: .top, spacing: 0) {
                    if showsSidebar {
                        WindowSidebar(store: store, page: $page, section: $settingsSection,
                                      plans: allPlans, prepaid: allPrepaid, width: sidebarWidth,
                                      dragEdge: dragSidebar, dropEdge: dropSidebar, fitEdge: fitSidebar)
                            // Its edge is taken hold of from the page's side as well.
                            .zIndex(1)
                    }
                    VStack(spacing: 0) {
                        header
                        switch page {
                        case .overview, .tokens, .onboarding, .inspector, .connect:
                            overview
                        case .detail:
                            if let provider = detailProvider {
                                paged {
                                    PlanDetail(store: store, provider: provider, merged: store.mergedSources(into: provider.id),
                                               alertAtUsed: Double(store.notificationThreshold), extended: style == .window,
                                               costModel: costModel,
                                               openSources: { settingsSection = .sources; page = .settings })
                                }
                            } else {
                                overview
                            }
                        case .prepaid:
                            if allPrepaid.isEmpty { overview } else { paged { PrepaidPage(providers: allPrepaid) } }
                        case .league:
                            if leagueEnabled && !isDemo {
                                LeaguePage(report: $leagueReport, initialTab: "tracker", background: store.circleBackground)
                            } else { overview }
                        case .resets:
                            // Measure the viewport, not the minimum width of the two-column
                            // content. Otherwise a narrow resize can lock in the wide layout.
                            GeometryReader { viewport in
                                ScrollView {
                                    ResetCalendarPage(
                                        store: store,
                                        wide: viewport.size.width >= 865,
                                        openSyncSettings: {
                                            settingsSection = .sync
                                            page = .settings
                                        }
                                    )
                                    .padding(14).frame(width: viewport.size.width)
                                }
                            }.frame(height: style == .popover ? 460 : nil)
                        case .history:
                            paged { historyPage }
                        case .settings:
                            // A demo keeps its hands off the Mac's settings. A script may
                            // still work Display, which holds nothing but this app's own
                            // preferences; the script puts those back when it ends.
                            paged { settings.disabled(isDemo && !(isPlayedByScript && settingsSection == .display)) }
                        }
                    }
                    .zIndex(stackSpills ? 2 : 0)
                }
            }
        }
        .onGeometryChange(for: CGFloat.self, of: \.size.width) { width in
            windowWidth = width
            if width >= SidebarWidth.narrowWindow { sidebarHeldOpen = false }
        }
        .sheet(isPresented: $showPrivacyModeSheet) {
            OnboardingView(
                initialSelection: currentPrivacyMode,
                isDemo: isDemo,
                isReopening: true,
                onComplete: { chosen in
                    applyPrivacyMode(chosen)
                    showPrivacyModeSheet = false
                },
                onCancel: { showPrivacyModeSheet = false }
            )
            .frame(minWidth: 820, idealWidth: 920, minHeight: 540, idealHeight: 600)
            .environment(\.locale, AppLanguage.current.locale)
            .environment(\.layoutDirection, AppLanguage.current.layoutDirection)
        }
        .sheet(isPresented: $showOutboundInspectorSheet) {
            OutboundInspectorView(isDemo: isDemo)
                .environment(\.locale, AppLanguage.current.locale)
                .environment(\.layoutDirection, AppLanguage.current.layoutDirection)
        }
        // Every word is read again in a newly chosen language, and the page
        // is laid out again in its direction; the open page stays.
        .environment(\.layoutDirection, AppLanguage.current.layoutDirection)
        .environment(\.locale, AppLanguage.current.locale)
        .id(language)
        .onChange(of: store.requestedPage, initial: true) {
            guard style == .window, let requested = store.requestedPage else { return }
            if let section = store.requestedSection { settingsSection = section }
            page = requested == .tokens ? .overview : requested
            store.requestedPage = nil
            store.requestedSection = nil
        }
        // A history read that failed is tried again with the collector's next
        // round, which is also what Refresh brings.
        .onChange(of: store.lastUpdated) {
            if style == .window {
                Task { await costModel.refreshAll() }
            }
            guard style == .window, history.failed, let range = history.range else { return }
            Task { await history.load(range, demo: store.providers) }
        }

        switch style {
        case .popover:
            // The whole panel is black, in light mode too; the cards are
            // panes of glass on it.
            content
                .frame(width: popoverWidth)
                .background(Color.black)
                .environment(\.colorScheme, .dark)
        case .window:
            content
                .frame(minWidth: 520, maxWidth: .infinity, minHeight: 420, maxHeight: .infinity, alignment: .top)
                // The material alone is a flat grey; a veil over it keeps the
                // window deep at night and bright by day, as the cards expect.
                .background(colorScheme == .dark ? Color(red: 0.06, green: 0.06, blue: 0.08).opacity(0.55) : Color.white.opacity(0.48))
                .background(WindowGlass())
                .environment(\.panelSurface, .glass)
                // The content runs under the transparent title bar.
                .ignoresSafeArea(.container, edges: .top)
                .modifier(RenameDialog(store: store))
                .onAppear {
                    if !isDemo { Updater.shared.checkOnActivation() }
                }
        }
    }

    // A page that scrolls. The popover has no height of its own to give it.
    private func paged<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        ScrollView { content().padding(14) }
            .frame(height: style == .popover ? 460 : nil)
    }

    private var title: String {
        switch page {
        // The sidebar has the name above it already.
        case .overview, .tokens: return showsSidebar && sidebarWidth > SidebarWidth.rail ? tr("Overview") : store.displayMark
        case .detail: return detailProvider?.cardTitle ?? store.displayMark
        case .prepaid: return tr("Pay-as-you-go")
        case .league: return "BurnBoard"
        case .resets: return "NextReset"
        case .history: return tr("History")
        case .onboarding: return tr("Privacy & network mode")
        case .inspector: return tr("Outbound Data Inspector")
        case .connect: return tr("Sign in to BurnRings")
        // In the window the sidebar names the section; the popover says where it is.
        case .settings: return showsSidebar ? settingsSection.title : tr("Settings")
        }
    }

    private var subtitle: String {
        switch page {
        case .detail: return detailProvider.map { $0.plan ?? tr($0.isCloudCard ? "Cloud Sync" : "Usage") } ?? statusText
        case .prepaid: return allPrepaid.map(\.cardTitle).joined(separator: ", ")
        case .league: return tr("Token usage")
        case .resets: return tr("Account times and public announcements")
        case .history: return tr("What was left of each limit")
        case .settings where showsSidebar: return tr("Settings")
        default: return statusText
        }
    }

    // Only the collector's status is a warning; a page's own subtitle, such
    // as a plan's name, keeps its colour whatever the collector does.
    private var subtitleWarns: Bool {
        subtitle == statusText
            && store.nodeSetup?.isWorking != true
            && (store.errorMessage != nil || store.activeCollectorFailure != nil || store.collectorIsStalled)
    }

    // Room on the left for the window's close, minimize and zoom buttons,
    // where the sidebar doesn't already leave it. In Arabic the sidebar is on
    // the right and never does.
    private var titleBarInset: CGFloat {
        guard style == .window else { return 0 }
        guard showsSidebar, AppLanguage.current.layoutDirection == .leftToRight else { return 64 }
        return sidebarIsRail ? 14 : 0
    }

    private var header: some View {
        HStack(spacing: 11) {
            if style == .window {
                Button { withAnimation(.easeOut(duration: 0.18)) { sidebarHidden.toggle() } } label: {
                    Image(systemName: "sidebar.leading")
                        .frame(width: 28, height: 28)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.borderless)
                .foregroundStyle(.secondary)
                .help(tr(sidebarHidden ? "Show the sidebar" : "Hide the sidebar"))
                .accessibilityLabel(tr(sidebarHidden ? "Show the sidebar" : "Hide the sidebar"))
            }
            if showsBackButton {
                Button { page = .overview } label: {
                    Label(tr("Overview"), systemImage: "chevron.backward").labelStyle(.titleAndIcon)
                        .font(.system(size: 12))
                        .padding(.horizontal, 8).frame(height: 28)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.borderless)
                .keyboardShortcut(.cancelAction)
                .help(tr("Back to every plan"))
            }
            VStack(alignment: .leading, spacing: 2) {
                // The installation's mark, or its name where none is set.
                Text(title)
                    .font(.system(size: 13, weight: .semibold, design: page == .overview && title == store.branding?.mark ? .monospaced : .default))
                Text(subtitle)
                    .font(.system(size: 10))
                    .foregroundStyle(subtitleWarns ? Color.orange : Color.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if style == .window, page != .overview, let provider = detailProvider {
                Button { store.renaming = Renaming(provider) } label: {
                    Image(systemName: "pencil").frame(width: 24, height: 24).contentShape(Rectangle())
                }
                .buttonStyle(.borderless)
                .foregroundStyle(.secondary)
                .help(tr("Rename %@", provider.cardTitle))
                .accessibilityLabel(tr("Rename %@", provider.cardTitle))
            }

            Spacer()

            if page == .overview {
                RailArrows(offset: $railOffset, maxOffset: railMax, scale: overviewScale)
            }

            if page == .overview {
                ResetShortcut(
                    showIcon: !showsSidebar,
                    providers: store.providers,
                    openSettings: {
                        settingsSection = .general
                        page = .settings
                    },
                    open: { page = .resets }
                )
            }
            Button {
                Task { await store.refresh(collect: true) }
            } label: {
                Image(systemName: "arrow.clockwise")
                    .frame(width: 28, height: 28)
                    .contentShape(Rectangle())
                    .rotationEffect(.degrees(store.isRefreshing && !reduceMotion ? 360 : 0))
                    .animation(
                        reduceMotion
                            ? nil
                            : (store.isRefreshing
                                ? .linear(duration: 0.8).repeatForever(autoreverses: false)
                                : .default),
                        value: store.isRefreshing
                    )
            }
            .buttonStyle(.borderless)
            // Nothing reads while collecting is switched off.
            .disabled(store.isRefreshing || store.collectionStopped)
            .help(store.collectionStopped ? tr("Collection stopped") : tr("Refresh"))

            if !showsSidebar {
                Button { page = page == .settings ? .overview : .settings } label: {
                    Image(systemName: "gearshape")
                        .frame(width: 28, height: 28)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.borderless)
                .foregroundStyle(page == .settings ? Color.primary : Color.secondary)
                .help(tr("Settings"))
                .accessibilityLabel(tr("Settings"))
                .accessibilityAddTraits(page == .settings ? .isSelected : [])
            }
        }
        .padding(14)
        // The window's content runs under its title bar; keep clear of the
        // close, minimize and zoom buttons. They stay on the left in Arabic,
        // where the header's leading edge is on the right.
        .padding(AppLanguage.current.layoutDirection == .rightToLeft ? .trailing : .leading, titleBarInset)
    }

    // The way back to every plan, from a page under it. In the window the
    // sidebar is the way between the other pages.
    private var showsBackButton: Bool {
        switch page {
        case .overview, .tokens, .onboarding, .inspector, .connect: return false
        case .detail: return detailProvider != nil
        case .prepaid: return !showsSidebar || style == .window
        case .settings: return !showsSidebar
        case .history, .resets, .league: return !showsSidebar
        }
    }

    private var statusText: String {
        if store.collectionStopped { return CollectorHealth(store: store).long }
        if isDemo { return tr("Offline demo · synthetic data") }
        if let collectorFailure = store.activeCollectorFailure {
            return collectorFailure
        }
        if let errorMessage = store.errorMessage { return errorMessage }
        // This is the time of the collector's last cycle, not of any reading;
        // a card says how old its own is once that matters.
        // With its settings unreadable the collector never finishes a round.
        guard let lastUpdated = store.lastUpdated else { return preferences.issue ?? tr("Collector is starting…") }
        if store.collectorIsStalled {
            return tr("Collector stalled · last cycle %@", shortDateTime(lastUpdated))
        }
        return tr("Collector running")
    }

    private var allHidden: some View {
        Text(CardPlace.allHiddenText)
            .font(.system(size: 12)).foregroundStyle(.secondary).multilineTextAlignment(.center)
            .frame(maxWidth: .infinity, minHeight: 120)
    }

    @ViewBuilder private var overview: some View {
        if store.providers.isEmpty || (store.nodeSetup?.comesBeforeCards == true && !store.collectionStopped) {
            // The window centers it in the room under the header.
            emptyState
                .frame(maxWidth: .infinity, minHeight: 220, maxHeight: style == .window ? .infinity : nil)
        } else if style == .popover {
            VStack(spacing: 14) {
                if !planProviders.isEmpty {
                    CardRail(count: planStacks.count, headroom: StackFront.headroom,
                             offset: $railOffset, maxOffset: $railMax) { cards(scale: 1) }
                } else if prepaidProviders.isEmpty {
                    allHidden
                }
                if !prepaidProviders.isEmpty { PrepaidBalanceStrip(providers: prepaidProviders) }
            }
            .padding(.horizontal, 14)
            .padding(.bottom, 14)
            Divider()
            shortcuts
        } else {
            // In the window the cards slide sideways and the page scrolls up
            // and down, each by the way the fingers move.
            GeometryReader { viewport in
                let count = planStacks.count
                let scale = fittedRailScale(cards: count, available: viewport.size.width - 28)
                let handRoom = HandLayout.headroom
                // The page goes on under the sidebar: a scroll view draws nothing
                // past its bounds, and gets no pointer there.
                let under = showsSidebar ? sidebarWidth : 0
                ScrollView {
                    VStack(alignment: .leading, spacing: 14) {
                        OverviewStatusStrip(store: store, plans: planProviders, prepaid: prepaidProviders)
                        if resetFeed.enabled, !store.collectionStopped,
                           let officialReset = resetAlerts.bannerNotice(
                               from: resetFeed.currentNotices(at: Date()),
                               providers: store.providers,
                               now: Date()
                           ) {
                            OverviewResetAnnouncementBanner(
                                notice: officialReset,
                                providers: store.providers,
                                now: Date(),
                                openResetCalendar: {
                                    resetAlerts.markSeen([officialReset])
                                    page = .resets
                                },
                                dismiss: {
                                    resetAlerts.dismissBanner(id: officialReset.id)
                                }
                            )
                        }
                        if AutomaticStartBanner.isDue(
                            started: startedAutomatically, mode: currentPrivacyMode, asksVendors: vendorQueries,
                            signedIn: cloudSync.status.connected, sources: store.providers
                        ) {
                            AutomaticStartBanner(
                                addsClaudeLine: sources.showsClaudeNote,
                                openSettings: { showPrivacyModeSheet = true },
                                openSources: {
                                    settingsSection = .sources
                                    page = .settings
                                },
                                dismiss: {
                                    startedAutomatically = false
                                    sources.dismissClaudeNote()
                                }
                            )
                        } else if sources.showsClaudeNote {
                            ClaudeLineBanner(dismiss: sources.dismissClaudeNote)
                        }
                        if !isDemo, currentPrivacyMode == .cloudSync, cloudSync.hasLoadedStatus, !cloudSync.status.connected, !cloudSync.status.signInExpired, !cloudSyncBannerDismissed {
                            CloudSyncWelcomeBanner(
                                openSettings: openSignIn,
                                openInspector: {
                                    showOutboundInspectorSheet = true
                                },
                                dismissBanner: {
                                    cloudSyncBannerDismissed = true
                                }
                            )
                        }
                        if currentPrivacyMode == .cloudSync, cloudSync.status.signInExpired, !signInExpiredDismissed {
                            SignInExpiredBanner(signedOut: cloudSync.status.signedOut, signIn: openSignIn, dismiss: { signInExpiredDismissed = true })
                        }
                        if count > 0 {
                            CardRail(count: count, scale: scale, headroom: handRoom * scale, footroom: handRoom * scale,
                                     moving: $movingStack, beside: stackSpills ? under + 14 : 0, sidewaysOnly: true,
                                     offset: $railOffset, maxOffset: $railMax) { cards(scale: scale, beside: under + 14) }
                                .onChange(of: scale, initial: true) { overviewScale = scale }
                                .zIndex(1)
                        } else if prepaidProviders.isEmpty {
                            allHidden
                        }
                        if !prepaidProviders.isEmpty { PrepaidBalanceStrip(providers: prepaidProviders) }
                        if let snapshot = costModel.cost {
                            OverviewValueStrip(
                                snapshot: snapshot,
                                costModel: costModel,
                                plans: allPlans,
                                mergedFor: { store.mergedSources(into: $0) }
                            )
                        }
                    }
                    // Once per ended session: the next sign-in clears it.
                    .onChange(of: cloudSync.status.connected, initial: true) {
                        if cloudSync.status.connected { signInExpiredDismissed = false }
                    }
                    // The total of all devices comes with the cost summary.
                    .onChange(of: cloudSync.status.shared) { Task { await costModel.refreshCost() } }
                    .onChange(of: store.lastUpdated) { Task { await costModel.refreshCost() } }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 14)
                    .padding(.bottom, 14)
                    .padding(.leading, under)
                }
                .padding(.leading, -under)
                .task {
                    await costModel.refreshAll()
                }
                .task(id: currentPrivacyMode == .cloudSync && !store.collectionStopped) {
                    // At launch the collector may not listen yet.
                    while !isDemo, currentPrivacyMode == .cloudSync, !store.collectionStopped, !cloudSync.hasLoadedStatus, !Task.isCancelled {
                        await cloudSync.refreshStatus()
                        if !cloudSync.hasLoadedStatus { try? await Task.sleep(for: .seconds(2)) }
                    }
                }
            }
        }
    }

    // Each visible stack can be dragged as a unit.
    private func cards(scale: CGFloat, beside: CGFloat = 0) -> some View {
        let stacks = planStacks
        return ForEach(stacks) { group in
            CardStack(group: group, motion: style == .window ? .draw : .fan, scale: scale, moving: $movingStack,
                      beside: beside, spills: $stackSpills, openFront: { openFront(of: group) }) { provider in
                GaugeCard(
                    provider: provider,
                    merged: store.mergedSources(into: provider.id),
                    alertAtUsed: Double(store.notificationThreshold),
                    // While the note above says it all, the card has no second button.
                    offersKeepCurrent: style == .popover || !sources.showsClaudeNote,
                    openDetails: { page = .detail(provider.id) }
                )
                .cardScaled(scale)
                .contextMenu { if style == .window { AccountMenu(store: store, provider: provider) } }
            }
            .modifier(CardMove(id: group.id, order: stacks.map(\.id), scale: scale, pointed: $pointedCard,
                               landing: $cardLanding, moving: $movingStack, open: { openFront(of: group) }) {
                cardOrder = keptOrder(ofStacks: $0, in: stacks, stored: cardOrder)
            })
            .modifier(StaysInRow(hides: stackSpills && movingStack != group.id))
        }
    }

    private func openFront(of group: CardStackGroup) {
        if let provider = StackFront.card(in: group) { page = .detail(provider.id) }
    }

    @ViewBuilder private var emptyState: some View {
        if let setup = store.nodeSetup, !store.collectionStopped {
            NodeSetupView(setup: setup, why: (store.collectorFailure ?? .nodeMissing(newest: nil)).message, start: store.startNodeDownload)
        } else {
            nothingToShow
        }
    }

    private var nothingToShow: some View {
        VStack(spacing: 9) {
            Image(systemName: "antenna.radiowaves.left.and.right.slash")
                .font(.system(size: 24))
                .foregroundStyle(.secondary)
            Text(tr("No providers to show yet"))
                .font(.system(size: 12, weight: .medium))
            Text(
                store.collectionStopped ? tr("Collection stopped")
                    : store.activeCollectorFailure
                    ?? store.errorMessage
                    ?? (store.lastUpdated == nil
                        ? preferences.issue ?? tr("Waiting for the collector’s first reading…")
                        : nothingToShowHint(preferences.choices.sources,
                                            asksVendors: vendorQueries && currentPrivacyMode != .localOnly))
            )
                .font(.system(size: 10))
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
            if !store.collectionStopped, store.lastUpdated != nil {
                HStack {
                    Button(tr("Sources")) {
                        if style == .window { settingsSection = .sources; page = .settings }
                        else { store.openWindow(at: .settings, section: .sources) }
                    }
                    Button(tr("Sync & Privacy")) {
                        if style == .window { settingsSection = .sync; page = .settings }
                        else { store.openWindow(at: .settings, section: .sync) }
                    }
                }
                .controlSize(.small)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 34)
    }

    // Under the popover's cards: the ways out of it.
    private var shortcuts: some View {
        HStack {
            UsageAppShortcuts()
            if store.providers.contains(where: { $0.id == "muse" && $0.sourceKind == "manual" }) {
                Button(tr("Update Muse")) { store.openMuseUsage() }
                    .buttonStyle(.borderless)
            }
            Spacer()
            if store.webDashboardAnswers {
                Button(tr("Web dashboard")) { store.openWebDashboard() }
                    .buttonStyle(.borderless)
                    .foregroundStyle(.secondary)
            }
            Button(tr("Open Dashboard")) { store.openWindow() }
                .buttonStyle(.borderless)
            Button(tr("Quit")) { NSApplication.shared.terminate(nil) }
                .buttonStyle(.borderless)
                .foregroundStyle(.secondary)
        }
        .font(.system(size: 11))
        .padding(12)
        .disabled(isDemo)
        .task { if !isDemo { await store.lookForWebDashboard() } }
    }

    // The settings in groups, one group at a time, as in System Settings.
    // In the window the groups are in its sidebar. Elsewhere (the menu bar
    // popover, or the window with its sidebar hidden) they are listed down
    // one side of the page, or as a row of tabs above it where that does
    // not fit.
    private var settings: some View {
        let sections = SettingsSection.allCases
        let shown = settingsSection
        let sideBySide = settingsWidth == 0 ? style == .window : settingsWidth >= SettingsSection.sideBySideWidth
        return Group {
            if showsSidebar {
                // Rows this wide are hard to follow; the sources take more.
                settingsPane(shown, titled: false)
                    .frame(maxWidth: shown == .sources ? 900 : 720, alignment: .leading)
            } else if sideBySide {
                HStack(alignment: .top, spacing: 18) {
                    SettingsSectionList(sections: sections, chosen: $settingsSection)
                        .frame(width: 196)
                    settingsPane(shown, titled: true)
                }
            } else {
                VStack(alignment: .leading, spacing: 12) {
                    // Every tab named where they fit; otherwise only the chosen one.
                    ViewThatFits(in: .horizontal) {
                        SettingsSectionList(sections: sections, chosen: $settingsSection, look: .tabs)
                        SettingsSectionList(sections: sections, chosen: $settingsSection, look: .iconTabs)
                    }
                    settingsPane(shown, titled: true)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .onGeometryChange(for: CGFloat.self, of: \.size.width) { settingsWidth = $0 }
    }

    // One section: its title, where the page has none, and its groups.
    private func settingsPane(_ section: SettingsSection, titled: Bool) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            if titled { Text(section.title).font(.system(size: 17, weight: .semibold)) }
            settingsGroups(section)
        }
        .toggleStyle(.switch)
        .controlSize(.small)
        .labelsHidden()
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    // What goes in each section. Kept here rather than in SettingsPage.swift
    // because the rows bind straight to this view's @AppStorage and store.
    @ViewBuilder private func settingsGroups(_ section: SettingsSection) -> some View {
        switch section {
        case .general:
            SettingsGroup(tr("Basics")) {
                SettingsRow(tr("Launch at login")) {
                    Toggle(tr("Launch at login"), isOn: Binding(
                        get: { store.launchAtLoginEnabled },
                        set: { store.setLaunchAtLogin($0) }
                    ))
                }
                if let message = store.launchAtLoginMessage { SettingsIssue(message) }
                SettingsRow(tr("Language")) { LanguageMenu(selection: $language) }
            }
            SettingsGroup(tr("Alerts & Notifications")) {
                SettingsRow(tr("Alert when remaining drops to")) {
                    AlertThresholdStepper(
                        value: AlertThreshold.remaining(fromUsed: store.notificationThreshold),
                        options: AlertThreshold.remainingOptions,
                        set: { remaining in
                            store.setNotificationThreshold(AlertThreshold.used(fromRemaining: remaining))
                        }
                    )
                }
                SettingsRow(tr("Notify when a limit is nearly used")) {
                    Toggle(tr("Quota alerts"), isOn: Binding(
                        get: { store.notificationsEnabled },
                        set: { enabled in Task { await store.setNotificationsEnabled(enabled) } }
                    ))
                }
                SettingsRow(tr("Notify when a sign-in runs out")) {
                    Toggle(tr("Notify when a sign-in runs out"), isOn: Binding(
                        get: { signInNotices.enabled },
                        set: { enabled in Task { await store.setSignInNoticesEnabled(enabled) } }
                    ))
                }
                Divider().opacity(0.45).padding(.vertical, 2)
                SettingsRow(tr("Notify on official reset announcements")) {
                    Toggle(tr("Notify on official reset announcements"), isOn: Binding(
                        get: { resetAlerts.notifyEnabled },
                        set: { enabled in Task { await store.setResetAnnouncementNotificationsEnabled(enabled) } }
                    ))
                }
                Text(resetFeed.enabled
                    ? tr("Only for your connected plans when a verified vendor post gives a reset deadline (≥ 80% confidence). Sent once per round.")
                    : tr("Requires Reset news and forecasts to be on in Sync & Privacy."))
                    .font(.system(size: 11)).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                if let message = store.notificationMessage {
                    HStack(alignment: .center, spacing: 8) {
                        SettingsIssue(message)
                        if store.notificationNeedsSystemSettings {
                            Button(tr("Open Notification Settings")) {
                                store.openNotificationSettings()
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                        }
                    }
                }
            }
            SettingsGroup(tr("Updates")) {
                if currentPrivacyMode == .localOnly {
                    Button(tr("Manage in Sync & Privacy")) { settingsSection = .sync }
                } else {
                    UpdateSettings()
                }
            }
            AboutLine(store: store)

        case .display:
            SettingsGroup(tr("Appearance")) {
                SettingsRow(tr("Theme")) {
                    ChoiceStrip(
                        options: AppAppearance.allCases,
                        selected: AppAppearance(rawValue: appAppearanceRaw) ?? .standard,
                        title: \.title,
                        help: \.help,
                        choose: { choice in
                            appAppearanceRaw = choice.rawValue
                            if !ProcessInfo.processInfo.arguments.contains("--demo") {
                                choice.apply()
                            }
                        }
                    )
                }
                SettingsRow(tr("Show time markers on quota rings")) {
                    Toggle(tr("Show time markers on quota rings"), isOn: $showQuotaPace)
                }
                Text(tr("Each dot shows how much quota would remain at an even pace. Hover over a ring to see the difference."))
                    .font(.system(size: 11)).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            SettingsGroup(tr("Menu Bar & Notch")) {
                SettingsRow(tr("Menu bar icons")) {
                    Toggle(tr("Menu bar"), isOn: $showMenuBar)
                        .help(tr("Each plan's mark and what is left, in the menu bar beside the notch; click it for every card."))
                }
                Text(tr("When off, the Dock icon stays visible so you can reopen the dashboard."))
                    .font(.system(size: 11)).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                Divider().opacity(0.45).padding(.vertical, 2)
                NotchModeRow(notched: true)
                NotchModeRow(notched: false)
                if notchPanelEnabled {
                    SettingsRow(tr("Notch card size")) { CardSizeChooser(selection: $cardSizeRaw) }
                }
            }
            if !store.cardProviders.isEmpty {
                SettingsGroup(tr("Card order")) {
                    CardOrderList(store: store)
                    Text(tr("Drag accounts apart to show separate cards. Keep them together to stack them. Names stay on this Mac."))
                        .font(.system(size: 11)).foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            SettingsGroup {
                DisclosureGroup(isExpanded: $showDisplayAdvanced) {
                    VStack(alignment: .leading, spacing: 8) {
                        SettingsRow(tr("Card glass tint")) {
                            ChoiceStrip(
                                options: GlassTintPreset.allCases,
                                selected: GlassTintPreset.closest(to: glassTint),
                                title: \.title,
                                help: \.help,
                                choose: { glassTint = $0.value }
                            )
                        }
                        SettingsRow(tr("Cycle reset bar")) {
                            Toggle(tr("Cycle reset bar"), isOn: Binding(
                                get: { resetCycle > 0 },
                                set: { resetCycle = $0 ? ResetCycle.standard : 0 }
                            ))
                            .help(tr("Automatically rotate the reset bar across limits every 5 seconds."))
                        }
                        SettingsRow(tr("Desktop widget readings")) {
                            Toggle(tr("Widget updates"), isOn: Binding(
                                get: { preferences.choices.widgetEnabled },
                                set: { flag in preferences.save { $0.widgetEnabled = flag } }
                            ))
                            .help(tr("The widget is added from the desktop: right-click it, choose Edit Widgets and look for BurnRings. Turned off, a widget already there hides its readings."))
                        }
                    }
                    .padding(.top, 2)
                } label: {
                    Text(tr("Advanced"))
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(.secondary)
                }
                .disclosureGroupStyle(WholeLineDisclosure())
            }

        case .sync:
            VStack(alignment: .leading, spacing: 10) {
                SettingsGroup(tr("Network mode")) {
                    PrivacyNetworkModeSettingsView(
                        mode: currentPrivacyMode,
                        isDemo: isDemo,
                        onSelectMode: applyPrivacyMode,
                        openCompareModes: { showPrivacyModeSheet = true },
                        openInspector: { showOutboundInspectorSheet = true }
                    )
                }
                if policyIssue { SettingsIssue(tr("Could not save the private connection settings.")) }
                if currentPrivacyMode != .localOnly {
                    SettingsGroup(tr("Online features")) {
                        SettingsRow(tr("Allow provider queries")) {
                            Toggle(tr("Allow provider queries"), isOn: Binding(
                                get: { vendorQueries },
                                set: { value in
                                    guard publishConsent(currentPrivacyMode, vendors: value) else { return }
                                    vendorQueries = value
                                    Task { await store.refresh(collect: true) }
                                }
                            )).disabled(isDemo)
                        }
                        Text(tr("Automatic sources prefer recent local readings. If needed, they can ask the provider or its CLI. Passive sources stay local. Newer versions of your command lines are looked up once a day."))
                            .font(.system(size: 11)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                        ResetFeedToggle(stopped: store.collectionStopped)
                        Divider().opacity(0.45).padding(.vertical, 2)
                        SettingsRow(tr("Show BurnBoard in sidebar")) {
                            Toggle(tr("Show BurnBoard in sidebar"), isOn: $leagueEnabled)
                                .onChange(of: leagueEnabled) {
                                    if !leagueEnabled {
                                        leagueReport = LeagueReport()
                                        if page == .league { page = .overview }
                                    }
                                }
                        }
                        Text(tr("Open BurnBoard to load the selected logs. Only accounts that join a ranking share scores."))
                            .font(.system(size: 11)).foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                SettingsGroup(tr("Cloud Sync & Multi-Device")) {
                    CloudSyncSettingsView(client: cloudSync, mode: currentPrivacyMode, signInInWindow: style == .window ? nil : {
                        store.openWindow(at: .settings, section: .sync)
                    })
                }
            }
            .task {
                if !isDemo, !cloudSync.hasLoadedStatus {
                    await cloudSync.refreshStatus()
                }
            }

        case .sources:
            SourcesPage(store: store)
        }
    }

    // Every plan's limits over time, side by side.
    private var historyPage: some View {
        let range = HistoryRange.stored(historyRange)
        let dark = colorScheme == .dark
        let alertLeft = 100 - Double(store.notificationThreshold)
        let end = Date()
        return VStack(alignment: .leading, spacing: 14) {
            HistoryRangeChooser(raw: $historyRange)
                .frame(maxWidth: .infinity, alignment: .trailing)
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 420), spacing: 14, alignment: .top)], alignment: .leading, spacing: 14) {
                // A source with no limit, such as an API billed by use, has no trend.
                ForEach(allPlans.filter { !historySeries(for: $0, history: history, dark: dark).isEmpty }) { provider in
                    let providerSeries = historySeries(for: provider, history: history, dark: dark)
                    let start = historyDomainStart(range: range, series: providerSeries, end: end)
                    let summary = historyRangeSummary(series: providerSeries, range: range, start: start)
                    let leftNow = headlineRemaining(provider)
                    let tint = providerQuotaTint(provider, dark: dark)
                    let isAlert = headlineIsLow(provider, alertAtUsed: Double(store.notificationThreshold))

                    VStack(alignment: .leading, spacing: 10) {
                        HStack(alignment: .center, spacing: 9) {
                            GlassLogo(provider: provider, size: 26)
                            VStack(alignment: .leading, spacing: 1) {
                                Text(provider.nameBesideMark)
                                    .font(.system(size: 13, weight: .semibold))
                                    .lineLimit(1)
                                if let plan = provider.plan, !plan.isEmpty {
                                    Text(plan)
                                        .font(.system(size: 10.5))
                                        .foregroundStyle(.secondary)
                                        .lineLimit(1)
                                }
                            }
                            Spacer(minLength: 8)
                            if let summary {
                                let statsText = summary.resetCount > 0
                                    ? "\(tr("Min %@", formatPercent(summary.minLeft))) · \(summary.resetCount == 1 ? tr("1 reset") : tr("%d resets", summary.resetCount))"
                                    : "\(tr("Min %@", formatPercent(summary.minLeft))) · \(tr("Max %@", formatPercent(summary.maxLeft)))"
                                Text(statsText)
                                    .font(.system(size: 10, weight: .medium))
                                    .monospacedDigit()
                                    .foregroundStyle(.secondary)
                                    .padding(.horizontal, 7.5)
                                    .padding(.vertical, 3)
                                    .background(Capsule().fill(Color.primary.opacity(dark ? 0.075 : 0.055)))
                                    .lineLimit(1)
                            }
                            if let leftNow {
                                HStack(spacing: 4) {
                                    if isAlert { LowMark(size: 9.5) }
                                    Text(tr("%@ left", formatPercent(leftNow)))
                                }
                                    .font(.system(size: 11.5, weight: .semibold))
                                    .monospacedDigit()
                                    .foregroundStyle(isAlert ? alertText : tint)
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 3)
                                    .background(Capsule().fill((isAlert ? gaugeAlertColor : tint).opacity(dark ? 0.16 : 0.12)))
                                    .lineLimit(1)
                            }
                        }
                        HistoryChart(series: providerSeries,
                                     range: range, alertLeft: alertLeft, height: 185,
                                     reading: history.isReading(range))
                    }
                    .padding(16)
                    .background(GlassCardBackground(cornerRadius: 14, tint: glassTint))
                    .overlay(GlassSheen(cornerRadius: 14))
                }
            }
            // With collecting switched off nothing is there to read it from.
            if history.failed, !store.collectionStopped {
                SettingsIssue(tr("The collector's history could not be read."))
            }
        }
        .task(id: historyRange) {
            while !Task.isCancelled {
                await history.load(range, demo: store.providers)
                try? await Task.sleep(for: .seconds(300))
            }
        }
    }
}

// Sleek, calm Liquid Glass value & payback strip on Overview, below the ring
// cards and prepaid balances: Today API Value, Cache Saved, Monthly Payback
// Multiple, live Burn Rate badge when active, plus compact Currency, Plan costs,
// and Export controls.
struct OverviewValueStrip: View {
    let snapshot: CostSummarySnapshot
    @ObservedObject var costModel: CostAndExportModel
    let plans: [UsageProvider]
    var mergedFor: (String) -> [UsageProvider] = { _ in [] }

    @AppStorage(GlassTint.preferenceKey) private var glassTint = GlassTint.standard
    @AppStorage("cost.scope") private var costScopeRaw = "all"
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var showPlanCosts = false

    private var canToggleScope: Bool {
        snapshot.allDevices != nil
    }

    private var showingAllDevices: Bool {
        canToggleScope && costScopeRaw != "local"
    }

    private var activeToday: CostPeriodMetrics {
        if showingAllDevices, let devices = snapshot.allDevices {
            return devices.today.asCostPeriodMetrics(currency: snapshot.currency, symbol: snapshot.currencySymbol, rate: snapshot.rate)
        }
        return snapshot.today
    }

    private var activeWeekly: CostPeriodMetrics {
        if showingAllDevices, let weekly = snapshot.allDevices?.weekly {
            return weekly.asCostPeriodMetrics(currency: snapshot.currency, symbol: snapshot.currencySymbol, rate: snapshot.rate)
        }
        return snapshot.weekly
    }

    private var activePayback: PaybackSummary {
        snapshot.payback.resolved(allDevices: showingAllDevices)
    }

    private var excludedQuotaOnly: [UsageProvider] {
        let syncedSources = Set((snapshot.allDevices?.activeSources ?? []).map(normalizeLimitProvider))
        return quotaOnlyExcludedFromTokenSpend(
            plans: plans,
            mergedFor: mergedFor,
            includeSyncedLogs: showingAllDevices,
            activeSyncedSources: syncedSources
        )
    }

    private var isBurning: Bool {
        !snapshot.burnRate.idle && snapshot.burnRate.tokensPerMinute > 0
    }

    var body: some View {
        let excluded = excludedQuotaOnly
        VStack(alignment: .leading, spacing: 6) {
            VStack(alignment: .leading, spacing: 11) {
                if let devices = snapshot.allDevices {
                    scopeHeaderBar(devices: devices)
                    Divider().opacity(0.45)
                }
                ViewThatFits(in: .horizontal) {
                    HStack(alignment: .center, spacing: 14) {
                        metricsRow.fixedSize()
                        Spacer(minLength: 8)
                        controlsRow
                    }

                    VStack(alignment: .leading, spacing: 10) {
                        LazyVGrid(
                            columns: [GridItem(.adaptive(minimum: 155), spacing: 14, alignment: .topLeading)],
                            alignment: .leading,
                            spacing: 10
                        ) {
                            todayValueMetric
                            cacheSavedMetric
                            paybackMetric
                            if isBurning {
                                burnRateBadge
                            }
                        }
                        Divider().opacity(0.45)
                        HStack(spacing: 6) {
                            Spacer(minLength: 0)
                            controlsRow
                        }
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(GlassCardBackground(tint: glassTint))
            .overlay(GlassSheen())

            if let status = costModel.exportStatusMessage {
                HStack(spacing: 6) {
                    Image(systemName: costModel.exportStatusIsError ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
                        .font(.system(size: 11))
                        .foregroundStyle(costModel.exportStatusIsError ? warningText : PageTint.payAsYouGo)
                    Text(status)
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(.secondary)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 4)
                .background(Capsule().fill(Color.primary.opacity(colorScheme == .dark ? 0.08 : 0.055)))
                .transition(.opacity)
            }

            if !excluded.isEmpty {
                let names = excluded.map(\.cardTitle).formatted(.list(type: .and).locale(AppLanguage.current.locale))
                let note = (!showingAllDevices && excluded.contains(where: \.isCloudCard))
                    ? tr("Excluded from this Mac’s cost total: %@", names)
                    : tr("Quota-only sources excluded from token spend: %@", names)
                HStack(spacing: 6) {
                    Image(systemName: "info.circle")
                        .font(.system(size: 10.5))
                        .foregroundStyle(.tertiary)
                    Text(note)
                        .font(.system(size: 10.5))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .truncationMode(.tail)
                }
                .padding(.horizontal, 4)
                .help(note)
            }
        }
        .sheet(isPresented: $showPlanCosts) {
            PlanCostsSheet(costModel: costModel)
                .environment(\.locale, AppLanguage.current.locale)
                .environment(\.layoutDirection, AppLanguage.current.layoutDirection)
        }
    }

    private func scopeHeaderBar(devices: AllDevicesUsage) -> some View {
        let dark = colorScheme == .dark
        let summaryPeriod = devices.rolling30d ?? devices.month
        let summaryLabel = devices.rolling30d != nil ? tr("Last 30 days") : devices.monthName()

        return ViewThatFits(in: .horizontal) {
            HStack(spacing: 10) {
                scopeTogglePill(dark: dark)
                scopeContextBadge(devices: devices)
                Spacer(minLength: 6)
                allDevicesRollingPill(label: summaryLabel, period: summaryPeriod, partial: devices.partial)
            }

            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 8) {
                    scopeTogglePill(dark: dark)
                    scopeContextBadge(devices: devices)
                }
                allDevicesRollingPill(label: summaryLabel, period: summaryPeriod, partial: devices.partial)
            }
        }
        .help(devices.explanation)
    }

    private func scopeTogglePill(dark: Bool) -> some View {
        HStack(spacing: 2) {
            scopeOptionButton(
                title: tr("All devices"),
                symbol: "icloud.fill",
                selected: showingAllDevices,
                tint: PageTint.sync,
                dark: dark
            ) {
                costScopeRaw = "all"
            }
            scopeOptionButton(
                title: tr("This Mac"),
                symbol: "laptopcomputer",
                selected: !showingAllDevices,
                tint: .primary,
                dark: dark
            ) {
                costScopeRaw = "local"
            }
        }
        .padding(2)
        .background(Capsule().fill(Color.primary.opacity(dark ? 0.09 : 0.06)))
    }

    private func scopeOptionButton(
        title: String,
        symbol: String,
        selected: Bool,
        tint: Color,
        dark: Bool,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 4) {
                Image(systemName: symbol)
                    .font(.system(size: 9.5, weight: .semibold))
                    .foregroundStyle(selected ? tint : .secondary)
                Text(title)
                    .font(.system(size: 10.5, weight: selected ? .semibold : .medium))
                    .foregroundStyle(selected ? .primary : .secondary)
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background {
                if selected {
                    Capsule().fill(dark ? Color.white.opacity(0.14) : Color.white.opacity(0.88))
                        .shadow(color: Color.black.opacity(dark ? 0.25 : 0.07), radius: 2, y: 1)
                }
            }
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .fixedSize()
    }

    private func scopeContextBadge(devices: AllDevicesUsage) -> some View {
        HStack(spacing: 4) {
            if let count = devices.deviceCount, count >= 2, showingAllDevices {
                Text(tr("%d devices", count) + " · UTC")
                    .font(.system(size: 10.5))
                    .foregroundStyle(.secondary)
                    .monospacedDigit()
            } else if showingAllDevices {
                Text("UTC")
                    .font(.system(size: 10.5))
                    .foregroundStyle(.secondary)
            }
            if devices.paused {
                Text("· " + tr("Paused"))
                    .font(.system(size: 10.5, weight: .medium))
                    .foregroundStyle(warningText)
            }
        }
        .lineLimit(1)
        .fixedSize()
    }

    private func allDevicesRollingPill(label: String, period: AllDevicesUsage.Period, partial: Bool) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 5) {
            Text(label)
                .font(.system(size: 10.5))
                .foregroundStyle(.secondary)
            Text(period.tokensText(partial: partial))
                .font(.system(size: 11.5, weight: .semibold, design: .rounded))
            if let value = period.valueText(partial: partial) {
                Text(value)
                    .font(.system(size: 10.5))
                    .foregroundStyle(.secondary)
            }
        }
        .monospacedDigit()
        .lineLimit(1)
        .fixedSize()
    }

    private var metricsRow: some View {
        HStack(alignment: .center, spacing: 16) {
            todayValueMetric
            stripDivider
            cacheSavedMetric
            stripDivider
            paybackMetric
            if isBurning {
                stripDivider
                burnRateBadge
            }
        }
    }

    private var stripDivider: some View {
        Rectangle()
            .fill(Color.primary.opacity(colorScheme == .dark ? 0.11 : 0.09))
            .frame(width: 1, height: 30)
    }

    private var todayValueMetric: some View {
        let today = activeToday
        let weekly = activeWeekly
        return VStack(alignment: .leading, spacing: 2.5) {
            HStack(spacing: 4) {
                Image(systemName: "dollarsign.circle.fill")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(PageTint.tokens)
                Text(tr("Today API value"))
                    .font(.system(size: 10.5, weight: .medium))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .fixedSize()
            }
            Text(today.apiEquivalentDisplay)
                .font(.system(size: 16.5, weight: .semibold, design: .rounded))
                .monospacedDigit()
                .tracking(-0.3)
                .lineLimit(1)
                .fixedSize(horizontal: true, vertical: false)
            Text(tr("7d %@", weekly.apiEquivalentDisplay))
                .font(.system(size: 10.5))
                .monospacedDigit()
                .foregroundStyle(.secondary)
                .lineLimit(1)
                .fixedSize(horizontal: true, vertical: false)
        }
        .accessibilityElement(children: .combine)
    }

    private var cacheSavedMetric: some View {
        let dark = colorScheme == .dark
        let period = activeToday
        let weekly = activeWeekly
        let hasCacheData = period.cacheHitRate != nil || period.netCacheSavingsUsd > 0
        let hitRate = period.cacheHitRate.map { min(1, max(0, $0)) }
        let subline = weekly.netCacheSavingsUsd > 0
            ? tr("7d %@", weekly.netCacheSavingsDisplay)
            : (hasCacheData ? tr("Net prompt cache savings") : tr("No cache usage reported"))

        return VStack(alignment: .leading, spacing: 2.5) {
            HStack(spacing: 4) {
                Image(systemName: "bolt.shield.fill")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(cachedInputColor)
                Text(tr("Cache saved"))
                    .font(.system(size: 10.5, weight: .medium))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .fixedSize()
            }
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(hasCacheData ? period.netCacheSavingsDisplay : "—")
                    .font(.system(size: 16.5, weight: .semibold, design: .rounded))
                    .monospacedDigit()
                    .tracking(-0.3)
                    .foregroundStyle(hasCacheData ? .primary : .secondary)
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
                if let hitRate, hitRate >= 0.01 {
                    Text(formatPercent(hitRate * 100))
                        .font(.system(size: 9.5, weight: .semibold))
                        .monospacedDigit()
                        .foregroundStyle(dark ? Color(red: 0.62, green: 0.78, blue: 1.0) : Color(red: 0.16, green: 0.42, blue: 0.86))
                        .padding(.horizontal, 5.5)
                        .padding(.vertical, 1.5)
                        .background(Capsule().fill(cachedInputColor.opacity(dark ? 0.18 : 0.13)))
                        .fixedSize()
                }
            }
            Text(subline)
                .font(.system(size: 10.5))
                .monospacedDigit()
                .foregroundStyle(.secondary)
                .lineLimit(1)
                .fixedSize(horizontal: true, vertical: false)
        }
        .accessibilityElement(children: .combine)
    }

    private var paybackMetric: some View {
        let dark = colorScheme == .dark
        let payback = activePayback
        let hasPlan = payback.monthlyPaidUsd > 0
        let showsAutoBadge = hasPlan && (payback.autoDetectedCount ?? 0) > 0 && costModel.manualSubscriptions.isEmpty
        let multipleText = CostFormatting.formatPaybackMultiple(payback.valueMultiple)
        let badgeTint = payback.positiveRoi ? PageTint.payAsYouGo : warningText
        let usageText = CostFormatting.formatCurrency(payback.monthlyUsageUsd * snapshot.rate, currency: snapshot.currency, symbol: snapshot.currencySymbol)
        let paidText = CostFormatting.formatCurrency(payback.monthlyPaidUsd * snapshot.rate, currency: snapshot.currency, symbol: snapshot.currencySymbol)
        let subline = payback.isRolling30d
            ? tr("30d %@ vs %@/mo", usageText, paidText)
            : tr("%@ value vs %@/mo", usageText, paidText)

        return Button {
            showPlanCosts = true
        } label: {
            VStack(alignment: .leading, spacing: 2.5) {
                HStack(spacing: 4) {
                    Image(systemName: "chart.line.uptrend.xyaxis.circle.fill")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(PageTint.payAsYouGo)
                    Text(tr("Plan payback"))
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .fixedSize()
                    if showsAutoBadge {
                        Text(tr("Auto"))
                            .font(.system(size: 8.5, weight: .semibold))
                            .foregroundStyle(PageTint.payAsYouGo)
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1)
                            .background(Capsule().fill(PageTint.payAsYouGo.opacity(dark ? 0.16 : 0.11)))
                            .fixedSize()
                    }
                }
                if hasPlan, let multipleText {
                    Text(multipleText)
                        .font(.system(size: 16.5, weight: .semibold, design: .rounded))
                        .monospacedDigit()
                        .tracking(-0.3)
                        .foregroundStyle(badgeTint)
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                    Text(subline)
                        .font(.system(size: 10.5))
                        .monospacedDigit()
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)
                } else {
                    HStack(spacing: 6) {
                        Text("—")
                            .font(.system(size: 16.5, weight: .semibold, design: .rounded))
                            .foregroundStyle(.secondary)
                        Text(tr("Track plan cost"))
                            .font(.system(size: 10, weight: .medium))
                            .foregroundStyle(PageTint.payAsYouGo)
                            .padding(.horizontal, 6.5)
                            .padding(.vertical, 2)
                            .background(Capsule().fill(PageTint.payAsYouGo.opacity(dark ? 0.16 : 0.11)))
                            .fixedSize()
                    }
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(tr("Plan costs"))
    }

    private var burnRateBadge: some View {
        let dark = colorScheme == .dark
        let formatted = CostFormatting.formatBurnRate(snapshot.burnRate)
        return HStack(spacing: 6) {
            ZStack {
                if !reduceMotion {
                    PulseHalo(color: PageTint.payAsYouGo, from: 7, to: 12)
                }
                Circle()
                    .fill(PageTint.payAsYouGo)
                    .frame(width: 6, height: 6)
            }
            .frame(width: 12, height: 12)

            VStack(alignment: .leading, spacing: 1) {
                Text(formatted.headline)
                    .font(.system(size: 11.5, weight: .semibold, design: .rounded))
                    .monospacedDigit()
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
                if let detail = formatted.detail {
                    Text(detail)
                        .font(.system(size: 9.5))
                        .monospacedDigit()
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                }
            }
        }
        .padding(.horizontal, 9)
        .padding(.vertical, 5)
        .background(
            RoundedRectangle(cornerRadius: 9, style: .continuous)
                .fill(PageTint.payAsYouGo.opacity(dark ? 0.12 : 0.085))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 9, style: .continuous)
                .strokeBorder(PageTint.payAsYouGo.opacity(dark ? 0.28 : 0.22), lineWidth: 1)
        )
        .accessibilityElement(children: .combine)
        .accessibilityLabel(tr("Live burn rate"))
    }

    private var controlsRow: some View {
        let dark = colorScheme == .dark
        let available = snapshot.supportedCurrencies.isEmpty ? CostFormatting.allCurrencies : snapshot.supportedCurrencies
        let primaryList = CostFormatting.primaryCurrencies.filter { available.contains($0) }
        let extraList = CostFormatting.allCurrencies.filter { available.contains($0) && !primaryList.contains($0) }
            + available.filter { !CostFormatting.allCurrencies.contains($0) && !primaryList.contains($0) }

        return HStack(spacing: 6) {
            Menu {
                ForEach(primaryList, id: \.self) { code in
                    Button {
                        costModel.setCurrency(code)
                    } label: {
                        HStack {
                            Text("\(code) · \(CostFormatting.currencySymbol(for: code).trimmingCharacters(in: .whitespaces))")
                            if code == costModel.currency {
                                Image(systemName: "checkmark")
                            }
                        }
                    }
                }
                if !extraList.isEmpty {
                    Divider()
                    Menu(tr("More currencies")) {
                        ForEach(extraList, id: \.self) { code in
                            Button {
                                costModel.setCurrency(code)
                            } label: {
                                HStack {
                                    Text("\(code) · \(CostFormatting.currencySymbol(for: code).trimmingCharacters(in: .whitespaces))")
                                    if code == costModel.currency {
                                        Image(systemName: "checkmark")
                                    }
                                }
                            }
                        }
                    }
                }
            } label: {
                Text("\(costModel.currency) ▾")
                    .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
            }
            .menuStyle(.borderlessButton)
            .menuIndicator(.hidden)
            .fixedSize()
            .padding(.horizontal, 8)
            .frame(height: 24)
            .background(RoundedRectangle(cornerRadius: 6, style: .continuous).fill(Color.primary.opacity(dark ? 0.09 : 0.065)))
            .help(tr("Display currency"))
            .accessibilityLabel(tr("Display currency"))

            Button {
                showPlanCosts = true
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: "creditcard")
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(PageTint.payAsYouGo)
                    Text(tr("Plan costs"))
                        .font(.system(size: 11, weight: .medium))
                }
                .padding(.horizontal, 9)
                .frame(height: 24)
                .background(RoundedRectangle(cornerRadius: 6, style: .continuous).fill(Color.primary.opacity(dark ? 0.09 : 0.065)))
                .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
            }
            .buttonStyle(.plain)
            .fixedSize()
            .help(tr("Plan costs"))

            Menu {
                ForEach(UsageExportFormat.allCases) { format in
                    Button(format.menuTitle) {
                        Task { await costModel.exportUsage(format: format) }
                    }
                }
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: "square.and.arrow.up")
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(PageTint.history)
                    Text(tr("Export"))
                        .font(.system(size: 11, weight: .medium))
                }
            }
            .menuStyle(.borderlessButton)
            .fixedSize()
            .padding(.horizontal, 9)
            .frame(height: 24)
            .background(RoundedRectangle(cornerRadius: 6, style: .continuous).fill(Color.primary.opacity(dark ? 0.09 : 0.065)))
            .disabled(costModel.isExporting)
            .help(tr("Export"))
        }
    }
}

// One plan on a page of its own: its dial, every limit with the time it has
// left, and what the source reports beyond its limits. In the window
// (`extended`) the page goes on with the limits' trend, every token layer,
// and where the readings come from.
private struct PlanDetail: View {
    @ObservedObject var store: UsageStore
    let provider: UsageProvider
    let merged: [UsageProvider]
    let alertAtUsed: Double
    let extended: Bool
    @ObservedObject var costModel: CostAndExportModel
    let openSources: () -> Void

    @AppStorage private var storedArrangement: String
    @AppStorage private var storedOrder: String
    @AppStorage(GlassTint.preferenceKey) private var glassTint = GlassTint.standard
    @AppStorage(HistoryRange.preferenceKey) private var historyRange = HistoryRange.week.rawValue
    @ObservedObject private var history = UsageHistory.shared
    @ObservedObject private var sources = SourcesModel.shared
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var highlighted: String?
    @State private var width: CGFloat = 0
    @State private var showPlanCosts = false

    // Under this the limits go above the rest instead of beside it.
    private let sideBySideWidth: CGFloat = 600

    init(store: UsageStore, provider: UsageProvider, merged: [UsageProvider], alertAtUsed: Double, extended: Bool = false,
         costModel: CostAndExportModel = .shared,
         openSources: @escaping () -> Void = {}) {
        self.store = store
        self.provider = provider
        self.merged = merged
        self.alertAtUsed = alertAtUsed
        self.extended = extended
        self.costModel = costModel
        self.openSources = openSources
        _storedArrangement = AppStorage(wrappedValue: "", "gauge.arrangement.\(provider.id)")
        _storedOrder = AppStorage(wrappedValue: "", KeptOrder.ringsKey(provider.id))
        _syncedMonthlyUSD = AppStorage(wrappedValue: 0.0, "cards.monthlyUSD.\(provider.id)")
    }

    @AppStorage private var syncedMonthlyUSD: Double

    private var hasOwnTokenLogs: Bool {
        ([provider] + merged).contains { source in
            tokenLayers(source).contains { layer in
                (layer.basis == "session_logs" || layer.basis == "api_usage")
                    && (layer.totalTokens ?? 0) > 0
            }
        }
    }

    var body: some View {
        let sideBySide = width == 0 || width >= sideBySideWidth
        let columns = sideBySide ? AnyLayout(HStackLayout(alignment: .top, spacing: 14)) : AnyLayout(VStackLayout(spacing: 14))
        return columns {
            if let (gauge, rows) = keptGauge(provider, order: storedOrder) {
                GaugeInspection(provider: provider, merged: merged, rows: rows, hovered: $highlighted) { reading in
                    limits(gauge, rows, reading: reading)
                }
                    .frame(maxWidth: sideBySide ? 250 : .infinity)
            }
            VStack(alignment: .leading, spacing: 12) {
                if let update = sources.update(for: provider) { UpdateLine(update: update) }
                ProviderRow(provider: provider, showsTokens: !extended)
                ForEach(merged) { ProviderRow(provider: $0, showsTokens: !extended) }
                if extended { more }
            }
            .frame(maxWidth: .infinity)
        }
        .frame(maxWidth: .infinity)
        .onGeometryChange(for: CGFloat.self, of: \.size.width) { width = $0 }
        .task {
            if extended, costModel.cost == nil {
                await costModel.refreshAll()
            }
        }
        .sheet(isPresented: $showPlanCosts) {
            Group {
                if provider.isCloudCard {
                    SyncedPlanPrice(provider: provider, price: $syncedMonthlyUSD)
                } else {
                    PlanCostsSheet(costModel: costModel, initialProvider: provider.id)
                }
            }
            .environment(\.locale, AppLanguage.current.locale)
            .environment(\.layoutDirection, AppLanguage.current.layoutDirection)
        }
    }

    // The window's part of the page, under the limits.
    @ViewBuilder private var more: some View {
        let range = HistoryRange.stored(historyRange)
        let series = historySeries(for: provider, history: history, dark: colorScheme == .dark)
        let dark = colorScheme == .dark
        if provider.deviceID != nil {
            section(tr("Device")) { EmptyView() } content: { DeviceSettings(store: store, provider: provider) }
        }
        section(tr("Show in")) { EmptyView() } content: { PlacesSettings(store: store, provider: provider) }
        // A source with no limit, such as an API billed by use, has no trend.
        if !series.isEmpty {
            section(tr("Trend of what is left")) {
                HistoryRangeChooser(raw: $historyRange)
            } content: {
                HistoryChart(series: series, range: range, alertLeft: 100 - alertAtUsed, height: 165, reading: history.isReading(range))
            }
            .task(id: historyRange) {
                while !Task.isCancelled {
                    await history.load(range, demo: [provider] + merged)
                    try? await Task.sleep(for: .seconds(300))
                }
            }
        }
        section(tr("Tokens")) {
            Button {
                showPlanCosts = true
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: "creditcard")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(PageTint.payAsYouGo)
                    Text(tr("Plan costs"))
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(.secondary)
                }
                .padding(.horizontal, 7)
                .padding(.vertical, 3)
                .background(RoundedRectangle(cornerRadius: 6, style: .continuous).fill(Color.primary.opacity(dark ? 0.08 : 0.055)))
                .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
            }
            .buttonStyle(.plain)
            .help(tr("Plan costs"))
        } content: {
            VStack(alignment: .leading, spacing: 12) {
                if provider.isCloudCard {
                    if let cost = provider.syncedCost?.value {
                        syncedCostStrip(cost, dark: dark)
                    }
                } else if let snapshot = costModel.cost,
                   let costRow = snapshot.providerCost(for: provider.id, allowNormalizedFallback: hasOwnTokenLogs),
                   costRow.todayUsd > 0 || costRow.weeklyUsd > 0 {
                    providerCostPillStrip(snapshot: snapshot, row: costRow, dark: dark)
                    Divider().opacity(0.45)
                }
                TokenLayersList(providers: [provider] + merged)
            }
        }
        HStack(spacing: 7) {
            Circle().fill(providerHealthColor(provider)).frame(width: 7, height: 7)
            Text(([provider.source.map { tr("Source: %@", trCollectorMessage($0)) },
                   provider.isAwaited ? provider.awaitedText : provider.updatedDate.map(freshnessText)].compactMap { $0 })
                .joined(separator: " · "))
                .font(.system(size: 11)).foregroundStyle(.secondary).lineLimit(1)
            Spacer(minLength: 8)
            Button(tr("Connection details"), action: openSources)
                .buttonStyle(.borderless)
                .font(.system(size: 11))
        }
        .padding(.horizontal, 4)
    }

    private func syncedCostStrip(_ cost: SyncedCost, dark: Bool) -> some View {
        let snapshot = costModel.cost
        func money(_ usd: Double) -> String {
            CostFormatting.formatCurrency(usd * (snapshot?.rate ?? 1), currency: snapshot?.currency ?? "USD", symbol: snapshot?.currencySymbol)
        }
        return VStack(alignment: .leading, spacing: 7) {
            if cost.monthlyUsageUsd != nil || cost.todayUsd != nil || cost.weeklyUsd != nil || syncedMonthlyUSD > 0 {
                Text(tr("API equivalent") + " · UTC").font(.caption).foregroundStyle(.secondary)
                FlowLayout(spacing: 6, lineSpacing: 6) {
                    if let daily = cost.todayUsd {
                        costPill(symbol: "dollarsign.circle.fill", tint: PageTint.tokens, text: tr("Today %@", money(daily)), dark: dark)
                    }
                    if let weekly = cost.weeklyUsd {
                        costPill(symbol: "calendar", tint: PageTint.history, text: tr("7d %@", money(weekly)), dark: dark)
                    }
                    if let value = cost.rolling30dUsageUsd {
                        costPill(symbol: "calendar.circle", tint: PageTint.history, text: tr("30d %@", money(value)), dark: dark)
                    } else if let value = cost.monthlyUsageUsd {
                        costPill(symbol: "calendar.circle", tint: PageTint.history, text: tr("This month") + " " + money(value), dark: dark)
                    }
                    if syncedMonthlyUSD > 0 {
                        costPill(symbol: "creditcard", tint: PageTint.payAsYouGo, text: tr("%@/mo", money(syncedMonthlyUSD)), dark: dark)
                    }
                    if let ratio = CostFormatting.formatPaybackMultiple(cost.payback(monthlyUSD: syncedMonthlyUSD)) {
                        costPill(symbol: "arrow.uturn.backward.circle", tint: PageTint.tokens, text: tr("Plan payback") + " " + ratio, dark: dark)
                    }
                }
            }
            if cost.partial || (cost.rolling30dPartial ?? cost.monthlyPartial) {
                Text(tr("Only priced usage is included.")).font(.caption).foregroundStyle(.secondary)
            }
            if let date = parseISO8601(cost.asOf) {
                Text(tr("Last synced %@", localDateTime(date))).font(.caption).foregroundStyle(.secondary)
            }
        }
    }

    private func providerCostPillStrip(snapshot: CostSummarySnapshot, row: ProviderCostEntry, dark: Bool) -> some View {
        let todayDisplay = CostFormatting.formatCurrency(row.todayUsd * snapshot.rate, currency: snapshot.currency, symbol: snapshot.currencySymbol)
        let weeklyDisplay = CostFormatting.formatCurrency(row.weeklyUsd * snapshot.rate, currency: snapshot.currency, symbol: snapshot.currencySymbol)
        let cacheUsd = row.todayCacheSavingsUsd > 0 ? row.todayCacheSavingsUsd : row.weeklyCacheSavingsUsd
        let cacheDisplay = CostFormatting.formatCurrency(cacheUsd * snapshot.rate, currency: snapshot.currency, symbol: snapshot.currencySymbol)
        let hitRate = row.cacheHitRate.map { min(1, max(0, $0)) }

        return FlowLayout(spacing: 6, lineSpacing: 6) {
            costPill(symbol: "dollarsign.circle.fill", tint: PageTint.tokens, text: tr("Today %@", todayDisplay), dark: dark)
                .help(tr("API equivalent"))
            costPill(symbol: "calendar", tint: PageTint.history, text: tr("7d %@", weeklyDisplay), dark: dark)
                .help(tr("API equivalent"))
            if cacheUsd > 0 {
                costPill(symbol: "bolt.shield.fill", tint: cachedInputColor, text: "\(tr("Cache saved")) \(cacheDisplay)", dark: dark)
            }
            if let hitRate, hitRate >= 0.01 {
                Text(tr("%@ hit", formatPercent(hitRate * 100)))
                    .font(.system(size: 10.5, weight: .semibold))
                    .monospacedDigit()
                    .foregroundStyle(dark ? Color(red: 0.62, green: 0.78, blue: 1.0) : Color(red: 0.16, green: 0.42, blue: 0.86))
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3.5)
                    .background(Capsule().fill(cachedInputColor.opacity(dark ? 0.18 : 0.13)))
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func costPill(symbol: String, tint: Color, text: String, dark: Bool) -> some View {
        HStack(spacing: 4.5) {
            Image(systemName: symbol)
                .font(.system(size: 10, weight: .semibold))
                .foregroundStyle(tint)
            Text(text)
                .font(.system(size: 11, weight: .medium))
                .monospacedDigit()
                .foregroundStyle(.primary.opacity(0.9))
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 3.5)
        .background(Capsule().fill(Color.primary.opacity(dark ? 0.075 : 0.05)))
    }

    private func section<Accessory: View, Content: View>(
        _ title: String, @ViewBuilder accessory: () -> Accessory, @ViewBuilder content: () -> Content
    ) -> some View {
        VStack(alignment: .leading, spacing: 7) {
            HStack {
                Text(title).font(.system(size: 12, weight: .semibold)).foregroundStyle(.secondary)
                Spacer()
                accessory()
            }
            .padding(.horizontal, 4)
            content()
                .padding(14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(GlassCardBackground(tint: glassTint))
                .overlay(GlassSheen())
        }
        .padding(.top, 4)
    }

    // The detail page's list of limits, one block per ring, in kept order.
    private func limits(_ gauge: UsageGauge, _ rows: [GaugeRow], reading: GaugeReading) -> some View {
        let palette = GaugePalette(provider: provider, merged: merged, gauge: gauge, alertAtUsed: alertAtUsed, dark: colorScheme == .dark)
        return VStack(alignment: .leading, spacing: 12) {
            GaugeDial(
                gauge: gauge,
                arrangement: gaugeArrangement(gauge, stored: storedArrangement),
                color: palette.ring,
                isOlder: { palette.older($0) != nil },
                reading: reading,
                hovered: $highlighted,
                onTap: { slot in
                    if let row = rows.first(where: { $0.slot == slot }) { reading.togglePin(row) }
                }
            )
            .frame(width: 176, height: 140)
            .frame(maxWidth: .infinity)
            .opacity(provider.isStale ? 0.45 : 1)
            ForEach(rows) { row in
                let resetsAt = ringResetDate(row.ring)
                let clock = resetClock(resetsAt: resetsAt, windowSeconds: row.ring.durationSeconds,
                                       now: reading.now, format: localizedShortDuration)
                let active = reading.focused?.slot == row.slot
                let color = palette.ring(pool: row.pool, index: row.index)
                let older = palette.older(row.ring)
                let left = formatPercent(row.ring.remainingPercent)
                VStack(alignment: .leading, spacing: 4) {
                    HStack(alignment: .firstTextBaseline) {
                        Text(gaugeHeroCaption(gauge, pool: row.pool, ring: row.ring)).font(.system(size: 13))
                        Spacer(minLength: 6)
                        palette.sign(row.ring)
                        Text(left)
                            .font(.system(size: 13, weight: .semibold)).monospacedDigit()
                            .foregroundStyle(palette.number(pool: row.pool, ring: row.ring))
                            .accessibilityLabel([left, older.map(cardFreshness)].compactMap { $0 }.joined(separator: ", "))
                    }
                    ResetBar(share: reading.markers[row.slot]?.timeRemaining ?? clock.share, color: color, height: 6, projection: reading.projections[row.slot])
                    if let projection = reading.projections[row.slot] {
                        ProjectionCaption(projection: projection, includeSource: true)
                    }
                    // The time left stays in one piece: a line that has to
                    // break does so before it, not inside "2 d".
                    Text(([ringResetText(row.ring, capitalized: true, now: reading.now)] + (resetsAt.map { $0 > reading.now } == true
                        ? [tr("%@ left", clock.countdown).replacingOccurrences(of: " ", with: "\u{00A0}")] : [])).joined(separator: " · "))
                        .font(.system(size: 11)).foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .opacity(active && reading.comparing ? 0 : 1)
                        .overlay {
                            if active, let pace = reading.comparison { PaceCaption(pace: pace) }
                        }
                }
                .padding(.horizontal, 6).padding(.vertical, 4)
                .background(RoundedRectangle(cornerRadius: 6).fill(Color.primary.opacity(active ? 0.08 : 0)))
                .padding(.horizontal, -6)
                .contentShape(Rectangle())
                .help(older.map(olderNote) ?? "")
                .onTapGesture { reading.togglePin(row) }
                .onHover { inside in
                    if inside { highlighted = row.slot } else if highlighted == row.slot { highlighted = nil }
                }
            }
        }
        .padding(14)
        .background(GlassCardBackground(tint: glassTint))
        .overlay(GlassSheen())
    }
}

// MARK: - Plan cards with rings

let gaugeAlertColor = Color(.sRGB, red: 0.92, green: 0.38, blue: 0.39, opacity: 1)

// What helps while no source has a card. All of them are on by themselves, so
// unless one was switched off, a signed-in tool is what is missing. Without
// provider queries a sign-in alone brings no ring.
func nothingToShowHint(_ sources: [String: ConnectionChoice], asksVendors: Bool) -> String {
    !asksVendors || sources.values.contains { $0.mode == "off" }
        ? tr("Turn on a source on the Sources page")
        : tr("Sign in to an AI tool such as Codex or Kimi Code, and its ring appears here.")
}

// Small text in the alert and warning colours. The shades that fill a ring or
// a bar fall short of 4.5:1 as text on the window's greys, so text takes a
// darker one by day and a lighter one at night.
func alertTextColor(dark: Bool) -> Color {
    dark ? Color(.sRGB, red: 1, green: 0.54, blue: 0.54, opacity: 1) : Color(.sRGB, red: 0.66, green: 0.13, blue: 0.10, opacity: 1)
}
func warningTextColor(dark: Bool) -> Color {
    dark ? Color(.sRGB, red: 1, green: 0.62, blue: 0.04, opacity: 1) : Color(.sRGB, red: 0.56, green: 0.29, blue: 0, opacity: 1)
}
private func followingAppearance(_ color: @escaping @Sendable (Bool) -> Color) -> Color {
    Color(nsColor: NSColor(name: nil) { NSColor(color($0.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua)) })
}
let alertText = followingAppearance(alertTextColor)
let warningText = followingAppearance(warningTextColor)
let gaugeCardWidth: CGFloat = 224
let gaugeCardHeight: CGFloat = 336
let gaugeCardSpacing: CGFloat = 10

// A source's mark in a small bead of tinted glass.
struct GlassLogo: View {
    let id: String
    let name: String
    let shortName: String
    let accent: String
    let accountNumber: Int?
    let deviceMark: DeviceMark?
    var size: CGFloat = 28
    // Whether the mark moves; left out, it moves while the pointer rests on
    // the card it heads.
    var playing: Bool?

    init(provider: UsageProvider, size: CGFloat = 28, playing: Bool? = nil) {
        id = provider.id
        name = provider.name
        shortName = provider.shortName
        accent = provider.accent
        accountNumber = provider.accountNumber
        deviceMark = provider.deviceMark
        self.size = size
        self.playing = playing
    }

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.markPlaying) private var cardPointed

    var body: some View {
        // The mark keeps its brand colour exactly; the bead under it is plain.
        let tint = BrandAssets.tint(id: id, fallback: accent, dark: colorScheme == .dark)
        let motion = MarkMotion(providerID: id)
        ZStack {
            Circle().fill(Color.primary.opacity(0.1))
            Circle().strokeBorder(Color.primary.opacity(0.14), lineWidth: 1)
            if let image = BrandAssets.image(for: id) {
                MovingMark(motion: motion, image: image,
                           turnsInto: motion == .codexSpin ? BrandAssets.image(for: "openai-api") : nil,
                           turnsIntoTint: BrandAssets.tint(id: "openai-api", fallback: "#FFFFFF", dark: colorScheme == .dark),
                           tint: tint, side: size * 0.58, playing: playing ?? cardPointed)
            } else {
                Text(shortName).font(.system(size: size * 0.34, weight: .bold)).foregroundStyle(tint)
            }
        }
        .frame(width: size, height: size)
        .accountBadge(accountNumber, size: size * 0.44, fill: tint, overhang: size * 0.08)
        .deviceBadge(deviceMark, size: size * 0.5, fill: tint, overhang: size * 0.12)
        .help(name)
    }
}

// The sign beside a low number. The number is red as well, but a colour alone
// is lost on some eyes; the ring keeps its plan's colour and says nothing.
struct LowMark: View {
    var size: CGFloat = 11

    var body: some View {
        Image(systemName: "exclamationmark.triangle.fill")
            .font(.system(size: size, weight: .semibold))
            .foregroundStyle(alertText)
            .accessibilityHidden(true)
    }
}

// The colours of one plan's rings and numbers. A ring has its plan's colour
// in every state; only the number of a limit at the alert line leaves it.
struct GaugePalette {
    let provider: UsageProvider
    // Sources whose only limit is a ring on this card.
    var merged: [UsageProvider] = []
    let gauge: UsageGauge?
    // The used share, in percent, at which a limit takes the alert colour.
    let alertAtUsed: Double
    let dark: Bool

    var tint: Color { BrandAssets.tint(id: provider.id, fallback: provider.accent, dark: dark) }

    // A second allowance can carry its own brand (Antigravity's Claude pool
    // is Claude-coloured); otherwise it's the card's colour.
    private func base(pool: Int) -> Color {
        guard let gauge, gauge.pools.indices.contains(pool), let brand = gauge.pools[pool].brand else { return tint }
        return BrandAssets.tint(id: brand, fallback: provider.accent, dark: dark)
    }

    func ring(pool: Int, index: Int) -> Color {
        // Every ring in the brand's own colour, at full strength: a paler ring
        // over light glass reads as a different colour, and a red one as
        // another plan.
        base(pool: pool)
    }

    func isLow(_ ring: GaugeRing) -> Bool { ring.isLow(at: alertAtUsed) }

    func text(pool: Int, ring: GaugeRing) -> Color {
        isLow(ring) ? alertTextColor(dark: dark) : base(pool: pool)
    }

    // What is left of a limit, in figures. An old one is grey, since it is not
    // what is left now. A low one stays red: there can only be less.
    func number(pool: Int, ring: GaugeRing) -> Color {
        provider.isStale(ring, merged: merged) && !isLow(ring) ? .secondary : text(pool: pool, ring: ring)
    }

    func older(_ ring: GaugeRing) -> UsageProvider? { provider.olderSource(of: ring, merged: merged) }

    // The sign beside that figure: a low limit's, or a clock where the reading
    // is older than the card. On an old card the clock is under the bar.
    @ViewBuilder func sign(_ ring: GaugeRing, size: CGFloat = 11, clock: Bool = true) -> some View {
        if isLow(ring) {
            LowMark(size: size)
        } else if clock, older(ring) != nil {
            Image(systemName: "clock").font(.system(size: size, weight: .semibold)).foregroundStyle(.secondary).accessibilityHidden(true)
        }
    }
}

// A plan's gauge with its lines in the order kept for that plan.
func keptGauge(_ provider: UsageProvider, order stored: String?) -> (gauge: UsageGauge, rows: [GaugeRow])? {
    guard provider.state == "ready", let gauge = provider.gauge?.value else { return nil }
    let kept = gaugeArranged(gauge, order: KeptOrder.decode(stored))
    return kept.rows.isEmpty ? nil : kept
}

// What is left of the limit a plan leads with, wherever one figure stands for
// the plan: the first line of its card, in the order the user keeps. A plan
// whose collector sends no rings leads with its main window.
func headlineRemaining(_ provider: UsageProvider, order: String?) -> Double? {
    keptGauge(provider, order: order)?.rows.first?.ring.remainingPercent ?? provider.primaryWindow?.remainingPercent
}

func headlineRemaining(_ provider: UsageProvider) -> Double? {
    headlineRemaining(provider, order: UserDefaults.standard.string(forKey: KeptOrder.ringsKey(provider.id)))
}

private func headlineRing(_ provider: UsageProvider) -> GaugeRing? {
    keptGauge(provider, order: UserDefaults.standard.string(forKey: KeptOrder.ringsKey(provider.id)))?.rows.first?.ring
}

// Whether that limit was read too long ago to look current.
func headlineIsStale(_ provider: UsageProvider, merged: [UsageProvider]) -> Bool {
    headlineRing(provider).map { provider.isStale($0, merged: merged) } ?? provider.isStale
}

// Whether that limit is at the alert line, as its card has it.
func headlineIsLow(_ provider: UsageProvider, alertAtUsed: Double) -> Bool {
    if let ring = headlineRing(provider) { return ring.isLow(at: alertAtUsed) }
    guard let window = provider.primaryWindow, let used = window.usedPercent else { return false }
    return used >= alertAtUsed && !window.isExpired()
}

func ringResetDate(_ ring: GaugeRing) -> Date? {
    resetMoment(day: ring.resetDate, time: ring.resetsAt)
}

extension GaugeRing {
    // At the alert line. An old reading counts too: until its reset a limit
    // only runs down. One from before the reset says nothing about it now.
    func isLow(at alertAtUsed: Double, now: Date = Date()) -> Bool {
        usedPercent >= alertAtUsed && ringResetDate(self).map { $0 > now } ?? true
    }
}

// That moment as it is written: a day where only the day is known.
func ringResetWhen(_ ring: GaugeRing) -> String? {
    if let day = parseResetDate(ring.resetDate) { return day.formatted(.dateTime.month(.abbreviated).day().locale(AppLanguage.current.locale)) }
    return parseISO8601(ring.resetsAt).map { resetDateTime($0) }
}

private func ringResetText(_ ring: GaugeRing, capitalized: Bool, now: Date = Date()) -> String {
    guard let date = ringResetDate(ring), let when = ringResetWhen(ring) else {
        return tr(capitalized ? "Not started yet" : "not started yet")
    }
    if date < now { return tr(capitalized ? "Awaiting refresh" : "awaiting refresh") }
    return tr(capitalized ? "Resets %@" : "resets %@", when)
}

// Where each of a plan's limits stands now. One whose window has ended since
// the reading has nothing to say, and one whose own source has gone quiet only
// bad news: it can't be any better by now.
func limitPaces(_ rows: [GaugeRow], merged: [UsageProvider], alertAtUsed: Double, now: Date = Date()) -> [(row: GaugeRow, pace: LimitPace)] {
    rows.compactMap { row in
        let reset = ringResetDate(row.ring)
        if let reset, reset <= now { return nil }
        // A day on its own says when to look again, not how fast time runs out.
        let dayOnly = row.ring.resetDate != nil && row.ring.resetsAt == nil
        let pace = LimitPace(remaining: row.ring.remainingPercent, resetsAt: reset,
                             windowSeconds: dayOnly ? nil : row.ring.durationSeconds, alertAtUsed: alertAtUsed, now: now)
        if let source = merged.first(where: { $0.id == row.ring.source }),
           source.state != "ready" || source.isStale(at: now) && pace.state == .steady { return nil }
        return (row, pace)
    }
}

private func cardFreshness(_ provider: UsageProvider) -> String {
    if provider.isAwaited { return provider.awaitedText }
    if provider.state != "ready" { return tr(provider.sourceKind == "manual" ? "Awaiting entry" : "Unavailable") }
    guard let date = provider.updatedDate else { return tr(provider.isStale ? "Stale" : "Waiting") }
    if provider.primaryWindow?.isExpired() == true { return tr("Previous cycle") + " · " + shortDateTime(date) }
    if provider.lastObservation { return readingAge(-date.timeIntervalSinceNow) }
    return provider.sourceKind == "manual" ? tr("Updated %@", localDateTime(date)) : freshnessText(date)
}

// The tooltip of a limit that is older than its card: its age, the time itself
// and what brings a newer one.
private func olderNote(_ source: UsageProvider) -> String {
    [cardFreshness(source), source.updatedDate.map { tr("Updated %@", localDateTime($0)) },
     source.passive == true && source.id.hasPrefix("claude") ? tr("Open /usage in Claude Code to update.") : nil]
        .compactMap { $0 }.joined(separator: "\n")
}

// One plan as a card: its rings, the number that matters most, every other
// limit on a line of its own, then when it resets and what was used today.
// Every card is the same size whatever it holds.
struct GaugeCard: View {
    let provider: UsageProvider
    // Sources whose only limit is a ring on this card.
    let merged: [UsageProvider]
    // The used share, in percent, at which a limit takes the alert colour.
    let alertAtUsed: Double
    // Whether the card may offer to keep itself current. The notch closes when
    // the pointer leaves it, which is no place for a question.
    var offersKeepCurrent = false
    // Opens this plan's page from a click on the dial between its rings; a
    // click elsewhere on the card is taken with the hold that moves it.
    let openDetails: () -> Void

    @AppStorage private var storedArrangement: String
    // The order the user keeps this card's lines in.
    @AppStorage private var storedOrder: String
    @AppStorage(GlassTint.preferenceKey) private var glassTint = GlassTint.standard
    @AppStorage(ResetCycle.preferenceKey) private var cycleSeconds = ResetCycle.standard
    @ObservedObject private var sources = SourcesModel.shared
    @State private var highlighted: String?
    @State private var hoveredRow: String?
    @State private var clockHovered = false
    // The line whose reset the bar shows: the one last clicked, then each in
    // turn. `chosen` counts clicks, so that clicking the same line again
    // restarts the wait.
    @State private var current: String?
    @State private var chosen = 0
    // The line being dragged, and the place it would take if let go now.
    @State private var draggedRow: String?
    @State private var dropIndex: Int?
    @State private var keepCurrentAsked = 0

    init(provider: UsageProvider, merged: [UsageProvider] = [], alertAtUsed: Double, offersKeepCurrent: Bool = false,
         openDetails: @escaping () -> Void) {
        self.offersKeepCurrent = offersKeepCurrent
        self.provider = provider
        self.merged = merged
        self.alertAtUsed = alertAtUsed
        self.openDetails = openDetails
        _storedArrangement = AppStorage(wrappedValue: "", "gauge.arrangement.\(provider.id)")
        _storedOrder = AppStorage(wrappedValue: "", KeptOrder.ringsKey(provider.id))
    }

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.cardHeld) private var cardHeld

    private var arrangedGauge: (gauge: UsageGauge, rows: [GaugeRow])? { keptGauge(provider, order: storedOrder) }
    private var gauge: UsageGauge? { arrangedGauge?.gauge }
    private var palette: GaugePalette {
        GaugePalette(provider: provider, merged: merged, gauge: gauge, alertAtUsed: alertAtUsed, dark: colorScheme == .dark)
    }
    private var tint: Color { palette.tint }
    private var update: ToolUpdate? { sources.update(for: provider) }
    // While its limits are missing or old. Current, the card needs no help, and
    // the way back is on the Sources page.
    private var claudeLine: ClaudeLine? {
        provider.lacksCurrentLimits ? sources.claudeLine(for: provider) : nil
    }
    private func ringColor(pool: Int, index: Int) -> Color { palette.ring(pool: pool, index: index) }

    var body: some View {
        GaugeInspection(provider: provider, merged: merged, rows: arrangedGauge?.rows ?? [], hovered: $highlighted) { reading in
            card(reading)
        }
    }

    private func card(_ reading: GaugeReading) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            header
            if let (gauge, rows) = arrangedGauge {
                GaugeDial(
                    gauge: gauge,
                    arrangement: gaugeArrangement(gauge, stored: storedArrangement),
                    color: ringColor,
                    isOlder: { palette.older($0) != nil },
                    reading: reading,
                    hovered: $highlighted,
                    onTap: { slot in
                        if let row = rows.first(where: { $0.slot == slot }) { choose(row, reading) } else { openDetails() }
                    }
                )
                .frame(width: 136, height: 108)
                .frame(maxWidth: .infinity)
                .padding(.top, 4)
                // An old reading stays visible but must not look current.
                .opacity(provider.isStale ? 0.45 : 1)
                // Its numbers go grey instead: faint text is hard to read, and
                // the line under the bar says how old they are.
                readouts(gauge, rows: rows, reading: reading)
                    // Midway between a third line and the rule under it.
                    .overlay(alignment: .bottomLeading) { if rows.count < 4 { keepCurrent.offset(y: 6) } }
            } else {
                fallback
            }
            Spacer(minLength: 0)
            if let pace = reading.comparison {
                PaceCaption(pace: pace)
                    .frame(height: 14)
                    .padding(.bottom, 1)
                    .allowsHitTesting(false)
            }
            Rectangle().fill(Color.primary.opacity(0.08)).frame(height: 1)
            infoLines(reading)
            footer(reading)
        }
        .padding(EdgeInsets(top: 13, leading: 13, bottom: 7, trailing: 13))
        .frame(width: gaugeCardWidth, height: gaugeCardHeight, alignment: .topLeading)
        .background(GlassCardBackground(tint: glassTint))
        .overlay(GlassSheen())
        .contentShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .task(id: CycleKey(rows: arrangedGauge?.rows.map(\.key) ?? [], current: current, chosen: chosen,
                           paused: clockHovered || reading.comparing, seconds: cycleSeconds)) {
            if !reading.comparing { await cycle() }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel([provider.cardTitle, spokenSummary(reading), update?.summary].compactMap { $0 }.joined(separator: ", "))
        .accessibilityHint(tr("Open quota and token details"))
        .accessibilityAddTraits(.isButton)
        .accessibilityAction { openDetails() }
        // The dots at the foot of the card are inside this one element.
        .accessibilityActions {
            ForEach(arrangements, id: \.rawValue) { option in
                Button(option.title) { storedArrangement = option.rawValue }
            }
            if offersKeepCurrent, let claudeLine, claudeLine.isOn || claudeLine.canTurnOn {
                Button(claudeLine.isOn ? tr("Keep it current") + ": " + tr("Undo") : tr("Keep it current")) { keepCurrentAsked += 1 }
            }
        }
    }

    private var header: some View {
        HStack(spacing: 8) {
            GlassLogo(provider: provider)
            VStack(alignment: .leading, spacing: 1) {
                Text(provider.localCardName ?? provider.plainName).font(.system(size: 13, weight: .semibold)).lineLimit(1).minimumScaleFactor(0.85)
                Text(subtitle).font(.system(size: 11)).foregroundStyle(.secondary).lineLimit(1)
            }
            Spacer(minLength: 0)
            if let update { UpdateMark(update: update) }
            // A plan in order says nothing; an old reading says so below.
            if provider.state != "ready" {
                Circle().fill(providerHealthColor(provider)).frame(width: 7, height: 7)
            }
        }
        .frame(height: 32)
    }

    // On a card what the user calls the account goes on the plan line, where
    // it has room.
    private var subtitle: String {
        let plan = provider.plan ?? tr("Usage")
        if provider.localCardName != nil {
            return provider.sourceKind == "remote_snapshot" ? tr("Cloud Sync") : provider.plan ?? tr("This Mac")
        }
        // A synced card says where it was read, and its plan when that is known:
        // which computer it is matters more than a plan nobody knows.
        if provider.deviceID != nil { return [provider.plan, provider.accountLabel].compactMap { $0 }.joined(separator: " · ") }
        if let alias = provider.accountLabel, !alias.isEmpty {
            return provider.isCloudCard && provider.plan == nil ? alias : plan + " · " + alias
        }
        return plan
    }

    // Anything that should restart the reset bar's rotation timer. Used as
    // a .task id, so a change here cancels the old loop and starts fresh.
    private struct CycleKey: Equatable {
        let rows: [String]
        let current: String?
        let chosen: Int
        let paused: Bool
        let seconds: Int
    }

    // The line the reset bar is showing; falls back to the top line if the
    // one we had went away (e.g. a limit the collector stopped sending).
    private func currentRow(_ rows: [GaugeRow], reading: GaugeReading? = nil) -> GaugeRow? {
        if let reading, reading.comparing { return reading.focused }
        return rows.first { $0.key == current } ?? rows.first
    }

    // A click on a ring or line. Bumping `chosen` resets the cycle timer
    // even when the same line is clicked again.
    private func choose(_ row: GaugeRow, _ reading: GaugeReading) {
        reading.togglePin(row)
        current = row.key
        chosen += 1
    }

    // After the chosen line has been shown for a full interval, the bar
    // moves on to the next one. Every click, and the pointer leaving the
    // bar, starts the interval over; while the pointer is on the bar, it
    // stays put.
    private func cycle() async {
        guard let rows = arrangedGauge?.rows, rows.count > 1, cycleSeconds > 0, !clockHovered else { return }
        try? await Task.sleep(for: .seconds(cycleSeconds))
        guard !Task.isCancelled else { return }
        withAnimation(.easeOut(duration: 0.2)) {
            current = nextRowKey(after: currentRow(rows)?.key, in: rows.map(\.key))
        }
    }

    // The first line is the headline and carries its full name; the lines
    // under it are abbreviated. Any line can be dragged to another's place,
    // and clicking one puts the reset bar on it. The line the bar is on is
    // named in its colour.
    private func readouts(_ gauge: UsageGauge, rows: [GaugeRow], reading: GaugeReading) -> some View {
        let shown = Array(rows.prefix(4))
        let marked = rows.count > 1 ? currentRow(rows, reading: reading)?.key : nil
        return VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(shown.enumerated()), id: \.element.key) { position, row in
                Group {
                    if position == 0 {
                        // The clock only where the name keeps its size beside it.
                        ViewThatFits(in: .horizontal) {
                            headline(gauge, row, marked: row.key == marked, clock: true)
                            headline(gauge, row, marked: row.key == marked, clock: false)
                        }
                        .frame(height: readoutHeroHeight)
                    } else {
                        HStack(spacing: 5) {
                            RingSwatch(color: ringColor(pool: row.pool, index: row.index))
                            Text(gaugeRowLabel(gauge, pool: row.pool, ring: row.ring))
                                .foregroundStyle(row.key == marked ? ringColor(pool: row.pool, index: row.index) : Color.secondary)
                                .lineLimit(1)
                            Spacer(minLength: 4)
                            palette.sign(row.ring, size: 9.5)
                            Text(formatPercent(row.ring.remainingPercent))
                                .fontWeight(.semibold).monospacedDigit()
                                .foregroundStyle(palette.number(pool: row.pool, ring: row.ring))
                        }
                        .font(.system(size: 11.5))
                        .frame(height: readoutRowHeight)
                    }
                }
                .padding(.horizontal, 5)
                .background(RoundedRectangle(cornerRadius: 6).fill(Color.primary.opacity(reading.focused?.slot == row.slot ? 0.08 : 0)))
                .overlay(alignment: .leading) {
                    grip(hero: position == 0)
                        .opacity(shown.count > 1 && (draggedRow == row.key || draggedRow == nil && hoveredRow == row.key) ? 1 : 0)
                }
                .overlay(alignment: dropEdge(position, in: shown)) { dropMark(position) }
                .padding(.horizontal, -5)
                .opacity(draggedRow == row.key ? 0.35 : 1)
                .contentShape(Rectangle())
                .help(palette.older(row.ring).map(olderNote) ?? "")
                .onHover { hover(row, $0) }
                .onTapGesture { choose(row, reading) }
                .gesture(rowDrag(row, in: rows, shown: shown.count))
            }
        }
        .frame(height: readoutHeroHeight + 3 * readoutRowHeight, alignment: .top)
        .coordinateSpace(name: readoutSpace)
        .animation(.easeOut(duration: 0.18), value: storedOrder)
        .animation(.easeOut(duration: 0.2), value: marked)
    }

    private func headline(_ gauge: UsageGauge, _ row: GaugeRow, marked: Bool, clock: Bool) -> some View {
        HStack(alignment: .firstTextBaseline) {
            Text(gaugeHeroCaption(gauge, pool: row.pool, ring: row.ring))
                .font(.system(size: 12)).lineLimit(1).minimumScaleFactor(0.85)
                .foregroundStyle(marked ? ringColor(pool: row.pool, index: row.index) : Color.secondary)
            Spacer(minLength: 6)
            palette.sign(row.ring, size: 13, clock: clock)
            Text(formatPercent(row.ring.remainingPercent))
                .font(.system(size: 24, weight: .semibold)).monospacedDigit()
                .foregroundStyle(palette.number(pool: row.pool, ring: row.ring))
        }
    }

    private let readoutHeroHeight: CGFloat = 30
    private let readoutRowHeight: CGFloat = 18
    private let readoutSpace = "readouts"

    // Shown at the edge of the line the pointer is on, and of the line being
    // dragged: the lines can be picked up. It sits midway between the edge
    // of the card and the text, and on the first line level with the name,
    // which keeps to the foot of the large number.
    private func grip(hero: Bool) -> some View {
        GripDots()
            .foregroundStyle(.tertiary)
            .offset(x: -4, y: hero ? 5.5 : 0)
            .allowsHitTesting(false)
    }

    // A dragged line lands above the line it is moved up to and below the
    // line it is moved down to.
    private func dropEdge(_ position: Int, in shown: [GaugeRow]) -> Alignment {
        let from = shown.firstIndex { $0.key == draggedRow } ?? 0
        return position > from ? .bottom : .top
    }

    // The thin brand-coloured line showing where a dragged line will land.
    private func dropMark(_ position: Int) -> some View {
        Capsule().fill(tint).frame(height: 2)
            .opacity(draggedRow != nil && dropIndex == position ? 1 : 0)
            .allowsHitTesting(false)
    }

    // Drag a line up or down to reorder the card's limits; the new order is
    // saved per source and also re-nests the rings on the dial.
    private func rowDrag(_ row: GaugeRow, in rows: [GaugeRow], shown: Int) -> some Gesture {
        DragGesture(minimumDistance: 4, coordinateSpace: .named(readoutSpace))
            .onChanged { value in
                // The whole card is being moved; the line stays where it is.
                guard !cardHeld else {
                    draggedRow = nil
                    dropIndex = nil
                    return
                }
                draggedRow = row.key
                highlighted = nil
                let target = rowIndex(at: value.location.y, firstHeight: readoutHeroHeight, rowHeight: readoutRowHeight, count: shown)
                dropIndex = rows[target].key == row.key ? nil : target
            }
            .onEnded { _ in
                if let to = dropIndex, let from = rows.firstIndex(where: { $0.key == row.key }) {
                    // A limit missing from this reading keeps its place.
                    storedOrder = KeptOrder.encode(KeptOrder.merging(moved(rows.map(\.key), from: from, to: to),
                                                                     into: KeptOrder.decode(storedOrder)))
                }
                draggedRow = nil
                dropIndex = nil
            }
    }

    // Pointer over a line lights up its ring on the dial. Skipped mid-drag
    // so the dial doesn't flicker as the line passes over others.
    private func hover(_ row: GaugeRow, _ inside: Bool) {
        if inside { hoveredRow = row.key } else if hoveredRow == row.key { hoveredRow = nil }
        guard draggedRow == nil else { return }
        if inside { highlighted = row.slot } else if highlighted == row.slot { highlighted = nil }
    }

    // A source with no limit to draw: its balance or token count instead. One
    // that still waits for its reading keeps the place of its ring.
    private var fallback: some View {
        VStack(alignment: .leading, spacing: 4) {
            if provider.isAwaited {
                RingMark(remaining: 0, color: tint, lineWidth: 9.5)
                    .frame(width: 87, height: 87)
                    .frame(maxWidth: .infinity, minHeight: 108)
                    .padding(EdgeInsets(top: 4, leading: 0, bottom: 6, trailing: 0))
            } else {
                Spacer(minLength: 0)
                Text(summaryValue)
                    .font(.system(size: 30, weight: .semibold)).monospacedDigit()
                    .foregroundStyle(provider.state == "ready" ? tint : Color.secondary)
                    .lineLimit(1).minimumScaleFactor(0.6)
                Text(summaryLabel).font(.system(size: 12)).foregroundStyle(.secondary).lineLimit(2)
            }
            if let limitsNote {
                Text(limitsNote)
                    .font(.system(size: 12)).foregroundStyle(.secondary)
                    .lineLimit(5).minimumScaleFactor(0.9)
                    .padding(.top, provider.isAwaited ? 0 : 6)
            }
            keepCurrent.padding(.top, 4)
            Spacer(minLength: 0)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .frame(height: 198)
    }

    @ViewBuilder private var keepCurrent: some View {
        if offersKeepCurrent, let claudeLine, let card = provider.claudeLineCard {
            KeepCurrent(card: card, line: claudeLine, onCard: true, asked: keepCurrentAsked)
        }
    }

    // Why there is no limit to draw, and what would bring one. It is written
    // out here, where there is room; a line under the bar cuts it short.
    private var limitsNote: String? {
        guard gauge == nil, provider.state != "ready" || provider.sourceKind == "session_logs" else { return nil }
        // True from the press on, not from the collector's next round.
        if claudeLine?.isOn == true { return tr("The remaining quota appears with Claude Code’s next reply in a terminal.") }
        // A command such as /usage stays in one piece at the end of a line.
        return provider.message.map { trCollectorMessage($0).replacing(#/\/(?=[a-z])/#, with: "/\u{2060}") }
    }

    private var summaryValue: String {
        guard provider.state == "ready" else { return "—" }
        if let balance = provider.balance { return formatBalance(balance) }
        if let tokens = provider.tokenUsage?.totalTokens { return formatTokens(tokens) }
        return "—"
    }

    private var summaryLabel: String {
        guard provider.state == "ready" else { return tr(provider.sourceKind == "manual" ? "Awaiting entry" : "No reading") }
        if provider.balance != nil { return tr("balance") }
        if provider.tokenUsage != nil { return tr("tokens") }
        return tr("No quota window")
    }

    private func infoLines(_ reading: GaugeReading) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Group {
                if let (gauge, rows) = arrangedGauge {
                    resetMeter(gauge, currentRow(rows, reading: reading) ?? rows[0], reading: reading)
                } else if provider.isAwaited || limitsNote != nil {
                    // Said above already.
                    Color.clear
                } else {
                    HStack(spacing: 6) {
                        Image(systemName: "clock").font(.system(size: 10)).foregroundStyle(.secondary)
                        Text(provider.state == "ready" ? quotaResetCaption(provider) : tr("No reading yet"))
                            .font(.system(size: 11.5)).lineLimit(1).minimumScaleFactor(0.82)
                    }
                }
            }
            .frame(height: 19)
            statusLine(reading)
                .font(.system(size: 11.5))
                .lineLimit(1).minimumScaleFactor(0.82)
                .frame(maxWidth: .infinity, minHeight: 19, maxHeight: 19, alignment: .leading)
                // Beside the age of an old reading, the time itself.
                .help(olderLimit(reading).map { olderNote($0.source) }
                    ?? [provider.lastObservation ? provider.updatedDate.map { tr("Updated %@", localDateTime($0)) } : nil,
                        provider.message.map(trCollectorMessage)].compactMap { $0 }.joined(separator: "\n"))
        }
        .padding(.top, 6)
    }

    // One line for how the plan is doing: at its pace, short of it, or read
    // too long ago to say.
    @ViewBuilder private func statusLine(_ reading: GaugeReading) -> some View {
        if provider.isDegraded || provider.lastObservation || provider.sourceKind == "manual" {
            HStack(spacing: 4) {
                // Without a reading the line above has the clock.
                if gauge != nil { Image(systemName: "clock").font(.system(size: 10)) }
                Text(savedHint ?? cardFreshness(provider))
            }
            .foregroundStyle(provider.needsAttention ? AnyShapeStyle(warningText) : AnyShapeStyle(.secondary))
        } else if let (row, source) = olderLimit(reading) {
            // Behind a name there is no room for the date of a cycle that is
            // over; the tooltip has it.
            let over = source.primaryWindow?.isExpired(now: reading.now) == true
            HStack(spacing: 4) {
                Image(systemName: "clock").font(.system(size: 10))
                Text(named(row, over ? tr("Previous cycle") : cardFreshness(source)))
            }
            .foregroundStyle(.secondary)
        } else if let (row, pace) = speaker(reading) {
            Text(named(row, pace.line)).foregroundStyle(pace.state.marked ? alertText : pace.state == .fast ? warningText : .secondary)
        } else {
            Text(verbatim: " ")
        }
    }

    // The limit the status line is about, with its pace.
    private func speaker(_ reading: GaugeReading) -> (GaugeRow, LimitPace)? {
        guard let rows = arrangedGauge?.rows else { return nil }
        let paces = limitPaces(rows, merged: merged, alertAtUsed: alertAtUsed, now: reading.now)
        guard let index = speaking(paces.map(\.pace)) else { return nil }
        let (row, pace) = paces[index]
        return pace.state == .steady && !pace.measured ? nil : (row, pace)
    }

    // The limit under the pointer, or else the one the bar is on, where it is
    // older than the card: the line gives its age then.
    private func olderLimit(_ reading: GaugeReading) -> (row: GaugeRow, source: UsageProvider)? {
        guard let rows = arrangedGauge?.rows, let row = reading.focused ?? currentRow(rows),
              let source = palette.older(row.ring) else { return nil }
        // A bar that stays on the first line must not keep a warning about
        // another limit from being seen.
        if reading.focused == nil, current == nil, let (other, pace) = speaker(reading), other.key != row.key, pace.state != .steady { return nil }
        return (row, source)
    }

    // Any limit but the one that heads the card is named.
    private func named(_ row: GaugeRow, _ words: String) -> String {
        guard let gauge, row.key != arrangedGauge?.rows.first?.key else { return words }
        return phrases([gaugeRowLabel(gauge, pool: row.pool, ring: row.ring), words])
    }

    // How long until a limit resets: a bar that starts full and runs down,
    // and the time left beside it. It shows the limit last clicked and then
    // each in turn; the date itself is shown only while the pointer rests on
    // the bar.
    private func resetMeter(_ gauge: UsageGauge, _ row: GaugeRow, reading: GaugeReading) -> some View {
        let resetsAt = ringResetDate(row.ring)
        let clock = resetClock(resetsAt: resetsAt, windowSeconds: row.ring.durationSeconds,
                               now: reading.now, format: localizedShortDuration)
        let name = gaugeLongName(gauge, pool: row.pool, ring: row.ring)
        let detail = [name, ringResetText(row.ring, capitalized: false, now: reading.now)]
            + (row.ring.billingCaption.map { [$0] } ?? [])
            + (resetsAt.map { $0 > reading.now } == true ? [tr("%@ left", clock.countdown)] : [])
        let projection = reading.projections[row.slot]
        return HStack(spacing: 8) {
            ResetBar(share: reading.markers[row.slot]?.timeRemaining ?? clock.share,
                     color: ringColor(pool: row.pool, index: row.index), projection: projection)
            Text(clock.countdown)
                .font(.system(size: 11.5)).monospacedDigit().foregroundStyle(.secondary)
                .frame(minWidth: 44, alignment: .trailing)
        }
        .contentShape(Rectangle())
        .onHover { clockHovered = $0 }
        // Above the bar, whatever height the text takes.
        .overlay(alignment: .topLeading) {
            Color.clear.frame(height: 0).overlay(alignment: .bottomLeading) {
                if clockHovered {
                    Text(detail.joined(separator: " · ") + (projection.map { "\n" + $0.descriptionText } ?? ""))
                        .font(.system(size: 11.5))
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.horizontal, 8).padding(.vertical, 4)
                        .background(RoundedRectangle(cornerRadius: 7).fill(Color(white: colorScheme == .dark ? 0.17 : 1)))
                        .overlay(RoundedRectangle(cornerRadius: 7).strokeBorder(Color.primary.opacity(0.14), lineWidth: 1))
                        .frame(width: gaugeCardWidth - 26, alignment: .leading)
                        .padding(.bottom, 4)
                        .allowsHitTesting(false)
                }
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(detail.joined(separator: ", "))
    }

    // Saved figures grow old until their own tool is opened. What to do has the
    // wide line then, and their age the one with the dots. Today's tokens are
    // worth less here, and the source's page has them as well.
    private var savedHint: String? {
        guard ["local_cache", "status_line"].contains(provider.sourceKind), provider.isStale else { return nil }
        if claudeLine?.isOn == true { return tr("Updates from a Claude Code terminal.") }
        return provider.message.map(trCollectorMessage)
    }

    private var detailLine: String {
        if savedHint != nil { return cardFreshness(provider) }
        var parts: [String] = []
        if let token = provider.tokenUsage ?? provider.tokenEstimates?.first(where: { $0.periodId == "today" }), let total = token.totalTokens {
            let lead = menuTokenCaption(basis: token.basis, period: token.periodId, say: tr)
            let approximate = token.estimated == true && !lead.hasSuffix("≈") ? "≈" : ""
            parts.append(lead + approximate + tr("%@ tokens", formatTokens(total)))
        }
        if let balance = provider.balance, provider.sourceKind != "manual" {
            parts.append(balance.unit.uppercased() == "CREDITS" ? tr("%@ credits", formatBalance(balance)) : formatBalance(balance))
        }
        // Every card has the same lines, so that none jumps when one fills in.
        if parts.isEmpty, provider.state == "ready", gauge != nil { parts.append(tr("Today") + " · —") }
        return parts.isEmpty ? " " : parts.joined(separator: " · ")
    }

    private func footer(_ reading: GaugeReading) -> some View {
        HStack(spacing: 6) {
            Text(detailLine)
                .foregroundStyle(.secondary)
                .lineLimit(1).minimumScaleFactor(0.85)
                .help(provider.updatedDate.map(freshnessText) ?? "")
            Spacer(minLength: 0)
            if let rows = arrangedGauge?.rows, let row = currentRow(rows, reading: reading),
               let projection = reading.projections[row.slot] {
                ProjectionCaption(projection: projection, includeSource: false)
                    .layoutPriority(1)
            }
            if let gauge, !arrangements.isEmpty { arrangementDots(gauge) }
            Image(systemName: "chevron.forward").foregroundStyle(tint).help(tr("Open quota and token details"))
        }
        .font(.system(size: 10.5))
        .frame(height: 24)
        .padding(.top, 2)
    }

    // The ways this card's rings can be laid out, where there is a choice.
    private var arrangements: [GaugeArrangement] {
        guard let gauge, gauge.views.count > 1 else { return [] }
        return gauge.views.compactMap(GaugeArrangement.init(rawValue:))
    }

    // One dot per arrangement this card offers; the choice is kept per source.
    private func arrangementDots(_ gauge: UsageGauge) -> some View {
        let current = gaugeArrangement(gauge, stored: storedArrangement)
        return HStack(spacing: 2) {
            ForEach(arrangements, id: \.rawValue) { option in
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

    private func spokenSummary(_ reading: GaugeReading) -> String {
        guard let gauge else {
            return [provider.isAwaited ? nil : "\(summaryValue) \(summaryLabel)", limitsNote, cardFreshness(provider)]
                .compactMap { $0 }.joined(separator: ", ")
        }
        let limits = gauge.pools.enumerated().flatMap { poolIndex, pool in
            pool.rings.enumerated().map { index, ring in
                let pace = reading.markers["\(poolIndex)-\(index)"]
                let forecast = reading.projections["\(poolIndex)-\(index)"]?.descriptionText
                return gaugeLongName(gauge, pool: poolIndex, ring: ring) + " " + tr("%@ remaining", formatPercent(ring.remainingPercent))
                    + (palette.older(ring).map { ", " + cardFreshness($0) } ?? "")
                    + ", " + ringResetText(ring, capitalized: false, now: reading.now)
                    + (pace.map { ", " + $0.targetText + ", " + $0.gapText } ?? "")
                    + (forecast.map { ", " + $0 } ?? "")
            }
        }
        // Of an old reading only bad news can still be said.
        let pace = speaker(reading).flatMap { provider.isStale && $0.1.state == .steady ? nil : named($0.0, $0.1.line) }
        return (limits + [pace, cardFreshness(provider)].compactMap { $0 }).joined(separator: ", ")
    }
}

extension View {
    // Draws a card at its design size, then scales it, layout included, so a
    // scaled card takes up the space it looks like it does.
    func cardScaled(_ scale: CGFloat) -> some View {
        scaleEffect(scale, anchor: .topLeading)
            .frame(width: gaugeCardWidth * scale, height: gaugeCardHeight * scale, alignment: .topLeading)
    }
}

// Lists use the visual stack order, including any deliberately split stacks.
func inKeptOrder(_ providers: [UsageProvider], _ stored: String, accountsTogether: Bool = false) -> [UsageProvider] {
    if accountsTogether { return cardStacks(providers, order: stored).flatMap(\.cards) }
    return orderedCards(providers, by: KeptOrder.decode(stored))
}

// Pay-as-you-go sources, under the plan cards. No ring: a balance has no
// whole to take a share of.
private struct PrepaidBalanceStrip: View {
    let providers: [UsageProvider]

    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            Text(tr("Pay-as-you-go"))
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

// A pay-as-you-go source: what is left and how long it lasts, on one line. A
// click opens the rest.
struct PrepaidBalanceItem: View {
    let provider: UsageProvider
    @State private var showDetails = false
    @State private var pointed = false
    @AppStorage(GlassTint.preferenceKey) private var glassTint = GlassTint.standard
    @Environment(\.colorScheme) private var colorScheme

    private var accent: Color { providerQuotaTint(provider, dark: colorScheme == .dark) }
    private var isReady: Bool { provider.state == "ready" }

    private var balanceText: String {
        guard isReady, let balance = provider.balance else { return "—" }
        return formatBalance(balance)
    }

    private var caption: String {
        guard isReady else { return provider.isAwaited ? provider.awaitedText : tr("Unavailable") }
        // Without a balance there is no spend to track either.
        guard provider.balance != nil else { return tr("No balance reported") }
        let spend = provider.spend?.value
        return menuPrepaidCaption(
            runwayDays: spend?.runwayDays,
            spend: spend.map(formatSpend),
            periodSeconds: spend?.periodSeconds,
            since: parseISO8601(spend?.since)?.formatted(.dateTime.month(.abbreviated).day().locale(AppLanguage.current.locale)),
            say: tr, locale: AppLanguage.current.locale
        )
    }

    var body: some View {
        Button { showDetails = true } label: {
            HStack(spacing: 9) {
                GlassLogo(provider: provider, size: 28, playing: pointed)
                VStack(alignment: .leading, spacing: 2) {
                    Text(provider.cardTitle).font(.system(size: 12, weight: .semibold)).lineLimit(1).minimumScaleFactor(0.88)
                    Text(caption)
                        .font(.system(size: 10))
                        .foregroundStyle(isReady || provider.isAwaited ? Color.secondary : Color.orange)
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
                // As on a card, a balance in order says nothing.
                if provider.isDegraded { Circle().fill(providerHealthColor(provider)).frame(width: 7, height: 7) }
            }
            .padding(.horizontal, 13)
            .padding(.vertical, 10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(GlassCardBackground(cornerRadius: 12, tint: glassTint))
            .overlay(GlassSheen(cornerRadius: 12))
            .contentShape(RoundedRectangle(cornerRadius: 12))
        }
        .buttonStyle(.plain)
        .onHover { pointed = $0 }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(([provider.cardTitle, "\(tr("balance")) \(balanceText)", caption]
            + (provider.isStale && isReady ? [tr("Stale")] : [])).joined(separator: ", "))
        .accessibilityHint(tr("Open balance details"))
        .help(tr("View %@ balance and collection details", provider.cardTitle))
        .popover(isPresented: $showDetails, arrowEdge: .trailing) {
            VStack(spacing: 0) {
                HStack {
                    Text(tr("Provider details")).font(.system(size: 12, weight: .semibold))
                    Spacer()
                    Button(tr("Done")) { showDetails = false }.buttonStyle(.borderless)
                }.padding(14)
                Divider()
                ScrollView { ProviderRow(provider: provider).padding(12) }
                    .frame(maxHeight: 420)
            }
            .frame(width: 390)
        }
    }
}

// One plan in full: every limit with its meter, then balance, details, readings
// and tokens. The plan's page and the popovers all show this.
struct ProviderRow: View {
    let provider: UsageProvider
    // Off where the page shows every token layer on its own.
    var showsTokens = true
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
        let priorities: [(String, String?)] = [
            ("session_logs", "today"), ("api_usage", "today"), ("api_usage", nil),
            ("session_logs", "weekly_cycle"), ("session_logs", nil),
            ("synced_logs", nil), ("quota_percentage", nil)
        ]
        for (basis, period) in priorities {
            if let match = estimates.first(where: { $0.basis == basis && (period == nil || $0.periodId == period) }) {
                return match
            }
        }
        return nil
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
                                  reportPace: provider.readings?.isEmpty != false && accountBaseID(provider.id) != "antigravity",
                                  showReset: accountBaseID(provider.id) != "antigravity" || window.resetsAt != nil)
                    }
                }
            }
            if let balance = provider.balance {
                HStack {
                    // The collector labels a balance in English; see `namedBalance`.
                    Label(tr(balance.unit.uppercased() == "CREDITS" ? "Credits" : "Balance"), systemImage: "wallet.pass")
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
                DisclosureGroup(tr("Source readings")) {
                    VStack(alignment: .leading, spacing: 12) {
                        ForEach(readings) { reading in SourceReadingView(reading: reading) }
                    }.padding(.top, 8)
                }
                .disclosureGroupStyle(WholeLineDisclosure())
                .font(.system(size: 10))
            }

            if let message = provider.message, !message.isEmpty {
                // A note on a healthy, current source is information, not a warning.
                Label(trCollectorMessage(message), systemImage: provider.needsAttention ? "clock.badge.exclamationmark" : "info.circle")
                    .font(.system(size: 9))
                    .foregroundStyle(
                        provider.isAwaited ? Color.secondary
                            : provider.state != "ready" ? Color.red
                            : provider.needsAttention ? Color.orange : Color.secondary
                    )
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if showsTokens, !modelTokens.isEmpty {
                Divider()
                    .opacity(0.55)
                VStack(alignment: .leading, spacing: 7) {
                    if let usage = preferredTokenEstimate,
                       usage.periodId == "today",
                       let total = usage.totalTokens {
                        HStack {
                            Text(tr("OBSERVED TOKENS TODAY"))
                            Spacer()
                            Text(formatTokens(total))
                                .font(.system(size: 10, weight: .semibold, design: .rounded))
                                .monospacedDigit()
                        }
                        .font(.system(size: 8, weight: .semibold))

                        if let input = usage.inputTokens,
                           let output = usage.outputTokens {
                            Text(tr("Input %@ + output %@", formatTokens(input), formatTokens(output)))
                                .font(.system(size: 8))
                                .foregroundStyle(.secondary)
                        }
                    }

                    Text(
                        preferredTokenEstimate?.periodId == "today"
                            ? tr("MODEL TOKENS TODAY")
                            : tr("MODEL TOKENS")
                    )
                        .font(.system(size: 8, weight: .semibold))
                        .tracking(0.7)
                        .foregroundStyle(.secondary)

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
                Text(provider.cardTitle)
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
                // Without a reading there is no time to give.
                if !provider.isAwaited {
                    Text(provider.updatedDate.map { date in
                        provider.sourceKind == "manual" ? tr("Updated %@", localDateTime(date)) : freshnessText(date)
                    } ?? tr("update time unknown"))
                        .font(.system(size: 8))
                        .foregroundStyle(
                            provider.state != "ready" ? Color.red
                                : provider.needsAttention ? Color.orange : Color.secondary
                        )
                }
            }
        }
    }

    private var primaryValue: String {
        if let remaining = headlineRemaining(provider) {
            return tr("%@ left", formatPercent(remaining))
        }
        if let balance = provider.balance {
            return formatBalance(balance)
        }
        return "—"
    }

    private var stateLabel: String {
        if provider.isAwaited { return provider.awaitedText }
        switch provider.state {
        case "ready": return provider.lastObservation ? tr("Last reading") : tr("Live")
        case "needs_configuration": return tr("Needs setup")
        case "auth_error": return tr("Sign-in required")
        default: return tr("Connection error")
        }
    }
}

// One limit on a plan's page: what is left, a meter, the reset and the pace.
private struct WindowRow: View {
    let window: UsageWindow
    let accent: Color
    let reportPace: Bool
    let showReset: Bool
    // The one line at which a number turns red, here as on the cards.
    @AppStorage(PreferenceKey.notificationThreshold) private var alertAtUsed = 80

    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            HStack(alignment: .firstTextBaseline) {
                Text(trLimitName(window.label))
                    .font(.system(size: 11, weight: .semibold))
                Spacer()
                if let remaining = window.remainingPercent {
                    let low = (window.usedPercent ?? 0) >= Double(alertAtUsed) && !window.isExpired()
                    if low { LowMark(size: 9.5) }
                    Text(tr("%@ left", formatPercent(remaining)))
                        .font(.system(size: 11, weight: .semibold))
                        .monospacedDigit()
                        .foregroundStyle(low ? alertText : .primary)
                }
            }

            if let remaining = window.remainingPercent {
                GeometryReader { geometry in
                    ZStack(alignment: .leading) {
                        Capsule().fill(Color.primary.opacity(0.15))
                        Capsule().fill(accent)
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

// The source's own names and units, with the rounded percentages in full on hover.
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
                row(trLimitName(window.label), window.usedPercent == nil ? percent : tr("%@ used", percent)).help(original)
                if let reset = parseISO8601(window.resetsAt) {
                    row(tr("Resets"), localDateTime(reset))
                }
            }
            ForEach(reading.details, id: \.label) { detail in
                row(detail.label, detail.value)
            }
            if let message = reading.message {
                Text(trCollectorMessage(message)).foregroundStyle(.secondary)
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
            let ratio = cached / model.tokens * 100
            if ratio.isFinite, ratio >= 0, ratio <= 1_000 {
                let share = Int(ratio.rounded())
                text += " · " + tr("%d%% cached", share)
            }
        }
        return text
    }

    var body: some View {
        HStack(spacing: 7) {
            Text(
                model.periodId == "today"
                    ? tr("Today · local")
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

// A plan's mark on a tinted plate, or its short name where there is no mark, with
// the account's number on the corner when there is more than one.
struct ProviderLogo: View {
    let id: String
    let name: String
    let shortName: String
    let accent: String
    var accountNumber: Int?
    var deviceMark: DeviceMark?
    let size: CGFloat

    init(provider: UsageProvider, size: CGFloat = 32) {
        self.init(id: provider.id, name: provider.name, shortName: provider.shortName, accent: provider.accent, size: size)
        accountNumber = provider.accountNumber
        deviceMark = provider.deviceMark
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
        .accountBadge(accountNumber, size: size * 0.5, fill: color, overhang: size * 0.1)
        .deviceBadge(deviceMark, size: size * 0.5, fill: color, overhang: size * 0.1)
        .help(name)
    }
}

// The quota alerts already sent: one for each limit and threshold, with the
// reset of the cycle it was sent in, so that a limit alerts once a cycle.
struct QuotaAlertLog: Equatable {
    // The reset in seconds since 1970; 0 for a limit that reports none.
    private(set) var sent: [String: Double] = [:]

    // How far under the threshold a limit has to fall before it may alert
    // again in the same cycle. A reading that hovers at the line would
    // otherwise alert every time it crosses.
    static let slack = 3.0
    // Sources report the same reset a little differently from read to read.
    static let sameCycle: TimeInterval = 3_600

    init(sent: [String: Double] = [:]) {
        self.sent = sent
    }

    // The list earlier versions kept: "provider:window:threshold:reset".
    init(earlier entries: [String]) {
        for entry in entries {
            let parts = entry.split(separator: ":", maxSplits: 3, omittingEmptySubsequences: false)
            guard parts.count == 4 else { continue }
            sent[parts[0...2].joined(separator: ":")] = parseISO8601(String(parts[3]))?.timeIntervalSince1970 ?? 0
        }
    }

    static func key(provider: String, window: String, threshold: Int) -> String {
        "\(provider):\(window):\(threshold)"
    }

    // Whether a limit is due an alert at this reading. One that has fallen
    // clear of the threshold is forgotten, and alerts again when it is back.
    mutating func isDue(_ key: String, usedPercent: Double, threshold: Double, reset: Date?) -> Bool {
        guard usedPercent.isFinite else { return false }
        guard usedPercent >= threshold else {
            if usedPercent < threshold - Self.slack { sent[key] = nil }
            return false
        }
        guard let last = sent[key] else { return true }
        return abs((reset?.timeIntervalSince1970 ?? 0) - last) >= Self.sameCycle
    }

    mutating func noteSent(_ key: String, reset: Date?) {
        sent[key] = reset?.timeIntervalSince1970 ?? 0
    }
}

func shortDateTime(_ date: Date) -> String {
    date.formatted(.dateTime.month(.abbreviated).day().hour().minute().locale(AppLanguage.current.locale))
}

// When a limit resets, written one way on every line of a page. The year is
// there only when it is not this one.
func resetDateTime(_ date: Date, now: Date = Date()) -> String {
    let style = Date.FormatStyle.dateTime.month(.abbreviated).day().hour().minute().locale(AppLanguage.current.locale)
    return Calendar.current.isDate(date, equalTo: now, toGranularity: .year) ? date.formatted(style) : date.formatted(style.year())
}

// "Updated 5m ago", and the date itself once that says more.
func freshnessText(_ date: Date) -> String {
    let seconds = max(0, Date().timeIntervalSince(date))
    if seconds < 60 { return tr("updated just now") }
    if seconds < 3_600 { return tr("updated %dm ago", Int(seconds / 60)) }
    if seconds < 86_400 { return tr("updated %dh ago", Int(seconds / 3_600)) }
    return localDateTime(date)
}

// French sets a narrow no-break space before the sign, as its wording does.
func formatPercent(_ value: Double?) -> String {
    guard let value, value.isFinite, abs(value) < Double(Int.max / 2) else { return "—" }
    return "\(Int(value.rounded()))" + (AppLanguage.current == .french ? "\u{202F}%" : "%")
}

// When a limit is renewed, as a line of its own. Past the time, the reading is
// from before the reset and the next one is awaited.
private func resetText(_ value: String?) -> String {
    guard let date = parseISO8601(value) else {
        return tr("No reset time provided")
    }
    if date < Date() {
        return tr("Awaiting refresh")
    }
    return tr("Resets %@", resetDateTime(date))
}

// When a limit is renewed. A source that only knows the day (a hand-kept Muse
// reading) sends no time, and the limit holds until that day is over.
func resetMoment(day: String?, time: String?) -> Date? {
    guard let day = parseResetDate(day) else { return parseISO8601(time) }
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = .current
    guard let next = calendar.date(byAdding: .day, value: 1, to: day) else { return nil }
    return calendar.startOfDay(for: next)
}

// The start of that day here, not in UTC: a day on its own is the user's own day,
// and the collector takes it the same way.
private func parseResetDate(_ value: String?) -> Date? {
    UsageTimestamp.localDate(value)
}

private func resetLabel(_ window: UsageWindow) -> String {
    if let date = parseResetDate(window.resetDate) {
        return tr("Resets %@", date.formatted(.dateTime.month(.abbreviated).day().locale(AppLanguage.current.locale)))
    }
    return resetText(window.resetsAt)
}

// A straight line through the cycle so far. Nothing is said right after a reset,
// when a single request would already "run out in an hour".
func paceForWindow(
    _ window: UsageWindow,
    now: Date = Date()
) -> WindowPace? {
    guard
        let percent = window.usedPercent,
        percent.isFinite,
        percent >= 0,
        let duration = window.durationSeconds,
        duration.isFinite,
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
    // A limit not touched yet has no pace, and one used up has run its course.
    guard projectedPercent.isFinite, projectedPercent >= 0.5, percent < 100 else { return nil }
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

// A moment ahead: "in 12m", "in 3.5h", or the date.
func futureText(_ date: Date) -> String {
    let seconds = date.timeIntervalSinceNow
    guard seconds.isFinite else { return localDateTime(date) }
    if seconds < 3_600 {
        return tr("in %dm", max(1, Int(max(0, seconds) / 60)))
    }
    if seconds < 86_400 {
        let hours = seconds / 3_600
        return tr("in %@h", formatCompactNumber(hours))
    }
    return localDateTime(date)
}

private final class LockedFormatter<Formatter>: @unchecked Sendable {
    private let lock = NSLock()
    private let formatter: Formatter
    init(_ formatter: Formatter) { self.formatter = formatter }
    func with<Result>(_ body: (Formatter) -> Result) -> Result {
        lock.lock()
        defer { lock.unlock() }
        return body(formatter)
    }
}

private let localDateFormatter: LockedFormatter<DateFormatter> = {
    let formatter = DateFormatter()
    formatter.dateStyle = .medium
    formatter.timeStyle = .short
    return LockedFormatter(formatter)
}()

func localDateTime(_ date: Date) -> String {
    let locale = AppLanguage.current.locale
    return localDateFormatter.with { formatter in
        formatter.locale = locale
        return formatter.string(from: date)
    }
}

// The dot on a card: red can't be read, orange is old, green is current. Grey is
// on its way, or old with nothing wrong.
func providerHealthColor(_ provider: UsageProvider) -> Color {
    if provider.isAwaited { return .secondary }
    if provider.state != "ready" { return .red }
    if provider.needsAttention { return .orange }
    if provider.lastObservation { return .secondary }
    return .green
}

func providerQuotaTint(_ provider: UsageProvider, dark: Bool) -> Color {
    BrandAssets.tint(id: provider.id, fallback: provider.accent, dark: dark)
}

private func paceColor(_ level: Int) -> Color {
    switch level {
    case 2: return alertText
    case 1: return warningText
    default: return .secondary
    }
}

func formatBalance(_ balance: UsageBalance) -> String {
    formatBalance(value: balance.value, unit: balance.unit, approximate: balance.approximate == true)
}

// An unknown unit is shown as the source wrote it, after the number. Money
// keeps its cents, as on the web dashboard: "$8.4" reads as a rounded figure.
func formatBalance(value amount: Double, unit: String, approximate: Bool = false) -> String {
    let isMoney = ["USD", "CNY"].contains(unit.uppercased())
    let value = formatCompactNumber(amount, minimumFractionDigits: isMoney ? 2 : 0, maximumFractionDigits: 2)
    let mark = approximate ? "≈" : ""
    switch unit.uppercased() {
    case "USD": return "\(mark)$\(value)"
    case "CNY": return "\(mark)¥\(value)"
    case "CREDITS": return mark + value
    case "TOKENS": return mark + tr("%@ tokens", value)
    default: return "\(mark)\(value) \(unit.uppercased())"
    }
}

// A spend too small for two decimals is not nothing.
func formatSpend(_ spend: UsageSpend) -> String {
    spend.amount > 0 && spend.amount < 0.01
        ? "<" + formatBalance(value: 0.01, unit: spend.unit)
        : formatBalance(value: spend.amount, unit: spend.unit)
}

// Written as the web dashboard writes them, in every language: in full below
// ten thousand, then K with one decimal and M, B and T with two. The unit is
// chosen after rounding, so 999,950 is 1M and not 1,000K.
func formatTokens(_ value: Double) -> String {
    guard value.isFinite else { return "—" }
    guard value >= 10_000 else { return formatCompactNumber(value, maximumFractionDigits: 0) }
    let units: [(symbol: String, size: Double, decimals: Int)] = [("K", 1e3, 1), ("M", 1e6, 2), ("B", 1e9, 2), ("T", 1e12, 2)]
    func rounded(_ unit: (symbol: String, size: Double, decimals: Int)) -> Double {
        let step = pow(10, Double(unit.decimals))
        return (value / unit.size * step).rounded() / step
    }
    let unit = units.first { rounded($0) < 1_000 } ?? units[units.count - 1]
    return formatCompactNumber(rounded(unit), maximumFractionDigits: unit.decimals) + unit.symbol
}

// NumberFormatter is expensive to create; guarding a single shared instance
// with a lock keeps formatting fast and thread-safe from any actor or test.
private let compactNumberFormatter: LockedFormatter<NumberFormatter> = {
    let formatter = NumberFormatter()
    formatter.numberStyle = .decimal
    return LockedFormatter(formatter)
}()

func formatCompactNumber(
    _ value: Double,
    minimumFractionDigits: Int = 0,
    maximumFractionDigits: Int = 1
) -> String {
    guard value.isFinite else { return "—" }
    let locale = AppLanguage.current.locale
    return compactNumberFormatter.with { formatter in
        formatter.locale = locale
        formatter.minimumFractionDigits = minimumFractionDigits
        formatter.maximumFractionDigits = maximumFractionDigits
        return formatter.string(from: NSNumber(value: value)) ?? "\(value)"
    }
}

private func basisLabel(_ basis: String) -> String {
    switch basis {
    case "api_usage": return tr("API · account")
    case "session_logs": return tr("Logs · local")
    case "synced_logs": return tr("Cloud Sync") + " · UTC"
    case "quota_percentage": return tr("Quota · calibrated")
    default: return tr("Other")
    }
}

private func basisColor(_ basis: String) -> Color {
    switch basis {
    case "api_usage": return .green
    case "session_logs", "synced_logs": return .blue
    case "quota_percentage": return .orange
    default: return .secondary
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
// Per probe. Generous, because nothing waits on it but the collector's start:
// a login shell with a lot to load can take seconds.
private let nodeProbeTimeout: TimeInterval = 10

// Enough of a version number to compare it with the floor.
struct NodeVersion: Comparable, CustomStringConvertible {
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

// What the search came up with. The best version that was too old is kept so the
// message can name it.
struct NodeDiscovery {
    let nodeURL: URL?
    let nodeVersion: NodeVersion?
    let bestRejectedVersion: NodeVersion?

    // The private copy, from before this version of the app. It does for now,
    // but nobody else would ever update it.
    func isOutdatedCopy(path: String = privateNodePath(), release: PrivateNodeRelease = .forThisMac) -> Bool {
        guard let nodeVersion, nodeURL?.path == path, let current = NodeVersion.parse(release.version) else { return false }
        return nodeVersion < current
    }
}

// Without Node.js the search is repeated every minute for as long as there is
// none. Its last step starts a login shell, which loads the user's whole
// profile, so once that has come up empty it is taken again only every ten
// minutes. Node.js installed where the other steps look is found at once.
struct LoginShellPace {
    private var cameUpEmpty: Date?

    func isDue(now: Date = Date()) -> Bool {
        cameUpEmpty.map { now.timeIntervalSince($0) >= 600 } ?? true
    }

    mutating func asked(found: Bool, now: Date = Date()) {
        cameUpEmpty = found ? nil : now
    }
}

/// `discoverNodeRuntime` for callers on the main thread. Its probes start
/// processes and wait for them, so it runs on a queue that may block.
func findNodeRuntime(
    environment: [String: String] = ProcessInfo.processInfo.environment,
    askingLoginShell: Bool = true
) async -> NodeDiscovery {
    await withCheckedContinuation { continuation in
        DispatchQueue.global(qos: .userInitiated).async {
            continuation.resume(returning: discoverNodeRuntime(environment: environment, askingLoginShell: askingLoginShell))
        }
    }
}

/// Locates a Node.js runtime able to run the bundled collector. Probes, in
/// order: the USAGE_HUB_NODE override, Homebrew and system paths, nvm,
/// mise, asdf, Volta, nodenv and fnm installs (newest first), then the login
/// shell's PATH, and last the private copy this app or install.sh fetched.
/// install.sh looks in the same places.
/// The first candidate whose `--version` meets the floor wins; the best
/// rejected version is kept for the failure message.
private func discoverNodeRuntime(
    environment: [String: String],
    askingLoginShell: Bool
) -> NodeDiscovery {
    let home = FileManager.default.homeDirectoryForCurrentUser.path
    let candidateGroups: [() -> [String]] = [
        {
            let override = environment["USAGE_HUB_NODE"]?
                .trimmingCharacters(in: .whitespaces) ?? ""
            return override.isEmpty ? [] : [override]
        },
        { ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/opt/local/bin/node"] },
        // Homebrew's node@24 and the like are in no PATH unless linked.
        { ["/opt/homebrew/opt", "/usr/local/opt"].flatMap { versionManagerNodeCandidates(installRoot: $0, prefix: "node@") } },
        { versionManagerNodeCandidates(installRoot: "\(home)/.nvm/versions/node") },
        { versionManagerNodeCandidates(installRoot: "\(home)/.local/share/mise/installs/node") },
        { versionManagerNodeCandidates(installRoot: "\(home)/.asdf/installs/nodejs") },
        { versionManagerNodeCandidates(installRoot: "\(home)/.volta/tools/image/node") },
        { versionManagerNodeCandidates(installRoot: "\(home)/.nodenv/versions") },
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
        { askingLoginShell ? loginShellNodePath().map { [$0] } ?? [] : [] },
        // Last: a Node.js the user installed is always preferred.
        { [privateNodePath(home: home)] },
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
func versionManagerNodeCandidates(
    installRoot: String,
    prefix: String = "",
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
            guard entry.hasPrefix(prefix) else { return nil }
            // "node@24" names a line, and a line alone is no version.
            let number = entry.dropFirst(prefix.count)
            guard let version = NodeVersion.parse(prefix.isEmpty ? entry : number + ".0") else { return nil }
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
    // A profile may greet its user first; the answer comes last.
    guard let path = output.split(whereSeparator: \.isNewline).last(where: { $0.hasPrefix("/") }).map(String.init) else { return nil }
    // Version managers may answer with a per-session symlink (fnm's
    // fnm_multishells directory) that disappears while the collector is
    // still running; keep the real binary it points at instead.
    return URL(fileURLWithPath: path).resolvingSymlinksInPath().path
}

/// Runs a command and returns what it printed; nil when it can't be run,
/// fails, or takes longer than `timeout`, in which case it is killed. Blocks
/// the calling thread for that long at most.
func capturedOutput(
    of executablePath: String,
    arguments: [String],
    timeout: TimeInterval = nodeProbeTimeout
) -> String? {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: executablePath)
    process.arguments = arguments
    let stdout = Pipe()
    defer { try? stdout.fileHandleForReading.close() }
    process.standardOutput = stdout
    process.standardError = FileHandle.nullDevice
    let exited = DispatchSemaphore(value: 0)
    process.terminationHandler = { _ in exited.signal() }
    do {
        try process.run()
    } catch {
        return nil
    }
    guard exited.wait(timeout: .now() + timeout) == .success else {
        NSLog("Gave up on %@ after %.0f seconds", executablePath, timeout)
        // Process gives each child a process group of its own, so this also
        // ends whatever a login shell was stuck waiting for.
        let pid = process.processIdentifier
        if pid > 0 {
            kill(-pid, SIGKILL)
            kill(pid, SIGKILL)
        }
        return nil
    }
    guard process.terminationStatus == 0 else { return nil }
    // Everything it printed is in the pipe by now. Don't read to the end of
    // the file: a login shell can leave behind a background process that
    // holds the pipe open for as long as it runs.
    let descriptor = stdout.fileHandleForReading.fileDescriptor
    _ = fcntl(descriptor, F_SETFL, O_NONBLOCK)
    var buffer = [UInt8](repeating: 0, count: 65_536)
    var count: Int
    repeat {
        count = read(descriptor, &buffer, buffer.count)
    } while count < 0 && errno == EINTR
    guard count > 0 else { return nil }
    return String(bytes: buffer[..<count], encoding: .utf8)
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
            withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700]
        )
        try? fileManager.setAttributes([.posixPermissions: 0o700], ofItemAtPath: directory.path)
        let attributes = try? fileManager.attributesOfItem(atPath: logURL.path)
        let size = (attributes?[.size] as? NSNumber)?.intValue ?? 0
        if attributes == nil || size > collectorLogMaxBytes {
            try writePrivateAtomically(Data(), to: logURL)
        } else if attributes?[.type] as? FileAttributeType == .typeRegular {
            try? fileManager.setAttributes([.posixPermissions: 0o600], ofItemAtPath: logURL.path)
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

extension CollectorFailure {
    // The sentence the window shows. The log is named only where the collector
    // got far enough to write to it.
    var message: String {
        let floor = "\(minimumNodeVersion.major).\(minimumNodeVersion.minor)"
        switch self {
        case .nodeMissing(nil):
            return tr("BurnRings needs Node.js %@ or newer, and this Mac has none.", floor)
        case .nodeMissing(let newest?):
            return tr("BurnRings needs Node.js %@ or newer. The newest on this Mac is %@.", floor, newest)
        case .launchFailed:
            return tr("The collector could not be started. See %@", collectorLogDisplayPath)
        case .exited(let status):
            return tr("The collector stopped (exit status %@). See %@", String(status), collectorLogDisplayPath)
        case .notAnswering:
            return tr("The collector stopped answering and is being restarted. See %@", collectorLogDisplayPath)
        case .portInUse:
            return tr("Port %@ is in use by another program, so the collector cannot start. Quit that program; the app tries again every minute.", String(collectorPort))
        }
    }
}

// Whether anything accepts connections on a port of this Mac. A collector
// started there would fail, or, where the other program listens on every
// address, take the connections meant for it.
func loopbackPortIsTaken(_ port: UInt16) -> Bool {
    guard port > 0 else { return false }
    let descriptor = socket(AF_INET, SOCK_STREAM, 0)
    guard descriptor >= 0 else { return false }
    defer { close(descriptor) }
    _ = fcntl(descriptor, F_SETFL, O_NONBLOCK)
    var address = sockaddr_in()
    address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
    address.sin_family = sa_family_t(AF_INET)
    address.sin_port = port.bigEndian
    address.sin_addr.s_addr = inet_addr("127.0.0.1")
    let connected = withUnsafePointer(to: &address) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
            connect(descriptor, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
        }
    }
    if connected == 0 { return true }
    guard errno == EINPROGRESS else { return false }
    // Nobody refusing within half a second is a listener too busy to accept.
    let deadline = ProcessInfo.processInfo.systemUptime + 0.5
    var waiting = pollfd(fd: descriptor, events: Int16(POLLOUT), revents: 0)
    var ready: Int32 = 0
    while true {
        let remainingMs = Int32(max(1, ((deadline - ProcessInfo.processInfo.systemUptime) * 1000).rounded(.up)))
        ready = poll(&waiting, 1, remainingMs)
        if ready < 0 && errno == EINTR && ProcessInfo.processInfo.systemUptime < deadline { continue }
        break
    }
    guard ready > 0 else { return ready == 0 }
    var failure: Int32 = 0
    var length = socklen_t(MemoryLayout<Int32>.size)
    guard getsockopt(descriptor, SOL_SOCKET, SO_ERROR, &failure, &length) == 0 else { return false }
    return failure == 0
}

// Whether a collector answers on the port, whoever started it.
private func bundledCollectorIsHealthy() async -> Bool {
    guard let url = URL(string: "\(collectorOrigin)/healthz") else {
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

// What the collector is started with. An app opened from the Finder or at login
// has launchd's PATH, with no Node.js on it, and the tools npm installs (codex,
// claude) begin with `#!/usr/bin/env node`. So the folder of the Node.js in use
// goes first, then the two folders Homebrew and npm put commands in.
//
// The app's private Node.js is the exception. It runs the collector, and its
// folder goes last: a tool the collector starts keeps whatever Node.js it
// would find without this app, and gets this one only when there is no other.
func collectorEnvironment(
    _ inherited: [String: String], nodeURL: URL, ownerPID: Int32,
    privateNode: String = privateNodePath()
) -> [String: String] {
    let nodeFolder = nodeURL.deletingLastPathComponent().path
    let usual = ["/opt/homebrew/bin", "/usr/local/bin"]
        + (inherited["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin").split(separator: ":").map(String.init)
    var folders: [String] = []
    for folder in nodeURL.path == privateNode ? usual + [nodeFolder] : [nodeFolder] + usual
    where !folders.contains(folder) {
        folders.append(folder)
    }
    return inherited.merging([
        "PATH": folders.joined(separator: ":"),
        "USAGE_HUB_HOST": "127.0.0.1",
        "USAGE_HUB_PORT": String(collectorPort),
        // Lets the collector stop itself if this app is killed without the
        // chance to stop it, so a later launch never adopts stale code.
        "USAGE_HUB_DESKTOP": "1",
        "USAGE_HUB_OWNER_PID": String(ownerPID),
    ]) { _, bundledValue in bundledValue }
}

// Starts the collector that ships inside the app, with its output in the log.
// Throws a `CollectorFailure` when it can't.
private func launchBundledCollector(
    with discovery: NodeDiscovery,
    portTaken: Bool,
    resourceURL: URL,
    id: UUID,
    onExit: @escaping CollectorExitHandler
) throws -> Process {
    let collectorURL = resourceURL
        .appendingPathComponent("collector", isDirectory: true)
        .appendingPathComponent("server.mjs")
    guard
        let nodeURL = discovery.nodeURL,
        let nodeVersion = discovery.nodeVersion
    else {
        throw CollectorFailure.nodeMissing(newest: discovery.bestRejectedVersion.map(String.init(describing:)))
    }
    guard !portTaken else { throw CollectorFailure.portInUse }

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
    process.environment = collectorEnvironment(
        ProcessInfo.processInfo.environment, nodeURL: nodeURL,
        ownerPID: ProcessInfo.processInfo.processIdentifier
    )
    process.standardOutput = logHandle ?? FileHandle.nullDevice
    process.standardError = logHandle ?? FileHandle.nullDevice
    process.terminationHandler = { child in
        onExit(id, child.terminationStatus)
    }
    do {
        try process.run()
        return process
    } catch {
        try? logHandle?.close()
        NSLog(
            "Bundled collector failed to start: %@",
            String(describing: error)
        )
        throw CollectorFailure.launchFailed
    }
}

// The reset of a plan's main limit, for one line under its name.
private func quotaResetCaption(_ provider: UsageProvider) -> String {
    guard let window = provider.primaryWindow else { return tr("No quota window") }
    if let reset = parseISO8601(window.resetsAt), reset >= Date() {
        return tr("Resets %@", resetDateTime(reset))
    }
    if accountBaseID(provider.id) == "antigravity", window.resetsAt == nil { return tr("No active reset") }
    return resetLabel(window)
}

// Buttons for the apps that can only be opened, shown under the cards when the
// user asked for them and the app is installed.
struct UsageAppShortcuts: View {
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
            }.buttonStyle(.borderless).help(tr("Open %@ to check usage", title))
        }
    }
}

// The small window a click on the desktop widget opens: one plan, in full.
private struct WidgetPoolDetail: View {
    @ObservedObject var store: UsageStore
    let poolID: String
    var body: some View {
        ScrollView {
            if let provider = store.providers.first(where: { $0.id == poolID }) {
                VStack(alignment: .leading, spacing: 10) {
                    Text(provider.id == "claude-fable" ? tr("Claude · Fable weekly allowance") : provider.name).font(.title3.bold())
                    if provider.id == "claude" { Text(tr("Subscription allowance · Claude Code")).font(.caption) }
                    ProviderRow(provider: provider)
                }.padding(16)
            } else {
                Text(store.isRefreshing || store.lastUpdated == nil
                    ? tr("Loading quota pool…") : tr("This quota pool is no longer available."))
                    .padding()
            }
        }.frame(minWidth: 380, minHeight: 320)
    }
}

// Dashboard window that keeps background-drag convenience everywhere except
// inside interactive drag regions (card reordering, card order list, card rail).
@MainActor
private final class DashboardWindow: NSWindow {
    override func sendEvent(_ event: NSEvent) {
        if event.type == .leftMouseDown {
            isMovableByWindowBackground = !NoWindowDragRegistry.contains(point: event.locationInWindow, in: self)
        } else if event.type == .leftMouseUp {
            isMovableByWindowBackground = true
        }
        super.sendEvent(event)
    }
}

extension NSWindow {
    // The window as it is drawn now, for a demo's pictures. The frame view, so
    // that the picture has the window's buttons.
    func picture() -> NSBitmapImageRep? {
        contentView?.layoutSubtreeIfNeeded()
        guard let view = contentView?.superview ?? contentView,
              let bitmap = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { return nil }
        view.cacheDisplay(in: view.bounds, to: bitmap)
        return bitmap
    }
}

// The app outside SwiftUI: the dashboard window, the menu bar item, the notch
// panel, the Dock icon and the bundled collector. SwiftUI's own scenes can't do
// any of these the way a background app needs them.
@MainActor
private final class UsageMenuBarDelegate: NSObject, NSApplicationDelegate, UNUserNotificationCenterDelegate {
    private(set) lazy var store = UsageStore()
    private var dashboardWindow: NSWindow?
    private var dashboardCloseObserver: NSObjectProtocol?
    private var poolWindow: NSWindow?
    private var defaultsObserver: NSObjectProtocol?
    private var syncObserver: AnyCancellable?
    private var readingObserver: AnyCancellable?
    private var activeObserver: NSObjectProtocol?
    private var previewWindow: NSWindow?
    private var collectorSupervisor: CollectorSupervisor?
    private let networkWatch = NetworkWatch()
    private lazy var nodeFetcher = makeNodeFetcher()
    private var collectorHealthTimer: Timer?
    private var collectorStart: Task<Void, Never>?
    private var collectorStoppedAt: Date?
    private var quitTimer: Timer?
    private var statusItem: NSStatusItem?
    private var popover: NSPopover?
    private var statusUpdateCancellable: AnyCancellable?
    private var notchPanel: NotchPanelController?

    // The dashboard window: the system's glass with the desktop showing
    // through, following the system's light and dark. It opens wide enough
    // for five cards in a row where the screen allows it, and can be resized
    // or taken full screen.
    private func makeDashboardWindow(title: String, opening page: PanelPage = .overview,
                                     section: SettingsSection = .general) -> NSWindow {
        // Five cards in a row beside the sidebar.
        let width = min(1400, (NSScreen.main?.visibleFrame.width ?? 1400) - 40)
        // Tall enough for the sidebar to show every page without scrolling.
        let height = min(690, (NSScreen.main?.visibleFrame.height ?? 690) - 40)
        let window = DashboardWindow(
            contentRect: NSRect(x: 0, y: 0, width: width, height: height),
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered, defer: false
        )
        window.title = title
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.isMovableByWindowBackground = true
        window.isOpaque = false
        window.backgroundColor = .clear
        window.collectionBehavior.insert(.fullScreenPrimary)
        window.contentMinSize = NSSize(width: 520, height: 420)
        window.isReleasedWhenClosed = false
        show(page, section: section, in: window, sized: NSSize(width: width, height: height))
        window.center()
        return window
    }

    // Gives a dashboard window its pages, opened on one of them.
    private func show(_ page: PanelPage, section: SettingsSection, in window: NSWindow, sized size: NSSize) {
        window.contentView = NSHostingView(rootView: MenuBarPanel(store: store, style: .window, opening: page, section: section)
            .modifier(SpeaksChosenLanguage(rebuilds: false)))
        // Taking the view on shrinks the window to what the view asks for.
        window.setContentSize(size)
    }

    func applicationWillFinishLaunching(_ notification: Notification) {
        // The dashboard window is opened on every launch; do not also bring
        // back whatever windows were open at the last quit.
        UserDefaults.standard.register(defaults: ["NSQuitAlwaysKeepsWindows": false])
        #if DEBUG
        DemoDriver.keepLivePreferences()
        #endif
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        if !ProcessInfo.processInfo.arguments.contains("--demo") {
            // Quit in the middle of a sign-in: back to the mode before it.
            SignInConsent.shared.restore()
            store.collectorSwitch = { [weak self] on in self?.setBundledCollector(running: on) }
            store.startNodeDownload = { [weak self] in self?.nodeFetcher.start() }
            networkWatch.start { [weak self] in self?.nodeFetcher.networkIsBack() }
            store.showWindow = { [weak self] in
                self?.popover?.performClose(nil)
                self?.showDashboard()
            }
            // Collecting switched off stays off: the collector isn't started.
            PrivacyNetworkMode.startAutomatically(policy: NetworkConsent.file)
            do {
                try NetworkConsent(PrivacyNetworkMode.stored() ?? .localOnly,
                                   vendors: NetworkConsent.vendorQueries()).save()
                if !store.collectionStopped { configureBundledCollector(reportingTo: store) }
            } catch {
                DesktopPreferences.shared.issue = tr("Could not save the private connection settings.")
                store.setCollecting(false)
            }
        }
        if !ProcessInfo.processInfo.arguments.contains("--demo") {
            AppAppearance.applyStored()
            UNUserNotificationCenter.current().delegate = self
            if !Updater.shared.reopenedByItself { showDashboard() }
            #if DEBUG
            if let folder = DemoDriver.liveFolder, let dashboardWindow { DemoDriver.follow(folder, window: dashboardWindow) }
            #endif
            updateMenuVisibility()
            DesktopPreferences.shared.shareLanguageWithWidget()
            if NetworkConsent.allowsFeeds { Updater.shared.start() }
            defaultsObserver = NotificationCenter.default.addObserver(forName: UserDefaults.didChangeNotification, object: nil, queue: .main) { [weak self] _ in
                Task { @MainActor in
                    self?.store.circleBackground.stopIfChanged()
                    self?.nodeFetcher.settingsChanged()
                    AppAppearance.applyStored()
                    self?.updateMenuVisibility()
                    // The order of the cards is one of the settings.
                    self?.updateStatusItem()
                    DesktopPreferences.shared.shareLanguageWithWidget()
                }
            }
            // Whatever synced, by hand, in the background or by signing in, and
            // whoever was removed: the cards of the other Macs come from the collector's next answer.
            syncObserver = CloudSyncClient.shared.$status.map(\.shared).removeDuplicates().dropFirst().sink { [weak self] _ in
                Task { @MainActor in await self?.store.refresh() }
            }
            // With each reading, about once a minute: what the collector synced
            // meanwhile and, while somebody is at this app, what the other Macs sent.
            readingObserver = store.$lastUpdated.removeDuplicates().dropFirst().sink { [weak self] _ in
                Task { @MainActor in
                    if Self.isInFront { self?.catchUpOnSync() } else { await CloudSyncClient.shared.keepUp() }
                }
            }
            activeObserver = NotificationCenter.default.addObserver(forName: NSApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
                Task { @MainActor in
                    self?.store.refreshLaunchAtLoginStatus()
                    await self?.store.refreshNotificationAuthorizationOnActivation()
                    Updater.shared.checkOnActivation()
                    self?.catchUpOnSync()
                    // Back from Terminal, perhaps with a newer version in place.
                    await SourcesModel.shared.lookForUpdates(after: 10)
                }
            }
        }
        if ProcessInfo.processInfo.arguments.contains("--demo") {
            // `--demo-page` opens the demo on a page: settings, a settings
            // section (general, appearance, otherPlaces, sources), prepaid,
            // tokens, history, or the id of a plan.
            let arguments = ProcessInfo.processInfo.arguments
            // `--demo-script steps.json` plays clicks, drags and keys against
            // the window and quits, in a debug build; see DemoDriver. A script
            // that is wrong ends the app here, before a window opens.
            #if DEBUG
            let script = DemoDriver.requestOrExit(in: arguments)
            #endif
            // `--demo-appearance light` or `dark`, whatever the Mac is set to,
            // so that the documentation's screenshots come out the same anywhere.
            if let flag = arguments.firstIndex(of: "--demo-appearance"), arguments.indices.contains(flag + 1) {
                NSApp.appearance = NSAppearance(named: arguments[flag + 1] == "light" ? .aqua : .darkAqua)
            }
            let plans = store.cardProviders.map(\.id), prepaid = store.providers.filter(\.isPrepaid).map(\.id)
            func pages() -> [String] { DemoPlace.names(plans: plans, prepaid: prepaid) }
            func place(_ named: String?) -> DemoPlace? { DemoPlace(named, plans: plans, prepaid: prepaid) }
            let asked = arguments.firstIndex(of: "--demo-page").flatMap { arguments.indices.contains($0 + 1) ? arguments[$0 + 1] : nil }
            guard let opening = place(asked) else {
                // A picture of the overview under another page's name helps nobody.
                FileHandle.standardError.write(Data("\"\(asked ?? "")\" is no page of the demo; the pages are \(pages().joined(separator: ", "))\n".utf8))
                exit(2)
            }
            let window = makeDashboardWindow(title: "\(store.displayName) — Demo", opening: opening.page, section: opening.section)
            // `--demo-width 640` and `--demo-height 1400` draw the demo window
            // that many points wide and tall; a tall one shows what a page
            // otherwise keeps under the fold.
            func points(_ flag: String) -> Double? {
                arguments.firstIndex(of: flag).flatMap { arguments.indices.contains($0 + 1) ? Double(arguments[$0 + 1]) : nil }
            }
            let size = window.contentLayoutRect.size
            let defaultWidth: CGFloat = opening.page == .connect ? 560 : size.width
            let defaultHeight: CGFloat = opening.page == .connect ? 660 : size.height
            window.setContentSize(NSSize(width: points("--demo-width").map { max(520, $0) } ?? defaultWidth,
                                         height: points("--demo-height").map { max(420, $0) } ?? defaultHeight))
            window.makeKeyAndOrderFront(nil)
            // Out of the pointer's reach: wherever it happens to rest, a picture
            // shows no hover.
            if arguments.contains("--demo-export") { window.setFrameOrigin(NSPoint(x: 0, y: -10_000)) }
            NSApp.activate(ignoringOtherApps: true)
            previewWindow = window
            #if DEBUG
            if let script {
                // A script's `page` step opens a page as `--demo-page` does,
                // in a view made anew, at the size the window has. It takes
                // the names of the pages a demo has; the League is not one.
                // Its `notch` step puts up the notch panel, which the demo
                // otherwise leaves out, and opens it as
                // `aiusage-dashboard://notch` does.
                DemoDriver(script, window: window, pages: pages, openPage: { [unowned self] name in
                    guard let place = place(name) else { return }
                    show(place.page, section: place.section, in: window, sized: window.contentRect(forFrameRect: window.frame).size)
                }, showNotch: { [unowned self] open in
                    guard open else {
                        notchPanel?.stop()
                        notchPanel = nil
                        return .done
                    }
                    if notchPanel == nil {
                        notchPanel = NotchPanelController(store: store, onAnyScreen: true)
                        notchPanel?.start()
                    }
                    guard let notchPanel, notchPanel.isRunning else { return .noScreen }
                    // Held open for the rest of the run, wherever the pointer goes.
                    notchPanel.open(holdingFor: 86_400)
                    return notchPanel.isOpen ? .done : .steppingAside
                }).start()
            }
            #endif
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
                // `--demo-menu-bar all` makes the picture one of the menu bar
                // item, which a demo otherwise leaves out, on a plain ground;
                // `notched` is the one plan it shows beside a notch.
                let menuBar = arguments.firstIndex(of: "--demo-menu-bar").flatMap { arguments.indices.contains($0 + 1) ? arguments[$0 + 1] : nil }
                // A moment for pages that lay out again once they know their width.
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [store] in
                    var picture = menuBar == nil ? window.picture() : nil
                    if let menuBar {
                        NSApp.effectiveAppearance.performAsCurrentDrawingAppearance {
                            let item = menuBarImage(menuBarPlans(store.menuBarProviders, leastLeftOnly: menuBar == "notched"),
                                                    merged: { store.mergedSources(into: $0) })
                            let ground = NSImage(size: item.size)
                            ground.lockFocus()
                            NSColor.windowBackgroundColor.setFill()
                            NSRect(origin: .zero, size: item.size).fill()
                            item.draw(at: .zero, from: .zero, operation: .sourceOver, fraction: 1)
                            ground.unlockFocus()
                            picture = ground.tiffRepresentation.flatMap(NSBitmapImageRep.init(data:))
                        }
                    }
                    guard let bitmap = picture else {
                        NSLog("Could not render demo preview")
                        exit(1)
                    }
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

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        completionHandler([.banner, .list, .sound])
    }

    // A click on "Version … is available. Open General in Settings to update."
    // does that; on any other notification it opens the dashboard.
    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let id = response.notification.request.identifier
        Task { @MainActor in
            if id.hasPrefix(Updater.reminderID) {
                store.openWindow(at: .settings, section: .general)
            } else if id.hasPrefix(ResetAnnouncementAlertState.notificationIDPrefix) {
                store.openWindow(at: .resets)
            } else if id.hasPrefix(SignInNotices.idPrefix) {
                store.openWindow(at: .settings, section: .sources, signIn: String(id.dropFirst(SignInNotices.idPrefix.count)))
            } else {
                store.openWindow()
            }
        }
        completionHandler()
    }

    private func updateNotchPanel() {
        let wanted = NotchMode.wanted
        if wanted, notchPanel == nil {
            notchPanel = NotchPanelController(store: store)
            notchPanel?.onOpen = { [weak self] in self?.catchUpOnSync() }
        }
        if wanted { notchPanel?.start() } else { notchPanel?.stop() }
        notchPanel?.applyPreferences()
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
        let defaults = UserDefaults.standard
        let storedPosition = defaults.object(forKey: statusItemPositionKey) as? Double
        // 540 was the hard-coded first position before the notch grew ears;
        // on a MacBook it parks the item under the right ear, out of sight.
        // Move it once. After that, 540 may well be a spot the user
        // Command-dragged to, and that's theirs to keep.
        let migratedKey = "statusItemPositionMigrated"
        if storedPosition == nil || (storedPosition == 540 && !defaults.bool(forKey: migratedKey)) {
            // Tahoe may otherwise place a new variable-width item underneath
            // the camera housing on a crowded MacBook menu bar.
            defaults.set(firstStatusItemPosition(), forKey: statusItemPositionKey)
        }
        defaults.set(true, forKey: migratedKey)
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
            rootView: MenuBarPanel(store: store).modifier(SpeaksChosenLanguage(rebuilds: false))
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

    // Where a new menu bar item first goes, in points from the right edge of
    // the screen: just clear of the notch, and of the ear beside it while
    // the notch shows the plans.
    private func firstStatusItemPosition() -> Double {
        guard let screen = NSScreen.screens.first(where: { $0.auxiliaryTopRightArea != nil }),
              let right = screen.auxiliaryTopRightArea else { return 540 }
        let ears = NotchMode.current(notched: true) == .always
        let clear = right.minX + (ears ? NotchMetrics.earWidth : 0) + 12
        return Double(max(120, screen.frame.maxX - clear))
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
            let window = makeDashboardWindow(title: store.displayName)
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
        Updater.shared.checkOnActivation()
        catchUpOnSync()
    }

    // A scripted app counts as in front: on a locked Mac no app ever is.
    private static var isInFront: Bool {
        #if DEBUG
        if DemoDriver.liveFolder != nil { return true }
        #endif
        return NSApp.isActive
    }

    // The other Macs' latest readings, when somebody is about to look.
    private func catchUpOnSync() {
        guard !ProcessInfo.processInfo.arguments.contains("--demo"), PrivacyNetworkMode.stored() == .cloudSync else { return }
        Task { await CloudSyncClient.shared.catchUp() }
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
    }

    func application(_ application: NSApplication, open urls: [URL]) {
        guard let link = urls.last.flatMap(AppLink.init) else { return }
        switch link {
        case .pool(let id):
            showPool(id)
        // The widget sends `settings` when its readings are switched off,
        // which is done under Display › Advanced, and also when it has nothing to
        // show, where the dashboard says why.
        case .settings where !DesktopPreferences.shared.choices.widgetEnabled:
            store.openWindow(at: .settings, section: .display)
        case .settingsSection(let section):
            store.openWindow(at: .settings, section: section)
        case .notch where notchPanel?.isRunning == true:
            notchPanel?.open(holdingFor: 8)
        default:
            showDashboard()
        }
    }

    private func showPool(_ id: String) {
        let pane = NSHostingController(rootView: WidgetPoolDetail(store: store, poolID: id).modifier(SpeaksChosenLanguage()))
        let window = poolWindow ?? NSWindow(contentRect: NSRect(x: 0, y: 0, width: 430, height: 465),
            styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
        window.contentViewController = pane
        window.title = tr("Quota pool details")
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

    // The collector may be in the middle of asking a command-line tool, which it
    // gets a moment to finish. The app waits for that with its windows gone and
    // its main thread free, so quitting, or updating, never looks like a freeze.
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard quitTimer == nil, let collectorSupervisor, collectorSupervisor.beginQuit() else { return .terminateNow }
        shutDown()
        // Still in the menu bar, but with nothing left to open.
        statusItem?.button?.isEnabled = false
        for window in sender.windows where window.isVisible && window !== statusItem?.button?.window {
            window.orderOut(nil)
        }
        // A timer and not a task: an update quits from a task, and the main
        // queue stands still until `terminate` returns.
        let timer = Timer(timeInterval: 0.02, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated {
                guard collectorSupervisor.hasQuit() else { return }
                self?.quitTimer?.invalidate()
                NSApp.reply(toApplicationShouldTerminate: true)
            }
        }
        quitTimer = timer
        RunLoop.main.add(timer, forMode: .common)
        return .terminateLater
    }

    func applicationWillTerminate(_ notification: Notification) {
        shutDown()
        collectorSupervisor?.stopBeforeQuit()
    }

    // Everything but the collector. Harmless to do twice.
    private func shutDown() {
        if let defaultsObserver {
            NotificationCenter.default.removeObserver(defaultsObserver)
            self.defaultsObserver = nil
        }
        if let dashboardCloseObserver {
            NotificationCenter.default.removeObserver(dashboardCloseObserver)
            self.dashboardCloseObserver = nil
        }
        if let activeObserver {
            NotificationCenter.default.removeObserver(activeObserver)
            self.activeObserver = nil
        }
        statusUpdateCancellable?.cancel()
        statusUpdateCancellable = nil
        collectorStart?.cancel()
        collectorStart = nil
        collectorHealthTimer?.invalidate()
        collectorHealthTimer = nil
        nodeFetcher.stop()
        Updater.shared.stop()
        ResetFeed.shared.setPaused(true)
        store.shutdown()
        notchPanel?.stop()
    }

    // Stopping drops the supervisor along with the collector it started; a
    // stopped supervisor can't be started again, so starting makes a new one.
    private func setBundledCollector(running: Bool) {
        collectorHealthTimer?.invalidate()
        collectorHealthTimer = nil
        collectorStart?.cancel()
        collectorStart = nil
        if let collectorSupervisor {
            collectorSupervisor.stop()
            collectorStoppedAt = Date()
        }
        collectorSupervisor = nil
        nodeFetcher.stop()
        guard running else { return }
        let recentlyStopped = collectorStoppedAt.map { (0..<10).contains(Date().timeIntervalSince($0)) } ?? false
        collectorStart = Task { @MainActor [weak self] in
            // A collector told to stop a moment ago may still hold the port,
            // and a new one can't start until it lets go.
            var waited = 0
            while recentlyStopped, waited < 10, !Task.isCancelled, await bundledCollectorIsHealthy() {
                try? await Task.sleep(for: .milliseconds(500))
                waited += 1
            }
            guard let self, !Task.isCancelled, !self.store.collectionStopped else { return }
            self.configureBundledCollector(reportingTo: self.store)
        }
    }

    private func makeNodeFetcher() -> PrivateNodeFetcher {
        PrivateNodeFetcher(
            mayDownload: { NetworkConsent.allowsFeeds },
            isOnline: { [networkWatch] in await networkWatch.isOnline() },
            install: { resuming, report in
                try await PrivateNodeInstall.run(
                    .forThisMac, from: PrivateNodeRelease.site, home: FileManager.default.homeDirectoryForCurrentUser,
                    resuming: resuming, report: report
                )
            },
            onChange: { [weak self] in
                self?.store.nodeSetup = $0
                if $0 == nil { self?.store.nodeIsReady() }
            },
            onReady: { [weak self] in
                guard let collectorSupervisor = self?.collectorSupervisor else { return }
                Task { await collectorSupervisor.startAgain() }
            }
        )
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

        var loginShell = LoginShellPace()
        let supervisor = CollectorSupervisor(
            healthCheck: bundledCollectorIsHealthy,
            // Looked for on every launch: Node.js may have been installed or
            // updated since the last one.
            prepareLaunch: { [nodeFetcher] in
                let askingLoginShell = loginShell.isDue()
                let discovery = await findNodeRuntime(askingLoginShell: askingLoginShell)
                if askingLoginShell { loginShell.asked(found: discovery.nodeURL != nil) }
                if discovery.nodeURL != nil {
                    nodeFetcher.found(outdatedCopy: discovery.isOutdatedCopy())
                } else if !store.collectionStopped {
                    await nodeFetcher.needed()
                }
                // The health check has just failed, so whatever answers there
                // is not a collector.
                let portTaken = await Task.detached { loopbackPortIsTaken(collectorPort) }.value
                return { id, onExit in
                    try launchBundledCollector(
                        with: discovery,
                        portTaken: portTaken,
                        resourceURL: resourceURL,
                        id: id,
                        onExit: onExit
                    )
                }
            },
            onFailure: { failure in
                store.collectorFailure = failure
                NSLog("Bundled collector unavailable: %@", String(describing: failure))
            },
            onRecovery: { [nodeFetcher] in
                nodeFetcher.collectorAnswers()
                store.collectorFailure = nil
                store.collectorCameBack()
            }
        )
        collectorSupervisor = supervisor
        collectorStart = Task { @MainActor in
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
        collectorHealthTimer?.tolerance = collectorHealthCheckInterval / 10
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
            catchUpOnSync()
        }
    }

    private func updateStatusItem() {
        guard let button = statusItem?.button else { return }
        // Beside a notch the menu bar has little room, and macOS hides an
        // item that does not fit instead of shortening it: six plans side by
        // side never showed at all. There the item carries only the plan with
        // the least left; clicking it still lists every plan.
        let screen = button.window?.screen ?? NSScreen.screens.first
        let plans = menuBarPlans(store.menuBarProviders, leastLeftOnly: screen?.auxiliaryTopRightArea != nil)
        button.effectiveAppearance.performAsCurrentDrawingAppearance {
            button.image = menuBarImage(plans, merged: { store.mergedSources(into: $0) })
        }
        button.attributedTitle = NSAttributedString(string: "")
        button.imagePosition = .imageOnly
        let order = UserDefaults.standard.string(forKey: KeptOrder.cardsKey) ?? ""
        button.toolTip = menuBarSummary(inKeptOrder(store.cards(in: .menuBar), order, accountsTogether: true),
                                        merged: { store.mergedSources(into: $0) })
        button.setAccessibilityLabel(button.toolTip ?? store.displayName)
        statusItem?.length = NSStatusItem.variableLength
    }
}

// The menu bar item in words, for its tooltip and for VoiceOver: what is left
// of each plan. A plan with no limit, such as an API billed by use, has
// nothing left to name and is left out; nil when no plan is.
func menuBarSummary(_ plans: [UsageProvider], merged: (String) -> [UsageProvider] = { _ in [] }) -> String? {
    let lines = plans.compactMap { plan -> String? in
        guard plan.state == "ready" else {
            return "\(plan.nameBesideMark): \(plan.isAwaited ? plan.awaitedText : tr("Unavailable"))"
        }
        guard let left = headlineRemaining(plan) else { return nil }
        let stale = headlineIsStale(plan, merged: merged(plan.id))
        return "\(plan.nameBesideMark): " + tr("%@ left", formatPercent(left)) + (stale ? " (\(tr("Stale")))" : "")
    }
    return lines.isEmpty ? nil : lines.joined(separator: "\n")
}

// The page `--demo-page` and a script's `page` step name: a page, a section
// of the settings, or the id of a source. A source billed by use has no page
// of its own and opens Pay-as-you-go. nil for any other name. The League has
// no demo: its page reads the collector, which a demo never opens.
struct DemoPlace {
    let page: PanelPage
    let section: SettingsSection

    static func names(plans: [String], prepaid: [String]) -> [String] {
        ["overview", "history", "resets", "prepaid", "settings", "onboarding", "inspector", "connect"] + SettingsSection.allCases.map(\.rawValue) + plans + prepaid
    }

    init?(_ named: String?, plans: [String], prepaid: [String]) {
        section = named.flatMap(SettingsSection.init(legacyOrRawValue:)) ?? .general
        switch named {
        case nil, "overview", "tokens": page = .overview
        case "prepaid": page = .prepaid
        case "history": page = .history
        case "resets": page = .resets
        case "onboarding": page = .onboarding
        case "inspector": page = .inspector
        case "connect": page = .connect
        case let name? where name == "settings" || SettingsSection(legacyOrRawValue: name) != nil: page = .settings
        case let name? where plans.contains(name): page = .detail(name)
        case let name? where prepaid.contains(name): page = .prepaid
        default: return nil
        }
    }
}

// What an `aiusage-dashboard://` link asks for. The desktop widget sends
// `pool/<id>` and `settings`; anything else opens the dashboard.
enum AppLink: Equatable {
    case dashboard, settings, notch
    case settingsSection(SettingsSection)
    case pool(String)

    init?(_ url: URL) {
        guard url.scheme == "aiusage-dashboard" else { return nil }
        switch url.host {
        case "settings":
            if url.pathComponents.count == 2, let section = SettingsSection(legacyOrRawValue: url.lastPathComponent) {
                self = .settingsSection(section)
            } else {
                self = .settings
            }
        case "notch": self = .notch
        case "pool" where url.pathComponents.count == 2 && url.lastPathComponent.range(of: #"^[a-z0-9-]{1,64}$"#, options: .regularExpression) != nil:
            self = .pool(url.lastPathComponent)
        default: self = .dashboard
        }
    }
}

// The plans the menu bar item shows: all of them, or only the one with the
// least left. A ready plan with no reading sorts after the ones that have one,
// and a plan that isn't ready goes last.
func menuBarPlans(_ plans: [UsageProvider], leastLeftOnly: Bool) -> [UsageProvider] {
    guard leastLeftOnly else { return plans }
    func left(_ plan: UsageProvider) -> Double {
        plan.state == "ready" ? headlineRemaining(plan) ?? 101 : 102
    }
    return plans.min { left($0) < left($1) }.map { [$0] } ?? []
}

// The menu bar item's picture: each plan's mark, with the account's number
// where a source has several, and what is left of the limit its card leads
// with. Drawn in the colours of the appearance in force.
@MainActor
func menuBarImage(_ plans: [UsageProvider], merged: (String) -> [UsageProvider] = { _ in [] }) -> NSImage {
    let font = NSFont.monospacedDigitSystemFont(ofSize: 12.5, weight: .semibold)
    let values = plans.map { provider -> (provider: UsageProvider, value: String, stale: Bool) in
        let value = provider.state == "ready" ? formatPercent(headlineRemaining(provider)) : "—"
        let stale = provider.state == "ready" && headlineIsStale(provider, merged: merged(provider.id))
        return (provider, value + (stale ? "*" : ""), stale)
    }
    let width = values.reduce(CGFloat(8)) { total, item in
        total + 18 + 4 + (item.value as NSString).size(withAttributes: [.font: font]).width + 10
    }
    let image = NSImage(size: NSSize(width: max(width, 36), height: 24))
    image.lockFocus()
    var x: CGFloat = 4
    if values.isEmpty {
        ("AI" as NSString).draw(at: NSPoint(x: x, y: 4), withAttributes: [.font: font, .foregroundColor: NSColor.labelColor])
    }
    for (provider, value, stale) in values {
        let mark = NSRect(x: x, y: 3, width: 18, height: 18)
        (BrandAssets.image(for: provider.id) ?? NSImage(systemSymbolName: "chart.bar.fill", accessibilityDescription: provider.name))?.draw(in: mark)
        // The marks are single-colour; tint them like the text so they
        // stay visible on a dark menu bar.
        NSColor.labelColor.set()
        mark.fill(using: .sourceAtop)
        if let number = provider.accountNumber, let context = NSGraphicsContext.current?.cgContext {
            // A disc in the mark's corner with the number cut out of it, and a
            // gap cut around the disc, as on the cards.
            let disc = NSRect(x: mark.maxX - 8, y: mark.minY - 2, width: 10, height: 10)
            context.setBlendMode(.clear)
            NSBezierPath(ovalIn: disc.insetBy(dx: -1, dy: -1)).fill()
            context.setBlendMode(.normal)
            NSBezierPath(ovalIn: disc).fill()
            context.setBlendMode(.destinationOut)
            let digit = String(number) as NSString
            let digitFont = NSFont.systemFont(ofSize: 8, weight: .heavy)
            let size = digit.size(withAttributes: [.font: digitFont])
            digit.draw(at: NSPoint(x: disc.midX - size.width / 2, y: disc.midY - size.height / 2),
                       withAttributes: [.font: digitFont, .foregroundColor: NSColor.black])
            context.setBlendMode(.normal)
        }
        x += 22
        let color: NSColor = provider.isAwaited ? .secondaryLabelColor
            : provider.state != "ready" ? .systemRed : provider.needsAttention ? .systemOrange
            : stale ? .secondaryLabelColor : .labelColor
        (value as NSString).draw(at: NSPoint(x: x, y: 4), withAttributes: [.font: font, .foregroundColor: color])
        x += (value as NSString).size(withAttributes: [.font: font]).width + 10
    }
    image.unlockFocus()
    image.isTemplate = false
    return image
}

@main
private struct UsageMenuBarApp: App {
    @NSApplicationDelegateAdaptor(UsageMenuBarDelegate.self)
    private var appDelegate

    init() {
        // `--export-icon <folder>.iconset` draws the app icon at every size
        // and quits before the app starts; see AppIcon.
        let arguments = ProcessInfo.processInfo.arguments
        if let flag = arguments.firstIndex(of: "--export-icon"), arguments.indices.contains(flag + 1) {
            do {
                try AppIcon.export(to: URL(fileURLWithPath: arguments[flag + 1], isDirectory: true))
                exit(0)
            } catch {
                FileHandle.standardError.write(Data("Could not export the app icon: \(error)\n".utf8))
                exit(1)
            }
        }
    }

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
