import Foundation
import XCTest
@testable import UsageMenuBar

@MainActor
final class SignInConsentTests: XCTestCase {
    // Settings and a policy file of their own, never the ones of this Mac.
    @MainActor
    private struct Place {
        let suite = "SignInConsentTests." + UUID().uuidString
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("consent-\(UUID().uuidString)/network-policy.json")
        var defaults: UserDefaults { UserDefaults(suiteName: suite)! }
        var consent: SignInConsent {
            let file = file
            return SignInConsent(defaults: defaults) { try $0.save(to: file) }
        }
        var mode: PrivacyNetworkMode? { PrivacyNetworkMode.stored(in: defaults) }
        var vendors: Bool? { defaults.object(forKey: NetworkConsent.vendorKey) as? Bool }
        // What the collector goes by.
        var policy: String {
            guard let data = try? Data(contentsOf: file),
                  let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return "none" }
            return "\(json["mode"] ?? "?") \(json["vendors"] as? Bool == true)"
        }

        init(_ mode: PrivacyNetworkMode?, vendors: Bool? = nil) {
            defaults.set(mode?.rawValue, forKey: PrivacyNetworkMode.storageKey)
            defaults.set(vendors, forKey: NetworkConsent.vendorKey)
        }

        func remove() {
            defaults.removePersistentDomain(forName: suite)
            try? FileManager.default.removeItem(at: file.deletingLastPathComponent())
        }
    }

    func testASignInThatFailsLeavesNoTrace() {
        for mode in [PrivacyNetworkMode.localOnly, .localAndFeeds, nil] {
            for vendors in [true, false, nil] {
                let place = Place(mode, vendors: vendors), consent = place.consent
                defer { place.remove() }
                XCTAssertTrue(consent.begin())
                XCTAssertEqual(place.mode, .cloudSync)
                // Whoever asked no provider before is not made to by signing in.
                XCTAssertEqual(place.policy, "cloudSync \(mode == .localAndFeeds && vendors != false)")
                XCTAssertTrue(SignInConsent.isPending(in: place.defaults))
                consent.end(connected: false)
                XCTAssertEqual(place.mode, mode)
                XCTAssertEqual(place.vendors, vendors)
                XCTAssertEqual(place.policy, "\((mode ?? .localOnly).rawValue) \(mode == .localAndFeeds && vendors != false)")
                XCTAssertFalse(SignInConsent.isPending(in: place.defaults))
            }
        }
    }

    func testSigningInKeepsTheModeAndNothingElse() {
        let place = Place(.localOnly, vendors: true), consent = place.consent
        defer { place.remove() }
        place.defaults.set(false, forKey: PrivacyNetworkMode.publicResetFeedKey)
        XCTAssertTrue(consent.begin())
        consent.end(connected: true)
        // Later requests and launches have nothing to take back.
        consent.end(connected: false)
        place.consent.restore()
        XCTAssertEqual(place.mode, .cloudSync)
        XCTAssertEqual(place.policy, "cloudSync false")
        XCTAssertEqual(place.vendors, false)
        XCTAssertFalse(place.defaults.bool(forKey: PrivacyNetworkMode.publicResetFeedKey))
        XCTAssertNil(place.defaults.object(forKey: PrivacyNetworkMode.leagueFeatureKey))
        XCTAssertFalse(SignInConsent.isPending(in: place.defaults))
    }

    func testTheNextLaunchRestoresTheModeOfASignInThatWasCutOff() {
        let place = Place(.localOnly)
        defer { place.remove() }
        // Nothing to restore, nothing written.
        place.consent.restore()
        XCTAssertEqual(place.policy, "none")
        XCTAssertTrue(place.consent.begin())
        XCTAssertEqual(place.policy, "cloudSync false")
        // The app is gone here. A new one starts.
        place.consent.restore()
        XCTAssertEqual(place.mode, .localOnly)
        XCTAssertNil(place.vendors)
        XCTAssertEqual(place.policy, "localOnly false")
        // Damaged notes are dropped and change nothing.
        place.defaults.set(Data("{".utf8), forKey: SignInConsent.key)
        place.consent.restore()
        XCTAssertEqual(place.mode, .localOnly)
        XCTAssertFalse(SignInConsent.isPending(in: place.defaults))
    }

    func testOverlappingRequestsRestoreTheModeOnlyAtTheEnd() {
        let place = Place(.localAndFeeds), consent = place.consent
        defer { place.remove() }
        XCTAssertTrue(consent.begin())
        XCTAssertTrue(consent.begin())
        consent.end(connected: false)
        XCTAssertEqual(place.mode, .cloudSync)
        XCTAssertEqual(place.policy, "cloudSync true")
        consent.end(connected: false)
        XCTAssertEqual(place.mode, .localAndFeeds)
        XCTAssertEqual(place.policy, "localAndFeeds true")
    }

    func testAModeChosenByHandMeanwhileWins() {
        let place = Place(.localOnly), consent = place.consent
        defer { place.remove() }
        XCTAssertTrue(consent.begin())
        place.defaults.set(PrivacyNetworkMode.localAndFeeds.rawValue, forKey: PrivacyNetworkMode.storageKey)
        consent.forget()
        consent.end(connected: false)
        XCTAssertEqual(place.mode, .localAndFeeds)
    }

    func testNothingStartsWithoutASavedPolicyAndARestoreIsTriedAgain() {
        let place = Place(.localOnly)
        defer { place.remove() }
        var works = false
        let file = place.file
        let consent = SignInConsent(defaults: place.defaults) {
            guard works else { throw CocoaError(.fileWriteNoPermission) }
            try $0.save(to: file)
        }
        XCTAssertFalse(consent.begin())
        XCTAssertEqual(place.mode, .localOnly)
        XCTAssertNil(place.vendors)
        XCTAssertFalse(SignInConsent.isPending(in: place.defaults))
        works = true
        XCTAssertTrue(consent.begin())
        works = false
        consent.end(connected: false)
        XCTAssertTrue(SignInConsent.isPending(in: place.defaults))
        works = true
        consent.restore()
        XCTAssertEqual(place.mode, .localOnly)
        XCTAssertEqual(place.policy, "localOnly false")
    }

    // MARK: - The client

    private final class Log: @unchecked Sendable {
        private let lock = NSLock()
        private var entries: [String] = []
        var values: [String] { lock.withLock { entries } }
        func add(_ entry: String) { lock.withLock { entries.append(entry) } }
    }

    // Records in which mode each request was made.
    private func client(_ place: Place, _ log: Log, _ answer: @escaping @Sendable (String) -> (Int, String)) -> CloudSyncClient {
        let suite = place.suite
        return CloudSyncClient(isDemo: false, consent: place.consent) { request in
            let path = request.url!.path
            log.add("\(UserDefaults(suiteName: suite)!.string(forKey: PrivacyNetworkMode.storageKey) ?? "none") \(path)")
            let (code, text) = answer(path)
            return (Data(text.utf8), HTTPURLResponse(url: request.url!, statusCode: code, httpVersion: nil, headerFields: nil)!)
        }
    }

    private nonisolated static let connected = #"{"connected":true,"handle":"A","autoSync":true,"includeQuota":true,"lastSyncAt":"2027-01-01T00:00:00Z"}"#

    func testLookingAtTheSignInChangesNothing() async {
        let place = Place(.localOnly), log = Log()
        defer { place.remove() }
        let client = client(place, log) { _ in (200, #"{"connected":false}"#) }
        // What the service offers is known without asking it.
        XCTAssertEqual(client.providers, .expected)
        await client.refreshStatus()
        // Input that makes no sense is no attempt either.
        await client.register(handle: "  ", deviceName: "")
        await client.link(handle: "a", recoveryCode: " ", deviceName: "")
        await client.exchangeGitHub(handoffCode: " ", deviceName: "")
        await client.startEmailOtp(email: "a", handle: "")
        await client.verifyEmailOtp(email: "a@example.com", code: " ", handle: "", deviceName: "")
        XCTAssertEqual(place.policy, "none")
        XCTAssertEqual(Set(log.values), ["localOnly /api/cloud-sync/status"])
        XCTAssertFalse(SignInConsent.isPending(in: place.defaults))
    }

    func testEachSignInRequestIsMadeInCloudSyncModeAndOnlySuccessKeepsIt() async {
        let attempts: [(String, @MainActor (CloudSyncClient) async -> Void)] = [
            ("register", { await $0.register(handle: "a", deviceName: "") }),
            ("link", { await $0.link(handle: "a", recoveryCode: "SYNC-1", deviceName: "") }),
            ("github/exchange", { await $0.exchangeGitHub(handoffCode: "c", deviceName: "") }),
            ("google/exchange", { await $0.exchangeGoogle(handoffCode: "c", deviceName: "") }),
            ("email/verify", { await $0.verifyEmailOtp(email: "a@example.com", code: "123456", handle: "", deviceName: "") }),
        ]
        for (path, attempt) in attempts {
            for (code, body) in [(500, #"{"error":"no"}"#), (200, #"{"ok":true,"status":\#(Self.connected)}"#)] {
                let place = Place(.localOnly), log = Log()
                defer { place.remove() }
                let client = client(place, log) { _ in (code, body) }
                await attempt(client)
                XCTAssertEqual(log.values.first, "cloudSync /api/cloud-sync/" + path)
                XCTAssertEqual(client.status.connected, code == 200)
                XCTAssertEqual(place.mode, code == 200 ? .cloudSync : .localOnly)
                XCTAssertFalse(SignInConsent.isPending(in: place.defaults))
            }
        }
        // Sending the code is a request of its own; the mode is back meanwhile.
        let place = Place(.localAndFeeds), log = Log()
        defer { place.remove() }
        let client = client(place, log) { _ in (200, #"{"ok":true}"#) }
        await client.startEmailOtp(email: "a@example.com", handle: "")
        XCTAssertEqual(client.emailOtpSentTo, "a@example.com")
        XCTAssertEqual(log.values, ["cloudSync /api/cloud-sync/email/start"])
        XCTAssertEqual(place.mode, .localAndFeeds)
    }

    func testTheBrowserSignInHoldsTheModeWhileItWaitsAndGivesItBack() async {
        let start = #"{"ok":true,"url":"https://league-api.sailinglabs.ai/v1/auth/github/start?callbackUrl=x"}"#
        for joins in [true, false] {
            let place = Place(.localOnly), log = Log()
            defer { place.remove() }
            let client = client(place, log) { path in
                path.hasSuffix("/oauth/start") ? (200, start) : (200, joins ? Self.connected : #"{"connected":false,"signIn":"failed"}"#)
            }
            var opened: [Bool] = [], pendingOnReturn: Bool?
            _ = await client.signInWithBrowser(provider: "github", deviceName: "", every: .milliseconds(1),
                                               open: { _ in opened.append(SignInConsent.isPending(in: place.defaults)) },
                                               connected: { pendingOnReturn = SignInConsent.isPending(in: place.defaults) })
            XCTAssertEqual(opened, [true])
            // Connected is enough: a quit during the first download keeps it.
            XCTAssertEqual(pendingOnReturn, joins ? false : nil)
            XCTAssertTrue(log.values.allSatisfy { $0.hasPrefix("cloudSync ") })
            XCTAssertEqual(place.mode, joins ? .cloudSync : .localOnly)
        }
    }

    func testTheCodePageAsksTheServiceOnlyWhenItIsWanted() async {
        let place = Place(.localOnly), log = Log()
        defer { place.remove() }
        let client = client(place, log) { _ in
            (200, #"{"github":true,"google":true,"githubStartUrl":"https://league-api.sailinglabs.ai/v1/auth/github/start"}"#)
        }
        let github = await client.codePage(for: "github")
        XCTAssertEqual(github?.path, "/v1/auth/github/start")
        XCTAssertEqual(log.values, ["cloudSync /api/cloud-sync/providers"])
        XCTAssertEqual(place.mode, .localOnly)
        let again = await client.codePage(for: "github")
        XCTAssertEqual(again, github)
        XCTAssertEqual(log.values.count, 1)
    }

    func testResumingFromAnotherModeKeepsCloudSyncAndLiftsAPause() async {
        let place = Place(.localAndFeeds), log = Log()
        defer { place.remove() }
        let client = client(place, log) { path in
            (200, path.hasSuffix("/settings") ? Self.connected : #"{"connected":true,"handle":"A","autoSync":false}"#)
        }
        await client.resume()
        XCTAssertEqual(log.values, [])
        await client.refreshStatus()
        await client.resume()
        XCTAssertEqual(place.mode, .cloudSync)
        XCTAssertEqual(place.policy, "cloudSync true")
        XCTAssertFalse(client.status.paused)
        XCTAssertEqual(log.values.last, "cloudSync /api/cloud-sync/settings")
    }
}
