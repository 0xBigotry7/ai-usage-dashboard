import AppKit
import SwiftUI

// A row of cards that slides sideways when there are more than fit: the row,
// the scroll gestures that move it, and the arrows that step it.

// Width of `cards` cards side by side, gaps included, at this card size.
func railWidth(cards: Int, scale: CGFloat) -> CGFloat {
    (CGFloat(cards) * gaugeCardWidth + CGFloat(max(0, cards - 1)) * gaugeCardSpacing) * scale
}

// Avoid a clipped last plan when the whole row fits at a supported size.
// Preserve the original layout and scroll controls in genuinely narrow windows.
func fittedRailScale(cards: Int, available: CGFloat) -> CGFloat {
    guard cards > 1, available.isFinite, available > 0 else { return 1 }
    // If the whole group cannot fit, show one more complete card when possible.
    // Leave the natural width alone if doing so gains no additional plan.
    let step = gaugeCardWidth + gaugeCardSpacing
    let full = floor((available + gaugeCardSpacing) / step)
    let fit = min(CGFloat(cards), floor((available / CardSize.medium.scale + gaugeCardSpacing) / step))
    guard fit > full, fit >= 2 else { return 1 }
    let ideal = fit * step - gaugeCardSpacing
    return max(CardSize.medium.scale, min(1, (available - 0.5) / ideal))
}

// The part of a row of cards that shows, for the cards in it to measure from.
let cardRailSpace = "card-rail"

// Where a sliding row comes to rest: with a card at its leading edge, or at
// either end.
func railRest(_ offset: CGFloat, step: CGFloat, limit: CGFloat) -> CGFloat {
    guard limit > 0, step > 0 else { return 0 }
    let near = (offset / step).rounded() * step
    // The end is a place to rest too, and seldom a whole number of cards.
    return abs(limit - offset) < abs(near - offset) ? limit : max(0, min(limit, near))
}

// How much of the rail's edge fades towards the cards past it. An edge that
// cuts through a card fades the full width. Where a card ends at the edge only
// the room outside it fades: the card shows in full, and fading its last
// points made it dimmer than its neighbours. `place` is where the edge falls
// along the row.
func railFadeWidth(edgeAt place: CGFloat, card: CGFloat, step: CGFloat, leading: Bool) -> CGFloat {
    guard step > 0 else { return railFade }
    let into = place.truncatingRemainder(dividingBy: step)
    if into > 1, into < card - 1 { return railFade }
    let clear = leading ? (into <= 1 ? 0 : step - into) : (into <= 1 ? step - card : into - card)
    return min(railFade, cardLiftRoom + max(0, clear))
}

private let railFade: CGFloat = 36

// Cards in one row. More cards than fit don't wrap onto a second row: the
// row slides instead, by dragging it, by a scroll gesture, or by its owner's
// arrows, and comes to rest with a whole card at its edge.
struct CardRail<Content: View>: View {
    let count: Int
    var scale: CGFloat = 1
    // Room above the row, past the usual margin, for a card that rises out
    // of a stack.
    var headroom: CGFloat = 0
    // And below it, for one that makes way downwards.
    var footroom: CGFloat = 0
    // The stack that is open, which needs the pointer in that room too:
    // nothing in the row gets any outside the row's own shape.
    var moving: Binding<String?> = .constant(nil)
    // Room before the row's leading end for an open stack that lies past it.
    var beside: CGFloat = 0
    // Leaves scrolling up and down to the page the row is on.
    var sidewaysOnly = false
    @Binding var offset: CGFloat
    @Binding var maxOffset: CGFloat
    @ViewBuilder var content: () -> Content
    @State private var dragOrigin: CGFloat?
    @StateObject private var scroll = RailScroll()
    @Environment(\.layoutDirection) private var layoutDirection
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var contentWidth: CGFloat { railWidth(cards: count, scale: scale) }
    private var step: CGFloat { (gaugeCardWidth + gaugeCardSpacing) * scale }

    // How far a drag goes along the row, which is to the left in a
    // right-to-left one.
    private func along(_ translation: CGSize) -> CGFloat {
        layoutDirection == .rightToLeft ? -translation.width : translation.width
    }

    private func rest(at place: CGFloat, limit: CGFloat) {
        withAnimation(reduceMotion ? nil : .spring(response: 0.36, dampingFraction: 0.86)) { offset = railRest(place, step: step, limit: limit) }
    }

    var body: some View {
        GeometryReader { proxy in
            let limit = max(0, contentWidth - proxy.size.width)
            let shown = min(offset, limit)
            let card = gaugeCardWidth * scale
            // The row is cut a little outside its bounds, so that a raised or
            // held card keeps its edges.
            HStack(spacing: gaugeCardSpacing * scale) { content() }
                .padding(cardLiftRoom)
                .offset(x: -min(offset, limit))
                .frame(width: proxy.size.width + 2 * cardLiftRoom, alignment: .leading)
                .coordinateSpace(.named(cardRailSpace))
                .mask {
                    RailEdges(before: offset > 2 && beside == 0, after: offset < limit - 2,
                              beforeWidth: railFadeWidth(edgeAt: shown, card: card, step: step, leading: true),
                              afterWidth: railFadeWidth(edgeAt: shown + proxy.size.width, card: card, step: step, leading: false))
                        .padding(.top, -headroom)
                        .padding(.bottom, -footroom)
                        .padding(.leading, -beside)
                }
                .background(NoWindowDrag())
                .modifier(RailReach(moving: moving, above: headroom, below: footroom, beside: beside))
                .gesture(
                    DragGesture(minimumDistance: 8)
                        .onChanged { value in
                            if dragOrigin == nil { dragOrigin = min(offset, limit) }
                            offset = max(0, min(limit, (dragOrigin ?? 0) - along(value.translation)))
                        }
                        .onEnded { value in
                            rest(at: max(0, min(limit, (dragOrigin ?? offset) - along(value.predictedEndTranslation))), limit: limit)
                            dragOrigin = nil
                        }
                )
                .padding(-cardLiftRoom)
                .onHover { scroll.hovering = $0 }
                .onAppear {
                    maxOffset = limit
                    scroll.sidewaysOnly = sidewaysOnly
                    scroll.mirrored = layoutDirection == .rightToLeft
                    scroll.apply = { delta in offset = max(0, min(maxOffset, offset - delta)) }
                    scroll.start()
                }
                // Made again for each size: it keeps the step it was made with.
                .onChange(of: scale, initial: true) { scroll.settle = { rest(at: offset, limit: maxOffset) } }
                .onChange(of: layoutDirection) { _, direction in scroll.mirrored = direction == .rightToLeft }
                .onChange(of: limit) { _, updated in
                    maxOffset = updated
                    offset = min(offset, updated)
                }
        }
        .frame(height: gaugeCardHeight * scale)
        .onDisappear { scroll.stop() }
    }
}

// Apart from the row, so that an opening stack doesn't build every card anew.
private struct RailReach: ViewModifier {
    @Binding var moving: String?
    let above: CGFloat
    let below: CGFloat
    let beside: CGFloat

    func body(content: Content) -> some View {
        content.contentShape(StackReach(above: moving == nil ? 0 : above, below: moving == nil ? 0 : below, beside: moving == nil ? 0 : beside))
    }
}

// What a rail shows: all of it, fading out towards a side with more cards
// past it. The cards themselves fade, so it works on black and on glass.
private struct RailEdges: View {
    let before: Bool
    let after: Bool
    let beforeWidth: CGFloat
    let afterWidth: CGFloat
    @Environment(\.layoutDirection) private var direction

    var body: some View {
        // The row is mirrored right to left, but a gradient's points are not:
        // `.leading` is the left there too.
        let leftToRight = direction == .leftToRight
        HStack(spacing: 0) {
            fade(on: before, from: leftToRight ? .leading : .trailing, width: beforeWidth)
            Color.black
            fade(on: after, from: leftToRight ? .trailing : .leading, width: afterWidth)
        }
        .animation(.easeOut(duration: 0.18), value: before)
        .animation(.easeOut(duration: 0.18), value: after)
    }

    private func fade(on: Bool, from edge: UnitPoint, width: CGFloat) -> some View {
        ZStack {
            LinearGradient(colors: [.clear, .black], startPoint: edge, endPoint: edge == .leading ? .trailing : .leading)
            Color.black.opacity(on ? 0 : 1)
        }
        .frame(width: width)
    }
}

// The arrows that step a rail, drawn where its owner has room for them.
struct RailArrows: View {
    @Binding var offset: CGFloat
    let maxOffset: CGFloat
    var scale: CGFloat = 1
    @State private var pointed: CGFloat?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        if maxOffset > 0 {
            HStack(spacing: 2) {
                arrow("chevron.backward", enabled: offset > 2, step: -1)
                arrow("chevron.forward", enabled: offset < maxOffset - 2, step: 1)
            }
        }
    }

    private func arrow(_ symbol: String, enabled: Bool, step: CGFloat) -> some View {
        let hovered = enabled && pointed == step
        return Button {
            withAnimation(reduceMotion ? nil : .easeOut(duration: 0.22)) {
                offset = max(0, min(maxOffset, offset + step * 2 * (gaugeCardWidth + gaugeCardSpacing) * scale))
            }
        } label: {
            Image(systemName: symbol)
                .font(.system(size: 11, weight: .semibold))
                .frame(width: 22, height: 22)
                .background(RoundedRectangle(cornerRadius: 6, style: .continuous).fill(Color.primary.opacity(hovered ? 0.08 : 0)))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .foregroundStyle(enabled ? Color.primary : Color.secondary.opacity(0.4))
        .disabled(!enabled)
        .onHover { inside in
            if inside { pointed = step } else if pointed == step { pointed = nil }
        }
        .accessibilityLabel(tr(step < 0 ? "Earlier cards" : "More cards"))
    }
}

// Scroll gestures over a view that has no scroll view of its own: a row of
// cards that slides, a number that is stepped.
@MainActor
final class RailScroll: ObservableObject {
    var hovering = false
    // Leaves gestures that go up or down to the page around the view.
    var sidewaysOnly = false
    // A right-to-left row slides the other way.
    var mirrored = false
    var apply: ((CGFloat) -> Void)?
    // The gesture is over, and so is what it still glided on.
    var settle: (() -> Void)?
    private var monitor: Any?
    // Which way the gesture under way went first. It keeps to that way: a
    // finger wanders, and the page must not move under a sliding row.
    private var sideways: Bool?
    private var settling: Task<Void, Never>?

    func start() {
        guard monitor == nil else { return }
        monitor = NSEvent.addLocalMonitorForEvents(matching: .scrollWheel) { [weak self] event in
            guard let self, self.hovering, let apply = self.apply, !FanScroll.takes(event) else { return event }
            let (x, y) = (self.mirrored ? -event.scrollingDeltaX : event.scrollingDeltaX, event.scrollingDeltaY)
            if event.phase == .mayBegin || event.phase == .began || (event.phase.isEmpty && event.momentumPhase.isEmpty) {
                self.sideways = nil
                self.settling?.cancel()
            }
            if self.sideways == nil, x != 0 || y != 0 { self.sideways = abs(x) > abs(y) }
            if self.sidewaysOnly, self.sideways != true { return event }
            let delta = self.sidewaysOnly || abs(x) > abs(y) ? x : y
            if delta != 0 { apply(delta) }
            self.settleIfOver(event)
            return self.sidewaysOnly || delta != 0 ? nil : event
        }
    }

    // Lifting the fingers ends the gesture, unless it glides on: then the end
    // of the glide does. A wheel has no such phases and stops where it stops.
    private func settleIfOver(_ event: NSEvent) {
        if event.momentumPhase == .began { settling?.cancel() }
        guard event.phase == .ended || event.momentumPhase == .ended else { return }
        let wait: Duration = event.momentumPhase == .ended ? .zero : .milliseconds(60)
        settling?.cancel()
        settling = Task { [weak self] in
            try? await Task.sleep(for: wait)
            if !Task.isCancelled { self?.settle?() }
        }
    }

    func stop() {
        if let monitor { NSEvent.removeMonitor(monitor) }
        monitor = nil
        settling?.cancel()
    }
}
