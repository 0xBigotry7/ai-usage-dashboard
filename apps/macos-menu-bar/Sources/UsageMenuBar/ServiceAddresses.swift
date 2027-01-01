import Foundation

/// The addresses of BurnRings' own services. The collector and its browser
/// pages have theirs in collector/league/addresses.mjs.
enum ServiceAddress {
    static let api = "https://api.burnrings.com"
    static let resets = "https://resets.burnrings.com"

    /// Names a service in the interface.
    static func host(_ address: String) -> String { String(address.dropFirst("https://".count)) }

    /// Where this Mac keeps the random key of its BurnBoard entries. It is only
    /// a name, from the address up to v1.5.0. Renaming it would give this Mac a
    /// second identity, here or after going back to an older version.
    static let communityKey = "League.credential.v1.league-api.sailinglabs.ai"
}
