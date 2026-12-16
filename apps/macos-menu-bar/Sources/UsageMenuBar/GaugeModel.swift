import CoreGraphics
import Foundation

// The rings of a plan card, as the collector describes them
// (collector/gauge.mjs). A ring is a limit that can stop work on its own;
// rings in one pool are limits on the same allowance, longest window first.
struct GaugeRing: Decodable, Identifiable, Equatable {
    let id: String
    let source: String
    let windowId: String
    let scope: String?
    let caption: String
    let tag: String
    let long: String
    let durationSeconds: Double?
    let usedPercent: Double
    let resetsAt: String?
    let resetDate: String?

    var remainingPercent: Double { max(0, min(100, 100 - usedPercent)) }
}

struct GaugePool: Decodable, Identifiable, Equatable {
    let id: String
    let name: String?
    // The source whose colour this pool takes, when it is not the card's own.
    let brand: String?
    let rings: [GaugeRing]
}

struct UsageGauge: Decodable, Equatable {
    let pools: [GaugePool]
    let views: [String]
    let defaultView: String
}

enum GaugeArrangement: String, CaseIterable {
    // Limits on one allowance, one inside the next.
    case concentric
    // The widest limit as the dial, the rest as small dials inside it.
    case inside
    // A second allowance as a small dial beside the main one.
    case beside

    var title: String {
        switch self {
        case .concentric: return "Concentric rings"
        case .inside: return "Small dials inside"
        case .beside: return "Small dial beside"
        }
    }
}

struct RingSlot: Identifiable, Equatable {
    let pool: Int
    let index: Int
    let center: CGPoint
    let radius: CGFloat
    let lineWidth: CGFloat

    var id: String { "\(pool)-\(index)" }
}

struct DialLabel: Identifiable, Equatable {
    let text: String
    let center: CGPoint

    var id: String { "\(text)@\(center.x)" }
}

struct DialLayout: Equatable {
    let rings: [RingSlot]
    let labels: [DialLabel]
}

// Every dial is laid out in this box and scaled to the space it is given.
let gaugeDesignSize = CGSize(width: 156, height: 124)

// The arrangement to draw: the stored choice while the card still offers it,
// otherwise the card's own default.
func gaugeArrangement(_ gauge: UsageGauge, stored: String?) -> GaugeArrangement {
    let offered = gauge.views.compactMap(GaugeArrangement.init(rawValue:))
    if let stored, let choice = GaugeArrangement(rawValue: stored), offered.contains(choice) { return choice }
    if let preferred = GaugeArrangement(rawValue: gauge.defaultView), offered.contains(preferred) { return preferred }
    return offered.first ?? .concentric
}

func dialLayout(_ gauge: UsageGauge, _ arrangement: GaugeArrangement) -> DialLayout {
    guard let main = gauge.pools.first, !main.rings.isEmpty else { return DialLayout(rings: [], labels: []) }
    let second = gauge.pools.count > 1 ? gauge.pools[1] : nil
    var rings: [RingSlot] = []
    var labels: [DialLabel] = []
    let middle = CGPoint(x: 78, y: 62)

    switch (arrangement, second) {
    case (.beside, let second?), (.concentric, let second?):
        // Two allowances are never drawn as one set of concentric rings.
        for index in main.rings.indices {
            rings.append(RingSlot(pool: 0, index: index, center: CGPoint(x: 54, y: 60), radius: 46 - CGFloat(index) * 11.5, lineWidth: 9))
        }
        for index in second.rings.indices {
            rings.append(RingSlot(pool: 1, index: index, center: CGPoint(x: 129, y: 86), radius: 20 - CGFloat(index) * 8.5, lineWidth: 6))
        }
    case (.inside, let second?):
        for index in main.rings.indices {
            rings.append(RingSlot(pool: 0, index: index, center: middle, radius: 52 - CGFloat(index) * 10.5, lineWidth: 8))
        }
        for index in second.rings.indices {
            rings.append(RingSlot(pool: 1, index: index, center: middle, radius: 19 - CGFloat(index) * 8, lineWidth: 6))
        }
    case (.inside, nil) where main.rings.count > 1:
        rings.append(RingSlot(pool: 0, index: 0, center: middle, radius: 52, lineWidth: 8))
        if main.rings.count == 2 {
            rings.append(RingSlot(pool: 0, index: 1, center: CGPoint(x: 78, y: 82), radius: 15, lineWidth: 6))
            labels.append(DialLabel(text: main.rings[1].tag, center: CGPoint(x: 78, y: 53)))
        } else {
            for (offset, index) in [1, 2].enumerated() {
                let x: CGFloat = offset == 0 ? 58 : 98
                rings.append(RingSlot(pool: 0, index: index, center: CGPoint(x: x, y: 70), radius: 14, lineWidth: 5.5))
                labels.append(DialLabel(text: main.rings[index].tag, center: CGPoint(x: x, y: 44)))
            }
        }
    default:
        let count = min(main.rings.count, 3)
        let (radius, width, step): (CGFloat, CGFloat, CGFloat) = count == 1 ? (50, 11, 0) : count == 2 ? (50, 10, 14) : (51, 9.5, 12.5)
        for index in 0..<count {
            rings.append(RingSlot(pool: 0, index: index, center: middle, radius: radius - CGFloat(index) * step, lineWidth: width))
        }
    }
    return DialLayout(rings: rings, labels: labels)
}

// The ring whose number heads the card: the longest window, unless a shorter
// limit of the same allowance has crossed the alert line and is tighter.
func gaugeHero(_ gauge: UsageGauge, alertAtUsed threshold: Double) -> (pool: Int, index: Int)? {
    guard let main = gauge.pools.first, let first = main.rings.first else { return nil }
    let alerting = main.rings.enumerated()
        .filter { $0.element.usedPercent >= threshold }
        .max { $0.element.usedPercent < $1.element.usedPercent }
    if let alerting, alerting.element.usedPercent > first.usedPercent { return (0, alerting.offset) }
    return (0, 0)
}

// The ring under a point of the design box. Inner rings win over the rings
// that enclose them.
func ringHit(_ layout: DialLayout, at point: CGPoint) -> String? {
    layout.rings.sorted { $0.radius < $1.radius }.first { slot in
        let distance = hypot(point.x - slot.center.x, point.y - slot.center.y)
        return abs(distance - slot.radius) <= slot.lineWidth / 2 + 3
    }?.id
}

private func poolPrefix(_ gauge: UsageGauge, _ pool: Int) -> String {
    guard gauge.pools.count > 1, gauge.pools.indices.contains(pool), let name = gauge.pools[pool].name else { return "" }
    return name + " "
}

func gaugeRowLabel(_ gauge: UsageGauge, pool: Int, ring: GaugeRing) -> String {
    pool == 0 ? ring.tag : poolPrefix(gauge, pool) + ring.tag.lowercased()
}

func gaugeHeroCaption(_ gauge: UsageGauge, pool: Int, ring: GaugeRing) -> String {
    let prefix = poolPrefix(gauge, pool)
    return prefix.isEmpty ? ring.caption : prefix + ring.caption.lowercased()
}

func gaugeLongName(_ gauge: UsageGauge, pool: Int, ring: GaugeRing) -> String {
    let prefix = poolPrefix(gauge, pool)
    return prefix.isEmpty ? ring.long : prefix + ring.long.lowercased()
}

// How large the cards are drawn. Large is the size they are designed at.
enum CardSize: String, CaseIterable {
    case large, medium, small

    static let preferenceKey = "cardSize"

    var scale: CGFloat {
        switch self {
        case .large: return 1
        case .medium: return 0.85
        case .small: return 0.7
        }
    }

    var title: String { rawValue.prefix(1).uppercased() + rawValue.dropFirst() }

    static func stored(_ raw: String?) -> CardSize { raw.flatMap(CardSize.init(rawValue:)) ?? .large }
}

// The few words that stand for a source beside the notch.
func gaugeShortName(_ name: String) -> String {
    let words = name.split(separator: " ").map(String.init)
    guard let first = words.first else { return name }
    if ["OpenAI", "GitHub", "Google"].contains(first), words.count > 1 { return words[1] }
    return first
}
