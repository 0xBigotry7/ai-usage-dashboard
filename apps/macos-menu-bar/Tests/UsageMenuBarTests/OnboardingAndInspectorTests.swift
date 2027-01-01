import Foundation
import XCTest
@testable import UsageMenuBar

@MainActor
final class OnboardingAndInspectorTests: XCTestCase {
    private func freshDefaults() -> (UserDefaults, String) {
        let suite = "aiud.onboarding.tests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defaults.removePersistentDomain(forName: suite)
        return (defaults, suite)
    }

    func testNeedsOnboardingIsSkippedInDemoAndAfterSelection() {
        XCTAssertTrue(PrivacyNetworkMode.needsOnboarding(storedRaw: "", isDemo: false))
        XCTAssertTrue(PrivacyNetworkMode.needsOnboarding(storedRaw: "invalid-mode", isDemo: false))
        XCTAssertFalse(PrivacyNetworkMode.needsOnboarding(storedRaw: "", isDemo: true))
        XCTAssertFalse(PrivacyNetworkMode.needsOnboarding(storedRaw: PrivacyNetworkMode.localOnly.rawValue, isDemo: false))
        XCTAssertFalse(PrivacyNetworkMode.needsOnboarding(storedRaw: PrivacyNetworkMode.localAndFeeds.rawValue, isDemo: false))
        XCTAssertFalse(PrivacyNetworkMode.needsOnboarding(storedRaw: PrivacyNetworkMode.cloudSync.rawValue, isDemo: false))
    }

    func testApplyingPrivacyModesUpdatesExpectedUserDefaultsKeys() {
        let (defaults, suite) = freshDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }

        var feedStates: [Bool] = []

        // Local Only disables both public Reset Feed and League.
        PrivacyNetworkMode.localOnly.apply(to: defaults) { feedStates.append($0) }
        XCTAssertEqual(PrivacyNetworkMode.stored(in: defaults), .localOnly)
        XCTAssertFalse(defaults.bool(forKey: PrivacyNetworkMode.publicResetFeedKey))
        XCTAssertFalse(defaults.bool(forKey: PrivacyNetworkMode.leagueFeatureKey))
        XCTAssertEqual(feedStates, [false])

        // Local + Live Feeds enables Reset Feed and League.
        PrivacyNetworkMode.localAndFeeds.apply(to: defaults) { feedStates.append($0) }
        XCTAssertEqual(PrivacyNetworkMode.stored(in: defaults), .localAndFeeds)
        XCTAssertTrue(defaults.bool(forKey: PrivacyNetworkMode.publicResetFeedKey))
        XCTAssertTrue(defaults.bool(forKey: PrivacyNetworkMode.leagueFeatureKey))
        XCTAssertEqual(feedStates, [false, true])

        // Cloud Sync enables Reset Feed and League and resets banner dismissal.
        defaults.set(true, forKey: PrivacyNetworkMode.cloudSyncBannerDismissedKey)
        PrivacyNetworkMode.cloudSync.apply(to: defaults) { feedStates.append($0) }
        XCTAssertEqual(PrivacyNetworkMode.stored(in: defaults), .cloudSync)
        XCTAssertTrue(defaults.bool(forKey: PrivacyNetworkMode.publicResetFeedKey))
        XCTAssertTrue(defaults.bool(forKey: PrivacyNetworkMode.leagueFeatureKey))
        XCTAssertFalse(defaults.bool(forKey: PrivacyNetworkMode.cloudSyncBannerDismissedKey))
        XCTAssertEqual(feedStates, [false, true, true])
    }

    func testTheFirstStartAsksNothingAndKeepsEarlierChoices() {
        let (defaults, suite) = freshDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }
        let policy = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)

        XCTAssertTrue(PrivacyNetworkMode.startAutomatically(in: defaults, policy: policy))
        XCTAssertEqual(PrivacyNetworkMode.stored(in: defaults), .localAndFeeds)
        XCTAssertTrue(defaults.bool(forKey: PrivacyNetworkMode.automaticStartKey))
        XCTAssertTrue(NetworkConsent(.localAndFeeds, vendors: NetworkConsent.vendorQueries(in: defaults)).vendors)
        XCTAssertFalse(defaults.bool(forKey: PrivacyNetworkMode.publicResetFeedKey), "nobody agreed to the public feed")
        XCTAssertFalse(PrivacyNetworkMode.startAutomatically(in: defaults, policy: policy), "only once")

        // Every earlier choice stays: Local Only, provider queries off, BurnBoard hidden.
        let (chosen, other) = freshDefaults()
        defer { chosen.removePersistentDomain(forName: other) }
        PrivacyNetworkMode.localOnly.apply(to: chosen) { _ in }
        XCTAssertFalse(PrivacyNetworkMode.startAutomatically(in: chosen, policy: policy))
        XCTAssertEqual(PrivacyNetworkMode.stored(in: chosen), .localOnly)
        XCTAssertFalse(chosen.bool(forKey: PrivacyNetworkMode.automaticStartKey))
        chosen.removePersistentDomain(forName: other)
        chosen.set(false, forKey: NetworkConsent.vendorKey)
        chosen.set(false, forKey: PrivacyNetworkMode.leagueFeatureKey)
        XCTAssertTrue(PrivacyNetworkMode.startAutomatically(in: chosen, policy: policy))
        XCTAssertFalse(NetworkConsent(.localAndFeeds, vendors: NetworkConsent.vendorQueries(in: chosen)).vendors)
        XCTAssertFalse(chosen.bool(forKey: PrivacyNetworkMode.leagueFeatureKey))
    }

    func testWhoHasNoToolIsNotToldToSwitchOnWhatIsOn() {
        let signIn = tr("Sign in to an AI tool such as Codex or Kimi Code, and its ring appears here.")
        let turnOn = tr("Turn on a source on the Sources page")
        XCTAssertEqual(nothingToShowHint([:], asksVendors: true), signIn)
        XCTAssertEqual(nothingToShowHint(["codex": ConnectionChoice()], asksVendors: true), signIn)
        var off = ConnectionChoice()
        off.mode = "off"
        XCTAssertEqual(nothingToShowHint(["codex": off], asksVendors: true), turnOn)
        XCTAssertEqual(nothingToShowHint([:], asksVendors: false), turnOn)
    }

    func testTheNoteOfTheFirstStartIsThereOnlyWhileItIsTrue() throws {
        func claude(_ kind: String, state: String = "ready") throws -> UsageProvider {
            try JSONDecoder().decode(UsageProvider.self, from: Data("""
            {"id":"claude","name":"Claude Code","shortName":"CC","accent":"#888888","state":"\(state)",
             "updatedAt":"2027-01-01T00:00:00Z","sourceKind":"\(kind)","windows":[]}
            """.utf8))
        }
        func due(started: Bool = true, mode: PrivacyNetworkMode = .localAndFeeds, asksVendors: Bool = true,
                 signedIn: Bool = false, claude kind: String = "local_cache", state: String = "ready") throws -> Bool {
            AutomaticStartBanner.isDue(started: started, mode: mode, asksVendors: asksVendors,
                                       signedIn: signedIn, sources: [try claude(kind, state: state)])
        }
        XCTAssertTrue(try due())
        XCTAssertFalse(try due(started: false), "dismissed, or a mode was chosen")
        XCTAssertFalse(try due(signedIn: true), "usage is uploaded")
        XCTAssertFalse(try due(mode: .cloudSync), "a sign-in is under way or done")
        XCTAssertFalse(try due(mode: .localOnly))
        XCTAssertFalse(try due(asksVendors: false), "no vendor is asked")
        for kind in ["cli", "oauth_usage"] { XCTAssertFalse(try due(claude: kind), "Claude is asked") }
        for state in ["error", "auth_error", "needs_configuration"] {
            XCTAssertFalse(try due(claude: "session_logs", state: state), "Claude was asked and the question failed")
        }
        XCTAssertTrue(try due(claude: "status_line"))
        XCTAssertTrue(try due(claude: "session_logs"))
        XCTAssertTrue(try due(claude: "first_reading", state: "waiting"))
        XCTAssertTrue(try due(claude: "local_cache", state: "needs_configuration"))
    }

    func testLostPreferencesPutNoMacOnlineThatWasKeptOff() throws {
        let policy = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: policy) }
        func start() -> (automatic: Bool, mode: PrivacyNetworkMode?, vendors: Bool, board: Bool) {
            let (defaults, suite) = freshDefaults()
            defer { defaults.removePersistentDomain(forName: suite) }
            let automatic = PrivacyNetworkMode.startAutomatically(in: defaults, policy: policy)
            return (automatic, PrivacyNetworkMode.stored(in: defaults), NetworkConsent.vendorQueries(in: defaults),
                    defaults.bool(forKey: PrivacyNetworkMode.leagueFeatureKey))
        }

        // 1.4.1 wrote this before it had asked, so it is nobody's choice.
        try Data(#"{"version":1,"mode":"localOnly","vendors":false}"#.utf8).write(to: policy)
        XCTAssertTrue(start().automatic)
        XCTAssertEqual(start().mode, .localAndFeeds)

        try NetworkConsent(.localOnly, vendors: true).save(to: policy)
        XCTAssertFalse(start().automatic)
        XCTAssertEqual(start().mode, .localOnly)
        XCTAssertFalse(start().board)

        try NetworkConsent(.cloudSync, vendors: false).save(to: policy)
        XCTAssertEqual(start().mode, .localAndFeeds, "a permission is not brought back")
        XCTAssertFalse(start().vendors)

        try NetworkConsent(.cloudSync, vendors: true).save(to: policy)
        XCTAssertTrue(start().vendors)
    }

    func testAFirstReadingIsNoFault() throws {
        let card = try JSONDecoder().decode(UsageProvider.self, from: Data(#"""
        {"id":"grok","name":"Grok Build","shortName":"GR","accent":"#888888","state":"waiting","updatedAt":null,
         "sourceKind":"first_reading","windows":[],"message":"Taking the first reading…"}
        """#.utf8))
        XCTAssertTrue(card.isAwaited)
        XCTAssertTrue(card.isDegraded, "it has no figures to use")
        XCTAssertFalse(card.needsAttention)
        XCTAssertEqual(card.awaitedText, tr("Reading…"))
        XCTAssertEqual(providerHealthColor(card), .secondary)
        XCTAssertFalse(try XCTUnwrap(menuBarSummary([card])).contains(tr("Unavailable")))
        for (language, table) in [("zh-Hans", simplifiedChineseWords), ("ar", arabicWords)] {
            XCTAssertNotNil(table[try XCTUnwrap(card.message)], language)
        }
    }

    // Kimi Code after its short sign-in ran out, before any reading was kept.
    func testAToolThatOnlyHasToBeOpenedIsNoFault() throws {
        func card(_ kind: String) throws -> UsageProvider {
            try JSONDecoder().decode(UsageProvider.self, from: Data("""
            {"id":"kimi","name":"Kimi Code","shortName":"KM","accent":"#888888","state":"needs_configuration",
             "updatedAt":"2027-01-01T00:00:00Z","sourceKind":"\(kind)","windows":[],
             "message":"Open Kimi Code once and the remaining quota appears here."}
            """.utf8))
        }
        let calm = try card("local_cache")
        XCTAssertTrue(calm.isAwaited)
        XCTAssertFalse(calm.isFirstReading)
        XCTAssertFalse(calm.needsAttention)
        XCTAssertEqual(calm.awaitedText, tr("No reading yet"))
        XCTAssertEqual(providerHealthColor(calm), .secondary)
        XCTAssertFalse(try XCTUnwrap(menuBarSummary([calm])).contains(tr("Unavailable")))
        // The same state with something to repair is one.
        let broken = try card("cli_session")
        XCTAssertFalse(broken.isAwaited)
        XCTAssertTrue(broken.needsAttention)
        XCTAssertEqual(providerHealthColor(broken), .red)
    }

    // Claude Code hands over its figures while it is used. Between two uses
    // they grow old, and there is nothing to repair.
    func testAnOldReadingThatNobodyAsksForIsNoFault() throws {
        let read = ISO8601DateFormatter().string(from: Date().addingTimeInterval(-3 * 3_600))
        func card(_ mark: String, state: String = "ready") throws -> UsageProvider {
            try JSONDecoder().decode(UsageProvider.self, from: Data("""
            {"id":"claude","name":"Claude Code","shortName":"CL","accent":"#d97757","state":"\(state)","updatedAt":"\(read)",
             "sourceKind":"local_cache","windows":[{"id":"weekly","label":"Weekly","durationSeconds":604800,"usedPercent":41}]\(mark)}
            """.utf8))
        }
        let calm = try card(#","passive":true"#)
        XCTAssertTrue(calm.isStale, "it keeps its clock and its pale ring")
        XCTAssertFalse(calm.needsAttention)
        XCTAssertEqual(CollectorHealth.attention([calm]), 0)
        XCTAssertEqual(providerHealthColor(calm), .secondary)
        // Where BurnRings asks by itself, nobody has answered for that long.
        for mark in ["", #","passive":false"#] {
            let old = try card(mark)
            XCTAssertEqual(CollectorHealth.attention([old]), 1)
            XCTAssertEqual(providerHealthColor(old), .orange)
        }
        // A fault is one, whoever brings the figures.
        for state in ["auth_error", "error"] {
            let broken = try card(#","passive":true"#, state: state)
            XCTAssertEqual(CollectorHealth.attention([broken]), 1, state)
            XCTAssertEqual(providerHealthColor(broken), .red, state)
        }
    }

    func testDemoPlaceSupportsOnboardingAndInspectorPages() {
        let onboarding = DemoPlace("onboarding", plans: ["claude"], prepaid: ["deepseek"])
        XCTAssertEqual(onboarding?.page, .onboarding)

        let inspector = DemoPlace("inspector", plans: ["claude"], prepaid: ["deepseek"])
        XCTAssertEqual(inspector?.page, .inspector)

        let names = DemoPlace.names(plans: ["claude"], prepaid: ["deepseek"])
        XCTAssertTrue(names.contains("onboarding"))
        XCTAssertTrue(names.contains("inspector"))
        XCTAssertTrue(names.contains("display"))
        XCTAssertTrue(names.contains("sync"))

        // Legacy section aliases stay compatible and route cleanly to `.display`.
        XCTAssertEqual(DemoPlace("appearance", plans: ["claude"], prepaid: [])?.section, .display)
        XCTAssertEqual(DemoPlace("otherPlaces", plans: ["claude"], prepaid: [])?.section, .display)
        XCTAssertEqual(DemoPlace("display", plans: ["claude"], prepaid: [])?.section, .display)
        XCTAssertEqual(DemoPlace("sync", plans: ["claude"], prepaid: [])?.section, .sync)

        XCTAssertEqual(AppLink(URL(string: "aiusage-dashboard://settings")!), .settings)
        XCTAssertEqual(AppLink(URL(string: "aiusage-dashboard://settings/appearance")!), .settingsSection(.display))
        XCTAssertEqual(AppLink(URL(string: "aiusage-dashboard://settings/otherPlaces")!), .settingsSection(.display))
        XCTAssertEqual(AppLink(URL(string: "aiusage-dashboard://settings/sync")!), .settingsSection(.sync))
    }

    func testProviderAccessForUpgradesAndExplicitOptOut() {
        let (defaults, suite) = freshDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }
        XCTAssertTrue(NetworkConsent.vendorQueries(in: defaults))
        for mode in PrivacyNetworkMode.allCases {
            let consent = NetworkConsent(mode, vendors: NetworkConsent.vendorQueries(in: defaults))
            XCTAssertEqual(consent.vendors, mode != .localOnly)
        }
        defaults.set(false, forKey: NetworkConsent.vendorKey)
        XCTAssertFalse(NetworkConsent.vendorQueries(in: defaults))
        defaults.set(true, forKey: NetworkConsent.vendorKey)
        XCTAssertTrue(NetworkConsent.vendorQueries(in: defaults))
        XCTAssertFalse(NetworkConsent(.localOnly, vendors: true).vendors)
    }

    func testPolicyIsSeparateFromPrivateConnections() throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let connections = folder.appendingPathComponent("desktop-connections.json")
        let original = Data(#"{"version":1,"unknown":"preserve"}"#.utf8)
        try original.write(to: connections)
        let file = folder.appendingPathComponent("network-policy.json")
        for mode in PrivacyNetworkMode.allCases {
            try NetworkConsent(mode, vendors: true).save(to: file)
            let json = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: Any])
            XCTAssertEqual(json["mode"] as? String, mode.rawValue)
            XCTAssertEqual(json["vendors"] as? Bool, mode != .localOnly)
            XCTAssertEqual(json["version"] as? Int, 1)
            XCTAssertEqual(try Data(contentsOf: connections), original)
        }
        let events = parseSourceEvents("""
        [source] 2026-12-01T06:06:00.000Z deepseek: started as auth_error, no reading, via API
        [source] 2026-12-01T06:07:00.000Z deepseek: now ready, balance, via API
        """)
        XCTAssertEqual(events["deepseek"]?.map { $0.reading }, [false, true])
    }

    func testLeavingCloudModePausesSyncForBothLowerModes() {
        let (defaults, suite) = freshDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }

        var feedStates: [Bool] = []
        var pauseCalls = 0

        applyPrivacyNetworkMode(
            .cloudSync,
            defaults: defaults,
            setResetFeed: { feedStates.append($0) },
            pauseCloudSyncIfConnected: { pauseCalls += 1 }
        )
        XCTAssertEqual(pauseCalls, 0)
        XCTAssertEqual(feedStates, [true])
        XCTAssertTrue(defaults.bool(forKey: PrivacyNetworkMode.leagueFeatureKey))

        applyPrivacyNetworkMode(
            .localAndFeeds,
            defaults: defaults,
            setResetFeed: { feedStates.append($0) },
            pauseCloudSyncIfConnected: { pauseCalls += 1 }
        )
        XCTAssertEqual(pauseCalls, 1)
        XCTAssertEqual(feedStates, [true, true])

        applyPrivacyNetworkMode(
            .localOnly,
            defaults: defaults,
            setResetFeed: { feedStates.append($0) },
            pauseCloudSyncIfConnected: { pauseCalls += 1 }
        )
        XCTAssertEqual(pauseCalls, 2)
        XCTAssertEqual(feedStates, [true, true, false])
        XCTAssertFalse(defaults.bool(forKey: PrivacyNetworkMode.publicResetFeedKey))
        XCTAssertFalse(defaults.bool(forKey: PrivacyNetworkMode.leagueFeatureKey))
    }

    func testRemainingAlertThresholdMappingPreservesExistingUsedPreference() {
        XCTAssertEqual(AlertThreshold.remainingOptions, [5, 10, 15, 20, 25, 30, 35, 40, 45, 50])
        XCTAssertEqual(AlertThreshold.defaultRemaining, 20)
        XCTAssertEqual(AlertThreshold.defaultUsed, 80)

        // Existing saved `80` used automatically renders as `20%` remaining.
        XCTAssertEqual(AlertThreshold.remaining(fromUsed: 80), 20)
        XCTAssertEqual(AlertThreshold.used(fromRemaining: 20), 80)

        // Stepping down remaining increases used; stepping up remaining decreases used.
        XCTAssertEqual(AlertThreshold.used(fromRemaining: 15), 85)
        XCTAssertEqual(AlertThreshold.used(fromRemaining: 25), 75)

        // Boundaries clamp strictly to remaining 5...50 (used 50...95).
        XCTAssertEqual(AlertThreshold.remaining(fromUsed: 95), 5)
        XCTAssertEqual(AlertThreshold.remaining(fromUsed: 99), 5)
        XCTAssertEqual(AlertThreshold.remaining(fromUsed: 50), 50)
        XCTAssertEqual(AlertThreshold.remaining(fromUsed: 10), 50)
        XCTAssertEqual(AlertThreshold.used(fromRemaining: 5), 95)
        XCTAssertEqual(AlertThreshold.used(fromRemaining: 1), 95)
        XCTAssertEqual(AlertThreshold.used(fromRemaining: 50), 50)
        XCTAssertEqual(AlertThreshold.used(fromRemaining: 75), 50)
    }

    func testGlassTintPresetMatchesClosestLegacyValue() {
        XCTAssertEqual(GlassTintPreset.closest(to: 0.0), .subtle)
        XCTAssertEqual(GlassTintPreset.closest(to: 0.02), .subtle)
        XCTAssertEqual(GlassTintPreset.closest(to: 0.075), .standard)
        XCTAssertEqual(GlassTintPreset.closest(to: 0.11), .standard)
        XCTAssertEqual(GlassTintPreset.closest(to: 0.16), .frosted)
        XCTAssertEqual(GlassTintPreset.closest(to: 0.2), .frosted)
        XCTAssertEqual(GlassTintPreset.closest(to: .nan), .standard)
    }

    func testOutboundInspectorDecodesFullContractAndRecentUploads() throws {
        let json = """
        {
          "generatedAt": "2026-12-27T08:40:00Z",
          "cliCommand": "npx burnrings inspect-outbound",
          "cloudSync": {
            "connected": true,
            "origin": "https://api.burnrings.com",
            "handle": "gary"
          },
          "audit": {
            "passed": true,
            "prompts": 0,
            "apiKeys": 0,
            "filePaths": 0,
            "hostnames": 0,
            "rawSessionIds": 0,
            "checkedBytes": 1420
          },
          "dryRunPayload": {
            "destination": "https://api.burnrings.com/v1/sync/push",
            "bytes": 1420,
            "dailyUsageCount": 12,
            "quotaHourlyCount": 4,
            "body": {
              "dailyUsage": [{"utcDate": "2026-12-27", "source": "claude", "totalTokens": 500000}],
              "quotaHourly": []
            }
          },
          "recentUploads": [
            {
              "at": "2026-12-27T08:30:00Z",
              "destination": "https://api.burnrings.com/v1/sync/push",
              "kind": "sync",
              "bytes": 1420,
              "status": 200,
              "summary": "12 daily rows · 4 hourly rows",
              "payload": {"acceptedDaily": 12}
            }
          ]
        }
        """
        let snapshot = try OutboundInspectorSnapshot.decode(from: Data(json.utf8))
        XCTAssertEqual(snapshot.cliCommand, "npx burnrings inspect-outbound")
        XCTAssertTrue(snapshot.cloudSync.connected)
        XCTAssertEqual(snapshot.cloudSync.displayHandle, "@gary")
        XCTAssertTrue(snapshot.audit.passed)
        XCTAssertEqual(snapshot.audit.totalFlagged, 0)
        XCTAssertEqual(snapshot.audit.checkedBytes, 1420)
        XCTAssertEqual(snapshot.dryRunPayload.dailyUsageCount, 12)
        XCTAssertEqual(snapshot.dryRunPayload.quotaHourlyCount, 4)
        XCTAssertTrue(snapshot.dryRunPayload.prettyBodyJSON.contains("\"utcDate\" : \"2026-12-27\""))
        XCTAssertEqual(snapshot.recentUploads.count, 1)
        XCTAssertEqual(snapshot.recentUploads[0].status, 200)
        XCTAssertTrue(snapshot.recentUploads[0].prettyPayloadJSON.contains("\"acceptedDaily\" : 12"))
    }

    func testInspectorDistinguishesPausedAccountsAndPartialPreviews() throws {
        let data = Data("""
        {
          "cloudSync": {"connected": true, "cloudAllowed": false},
          "dryRunPayload": {
            "truncated": true, "dailyUsageCount": 401, "quotaHourlyCount": 2,
            "body": {"dailyUsage": [{}, {}], "quotaHourly": [{}], "deviceLabel": "macOS Device"}
          }
        }
        """.utf8)
        let snapshot = try OutboundInspectorSnapshot.decode(from: data)
        XCTAssertTrue(snapshot.cloudSync.connected)
        XCTAssertFalse(snapshot.cloudSync.cloudAllowed)
        XCTAssertTrue(snapshot.dryRunPayload.truncated)
        XCTAssertEqual(snapshot.dryRunPayload.previewRowCount, 3)
        XCTAssertTrue(snapshot.dryRunPayload.prettyBodyJSON.contains("macOS Device"))
    }

    func testOutboundInspectorClientHandlesSuccess404AndDemo() async {
        // 1. Live 200 response on loopback endpoint.
        let successClient = OutboundInspectorClient(isDemo: false, deviceName: " Mac mini ") { request in
            XCTAssertEqual(request.url?.path, "/api/outbound-inspector")
            // The name signing in would send, so that the preview shows it.
            XCTAssertEqual(request.url?.query, "deviceLabel=Mac%20mini")
            XCTAssertEqual(request.value(forHTTPHeaderField: "X-Usage-Hub-Local"), "sync")
            let body = """
            {
              "generatedAt": "2026-12-27T08:45:00Z",
              "cliCommand": "npx burnrings inspect-outbound",
              "cloudSync": {"connected": false, "origin": "https://api.burnrings.com", "handle": null},
              "audit": {"passed": true, "prompts": 0, "apiKeys": 0, "filePaths": 0, "hostnames": 0, "rawSessionIds": 0, "checkedBytes": 512},
              "dryRunPayload": {"destination": "https://api.burnrings.com/v1/sync/push", "bytes": 512, "dailyUsageCount": 3, "quotaHourlyCount": 2, "body": {"dailyUsage": []}},
              "recentUploads": []
            }
            """
            return (Data(body.utf8), HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }
        await successClient.load()
        XCTAssertFalse(successClient.serviceUnavailable)
        XCTAssertNil(successClient.errorMessage)
        XCTAssertEqual(successClient.snapshot?.dryRunPayload.dailyUsageCount, 3)
        XCTAssertEqual(successClient.snapshot?.recentUploads.count, 0)

        // 2. Older collector returning 404 falls back cleanly without crashing.
        let unavailableClient = OutboundInspectorClient(isDemo: false) { request in
            (Data(), HTTPURLResponse(url: request.url!, statusCode: 404, httpVersion: nil, headerFields: nil)!)
        }
        await unavailableClient.load()
        XCTAssertTrue(unavailableClient.serviceUnavailable)
        XCTAssertNil(unavailableClient.snapshot)
        XCTAssertNil(unavailableClient.errorMessage)

        // 3. Demo mode returns rich synthetic payload without touching network.
        let demoClient = OutboundInspectorClient(isDemo: true) { _ in
            XCTFail("Demo mode must not make network requests")
            throw URLError(.cancelled)
        }
        await demoClient.load()
        XCTAssertFalse(demoClient.serviceUnavailable)
        XCTAssertEqual(demoClient.snapshot?.audit.passed, true)
        XCTAssertEqual(demoClient.snapshot?.audit.totalFlagged, 0)
        XCTAssertGreaterThan(demoClient.snapshot?.dryRunPayload.bytes ?? 0, 100)
    }
}
