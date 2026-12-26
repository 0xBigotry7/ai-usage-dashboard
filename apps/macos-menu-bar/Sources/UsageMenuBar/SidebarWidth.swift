import AppKit
import SwiftUI

// The width of the dashboard window's sidebar: wide enough for every name
// until the user drags its edge, and theirs from then on. Dragged narrow
// enough, it turns into a rail of icons.
enum SidebarWidth {
    static let preferenceKey = "windowSidebarWidth"
    // Stored in place of a width the user has not chosen.
    static let fitted: Double = 0

    static let rail: CGFloat = 56
    static let narrowest: CGFloat = 150
    static let widest: CGFloat = 340
    // A window narrower than this shows the rail, unless the sidebar is
    // dragged out of it there.
    static let narrowWindow: CGFloat = 780
    // What a wide sidebar always leaves for the page.
    static let pageRoom: CGFloat = 320

    private static func most(in window: CGFloat) -> CGFloat {
        window > 0 ? max(narrowest, min(widest, window - pageRoom)) : widest
    }

    // The width for an edge dragged to `x`.
    static func dragged(to x: CGFloat, in window: CGFloat) -> CGFloat {
        x < (rail + narrowest) / 2 ? rail : min(most(in: window), max(narrowest, x))
    }

    // The next width up or down, for VoiceOver.
    static func stepped(from width: CGFloat, wider: Bool) -> CGFloat {
        if wider { return width < narrowest ? narrowest : width + 20 }
        return width > narrowest ? max(narrowest, width - 20) : rail
    }

    // The width to draw. `fitting` is what the names need, and `heldOpen`
    // says that the sidebar was dragged out of the rail in a narrow window.
    static func drawn(stored: Double, fitting: CGFloat, window: CGFloat, heldOpen: Bool) -> CGFloat {
        if window > 0, window < narrowWindow, !heldOpen { return rail }
        if stored == Double(rail) { return rail }
        return min(most(in: window), max(narrowest, stored > 0 ? CGFloat(stored) : fitting))
    }
}

// The sidebar's edge: drag it to change the width, double-click it to fit
// the names. An AppKit view, because the window moves when its background is
// dragged and only a view of its own can keep that press.
struct SidebarEdge: NSViewRepresentable {
    let width: CGFloat
    let dragged: (CGFloat) -> Void
    let dropped: () -> Void
    let fit: () -> Void
    let pointed: (Bool) -> Void

    func makeNSView(context: Context) -> EdgeView { EdgeView() }

    func updateNSView(_ view: EdgeView, context: Context) { view.edge = self }

    final class EdgeView: NSView {
        var edge: SidebarEdge?
        // From the pointer to the edge, where the edge was taken hold of.
        private var grip: CGFloat?

        override var mouseDownCanMoveWindow: Bool { false }
        override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
        override func resetCursorRects() { addCursorRect(bounds, cursor: .resizeLeftRight) }

        override func updateTrackingAreas() {
            super.updateTrackingAreas()
            for area in trackingAreas { removeTrackingArea(area) }
            addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect], owner: self))
        }

        override func mouseEntered(with event: NSEvent) { edge?.pointed(true) }
        override func mouseExited(with event: NSEvent) { if grip == nil { edge?.pointed(false) } }

        // The pointer's distance from the side of the window the sidebar is
        // on, which is the right one in a right-to-left language.
        private func reach(_ event: NSEvent) -> CGFloat {
            let x = event.locationInWindow.x
            guard AppLanguage.current.layoutDirection == .rightToLeft, let window else { return x }
            return (window.contentView?.bounds.width ?? window.frame.width) - x
        }

        override func mouseDown(with event: NSEvent) {
            guard let edge else { return }
            if event.clickCount == 2 { edge.fit(); return }
            grip = edge.width - reach(event)
        }

        override func mouseDragged(with event: NSEvent) {
            if let grip { edge?.dragged(reach(event) + grip) }
        }

        override func mouseUp(with event: NSEvent) {
            guard grip != nil else { return }
            grip = nil
            edge?.dropped()
            if !bounds.contains(convert(event.locationInWindow, from: nil)) { edge?.pointed(false) }
        }
    }
}
