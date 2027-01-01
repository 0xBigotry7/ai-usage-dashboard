import Foundation
import XCTest
@testable import UsageMenuBar

@MainActor
final class CloudSyncClientTests: XCTestCase {
    func testDecodesCamelAndSnakeCaseCloudSyncStatus() throws {
        let camel = """
        {
          "connected": true,
          "handle": "gary",
          "deviceId": "dev-1",
          "deviceName": "Gary's MacBook Pro",
          "autoSync": true,
          "autoPublishLeague": true,
          "lastSyncedAt": "2026-12-27T07:00:00Z",
          "devices": [
            {"id": "dev-1", "name": "Gary's MacBook Pro", "platform": "macos", "lastSeenAt": "2026-12-27T07:00:00Z"},
            {"id": "dev-2", "name": "Mac mini", "platform": "macos", "lastSeenAt": "2026-12-26T22:00:00Z"}
          ]
        }
        """
        let decodedCamel = try JSONDecoder().decode(CloudSyncStatus.self, from: Data(camel.utf8))
        XCTAssertTrue(decodedCamel.connected)
        XCTAssertEqual(decodedCamel.displayHandle, "@gary")
        XCTAssertEqual(decodedCamel.devices.count, 2)
        XCTAssertTrue(decodedCamel.devices[0].isCurrent)
        XCTAssertFalse(decodedCamel.devices[1].isCurrent)
        XCTAssertTrue(decodedCamel.autoSync)
        XCTAssertTrue(decodedCamel.autoPublishLeague)
        XCTAssertNotNil(decodedCamel.lastSyncedDate)

        let snake = """
        {
          "linked": true,
          "username": "@alice",
          "device_id": "d2",
          "device_name": "Studio",
          "auto_sync": false,
          "auto_publish_league": true,
          "last_synced_at": "2026-12-27T06:30:00Z",
          "linked_devices": [
            {"device_id": "d2", "device_name": "Studio", "os": "darwin", "last_seen_at": "2026-12-27T06:30:00Z", "is_current": true}
          ]
        }
        """
        let decodedSnake = try JSONDecoder().decode(CloudSyncStatus.self, from: Data(snake.utf8))
        XCTAssertTrue(decodedSnake.connected)
        XCTAssertEqual(decodedSnake.displayHandle, "@alice")
        XCTAssertFalse(decodedSnake.autoSync)
        XCTAssertTrue(decodedSnake.autoPublishLeague)
        XCTAssertEqual(decodedSnake.devices.first?.name, "Studio")
        let collectorPayload = """
        {
          "connected": true,
          "enabled": true,
          "origin": "https://api.burnrings.com",
          "handle": "gary",
          "deviceId": "dev-1",
          "deviceLabel": "Gary's MacBook Pro",
          "autoSync": true,
          "autoPublishLeaderboard": true,
          "lastSyncAt": 1735282800000,
          "devices": [
            {"id": "dev-1", "label": "Gary's MacBook Pro", "platform": "darwin", "lastSeenAt": 1735282800000},
            {"id": "dev-2", "label": "Mac mini", "platform": "darwin", "lastSeenAt": 1735250400000}
          ]
        }
        """
        let decodedCollector = try JSONDecoder().decode(CloudSyncStatus.self, from: Data(collectorPayload.utf8))
        XCTAssertTrue(decodedCollector.connected)
        XCTAssertEqual(decodedCollector.deviceName, "Gary's MacBook Pro")
        XCTAssertEqual(decodedCollector.devices.first?.name, "Gary's MacBook Pro")
        XCTAssertTrue(decodedCollector.autoPublishLeague)
        XCTAssertNotNil(decodedCollector.lastSyncedDate)
        XCTAssertNotNil(decodedCollector.devices.first?.lastSeenDate)
    }

    // The service writes when a device was last seen once an hour. No sentence
    // may name a minute that it does not know.
    func testAnotherDeviceIsSeenToTheHour() {
        let defaults = UserDefaults.standard
        let before = defaults.string(forKey: AppLanguage.preferenceKey)
        defer { defaults.set(before, forKey: AppLanguage.preferenceKey) }
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        func text(_ minutes: Double) -> String { coarseAge(since: now.addingTimeInterval(-minutes * 60), now: now) }
        defaults.set("en", forKey: AppLanguage.preferenceKey)
        for minutes in [-5.0, 0, 59, 75, 119] { XCTAssertEqual(text(minutes), "less than 2 hours ago") }
        XCTAssertEqual(text(120), "2 hours ago")
        XCTAssertEqual(text(47 * 60 + 59), "47 hours ago")
        XCTAssertEqual(text(48 * 60), "2 days ago")
        defaults.set("fr", forKey: AppLanguage.preferenceKey)
        XCTAssertEqual(tr("Last seen %@", text(5)), "Vu il y a moins de 2 heures")
    }

    func testHandles404GracefullyForOlderCollectors() async {
        let client = CloudSyncClient(isDemo: false) { request in
            let response = HTTPURLResponse(url: request.url!, statusCode: 404, httpVersion: nil, headerFields: nil)!
            return (Data(), response)
        }
        await client.refreshStatus()
        XCTAssertFalse(client.serviceAvailable)
        XCTAssertFalse(client.status.connected)
        XCTAssertNil(client.errorMessage)
    }

    func testRegisterLinkSyncPreferencesAndDisconnectLifecycle() async {
        let calls = CallRecorder()
        let client = CloudSyncClient(isDemo: false) { request in
            XCTAssertEqual(request.value(forHTTPHeaderField: "X-Usage-Hub-Local"), "sync")
            let path = request.url?.path ?? ""
            let method = request.httpMethod ?? "GET"
            let bodyText = request.httpBody.flatMap { String(data: $0, encoding: .utf8) } ?? ""
            calls.record("\(method) \(path) \(bodyText)")
            let url = request.url!
            switch "\(method) \(path)" {
            case "POST /api/cloud-sync/register":
                let body = """
                {
                  "ok": true,
                  "recoveryCode": "SYNC-ABCD-1234-EFGH",
                  "status": {
                    "connected": true,
                    "handle": "gary",
                    "deviceId": "dev-mac",
                    "deviceLabel": "Work Mac",
                    "autoSync": true,
                    "autoPublishLeaderboard": false,
                    "devices": [{"id": "dev-mac", "label": "Work Mac", "isCurrent": true}]
                  }
                }
                """
                return (Data(body.utf8), HTTPURLResponse(url: url, statusCode: 201, httpVersion: nil, headerFields: nil)!)
            case "POST /api/cloud-sync/sync":
                let body = """
                {
                  "ok": true,
                  "status": {
                    "connected": true,
                    "handle": "gary",
                    "deviceId": "dev-mac",
                    "deviceLabel": "Work Mac",
                    "autoSync": true,
                    "autoPublishLeaderboard": false,
                    "lastSyncAt": "2026-12-27T07:45:00Z",
                    "devices": [{"id": "dev-mac", "label": "Work Mac", "isCurrent": true}]
                  }
                }
                """
                return (Data(body.utf8), HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
            case "POST /api/cloud-sync/settings":
                return (Data(#"{"error":"Simulated rejection"}"#.utf8),
                        HTTPURLResponse(url: url, statusCode: 500, httpVersion: nil, headerFields: nil)!)
            case "POST /api/cloud-sync/disconnect":
                return (Data(#"{"ok":true,"status":{"connected":false}}"#.utf8), HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
            case "POST /api/cloud-sync/link":
                let body = """
                {
                  "ok": true,
                  "status": {
                    "connected": true,
                    "handle": "gary",
                    "deviceId": "dev-mini",
                    "deviceLabel": "Mac mini",
                    "autoSync": true,
                    "autoPublishLeaderboard": true,
                    "devices": [
                      {"id": "dev-mac", "label": "Work Mac"},
                      {"id": "dev-mini", "label": "Mac mini", "isCurrent": true}
                    ]
                  }
                }
                """
                return (Data(body.utf8), HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
            default:
                return (Data(), HTTPURLResponse(url: url, statusCode: 404, httpVersion: nil, headerFields: nil)!)
            }
        }

        // Empty handle validation.
        await client.register(handle: "   ", deviceName: "Work Mac")
        XCTAssertNotNil(client.errorMessage)
        XCTAssertFalse(client.status.connected)

        // Register surfaces one-time recovery code and connected status.
        await client.register(handle: "@gary", deviceName: "Work Mac")
        XCTAssertTrue(client.status.connected)
        XCTAssertEqual(client.status.displayHandle, "@gary")
        XCTAssertEqual(client.pendingRecoveryCode, "SYNC-ABCD-1234-EFGH")
        client.dismissRecoveryCode()
        XCTAssertNil(client.pendingRecoveryCode)

        // Sync updates timestamp.
        await client.syncNow()
        XCTAssertEqual(client.status.lastSyncedAt, "2026-12-27T07:45:00Z")

        // Failed preference update rolls back optimistic change and shows server error.
        let attempts = calls.values.count
        await client.setRankingEnabled(true)
        XCTAssertEqual(calls.values.count, attempts + 1)
        XCTAssertTrue(client.status.autoSync)
        XCTAssertFalse(client.status.autoPublishLeague)
        XCTAssertEqual(client.errorMessage, "Simulated rejection")

        // Disconnect resets status.
        await client.disconnect()
        XCTAssertFalse(client.status.connected)

        // Link merges multi-device status.
        await client.link(handle: "gary", recoveryCode: "SYNC-ABCD-1234-EFGH", deviceName: "Mac mini")
        XCTAssertTrue(client.status.connected)
        XCTAssertEqual(client.status.devices.count, 2)

        // Delete removes cloud account via /api/cloud-sync/disconnect with deleteCloudAccount: true.
        await client.deleteAccount()
        XCTAssertFalse(client.status.connected)
        XCTAssertTrue(calls.values.contains { $0.hasPrefix("POST /api/cloud-sync/disconnect") && $0.contains("deleteCloudAccount") })
    }

    func testRankingSelectionSavesThenPublishesOnceAndHonorsOptOut() async {
        let calls = CallRecorder()
        let client = CloudSyncClient(isDemo: false) { request in
            let url = request.url!
            calls.record(url.path)
            let enabled = url.path.hasSuffix("/sync") ||
                String(decoding: request.httpBody ?? Data(), as: UTF8.self).contains("\"autoPublishLeaderboard\":true")
            let response = """
            {"connected":true,"handle":"TestName","autoSync":false,"autoPublishLeaderboard":\(enabled)}
            """
            return (Data(response.utf8), HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }
        await client.refreshStatus()
        XCTAssertFalse(client.status.autoPublishLeague)
        await client.setRankingEnabled(true)
        XCTAssertTrue(client.status.autoPublishLeague)
        XCTAssertFalse(client.status.autoSync)
        XCTAssertFalse(client.status.includeQuota)
        await client.setRankingEnabled(true)
        await client.setRankingEnabled(false)
        XCTAssertFalse(client.status.autoPublishLeague)
        XCTAssertEqual(calls.values, ["/api/cloud-sync/status", "/api/cloud-sync/settings",
                                      "/api/cloud-sync/sync", "/api/cloud-sync/settings"])
    }

    // MARK: - Signing in is the choice to sync

    private func client(_ calls: CallRecorder, _ answer: @escaping @Sendable (String, Int) -> (Int, String)) -> CloudSyncClient {
        CloudSyncClient(isDemo: false) { request in
            let url = request.url!
            let body = request.httpBody.map { String(decoding: $0, as: UTF8.self) } ?? ""
            let line = "\(request.httpMethod ?? "GET") \(url.path) \(body)"
            calls.record(line)
            let (code, text) = answer(url.path, calls.values.filter { $0.contains(url.path) }.count)
            return (Data(text.utf8), HTTPURLResponse(url: url, statusCode: code, httpVersion: nil, headerFields: nil)!)
        }
    }

    private nonisolated static let startAnswer = #"{"ok":true,"url":"https://api.burnrings.com/v1/auth/github/start?callbackUrl=x","expiresInSeconds":600}"#

    func testBrowserSignInWaitsForTheCollectorAndStaysForTheFirstDownload() async {
        let calls = CallRecorder()
        let client = client(calls) { path, count in
            if path.hasSuffix("/oauth/start") { return (200, Self.startAnswer) }
            switch count {
            case 1: return (200, #"{"connected":false,"signIn":"waiting"}"#)
            case 2: return (200, #"{"connected":true,"handle":"A","autoSync":true,"includeQuota":true}"#)
            default: return (200, #"{"connected":true,"handle":"A","autoSync":true,"includeQuota":true,"lastSyncAt":"2027-01-01T00:00:00Z"}"#)
            }
        }
        var opened: [URL] = [], returned = 0
        let outcome = await client.signInWithBrowser(provider: "github", deviceName: "Mac mini", every: .milliseconds(1),
                                                     open: { opened.append($0) }, connected: { returned += 1 })
        XCTAssertEqual(outcome, .connected)
        XCTAssertEqual(opened.map(\.host), ["api.burnrings.com"])
        XCTAssertEqual(returned, 1)
        XCTAssertNil(client.browserSignInURL)
        XCTAssertNil(client.errorMessage)
        XCTAssertTrue(client.status.autoSync && client.status.includeQuota)
        XCTAssertFalse(client.status.autoPublishLeague)
        XCTAssertEqual(client.status.lastSyncedAt, "2027-01-01T00:00:00Z")
        XCTAssertTrue(calls.values[0].contains(#""deviceLabel":"Mac mini""#))
        XCTAssertFalse(calls.values.contains { $0.contains("settings") || $0.contains("Leaderboard") })
    }

    func testBrowserSignInFailsCancelsAndFallsBackToACode() async {
        // A collector from before this existed.
        let old = client(CallRecorder()) { _, _ in (404, "{}") }
        var opened = 0
        let unsupported = await old.signInWithBrowser(provider: "google", deviceName: "", every: .milliseconds(1),
                                                      open: { _ in opened += 1 }, connected: {})
        XCTAssertEqual(unsupported, .unsupported)
        XCTAssertEqual(opened, 0)
        XCTAssertNil(old.errorMessage)

        let refused = client(CallRecorder()) { path, _ in
            path.hasSuffix("/oauth/start") ? (200, Self.startAnswer) : (200, #"{"connected":false,"signIn":"failed"}"#)
        }
        let ended = await refused.signInWithBrowser(provider: "github", deviceName: "", every: .milliseconds(1), open: { _ in }, connected: {})
        XCTAssertEqual(ended, .ended)
        XCTAssertNotNil(refused.errorMessage)
        XCTAssertNil(refused.browserSignInURL)

        // An address that is not the service's is never opened.
        let odd = client(CallRecorder()) { _, _ in (200, #"{"url":"file:///etc/passwd"}"#) }
        _ = await odd.signInWithBrowser(provider: "github", deviceName: "", every: .milliseconds(1), open: { _ in opened += 1 }, connected: {})
        XCTAssertEqual(opened, 0)

        let calls = CallRecorder()
        let waiting = client(calls) { path, _ in
            path.hasSuffix("/oauth/start") ? (200, Self.startAnswer) : (200, #"{"connected":false,"signIn":"waiting"}"#)
        }
        let attempt = Task { await waiting.signInWithBrowser(provider: "github", deviceName: "", every: .milliseconds(5), open: { _ in }, connected: {}) }
        for _ in 0..<400 where waiting.browserSignInURL == nil { try? await Task.sleep(for: .milliseconds(5)) }
        XCTAssertNotNil(waiting.browserSignInURL)
        await waiting.cancelBrowserSignIn()
        let cancelled = await attempt.value
        XCTAssertEqual(cancelled, .ended)
        XCTAssertNil(waiting.errorMessage)
        XCTAssertTrue(calls.values.contains { $0.hasPrefix("POST /api/cloud-sync/oauth/cancel") })
    }

    func testPauseAndResumeSendOnlyTheSwitch() async {
        let calls = CallRecorder()
        let client = client(calls) { path, count in
            let on = path.hasSuffix("/settings") ? count == 2 : true
            return (200, #"{"connected":true,"handle":"A","autoSync":\#(on),"quotaOffer":true}"#)
        }
        await client.refreshStatus()
        XCTAssertFalse(client.status.paused)
        XCTAssertTrue(client.status.quotaOffer)
        await client.updatePreferences(autoSync: false)
        XCTAssertTrue(client.status.paused)
        await client.updatePreferences(autoSync: true)
        XCTAssertFalse(client.status.paused)
        // Nothing here may be taken for an answer about quota or publishing.
        XCTAssertEqual(Array(calls.values.dropFirst()), [
            #"POST /api/cloud-sync/settings {"autoSync":false}"#, #"POST /api/cloud-sync/settings {"autoSync":true}"#,
        ])
        // Leaving the cloud mode is marked as such, not as a choice by hand.
        await client.pause()
        XCTAssertTrue(calls.values.contains { $0.contains("/settings") && $0.contains(#""suspend":true"#) })
    }

    func testCatchingUpAdoptsTheFreshStatusAndAnExpiredSessionIsDistinct() async throws {
        let calls = CallRecorder()
        let client = client(calls) { _, _ in
            (200, #"{"ok":true,"status":{"connected":true,"autoSync":true,"lastSyncAt":"2027-01-01T01:00:00Z"}}"#)
        }
        await client.catchUp()
        XCTAssertEqual(client.status.lastSyncedAt, "2027-01-01T01:00:00Z")
        XCTAssertEqual(calls.values, ["POST /api/cloud-sync/refresh {}"])
        let expired = try JSONDecoder().decode(CloudSyncStatus.self, from: Data(#"{"connected":false,"handle":"A","signInExpired":true}"#.utf8))
        XCTAssertTrue(expired.signInExpired)
        XCTAssertFalse(expired.connected)
        XCTAssertFalse(expired.paused)
        XCTAssertFalse(expired.staysPaused)
        let paused = try JSONDecoder().decode(CloudSyncStatus.self, from: Data(#"{"connected":false,"signInExpired":true,"staysPaused":true}"#.utf8))
        XCTAssertTrue(paused.staysPaused)
    }

    private nonisolated static let twoMacs = #""connected":true,"autoSync":true,"deviceId":"a","devices":[{"id":"a","label":"MacBook Pro"},{"id":"b","label":"Mac mini"}]"#

    func testRemovingAComputerSendsOnlyItsIdAndDropsItsRowFromTheAnswer() async {
        let calls = CallRecorder()
        let client = client(calls) { path, _ in
            path.hasSuffix("/status") ? (200, "{\(Self.twoMacs)}")
                : (200, #"{"ok":true,"status":{"connected":true,"autoSync":true,"deviceId":"a","devices":[{"id":"a","label":"MacBook Pro"}]}}"#)
        }
        await client.refreshStatus()
        let before = client.status.shared
        // This Mac has Disconnect.
        await client.removeDevice(client.status.devices[0])
        await client.removeDevice(client.status.devices[1])
        XCTAssertEqual(Array(calls.values.dropFirst()), [#"POST /api/cloud-sync/devices/remove {"deviceId":"b"}"#])
        XCTAssertEqual(client.status.devices.map(\.name), ["MacBook Pro"])
        // Overview and the cards ask again when this changes.
        XCTAssertNotEqual(client.status.shared, before)
        XCTAssertNil(client.errorMessage)
    }

    func testRemovingSaysWhyItFailedOrLooksAgain() async {
        let gone = #"{"connected":false,"signInExpired":true,"signedOut":true}"#
        let cases: [(Int, String, String, String?, Int)] = [
            (502, #"{"error":"network_error","problem":"offline"}"#, "{\(Self.twoMacs)}",
             "The sync service cannot be reached. Check your internet connection.", 2),
            (404, #"{"error":"device_not_found"}"#, #"{"connected":true,"devices":[{"id":"a","label":"MacBook Pro"}]}"#, nil, 1),
            (401, #"{"error":"remote_error","message":"Unauthorized"}"#, gone, nil, 0),
        ]
        for (code, answer, after, message, left) in cases {
            let calls = CallRecorder()
            let client = client(calls) { path, _ in
                if path.hasSuffix("/remove") { return (code, answer) }
                return (200, calls.values.contains { $0.contains("/remove") } ? after : "{\(Self.twoMacs)}")
            }
            await client.refreshStatus()
            await client.removeDevice(client.status.devices[1])
            XCTAssertEqual(client.errorMessage, message.map { tr($0) })
            XCTAssertEqual(client.status.devices.count, left)
            XCTAssertEqual(client.status.signedOut, code == 401)
            XCTAssertFalse(client.isMutating)
        }
    }

    func testARemovedMacSaysSoAtTheFirstLook() async {
        let calls = CallRecorder()
        let client = client(calls) { path, _ in
            path.hasSuffix("/refresh") ? (401, #"{"error":"remote_error","message":"Unauthorized"}"#)
                : (200, #"{"connected":false,"signInExpired":true,"signedOut":true,"lastError":"Unauthorized"}"#)
        }
        await client.catchUp()
        XCTAssertTrue(client.status.signedOut)
        XCTAssertNil(client.errorMessage)
    }

    // The window opens before its collector listens, and the first look at this
    // page is often in those seconds.
    func testAPageOpenedBeforeTheCollectorListensFindsItLater() async {
        let calls = CallRecorder()
        let client = CloudSyncClient(isDemo: false) { request in
            calls.record("asked")
            if calls.values.count < 3 { throw URLError(.cannotConnectToHost) }
            return (Data(#"{"connected":true,"handle":"A"}"#.utf8),
                    HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }
        await client.refreshStatus()
        XCTAssertFalse(client.hasLoadedStatus)
        XCTAssertTrue(client.providers.github, "the sign-in still offers every way")
        let watching = Task { await client.watch(every: .milliseconds(5)) }
        for _ in 0..<200 where !client.status.connected { try? await Task.sleep(for: .milliseconds(10)) }
        watching.cancel()
        await watching.value
        XCTAssertTrue(client.status.connected)
        XCTAssertTrue(client.serviceAvailable)
        XCTAssertTrue(client.hasLoadedStatus)
    }

    // The answer to a sign-in comes before the first upload, and the other Macs
    // come and go without this window asking.
    func testThePageTakesInWhatTheCollectorSyncedByItself() async {
        let calls = CallRecorder()
        let client = client(calls) { path, _ in
            if path.hasSuffix("/settings") { return (500, #"{"message":"Not saved"}"#) }
            return calls.values.count == 1 ? (200, #"{"connected":true,"handle":"A","autoSync":true,"deviceId":"a","devices":[{"id":"a","label":"Mac mini"}]}"#)
                : (200, "{\(Self.twoMacs),\"autoSync\":false,\"lastSyncAt\":\"2027-01-01T01:00:00Z\"}")
        }
        await client.refreshStatus()
        XCTAssertNil(client.status.lastSyncedAt)
        await client.renameThisMac("Other")
        XCTAssertEqual(client.errorMessage, "Not saved")
        await client.keepUp()
        XCTAssertEqual(client.status.lastSyncedAt, "2027-01-01T01:00:00Z")
        XCTAssertEqual(client.status.devices.count, 2)
        XCTAssertTrue(client.status.autoSync, "a switch does not move by itself")
        XCTAssertEqual(client.errorMessage, "Not saved", "what went wrong stays to be read")
    }

    func testTroubleIsNoLongerShownOnceALookAtTheWindowHasSynced() async {
        let client = client(CallRecorder()) { path, _ in
            path.hasSuffix("/refresh") ? (200, #"{"ok":true,"status":{"connected":true,"autoSync":true,"lastSyncAt":"2027-01-01T01:00:00Z"}}"#)
                : (200, #"{"connected":true,"autoSync":true,"lastError":"fetch failed","lastProblem":"offline"}"#)
        }
        await client.refreshStatus()
        XCTAssertNotNil(client.errorMessage)
        await client.catchUp()
        XCTAssertNil(client.errorMessage)
    }

    func testALateAnswerDoesNotBringASignedOutAccountBack() async {
        let calls = CallRecorder()
        @Sendable func wait(for call: String) async {
            while !calls.values.contains(call) { try? await Task.sleep(for: .milliseconds(5)) }
        }
        let client = CloudSyncClient(isDemo: false) { request in
            let path = request.url!.path
            calls.record(path)
            if path.hasSuffix("/refresh") { await wait(for: "signed out") }
            let body = path.hasSuffix("/refresh") ? #"{"ok":true,"status":{"connected":true,"handle":"A"}}"#
                : path.hasSuffix("/disconnect") ? #"{"ok":true}"# : #"{"connected":true,"handle":"A"}"#
            return (Data(body.utf8), HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }
        await client.refreshStatus()
        XCTAssertTrue(client.status.connected)
        let look = Task { await client.catchUp() }
        await wait(for: "/api/cloud-sync/refresh")
        await client.disconnect()
        calls.record("signed out")
        await look.value
        XCTAssertFalse(client.status.connected)
    }

    func testThePageFollowsALongUploadAndNoticesItsEnd() async {
        let calls = CallRecorder()
        let client = client(calls) { _, _ in
            switch calls.values.count {
            case 1: (200, "{\(Self.twoMacs)}")
            case 2, 3: (200, "{\(Self.twoMacs),\"upload\":{\"doneDays\":12,\"totalDays\":31}}")
            case 4: (200, "{\(Self.twoMacs),\"lastSyncAt\":\"2027-01-01T01:00:00Z\"}")
            default: (200, #"{"connected":false,"signInExpired":true,"signedOut":true}"#)
            }
        }
        await client.refreshStatus()
        XCTAssertNil(client.status.upload)
        var seen: [String] = []
        let sink = client.$status.sink { status in
            let word = status.signedOut ? "signed out" : status.upload?.text ?? status.lastSyncedAt ?? "nothing"
            if seen.last != word { seen.append(word) }
        }
        let watching = Task { await client.watch(every: .milliseconds(5)) }
        for _ in 0..<200 where !client.status.signedOut { try? await Task.sleep(for: .milliseconds(10)) }
        watching.cancel()
        await watching.value
        sink.cancel()
        XCTAssertEqual(seen, ["nothing", tr("Uploading your history · %d of %d days", 12, 31), "2027-01-01T01:00:00Z", "signed out"])
    }

    // The collector gives the service 15 seconds to answer and then 60 for the
    // first download. Giving up earlier would take a finished sign-in for a
    // failed one, and hand the network mode back.
    func testSigningInWithACodeWaitsForTheFirstDownload() async {
        let calls = CallRecorder()
        let client = CloudSyncClient(isDemo: false) { request in
            calls.record("\(request.url!.lastPathComponent) \(request.timeoutInterval > 75)")
            return (Data(#"{"connected":true,"handle":"A"}"#.utf8),
                    HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }
        await client.link(handle: "A", recoveryCode: "synthetic", deviceName: "Mac mini")
        await client.exchangeGitHub(handoffCode: "synthetic", deviceName: "Mac mini")
        await client.exchangeGoogle(handoffCode: "synthetic", deviceName: "Mac mini")
        await client.verifyEmailOtp(email: "person@example.com", code: "123456", deviceName: "Mac mini")
        XCTAssertEqual(calls.values, ["link true", "exchange true", "exchange true", "verify true"])
    }

    // With the same 15 seconds for both, the app called a slow service a
    // missing collector, or lost the recovery code of a new account.
    func testEveryQuestionPassedOnToTheServiceOutlastsIt() async {
        let calls = CallRecorder()
        let client = CloudSyncClient(isDemo: false) { request in
            if request.httpMethod == "POST" { calls.record("\(request.url!.lastPathComponent) \(request.timeoutInterval > 20)") }
            return (Data(#"{"connected":true,"handle":"A"}"#.utf8),
                    HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }
        await client.register(handle: "A", deviceName: "Mac mini")
        await client.startEmailOtp(email: "person@example.com")
        _ = await client.updateHandle("B")
        await client.updatePreferences(autoSync: false)
        await client.disconnect()
        await client.deleteAccount()
        XCTAssertEqual(calls.values, ["register true", "start true", "handle true", "settings true", "disconnect true", "disconnect true"])
    }

    func testKnownSyncTroubleIsSaidInTheAppsOwnWords() async {
        let sentences = [
            "offline": "The sync service cannot be reached. Check your internet connection.",
            "service": "The sync service has a problem right now. Please try again later.",
        ]
        for (problem, sentence) in sentences {
            for language in AppLanguage.allCases where language != .english && language != .system {
                XCTAssertNotNil(translation(sentence, in: language), "\(language)")
            }
            let client = client(CallRecorder()) { path, _ in
                path.hasSuffix("/status")
                    ? (200, #"{"connected":true,"autoSync":true,"lastError":"fetch failed","lastProblem":"\#(problem)"}"#)
                    : (502, #"{"error":"network_error","message":"fetch failed","problem":"\#(problem)"}"#)
            }
            await client.refreshStatus()
            XCTAssertEqual(client.errorMessage, tr(sentence))
            client.errorMessage = nil
            await client.syncNow()
            XCTAssertEqual(client.errorMessage, tr(sentence))
        }
        let other = client(CallRecorder()) { _, _ in (200, #"{"connected":true,"lastError":"Something else"}"#) }
        await other.refreshStatus()
        XCTAssertEqual(other.errorMessage, "Something else")
    }

    func testRenamingThisMacSendsOnlyTheNameAndThenUploadsItUnlessPaused() async {
        for paused in [false, true] {
            let calls = CallRecorder()
            let client = client(calls) { path, _ in
                let name = path.hasSuffix("/status") ? "Mac mini" : "Studio"
                return (200, #"{"connected":true,"handle":"A","deviceLabel":"\#(name)","autoSync":\#(!paused),"quotaOffer":true}"#)
            }
            await client.refreshStatus()
            let blank = await client.renameThisMac("  ")
            XCTAssertFalse(blank)
            let renamed = await client.renameThisMac(" Studio ")
            XCTAssertTrue(renamed)
            XCTAssertEqual(client.status.deviceName, "Studio")
            // The other choices are not answered along with it.
            XCTAssertTrue(client.status.quotaOffer)
            for _ in 0..<200 where !paused && calls.values.count < 3 { try? await Task.sleep(for: .milliseconds(5)) }
            XCTAssertEqual(calls.values.count, paused ? 2 : 3)
            XCTAssertEqual(calls.values[1], #"POST /api/cloud-sync/settings {"deviceLabel":"Studio"}"#)
            XCTAssertEqual(calls.values.last!.hasPrefix("POST /api/cloud-sync/sync"), !paused)
        }
        let refusing = client(CallRecorder()) { path, _ in
            path.hasSuffix("/status") ? (200, #"{"connected":true,"deviceLabel":"Mac mini"}"#) : (400, #"{"error":"Not a name"}"#)
        }
        await refusing.refreshStatus()
        let refused = await refusing.renameThisMac("a/b")
        XCTAssertFalse(refused)
        XCTAssertEqual(refusing.errorMessage, "Not a name")
        XCTAssertEqual(refusing.status.deviceName, "Mac mini")
    }

    func testTheDeviceNameIsTheModelAndNeverThePersons() {
        XCTAssertEqual(CloudSyncClient.modelName("MacBook Pro (14-inch, Nov 2024)\0"), "MacBook Pro")
        XCTAssertEqual(CloudSyncClient.modelName("Mac mini (2024)"), "Mac mini")
        XCTAssertEqual(CloudSyncClient.modelName(nil), "macOS Device")
        XCTAssertEqual(CloudSyncClient.modelName("somebody/s @ Mac"), "macOS Device")
        XCTAssertFalse(CloudSyncClient.defaultDeviceName.isEmpty)
    }

    func testProvidersDecodingAndTrustedURLFiltering() throws {
        let json = """
        {
          "origin": "https://api.burnrings.com",
          "recoveryCode": true,
          "github": true,
          "google": true,
          "emailOtp": true,
          "githubStartUrl": "https://api.burnrings.com/v1/auth/github/start",
          "googleStartUrl": "javascript:alert(1)"
        }
        """
        let decoded = try JSONDecoder().decode(CloudSyncProviders.self, from: Data(json.utf8))
        XCTAssertTrue(decoded.recoveryCode)
        XCTAssertTrue(decoded.github)
        XCTAssertTrue(decoded.google)
        XCTAssertTrue(decoded.emailOtp)
        XCTAssertEqual(decoded.githubStartUrl?.absoluteString, "https://api.burnrings.com/v1/auth/github/start")
        // Unsafe scheme is rejected.
        XCTAssertNil(decoded.googleStartUrl)
        XCTAssertTrue(decoded.hasOAuthProviders)
    }

    func testStatusStaysLocalUntilProviderDiscoveryIsRequested() async {
        let calls = CallRecorder()
        let client = CloudSyncClient(isDemo: false) { request in
            XCTAssertEqual(request.value(forHTTPHeaderField: "X-Usage-Hub-Local"), "sync")
            let url = request.url!
            calls.record(url.path)
            switch request.url?.path {
            case "/api/cloud-sync/status":
                return (Data(#"{"connected":false}"#.utf8), HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
            case "/api/cloud-sync/providers":
                return (Data(), HTTPURLResponse(url: url, statusCode: 404, httpVersion: nil, headerFields: nil)!)
            default:
                return (Data(), HTTPURLResponse(url: url, statusCode: 404, httpVersion: nil, headerFields: nil)!)
            }
        }
        await client.refreshStatus()
        XCTAssertEqual(calls.values, ["/api/cloud-sync/status"])
        XCTAssertFalse(client.status.includeQuota)
        await client.refreshProviders()
        XCTAssertEqual(calls.values.last, "/api/cloud-sync/providers")
        XCTAssertTrue(client.serviceAvailable)
        XCTAssertTrue(client.hasLoadedStatus)
        XCTAssertEqual(client.providers, .recoveryOnly)
        XCTAssertNil(client.errorMessage)
    }

    func testFourChannelAuthFlowsSendCsrfHeaderAndUpdateStatus() async {
        let calls = CallRecorder()
        let client = CloudSyncClient(isDemo: false) { request in
            XCTAssertEqual(request.value(forHTTPHeaderField: "X-Usage-Hub-Local"), "sync")
            let path = request.url?.path ?? ""
            let method = request.httpMethod ?? "GET"
            let bodyText = request.httpBody.flatMap { String(data: $0, encoding: .utf8) } ?? ""
            calls.record("\(method) \(path) \(bodyText)")
            let url = request.url!
            switch "\(method) \(path)" {
            case "GET /api/cloud-sync/status":
                return (Data(#"{"connected":false}"#.utf8), HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
            case "GET /api/cloud-sync/providers":
                let body = """
                {
                  "origin": "https://api.burnrings.com",
                  "recoveryCode": true,
                  "github": true,
                  "google": true,
                  "emailOtp": true,
                  "githubStartUrl": "https://api.burnrings.com/v1/auth/github/start",
                  "googleStartUrl": "https://api.burnrings.com/v1/auth/google/start"
                }
                """
                return (Data(body.utf8), HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
            case "POST /api/cloud-sync/github/exchange":
                let body = """
                {"ok":true,"status":{"connected":true,"handle":"ghuser","deviceId":"d-gh","deviceLabel":"MacBook","devices":[]}}
                """
                return (Data(body.utf8), HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
            case "POST /api/cloud-sync/google/exchange":
                let body = """
                {"ok":true,"status":{"connected":true,"handle":"guser","deviceId":"d-g","deviceLabel":"MacBook","devices":[]}}
                """
                return (Data(body.utf8), HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
            case "POST /api/cloud-sync/email/start":
                return (Data(#"{"ok":true}"#.utf8), HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
            case "POST /api/cloud-sync/email/verify":
                let body = """
                {
                  "ok": true,
                  "recoveryCode": "SYNC-EMAIL-9999",
                  "status": {"connected": true, "handle": "mailuser", "deviceId": "d-mail", "deviceLabel": "Studio", "devices": []}
                }
                """
                return (Data(body.utf8), HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
            default:
                return (Data(), HTTPURLResponse(url: url, statusCode: 404, httpVersion: nil, headerFields: nil)!)
            }
        }

        await client.refreshStatus()
        await client.refreshProviders()
        XCTAssertTrue(client.providers.github)
        XCTAssertTrue(client.providers.google)
        XCTAssertTrue(client.providers.emailOtp)

        // Validation guards.
        await client.exchangeGitHub(handoffCode: "   ", deviceName: "MacBook")
        XCTAssertNotNil(client.errorMessage)
        await client.startEmailOtp(email: "not-an-email", handle: "")
        XCTAssertNotNil(client.errorMessage)

        // GitHub OAuth handoff exchange.
        await client.exchangeGitHub(handoffCode: "gh-handoff-123", deviceName: "MacBook")
        XCTAssertTrue(client.status.connected)
        XCTAssertEqual(client.status.displayHandle, "@ghuser")
        XCTAssertTrue(calls.values.contains { $0.contains("POST /api/cloud-sync/github/exchange") && $0.contains("gh-handoff-123") })

        // Google OAuth handoff exchange.
        await client.exchangeGoogle(handoffCode: "google-handoff-456", deviceName: "MacBook")
        XCTAssertTrue(client.status.connected)
        XCTAssertEqual(client.status.displayHandle, "@guser")
        XCTAssertTrue(calls.values.contains { $0.contains("POST /api/cloud-sync/google/exchange") && $0.contains("google-handoff-456") })

        // Email 6-digit OTP start + verify.
        await client.startEmailOtp(email: "dev@example.com", handle: "@mailuser")
        XCTAssertEqual(client.emailOtpSentTo, "dev@example.com")
        XCTAssertNotNil(client.infoMessage)
        XCTAssertNil(client.errorMessage)

        await client.verifyEmailOtp(email: "dev@example.com", code: "123456", handle: "@mailuser", deviceName: "Studio")
        XCTAssertNil(client.emailOtpSentTo)
        XCTAssertTrue(client.status.connected)
        XCTAssertEqual(client.status.displayHandle, "@mailuser")
        XCTAssertEqual(client.pendingRecoveryCode, "SYNC-EMAIL-9999")
        XCTAssertTrue(calls.values.contains { $0.contains("POST /api/cloud-sync/email/verify") && $0.contains("123456") })
    }

    func testDisplayHandleChoiceModerationAndAnonymousReset() async {
        let calls = CallRecorder()
        let client = CloudSyncClient(isDemo: false) { request in
            XCTAssertEqual(request.value(forHTTPHeaderField: "X-Usage-Hub-Local"), "sync")
            let path = request.url?.path ?? ""
            let method = request.httpMethod ?? "GET"
            let bodyText = request.httpBody.flatMap { String(data: $0, encoding: .utf8) } ?? ""
            calls.record("\(method) \(path) \(bodyText)")
            let url = request.url!
            switch "\(method) \(path)" {
            case "GET /api/cloud-sync/status":
                let body = """
                {
                  "connected": true,
                  "handle": "Ringer-f2605f9efa82",
                  "provider": "github",
                  "suggestedHandle": "0xBigotry7",
                  "handleCustom": false,
                  "deviceId": "dev-1",
                  "deviceLabel": "MBP",
                  "devices": []
                }
                """
                return (Data(body.utf8), HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
            case "POST /api/cloud-sync/handle":
                if bodyText.contains("\"useAccountName\":true") {
                    let body = """
                    {"ok":true,"status":{"connected":true,"handle":"0xBigotry7","provider":"github","suggestedHandle":"0xBigotry7","handleCustom":true,"deviceId":"dev-1","deviceLabel":"MBP","devices":[]}}
                    """
                    return (Data(body.utf8), HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
                }
                if bodyText.contains("badword") {
                    let body = #"{"error":"remote_error","message":"Handle not allowed"}"#
                    return (Data(body.utf8), HTTPURLResponse(url: url, statusCode: 422, httpVersion: nil, headerFields: nil)!)
                }
                if bodyText.contains("\"anonymous\":true") {
                    let body = """
                    {"ok":true,"status":{"connected":true,"handle":"SolarRing-4829","provider":"github","suggestedHandle":"0xBigotry7","handleCustom":false,"deviceId":"dev-1","deviceLabel":"MBP","devices":[]}}
                    """
                    return (Data(body.utf8), HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
                }
                let body = """
                {"ok":true,"status":{"connected":true,"handle":"BurnPilot","provider":"github","suggestedHandle":"0xBigotry7","handleCustom":true,"deviceId":"dev-1","deviceLabel":"MBP","devices":[]}}
                """
                return (Data(body.utf8), HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
            default:
                return (Data(), HTTPURLResponse(url: url, statusCode: 404, httpVersion: nil, headerFields: nil)!)
            }
        }

        await client.refreshStatus()
        XCTAssertTrue(client.status.isAnonymousHandle)
        XCTAssertTrue(client.status.canUseSuggestedHandle)
        XCTAssertEqual(client.status.displaySuggestedHandle, "@0xBigotry7")

        let usedAcct = await client.useAccountName()
        XCTAssertTrue(usedAcct)
        XCTAssertEqual(client.status.displayHandle, "@0xBigotry7")
        XCTAssertFalse(client.status.isAnonymousHandle)
        XCTAssertFalse(client.status.canUseSuggestedHandle)

        let blocked = await client.updateHandle("badword")
        XCTAssertFalse(blocked)
        XCTAssertEqual(client.errorMessage, tr("This display name is not allowed."))
        XCTAssertEqual(client.status.displayHandle, "@0xBigotry7")

        let renamed = await client.updateHandle("@BurnPilot")
        XCTAssertTrue(renamed)
        XCTAssertEqual(client.status.displayHandle, "@BurnPilot")
        XCTAssertTrue(client.status.canUseSuggestedHandle)

        let resetAnon = await client.useAnonymousHandle()
        XCTAssertTrue(resetAnon)
        XCTAssertTrue(client.status.isAnonymousHandle)
        XCTAssertTrue(client.status.canUseSuggestedHandle)
    }

    // Every program on this Mac can reach the collector, but only those of the
    // same user can read its key. One that is on its port is not told the key.
    func testAChangeIsSignedWithTheKeyOfTheCollector() throws {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("local-key-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: file) }
        var request = URLRequest(url: URL(string: "http://127.0.0.1:4317/api/cloud-sync/disconnect")!)
        request.httpMethod = "POST"
        request.httpBody = Data(#"{"deleteCloudAccount":true}"#.utf8)
        func signature() -> String? {
            request.sign(with: file, at: Date(timeIntervalSince1970: 1_800_000_000.9))
            return request.value(forHTTPHeaderField: "X-Usage-Hub-Signature")
        }
        // Where there is no key it is a wrong one. With none at all this would
        // pass for an app that has to be updated.
        let wrong = try XCTUnwrap(signature())
        try Data().write(to: file)
        XCTAssertEqual(signature(), wrong)
        // Read again each time, as the collector may have made a new one. Its own
        // test expects the same.
        try String(repeating: "0123456789abcdef", count: 4).write(to: file, atomically: true, encoding: .utf8)
        XCTAssertEqual(signature(), "1800000000.1d2cfcf489aa7289284b6e795e51490571cbbbbed3ed740787bbfa827167dccb")
    }

    func testEveryChangeOfTheSyncIsSigned() async {
        let sent = CallRecorder()
        let client = CloudSyncClient(isDemo: false) { request in
            sent.record("\(request.httpMethod ?? "GET") \(request.isSigned)")
            let text = #"{"connected":true,"handle":"gary","deviceId":"a","devices":[]}"#
            return (Data(text.utf8), HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }
        await client.refreshStatus()
        XCTAssertEqual(sent.values, ["GET false"], "what only asks needs no key")
        await client.syncNow()
        await client.updatePreferences(autoSync: true)
        await client.disconnect()
        XCTAssertGreaterThan(sent.values.filter { $0 == "POST true" }.count, 2)
        XCTAssertFalse(sent.values.contains("POST false"))
    }

    func testARefusedChangeSaysWhyInTheLanguageOfTheApp() async throws {
        let defaults = UserDefaults.standard
        let before = defaults.string(forKey: AppLanguage.preferenceKey)
        defer { defaults.set(before, forKey: AppLanguage.preferenceKey) }
        let words = "The local collector belongs to another user of this Mac or to another home folder. Nothing was changed. Quit BurnRings there, then try again."
        let client = CloudSyncClient(isDemo: false) { request in
            let refused = request.httpMethod == "POST"
            let text = refused ? #"{"error":"local_key_wrong","message":"\#(words)"}"#
                : #"{"connected":true,"handle":"gary","deviceId":"a","autoSync":true,"devices":[]}"#
            return (Data(text.utf8), HTTPURLResponse(url: request.url!, statusCode: refused ? 403 : 200, httpVersion: nil, headerFields: nil)!)
        }
        await client.refreshStatus()
        for (language, shown) in [("en", words), ("fr", try XCTUnwrap(frenchWords[words]))] {
            defaults.set(language, forKey: AppLanguage.preferenceKey)
            await client.updatePreferences(autoSync: false)
            XCTAssertEqual(client.errorMessage, shown)
            XCTAssertTrue(client.status.autoSync, "the switch goes back")
        }
    }

    func testReplacingCloudTotalsShowsBothSidesFirstAndSendsWhatWasShown() async {
        let calls = CallRecorder()
        let client = CloudSyncClient(isDemo: false) { request in
            let url = request.url!
            let body = request.httpBody.flatMap { String(data: $0, encoding: .utf8) } ?? ""
            calls.record("\(request.httpMethod ?? "") \(url.path) \(body)")
            let status = #""status":{"connected":true,"handle":"gary","deviceId":"dev-1","devices":[]}"#
            let text: String
            if url.path == "/api/cloud-sync/replace" {
                XCTAssertEqual(request.timeoutInterval, 600)
                text = #"{"ok":true,"replaced":false,"cloud":{"totalTokens":711000,"activeDays":3},"local":{"totalTokens":8000,"activeDays":2},\#(status)}"#
            } else {
                text = #"{"connected":true,"handle":"gary","deviceId":"dev-1","devices":[]}"#
            }
            return (Data(text.utf8), HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }
        await client.previewReplacement()
        XCTAssertTrue(calls.values.isEmpty, "a disconnected Mac asks nothing")
        await client.refreshStatus()
        await client.previewReplacement()
        XCTAssertEqual(calls.values.last, #"POST /api/cloud-sync/replace {"replace":false}"#)
        guard let preview = client.replacePreview else { return XCTFail("no preview") }
        let message = CloudSyncSettingsView.replacementMessage(preview)
        XCTAssertTrue(message.contains(formatTokens(711_000)) && message.contains(formatTokens(8_000)))
        await client.replaceCloudTotals(preview)
        XCTAssertTrue(calls.values.last?.contains(#""expectedTokens":8000"#) == true)
        XCTAssertTrue(calls.values.last?.contains(#""replace":true"#) == true)
        XCTAssertNotNil(client.infoMessage)
        XCTAssertNil(client.errorMessage)
    }

    func testReplacingCloudTotalsExplainsWhyNothingOrOnlyPartHappened() async {
        for (code, words) in [
            ("replace_unsupported", "Replacing cloud totals is not available yet. Nothing was changed."),
            ("not_found", "Replacing cloud totals is not available yet. Nothing was changed."),
            ("local_totals_changed", "This Mac’s totals went down since you checked. Nothing was changed."),
            ("replace_incomplete", "Cloud totals were cleared but not fully uploaded. Sync again to finish."),
        ] {
            let client = CloudSyncClient(isDemo: false) { request in
                let replacing = request.url!.path == "/api/cloud-sync/replace"
                let text = replacing ? #"{"error":"\#(code)","message":"detail"}"# : #"{"connected":true,"handle":"gary","devices":[]}"#
                return (Data(text.utf8), HTTPURLResponse(url: request.url!, statusCode: replacing ? 409 : 200, httpVersion: nil, headerFields: nil)!)
            }
            await client.refreshStatus()
            await client.replaceCloudTotals(.init(cloud: .init(totalTokens: 2, activeDays: 1), local: .init(totalTokens: 1, activeDays: 1)))
            XCTAssertEqual(client.errorMessage, tr(words), code)
            XCTAssertNil(client.infoMessage)
        }
    }
}

private final class CallRecorder: @unchecked Sendable {
    private let lock = NSLock()
    private var entries: [String] = []
    var values: [String] { lock.withLock { entries } }
    func record(_ entry: String) { lock.withLock { entries.append(entry) } }
}

extension URLRequest {
    // Whether the signature, by whatever key, belongs to what is sent in the end.
    var isSigned: Bool {
        guard let given = value(forHTTPHeaderField: "X-Usage-Hub-Signature"), let time = TimeInterval(given.prefix { $0 != "." }) else { return false }
        var again = self
        // A URLProtocol gets the body as a stream.
        if let stream = httpBodyStream {
            stream.open()
            defer { stream.close() }
            var body = Data(), part = [UInt8](repeating: 0, count: 4_096)
            while case let count = stream.read(&part, maxLength: part.count), count > 0 { body.append(part, count: count) }
            again.httpBody = body
        }
        again.sign(at: Date(timeIntervalSince1970: time))
        return again.value(forHTTPHeaderField: "X-Usage-Hub-Signature") == given
    }
}
