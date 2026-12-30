import SwiftUI

// One source's accounts share a single place in the row: one card in front,
// the others behind it with their top edge showing. The pointer on the card
// in front changes nothing. On the edge of one behind, that card shows whose
// it is, and a click brings it to the front, in one of the two ways below.
// Which account is in front is kept per source.

// The two ways a click changes cards.
enum StackMotion {
    // The card behind comes up out of the stack, and a click draws it out to
    // the side and lays it on top. Takes room above and beside the stack.
    case draw
    // The card in front slides down as if into a pocket, off the one behind,
    // and a click sends it all the way in. Nothing leaves the stack's place,
    // so this suits a row with no room around it.
    case pocket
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

// Default to one stack per source. A user who puts a different provider
// between two accounts gets separate stacks. Walk the *saved* slots so
// disappearing cards don't change which neighbours belong together.
func cardStacks(_ providers: [UsageProvider], order stored: String = "") -> [CardStackGroup] {
    var slot: [String: String] = [:]
    var seen = Set<String>()
    var previous: String?
    var group = ""
    let saved = KeptOrder.decode(stored)
    for id in saved where slot[id] == nil {
        let source = accountBaseID(id)
        if source != previous {
            group = seen.insert(source).inserted ? source : "split/\(id)"
            previous = source
        }
        slot[id] = group
    }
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
    let result = KeptOrder.encode(KeptOrder.merging(ids, into: KeptOrder.decode(stored)))
    let before = cardStacks(providers, order: stored)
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
// have no card under the source's own id.
func keptOrder(ofStacks order: [String], in groups: [CardStackGroup], stored: String) -> String {
    let cards = order.flatMap { id in groups.first { $0.id == id }?.cards.map(\.id) ?? [] }
    return KeptOrder.encode(KeptOrder.merging(cards, into: KeptOrder.decode(stored)))
}

// Which card of a stack is in front, and the measures of one at rest.
enum StackFront {
    static func key(_ source: String) -> String { "cards.front.\(source)" }

    // How much of a card behind shows, how much of it has to show for its
    // name to be read, and the room a stack at rest takes above its place,
    // with the pointer's lift counted in; at card size 1.
    static let peek: CGFloat = 10
    static let reveal: CGFloat = 48
    static let headroom: CGFloat = 18

    // The card in front: the one last brought there, while it still exists.
    static func card(in group: CardStackGroup, chosen: String?) -> UsageProvider? {
        group.cards.first { $0.id == chosen } ?? group.cards.first
    }

    static func card(in group: CardStackGroup, defaults: UserDefaults = .standard) -> UsageProvider? {
        card(in: group, chosen: defaults.string(forKey: key(group.id)))
    }
}

// How a card of a stack lies, measured from the place of the card in front.
private struct StackPose: Equatable {
    var x: CGFloat = 0
    var y: CGFloat = 0
    // In degrees, about the middle of the top edge.
    var tilt: Double = 0
    var size: CGFloat = 1
    var shadow: Double = 0
}

private extension View {
    func posed(_ pose: StackPose) -> some View {
        scaleEffect(pose.size, anchor: .top)
            .rotationEffect(.degrees(pose.tilt), anchor: .top)
            .offset(x: pose.x, y: pose.y)
    }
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
        case .pocket:
            return UnevenRoundedRectangle(bottomLeadingRadius: corner, bottomTrailingRadius: corner, style: .continuous)
                .path(in: CGRect(x: rect.minX, y: rect.minY - rect.height, width: rect.width, height: 2 * rect.height))
        }
    }
}

// Draws one stack and plays the change of cards. It knows nothing of what is on a
// card; the row passes that in.
struct CardStack<Card: View>: View {
    let group: CardStackGroup
    let motion: StackMotion
    var scale: CGFloat = 1
    // The stack with a card on the move, shared by the stacks of one row, so
    // that it is drawn over its neighbours.
    @Binding var moving: String?
    @ViewBuilder let card: (UsageProvider) -> Card

    // The two halves of a change of cards. First the two come clear of each
    // other: the new one goes out to the side, or the old one into the pocket.
    // Then the new one is in front, and the other settles behind it.
    private enum Change: Equatable {
        case parting(new: String)
        case settling(old: String)
    }

    @AppStorage private var storedFront: String
    // The card brought to the front here. The stored choice follows it, but
    // not within the animation.
    @State private var broughtFront: String?
    @State private var pointedEdge: String?
    @State private var raised: String?
    @State private var change: Change?
    // Which side a card is drawn out on, 1 for the right: towards the middle
    // of the row, where there is always room for it.
    @State private var side: CGFloat = 1
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.markPlaying) private var playing
    @Environment(\.panelSurface) private var surface
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.layoutDirection) private var layoutDirection

    init(group: CardStackGroup, motion: StackMotion, scale: CGFloat = 1, moving: Binding<String?>,
         @ViewBuilder card: @escaping (UsageProvider) -> Card) {
        self.group = group
        self.motion = motion
        self.scale = scale
        _moving = moving
        self.card = card
        _storedFront = AppStorage(wrappedValue: "", StackFront.key(group.id))
    }

    private var front: UsageProvider? { StackFront.card(in: group, chosen: broughtFront ?? storedFront) }
    private var width: CGFloat { gaugeCardWidth * scale }
    private var height: CGFloat { gaugeCardHeight * scale }
    private var shape: RoundedRectangle { RoundedRectangle(cornerRadius: 14 * scale, style: .continuous) }

    // The card behind that shows more than its edge.
    private var shown: String? {
        if case .parting(let new) = change { return new }
        return raised
    }

    // How far into the pocket the card in front is.
    private var sunk: CGFloat {
        guard motion == .pocket, shown != nil else { return 0 }
        return change == nil ? StackFront.reveal * scale : height + 24 * scale
    }

    var body: some View {
        if group.cards.count == 1, let only = group.cards.first {
            card(only)
        } else if let front {
            let behind = group.cards.filter { $0.id != front.id }
            ZStack(alignment: .top) {
                // One list, front and behind alike: a card changes places
                // without becoming a different view.
                ForEach(group.cards) { provider in
                    let depth = (behind.firstIndex { $0.id == provider.id } ?? -1) + 1
                    layer(provider, depth: depth, of: behind.count)
                        .zIndex(Double(-depth))
                }
                ForEach(Array(behind.enumerated()), id: \.element.id) { index, provider in
                    edge(provider, depth: index + 1, of: behind.count).zIndex(1)
                }
            }
            .frame(width: width, height: height, alignment: .top)
            .onGeometryChange(for: CGFloat.self) { proxy in
                guard let row = proxy.bounds(of: .named(cardRailSpace)) else { return 1 }
                return row.midX < proxy.size.width / 2 ? -1 : 1
            } action: { side = $0 }
            // A pointer crossing the edge on its way elsewhere raises nothing. In
            // the notch panel it always comes in from above, across the edges.
            .task(id: pointedEdge) {
                if pointedEdge != nil { try? await Task.sleep(for: .milliseconds(motion == .pocket ? 120 : 60)) }
                guard !Task.isCancelled, change == nil else { return }
                withAnimation(reduceMotion ? nil : .spring(response: 0.35, dampingFraction: 0.76)) { raised = pointedEdge }
            }
            .onChange(of: storedFront) { _, stored in
                if stored != broughtFront { broughtFront = nil }
            }
            .onChange(of: raised != nil || change != nil) { _, busy in
                if busy { moving = group.id } else if moving == group.id { moving = nil }
            }
            .onDisappear { if moving == group.id { moving = nil } }
        }
    }

    private func pose(_ provider: UsageProvider, depth: Int, of count: Int) -> StackPose {
        let isFront = depth == 0
        // Offsets go the way the row reads; `side` and a tilt do not.
        let along = layoutDirection == .rightToLeft ? -side : side
        switch motion {
        case .draw:
            if case .parting(let new) = change {
                if provider.id == new { return StackPose(x: along * width * 0.9, y: -26 * scale, tilt: side * 7, shadow: 0.5) }
                if isFront { return StackPose(x: -along * width * 0.07, tilt: -side * 1.2) }
            }
            if !isFront, raised == provider.id { return StackPose(y: -StackFront.reveal * scale, tilt: -side * 1.6, size: 0.97) }
        case .pocket:
            if isFront { return StackPose(y: sunk) }
            if shown == provider.id { return StackPose() }
            // Out of sight behind the new card, to come up from there.
            if change == .settling(old: provider.id) { return StackPose(y: 14 * scale, size: 0.95) }
        }
        if isFront { return StackPose() }
        return StackPose(y: -StackFront.peek * scale * CGFloat(depth) / CGFloat(count), size: 1 - 0.05 * CGFloat(depth))
    }

    private func part(_ provider: UsageProvider, isFront: Bool) -> StackCut.Part {
        switch motion {
        case .draw: isFront || change != nil ? .whole : .uncovered
        case .pocket: isFront ? .pocket : .uncovered
        }
    }

    // Glass shows what is under it, so a card behind is cut away where the
    // card in front lies, and the cut goes down with that card. While one is
    // drawn out to the side they all have a solid back instead: the cut could
    // not follow two cards at once.
    private func layer(_ provider: UsageProvider, depth: Int, of count: Int) -> some View {
        let isFront = depth == 0
        let covered = !isFront && shown != provider.id
        let solid = motion == .draw ? !isFront || change != nil : covered
        return card(provider)
            .environment(\.markPlaying, isFront ? raised == nil && playing : raised == provider.id)
            .background {
                // There at once, but gone slowly: the change back to glass
                // is the one that would be seen.
                shape.fill(back).opacity(solid ? 1 : 0)
                    .animation(solid ? nil : .easeOut(duration: 0.25), value: solid)
            }
            .overlay(shape.fill(Color.black.opacity(covered ? (colorScheme == .dark ? 0.28 : 0.1) : 0)).allowsHitTesting(false))
            .shadow(color: .black.opacity(pose(provider, depth: depth, of: count).shadow), radius: 14 * scale, y: 8 * scale)
            .posed(pose(provider, depth: depth, of: count))
            .mask {
                // Moved the same way as the card in front, not redrawn at
                // each step, or it would trail that card by a frame.
                StackCut(corner: 14 * scale, part: part(provider, isFront: isFront))
                    .fill(style: FillStyle(eoFill: true))
                    .offset(y: shown == provider.id ? sunk : 0)
                    .transaction { if motion == .draw { $0.animation = nil } }
            }
            .transaction { if motion == .pocket, change == .settling(old: provider.id) { $0.animation = nil } }
            .allowsHitTesting(isFront && change == nil)
            .accessibilityHidden(!isFront)
    }

    // What the solid back of a moving card looks like: close to the panel the
    // cards lie on.
    private var back: Color {
        if surface == .black { return .black }
        return colorScheme == .dark ? Color(red: 0.247, green: 0.243, blue: 0.264) : Color(white: 0.93)
    }

    // The part of a card behind that shows: the only part that takes the
    // pointer. It reaches a little higher than the card, whose edge is thin.
    private func edge(_ provider: UsageProvider, depth: Int, of count: Int) -> some View {
        let step = StackFront.peek * scale / CGFloat(count)
        var top = step * CGFloat(depth) + (depth == count ? 4 : 0)
        var bottom = step * CGFloat(depth - 1)
        if raised == provider.id {
            switch motion {
            case .draw: (top, bottom) = (StackFront.reveal * scale, 0)
            case .pocket: bottom = -StackFront.reveal * scale
            }
        }
        let label = tr("Bring %@ to the front", provider.cardTitle)
        return Color.clear
            .frame(width: width * 0.96, height: max(0, top - bottom))
            .contentShape(Rectangle())
            .onTapGesture { bringForward(provider.id) }
            .onHover { inside in
                if inside { pointedEdge = provider.id } else if pointedEdge == provider.id { pointedEdge = nil }
            }
            .help(label)
            .offset(y: -top)
            .allowsHitTesting(change == nil)
            .accessibilityElement()
            .accessibilityLabel(label)
            .accessibilityAddTraits(.isButton)
            .accessibilityAction { bringForward(provider.id) }
    }

    private func bringForward(_ id: String) {
        guard change == nil, let old = front?.id, id != old else { return }
        // Its edge is gone with this, without the pointer leaving it.
        pointedEdge = nil
        guard !reduceMotion else {
            broughtFront = id
            raised = nil
            storedFront = id
            return
        }
        Task {
            switch motion {
            case .draw:
                withAnimation(.spring(response: 0.346, dampingFraction: 0.83)) { change = .parting(new: id); raised = nil }
                // By now it is clear of the card in front, so it can go over
                // that card without cutting through it.
                try? await Task.sleep(for: .milliseconds(190))
                withAnimation(.spring(response: 0.4, dampingFraction: 0.74)) { change = .settling(old: old); broughtFront = id }
                storedFront = id
                try? await Task.sleep(for: .milliseconds(420))
                change = nil
            case .pocket:
                withAnimation(.spring(response: 0.42, dampingFraction: 0.9)) { change = .parting(new: id); raised = nil }
                // By now the old card is all the way in, so it can go behind
                // the new one unseen.
                try? await Task.sleep(for: .milliseconds(270))
                withAnimation(.easeOut(duration: 0.2)) { change = .settling(old: old); broughtFront = id }
                storedFront = id
                try? await Task.sleep(for: .milliseconds(30))
                withAnimation(.spring(response: 0.36, dampingFraction: 0.8)) { change = nil }
            }
        }
    }
}
