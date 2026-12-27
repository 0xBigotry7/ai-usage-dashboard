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
        XCTAssertTrue(decodedSnake.devices.first?.isCurrent == true)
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
            let path = request.url?.path ?? ""
            let method = request.httpMethod ?? "GET"
            calls.record("\(method) \(path)")
            let url = request.url!
            switch "\(method) \(path)" {
            case "POST /api/cloud-sync/register":
                let body = """
                {
                  "recoveryCode": "SYNC-ABCD-1234-EFGH",
                  "status": {
                    "connected": true,
                    "handle": "gary",
                    "deviceId": "dev-mac",
                    "deviceName": "Work Mac",
                    "autoSync": true,
                    "autoPublishLeague": false,
                    "devices": [{"id": "dev-mac", "name": "Work Mac", "isCurrent": true}]
                  }
                }
                """
                return (Data(body.utf8), HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
            case "POST /api/cloud-sync/sync":
                let body = """
                {
                  "connected": true,
                  "handle": "gary",
                  "deviceId": "dev-mac",
                  "deviceName": "Work Mac",
                  "autoSync": true,
                  "autoPublishLeague": false,
                  "lastSyncedAt": "2026-12-27T07:45:00Z",
                  "devices": [{"id": "dev-mac", "name": "Work Mac", "isCurrent": true}]
                }
                """
                return (Data(body.utf8), HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
            case "POST /api/cloud-sync/settings":
                return (Data(#"{"error":"Simulated rejection"}"#.utf8),
                        HTTPURLResponse(url: url, statusCode: 500, httpVersion: nil, headerFields: nil)!)
            case "POST /api/cloud-sync/disconnect":
                return (Data(#"{"ok":true}"#.utf8), HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
            case "POST /api/cloud-sync/link":
                let body = """
                {
                  "connected": true,
                  "handle": "gary",
                  "deviceId": "dev-mini",
                  "deviceName": "Mac mini",
                  "autoSync": true,
                  "autoPublishLeague": true,
                  "devices": [
                    {"id": "dev-mac", "name": "Work Mac"},
                    {"id": "dev-mini", "name": "Mac mini", "isCurrent": true}
                  ]
                }
                """
                return (Data(body.utf8), HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
            case "DELETE /api/cloud-sync/account":
                return (Data(#"{"ok":true}"#.utf8), HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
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
        await client.updatePreferences(autoSync: false, autoPublishLeague: true)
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

        // Delete removes cloud account.
        await client.deleteAccount()
        XCTAssertFalse(client.status.connected)
        XCTAssertTrue(calls.values.contains("DELETE /api/cloud-sync/account"))
    }
}

private final class CallRecorder: @unchecked Sendable {
    private let lock = NSLock()
    private var entries: [String] = []
    var values: [String] { lock.withLock { entries } }
    func record(_ entry: String) { lock.withLock { entries.append(entry) } }
}
