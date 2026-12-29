import Foundation

// Publish only the permissions needed by the loopback collector. Keep this
// separate from connection secrets and user-maintained provider overrides.
struct NetworkConsent: Encodable {
    static let vendorKey = "privacy.vendorQueries"
    // v1.2.2 persisted a false policy even when this preference had never
    // been set. Only the preference records the person's explicit choice.
    static let defaultVendorQueries = true

    static func vendorQueries(in defaults: UserDefaults = .standard) -> Bool {
        guard defaults.object(forKey: vendorKey) != nil else { return defaultVendorQueries }
        return defaults.bool(forKey: vendorKey)
    }

    static let file = FileManager.default.homeDirectoryForCurrentUser
        .appendingPathComponent(".usage-hub/network-policy.json")

    let version = 1
    let mode: String
    let vendors: Bool

    init(_ mode: PrivacyNetworkMode, vendors: Bool) {
        self.mode = mode.rawValue
        self.vendors = vendors && mode != .localOnly
    }

    func save(to file: URL = Self.file) throws {
        let data = try JSONEncoder().encode(self)
        if let previous = try? Data(contentsOf: file), previous == data { return }
        try writePrivateAtomically(data, to: file)
    }

    static var allowsFeeds: Bool {
        PrivacyNetworkMode.stored()?.enablesPublicResetFeed == true
    }
}

@MainActor
func applyPrivacyNetworkMode(
    _ mode: PrivacyNetworkMode,
    defaults: UserDefaults = .standard,
    setResetFeed: ((Bool) -> Void)? = nil,
    pauseCloudSyncIfConnected: (() -> Void)? = nil
) {
    mode.apply(to: defaults, setResetFeed: setResetFeed)
    if mode != .cloudSync {
        pauseCloudSyncIfConnected?()
    }
}
