import SwiftUI

// One source's accounts share a single place in the row: one card in front,
// the others behind it with their top edge showing. The pointer on the upper
// edge opens the whole stack, every card with its mark and name, and a click
// on one brings it to the front; the pointer leaving closes it. More cards
// than there is room for are scrolled.
//
// Cards are costly to build, so nothing that changes while a stack moves is
// read where they are built: it is all in StackState, which only the
// modifiers around the cards look at.
// Which account is in front is kept per source.

// The two ways a stack opens and changes cards.
enum StackMotion {
    // The cards spread sideways like a hand of playing cards, the one under
    // the pointer stands out of the hand, and a click draws it out and lays it
    // on top. Takes room above and beside the stack.
    case draw
    // The cards fan out downwards within the stack's own place, so this suits
    // a row with no room around it.
    case fan
}

// The cards that share one place in the row; a single account is a stack of one.
struct CardStackGroup: Identifiable {
    // Keep the first stack's source ID for existing front-card preferences.
    // Additional groups of the same source use their first saved slot.
    let id: String
    let cards: [UsageProvider]
}

// Resolve full card IDs first. A stack may contain more than one account
// but its members keep their individual places in the saved preference.
func orderedCards(_ providers: [UsageProvider], by stored: [String]) -> [UsageProvider] {
    let byID = Dictionary(providers.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    return arranged(providers.map(\.id), by: stored).compactMap { byID[$0] }
}

// The stack each saved card belongs to. Walks the *saved* slots so
// disappearing cards don't change which neighbours belong together.
private func savedStacks(_ saved: [String]) -> [String: String] {
    var slot: [String: String] = [:]
    var seen = Set<String>()
    var previous: String?
    var group = ""
    for id in saved where slot[id] == nil {
        let source = accountBaseID(id)
        if source != previous {
            group = seen.insert(source).inserted ? source : "split/\(id)"
            previous = source
        }
        slot[id] = group
    }
    return slot
}

// Default to one stack per source. A user who puts a different provider
// between two accounts gets separate stacks.
func cardStacks(_ providers: [UsageProvider], order stored: String = "") -> [CardStackGroup] {
    let saved = KeptOrder.decode(stored)
    let slot = savedStacks(saved)
    var order: [String] = []
    var members: [String: [UsageProvider]] = [:]
    for provider in orderedCards(providers, by: saved) {
        let key = slot[provider.id] ?? accountBaseID(provider.id)
        if members[key] == nil { order.append(key) }
        members[key, default: []].append(provider)
    }
    return order.compactMap { key in members[key].map { CardStackGroup(id: key, cards: $0) } }
}

// A deliberate change of account order selects the first card in that
// group. Moving a stack as a whole preserves the last card brought forward.
func keptCardOrder(_ ids: [String], providers: [UsageProvider], stored: String,
                   defaults: UserDefaults = .standard) -> String {
    let before = cardStacks(providers, order: stored)
    let shown = before.flatMap(\.cards).map(\.id)
    let stack = Dictionary(before.flatMap { stack in stack.cards.map { ($0.id, stack.id) } }, uniquingKeysWith: { first, _ in first })
    var order = KeptOrder.merging(ids, into: KeptOrder.decode(stored))
    closeGaps(ids, in: &order, source: accountBaseID) { first, second in
        // Two stacks that were side by side before are apart on purpose.
        stack[first] != stack[second] && areNeighbours(first, second, in: shown)
    }
    let result = KeptOrder.encode(order)
    for stack in cardStacks(providers, order: result) where stack.cards.count > 1 {
        let earlier = before.first { $0.id == stack.id }
        if earlier?.cards.map(\.id) != stack.cards.map(\.id) {
            defaults.set(stack.cards.first?.id, forKey: StackFront.key(stack.id))
        }
    }
    return result
}

// The kept card order once the stacks have been put in this one. It names
// every card, not only each source: accounts kept apart as local and remote
// have no card under the source's own id. A stack moves as one, with those of
// its cards that aren't showing; the other cards that aren't keep their place
// among the stacks, never inside one.
func keptOrder(ofStacks order: [String], in groups: [CardStackGroup], stored: String) -> String {
    let saved = KeptOrder.decode(stored)
    var slot = savedStacks(saved)
    for group in groups { for card in group.cards { slot[card.id] = group.id } }
    var seen = Set<String>()
    var all: [String] = []
    var members: [String: [String]] = [:]
    for id in saved + groups.flatMap({ $0.cards.map(\.id) }) where seen.insert(id).inserted {
        let stack = slot[id] ?? accountBaseID(id)
        if members[stack] == nil { all.append(stack) }
        members[stack, default: []].append(id)
    }
    var stacks = KeptOrder.merging(order, into: all)
    let before = groups.map(\.id)
    closeGaps(order, in: &stacks, source: { accountBaseID(members[$0]?.first ?? $0) }) { areNeighbours($0, $1, in: before) }
    return KeptOrder.encode(stacks.flatMap { members[$0] ?? [] })
}

private func areNeighbours(_ first: String, _ second: String, in order: [String]) -> Bool {
    guard let at = order.firstIndex(of: first), let other = order.firstIndex(of: second) else { return false }
    return abs(at - other) == 1
}

// Brings together what shows side by side and is of one source. What lies
// between and doesn't show would otherwise keep it apart for no visible reason.
private func closeGaps(_ shown: [String], in order: inout [String], source: (String) -> String,
                       apart: (String, String) -> Bool) {
    for (first, second) in zip(shown, shown.dropFirst()) where source(first) == source(second) && !apart(first, second) {
        guard let from = order.firstIndex(of: second) else { continue }
        order.remove(at: from)
        guard let at = order.firstIndex(of: first) else { order.insert(second, at: from); continue }
        order.insert(second, at: at + 1)
    }
}

// Which card of a stack is in front, and the measures of one at rest.
enum StackFront {
    static func key(_ source: String) -> String { "cards.front.\(source)" }

    // How much of the cards behind shows at rest, how much of each shows in
    // the fan (its whole heading), how far down the front card the edge that
    // opens the fan reaches, and the room a stack takes above its place, with
    // the pointer's lift counted in; at card size 1.
    static let peek: CGFloat = 10
    static let reveal: CGFloat = 54
    static let edge: CGFloat = 22
    static let headroom: CGFloat = 18
    // Further back than this the edges lie on top of each other.
    static let deepest = 3

    // How far a fan of this many cards has to scroll before the heading of
    // its last one is in full view.
    static func scrollLimit(cards: Int) -> CGFloat { max(0, CGFloat(cards) * reveal - gaugeCardHeight) }

    // The card of an open fan at `y`, counted from the top one.
    static func slot(at y: CGFloat, scrolled: CGFloat, cards: Int) -> Int {
        max(0, min(cards - 1, Int(((y + scrolled) / reveal).rounded(.down))))
    }

    // The card in front: the one last brought there, while it still exists.
    static func card(in group: CardStackGroup, chosen: String?) -> UsageProvider? {
        group.cards.first { $0.id == chosen } ?? group.cards.first
    }

    static func card(in group: CardStackGroup, defaults: UserDefaults = .standard) -> UsageProvider? {
        card(in: group, chosen: defaults.string(forKey: key(group.id)))
    }
}

// Where the cards of an open hand lie, in the direction the row reads and
// measured from the stack's place. The card in front is the last one of the
// hand and covers the one before it, and so on: of every other card a strip
// shows. Depth 0 is the card in front.
//
// The others always come out on its leading side, and a card is drawn to that
// side too: a card's mark is at its leading edge, and the strip that shows is
// what tells the cards apart.
struct HandLayout: Equatable {
    // How much of a card shows: its mark.
    private static let stepWidth: CGFloat = 48
    // How far the card under the pointer stands out, and how much larger it is.
    static let pop: CGFloat = 32
    static let growth: CGFloat = 1.045
    // The room that takes above the stack.
    static let headroom: CGFloat = 62
    // How far to the side a card is drawn, in card widths.
    static let draw: CGFloat = 0.9
    private static let turnPerCard = 2.6
    private static let widestTurn = 9.0
    private static let pile: CGFloat = 3

    let scale: CGFloat
    let behind: Int
    // How many of the cards behind show a full strip. Those further back lie
    // on top of each other at the far end until they are scrolled to.
    let shown: Int
    // Where the card in front goes.
    private let lead: CGFloat
    // Where a card goes that is drawn.
    let drawn: CGFloat
    // And the card in front meanwhile, which has to be clear of it.
    var aside: CGFloat { drawn + (Self.draw + 0.07) * width }

    var step: CGFloat { Self.stepWidth * scale }
    private var width: CGFloat { gaugeCardWidth * scale }
    private var height: CGFloat { gaugeCardHeight * scale }
    // From the first card of the hand to the last, in degrees.
    private var turn: Double { Self.turn(shown) }

    private static func turn(_ shown: Int) -> Double { min(widestTurn, turnPerCard * Double(shown)) }

    // `before` and `after` are the room on the leading side of the stack's place
    // and on the other.
    init(behind: Int, scale: CGFloat, before: CGFloat, after: CGFloat) {
        self.behind = behind
        self.scale = scale
        let step = Self.stepWidth * scale
        // A turned card reaches out at its top corner.
        func overhang(_ shown: Int) -> CGFloat { gaugeCardHeight * scale * sin(Self.turn(shown) / 2 * .pi / 180) }
        var shown = behind
        while shown > 1, CGFloat(shown) * step + 2 * overhang(shown) > before + after { shown -= 1 }
        self.shown = shown
        let over = overhang(shown)
        // The card in front stays where it is, or makes way only as far as needed.
        lead = max(0, CGFloat(shown) * step + over - before) - max(0, over - after)
        drawn = -max(0, min(Self.draw * gaugeCardWidth * scale, before))
    }

    var scrollLimit: CGFloat { CGFloat(behind - shown) * step }

    // How many places before the card in front a card is.
    private func places(_ depth: Int, _ scrolled: CGFloat) -> CGFloat {
        max(0, min(CGFloat(shown), CGFloat(depth) - scrolled / step))
    }

    func x(_ depth: Int, scrolled: CGFloat) -> CGFloat {
        let past = max(0, CGFloat(depth) - scrolled / step - CGFloat(shown))
        return lead - places(depth, scrolled) * step - min(2, past) * Self.pile * scale
    }

    // Clockwise in a row that reads from left to right, about the middle of
    // the bottom edge.
    func tilt(_ depth: Int, scrolled: CGFloat) -> Double {
        shown == 0 ? 0 : turn * (0.5 - Double(places(depth, scrolled)) / Double(shown))
    }

    // The ends of the hand hang a little lower than its middle.
    func y(_ depth: Int, scrolled: CGFloat) -> CGFloat {
        guard shown > 0 else { return 0 }
        let out = 2 * abs(0.5 - places(depth, scrolled) / CGFloat(shown))
        return 7 * scale * out * out
    }

    // The card at a point, front ones first. The one that stands out keeps the
    // pointer on the part that does.
    func depth(at point: CGPoint, scrolled: CGFloat, standing: Int?) -> Int? {
        for depth in 0...max(0, behind) where covers(depth, point, scrolled: scrolled, lifted: 0) { return depth }
        if let standing, standing > 0, standing <= behind,
           covers(standing, point, scrolled: scrolled, lifted: Self.pop * scale + (Self.growth - 1) * height) { return standing }
        return nil
    }

    private func covers(_ depth: Int, _ point: CGPoint, scrolled: CGFloat, lifted: CGFloat) -> Bool {
        let angle = -tilt(depth, scrolled: scrolled) * .pi / 180
        let dx = point.x - x(depth, scrolled: scrolled) - width / 2, dy = point.y - y(depth, scrolled: scrolled) - height
        let across = dx * cos(angle) - dy * sin(angle), up = -(dx * sin(angle) + dy * cos(angle))
        return abs(across) <= width / 2 && up >= 0 && up <= height + lifted
    }

    // The leading and trailing ends of the whole hand.
    var ends: ClosedRange<CGFloat> {
        let over = height * sin(turn / 2 * .pi / 180) + 2 * Self.pile * scale
        return (lead - CGFloat(shown) * step - over)...(lead + width + over)
    }
}

// How a card of a stack lies, measured from the place of the card in front.
private struct StackPose: Equatable {
    var x: CGFloat = 0
    var y: CGFloat = 0
    // In degrees, about the anchor.
    var tilt: Double = 0
    var size: CGFloat = 1
    var anchor = UnitPoint.top
    var shadow: Double = 0
}

// The part of a card that is drawn. `rect` is where the card in front lies.
// Fill it even-odd.
struct StackCut: Shape {
    enum Part {
        // All of it.
        case whole
        // What the card in front doesn't cover.
        case uncovered
        // What hasn't gone into the pocket, whose outline is the stack's.
        case pocket
        // Nothing outside that outline.
        case inside
    }

    let corner: CGFloat
    let part: Part

    func path(in rect: CGRect) -> Path {
        let around = Path(rect.insetBy(dx: -2 * rect.width, dy: -2 * rect.height))
        switch part {
        case .whole:
            return around
        case .uncovered:
            var path = around
            path.addRoundedRect(in: rect, cornerSize: CGSize(width: corner, height: corner), style: .continuous)
            return path
        case .inside:
            return Path(roundedRect: rect, cornerRadius: corner, style: .continuous)
        case .pocket:
            return UnevenRoundedRectangle(bottomLeadingRadius: corner, bottomTrailingRadius: corner, style: .continuous)
                .path(in: CGRect(x: rect.minX, y: rect.minY - rect.height, width: rect.width, height: 2 * rect.height))
        }
    }
}

// The place of a stack or a row of them, and what stands out of it.
struct StackReach: Shape {
    let above: CGFloat
    var below: CGFloat = 0
    var beside: CGFloat = 0

    func path(in rect: CGRect) -> Path {
        Path(CGRect(x: rect.minX - beside, y: rect.minY - above, width: rect.width + 2 * beside, height: rect.height + above + below))
    }
}

// While a hand lies past the row's leading end the row isn't cut there, so the
// cards that have slid out at that end stay out of sight by themselves.
struct StaysInRow: ViewModifier {
    let hides: Bool
    @Environment(\.layoutDirection) private var layoutDirection

    func body(content: Content) -> some View {
        content.visualEffect { [hides, mirrored = layoutDirection == .rightToLeft] content, proxy in
            let row = hides ? proxy.bounds(of: .named(cardRailSpace)) : nil
            let past = row.map { mirrored ? proxy.size.width - $0.maxX : $0.minX } ?? 0
            return content.opacity(past > 1 ? 0 : 1)
        }
    }
}

// What changes while a stack is open or moving.
@MainActor @Observable
private final class StackState {
    var open = false
    // The card under the pointer, counted from the one furthest back.
    var pointed: Int?
    // The card on its way to the front. In a fan those over it slide out of its
    // way; from a hand it goes out to the side itself.
    var coming: String?
    // From the first movement until everything lies still again. Meanwhile all
    // cards have a solid back: glass would show the ones passing under it.
    var lively = false
    var scrolled: CGFloat = 0
    var pointerInside = false
    var pointerOnEdge = false
    var hand = HandLayout(behind: 0, scale: 1, before: 0, after: 0)
    // How far an open hand makes way downwards, with the page scrolled up.
    var drop: CGFloat = 0

    // The room around the stack. It moves with every step of an animation, so
    // it is only looked at when the stack opens.
    @ObservationIgnored var room = StackRoom()
    // Counts the movements, so that the end of one isn't taken for that of a
    // later one.
    @ObservationIgnored var movements = 0
    // From the moment a card is asked for until it is in front.
    @ObservationIgnored var bringing = false
    // Where the pointer is on an open stack, in the stack's own measure: cards
    // scrolled under a pointer that stays must find it.
    @ObservationIgnored var pointer: CGPoint?

    // Taken off the screen in the middle of anything, a stack comes back at
    // rest: no pointer leaves a view that is gone.
    func reset() {
        (open, lively, coming, pointed, scrolled, drop) = (false, false, nil, nil, 0, 0)
        (pointerInside, pointerOnEdge, bringing, pointer) = (false, false, false, nil)
        movements += 1
    }
}

private struct StackRoom: Equatable {
    var left: CGFloat = 0
    var right: CGFloat = 0
    var above: CGFloat = .infinity
}

// Draws one stack, its opening and the change of cards. It knows nothing of
// what is on a card; the row passes that in.
struct CardStack<Card: View>: View {
    let group: CardStackGroup
    let motion: StackMotion
    var scale: CGFloat = 1
    // The stack that is open or changing cards, shared by the stacks of one
    // row, so that it is drawn over its neighbours and lies flat.
    @Binding var moving: String?
    // How far past the row's leading end a hand may lie, and whether one does.
    var beside: CGFloat = 0
    var spills: Binding<Bool> = .constant(false)
    // A click on the card in front while the hand is open.
    var openFront: () -> Void = {}
    @ViewBuilder let card: (UsageProvider) -> Card

    @AppStorage private var storedFront: String
    // The card brought to the front here. The stored choice follows it, but
    // not within the animation.
    @State private var broughtFront: String?
    @State private var state = StackState()

    init(group: CardStackGroup, motion: StackMotion, scale: CGFloat = 1, moving: Binding<String?>,
         beside: CGFloat = 0, spills: Binding<Bool> = .constant(false), openFront: @escaping () -> Void = {}, @ViewBuilder card: @escaping (UsageProvider) -> Card) {
        self.group = group
        self.motion = motion
        self.scale = scale
        _moving = moving
        self.beside = beside
        self.spills = spills
        self.openFront = openFront
        self.card = card
        _storedFront = AppStorage(wrappedValue: "", StackFront.key(group.id))
    }

    private var front: UsageProvider? { StackFront.card(in: group, chosen: broughtFront ?? storedFront) }

    var body: some View {
        if group.cards.count == 1, let only = group.cards.first {
            card(only)
        } else if let front {
            // The card in front is the last of the fan, and the one furthest
            // back its first: no card has to pass through another to open it.
            let fan = group.cards.filter { $0.id != front.id }.reversed() + [front]
            ZStack(alignment: .top) {
                // One list, front and behind alike: a card changes places
                // without becoming a different view.
                ForEach(group.cards) { provider in
                    let place = fan.firstIndex { $0.id == provider.id } ?? 0
                    card(provider)
                        .modifier(StackLayer(id: provider.id, place: place, fan: fan.map(\.id), motion: motion, scale: scale, state: state))
                        .zIndex(Double(place))
                }
            }
            .frame(width: gaugeCardWidth * scale, height: gaugeCardHeight * scale, alignment: .top)
            .modifier(StackHandling(id: group.id, fan: fan, motion: motion, scale: scale, state: state, moving: $moving,
                                    beside: beside, spills: spills, openFront: openFront) { id in
                broughtFront = id
                // Out of the animation this is called in.
                Task { storedFront = id }
            })
            .onChange(of: storedFront) { _, stored in
                if stored != broughtFront { broughtFront = nil }
            }
        }
    }
}

// One card of a stack: where it lies and what of it shows.
private struct StackLayer: ViewModifier {
    let id: String
    let place: Int
    let fan: [String]
    let motion: StackMotion
    let scale: CGFloat
    let state: StackState
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.markPlaying) private var playing
    @Environment(\.panelSurface) private var surface
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.layoutDirection) private var layoutDirection

    private var width: CGFloat { gaugeCardWidth * scale }
    private var height: CGFloat { gaugeCardHeight * scale }
    private var shape: RoundedRectangle { RoundedRectangle(cornerRadius: 14 * scale, style: .continuous) }

    // Glass shows what is under it, so at rest a card behind is cut away where
    // the card in front lies.
    func body(content: Content) -> some View {
        let isFront = place == fan.count - 1, resting = !state.open && !state.lively
        let solid = !isFront || !resting
        let lit = state.open && state.coming == nil && state.pointed == place && !(isFront && motion == .draw)
        let pose = pose(lit: lit)
        let dark = colorScheme == .dark
        return content
            .environment(\.markPlaying, state.open ? lit : isFront && playing)
            .overlay {
                shape.fill(Color.black.opacity(isFront || state.open || state.coming == id ? 0 : dark ? 0.28 : 0.1)).allowsHitTesting(false)
            }
            .overlay {
                shape.fill(Color.primary.opacity(lit ? 0.07 : 0))
                    .overlay(shape.strokeBorder(Color.primary.opacity(lit ? 0.4 : 0), lineWidth: 1))
                    .allowsHitTesting(false)
            }
            // As one picture, which the movement then only shifts and turns.
            // The Codex mark is turned in depth, and would otherwise keep the
            // cut it had at rest.
            .compositingGroup()
            .background {
                // There at once, but gone slowly: the change back to glass
                // is the one that would be seen. The shadow is this shape's:
                // that of a whole card would be drawn anew at every step.
                shape.fill(back)
                    .shadow(color: .black.opacity(pose.shadow), radius: 9 * scale, y: 4 * scale)
                    .opacity(solid ? 1 : 0)
                    .animation(solid ? nil : .easeOut(duration: 0.25), value: solid)
            }
            .scaleEffect(pose.size, anchor: pose.anchor)
            .rotationEffect(.degrees(pose.tilt), anchor: pose.anchor)
            .offset(x: pose.x, y: pose.y)
            .animation(motion == .draw && state.open && !reduceMotion ? .spring(response: 0.3, dampingFraction: 0.72) : nil, value: lit)
            .clipShape(StackCut(corner: 14 * scale, part: !isFront && resting ? .uncovered : .whole), style: FillStyle(eoFill: true))
            .allowsHitTesting(isFront && resting)
            .accessibilityHidden(!isFront)
    }

    private func pose(lit: Bool) -> StackPose {
        let depth = fan.count - 1 - place
        // Offsets go the way the row reads; a tilt does not.
        let reading: Double = layoutDirection == .rightToLeft ? -1 : 1
        if motion == .draw, !reduceMotion, let coming = state.coming {
            if id == coming { return StackPose(x: state.hand.drawn, y: -26 * scale, tilt: -reading * 7, shadow: 0.45) }
            if depth == 0 { return StackPose(x: state.hand.aside, tilt: reading * 1.2) }
        } else if motion == .draw, state.open {
            let hand = state.hand, scrolled = state.scrolled
            return StackPose(x: hand.x(depth, scrolled: scrolled),
                             y: state.drop + hand.y(depth, scrolled: scrolled) - (lit ? HandLayout.pop * scale : 0),
                             tilt: reading * hand.tilt(depth, scrolled: scrolled),
                             size: lit ? HandLayout.growth : 1, anchor: .bottom, shadow: lit ? 0.45 : 0.28)
        } else if state.open {
            if let coming = state.coming, let target = fan.firstIndex(of: coming), place > target { return StackPose(y: height + 24 * scale) }
            return StackPose(y: CGFloat(place) * StackFront.reveal * scale - state.scrolled)
        }
        let back = CGFloat(min(StackFront.deepest, depth)), deepest = CGFloat(min(StackFront.deepest, fan.count - 1))
        // The anchor of a hand, so that it opens from here without a jump.
        let size = 1 - 0.05 * back, sink = motion == .draw ? height * (1 - size) : 0
        return StackPose(y: -StackFront.peek * scale * back / deepest - sink, size: size, anchor: motion == .draw ? .bottom : .top)
    }

    // What the solid back of a card looks like: close to the panel the cards
    // lie on.
    private var back: Color {
        if surface == .black { return .black }
        return colorScheme == .dark ? Color(red: 0.247, green: 0.243, blue: 0.264) : Color(white: 0.93)
    }
}

// The pointer on a stack: what opens it, closes it and changes its cards.
private struct StackHandling: ViewModifier {
    let id: String
    let fan: [UsageProvider]
    let motion: StackMotion
    let scale: CGFloat
    let state: StackState
    @Binding var moving: String?
    let beside: CGFloat
    @Binding var spills: Bool
    let openFront: () -> Void
    let bring: (String) -> Void
    @StateObject private var scroll = FanScroll()
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.panelSurface) private var surface
    @Environment(\.layoutDirection) private var layoutDirection

    private var width: CGFloat { gaugeCardWidth * scale }
    private var height: CGFloat { gaugeCardHeight * scale }
    private var reveal: CGFloat { StackFront.reveal * scale }
    private var limit: CGFloat { motion == .draw ? state.hand.scrollLimit : StackFront.scrollLimit(cards: fan.count) * scale }

    func body(content: Content) -> some View {
        content
            .clipShape(StackCut(corner: 14 * scale, part: motion == .draw ? .whole : state.open && limit > 0 ? .inside : .pocket),
                       style: FillStyle(eoFill: true))
            // Within what follows the pointer: over it, they would take it away.
            .overlay(alignment: .top) { if motion == .fan { slots } }
            .contentShape(StackReach(above: StackFront.headroom * scale))
            .onContinuousHover(coordinateSpace: .local) { phase in
                switch phase {
                case .active(let at): follow(at)
                case .ended: if motion == .fan || !state.open { leave() }
                }
            }
            .overlay(alignment: .top) { if motion == .draw { hand } }
            .onGeometryChange(for: StackRoom.self) { proxy in
                let row = proxy.bounds(of: .named(cardRailSpace)), page = proxy.bounds(of: .scrollView(axis: .vertical))
                return StackRoom(left: row.map { -$0.minX - cardLiftRoom } ?? 0, right: row.map { $0.maxX - proxy.size.width - cardLiftRoom } ?? 0,
                                 above: page.map { -$0.minY } ?? .infinity)
            } action: { state.room = $0 }
            // A pointer crossing the edge on its way elsewhere opens nothing. In
            // the notch panel it always comes in from above, across the edges.
            .task(id: state.pointerOnEdge) {
                guard state.pointerOnEdge, !state.open else { return }
                try? await Task.sleep(for: .milliseconds(surface == .black ? 140 : 90))
                if !Task.isCancelled { unfold() }
            }
            // Slipping off the edge of the stack for a moment doesn't close it.
            .task(id: state.pointerInside) {
                guard !state.pointerInside, state.open else { return }
                try? await Task.sleep(for: .milliseconds(220))
                if !Task.isCancelled { fold() }
            }
            .onChange(of: state.open || state.lively) { _, busy in
                if busy { moving = id } else { release() }
            }
            // An account came or went, or the cards changed size: the hand was
            // laid out for what was there before.
            .onChange(of: [CGFloat(fan.count), scale]) { if state.open { fold() } }
            .onChange(of: state.open && limit > 0) { _, scrolls in
                // The fingers move the cards: a hand scrolls on to the ones
                // further back, a fan up to the ones in front.
                let draw = motion == .draw
                scroll.sideways = draw
                scroll.mirrored = layoutDirection == .rightToLeft
                scroll.holds = { [state] in state.pointerInside }
                scroll.apply = { [limit, state] delta in
                    state.scrolled = max(0, min(limit, state.scrolled + (draw ? delta : -delta)))
                    if let at = state.pointer { point(at) }
                }
                scrolls ? scroll.start() : scroll.stop()
            }
            .onDisappear {
                scroll.stop()
                state.reset()
                release()
            }
    }

    private func release() {
        guard moving == id else { return }
        moving = nil
        if spills { spills = false }
    }

    private func leave() {
        state.pointer = nil
        if state.pointerInside { state.pointerInside = false }
        if state.pointerOnEdge { state.pointerOnEdge = false }
        if state.pointed != nil { state.pointed = nil }
    }

    // The pointer on the stack's own place; an open hand has its own view.
    private func follow(_ at: CGPoint) {
        guard motion == .fan || !state.open else { return }
        let edge = at.y < StackFront.edge * scale
        if !state.pointerInside { state.pointerInside = true }
        if state.pointerOnEdge != edge { state.pointerOnEdge = edge }
        point(at)
    }

    // The card of an open hand at a point, counted from the one in front.
    private func depth(at point: CGPoint) -> Int? {
        state.hand.depth(at: point, scrolled: state.scrolled, standing: state.pointed.map { fan.count - 1 - $0 })
            .flatMap { $0 < fan.count ? $0 : nil }
    }

    private func point(_ at: CGPoint) {
        state.pointer = at
        let place = !state.open ? nil
            : motion == .draw ? depth(at: at).map { fan.count - 1 - $0 }
            : StackFront.slot(at: at.y / scale, scrolled: state.scrolled / scale, cards: fan.count)
        if state.pointed != place { state.pointed = place }
    }

    // What takes the pointer on an open hand, and on the edges above a stack at
    // rest: a view of its own, as nothing gets any outside its bounds.
    private var hand: some View {
        let open = state.open && state.coming == nil
        let ends = open ? state.hand.ends : 0...width
        let above = open ? HandLayout.headroom * scale - state.drop : StackFront.peek * scale + 4
        let span = ends.upperBound - ends.lowerBound
        // From the view's own corner, which is a left one, to the stack's.
        func place(_ at: CGPoint) -> CGPoint {
            CGPoint(x: (layoutDirection == .rightToLeft ? span - at.x : at.x) + ends.lowerBound, y: at.y - above - (open ? state.drop : 0))
        }
        // The edge the pointer opened the stack from. No card need lie there
        // any more, and a pointer that stays must not close it.
        func onEdge(_ at: CGPoint) -> Bool {
            let at = place(at)
            return (0...width).contains(at.x) && at.y < max(state.drop, StackFront.edge * scale) && at.y > -StackFront.peek * scale - 6
        }
        return Color.clear
            .frame(width: span, height: above + (open ? height + state.drop : 0))
            .contentShape(Rectangle())
            .onTapGesture(coordinateSpace: .local) { at in
                guard open else { unfold(); return }
                guard let depth = depth(at: place(at)) else { return }
                if depth == 0 { openFront() } else { bringForward(fan[fan.count - 1 - depth].id) }
            }
            .onContinuousHover(coordinateSpace: .local) { phase in
                guard case .active(let at) = phase else { leave(); return }
                guard open else {
                    if !state.pointerInside { state.pointerInside = true }
                    if !state.pointerOnEdge { state.pointerOnEdge = true }
                    return
                }
                point(place(at))
                let inside = state.pointed != nil || onEdge(at)
                if state.pointerInside != inside { state.pointerInside = inside }
            }
            .allowsHitTesting(state.coming == nil)
            .accessibilityHidden(true)
            .frame(width: width, alignment: .leading)
            .offset(x: ends.lowerBound, y: -above)
            // In place at once: the pointer is measured against it.
            .transaction { $0.animation = nil }
            .frame(width: width, height: height, alignment: .top)
            .overlay(alignment: .top) { accessibleCards }
    }

    // The cards behind, for those who don't use the pointer.
    private var accessibleCards: some View {
        ForEach(fan.dropLast()) { provider in
            Color.clear.frame(width: width, height: StackFront.edge * scale)
                .allowsHitTesting(false)
                .accessibilityElement()
                .accessibilityLabel(tr("Bring %@ to the front", provider.cardTitle))
                .accessibilityAddTraits(.isButton)
                .accessibilityAction { bringForward(provider.id) }
        }
    }

    // What takes the clicks on a fan: when it is open the part of each card
    // that shows, at rest the edges above the card in front.
    private var slots: some View {
        ZStack(alignment: .top) {
            if !state.open {
                Color.clear.frame(width: width, height: StackFront.peek * scale + 4)
                    .contentShape(Rectangle())
                    .onTapGesture { unfold() }
                    .offset(y: -StackFront.peek * scale - 4)
                    .accessibilityHidden(true)
            }
            ForEach(Array(fan.enumerated()), id: \.element.id) { place, provider in
                let top = max(0, CGFloat(place) * reveal - state.scrolled)
                let bottom = place == fan.count - 1 ? height : min(height, CGFloat(place + 1) * reveal - state.scrolled)
                if state.open || place < fan.count - 1 {
                    Color.clear
                        .frame(width: width, height: max(0, bottom - top))
                        .contentShape(Rectangle())
                        .onTapGesture { bringForward(provider.id) }
                        .offset(y: top)
                        .allowsHitTesting(state.open && state.coming == nil)
                        .accessibilityHidden(true)
                }
            }
            accessibleCards
        }
    }

    private func layHand() {
        let room = state.room, mirrored = layoutDirection == .rightToLeft
        let before = mirrored ? room.right : room.left
        state.hand = HandLayout(behind: fan.count - 1, scale: scale, before: before + beside, after: mirrored ? room.left : room.right)
        let out = motion == .draw && -min(state.hand.ends.lowerBound, state.hand.drawn) > before + cardLiftRoom
        if spills != out { spills = out }
    }

    private func unfold() {
        guard !state.open, state.coming == nil else { return }
        layHand()
        // The row has no more room than this below it.
        let most = HandLayout.headroom * scale
        state.drop = motion == .draw ? max(0, min(most, most + 4 - state.room.above)) : 0
        state.movements += 1
        state.lively = true
        withAnimation(reduceMotion ? nil : .spring(response: 0.36, dampingFraction: 0.84)) { state.open = true }
    }

    private func fold() {
        guard state.open, !state.bringing else { return }
        state.pointed = nil
        withAnimation(reduceMotion ? nil : .spring(response: 0.36, dampingFraction: 0.86)) {
            state.open = false
            state.scrolled = 0
        }
        rest()
    }

    private func rest() {
        state.movements += 1
        let movement = state.movements
        Task {
            try? await Task.sleep(for: .milliseconds(reduceMotion ? 0 : 420))
            // Opened and closed again meanwhile, it is still moving.
            if !state.open, state.movements == movement { state.lively = false }
        }
    }

    private func bringForward(_ id: String) {
        guard !state.bringing else { return }
        guard id != fan.last?.id else { fold(); return }
        guard !reduceMotion else {
            (state.pointed, state.open, state.scrolled) = (nil, false, 0)
            bring(id)
            rest()
            return
        }
        state.bringing = true
        state.movements += 1
        if motion == .draw { drawOut(id); return }
        Task {
            if !state.open {
                // Asked for without the pointer.
                unfold()
                let movement = state.movements
                try? await Task.sleep(for: .milliseconds(260))
                // Off the screen by now: only the choice is left to keep.
                guard state.movements == movement else { bring(id); return }
            }
            let movement = state.movements
            state.pointed = nil
            withAnimation(.spring(response: 0.34, dampingFraction: 0.92)) { state.coming = id }
            // By now nothing lies over it, so it can go in front unseen.
            try? await Task.sleep(for: .milliseconds(230))
            guard state.movements == movement else { bring(id); return }
            withAnimation(.spring(response: 0.4, dampingFraction: 0.82)) {
                bring(id)
                (state.coming, state.open, state.scrolled) = (nil, false, 0)
            }
            state.bringing = false
            rest()
        }
    }

    // Out of the hand to the side, and on top of the others.
    private func drawOut(_ id: String) {
        // Asked for without the pointer, the hand isn't open.
        if !state.open { layHand() }
        state.lively = true
        let movement = state.movements
        Task {
            guard state.movements == movement else { bring(id); return }
            withAnimation(.spring(response: 0.346, dampingFraction: 0.83)) {
                (state.pointed, state.coming, state.open, state.scrolled) = (nil, id, false, 0)
            }
            // By now it is clear of the card in front, so it can go over that
            // card without cutting through it.
            try? await Task.sleep(for: .milliseconds(210))
            guard state.movements == movement else { bring(id); return }
            withAnimation(.spring(response: 0.4, dampingFraction: 0.74)) {
                bring(id)
                state.coming = nil
            }
            state.bringing = false
            rest()
        }
    }
}

// Scrolls an open stack: two fingers, or a wheel, with Command or Control held
// or without. The row and the page under it stay still meanwhile.
@MainActor
final class FanScroll: ObservableObject {
    // The open stack that takes the gestures now: those up and down, and a
    // hand those sideways as well.
    private(set) static weak var active: FanScroll?
    var sideways = false
    var mirrored = false
    // Whether the pointer is on the stack. Anywhere else a gesture is the
    // page's, or another window's.
    var holds: () -> Bool = { false }
    var apply: ((CGFloat) -> Void)?
    private var monitor: Any?

    static func takes(_ event: NSEvent) -> Bool {
        guard let active, active.holds() else { return false }
        return active.sideways || abs(event.scrollingDeltaY) >= abs(event.scrollingDeltaX)
    }

    func start() {
        guard monitor == nil else { return }
        Self.active = self
        monitor = NSEvent.addLocalMonitorForEvents(matching: .scrollWheel) { [weak self] event in
            guard let self, Self.active === self, Self.takes(event) else { return event }
            let along = abs(event.scrollingDeltaX) > abs(event.scrollingDeltaY)
            let delta = along ? (self.mirrored ? -event.scrollingDeltaX : event.scrollingDeltaX) : event.scrollingDeltaY
            // A wheel counts in lines.
            self.apply?(delta * (event.hasPreciseScrollingDeltas ? 1 : 14))
            return nil
        }
    }

    func stop() {
        if let monitor { NSEvent.removeMonitor(monitor) }
        monitor = nil
        if Self.active === self { Self.active = nil }
    }
}
