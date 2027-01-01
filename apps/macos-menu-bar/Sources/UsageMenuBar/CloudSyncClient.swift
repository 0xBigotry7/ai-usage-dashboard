import AppKit
import CryptoKit
import Foundation
import IOKit

// Multi-device sync client talking strictly to the local collector's loopback
// `/api/cloud-sync/*` endpoints. Signing in is the choice to sync: daily token
// totals and hourly quota readings, until paused or signed out. Prompts, file
// paths and API keys are never uploaded. BurnBoard is a separate choice.

struct CloudSyncDevice: Identifiable, Equatable, Sendable {
    let id: String
    let name: String
    let platform: String?
    let lastSeenAt: String?
    let isCurrent: Bool
    // A device can be active through quota uploads alone. A missing summary
    // from an older collector is different from a confirmed empty history.
    var activeDays: Int? = nil
    var lastTokenDay: String? = nil

    var lastSeenDate: Date? { UsageTimestamp.parse(lastSeenAt) }
}

// For another device. The service writes this time once an hour, so it can be
// an hour too early, and more by the time this Mac asks again. A device in use
// stays below two hours.
func coarseAge(since date: Date, now: Date = Date()) -> String {
    let hours = Int(max(0, now.timeIntervalSince(date)) / 3_600)
    if hours < 2 { return tr("less than 2 hours ago") }
    return hours < 48 ? tr("%@ hours ago", String(hours)) : tr("%@ days ago", String(hours / 24))
}

private extension KeyedDecodingContainer {
    func decodeFirst<T: Decodable>(_ type: T.Type, forKeys keys: [Key]) throws -> T? {
        for key in keys {
            if let value = try decodeIfPresent(type, forKey: key) {
                return value
            }
        }
        return nil
    }

    func decodeFirstTimestamp(forKeys keys: [Key]) -> String? {
        for key in keys {
            if let text = try? decodeIfPresent(String.self, forKey: key), !text.isEmpty {
                return text
            }
            if let numeric = try? decodeIfPresent(Double.self, forKey: key), numeric.isFinite, numeric > 0 {
                let seconds = numeric > 10_000_000_000 ? numeric / 1000.0 : numeric
                return ISO8601DateFormatter().string(from: Date(timeIntervalSince1970: seconds))
            }
        }
        return nil
    }
}

extension CloudSyncDevice: Decodable {
    private enum CodingKeys: String, CodingKey {
        case id, deviceId, device_id
        case name, label, deviceLabel, device_label, deviceName, device_name
        case platform, os
        case lastSeenAt, last_seen_at, lastSyncedAt, last_synced_at
        case isCurrent, is_current, current
        case activeDays, active_days, lastDate, last_date
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try container.decodeFirst(String.self, forKeys: [.id, .deviceId, .device_id]) ?? UUID().uuidString
        self.name = try container.decodeFirst(String.self, forKeys: [.label, .deviceLabel, .device_label, .name, .deviceName, .device_name]) ?? "Mac"
        self.platform = try container.decodeFirst(String.self, forKeys: [.platform, .os])
        self.lastSeenAt = container.decodeFirstTimestamp(forKeys: [.lastSeenAt, .last_seen_at, .lastSyncedAt, .last_synced_at])
        self.isCurrent = try container.decodeFirst(Bool.self, forKeys: [.isCurrent, .is_current, .current]) ?? false
        if let days = try? container.decodeFirst(Int.self, forKeys: [.activeDays, .active_days]), days >= 0 {
            activeDays = days
            if days > 0, let date = try? container.decodeFirst(String.self, forKeys: [.lastDate, .last_date]),
               date.range(of: #"^[0-9]{4}-[0-9]{2}-[0-9]{2}$"#, options: .regularExpression) != nil {
                lastTokenDay = date
            }
        }
    }
}

struct CloudSyncStatus: Equatable, Sendable {
    let connected: Bool
    let handle: String?
    var provider: String? = nil
    var suggestedHandle: String? = nil
    var handleCustom = false
    let deviceId: String?
    let deviceName: String?
    let devices: [CloudSyncDevice]
    var autoSync: Bool
    var includeQuota = false
    var autoPublishLeague: Bool
    // The account is known but its session ended; signing in again resumes.
    var signInExpired = false
    // The same, but ended on another computer, where this Mac was removed.
    var signedOut = false
    // Not connected, and paused by hand before that: a sign-in leaves it so.
    var staysPaused = false
    // Connected before quota readings synced by default, and never asked.
    var quotaOffer = false
    // A browser sign-in the collector is waiting for: `waiting` or `failed`.
    var signIn: String? = nil
    let lastSyncedAt: String?
    let lastError: String?
    // Why, where the app has words for it: `offline` or `service`.
    var lastProblem: String? = nil
    // Only while a long upload runs.
    var upload: Upload? = nil

    struct Upload: Equatable, Sendable, Decodable {
        let doneDays, totalDays: Int
        var text: String { tr("Uploading your history · %d of %d days", doneDays, totalDays) }
    }

    // What the other Macs' rings and the total of all devices depend on.
    var shared: [String] { [connected ? "connected" : "", lastSyncedAt ?? ""] + devices.map(\.id) }

    var lastSyncedDate: Date? { UsageTimestamp.parse(lastSyncedAt) }
    var paused: Bool { connected && !autoSync }

    var displayHandle: String? {
        guard let handle = handle?.trimmingCharacters(in: .whitespacesAndNewlines), !handle.isEmpty else { return nil }
        return handle.hasPrefix("@") ? handle : "@\(handle)"
    }

    var displaySuggestedHandle: String? {
        guard let suggested = suggestedHandle?.trimmingCharacters(in: .whitespacesAndNewlines), !suggested.isEmpty else { return nil }
        return suggested.hasPrefix("@") ? suggested : "@\(suggested)"
    }

    var isAnonymousHandle: Bool {
        guard !handleCustom,
              let clean = handle?.trimmingCharacters(in: .whitespacesAndNewlines),
              !clean.isEmpty
        else { return false }
        if clean.hasPrefix("Ringer-") {
            let suffix = clean.dropFirst("Ringer-".count)
            if suffix.count == 12 && suffix.allSatisfy({ $0.isHexDigit }) { return true }
        }
        return clean.range(of: #"^[A-Z][a-z]+[A-Z][a-z]+-\d{4}$"#, options: .regularExpression) != nil
    }

    var isUsingSuggestedHandle: Bool {
        guard let suggested = suggestedHandle?.trimmingCharacters(in: .whitespacesAndNewlines), !suggested.isEmpty,
              let current = handle?.trimmingCharacters(in: .whitespacesAndNewlines), !current.isEmpty
        else { return false }
        return suggested.caseInsensitiveCompare(current) == .orderedSame
    }

    var canUseSuggestedHandle: Bool {
        guard let suggested = suggestedHandle?.trimmingCharacters(in: .whitespacesAndNewlines), !suggested.isEmpty else {
            return false
        }
        guard let current = handle?.trimmingCharacters(in: .whitespacesAndNewlines), !current.isEmpty else {
            return true
        }
        return suggested.caseInsensitiveCompare(current) != .orderedSame
    }

    static let disconnected = CloudSyncStatus(
        connected: false, handle: nil, deviceId: nil, deviceName: nil,
        devices: [], autoSync: false, autoPublishLeague: false, lastSyncedAt: nil, lastError: nil
    )
}

extension CloudSyncStatus: Decodable {
    private enum CodingKeys: String, CodingKey {
        case connected, linked, enabled
        case handle, username, accountHandle
        case provider
        case suggestedHandle, suggested_handle
        case handleCustom, handle_custom
        case deviceId, device_id, currentDeviceId
        case deviceLabel, device_label, deviceName, device_name, currentDeviceName
        case devices, linkedDevices, linked_devices
        case autoSync, auto_sync, includeQuota
        case signInExpired, signedOut, upload, staysPaused, quotaOffer, signIn
        case autoPublishLeaderboard, auto_publish_leaderboard
        case autoPublishLeague, auto_publish_league, publishToLeague, autoPublishToLeague
        case lastSyncAt, last_sync_at, lastSyncedAt, last_synced_at
        case lastError, last_error, error, lastProblem
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let decodedHandle = try container.decodeFirst(String.self, forKeys: [.handle, .username, .accountHandle])
        let cleanHandle = decodedHandle?.trimmingCharacters(in: .whitespacesAndNewlines)
        let explicitConnected = try container.decodeFirst(Bool.self, forKeys: [.connected, .linked, .enabled])
        self.connected = explicitConnected ?? (cleanHandle?.isEmpty == false)
        self.handle = cleanHandle?.isEmpty == false ? cleanHandle : nil
        let decodedProvider = try container.decodeIfPresent(String.self, forKey: .provider)?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.provider = decodedProvider?.isEmpty == false ? decodedProvider : nil
        let decodedSuggested = try container.decodeFirst(String.self, forKeys: [.suggestedHandle, .suggested_handle])?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.suggestedHandle = decodedSuggested?.isEmpty == false ? decodedSuggested : nil
        self.handleCustom = try container.decodeFirst(Bool.self, forKeys: [.handleCustom, .handle_custom]) ?? false
        let decodedDeviceId = try container.decodeFirst(String.self, forKeys: [.deviceId, .device_id, .currentDeviceId])
        self.deviceId = decodedDeviceId
        self.deviceName = try container.decodeFirst(String.self, forKeys: [.deviceLabel, .device_label, .deviceName, .device_name, .currentDeviceName])
        let rawDevices = try container.decodeFirst([CloudSyncDevice].self, forKeys: [.devices, .linkedDevices, .linked_devices]) ?? []
        // Mark the matching device as current even if the server only sent top-level deviceId.
        self.devices = rawDevices.map { device in
            let current = device.isCurrent || (decodedDeviceId != nil && device.id == decodedDeviceId)
            return CloudSyncDevice(id: device.id, name: device.name, platform: device.platform,
                                   lastSeenAt: device.lastSeenAt, isCurrent: current,
                                   activeDays: device.activeDays, lastTokenDay: device.lastTokenDay)
        }
        self.includeQuota = try container.decodeIfPresent(Bool.self, forKey: .includeQuota) ?? false
        self.autoSync = try container.decodeFirst(Bool.self, forKeys: [.autoSync, .auto_sync]) ?? false
        self.signInExpired = try container.decodeIfPresent(Bool.self, forKey: .signInExpired) ?? false
        self.signedOut = try container.decodeIfPresent(Bool.self, forKey: .signedOut) ?? false
        self.upload = try? container.decodeIfPresent(Upload.self, forKey: .upload)
        self.staysPaused = try container.decodeIfPresent(Bool.self, forKey: .staysPaused) ?? false
        self.quotaOffer = try container.decodeIfPresent(Bool.self, forKey: .quotaOffer) ?? false
        self.signIn = try container.decodeIfPresent(String.self, forKey: .signIn)
        self.autoPublishLeague = try container.decodeFirst(Bool.self, forKeys: [
            .autoPublishLeaderboard, .auto_publish_leaderboard,
            .autoPublishLeague, .auto_publish_league, .publishToLeague, .autoPublishToLeague,
        ]) ?? false
        self.lastSyncedAt = container.decodeFirstTimestamp(forKeys: [.lastSyncAt, .last_sync_at, .lastSyncedAt, .last_synced_at])
        self.lastError = try container.decodeFirst(String.self, forKeys: [.lastError, .last_error, .error])
        self.lastProblem = try container.decodeIfPresent(String.self, forKey: .lastProblem)
    }
}

struct CloudSyncProviders: Equatable, Sendable {
    let origin: String?
    let recoveryCode: Bool
    let github: Bool
    let google: Bool
    let emailOtp: Bool
    let githubStartUrl: URL?
    let googleStartUrl: URL?

    var hasOAuthProviders: Bool {
        (github && githubStartUrl != nil) || (google && googleStartUrl != nil)
    }

    func startURL(for provider: String) -> URL? { provider == "github" ? githubStartUrl : googleStartUrl }

    static let recoveryOnly = CloudSyncProviders(
        origin: nil,
        recoveryCode: true,
        github: false,
        google: false,
        emailOtp: false,
        githubStartUrl: nil,
        googleStartUrl: nil
    )

    // What the service is known to offer, shown until it has been asked: the
    // sign-in window sends nothing in a mode that doesn't sync.
    static let expected = CloudSyncProviders(
        origin: nil, recoveryCode: true, github: true, google: true, emailOtp: true, githubStartUrl: nil, googleStartUrl: nil
    )

    static let demo = CloudSyncProviders(
        origin: ServiceAddress.api,
        recoveryCode: true,
        github: true,
        google: true,
        emailOtp: true,
        githubStartUrl: URL(string: ServiceAddress.api + "/v1/auth/github/start"),
        googleStartUrl: URL(string: ServiceAddress.api + "/v1/auth/google/start")
    )

    static func trustedStartURL(_ raw: String?) -> URL? {
        guard let raw = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty,
              let url = URL(string: raw),
              let host = url.host?.lowercased()
        else { return nil }
        if url.scheme == "https" { return url }
        if url.scheme == "http", ["127.0.0.1", "localhost", "::1"].contains(host) { return url }
        return nil
    }
}

extension CloudSyncProviders: Decodable {
    private enum CodingKeys: String, CodingKey {
        case origin
        case recoveryCode, recovery_code
        case github
        case google
        case emailOtp, email_otp
        case githubStartUrl, github_start_url
        case googleStartUrl, google_start_url
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.origin = try container.decodeFirst(String.self, forKeys: [.origin])
        self.recoveryCode = try container.decodeFirst(Bool.self, forKeys: [.recoveryCode, .recovery_code]) ?? true
        self.github = try container.decodeFirst(Bool.self, forKeys: [.github]) ?? false
        self.google = try container.decodeFirst(Bool.self, forKeys: [.google]) ?? false
        self.emailOtp = try container.decodeFirst(Bool.self, forKeys: [.emailOtp, .email_otp]) ?? false
        let rawGitHub = try container.decodeFirst(String.self, forKeys: [.githubStartUrl, .github_start_url])
        let rawGoogle = try container.decodeFirst(String.self, forKeys: [.googleStartUrl, .google_start_url])
        self.githubStartUrl = Self.trustedStartURL(rawGitHub)
        self.googleStartUrl = Self.trustedStartURL(rawGoogle)
    }
}

struct CloudSyncRegisterResponse: Equatable, Sendable {
    let recoveryCode: String?
    let status: CloudSyncStatus?
}

extension CloudSyncRegisterResponse: Decodable {
    private enum CodingKeys: String, CodingKey {
        case recoveryCode, recovery_code, syncCode, sync_code, recoveryKey, recovery_key
        case status
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.recoveryCode = try container.decodeFirst(String.self, forKeys: [
            .recoveryCode, .recovery_code, .syncCode, .sync_code, .recoveryKey, .recovery_key,
        ])
        if let nested = try container.decodeIfPresent(CloudSyncStatus.self, forKey: .status) {
            self.status = nested
        } else if let flat = try? CloudSyncStatus(from: decoder), flat.connected || flat.handle != nil {
            self.status = flat
        } else {
            self.status = nil
        }
    }
}

// Both sides of a replacement, shown before anything is deleted.
struct CloudReplacePreview: Equatable, Sendable, Decodable {
    struct Totals: Equatable, Sendable, Decodable {
        let totalTokens: Int
        let activeDays: Int
    }
    let cloud: Totals
    let local: Totals
}

@MainActor
final class CloudSyncClient: ObservableObject {
    static let shared = CloudSyncClient(consent: .shared)

    typealias Fetch = @Sendable (URLRequest) async throws -> (Data, URLResponse)

    private let baseURL: URL
    private let fetch: Fetch
    private let isDemo: Bool
    // Switches to the network mode a sign-in needs, for as long as it takes.
    private let consent: SignInConsent?

    @Published private(set) var status: CloudSyncStatus = .disconnected
    @Published private(set) var providers: CloudSyncProviders = .expected
    @Published private(set) var serviceAvailable = true
    // Nothing listens there yet, or not at the moment.
    @Published private(set) var collectorUnreachable = false
    @Published private(set) var hasLoadedStatus = false
    @Published private(set) var isLoading = false
    @Published private(set) var isSyncing = false
    @Published private(set) var isMutating = false
    @Published private(set) var emailOtpSentTo: String?
    // The page the browser was sent to, while the sign-in is open.
    @Published private(set) var browserSignInURL: URL?
    // Somebody asked to sign in somewhere else than in the window's settings,
    // which are to open the sign-in as soon as they show.
    @Published var signInRequested = false
    @Published var infoMessage: String?
    @Published var pendingRecoveryCode: String?
    @Published var replacePreview: CloudReplacePreview?
    @Published var errorMessage: String?

    init(
        baseURL: URL = URL(string: collectorOrigin)!,
        isDemo: Bool = ProcessInfo.processInfo.arguments.contains("--demo"),
        consent: SignInConsent? = nil,
        fetch: @escaping Fetch = { try await URLSession.shared.data(for: $0) }
    ) {
        self.baseURL = baseURL
        self.isDemo = isDemo
        self.consent = consent
        self.fetch = fetch
        if isDemo {
            self.providers = .demo
            self.hasLoadedStatus = true
            self.status = Self.demoStatus
            if Self.demoSync == "waiting" { browserSignInURL = CloudSyncProviders.demo.githubStartUrl }
        }
    }

    // `--demo-sync` draws the page signed in: connected, paused, uploading,
    // offer (from before quota synced by default), expired or removed.
    // `removing` asks about another Mac, `waiting` is the sign-in sheet while
    // the browser is open. Nothing is read or sent.
    nonisolated static let demoSync: String? = {
        let arguments = ProcessInfo.processInfo.arguments
        guard let flag = arguments.firstIndex(of: "--demo-sync"), arguments.indices.contains(flag + 1) else { return nil }
        return arguments[flag + 1]
    }()

    // What the collector would show on Overview: the total of both Macs, and
    // the other one's cards once quota syncs. Neither outside Cloud Sync mode.
    nonisolated static var demoIsLinked: Bool {
        ["connected", "paused", "uploading", "removing", "offer"].contains(demoSync) && PrivacyNetworkMode.stored() == .cloudSync
    }
    nonisolated static var demoShowsOtherMac: Bool { demoIsLinked && demoSync != "offer" }

    private static var demoStatus: CloudSyncStatus {
        var status = CloudSyncStatus.disconnected
        switch demoSync {
        case "connected", "paused", "uploading", "removing", "offer":
            let now = Date(), stamp = ISO8601DateFormatter()
            let today = String(stamp.string(from: now).prefix(10))
            let before = stamp.string(from: now.addingTimeInterval(-19 * 86400))
            status = CloudSyncStatus(
                connected: true, handle: "SolarOtter-4821", deviceId: "a", deviceName: "MacBook Pro",
                devices: [
                    CloudSyncDevice(id: "a", name: "MacBook Pro", platform: "darwin", lastSeenAt: stamp.string(from: now),
                                    isCurrent: true, activeDays: 12, lastTokenDay: today),
                    CloudSyncDevice(id: "b", name: "Mac mini", platform: "darwin", lastSeenAt: stamp.string(from: now),
                                    isCurrent: false, activeDays: 9, lastTokenDay: today),
                    CloudSyncDevice(id: "c", name: "MacBook Air", platform: "darwin", lastSeenAt: before,
                                    isCurrent: false, activeDays: 31, lastTokenDay: String(before.prefix(10))),
                ],
                autoSync: demoSync != "paused", includeQuota: demoSync != "offer", autoPublishLeague: false,
                quotaOffer: demoSync == "offer", lastSyncedAt: demoSync == "uploading" ? nil : stamp.string(from: now), lastError: nil,
                upload: demoSync == "uploading" ? .init(doneDays: 12, totalDays: 31) : nil
            )
        case "expired": status.signInExpired = true
        case "removed":
            status.signInExpired = true
            status.signedOut = true
        default: break
        }
        return status
    }

    // The model, such as "MacBook Pro" or "Mac mini", so that two Macs can be
    // told apart without typing. Never the computer's own name, which often
    // carries a person's.
    static let defaultDeviceName: String = {
        let entry = IORegistryEntryFromPath(kIOMainPortDefault, "IODeviceTree:/product")
        guard entry != 0 else { return "macOS Device" }
        defer { IOObjectRelease(entry) }
        let raw = IORegistryEntryCreateCFProperty(entry, "product-name" as CFString, kCFAllocatorDefault, 0)?.takeRetainedValue() as? Data
        return modelName(raw.map { String(decoding: $0, as: UTF8.self) })
    }()

    nonisolated static func modelName(_ product: String?) -> String {
        let name = (product ?? "").prefix { $0 != "(" && $0 != "\0" }.trimmingCharacters(in: .whitespaces)
        return name.range(of: #"^[A-Za-z0-9 ]{2,40}$"#, options: .regularExpression) == nil ? "macOS Device" : name
    }

    // This operation is loopback-only. The collector independently enforces
    // the persisted policy even if this process exits before the response.
    func pause() async {
        guard !isDemo else { return }
        providers = .expected
        _ = try? await perform(method: "POST", path: "/api/cloud-sync/settings", body: [
            "autoSync": false, "autoPublishLeaderboard": false, "includeQuota": false,
            // Not a choice made by hand: the collector resumes sync when the
            // mode allows it again.
            "suspend": true,
        ])
        await refreshStatus()
    }

    static func normalizedHandle(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.hasPrefix("@") ? String(trimmed.dropFirst()).trimmingCharacters(in: .whitespacesAndNewlines) : trimmed
    }

    // The page already says that a sign-in has expired, and offers a new one.
    // The service's own word for it adds nothing.
    private func show(_ latest: CloudSyncStatus) {
        status = latest
        errorMessage = latest.signInExpired ? nil : Self.sentence(for: latest.lastProblem) ?? latest.lastError
    }

    func refreshStatus() async {
        guard !isDemo else {
            serviceAvailable = true
            hasLoadedStatus = true
            status = Self.demoStatus
            providers = .demo
            errorMessage = nil
            return
        }
        isLoading = true
        defer { isLoading = false }
        do {
            let (data, http) = try await perform(method: "GET", path: "/api/cloud-sync/status")
            collectorUnreachable = false
            hasLoadedStatus = true
            if http.statusCode == 404 || http.statusCode == 501 {
                serviceAvailable = false
                status = .disconnected
                providers = .recoveryOnly
                errorMessage = nil
                return
            }
            guard (200..<300).contains(http.statusCode) else {
                serviceAvailable = true
                errorMessage = Self.decodeErrorMessage(from: data) ?? tr("Could not reach the local collector.")
                return
            }
            serviceAvailable = true
            show(try JSONDecoder().decode(CloudSyncStatus.self, from: data))
        } catch {
            NSLog("Cloud sync status check failed: %@", String(describing: error))
            collectorUnreachable = true
            errorMessage = nil
        }
    }

    func refreshProviders() async {
        guard !isDemo else {
            providers = .demo
            return
        }
        do {
            let (data, http) = try await perform(method: "GET", path: "/api/cloud-sync/providers")
            guard (200..<300).contains(http.statusCode) else {
                providers = .recoveryOnly
                return
            }
            providers = try JSONDecoder().decode(CloudSyncProviders.self, from: data)
        } catch {
            providers = .recoveryOnly
        }
    }

    func register(handle rawHandle: String, deviceName rawDeviceName: String) async {
        let handle = Self.normalizedHandle(rawHandle)
        guard !handle.isEmpty else {
            errorMessage = tr("Enter a handle to continue.")
            return
        }
        let deviceName = rawDeviceName.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedDevice = deviceName.isEmpty ? Self.defaultDeviceName : deviceName
        guard !isDemo, mayStart() else { return }
        defer { finished() }

        isMutating = true
        errorMessage = nil
        defer { isMutating = false }
        do {
            let payload: [String: String] = ["handle": handle, "deviceLabel": resolvedDevice]
            let (data, http) = try await perform(method: "POST", path: "/api/cloud-sync/register", body: payload)
            if http.statusCode == 404 || http.statusCode == 501 {
                serviceAvailable = false
                return
            }
            guard (200..<300).contains(http.statusCode) else {
                errorMessage = Self.decodeErrorMessage(from: data) ?? tr("Could not reach the local collector.")
                return
            }
            let decoded = try JSONDecoder().decode(CloudSyncRegisterResponse.self, from: data)
            serviceAvailable = true
            if let code = decoded.recoveryCode, !code.isEmpty {
                pendingRecoveryCode = code
            }
            if let returnedStatus = decoded.status {
                status = returnedStatus
            } else {
                await refreshStatus()
            }
        } catch {
            errorMessage = tr("Could not reach the local collector.")
        }
    }

    func link(handle rawHandle: String, recoveryCode rawCode: String, deviceName rawDeviceName: String) async {
        let handle = Self.normalizedHandle(rawHandle)
        let code = rawCode.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !handle.isEmpty, !code.isEmpty else {
            errorMessage = tr("Enter your handle and recovery sync code to continue.")
            return
        }
        let deviceName = rawDeviceName.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedDevice = deviceName.isEmpty ? Self.defaultDeviceName : deviceName
        guard !isDemo, mayStart() else { return }
        defer { finished() }

        isMutating = true
        errorMessage = nil
        defer { isMutating = false }
        do {
            let payload: [String: String] = [
                "handle": handle,
                "recoveryCode": code,
                "deviceLabel": resolvedDevice,
            ]
            let (data, http) = try await perform(method: "POST", path: "/api/cloud-sync/link", body: payload)
            if http.statusCode == 404 || http.statusCode == 501 {
                serviceAvailable = false
                return
            }
            guard (200..<300).contains(http.statusCode) else {
                errorMessage = Self.decodeErrorMessage(from: data) ?? tr("Could not reach the local collector.")
                return
            }
            serviceAvailable = true
            pendingRecoveryCode = nil
            if let decoded = try? JSONDecoder().decode(CloudSyncRegisterResponse.self, from: data),
               let returnedStatus = decoded.status {
                status = returnedStatus
            } else if let direct = try? JSONDecoder().decode(CloudSyncStatus.self, from: data), direct.connected {
                status = direct
            } else {
                await refreshStatus()
            }
        } catch {
            errorMessage = tr("Could not reach the local collector.")
        }
    }

    // Around every request of a sign-in, once its input makes sense.
    private func mayStart() -> Bool {
        guard consent?.begin() == false else { return true }
        errorMessage = tr("Could not save the private connection settings.")
        return false
    }

    private func finished() { consent?.end(connected: status.connected) }

    // Signed in, and only the network mode holds sync back. The collector
    // notices the new one within a second and resumes what it had stopped. A
    // Mac paused by hand before that is resumed as well: the button says so.
    func resume() async {
        guard !isDemo, status.connected, mayStart() else { return }
        finished()
        try? await Task.sleep(for: .seconds(1))
        await refreshStatus()
        if status.paused { await updatePreferences(autoSync: true) }
    }

    // The page that shows a code to paste.
    func codePage(for provider: String) async -> URL? {
        guard !isDemo, mayStart() else { return nil }
        defer { finished() }
        if providers.startURL(for: provider) == nil { await refreshProviders() }
        return providers.startURL(for: provider)
    }

    enum BrowserSignIn { case connected, ended, unsupported }

    // Sends the browser to GitHub or Google and waits until it has come back
    // to the collector. `unsupported` is a collector from before this existed,
    // where the page shows a code to paste.
    func signInWithBrowser(provider: String, deviceName rawDeviceName: String,
                           every interval: Duration = .seconds(1),
                           open: (URL) -> Void, connected: () -> Void) async -> BrowserSignIn {
        guard !isDemo, mayStart() else { return .ended }
        defer { finished() }
        errorMessage = nil
        infoMessage = nil
        let deviceName = rawDeviceName.trimmingCharacters(in: .whitespacesAndNewlines)
        struct Start: Decodable { let url: String, expiresInSeconds: Double? }
        do {
            let (data, http) = try await perform(method: "POST", path: "/api/cloud-sync/oauth/start", body: [
                "provider": provider, "deviceLabel": deviceName.isEmpty ? Self.defaultDeviceName : deviceName,
            ])
            if http.statusCode == 404 { return .unsupported }
            guard (200..<300).contains(http.statusCode), let start = try? JSONDecoder().decode(Start.self, from: data),
                  let url = CloudSyncProviders.trustedStartURL(start.url) else {
                errorMessage = Self.decodeErrorMessage(from: data) ?? tr("Could not reach the local collector.")
                return .ended
            }
            browserSignInURL = url
            open(url)
            defer { if browserSignInURL == url { browserSignInURL = nil } }
            let end = Date().addingTimeInterval(start.expiresInSeconds ?? 600)
            var synced: Date?
            while true {
                try? await Task.sleep(for: interval)
                // Cancelled, or started again.
                guard browserSignInURL == url || synced != nil else { return .ended }
                guard let (data, http) = try? await perform(method: "GET", path: "/api/cloud-sync/status"),
                      http.statusCode == 200, let now = try? JSONDecoder().decode(CloudSyncStatus.self, from: data)
                else {
                    if Date() > end { return .ended }
                    continue
                }
                if now.connected {
                    // The sheet closes on this; stay a little for the first
                    // download, so that the other Macs appear right after.
                    status = now
                    if browserSignInURL == url { browserSignInURL = nil }
                    if synced == nil {
                        consent?.forget()
                        connected()
                    }
                    synced = synced ?? Date().addingTimeInterval(30)
                    if now.lastSyncedAt != nil || Date() > synced! { return .connected }
                } else if synced != nil {
                    return .ended
                } else if now.signIn != "waiting" || Date() > end {
                    guard browserSignInURL == url else { return .ended }
                    errorMessage = tr("Sign-in did not finish. Please try again.")
                    return .ended
                }
            }
        } catch {
            errorMessage = tr("Could not reach the local collector.")
            return .ended
        }
    }

    func cancelBrowserSignIn() async {
        guard browserSignInURL != nil else { return }
        browserSignInURL = nil
        _ = try? await perform(method: "POST", path: "/api/cloud-sync/oauth/cancel", body: [String: String]())
    }

    // Somebody opened a window: fetch what the other Macs sent since. The
    // collector contacts the service at most once a minute for this, and not
    // at all while sync is paused.
    func catchUp() async {
        struct Answer: Decodable { let status: CloudSyncStatus? }
        let signedIn = status.connected
        guard !isDemo, let (data, http) = try? await perform(method: "POST", path: "/api/cloud-sync/refresh", body: [String: String]()),
              // Signed out here in the meantime: the answer is about before.
              status.connected || !signedIn else { return }
        // This Mac was removed on another one: say so at the first look.
        if http.statusCode == 401, !isMutating { return await refreshStatus() }
        guard http.statusCode == 200, let fresh = (try? JSONDecoder().decode(Answer.self, from: data))?.status,
              !isMutating else { return }
        take(fresh)
    }

    func exchangeGitHub(handoffCode rawCode: String, deviceName rawDeviceName: String) async {
        await exchangeOAuth(path: "/api/cloud-sync/github/exchange", handoffCode: rawCode, deviceName: rawDeviceName)
    }

    func exchangeGoogle(handoffCode rawCode: String, deviceName rawDeviceName: String) async {
        await exchangeOAuth(path: "/api/cloud-sync/google/exchange", handoffCode: rawCode, deviceName: rawDeviceName)
    }

    private func exchangeOAuth(path: String, handoffCode rawCode: String, deviceName rawDeviceName: String) async {
        let code = rawCode.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !code.isEmpty else {
            errorMessage = tr("Enter the handoff code from your browser to continue.")
            return
        }
        let deviceName = rawDeviceName.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedDevice = deviceName.isEmpty ? Self.defaultDeviceName : deviceName
        guard !isDemo, mayStart() else { return }
        defer { finished() }

        isMutating = true
        errorMessage = nil
        infoMessage = nil
        defer { isMutating = false }
        do {
            let payload: [String: String] = [
                "handoffCode": code,
                "deviceLabel": resolvedDevice,
            ]
            let (data, http) = try await perform(method: "POST", path: path, body: payload)
            if http.statusCode == 404 || http.statusCode == 501 {
                serviceAvailable = false
                return
            }
            guard (200..<300).contains(http.statusCode) else {
                errorMessage = Self.decodeErrorMessage(from: data) ?? tr("Could not reach the local collector.")
                return
            }
            serviceAvailable = true
            emailOtpSentTo = nil
            await applyAuthSuccessResponse(data)
        } catch {
            errorMessage = tr("Could not reach the local collector.")
        }
    }

    func startEmailOtp(email rawEmail: String, handle rawHandle: String = "") async {
        let email = rawEmail.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !email.isEmpty, email.contains("@"), email.contains(".") else {
            errorMessage = tr("Enter a valid email address to continue.")
            return
        }
        let handle = Self.normalizedHandle(rawHandle)
        guard !isDemo, mayStart() else { return }
        defer { finished() }

        isMutating = true
        errorMessage = nil
        infoMessage = nil
        defer { isMutating = false }
        do {
            var payload: [String: String] = ["email": email]
            if !handle.isEmpty { payload["handle"] = handle }
            let (data, http) = try await perform(method: "POST", path: "/api/cloud-sync/email/start", body: payload)
            if http.statusCode == 404 || http.statusCode == 501 {
                errorMessage = tr("Email sign-in is not available on this collector yet.")
                return
            }
            guard (200..<300).contains(http.statusCode) else {
                errorMessage = Self.decodeErrorMessage(from: data) ?? tr("Could not reach the local collector.")
                return
            }
            emailOtpSentTo = email
            infoMessage = tr("We sent a 6-digit sign-in code to %@.", email)
        } catch {
            errorMessage = tr("Could not reach the local collector.")
        }
    }

    func verifyEmailOtp(email rawEmail: String, code rawCode: String, handle rawHandle: String = "", deviceName rawDeviceName: String) async {
        let email = rawEmail.trimmingCharacters(in: .whitespacesAndNewlines)
        let code = rawCode.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !email.isEmpty, email.contains("@") else {
            errorMessage = tr("Enter a valid email address to continue.")
            return
        }
        guard !code.isEmpty else {
            errorMessage = tr("Enter the 6-digit code from your email to continue.")
            return
        }
        let handle = Self.normalizedHandle(rawHandle)
        let deviceName = rawDeviceName.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedDevice = deviceName.isEmpty ? Self.defaultDeviceName : deviceName
        guard !isDemo, mayStart() else { return }
        defer { finished() }

        isMutating = true
        errorMessage = nil
        infoMessage = nil
        defer { isMutating = false }
        do {
            var payload: [String: String] = [
                "email": email,
                "code": code,
                "deviceLabel": resolvedDevice,
            ]
            if !handle.isEmpty { payload["handle"] = handle }
            let (data, http) = try await perform(method: "POST", path: "/api/cloud-sync/email/verify", body: payload)
            if http.statusCode == 404 || http.statusCode == 501 {
                errorMessage = tr("Email sign-in is not available on this collector yet.")
                return
            }
            guard (200..<300).contains(http.statusCode) else {
                errorMessage = Self.decodeErrorMessage(from: data) ?? tr("Could not reach the local collector.")
                return
            }
            serviceAvailable = true
            emailOtpSentTo = nil
            await applyAuthSuccessResponse(data)
        } catch {
            errorMessage = tr("Could not reach the local collector.")
        }
    }

    func resetEmailOtp() {
        emailOtpSentTo = nil
        infoMessage = nil
        errorMessage = nil
    }

    private func applyAuthSuccessResponse(_ data: Data) async {
        if let decoded = try? JSONDecoder().decode(CloudSyncRegisterResponse.self, from: data) {
            if let code = decoded.recoveryCode, !code.isEmpty {
                pendingRecoveryCode = code
            }
            if let returnedStatus = decoded.status {
                status = returnedStatus
                return
            }
        }
        if let direct = try? JSONDecoder().decode(CloudSyncStatus.self, from: data), direct.connected {
            status = direct
            return
        }
        await refreshStatus()
    }

    func syncNow() async {
        guard !isDemo, status.connected else { return }
        isSyncing = true
        errorMessage = nil
        defer { isSyncing = false }
        do {
            var (data, http) = try await perform(method: "POST", path: "/api/cloud-sync/sync", body: [String: String]())
            if http.statusCode == 404 {
                (data, http) = try await perform(method: "POST", path: "/api/cloud-sync/sync-now", body: [String: String]())
            }
            // The session ended elsewhere: the page has to say so now.
            if http.statusCode == 401 { return await refreshStatus() }
            guard (200..<300).contains(http.statusCode) else {
                errorMessage = Self.decodeErrorMessage(from: data) ?? tr("Could not reach the local collector.")
                return
            }
            if let wrapped = try? JSONDecoder().decode(CloudSyncRegisterResponse.self, from: data),
               let updated = wrapped.status {
                status = updated
            } else if let updated = try? JSONDecoder().decode(CloudSyncStatus.self, from: data), updated.connected {
                status = updated
            } else {
                await refreshStatus()
            }
        } catch {
            errorMessage = tr("Could not reach the local collector.")
        }
    }

    // While the page is open. A collector that does not listen yet is asked
    // until it does.
    func watch(every interval: Duration? = nil) async {
        guard !isDemo else { return }
        while true {
            let soon = status.upload != nil || isSyncing || collectorUnreachable
            do { try await Task.sleep(for: interval ?? .seconds(soon ? 2 : 5)) } catch { return }
            if collectorUnreachable, !isMutating { await refreshStatus() }
            await keepUp()
        }
    }

    // What the collector did by itself: the first upload after a sign-in, a
    // sync in the background, another Mac that came or went, the end of the
    // session. The switches wait for their own answer, so that one somebody
    // just pressed does not jump back.
    func keepUp() async {
        guard !isDemo, status.connected, let (data, http) = try? await perform(method: "GET", path: "/api/cloud-sync/status"),
              http.statusCode == 200, var now = try? JSONDecoder().decode(CloudSyncStatus.self, from: data),
              status.connected, !isMutating, !Task.isCancelled else { return }
        guard now.connected else { return show(now) }
        guard !isSyncing else {
            if status.upload != now.upload { status.upload = now.upload }
            return
        }
        now.autoSync = status.autoSync
        now.includeQuota = status.includeQuota
        now.autoPublishLeague = status.autoPublishLeague
        now.quotaOffer = status.quotaOffer
        if now != status { take(now) }
    }

    // Only news about the sync replaces what the page says went wrong.
    private func take(_ latest: CloudSyncStatus) {
        if latest.lastError != status.lastError { show(latest) } else { status = latest }
    }

    // Signs another computer out. Possible while an upload runs, which can
    // take minutes.
    func removeDevice(_ device: CloudSyncDevice) async {
        guard !isDemo, status.connected, !isMutating, !device.isCurrent else { return }
        isMutating = true
        errorMessage = nil
        infoMessage = nil
        defer { isMutating = false }
        do {
            let (data, http) = try await perform(method: "POST", path: "/api/cloud-sync/devices/remove", body: ["deviceId": device.id])
            if (200..<300).contains(http.statusCode),
               let updated = (try? JSONDecoder().decode(CloudSyncRegisterResponse.self, from: data))?.status {
                let upload = status.upload
                status = updated
                status.upload = upload
                return
            }
            // No longer signed in here, or the list on screen was an old one.
            struct Failure: Decodable { let error: String? }
            if http.statusCode == 401 || (try? JSONDecoder().decode(Failure.self, from: data))?.error == "device_not_found" {
                return await refreshStatus()
            }
            errorMessage = Self.decodeErrorMessage(from: data) ?? tr("Could not reach the local collector.")
        } catch {
            errorMessage = tr("Could not reach the local collector.")
        }
    }

    // Counts both sides again on each request. Nothing changes until the
    // user has seen them and confirmed.
    func previewReplacement() async {
        guard !isDemo, status.connected, !isMutating, !isSyncing else { return }
        isMutating = true
        errorMessage = nil
        infoMessage = nil
        defer { isMutating = false }
        guard let data = await sendReplacement(ReplaceRequest(replace: false)) else { return }
        guard let preview = try? JSONDecoder().decode(CloudReplacePreview.self, from: data) else {
            errorMessage = tr("Could not reach the local collector.")
            return
        }
        guard preview.local.totalTokens > 0 else {
            errorMessage = tr("This Mac has no token totals to upload. Nothing was changed.")
            return
        }
        replacePreview = preview
    }

    func replaceCloudTotals(_ preview: CloudReplacePreview) async {
        guard !isDemo, status.connected, !isMutating, !isSyncing else { return }
        isSyncing = true
        errorMessage = nil
        infoMessage = nil
        defer { isSyncing = false }
        let request = ReplaceRequest(replace: true, expectedTokens: preview.local.totalTokens)
        guard let data = await sendReplacement(request) else { return }
        if let updated = (try? JSONDecoder().decode(CloudSyncRegisterResponse.self, from: data))?.status {
            status = updated
        } else {
            await refreshStatus()
        }
        infoMessage = tr("The cloud now holds this Mac’s current totals.")
    }

    private struct ReplaceRequest: Encodable {
        let replace: Bool
        var expectedTokens: Int?
    }

    private func sendReplacement(_ body: ReplaceRequest) async -> Data? {
        do {
            let (data, http) = try await perform(method: "POST", path: "/api/cloud-sync/replace", body: body)
            if (200..<300).contains(http.statusCode) { return data }
            if http.statusCode == 401 {
                await refreshStatus()
                return nil
            }
            struct Failure: Decodable { let error: String? }
            switch (try? JSONDecoder().decode(Failure.self, from: data))?.error {
            case "nothing_to_upload":
                errorMessage = tr("This Mac has no token totals to upload. Nothing was changed.")
            case "local_totals_changed":
                errorMessage = tr("This Mac’s totals went down since you checked. Nothing was changed.")
            case "replace_unsupported", "not_found":
                errorMessage = tr("Replacing cloud totals is not available yet. Nothing was changed.")
            case "replace_incomplete":
                errorMessage = tr("Cloud totals were cleared but not fully uploaded. Sync again to finish.")
            default:
                errorMessage = Self.decodeErrorMessage(from: data) ?? tr("Could not reach the local collector.")
            }
        } catch {
            errorMessage = tr("Could not reach the local collector.")
        }
        return nil
    }

    // One explicit choice. A failed save must never trigger a publication.
    func setRankingEnabled(_ enabled: Bool) async {
        guard !isDemo, status.connected, !isMutating, !isSyncing,
              enabled != status.autoPublishLeague, !enabled || status.displayHandle != nil else { return }
        await updatePreferences(autoPublishLeague: enabled)
        if enabled, errorMessage == nil, status.autoPublishLeague { await syncNow() }
    }

    // Sends only what was changed: a quota choice that was never made must
    // not be recorded as one.
    func updatePreferences(autoSync: Bool? = nil, autoPublishLeague: Bool? = nil, includeQuota: Bool? = nil) async {
        let previous = status
        var body: [String: Bool] = [:]
        guard !isDemo, status.connected, !isMutating, !isSyncing else { return }
        if let autoSync { body["autoSync"] = autoSync; status.autoSync = autoSync }
        if let autoPublishLeague { body["autoPublishLeaderboard"] = autoPublishLeague; status.autoPublishLeague = autoPublishLeague }
        if let includeQuota { body["includeQuota"] = includeQuota; status.includeQuota = includeQuota; status.quotaOffer = false }
        if !(await save(body)) { status = previous }
    }

    // The other computers learn the new name with this one's next upload, so
    // that is made at once unless this Mac is paused.
    @discardableResult
    func renameThisMac(_ rawName: String) async -> Bool {
        let name = rawName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !isDemo, status.connected, !isMutating, !isSyncing, !name.isEmpty,
              await save(["deviceLabel": name]) else { return false }
        if status.autoSync { Task { await syncNow() } }
        return true
    }

    private func save<Body: Encodable>(_ body: Body) async -> Bool {
        isMutating = true
        defer { isMutating = false }
        errorMessage = nil
        do {
            var (data, http) = try await perform(method: "POST", path: "/api/cloud-sync/settings", body: body)
            if http.statusCode == 404 {
                (data, http) = try await perform(method: "POST", path: "/api/cloud-sync/preferences", body: body)
            }
            guard (200..<300).contains(http.statusCode) else {
                errorMessage = Self.decodeErrorMessage(from: data) ?? tr("Could not reach the local collector.")
                return false
            }
            if let wrapped = try? JSONDecoder().decode(CloudSyncRegisterResponse.self, from: data),
               let updated = wrapped.status {
                status = updated
            } else if let updated = try? JSONDecoder().decode(CloudSyncStatus.self, from: data), updated.connected {
                status = updated
            }
            return true
        } catch {
            errorMessage = tr("Could not reach the local collector.")
            return false
        }
    }

    @discardableResult
    func updateHandle(_ rawHandle: String) async -> Bool {
        let clean = Self.normalizedHandle(rawHandle)
        guard !clean.isEmpty else {
            errorMessage = tr("Enter a display name to continue.")
            return false
        }
        return await mutateHandle(body: ["handle": clean])
    }

    @discardableResult
    func useAccountName() async -> Bool {
        await mutateHandle(body: ["useAccountName": true])
    }

    @discardableResult
    func useAnonymousHandle() async -> Bool {
        await mutateHandle(body: ["anonymous": true])
    }

    private func mutateHandle<Body: Encodable>(body: Body) async -> Bool {
        guard !isDemo, status.connected else { return false }
        isMutating = true
        errorMessage = nil
        infoMessage = nil
        defer { isMutating = false }
        do {
            let (data, http) = try await perform(method: "POST", path: "/api/cloud-sync/handle", body: body)
            if http.statusCode == 401 {
                await refreshStatus()
                return false
            }
            guard (200..<300).contains(http.statusCode) else {
                errorMessage = Self.localizedHandleError(from: data) ?? tr("Could not reach the local collector.")
                return false
            }
            if let wrapped = try? JSONDecoder().decode(CloudSyncRegisterResponse.self, from: data),
               let updated = wrapped.status {
                status = updated
            } else if let direct = try? JSONDecoder().decode(CloudSyncStatus.self, from: data), direct.connected {
                status = direct
            } else {
                await refreshStatus()
            }
            if let display = status.displayHandle {
                infoMessage = tr("Display name updated to %@.", display)
            }
            return true
        } catch {
            errorMessage = tr("Could not reach the local collector.")
            return false
        }
    }

    private static func localizedHandleError(from data: Data) -> String? {
        guard let raw = decodeErrorMessage(from: data) else { return nil }
        switch raw {
        case "Handle not allowed":
            return tr("This display name is not allowed.")
        case "Handle already taken":
            return tr("That display name is already taken.")
        case "Handle must be 2 to 24 valid characters":
            return tr("Display name must be 2 to 24 valid characters.")
        case "No account name available for this sign-in method":
            return tr("No account name is available for this sign-in method.")
        default:
            return raw
        }
    }

    func disconnect() async {
        guard !isDemo else { return }
        isMutating = true
        errorMessage = nil
        defer { isMutating = false }
        do {
            let (data, http) = try await perform(method: "POST", path: "/api/cloud-sync/disconnect", body: [String: String]())
            guard (200..<300).contains(http.statusCode) else {
                errorMessage = Self.decodeErrorMessage(from: data) ?? tr("Could not reach the local collector.")
                return
            }
            status = .disconnected
            pendingRecoveryCode = nil
        } catch {
            errorMessage = tr("Could not reach the local collector.")
        }
    }

    func deleteAccount() async {
        guard !isDemo else { return }
        isMutating = true
        errorMessage = nil
        defer { isMutating = false }
        do {
            let body: [String: Bool] = ["deleteCloudAccount": true]
            let (data, http) = try await perform(method: "POST", path: "/api/cloud-sync/disconnect", body: body)
            if http.statusCode == 401 { return await refreshStatus() }
            guard (200..<300).contains(http.statusCode) else {
                errorMessage = Self.decodeErrorMessage(from: data) ?? tr("Could not reach the local collector.")
                return
            }
            status = .disconnected
            pendingRecoveryCode = nil
        } catch {
            errorMessage = tr("Could not reach the local collector.")
        }
    }

    func dismissRecoveryCode() {
        pendingRecoveryCode = nil
    }

    private func perform(method: String, path: String) async throws -> (Data, HTTPURLResponse) {
        var request = URLRequest(url: baseURL.appendingPathComponent(path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))))
        request.httpMethod = method
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.timeoutInterval = 15
        request.setValue("sync", forHTTPHeaderField: "X-Usage-Hub-Local")
        let (data, response) = try await fetch(request)
        guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
        return (data, http)
    }

    private func perform<Body: Encodable>(method: String, path: String, body: Body) async throws -> (Data, HTTPURLResponse) {
        var request = URLRequest(url: baseURL.appendingPathComponent(path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))))
        request.httpMethod = method
        request.cachePolicy = .reloadIgnoringLocalCacheData
        // The first sync can span multiple minute-long server rate windows.
        // Allow the collector to finish the batches and return the actual result.
        // Signing in with a code is answered after the first download.
        request.timeoutInterval = switch path {
        case "/api/cloud-sync/sync", "/api/cloud-sync/replace": 600
        case "/api/cloud-sync/link", "/api/cloud-sync/email/verify",
             "/api/cloud-sync/github/exchange", "/api/cloud-sync/google/exchange": 90
        // The collector gives the service 15 seconds to answer.
        default: 30
        }
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("sync", forHTTPHeaderField: "X-Usage-Hub-Local")
        request.httpBody = try JSONEncoder().encode(body)
        request.sign()
        let (data, response) = try await fetch(request)
        guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
        return (data, http)
    }

    nonisolated private static func sentence(for problem: String?) -> String? {
        switch problem {
        case "offline": tr("The sync service cannot be reached. Check your internet connection.")
        case "service": tr("The sync service has a problem right now. Please try again later.")
        default: nil
        }
    }

    nonisolated static func decodeErrorMessage(from data: Data) -> String? {
        struct ErrorPayload: Decodable {
            let error: String?
            let message: String?
            let problem: String?
        }
        guard let payload = try? JSONDecoder().decode(ErrorPayload.self, from: data) else { return nil }
        if let known = sentence(for: payload.problem) { return known }
        let raw = (payload.message ?? payload.error)?.trimmingCharacters(in: .whitespacesAndNewlines)
        return raw.flatMap { $0.isEmpty ? nil : tr($0) }
    }
}

// The collector changes the sync, the plan costs and Claude Code's settings only
// for those who can read this file (local-key.mjs). Another user of this Mac and
// a sandboxed app cannot.
let localKeyFile = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".usage-hub/local-key")

extension URLRequest {
    // Comes last, as it covers the body. The key itself is not sent, because
    // another program could have the collector's port and keep it. Where there is
    // no key to read, the signature is a wrong one: without any, the collector
    // takes this for an app that has to be updated.
    mutating func sign(with file: URL = localKeyFile, at time: Date = Date()) {
        let key = SymmetricKey(data: (try? Data(contentsOf: file)) ?? Data())
        let seconds = Int(time.timeIntervalSince1970)
        let signed = Data("\(seconds) \(httpMethod ?? "") \(url?.path ?? "")\n".utf8) + (httpBody ?? Data())
        let code = HMAC<SHA256>.authenticationCode(for: signed, using: key).map { String(format: "%02x", $0) }.joined()
        setValue("\(seconds).\(code)", forHTTPHeaderField: "X-Usage-Hub-Signature")
    }
}
