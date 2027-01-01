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
    // Up to 1.4.1 "localOnly" was also written before anybody had been asked.
    // Since then a restriction is only written because somebody chose it.
    let chosen: Bool?

    init(_ mode: PrivacyNetworkMode, vendors: Bool) {
        self.mode = mode.rawValue
        self.vendors = vendors && mode != .localOnly
        chosen = self.vendors ? nil : true
    }

    // The mode of a file that holds a chosen restriction, and nil for any other.
    static func restricted(in file: URL) -> PrivacyNetworkMode? {
        guard let data = try? Data(contentsOf: file),
              let saved = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              saved["chosen"] as? Bool == true, let mode = saved["mode"] as? String else { return nil }
        return PrivacyNetworkMode(rawValue: mode)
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
