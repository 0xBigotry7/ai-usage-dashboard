import SwiftUI

// The remaining share of one limit, drawn as an arc over a faint track.
struct RingMark: View {
    let remaining: Double
    let color: Color
    let lineWidth: CGFloat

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
        }
    }
}

// All the rings of one card. `highlighted` is the ring under the pointer, or
// the row the pointer is on; the other rings step back while it is set.
struct GaugeDial: View {
    let gauge: UsageGauge
    let arrangement: GaugeArrangement
    let color: (_ pool: Int, _ index: Int) -> Color
    @Binding var highlighted: String?

    var body: some View {
        let layout = dialLayout(gauge, arrangement)
        GeometryReader { proxy in
            let scale = min(proxy.size.width / gaugeDesignSize.width, proxy.size.height / gaugeDesignSize.height)
            let inset = CGSize(
                width: (proxy.size.width - gaugeDesignSize.width * scale) / 2,
                height: (proxy.size.height - gaugeDesignSize.height * scale) / 2
            )
            ZStack {
                ForEach(layout.rings) { slot in
                    RingMark(
                        remaining: gauge.pools[slot.pool].rings[slot.index].remainingPercent,
                        color: color(slot.pool, slot.index),
                        lineWidth: slot.lineWidth * scale
                    )
                    .frame(width: slot.radius * 2 * scale, height: slot.radius * 2 * scale)
                    .position(x: inset.width + slot.center.x * scale, y: inset.height + slot.center.y * scale)
                    .opacity(highlighted == nil || highlighted == slot.id ? 1 : 0.2)
                }
                ForEach(layout.labels) { label in
                    Text(label.text)
                        .font(.system(size: max(9, 13 * scale)))
                        .foregroundStyle(.secondary)
                        .position(x: inset.width + label.center.x * scale, y: inset.height + label.center.y * scale)
                }
            }
            .animation(.easeOut(duration: 0.15), value: highlighted)
            .contentShape(Rectangle())
            .onContinuousHover(coordinateSpace: .local) { phase in
                switch phase {
                case .active(let point):
                    let designPoint = CGPoint(x: (point.x - inset.width) / scale, y: (point.y - inset.height) / scale)
                    highlighted = ringHit(layout, at: designPoint)
                case .ended:
                    highlighted = nil
                }
            }
        }
        .aspectRatio(gaugeDesignSize.width / gaugeDesignSize.height, contentMode: .fit)
        .accessibilityHidden(true)
    }
}

// Clear glass on a black panel. The fill is opaque, so a card behind another
// card does not show through it, but on black it reads as a pane of glass:
// a faint reflection from the top-left corner and a bright upper edge.
struct GlassCardBackground: View {
    var cornerRadius: CGFloat = 14

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
        ZStack {
            shape.fill(Color.black)
            shape.fill(LinearGradient(
                stops: [
                    .init(color: .white.opacity(0.085), location: 0),
                    .init(color: .white.opacity(0.03), location: 0.36),
                    .init(color: .white.opacity(0.018), location: 1),
                ],
                startPoint: .topLeading,
                endPoint: .bottomTrailing
            ))
        }
    }
}

// The light on the glass, laid over the card's content.
struct GlassSheen: View {
    var cornerRadius: CGFloat = 14

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
        GeometryReader { proxy in
            ZStack {
                shape.fill(RadialGradient(
                    stops: [
                        .init(color: .white.opacity(0.11), location: 0),
                        .init(color: .white.opacity(0.03), location: 0.6),
                        .init(color: .clear, location: 1),
                    ],
                    center: UnitPoint(x: 0.06, y: -0.22),
                    startRadius: 0,
                    endRadius: max(proxy.size.width, proxy.size.height) * 0.62
                ))
                shape.strokeBorder(
                    LinearGradient(
                        stops: [
                            .init(color: .white.opacity(0.42), location: 0),
                            .init(color: .white.opacity(0.08), location: 0.18),
                            .init(color: .white.opacity(0.08), location: 0.85),
                            .init(color: .white.opacity(0.14), location: 1),
                        ],
                        startPoint: .top,
                        endPoint: .bottom
                    ),
                    lineWidth: 1
                )
            }
        }
        .allowsHitTesting(false)
    }
}

// The small ring that stands for one limit in a list.
struct RingSwatch: View {
    let color: Color

    var body: some View {
        Circle().strokeBorder(color, lineWidth: 2.5).frame(width: 9, height: 9)
    }
}
