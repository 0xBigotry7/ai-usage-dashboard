import Foundation
import XCTest
@testable import UsageMenuBar

final class SyncedUsageTests: XCTestCase {
    func testQuotaOnlyDeviceIsNotMistakenForAnUnknownDevice() throws {
        let json = #"""
        {"connected":true,"deviceId":"a","devices":[
          {"id":"a","activeDays":7,"lastDate":"2026-08-15"},
          {"id":"b","active_days":0,"last_date":null},
          {"id":"c"},{"id":"d","activeDays":1,"lastDate":"invalid"}]}
        """#
        let data = try JSONDecoder().decode(CloudSyncStatus.self, from: Data(json.utf8))
        XCTAssertEqual(data.devices.map(\.activeDays), [7,0,nil,1])
        XCTAssertTrue(data.devices[0].isCurrent)
        XCTAssertEqual(data.devices.map(\.lastTokenDay), ["2026-08-15",nil,nil,nil])
    }

    private func remote() throws -> UsageProvider {
        let json = ##"""
        {"id":"antigravity--cloud012345abcdef","name":"Antigravity","shortName":"AGY","accent":"#fff",
         "state":"ready","sourceKind":"remote_snapshot","windows":[],
         "syncedCost":{"monthlyUsageUsd":150,"monthlyPartial":false,"partial":false}}
        """##
        return try JSONDecoder().decode(UsageProvider.self, from: Data(json.utf8))
    }

    func testLocalProjectionRequestOmitsDeviceMetadata() throws {
        let row = LeagueRow(date: "2026-08-15", source: "codex", model: "gpt-5", total: 80,
                            cache: nil, device: "local", observed: 1, key: String(repeating: "1", count: 32))
        let request = try LeagueReader.combinedRequest(rows: [row], all: true)
        XCTAssertEqual(request.url?.absoluteString, "http://127.0.0.1:4317/league/combined")
        XCTAssertEqual(request.value(forHTTPHeaderField: "X-League-Local"), "scan")
        let body = try JSONSerialization.jsonObject(with: XCTUnwrap(request.httpBody)) as? [String: Any]
        let projected = try XCTUnwrap((body?["rows"] as? [[String: Any]])?.first)
        XCTAssertEqual(body?["all"] as? Bool, true)
        XCTAssertNil(projected["device"])
        XCTAssertNil(projected["observed"])
        XCTAssertEqual(projected["key"] as? String, row.key)
    }

    @MainActor
    func testCloudPricingRequiresCompleteCountersAndLocalPrice() throws {
        let card = try remote()
        XCTAssertTrue(card.isCloudCard)
        let cost = try XCTUnwrap(card.syncedCost?.value)
        XCTAssertEqual(cost.payback(monthlyUSD: 100), 1.5)
        XCTAssertNil(cost.payback(monthlyUSD: 0))
        let partial = SyncedCost(todayUsd: nil, weeklyUsd: nil, monthlyUsageUsd: 100,
                                 partial: true, monthlyPartial: true, asOf: nil, latestUsageDate: nil)
        XCTAssertNil(partial.payback(monthlyUSD: 20))
        let rolling = SyncedCost(todayUsd: 5, weeklyUsd: 40, monthlyUsageUsd: 5, rolling30dUsageUsd: 240,
                                 partial: false, monthlyPartial: false, rolling30dPartial: false,
                                 asOf: nil, latestUsageDate: nil)
        XCTAssertEqual(rolling.payback(monthlyUSD: 100), 2.4)
        XCTAssertEqual(SyncedPlanPrice.parsed(" 19,50 "), 19.5)
        XCTAssertEqual(SyncedPlanPrice.parsed(""), 0)
        XCTAssertNil(SyncedPlanPrice.parsed("-1"))
        XCTAssertNil(SyncedPlanPrice.parsed("inf"))
    }

    @MainActor
    func testRemoteCardRequestsSyncedHistory() async throws {
        let history = UsageHistory { request in
            let url = try XCTUnwrap(request.url)
            XCTAssertEqual(url.query, "hours=168&includeCloud=1")
            return (Data(#"{"points":[]}"#.utf8), HTTPURLResponse(url: url, statusCode: 200,
                           httpVersion: nil, headerFields: nil)!)
        }
        await history.load(.week, demo: [try remote()])
        XCTAssertFalse(history.isReading(.week))
    }
}
