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

    func testDemoPlaceSupportsOnboardingAndInspectorPages() {
        let onboarding = DemoPlace("onboarding", plans: ["claude"], prepaid: ["deepseek"])
        XCTAssertEqual(onboarding?.page, .onboarding)

        let inspector = DemoPlace("inspector", plans: ["claude"], prepaid: ["deepseek"])
        XCTAssertEqual(inspector?.page, .inspector)

        let names = DemoPlace.names(plans: ["claude"], prepaid: ["deepseek"])
        XCTAssertTrue(names.contains("onboarding"))
        XCTAssertTrue(names.contains("inspector"))
    }

    func testOutboundInspectorDecodesFullContractAndRecentUploads() throws {
        let json = """
        {
          "generatedAt": "2026-12-27T08:40:00Z",
          "cliCommand": "npx ai-usage-hub inspect-outbound",
          "cloudSync": {
            "connected": true,
            "origin": "https://league-api.sailinglabs.ai",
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
            "destination": "https://league-api.sailinglabs.ai/v1/sync/push",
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
              "destination": "https://league-api.sailinglabs.ai/v1/sync/push",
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
        XCTAssertEqual(snapshot.cliCommand, "npx ai-usage-hub inspect-outbound")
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

    func testOutboundInspectorClientHandlesSuccess404AndDemo() async {
        // 1. Live 200 response on loopback endpoint.
        let successClient = OutboundInspectorClient(isDemo: false) { request in
            XCTAssertEqual(request.url?.path, "/api/outbound-inspector")
            XCTAssertEqual(request.value(forHTTPHeaderField: "X-Usage-Hub-Local"), "sync")
            let body = """
            {
              "generatedAt": "2026-12-27T08:45:00Z",
              "cliCommand": "npx ai-usage-hub inspect-outbound",
              "cloudSync": {"connected": false, "origin": "https://league-api.sailinglabs.ai", "handle": null},
              "audit": {"passed": true, "prompts": 0, "apiKeys": 0, "filePaths": 0, "hostnames": 0, "rawSessionIds": 0, "checkedBytes": 512},
              "dryRunPayload": {"destination": "https://league-api.sailinglabs.ai/v1/sync/push", "bytes": 512, "dailyUsageCount": 3, "quotaHourlyCount": 2, "body": {"dailyUsage": []}},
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
