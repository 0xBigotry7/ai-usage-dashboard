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
        // A source that isn't showing keeps its place among the stacks.
        XCTAssertEqual(KeptOrder.decode(moved), ["codex", "kimi", "grok--local", "grok--remote"])
    }

    func testAMovedStackStaysTogetherAroundCardsThatDontShow() throws {
        let grok = try card("grok"), work = try card("grok--k3f9", alias: "Work"), antigravity = try card("antigravity")
        let cards = [grok, work, antigravity]
        let stored = "grok\ngrok--k3f9\nopencode\ngemini\nantigravity"
        func stacks(_ order: String) -> [[String]] { cardStacks(cards, order: order).map { $0.cards.map(\.id) } }
        XCTAssertEqual(stacks(stored), [["grok", "grok--k3f9"], ["antigravity"]])
        let moved = keptOrder(ofStacks: ["antigravity", "grok"], in: cardStacks(cards, order: stored), stored: stored)
        XCTAssertEqual(stacks(moved), [["antigravity"], ["grok", "grok--k3f9"]])
        let back = keptOrder(ofStacks: ["grok", "antigravity"], in: cardStacks(cards, order: moved), stored: moved)
        XCTAssertEqual(stacks(back), [["grok", "grok--k3f9"], ["antigravity"]])
        // So does one whose other card doesn't show here.
        let alone = cardStacks([grok, antigravity], order: stored)
        XCTAssertEqual(stacks(keptOrder(ofStacks: ["antigravity", "grok"], in: alone, stored: stored)), [["antigravity"], ["grok", "grok--k3f9"]])

        // The list in Settings moves single cards, past the same gaps.
        let suite = "CardStackTests.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let listed = keptCardOrder(["antigravity", "grok", "grok--k3f9"], providers: cards, stored: stored, defaults: defaults)
        XCTAssertEqual(stacks(listed), [["antigravity"], ["grok", "grok--k3f9"]])
    }

    func testCardsPutSideBySideStackAgain() throws {
        let grok = try card("grok"), work = try card("grok--k3f9", alias: "Work"), antigravity = try card("antigravity")
        let cards = [grok, antigravity, work]
        let apart = "grok\nopencode\nantigravity\ngemini\ngrok--k3f9"
        let groups = cardStacks(cards, order: apart)
        XCTAssertEqual(groups.map(\.id), ["grok", "antigravity", "split/grok--k3f9"])
        let joined = keptOrder(ofStacks: ["antigravity", "grok", "split/grok--k3f9"], in: groups, stored: apart)
        XCTAssertEqual(cardStacks(cards, order: joined).map { $0.cards.map(\.id) }, [["antigravity"], ["grok", "grok--k3f9"]])
        // Moving another card doesn't join two that only a hidden one parts.
        let codex = try card("codex"), hidden = "grok\nopencode\ngrok--k3f9\nantigravity\ncodex"
        let three = cardStacks([grok, work, antigravity, codex], order: hidden)
        let other = keptOrder(ofStacks: ["grok", "split/grok--k3f9", "codex", "antigravity"], in: three, stored: hidden)
        XCTAssertEqual(cardStacks([grok, work, antigravity, codex], order: other).count, 4)
    }

    func testSavedCardOrderCanSeparateCloudAccountsWithoutSplittingByDefault() throws {
        let pro = try card("antigravity")
        let ultra = try card("antigravity--cloudaabbccddeeff", alias: "Device")
        let codex = try card("codex")
        let cards = [pro, codex, ultra]
        let ids = cards.map(\.id)
        XCTAssertEqual(cardStacks(cards).map { $0.cards.map(\.id) }, [[pro.id, ultra.id], [codex.id]])
        let separate = KeptOrder.encode(ids)
        let groups = cardStacks(cards, order: separate)
        XCTAssertEqual(groups.map { $0.cards.map(\.id) }, [[pro.id], [codex.id], [ultra.id]])
        XCTAssertEqual(Set(groups.map(\.id)).count, 3)
        XCTAssertEqual(inKeptOrder(cards, separate, accountsTogether: true).map(\.id), ids)
        // Reversing a split order must not duplicate the default source ID.
        let reverse = cardStacks(cards, order: KeptOrder.encode([ultra.id, codex.id, pro.id]))
        XCTAssertEqual(Set(reverse.map(\.id)).count, 3)
        XCTAssertEqual(reverse.flatMap(\.cards).map(\.id), [ultra.id, codex.id, pro.id])
        // An offline neighbour does not collapse two deliberately separated cards.
        XCTAssertEqual(cardStacks([pro, ultra], order: separate).count, 2)
        let newDevice = try card("antigravity--cloud112233445566")
        let extended = cardStacks(cards + [newDevice], order: separate)
        XCTAssertEqual(extended.map { $0.cards.map(\.id) }, [[pro.id, newDevice.id], [codex.id], [ultra.id]])
    }

    func testChangingAccountOrderChangesTheFrontWithoutForgettingOtherChoices() throws {
        let suite = "CardStackTests.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let a = try card("grok"), b = try card("grok--cloudabcdef012345"), c = try card("codex")
        let cards = [a, b, c]
        defaults.set(a.id, forKey: StackFront.key("grok"))
        let saved = keptCardOrder([b.id, a.id, c.id], providers: cards, stored: "", defaults: defaults)
        let first = try XCTUnwrap(cardStacks(cards, order: saved).first)
        XCTAssertEqual(StackFront.card(in: first, defaults: defaults)?.id, b.id)
        defaults.set(a.id, forKey: StackFront.key("grok"))
        let moved = keptCardOrder([c.id, b.id, a.id], providers: cards, stored: saved, defaults: defaults)
        let last = try XCTUnwrap(cardStacks(cards, order: moved).last)
        XCTAssertEqual(StackFront.card(in: last, defaults: defaults)?.id, a.id)
    }

    func testCardNamesAreLocalAndFollowFullIDsWithoutChangingTheUnderlyingReading() throws {
        let suite = "CardNamesTests.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let a = try card("grok", number: 1), b = try card("grok--cloudabcdef012345", alias: "Device")
        var names = CardNames(defaults: defaults)
        names.set(" Home ", for: a.id)
        names.set(" Work\n\u{202e}  ☀️ ", for: b.id)
        let local = names.presenting(a), remote = CardNames(defaults: defaults).presenting(b)
        XCTAssertEqual(local.nameBesideMark, "Home")
        XCTAssertEqual(local.resetAccountName, "Home")
        XCTAssertEqual(remote.cardTitle, "Work ☀️")
        XCTAssertEqual(remote.id, b.id)
        XCTAssertEqual(remote.name, b.name)
        XCTAssertEqual(remote.accountAlias, "Device")
        XCTAssertNil(b.localCardName)
        let wire = ##"{"id":"grok","name":"Grok","localCardName":"ignored","shortName":"G","accent":"#fff","state":"ready","windows":[]}"##
        XCTAssertNil(try JSONDecoder().decode(UsageProvider.self, from: Data(wire.utf8)).localCardName)
        XCTAssertNil(CardNames(defaults: nil).presenting(b).localCardName)
        names.set("  ", for: b.id)
        XCTAssertEqual(names.presenting(b).cardTitle, b.name)
        XCTAssertEqual(names.presenting(a).cardTitle, "Home")
        XCTAssertEqual(CardNames.cleaned(String(repeating: "🥝", count: 80)).count, CardNames.limit)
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

    func testAnOpenFanReachesEveryCard() {
        for cards in 2...9 {
            let limit = StackFront.scrollLimit(cards: cards)
            XCTAssertEqual(StackFront.slot(at: 1, scrolled: 0, cards: cards), 0)
            XCTAssertEqual(StackFront.slot(at: gaugeCardHeight - 1, scrolled: limit, cards: cards), cards - 1)
            // The whole heading of the last card shows at the end.
            XCTAssertLessThanOrEqual(CGFloat(cards) * StackFront.reveal - limit, gaugeCardHeight)
        }
        XCTAssertEqual(StackFront.scrollLimit(cards: 3), 0)
    }

    func testAHandStaysInItsRowAndReachesEveryCard() {
        let width = gaugeCardWidth, room: CGFloat = 4 * (gaugeCardWidth + gaugeCardSpacing)
        for behind in 1...9 {
            for before in stride(from: CGFloat(0), through: room, by: room / 4) {
                let hand = HandLayout(behind: behind, scale: 1, before: before, after: room - before)
                // Piled cards reach a few points further.
                for end in [0, behind] {
                    XCTAssertGreaterThanOrEqual(hand.x(end, scrolled: 0), -before - 6)
                    XCTAssertLessThanOrEqual(hand.x(end, scrolled: 0), room - before + 6)
                }
                for depth in 0...behind {
                    // The strip that shows, once scrolled to.
                    let scrolled = max(0, min(hand.scrollLimit, CGFloat(depth - hand.shown) * hand.step))
                    let at = CGPoint(x: hand.x(depth, scrolled: scrolled) + 26, y: gaugeCardHeight * 0.6)
                    XCTAssertEqual(hand.depth(at: at, scrolled: scrolled, standing: nil), depth, "\(behind) \(before) \(depth)")
                }
            }
        }
        // Without room for all, the rest is scrolled to.
        let narrow = HandLayout(behind: 8, scale: 1, before: 0, after: width)
        XCTAssertLessThan(narrow.shown, 8)
        XCTAssertGreaterThan(narrow.scrollLimit, 0)
    }

    func testAHandAlwaysOpensToTheSideOfTheMarks() {
        let width = gaugeCardWidth
        for behind in 1...4 {
            for before in [CGFloat(14), 90, 250, 900] {
                let hand = HandLayout(behind: behind, scale: 1, before: before, after: 900)
                for depth in 1...behind {
                    XCTAssertLessThan(hand.x(depth, scrolled: 0), hand.x(depth - 1, scrolled: 0))
                    XCTAssertLessThan(hand.tilt(depth, scrolled: 0), hand.tilt(depth - 1, scrolled: 0))
                }
                // A card is drawn to that side too, never off the window, and
                // clear of the one it goes over.
                XCTAssertLessThan(hand.drawn, 0)
                XCTAssertGreaterThanOrEqual(hand.drawn, -before)
                XCTAssertGreaterThan(hand.aside - hand.drawn, 0.9 * width)
            }
        }
        // With room for it the card in front stays where it is.
        XCTAssertEqual(HandLayout(behind: 2, scale: 1, before: 900, after: width).x(0, scrolled: 0), 0)
    }

    func testACardStandingOutKeepsThePointer() {
        let hand = HandLayout(behind: 2, scale: 1, before: 0, after: 900)
        let above = CGPoint(x: hand.x(1, scrolled: 0) + gaugeCardWidth / 2, y: -30)
        XCTAssertNil(hand.depth(at: above, scrolled: 0, standing: nil))
        XCTAssertEqual(hand.depth(at: above, scrolled: 0, standing: 1), 1)
        XCTAssertNil(hand.depth(at: CGPoint(x: above.x, y: -200), scrolled: 0, standing: 1))
    }
}
