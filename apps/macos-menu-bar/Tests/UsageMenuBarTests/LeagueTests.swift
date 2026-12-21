import SwiftUI
import XCTest
@testable import UsageMenuBar

final class LeagueTests: XCTestCase {
    func testTokscaleLocalInsertion() {
        let board = TokscaleBoard(period:"2026-01", fetched:0, names:["alpha","beta","gamma"], scores:[900,700,700])
        XCTAssertNil(board.position(0))
        XCTAssertEqual(board.position(10), 4)
        XCTAssertEqual(board.rows(700).map { $0.rank }, [1,2,2,2])
        XCTAssertEqual(board.rows(800).map { $0.rank }, [1,2,3,3])
        XCTAssertEqual(board.rows(950).first?.local, true)
        XCTAssertEqual(board.rows(0).count, 3)
    }

    @MainActor
    func testCardRendersAtExportResolution() throws {
        let card = LeagueCard(total: 1_234_567_890, cache: 900_000_000, period: "2026-01  UTC", awards: LeagueAwards(rows: [LeagueRow(date:"2026-01-01",source:"codex",model:"other",total:1_234_567_890,cache:900_000_000)]), partial: false)
        let renderer = ImageRenderer(content: card)
        renderer.scale = 5
        let image = try XCTUnwrap(renderer.cgImage)
        XCTAssertEqual(image.width, 1200)
        XCTAssertEqual(image.height, 1500)
    }

    func testReadOnlyComparisonUsesHalfOpenBuckets() {
        let result = LeagueDistribution(limited: false, size: 20, cuts: [
            .init(lessThan: 10, below: 5), .init(lessThan: 20, below: 15)
        ], personal: nil)
        XCTAssertEqual(result.interval(for: 9_999), 0...25)
        XCTAssertEqual(result.interval(for: 10_000), 25...75)
        XCTAssertEqual(result.interval(for: 20_000), 75...100)
        XCTAssertNil(result.interval(for: 0))
        XCTAssertNil(LeagueDistribution(limited: true, size: nil, cuts: nil, personal: nil).interval(for: 2000))
    }

    func testLevelsAndConsecutiveDays() {
        func row(_ total: Int, _ day: Int = 1) -> LeagueRow {
            LeagueRow(date: "2026-01-0" + String(day), source: "codex", model: "other", total: total, cache: 0)
        }
        XCTAssertEqual(LeagueAwards(rows: []).level, 0)
        XCTAssertEqual(LeagueAwards(rows: [row(99_999_999)]).level, 1)
        XCTAssertEqual(LeagueAwards(rows: [row(100_000_000)]).level, 2)
        XCTAssertEqual(LeagueAwards(rows: [row(1_000_000_000)]).level, 3)
        XCTAssertEqual(LeagueAwards(rows: (1...7).map { row(1,$0) }).count, 1)
        XCTAssertEqual(LeagueAwards(rows: (1...8).filter { $0 != 4 }.map { row(1,$0) }).count, 0)
    }

    func testDecodesMixedReportWithMissingSplit() throws {
        let data = Data("""
        {"partial":true,"rows":[
          {"source":"kimi","date":"2026-01-01","model":"other","total":100,"cache":null},
          {"source":"antigravity","date":"2026-01-01","model":"gemini-3.5-flash","total":200,"cache":180}
        ]}
        """.utf8)
        let report = try JSONDecoder().decode(LeagueReport.self, from: data)
        XCTAssertTrue(report.partial)
        XCTAssertEqual(report.rows.map(\.total), [100,200])
        XCTAssertNil(report.rows[0].cache)
    }
}
