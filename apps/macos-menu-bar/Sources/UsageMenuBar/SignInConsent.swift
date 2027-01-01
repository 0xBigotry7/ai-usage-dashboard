import Foundation

// Signing in needs the network mode that allows it. The mode changes when a
// sign-in button is pressed, not when its window opens, and what it was is
// written down first. If nobody is signed in at the end it comes back: at once,
// or at the next launch if the app was gone by then. Only the mode and provider
// queries change. The feeds and BurnBoard stay as they were.
@MainActor
final class SignInConsent {
    static let shared = SignInConsent()
    nonisolated static let key = "privacy.modeBeforeSignIn"

    // None: never chosen, and back to that.
    private struct Before: Codable {
        let mode: PrivacyNetworkMode?
        let vendors: Bool?
    }

    private let defaults: UserDefaults
    private let save: (NetworkConsent) throws -> Void
    // Requests can overlap: a cancelled one ends after the next has begun.
    private var running = 0

    init(defaults: UserDefaults = .standard, save: @escaping (NetworkConsent) throws -> Void = { try $0.save() }) {
        self.defaults = defaults
        self.save = save
    }

    // As long as this holds, the mode is not the person's lasting choice.
    nonisolated static func isPending(in defaults: UserDefaults = .standard) -> Bool {
        defaults.object(forKey: key) != nil
    }

    // False if the mode could not be saved. Then nothing may be sent.
    func begin() -> Bool {
        let mode = PrivacyNetworkMode.stored(in: defaults)
        if mode != .cloudSync {
            let vendors = defaults.object(forKey: NetworkConsent.vendorKey) as? Bool
            // Local Only asks no provider. Signing in is no reason to start.
            let asksProviders = mode == .localAndFeeds && NetworkConsent.vendorQueries(in: defaults)
            guard let before = try? JSONEncoder().encode(Before(mode: mode, vendors: vendors)) else { return false }
            defaults.set(before, forKey: Self.key)
            do {
                try save(NetworkConsent(.cloudSync, vendors: asksProviders))
            } catch {
                forget()
                return false
            }
            if !asksProviders { defaults.set(false, forKey: NetworkConsent.vendorKey) }
            defaults.set(PrivacyNetworkMode.cloudSync.rawValue, forKey: PrivacyNetworkMode.storageKey)
        }
        running += 1
        return true
    }

    func end(connected: Bool) {
        running = max(0, running - 1)
        if connected { forget() } else if running == 0 { restore() }
    }

    // The mode stays: somebody signed in, or chose a mode by hand.
    func forget() { defaults.removeObject(forKey: Self.key) }

    // Also at launch, before anything goes by the mode. What cannot be saved
    // is kept for the next try.
    func restore() {
        guard let data = defaults.data(forKey: Self.key) else { return }
        guard let before = try? JSONDecoder().decode(Before.self, from: data) else { return forget() }
        guard (try? save(NetworkConsent(before.mode ?? .localOnly, vendors: before.vendors ?? NetworkConsent.defaultVendorQueries))) != nil
        else { return }
        // `set` with nil removes the value.
        defaults.set(before.vendors, forKey: NetworkConsent.vendorKey)
        defaults.set(before.mode?.rawValue, forKey: PrivacyNetworkMode.storageKey)
        forget()
    }
}

extension PrivacyNetworkMode: Codable {}
