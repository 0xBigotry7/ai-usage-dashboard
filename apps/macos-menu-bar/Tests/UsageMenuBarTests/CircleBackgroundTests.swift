import XCTest
@testable import UsageMenuBar

final class CircleBackgroundTests: XCTestCase {
    @MainActor
    func testSharingDefersBackgroundUpdatesAcrossOverlappingWindows() {
        let background = CircleBackground()
        let first = UUID(), second = UUID()
        background.shareCard(first, open: true)
        background.shareCard(first, open: true)
        background.shareCard(second, open: true)
        background.shareCard(first, open: false)
        XCTAssertEqual(background.shareWindows, [second])
        background.shareCard(second, open: false)
        XCTAssertTrue(background.shareWindows.isEmpty)
    }

    @MainActor
    func testRequiresActiveCollectorCloudConsentAndMembershipOnly() throws {
        let name = "CircleBackgroundTests." + UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: name))
        defer { defaults.removePersistentDomain(forName: name) }
        func enabled() -> Bool { CircleBackground.enabled(in: defaults, demo: false) }
        defaults.set(PrivacyNetworkMode.cloudSync.rawValue, forKey: PrivacyNetworkMode.storageKey)
        defaults.set(true, forKey: PrivacyNetworkMode.leagueFeatureKey)
        XCTAssertFalse(enabled())
        defaults.set(true, forKey: LeagueReader.liveCirclesKey)
        XCTAssertTrue(enabled())
        XCTAssertFalse(CircleBackground.enabled(in: defaults, demo: true))
        defaults.set(true, forKey: CollectorSwitch.stoppedKey)
        XCTAssertFalse(enabled())
        defaults.set(false, forKey: CollectorSwitch.stoppedKey)
        defaults.set(false, forKey: PrivacyNetworkMode.leagueFeatureKey)
        XCTAssertFalse(enabled())
        defaults.set(true, forKey: PrivacyNetworkMode.leagueFeatureKey)
        // The private log picker is independent of the overview and must
        // neither suppress approved totals nor start a new log scan.
        defaults.set("", forKey: "league.selectedSources")
        XCTAssertTrue(enabled())
        defaults.set("codex", forKey: "league.selectedSources")
        defaults.set("kimi", forKey: "league.addedSources")
        XCTAssertTrue(enabled())
        defaults.set(false, forKey: LeagueReader.liveCirclesKey)
        XCTAssertFalse(enabled())
        defaults.set(true, forKey: LeagueReader.liveCirclesKey)
        XCTAssertFalse(CircleBackground.waitsForCloud(in: defaults))
        for mode in [PrivacyNetworkMode.localOnly, .localAndFeeds] {
            defaults.set(mode.rawValue, forKey: PrivacyNetworkMode.storageKey)
            XCTAssertFalse(enabled())
            // Then the sign-in says that they resume.
            XCTAssertTrue(CircleBackground.waitsForCloud(in: defaults))
        }
        defaults.set(false, forKey: LeagueReader.liveCirclesKey)
        XCTAssertFalse(CircleBackground.waitsForCloud(in: defaults))
    }

    @MainActor
    func testASignInThatIsStillOpenSendsNothingToCircles() throws {
        let name = "CircleBackgroundTests." + UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: name))
        defer { defaults.removePersistentDomain(forName: name) }
        defaults.set(PrivacyNetworkMode.localAndFeeds.rawValue, forKey: PrivacyNetworkMode.storageKey)
        defaults.set(true, forKey: PrivacyNetworkMode.leagueFeatureKey)
        defaults.set(true, forKey: LeagueReader.liveCirclesKey)
        let consent = SignInConsent(defaults: defaults) { _ in }
        XCTAssertTrue(consent.begin())
        XCTAssertEqual(PrivacyNetworkMode.stored(in: defaults), .cloudSync)
        XCTAssertFalse(CircleBackground.enabled(in: defaults, demo: false))
        consent.end(connected: true)
        XCTAssertTrue(CircleBackground.enabled(in: defaults, demo: false))
    }

    @MainActor
    func testOnlyTheFixedTopLevelPageCanLoad() {
        let url = CircleBackground.home
        var request = URLRequest(url: url)
        XCTAssertTrue(CircleBackground.allows(request, mainFrame: true))
        XCTAssertFalse(CircleBackground.allows(request, mainFrame: false))
        request.httpMethod = "POST"
        XCTAssertFalse(CircleBackground.allows(request, mainFrame: true))
        for path in [url.absoluteString + "#redirect", url.absoluteString + "?theme=dark",
                     "http://127.0.0.1:4317/league/atlas/index.html",
                     "http://other.invalid/league/atlas/circle-background.html"] {
            XCTAssertFalse(CircleBackground.allows(URLRequest(url: URL(string: path)!), mainFrame: true))
        }
    }
}
