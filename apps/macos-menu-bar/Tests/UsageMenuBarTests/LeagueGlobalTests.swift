import SwiftUI
import XCTest
@testable import UsageMenuBar

final class LeagueGlobalTests: XCTestCase {
    private typealias Entry = GlobalBoard.Entry

    private func source(_ id: String, count: Int = 3, fetched: Int? = 1_766_640_000_000,
                        failed: Bool = false, truncated: Bool = false) -> GlobalBoard.Source {
        .init(id: id, count: count, fetched: fetched, failed: failed, truncated: truncated)
    }

    private func board(_ entries: [Entry], me: String? = nil, sources: [GlobalBoard.Source]? = nil) -> GlobalBoard {
        GlobalBoard(decision: .on, period: "2026-12", me: me,
                    sources: sources ?? GlobalSite.allCases.map { source($0.rawValue) }, entries: entries)
    }

    private let five = [
        Entry(name: "alpha", score: 900, sources: ["tokscale", "viberank"]),
        Entry(name: "beta", score: 700, sources: ["viberank"]),
        Entry(name: "gamma", score: 700, sources: ["tokscale"]),
        Entry(name: "delta", score: 400, sources: ["clawdboard"]),
        Entry(name: "epsilon", score: 100, sources: ["tokscale", "viberank", "clawdboard"]),
    ]

    // MARK: Decoding

    private let world = """
    "world":{"decision":"on","period":"2026-12","me":"Alpha",
      "sources":[{"id":"tokscale","count":1,"fetched":1766640000000,"failed":false,"truncated":false},
                 {"id":"viberank","count":0,"fetched":null,"failed":true,"truncated":false},
                 {"id":"clawdboard","count":50,"fetched":1766640000000,"failed":false,"truncated":true}],
      "entries":[{"name":"alpha","score":123,"sources":["tokscale","clawdboard"]}]}
    """

    private func state(_ extra: String = "") throws -> TokscaleState {
        try JSONDecoder().decode(TokscaleState.self, from: Data("""
        {"enabled":true,"undecided":false,"busy":false,"failed":false,"next":2,"last":1,
         "boards":[{"period":"2026-12","fetched":0,"names":["a"],"scores":[5],"avatars":{},"costs":{}}]\(extra)}
        """.utf8))
    }

    func testAnOlderCollectorSendsNoGlobalBoard() throws {
        let old = try state()
        XCTAssertNil(old.world)
        XCTAssertNil(old.board(for: "2026-12"))
        XCTAssertNil(old.question)
        XCTAssertEqual(old.boards.first?.scores, [5])
    }

    func testDecodesTheGlobalBoard() throws {
        let state = try state("," + world)
        let board = try XCTUnwrap(state.world)
        XCTAssertEqual(board.decision, .on)
        XCTAssertEqual(board.me, "Alpha")
        XCTAssertEqual(board.entries, [Entry(name: "alpha", score: 123, sources: ["tokscale", "clawdboard"])])
        XCTAssertNil(board.sources[1].fetched)
        XCTAssertTrue(board.sources[1].failed)
        XCTAssertTrue(board.sources[2].truncated)
        // Today, last month and another month stay with Tokscale.
        XCTAssertNotNil(state.board(for: "2026-12"))
        XCTAssertNil(state.board(for: "2026-12-25"))
        XCTAssertNil(state.board(for: "2026-11"))
    }

    // One question at a time, and none after an answer.
    func testWhichConsentQuestionIsAsked() throws {
        func question(undecided: Bool, enabled: Bool, _ decision: GlobalBoard.Decision?) -> TokscaleState.Question? {
            TokscaleState(enabled: enabled, busy: false, failed: false, undecided: undecided, last: 0, boards: [],
                          world: decision.map { GlobalBoard(decision: $0, period: "2026-12", me: nil, sources: [], entries: []) }).question
        }
        XCTAssertEqual(question(undecided: true, enabled: false, .undecided), .allThree)
        XCTAssertEqual(question(undecided: true, enabled: false, nil), .tokscale)
        XCTAssertEqual(question(undecided: false, enabled: true, .undecided), .theTwoOthers)
        XCTAssertNil(question(undecided: false, enabled: true, .on))
        XCTAssertNil(question(undecided: false, enabled: true, .off))
        // Somebody who refused or paused Tokscale is not asked for more.
        XCTAssertNil(question(undecided: false, enabled: false, .undecided))
        XCTAssertNil(question(undecided: false, enabled: true, nil))
    }

    // MARK: The local entry, ties and shares

    func testTheLocalEntryIsRankedAmongTheOthers() {
        let standing = board(five).standing(total: 500)
        XCTAssertEqual(standing.place, 4)
        XCTAssertEqual(standing.size, 6)
        XCTAssertEqual(standing.tied, 1)
        XCTAssertEqual(standing.rows.map(\.rank), [1, 2, 2, 4, 5, 6])
        XCTAssertEqual(standing.rows.map(\.local), [false, false, false, true, false, false])
        // Two of the five others are behind.
        XCTAssertEqual(standing.ahead, 40)
    }

    func testEqualTotalsShareAPlace() {
        let standing = board(five).standing(total: 700)
        XCTAssertEqual(standing.place, 2)
        XCTAssertEqual(standing.tied, 3)
        XCTAssertEqual(standing.rows.map(\.rank), [1, 2, 2, 2, 5, 6])
        XCTAssertTrue(standing.rows[1].local)
        // An equal is not behind.
        XCTAssertEqual(standing.ahead, 40)
    }

    func testTheShareAheadIsNeverRoundedUp() {
        XCTAssertEqual(board(five).standing(total: 1_000).ahead, 100)
        XCTAssertEqual(board(five).standing(total: 1).ahead, 0)
        let many = (0..<300).map { Entry(name: "n\($0)", score: 1_000 - $0, sources: ["tokscale"]) }
        let second = board(many).standing(total: 1_000)
        XCTAssertEqual(second.place, 1)
        XCTAssertEqual(second.tied, 2)
        XCTAssertEqual(second.ahead, 99)
    }

    func testWithoutALocalTotalThereIsNoPlace() {
        let standing = board(five).standing(total: 0)
        XCTAssertNil(standing.place)
        XCTAssertNil(standing.ahead)
        XCTAssertEqual(standing.size, 5)
        // Nor is there one among nobody.
        XCTAssertNil(board([]).standing(total: 10).place)
        XCTAssertTrue(board([]).standing(total: 10).rows.isEmpty)
    }

    // MARK: The source filter

    func testTheFilterKeepsTheEntriesOfOneSite() {
        let standing = board(five).standing(total: 500, site: .viberank)
        XCTAssertEqual(standing.rows.map(\.name), ["alpha", "beta", "YOU", "epsilon"])
        XCTAssertEqual(standing.place, 3)
        XCTAssertEqual(standing.size, 4)
        XCTAssertEqual(board(five).standing(total: 500, site: .clawdboard).rows.map(\.rank), [1, 2, 3])
    }

    func testAMissingOrCutOffSiteCountsOnlyWhereItIsShown() {
        let sites = [source("tokscale"), source("viberank", fetched: nil, failed: true), source("clawdboard", truncated: true)]
        let board = board(five, sources: sites)
        let all = board.standing(total: 500)
        XCTAssertEqual(all.missing, [.viberank])
        XCTAssertEqual(all.cutOff, [.clawdboard])
        XCTAssertTrue(all.atBest)
        XCTAssertNil(all.ahead)
        XCTAssertEqual(all.place, 4)
        let tokscale = board.standing(total: 500, site: .tokscale)
        XCTAssertEqual(tokscale.missing, [])
        XCTAssertFalse(tokscale.atBest)
        // A site that failed but left an earlier copy is still on the board.
        let kept = self.board(five, sources: [source("tokscale", failed: true), source("viberank"), source("clawdboard")])
        XCTAssertEqual(kept.standing(total: 500).missing, [])
        // One the collector did not name is missing too.
        XCTAssertEqual(self.board(five, sources: [source("tokscale")]).standing(total: 1).missing, [.viberank, .clawdboard])
    }

    // MARK: This is me

    func testAMarkedHandleIsLeftOutWhileTheLocalEntryIsIn() {
        let marked = board(five, me: "ALPHA")
        let inserted = marked.standing(total: 500)
        XCTAssertFalse(inserted.rows.contains { $0.name == "alpha" })
        XCTAssertEqual(inserted.place, 3)
        XCTAssertEqual(inserted.size, 5)
        // Without a local entry the row is back, and known as the user's.
        let alone = marked.standing(total: 0)
        XCTAssertEqual(alone.size, 5)
        XCTAssertEqual(alone.rows.filter(\.mine).map(\.name), ["alpha"])
        XCTAssertTrue(marked.hasMarkedRow)
        XCTAssertFalse(board(five, me: "nobody").hasMarkedRow)
        XCTAssertFalse(board(five).hasMarkedRow)
    }

    func testAloneWithTheOwnHandleThereIsNoPlace() {
        let standing = board([five[0]], me: "alpha").standing(total: 500)
        XCTAssertNil(standing.place)
        XCTAssertEqual(standing.rows.count, 0)
    }

    func testHandlesAreFoundByAnyPartWithTheirBeginningFirst() {
        let names = ["xann", "Anna", "bob", "ann", "joann"].map { Entry(name: $0, score: 1, sources: ["tokscale"]) }
        XCTAssertEqual(board(names).handles(matching: " @AN ").map(\.name), ["Anna", "ann", "xann", "joann"])
        XCTAssertEqual(board(names).handles(matching: "an", limit: 1).map(\.name), ["Anna"])
        XCTAssertEqual(board(names).handles(matching: "@").count, 0)
        // An exact handle comes before the longer ones.
        XCTAssertEqual(board(names).handles(matching: "ann").first?.name, "ann")
    }

    // MARK: The rows shown

    func testTheTopAndTheRowsAroundTheOwnPlaceAreShown() {
        let many = (0..<100).map { Entry(name: "n\($0)", score: 1_000 - $0 * 10, sources: ["tokscale"]) }
        func ranks(_ total: Int, me: String? = nil) -> [Int] {
            board(many, me: me).standing(total: total).shown(top: 5, around: 2).map(\.rank)
        }
        XCTAssertEqual(ranks(505), [1, 2, 3, 4, 5, 49, 50, 51, 52, 53])
        // Close to the top the two parts are one, without a row twice.
        XCTAssertEqual(ranks(925), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])
        XCTAssertEqual(ranks(915), [1, 2, 3, 4, 5, 8, 9, 10, 11, 12])
        XCTAssertEqual(ranks(945), [1, 2, 3, 4, 5, 6, 7, 8, 9])
        XCTAssertEqual(ranks(5_000), [1, 2, 3, 4, 5])
        XCTAssertEqual(ranks(1), [1, 2, 3, 4, 5, 99, 100, 101])
        XCTAssertEqual(ranks(0), [1, 2, 3, 4, 5])
        // A marked handle takes the local entry's part while that is out.
        XCTAssertEqual(ranks(0, me: "n60"), [1, 2, 3, 4, 5, 59, 60, 61, 62, 63])
        let rows = board(many).standing(total: 505).shown(top: 5, around: 2)
        XCTAssertEqual(rows.filter(\.afterGap).map(\.rank), [49])
        XCTAssertEqual(board([]).standing(total: 0).shown(top: 5, around: 2).count, 0)
    }

    // MARK: The challenge card

    @MainActor
    func testTheGlobalSeasonHasAHistoryOfItsOwn() throws {
        let name = UUID().uuidString
        let store = try XCTUnwrap(UserDefaults(suiteName: name))
        defer { store.removePersistentDomain(forName: name) }
        let season = try XCTUnwrap(board(five).standing(total: 500).season(period: "2026-12", partial: false))
        XCTAssertEqual(season.rank, 4)
        XCTAssertEqual(season.size, 6)
        XCTAssertEqual(season.source, "GLOBAL BOARD  /  LOCAL ESTIMATE")
        let tokscale = try XCTUnwrap(LeagueSeason(period: "2026-12", rank: 2, size: 50, tied: 1, local: true))
        XCTAssertEqual(tokscale.key, "League.season.v1.local.month")
        XCTAssertNotEqual(season.key, tokscale.key)
        _ = tokscale.record(in: store)
        XCTAssertNil(season.record(in: store)["2026-12"]?.previous)
        XCTAssertEqual(tokscale.record(in: store)["2026-12"]?.rank, 2)
        XCTAssertNotNil(ImageRenderer(content: LeagueChallengeCard(season: season)).cgImage)
    }

    // A place in a field with a site missing would stay on record as the best one.
    func testNoSeasonBeforeAllThreeSitesAreIn() {
        let sites = [source("tokscale"), source("viberank", fetched: nil), source("clawdboard")]
        XCTAssertNotNil(board(five).standing(total: 500).season(period: "2026-12", partial: false))
        XCTAssertNil(board(five, sources: sites).standing(total: 500).season(period: "2026-12", partial: false))
        XCTAssertNil(board(five).standing(total: 0).season(period: "2026-12", partial: false))
    }

    func testAPlaceAtBestIsNoSeason() throws {
        let sites = [source("tokscale"), source("viberank"), source("clawdboard", truncated: true)]
        let many = (0..<200).map { Entry(name: "n\($0)", score: 1_000 - $0, sources: ["tokscale"]) }
        XCTAssertEqual(try XCTUnwrap(board(many).standing(total: 2_000).season(period: "2026-12", partial: true)).medal, 1)
        XCTAssertNil(board(many, sources: sites).standing(total: 2_000).season(period: "2026-12", partial: false))
    }
}
