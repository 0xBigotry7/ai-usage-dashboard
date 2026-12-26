import AppKit

// When the notch panel shows. Set apart for screens with a notch and for
// screens without one, such as a separate display.
enum NotchMode: String, CaseIterable {
    // Each plan in turn beside the notch. Where there is no notch, a black
    // stand-in in the middle of the menu bar takes its place.
    case always
    // Nothing is drawn until the pointer goes to the notch, or is pushed
    // against the middle of the top edge.
    case hover
    case off

    static let notchedKey = "notch.mode"
    static let plainKey = "notch.mode.plain"
    // The single switch there was before the two kinds of screen had a mode
    // each. It still decides a mode that was never chosen.
    static let legacyKey = "showNotchPanel"

    static func stored(_ raw: String?, notched: Bool, legacy: Bool) -> NotchMode {
        if let mode = raw.flatMap(NotchMode.init(rawValue:)) { return mode }
        guard legacy else { return .off }
        return notched ? .always : .hover
    }

    static func current(notched: Bool, defaults: UserDefaults = .standard) -> NotchMode {
        stored(defaults.string(forKey: notched ? notchedKey : plainKey), notched: notched, legacy: defaults.bool(forKey: legacyKey))
    }

    @MainActor static func on(_ screen: NSScreen) -> NotchMode { current(notched: NotchPlace.hasNotch(screen)) }

    // Whether any kind of screen is to have the panel.
    static var wanted: Bool { current(notched: true) != .off || current(notched: false) != .off }

    var title: String {
        switch self {
        case .always: tr("Always")
        case .hover: tr("On hover")
        case .off: tr("Off")
        }
    }

    func help(notched: Bool) -> String {
        switch self {
        case .always:
            notched ? tr("Shows each plan beside the notch in turn. Rest the pointer there to open every card.")
                : tr("Shows each plan in turn in the middle of the menu bar, on a stand-in for the notch. Rest the pointer there to open every card.")
        case .hover:
            notched ? tr("Shows nothing until you move the pointer to the notch, then opens every card.")
                : tr("Shows nothing until you push the pointer against the middle of the top edge, then opens every card.")
        case .off: tr("Never shows the panel on these screens.")
        }
    }
}

// Where the panel goes on one screen, in screen points. A notch is measured
// rather than assumed, so every size of MacBook gets its own. A screen
// without one gets a stand-in the size of a MacBook's notch, in the middle
// of its menu bar.
struct NotchPlace: Equatable {
    var frame: CGRect
    var midX: CGFloat
    var top: CGFloat
    var notchWidth: CGFloat
    var notchHeight: CGFloat
    var hasNotch: Bool

    static let standInWidth: CGFloat = 190
    static let standInHeight: CGFloat = 24

    // `left` and `right` are the menu bar's room on either side of the
    // camera housing; only a screen with a notch has them. Only their widths
    // are used, which mean the same wherever the screen is arranged.
    init(frame: CGRect, visibleFrame: CGRect, safeTop: CGFloat, left: CGRect?, right: CGRect?) {
        self.frame = frame
        top = frame.maxY
        if safeTop > 0, let left, let right, left.width >= 0, right.width >= 0, left.width + right.width < frame.width {
            notchWidth = max(120, frame.width - left.width - right.width)
            notchHeight = safeTop
            let rawMidX = frame.minX + left.width + notchWidth / 2
            let halfClosed = notchWidth / 2 + NotchMetrics.earWidth
            if frame.width >= 2 * halfClosed {
                midX = min(max(rawMidX, frame.minX + halfClosed), frame.maxX - halfClosed)
            } else {
                midX = frame.midX
            }
            hasNotch = true
        } else {
            // A menu bar that hides itself leaves no height to go by.
            let menuBar = frame.maxY - visibleFrame.maxY
            notchWidth = Self.standInWidth
            notchHeight = menuBar >= 18 && menuBar <= 44 ? menuBar : Self.standInHeight
            midX = frame.midX
            hasNotch = false
        }
    }

    // Keeps the expanded sheet inside the screen's horizontal edges even when
    // the camera housing or auxiliary menu-bar regions sit slightly off-centre.
    func clampedPanelMidX(panelWidth: CGFloat, inset: CGFloat = 12) -> CGFloat {
        guard frame.width > 0 else { return midX }
        let half = panelWidth / 2 + inset
        guard frame.width >= 2 * half else { return frame.midX }
        return min(max(midX, frame.minX + half), frame.maxX - half)
    }

    init(_ screen: NSScreen) {
        self.init(frame: screen.frame, visibleFrame: screen.visibleFrame, safeTop: screen.safeAreaInsets.top,
                  left: screen.auxiliaryTopLeftArea, right: screen.auxiliaryTopRightArea)
    }

    static func hasNotch(_ screen: NSScreen) -> Bool {
        screen.safeAreaInsets.top > 0 && screen.auxiliaryTopLeftArea != nil && screen.auxiliaryTopRightArea != nil
    }

    // The closed panel's ears and the notch between them, a little taller
    // than the notch so that the screen's top edge counts.
    var leftEar: CGRect {
        CGRect(x: midX - notchWidth / 2 - NotchMetrics.earWidth, y: top - notchHeight - 3, width: NotchMetrics.earWidth, height: notchHeight + 5)
    }
    var rightEar: CGRect {
        CGRect(x: midX + notchWidth / 2, y: top - notchHeight - 3, width: NotchMetrics.earWidth, height: notchHeight + 5)
    }
    var notch: CGRect {
        CGRect(x: midX - notchWidth / 2, y: top - notchHeight - 3, width: notchWidth, height: notchHeight + 5)
    }

    // The last points under the top edge, as wide as the ears and the notch
    // together.
    var edge: CGRect {
        CGRect(x: midX - notchWidth / 2 - NotchMetrics.earWidth, y: top - 2, width: notchWidth + 2 * NotchMetrics.earWidth, height: 3)
    }

    // Whether the pointer here opens the closed panel. Drawn, the whole of it
    // does. Not drawn, the menu bar beside the notch is the menus' own, and
    // only its top edge does. The notch counts either way, unless another
    // app's island is using it.
    func opens(at point: CGPoint, drawn: Bool, notchTaken: Bool) -> Bool {
        if notch.contains(point), drawn || hasNotch { return !notchTaken }
        return drawn ? leftEar.contains(point) || rightEar.contains(point) : edge.contains(point)
    }
}

extension NSScreen {
    var displayID: CGDirectDisplayID? {
        deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? CGDirectDisplayID
    }

    // The screen under a point, counting its top edge: the pointer pushed
    // against the top of a screen stands on its last row, which a frame's
    // own `contains` leaves out.
    static func at(_ point: CGPoint) -> NSScreen? {
        screens.first { point.x >= $0.frame.minX && point.x < $0.frame.maxX && point.y >= $0.frame.minY && point.y <= $0.frame.maxY }
    }
}
