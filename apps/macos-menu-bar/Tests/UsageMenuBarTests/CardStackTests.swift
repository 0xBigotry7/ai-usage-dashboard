import SwiftUI
import XCTest
@testable import UsageMenuBar

final class CardStackTests: XCTestCase {
    private func card(_ id: String, number: Int? = nil, alias: String? = nil) throws -> UsageProvider {
        let name = "Grok Build" + (alias.map { " · " + $0 } ?? number.map { " #\($0)" } ?? "")
        let extra = (number.map { #", "sourceName": "Grok Build", "accountNumber": \#($0)"# } ?? "")
            + (alias.map { #", "accountAlias": "\#($0)""# } ?? "")
        let json = ##"{"id": "\##(id)", "name": "\##(name)", "shortName": "Grok", "accent": "#fff", "state": "ready", "windows": []\##(extra)}"##
        return try JSONDecoder().decode(UsageProvider.self, from: Data(json.utf8))
    }

    func testEveryAccountOfASourceBelongsToThatSource() {
        XCTAssertEqual(accountBaseID("grok"), "grok")
        XCTAssertEqual(accountBaseID("grok--local"), "grok")
        XCTAssertEqual(accountBaseID("grok--k3f9"), "grok")
        XCTAssertEqual(accountBaseID("claude-fable--c2"), "claude-fable")
    }

    func testAccountsStackWhereTheFirstOfThemStood() throws {
        let cards = try [card("codex"), card("grok--k3f9", alias: "Work"), card("claude"), card("grok", alias: "Home")]
        let stacks = cardStacks(cards)
        XCTAssertEqual(stacks.map(\.id), ["codex", "grok", "claude"])
        XCTAssertEqual(stacks[1].cards.map(\.id), ["grok--k3f9", "grok"])
        XCTAssertEqual(stacks[1].cards.first?.accountAlias, "Work")
    }

    func testListsKeepASourcesAccountsTogether() throws {
        let cards = try [card("grok"), card("codex"), card("grok--k3f9", alias: "Work")]
        XCTAssertEqual(inKeptOrder(cards, "grok\ncodex").map(\.id), ["grok", "codex", "grok--k3f9"])
        XCTAssertEqual(inKeptOrder(cards, "grok\ncodex", accountsTogether: true).map(\.id), ["grok", "grok--k3f9", "codex"])
    }

    func testAMovedStackTakesEveryCardOfItsSourceAlong() throws {
        // Kept apart as local and remote, no card has the source's own id.
        let cards = try [card("grok--local"), card("grok--remote"), card("codex")]
        let stored = "grok--local\ngrok--remote\nkimi\ncodex"
        let stacks = cardStacks(inKeptOrder(cards, stored, accountsTogether: true))
        let moved = keptOrder(ofStacks: ["codex", "grok"], in: stacks, stored: stored)
        XCTAssertEqual(cardStacks(inKeptOrder(cards, moved, accountsTogether: true)).map(\.id), ["codex", "grok"])
        // A source that isn't showing keeps its place.
        XCTAssertEqual(KeptOrder.decode(moved), ["codex", "grok--local", "kimi", "grok--remote"])
    }

    func testTheCardInFrontFallsBackWhenItsAccountIsGone() throws {
        let group = CardStackGroup(id: "grok", cards: try [card("grok"), card("grok--k3f9", alias: "Work")])
        XCTAssertEqual(StackFront.card(in: group, chosen: "grok--k3f9")?.id, "grok--k3f9")
        XCTAssertEqual(StackFront.card(in: group, chosen: "grok--gone")?.id, "grok")
        XCTAssertEqual(StackFront.card(in: group, chosen: nil)?.id, "grok")
    }

    func testAnAccountIsNamedOnceBesideItsNumberedMark() throws {
        // The mark's number says which account it is; only an alias adds to it.
        let unnamed = try card("grok--k3f9", number: 2)
        XCTAssertEqual(unnamed.name, "Grok Build #2")
        XCTAssertEqual(unnamed.nameBesideMark, "Grok Build")
        let named = try card("grok--k3f9", number: 2, alias: "Work")
        XCTAssertEqual(named.nameBesideMark, "Grok Build · Work")
        XCTAssertEqual(named.plainName, "Grok Build")
    }

    func testAnAccountWithoutANumberKeepsItsWholeName() throws {
        XCTAssertEqual(try card("grok--remote", alias: "Remote").nameBesideMark, "Grok Build · Remote")
        XCTAssertEqual(try card("grok").nameBesideMark, "Grok Build")
    }

    func testACardBehindIsCutAwayWhereTheOneInFrontLies() {
        let place = CGRect(x: 0, y: 0, width: 224, height: 336)
        func shows(_ part: StackCut.Part, _ x: CGFloat, _ y: CGFloat) -> Bool {
            StackCut(corner: 14, part: part).path(in: place).contains(CGPoint(x: x, y: y), eoFill: true)
        }
        XCTAssertTrue(shows(.uncovered, 112, -5))
        XCTAssertFalse(shows(.uncovered, 112, 5))
        XCTAssertTrue(shows(.uncovered, 1, 1))
        // Still so with the front card, and the cut, a whole card further down.
        XCTAssertTrue(shows(.uncovered, 112, -360))
        // The pocket ends at the stack's own outline, rounded corners included.
        XCTAssertTrue(shows(.pocket, 112, 330))
        XCTAssertFalse(shows(.pocket, 112, 340))
        XCTAssertFalse(shows(.pocket, 1, 335))
        XCTAssertTrue(shows(.pocket, 1, -20))
    }

    // The rail's edge fades the cards past it. A card that ends at the edge
    // shows in full, so only the room outside it fades.
    func testTheRailFadesOnlyWhatLiesPastACardThatFits() {
        let card: CGFloat = 224, step: CGFloat = 234
        for leading in [true, false] {
            // An edge through the middle of a card fades at full width.
            let through = railFadeWidth(edgeAt: 100, card: card, step: step, leading: leading)
            // An edge where a card ends fades less than that.
            let fitted = railFadeWidth(edgeAt: leading ? 0 : card, card: card, step: step, leading: leading)
            XCTAssertLessThan(fitted, through, "leading: \(leading)")
            XCTAssertGreaterThanOrEqual(fitted, 0)
        }
        XCTAssertEqual(railFadeWidth(edgeAt: 100, card: card, step: step, leading: true),
                       railFadeWidth(edgeAt: 100 + 3 * step, card: card, step: step, leading: true))
    }
}
