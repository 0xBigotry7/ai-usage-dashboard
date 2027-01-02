import SwiftUI

// The remaining share of one limit, drawn as an arc over a faint track. It
// starts at the top and runs clockwise in every language: a dial is not text.
// Mirrored for a right-to-left one, the trimmed circle would start at the foot.
struct RingMark: View {
    let remaining: Double
    let color: Color
    let lineWidth: CGFloat
    var pace: QuotaPace? = nil
    var projection: ResetProjection? = nil
    var comparing = false
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let fraction = max(0, min(100, remaining)) / 100
        ZStack {
            Circle().stroke(color.opacity(0.17), lineWidth: lineWidth)
            if fraction > 0 {
                Circle()
                    .trim(from: 0, to: fraction)
                    .stroke(color, style: StrokeStyle(lineWidth: lineWidth, lineCap: fraction >= 0.9995 ? .butt : .round))
                    .rotationEffect(.degrees(-90))
            }
            if let pace {
                let dark = scheme == .dark
                let contrast = dark ? Color.black : Color.white
                // The reference and the gap stay inside the original stroke.
                // Never wrap through twelve: 1% and 99% are far apart.
                if comparing && pace.deltaPoints != 0 {
                    let segment = Circle().trim(from: min(fraction, pace.timeRemaining),
                                                to: max(fraction, pace.timeRemaining))
                    ZStack {
                        segment.stroke(contrast.opacity(0.8), style: StrokeStyle(lineWidth: lineWidth * 0.59, lineCap: .round))
                        segment.stroke(pace.tint(dark: dark), style: StrokeStyle(lineWidth: lineWidth * 0.39, lineCap: .round))
                    }
                    .rotationEffect(.degrees(-90))
                    .transition(.opacity)
                }
                GeometryReader { bounds in
                    let angle = pace.timeRemaining * 2 * Double.pi
                    // Both dots use the same remaining-time scale. When they
                    // overlap keep the real pace bead and show the early date below.
                    if let projection {
                        let a = projection.share * 2 * Double.pi
                        let distance = abs(sin((angle - a) / 2)) * bounds.size.width
                        if distance > lineWidth * 1.05 {
                            ResetDiamond(size: min(9, lineWidth * 0.82))
                                .position(x: bounds.size.width * (1 + sin(a)) / 2,
                                          y: bounds.size.height * (1 - cos(a)) / 2)
                        }
                    }
                    let side = lineWidth * 1.12
                    Circle().fill(dark ? .white : .black)
                        .overlay(Circle().strokeBorder(contrast.opacity(0.95), lineWidth: lineWidth * 0.17))
                        .frame(width: side, height: side)
                        .position(x: bounds.size.width * (1 + sin(angle)) / 2,
                                  y: bounds.size.height * (1 - cos(angle)) / 2)
                }
                .allowsHitTesting(false)
            }
        }
        .environment(\.layoutDirection, .leftToRight)
    }
}

// All the rings of one card. `highlighted` is the ring under the pointer, or
// the row the pointer is on; the other rings step back while it is set. A
// click is handed to `onTap` with the ring under it, or nil for the space
// between the rings.
struct GaugeDial: View {
    let gauge: UsageGauge
    let arrangement: GaugeArrangement
    let color: (_ pool: Int, _ index: Int) -> Color
    // Whether a ring was read longer ago than its card. Then it alone is dimmed;
    // an old card dims the whole dial.
    let isOlder: (GaugeRing) -> Bool
    let reading: GaugeReading
    @Binding var hovered: String?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    var onTap: ((String?) -> Void)?

    var body: some View {
        let layout = dialLayout(gauge, arrangement)
        let highlighted = reading.focused?.slot
        GeometryReader { proxy in
            let scale = min(proxy.size.width / gaugeDesignSize.width, proxy.size.height / gaugeDesignSize.height)
            let inset = CGSize(
                width: (proxy.size.width - gaugeDesignSize.width * scale) / 2,
                height: (proxy.size.height - gaugeDesignSize.height * scale) / 2
            )
            ZStack {
                ForEach(layout.rings) { slot in
                    let ring = gauge.pools[slot.pool].rings[slot.index]
                    RingMark(
                        remaining: ring.remainingPercent,
                        color: color(slot.pool, slot.index),
                        lineWidth: slot.lineWidth * scale,
                        pace: reading.markers[slot.id],
                        projection: reading.projections[slot.id],
                        comparing: highlighted == slot.id
                    )
                    .frame(width: slot.radius * 2 * scale, height: slot.radius * 2 * scale)
                    .position(x: inset.width + slot.center.x * scale, y: inset.height + slot.center.y * scale)
                    .opacity((highlighted == nil || highlighted == slot.id ? 1 : 0.2) * (isOlder(ring) ? 0.45 : 1))
                }
                ForEach(layout.labels) { label in
                    Text(tr(label.text))
                        .font(.system(size: max(9, 13 * scale)))
                        .foregroundStyle(.secondary)
                        .position(x: inset.width + label.center.x * scale, y: inset.height + label.center.y * scale)
                }
            }
            .animation(reduceMotion ? nil : .easeOut(duration: 0.15), value: highlighted)
            .contentShape(Rectangle())
            .onContinuousHover(coordinateSpace: .local) { phase in
                switch phase {
                case .active(let point):
                    let designPoint = CGPoint(x: (point.x - inset.width) / scale, y: (point.y - inset.height) / scale)
                    hovered = ringHit(layout, at: designPoint)
                case .ended:
                    hovered = nil
                }
            }
            .gesture(SpatialTapGesture().onEnded { value in
                let designPoint = CGPoint(x: (value.location.x - inset.width) / scale, y: (value.location.y - inset.height) / scale)
                onTap?(ringHit(layout, at: designPoint))
            })
        }
        .aspectRatio(gaugeDesignSize.width / gaugeDesignSize.height, contentMode: .fit)
        // `.position` is mirrored in a right-to-left layout and the pointer's
        // place is not, so the wrong ring would answer to it.
        .environment(\.layoutDirection, .leftToRight)
        .accessibilityHidden(true)
    }
}

// How much white the glass of a card carries: 0 is clear glass, the upper
// end is frosted. Kept as a preference; the dashboard has the slider.
enum GlassTint {
    static let preferenceKey = "glassTint"
    static let range: ClosedRange<Double> = 0...0.2
    static let standard = 0.075
}

// What the cards lie on. The notch panel and the menu bar panel are black
// in light mode too; the dashboard window is the system's own glass, with
// the desktop showing through, and follows the system's light and dark.
enum PanelSurface {
    case black, glass
}

private struct PanelSurfaceKey: EnvironmentKey {
    static let defaultValue = PanelSurface.black
}

extension EnvironmentValues {
    var panelSurface: PanelSurface {
        get { self[PanelSurfaceKey.self] }
        set { self[PanelSurfaceKey.self] = newValue }
    }
}

// The window's glass: the system material, blurring what is behind the window.
struct WindowGlass: NSViewRepresentable {
    func makeNSView(context: Context) -> NSVisualEffectView {
        let view = NSVisualEffectView()
        view.material = .hudWindow
        view.blendingMode = .behindWindow
        view.state = .active
        return view
    }

    func updateNSView(_ view: NSVisualEffectView, context: Context) {}
}

// A card is a plate of glass, and what it shows is printed on the plate. On
// the black panel nothing is behind it to blur, so the plate is an even tint
// of white, with black laid under it so that a card behind another card does
// not show through. On the window's glass the plate is the tint alone.
struct GlassCardBackground: View {
    var cornerRadius: CGFloat = 14
    var tint: Double = GlassTint.standard
    @Environment(\.panelSurface) private var surface
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.cardLight) private var light

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
        let amount = min(max(tint, GlassTint.range.lowerBound), GlassTint.range.upperBound)
        ZStack {
            if surface == .black { shape.fill(Color.black) }
            // A light plate needs more white to read as a plate at all.
            shape.fill(Color.white.opacity(surface == .glass && colorScheme == .light ? 0.3 + amount * 2 : amount))
            // The light on the plate is under what is printed on it, so that
            // it never pales a colour.
            if let light, light.strength > 0 { CardLightLayer(light: light, shape: shape) }
        }
    }
}

// Where the pointer is on a card, as a share of its width and height; nil
// while it is elsewhere. Only the light on the plate reads it, so a move of
// the pointer redraws that one layer and nothing else.
@MainActor @Observable
final class CardPointer {
    var spot: UnitPoint?
}

// How a card is lit where the pointer rests on it: a soft round light that
// follows the pointer, and on the strongest setting a bright stretch of edge
// nearest to it. Fixed, it is a light along the top instead.
struct CardLight {
    var strength: Double
    var edge: Double = 0
    var follows = true
    var pointer: CardPointer
}

private struct CardLightKey: EnvironmentKey {
    static var defaultValue: CardLight? { nil }
}

extension EnvironmentValues {
    var cardLight: CardLight? {
        get { self[CardLightKey.self] }
        set { self[CardLightKey.self] = newValue }
    }
}

private struct CardLightLayer: View {
    let light: CardLight
    let shape: RoundedRectangle

    var body: some View {
        if light.follows, let spot = light.pointer.spot {
            ZStack {
                shape.fill(RadialGradient(
                    stops: [
                        .init(color: .white.opacity(light.strength), location: 0),
                        .init(color: .white.opacity(light.strength * 0.28), location: 0.48),
                        .init(color: .white.opacity(0), location: 0.72),
                    ],
                    center: spot, startRadius: 0, endRadius: 160
                ))
                if light.edge > 0 {
                    shape.strokeBorder(RadialGradient(
                        colors: [.white.opacity(light.edge), .white.opacity(0)],
                        center: spot, startRadius: 0, endRadius: 85
                    ), lineWidth: 1.2)
                }
            }
            .allowsHitTesting(false)
        } else {
            shape.fill(LinearGradient(colors: [.white.opacity(light.strength * 0.8), .white.opacity(0)],
                                      startPoint: .top, endPoint: UnitPoint(x: 0.5, y: 0.38)))
                .allowsHitTesting(false)
        }
    }
}

// The edge of the plate.
struct GlassSheen: View {
    var cornerRadius: CGFloat = 14
    @Environment(\.panelSurface) private var surface
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
            .strokeBorder(Color.white.opacity(surface == .glass && colorScheme == .light ? 0.7 : 0.1), lineWidth: 1)
            .allowsHitTesting(false)
    }
}

// The time a limit has left before it resets, as a bar that starts full and
// runs down. Without a share it is drawn whole and faint.
struct ResetBar: View {
    let share: Double?
    let color: Color
    var height: CGFloat = 7
    var projection: ResetProjection? = nil

    var body: some View {
        GeometryReader { proxy in
            let clamped = min(1, max(0, share ?? 1))
            Capsule().fill(Color.primary.opacity(0.12))
            Capsule()
                .fill(share == nil ? color.opacity(0.4) : color)
                .frame(width: max(0, proxy.size.width * clamped))
            if let projection {
                ResetDiamond(size: height + 1)
                    .position(x: proxy.size.width * min(1, max(0, projection.share)), y: height / 2)
                    .allowsHitTesting(false)
            }
        }
        .frame(height: height)
    }
}

// Six dots in two columns: the mark of something that can be picked up and
// moved. Its height is about that of a capital in 11.5-point text, and it
// grows and shrinks with the card around it.
struct GripDots: View {
    var dot: CGFloat = 1.8
    var gap: CGFloat = 1.6

    var body: some View {
        Canvas { context, _ in
            for column in 0..<2 {
                for row in 0..<3 {
                    let origin = CGPoint(x: CGFloat(column) * (dot + gap), y: CGFloat(row) * (dot + gap))
                    context.fill(Path(ellipseIn: CGRect(origin: origin, size: CGSize(width: dot, height: dot))), with: .foreground)
                }
            }
        }
        .frame(width: 2 * dot + gap, height: 3 * dot + 2 * gap)
    }
}

// The small ring that stands for one limit in a list.
struct RingSwatch: View {
    let color: Color

    var body: some View {
        Circle().strokeBorder(color, lineWidth: 2.5).frame(width: 9, height: 9)
    }
}
