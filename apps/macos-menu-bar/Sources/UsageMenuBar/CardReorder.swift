import AppKit
import OSLog
import SwiftUI

// Drag-to-reorder for the plan cards and for the lines of a list, plus the
// layout that wraps cards into rows. The order math (where a dragged item
// lands, who steps aside) lives in GaugeModel.swift so it can be unit tested.

private let dragLog = Logger(subsystem: "dev.aiusage.dashboard.menubar", category: "drag")

// Where the pointer was when a card was picked up, in screen points.
@MainActor
final class Pickup {
    var anchor = CGPoint.zero
    // Set for right-to-left layouts. The screen doesn't flip, but the row of
    // cards does, so "one card further along" is to the left.
    var mirrored = false
    // Whether a card is held now, and when the last one was let go. The
    // press that held a card ends in a click as well, which must not count.
    var holding = false
    var releasedAt = Date.distantPast

    var justHeld: Bool { holding || Date.now.timeIntervalSince(releasedAt) < 0.3 }

    func release() {
        holding = false
        releasedAt = .now
    }

    // How far the pointer has gone since, in the layout's own terms: y runs
    // down the screen, x runs the way the row reads.
    var shift: CGSize {
        let at = NSEvent.mouseLocation
        let across = at.x - anchor.x
        return CGSize(width: mirrored ? -across : across, height: anchor.y - at.y)
    }
}

// Hold still, then drag: the gesture that picks up a card. A hand that
// drifts a little while it holds still is still holding; moving further
// before the hold is up leaves the press to what lies under it, such as a
// line's own drag. The card follows the pointer itself, measured from where
// it was picked up: the drag that follows the hold only starts with the
// first movement, and would leave the card that far behind.
//
// It runs alongside the card's other gestures rather than ahead of them. Ahead
// of them, it kept every press for itself until the hold failed, so a quick
// click never reached the buttons on the card, such as the dots that switch
// its dial.
@MainActor
func holdThenDrag(_ shift: GestureState<CGSize?>, from pickup: Pickup,
                  dropped: @escaping (CGSize) -> Void) -> some Gesture {
    LongPressGesture(minimumDuration: 0.3, maximumDistance: 6)
        .sequenced(before: DragGesture(minimumDistance: 0))
        .updating(shift) { value, shift, _ in
            guard case .second(true, _) = value else { return }
            if shift == nil {
                pickup.anchor = NSEvent.mouseLocation
                pickup.holding = true
                shift = .zero
            } else {
                shift = pickup.shift
            }
        }
        .onEnded { value in
            pickup.release()
            if case .second(true, _) = value { dropped(pickup.shift) }
        }
}

// How far a card stands out from the others: a little where the pointer
// rests on it, as much as the settings allow, and most while it is held. The
// rim shows on a black panel too, where a shadow would not.
struct CardLook: Equatable {
    var scale: CGFloat = 1
    var rise: CGFloat = 0
    var rim: Double = 0
    // The light where the pointer is, and the glint on the edge nearest it.
    var sheen: Double = 0
    var glint: Double = 0
    var shadow: Double = 0

    static let flat = CardLook()
    static let held = CardLook(scale: 1.05, rim: 0.5, shadow: 0.45)

    // How far a card comes up under the pointer, per the "Hover lift" setting.
    static func pointed(_ lift: HoverLift) -> CardLook {
        switch lift {
        case .off: flat
        case .light: CardLook(scale: 1.012, rise: 2, rim: 0.22, shadow: 0.35)
        case .medium: CardLook(scale: 1.022, rise: 3, rim: 0.34, sheen: 0.21, shadow: 0.5)
        case .strong: CardLook(scale: 1.03, rise: 4, rim: 0.34, sheen: 0.3, glint: 0.85, shadow: 0.5)
        }
    }
}

// Click a card to open it; hold it, then drag it to the place of another.
// The click goes on first: attached after the hold, it is never seen. The
// hold comes before the card's own lines, which take a drag that starts at
// once, so a card can be picked up anywhere on it.
struct CardMove: ViewModifier {
    let id: String
    let order: [String]
    var scale: CGFloat = 1
    // How many cards a row holds where the cards wrap; nil for a single row.
    var columns: Int?
    // The card the pointer rests on, shared by the cards of one panel.
    @Binding var pointed: String?
    // The card being dragged, shared the same way, so the others make room.
    @Binding var landing: Landing?
    let open: () -> Void
    let commit: ([String]) -> Void
    @GestureState private var shift: CGSize?
    @State private var pickup = Pickup()
    @State private var pointer = CardPointer()
    @AppStorage(HoverLift.preferenceKey) private var liftSetting = HoverLift.standard.rawValue
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.layoutDirection) private var layoutDirection

    private var step: CGSize {
        CGSize(width: (gaugeCardWidth + gaugeCardSpacing) * scale, height: (gaugeCardHeight + gaugeCardSpacing) * scale)
    }

    // Which slot the card would drop into after moving this far, snapped to
    // the nearest whole card and clamped to the ends of the row.
    private func landingPlace(_ translation: CGSize) -> Int? {
        guard let from = order.firstIndex(of: id) else { return nil }
        let across = Int((translation.width / step.width).rounded())
        let down = Int((translation.height / step.height).rounded())
        return max(0, min(order.count - 1, from + across + down * (columns ?? 0)))
    }

    // How far a card at one place is drawn from its own, to stand at another.
    private func distance(from index: Int, to place: Int) -> CGSize {
        guard let columns else { return CGSize(width: CGFloat(place - index) * step.width, height: 0) }
        return CGSize(width: CGFloat(place % columns - index % columns) * step.width,
                      height: CGFloat(place / columns - index / columns) * step.height)
    }

    func body(content: Content) -> some View {
        let lift = HoverLift(rawValue: liftSetting) ?? .standard
        let index = order.firstIndex(of: id) ?? 0
        let room = distance(from: index, to: makingRoom(index, for: landing, in: order))
        let drawnAt = shift.map { CGSize(width: $0.width, height: columns == nil ? 0 : $0.height) } ?? room
        let look = shift != nil ? CardLook.held : pointed == id ? CardLook.pointed(lift) : .flat
        let dimmed = lift == .strong && shift == nil && pointed != nil && pointed != id
        let shape = RoundedRectangle(cornerRadius: 14 * scale, style: .continuous)
        content
            // The light goes on the card's plate, under what the card shows.
            .environment(\.cardLight, CardLight(strength: look.sheen, edge: look.glint, follows: !reduceMotion, pointer: pointer))
            .environment(\.markPlaying, pointed == id && shift == nil)
            .environment(\.cardHeld, shift != nil)
            .onTapGesture { if !pickup.justHeld { open() } }
            .overlay {
                shape.strokeBorder(colorScheme == .dark ? Color.white.opacity(look.rim) : Color.black.opacity(look.rim * 0.4),
                                   lineWidth: shift == nil ? 1 : 1.5)
                    .allowsHitTesting(false)
            }
            .onContinuousHover { phase in
                switch phase {
                case .active(let at):
                    pointer.spot = UnitPoint(x: at.x / (gaugeCardWidth * scale), y: at.y / (gaugeCardHeight * scale))
                case .ended:
                    pointer.spot = nil
                }
            }
            .scaleEffect(reduceMotion && shift == nil ? 1 : look.scale)
            .shadow(color: .black.opacity(look.shadow), radius: 16, y: 7)
            .offset(x: drawnAt.width, y: drawnAt.height - (reduceMotion ? 0 : look.rise * scale))
            .opacity(dimmed ? 0.62 : 1)
            .saturation(dimmed ? 0.75 : 1)
            .zIndex(shift != nil ? 2 : pointed == id ? 1 : 0)
            .animation(.easeOut(duration: 0.18), value: look)
            .animation(.easeOut(duration: 0.18), value: dimmed)
            .animation(.easeOut(duration: 0.2), value: room)
            .onHover { inside in
                if inside { pointed = id } else if pointed == id { pointed = nil }
            }
            .onChange(of: shift) { was, shift in
                if was == nil, shift != nil { dragLog.notice("picked up card \(id, privacy: .public)") }
                // A hold the system cancelled ends without onEnded.
                if was != nil, shift == nil, pickup.holding { pickup.release() }
                if let shift, let to = landingPlace(shift) {
                    let next = Landing(id: id, to: to)
                    if landing != next { landing = next }
                } else if landing?.id == id {
                    landing = nil
                }
            }
            .onAppear { pickup.mirrored = layoutDirection == .rightToLeft }
            .onChange(of: layoutDirection) { _, direction in pickup.mirrored = direction == .rightToLeft }
            .simultaneousGesture(holdThenDrag($shift, from: pickup) { translation in
                guard let from = order.firstIndex(of: id), let to = landingPlace(translation) else { return }
                dragLog.notice("dropped card \(id, privacy: .public) from \(from) at \(to)")
                withAnimation(.easeOut(duration: 0.2)) {
                    landing = nil
                    if to != from { commit(moved(order, from: from, to: to)) }
                }
            })
    }
}

// Drag a line of a list up or down to another place; the other lines step
// aside while it moves, to show where it will land. A list of lines has
// nothing else to do with a drag, so the line moves at once, under the
// pointer.
struct LineMove: ViewModifier {
    let id: String
    let order: [String]
    let lineHeight: CGFloat
    // The line being dragged, shared by the lines of one list.
    @Binding var landing: Landing?
    let commit: ([String]) -> Void
    @GestureState private var shift: CGSize?

    // Same idea as CardMove's, one axis only.
    private func landingPlace(_ translation: CGSize) -> Int? {
        guard let from = order.firstIndex(of: id) else { return nil }
        return max(0, min(order.count - 1, from + Int((translation.height / lineHeight).rounded())))
    }

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: 8, style: .continuous)
        let index = order.firstIndex(of: id) ?? 0
        let room = CGFloat(makingRoom(index, for: landing, in: order) - index) * lineHeight
        content
            // Solid while held, so the line it passes over does not show through.
            .background(shape.fill(.thickMaterial).opacity(shift == nil ? 0 : 1))
            .overlay(shape.strokeBorder(Color.primary.opacity(shift == nil ? 0 : 0.4), lineWidth: 1.5).allowsHitTesting(false))
            .scaleEffect(shift == nil ? 1 : 1.02)
            .shadow(color: .black.opacity(shift == nil ? 0 : 0.35), radius: 10, y: 5)
            .offset(y: shift?.height ?? room)
            .zIndex(shift == nil ? 0 : 1)
            .animation(.easeOut(duration: 0.15), value: shift == nil)
            .animation(.easeOut(duration: 0.18), value: room)
            .onChange(of: shift) { _, shift in
                if let shift, let to = landingPlace(shift) {
                    let next = Landing(id: id, to: to)
                    if landing != next { landing = next }
                } else if landing?.id == id {
                    landing = nil
                }
            }
            .gesture(
                DragGesture(minimumDistance: 3)
                    .updating($shift) { value, shift, _ in shift = value.translation }
                    .onEnded { value in
                        guard let from = order.firstIndex(of: id), let to = landingPlace(value.translation) else { return }
                        withAnimation(.easeOut(duration: 0.2)) {
                            landing = nil
                            if to != from { commit(moved(order, from: from, to: to)) }
                        }
                    }
            )
    }
}

// Cards in rows of a set number, left to right. Unlike a lazy grid it
// draws a lifted card above the others.
struct CardWrap: Layout {
    let columns: Int

    // Top-left of the slot at `index`, at card size 1 (the parent scales).
    private func origin(_ index: Int) -> CGPoint {
        CGPoint(x: CGFloat(index % columns) * (gaugeCardWidth + gaugeCardSpacing),
                y: CGFloat(index / columns) * (gaugeCardHeight + gaugeCardSpacing))
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard !subviews.isEmpty else { return .zero }
        let rows = (subviews.count + columns - 1) / columns
        return CGSize(width: proposal.width ?? CGFloat(min(columns, subviews.count)) * (gaugeCardWidth + gaugeCardSpacing) - gaugeCardSpacing,
                      height: CGFloat(rows) * (gaugeCardHeight + gaugeCardSpacing) - gaugeCardSpacing)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        for (index, subview) in subviews.enumerated() {
            let point = origin(index)
            subview.place(at: CGPoint(x: bounds.minX + point.x, y: bounds.minY + point.y),
                          proposal: ProposedViewSize(width: gaugeCardWidth, height: gaugeCardHeight))
        }
    }
}

// Whether the card around a view is held, so the card's own line drag can
// stand aside while the whole card moves.
private struct CardHeldKey: EnvironmentKey {
    static var defaultValue: Bool { false }
}

extension EnvironmentValues {
    var cardHeld: Bool {
        get { self[CardHeldKey.self] }
        set { self[CardHeldKey.self] = newValue }
    }
}

// The room kept around cards for one that is raised or held.
let cardLiftRoom: CGFloat = 10
