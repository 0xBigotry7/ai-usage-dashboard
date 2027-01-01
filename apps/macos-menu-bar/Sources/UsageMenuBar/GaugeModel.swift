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
    var cycleStartAt: String?
    var cycleSource: String?

    var remainingPercent: Double { usedPercent.isFinite ? max(0, min(100, 100 - usedPercent)) : 0 }
}

// One allowance and the limits on it. Most plans have a single pool; a second one
// is a separate allowance in the same plan.
struct GaugePool: Decodable, Identifiable, Equatable {
    let id: String
    let name: String?
    // The source whose colour this pool takes, when it is not the card's own.
    let brand: String?
    let rings: [GaugeRing]
}

// Everything needed to draw a card's dial. `views` lists the arrangements that
// suit it, and `defaultView` is the one used until the user picks another.
struct UsageGauge: Decodable, Equatable {
    let pools: [GaugePool]
    let views: [String]
    let defaultView: String
}

// How a dial puts its rings together. The raw values are the collector's names.
enum GaugeArrangement: String, CaseIterable {
    // Limits on one allowance, one inside the next.
    case concentric
    // The widest limit as the dial, the rest as small dials inside it.
    case inside
    // A second allowance as a small dial beside the main one.
    case beside

    var title: String {
        switch self {
        case .concentric: return tr("Concentric rings")
        case .inside: return tr("Small dials inside")
        case .beside: return tr("Small dial beside")
        }
    }
}

// Where one ring goes, in the design box. Plain geometry, so that drawing a dial
// and working out which ring was clicked go by the same numbers.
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

    var id: String { "\(text)@\(center.x),\(center.y)" }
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

// The numbers below were set by eye at the design size: each ring as thick as the
// room allows, with a clear gap to the next.
func dialLayout(_ gauge: UsageGauge, _ arrangement: GaugeArrangement) -> DialLayout {
    guard let main = gauge.pools.first, !main.rings.isEmpty else { return DialLayout(rings: [], labels: []) }
    let second = gauge.pools.count > 1 ? gauge.pools[1] : nil
    var rings: [RingSlot] = []
    var labels: [DialLabel] = []
    let middle = CGPoint(x: 78, y: 62)

    switch (arrangement, second) {
    case (.beside, let second?), (.concentric, let second?):
        // Two allowances are never drawn as one set of concentric rings.
        for index in main.rings.indices.prefix(3) {
            let radius = 46 - CGFloat(index) * 11.5
            guard radius > 0 else { break }
            rings.append(RingSlot(pool: 0, index: index, center: CGPoint(x: 54, y: 60), radius: radius, lineWidth: 9))
        }
        for index in second.rings.indices.prefix(2) {
            let radius = 20 - CGFloat(index) * 8.5
            guard radius > 0 else { break }
            rings.append(RingSlot(pool: 1, index: index, center: CGPoint(x: 129, y: 86), radius: radius, lineWidth: 6))
        }
    case (.inside, let second?):
        for index in main.rings.indices.prefix(3) {
            let radius = 52 - CGFloat(index) * 10.5
            guard radius > 0 else { break }
            rings.append(RingSlot(pool: 0, index: index, center: middle, radius: radius, lineWidth: 8))
        }
        for index in second.rings.indices.prefix(2) {
            let radius = 19 - CGFloat(index) * 8
            guard radius > 0 else { break }
            rings.append(RingSlot(pool: 1, index: index, center: middle, radius: radius, lineWidth: 6))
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
        // The collector sends three at most; a fourth would have no room.
        let count = min(main.rings.count, 3)
        let (radius, width, step): (CGFloat, CGFloat, CGFloat) = count == 1 ? (50, 11, 0) : count == 2 ? (50, 10, 14) : (51, 9.5, 12.5)
        for index in 0..<count {
            rings.append(RingSlot(pool: 0, index: index, center: middle, radius: radius - CGFloat(index) * step, lineWidth: width))
        }
    }
    return DialLayout(rings: rings, labels: labels)
}

// One line of a card: a ring, and where it sits in the gauge being drawn.
// The key names the ring whatever order the lines are in.
struct GaugeRow: Identifiable, Equatable {
    let key: String
    let pool: Int
    let index: Int
    let ring: GaugeRing

    var id: String { key }
    // The id of the ring's slot on the dial.
    var slot: String { "\(pool)-\(index)" }
}

// A kept order applied to what exists now: the kept names that are still
// there, in the kept order, then whatever is new, in the order it arrives.
func arranged(_ current: [String], by stored: [String]) -> [String] {
    let present = Set(current)
    var seen = Set<String>()
    let kept = stored.filter { present.contains($0) && seen.insert($0).inserted }
    return kept + current.filter { seen.insert($0).inserted }
}

// The order after one name is moved to another's place.
func moved(_ order: [String], from: Int, to: Int) -> [String] {
    guard order.indices.contains(from), order.indices.contains(to), from != to else { return order }
    var order = order
    order.insert(order.remove(at: from), at: to)
    return order
}

// Where a card or a line that is being dragged would land if let go now.
struct Landing: Equatable {
    var id: String
    var to: Int
}

// The place a name takes while another is dragged over the others: the ones
// between the dragged name and where it would land step one place toward
// where it came from, to make room.
func makingRoom(_ index: Int, for landing: Landing?, in order: [String]) -> Int {
    guard let landing, order.indices.contains(landing.to),
          let from = order.firstIndex(of: landing.id), index != from else { return index }
    if from < landing.to, index > from, index <= landing.to { return index - 1 }
    if from > landing.to, index >= landing.to, index < from { return index + 1 }
    return index
}

// A gauge with its lines in the order the user keeps them. The order of the
// lines decides the dial: the allowance of the first line is the main one,
// and the rings of an allowance go from the outside in as its lines go down
// the card. Without a kept order the collector's own order stands.
func gaugeArranged(_ gauge: UsageGauge, order stored: [String]) -> (gauge: UsageGauge, rows: [GaugeRow]) {
    var rings: [String: (pool: Int, ring: GaugeRing)] = [:]
    var keys: [String] = []
    for (poolIndex, pool) in gauge.pools.enumerated() {
        for ring in pool.rings {
            let key = "\(pool.id)/\(ring.id)"
            guard rings[key] == nil else { continue }
            rings[key] = (poolIndex, ring)
            keys.append(key)
        }
    }
    let order = arranged(keys, by: stored)
    var poolOrder: [Int] = []
    var poolRings: [Int: [GaugeRing]] = [:]
    for key in order {
        guard let entry = rings[key] else { continue }
        if poolRings[entry.pool] == nil { poolOrder.append(entry.pool) }
        poolRings[entry.pool, default: []].append(entry.ring)
    }
    let pools = poolOrder.map { index in
        let pool = gauge.pools[index]
        return GaugePool(id: pool.id, name: pool.name, brand: pool.brand, rings: poolRings[index] ?? [])
    }
    let rows = order.compactMap { key -> GaugeRow? in
        guard let entry = rings[key], let pool = poolOrder.firstIndex(of: entry.pool),
              let index = poolRings[entry.pool]?.firstIndex(of: entry.ring) else { return nil }
        return GaugeRow(key: key, pool: pool, index: index, ring: entry.ring)
    }
    return (UsageGauge(pools: pools, views: gauge.views, defaultView: gauge.defaultView), rows)
}

// Orders are kept as one string, so that they fit a plain preference.
enum KeptOrder {
    static let cardsKey = "cards.order"
    static func ringsKey(_ source: String) -> String { "gauge.order.\(source)" }

    static func decode(_ raw: String?) -> [String] { (raw ?? "").split(separator: "\n").map(String.init) }
    static func encode(_ order: [String]) -> String { order.joined(separator: "\n") }

    // Writes a new order of what's on screen back into the full kept order.
    // Ids that aren't showing right now (a source switched off, say) hold
    // their slots instead of dropping to the end when they come back; the
    // slots the shown ids sit in are refilled in their new order.
    static func merging(_ shown: [String], into stored: [String]) -> [String] {
        var seen = Set<String>()
        let full = (stored + shown).filter { seen.insert($0).inserted }
        // A repeated source must not consume another account's saved slot.
        var showing = Set<String>()
        var next = shown.filter { showing.insert($0).inserted }.makeIterator()
        return full.map { showing.contains($0) ? (next.next() ?? $0) : $0 }
    }
}

// The line under the pointer in a column of lines, the first of which may be
// taller than the rest.
func rowIndex(at y: CGFloat, firstHeight: CGFloat, rowHeight: CGFloat, count: Int) -> Int {
    guard count > 1, y.isFinite, firstHeight.isFinite, rowHeight.isFinite, y >= firstHeight else { return 0 }
    let offset = (y - firstHeight) / max(1, rowHeight)
    guard offset < CGFloat(count - 1) else { return count - 1 }
    return 1 + Int(offset)
}

// How often a card's reset bar moves on to its next limit, in seconds. Zero
// keeps the bar on the limit last chosen.
enum ResetCycle {
    static let preferenceKey = "resetCycleSeconds"
    static let standard = 5
    static let options = [0, 3, 5, 8, 15]
}

// How far a card rises where the pointer rests on it.
enum HoverLift: String, CaseIterable {
    case off, light, medium, strong

    static let preferenceKey = "cardHoverLift"
    static let standard = HoverLift.light

    var title: String { tr(rawValue.prefix(1).uppercased() + rawValue.dropFirst()) }

    var help: String {
        switch self {
        case .off: tr("Keep every card still")
        case .light: tr("Raise the card slightly")
        case .medium: tr("Raise the card a little more, lit where the pointer is")
        case .strong: tr("Raise the card, light it and its nearest edge, and dim the others")
        }
    }
}

// The line after the given one, back to the first after the last; the first
// line when the given one is gone. Drives the reset bar's rotation.
func nextRowKey(after key: String?, in keys: [String]) -> String? {
    guard let index = keys.firstIndex(where: { $0 == key }) else { return keys.first }
    return keys[(index + 1) % keys.count]
}

// How far a limit is from its reset.
struct ResetClock: Equatable {
    // The share of the window still to run, from 1 down to 0. A window that
    // has not started has all of it to run; nil where the share is unknown:
    // a reset time passed but not yet read again, or a window of unknown
    // length.
    let share: Double?
    // The time left in a few characters, such as "4d 6h".
    let countdown: String
}

// `format` is injectable so tests get stable English and the UI gets the
// localized one (see localizedShortDuration).
func resetClock(resetsAt: Date?, windowSeconds: Double?, now: Date = Date(),
                format: (Double) -> String = shortDuration) -> ResetClock {
    let span = windowSeconds.flatMap { $0.isFinite && $0 > 0 ? $0 : nil }
    guard let resetsAt else { return ResetClock(share: span == nil ? nil : 1, countdown: "—") }
    let left = resetsAt.timeIntervalSince(now)
    guard left.isFinite, left > 0 else { return ResetClock(share: nil, countdown: "—") }
    let share = span.map { min(1, left / $0) }
    return ResetClock(share: share, countdown: format(left))
}

// The ring under a point of the design box. Inner rings win over the rings
// that enclose them.
func ringHit(_ layout: DialLayout, at point: CGPoint) -> String? {
    layout.rings.sorted { $0.radius < $1.radius }.first { slot in
        let distance = hypot(point.x - slot.center.x, point.y - slot.center.y)
        return abs(distance - slot.radius) <= slot.lineWidth / 2 + 3
    }?.id
}

// A limit is named four ways, by the room there is: on a row, under the big
// number, in full for VoiceOver, and by its short tag on the dial. Each names
// its allowance too when the plan has more than one.
private func poolPrefix(_ gauge: UsageGauge, _ pool: Int) -> String {
    guard gauge.pools.count > 1, gauge.pools.indices.contains(pool), let name = gauge.pools[pool].name else { return "" }
    return name + " "
}

// The part of the plan a limit is about, where that isn't all of it: one of its
// allowances, or one model's share. A plan that is out of that still works.
func gaugePart(_ gauge: UsageGauge, pool: Int, ring: GaugeRing) -> String? {
    let part = poolPrefix(gauge, pool) + (ring.scope ?? "")
    return part.isEmpty ? nil : part.trimmingCharacters(in: .whitespaces)
}

func gaugeRowLabel(_ gauge: UsageGauge, pool: Int, ring: GaugeRing) -> String {
    pool == 0 ? trLimitName(ring.tag) : poolPrefix(gauge, pool) + trLimitName(ring.tag).lowercased()
}

func gaugeHeroCaption(_ gauge: UsageGauge, pool: Int, ring: GaugeRing) -> String {
    let prefix = poolPrefix(gauge, pool)
    return prefix.isEmpty ? trLimitName(ring.caption) : prefix + trLimitName(ring.caption).lowercased()
}

// The caption after a plan's name in a sentence: "OpenCode Go this month at
// 82% used". A model keeps its capital: "Claude Code Fable this week".
func gaugeCaptionInSentence(_ gauge: UsageGauge, pool: Int, ring: GaugeRing) -> String {
    let words = trLimitName(ring.caption).lowercased()
    return poolPrefix(gauge, pool) + (ring.scope.map { words.replacingOccurrences(of: $0.lowercased(), with: $0) } ?? words)
}

func gaugeLongName(_ gauge: UsageGauge, pool: Int, ring: GaugeRing) -> String {
    let prefix = poolPrefix(gauge, pool)
    return prefix.isEmpty ? trLimitName(ring.long) : prefix + trLimitName(ring.long).lowercased()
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

    var title: String { tr(rawValue.prefix(1).uppercased() + rawValue.dropFirst()) }

    static func stored(_ raw: String?) -> CardSize { raw.flatMap(CardSize.init(rawValue:)) ?? .large }
}

// The few words that stand for a source beside the notch.
func gaugeShortName(_ name: String) -> String {
    let words = name.split(separator: " ").map(String.init)
    guard let first = words.first else { return name }
    if ["OpenAI", "GitHub", "Google"].contains(first), words.count > 1 { return words[1] }
    return first
}

// The same for a whole card: "OpenAI Codex #2" is "Codex #2", and "Claude Code
// · work" is "Claude · work". What tells two accounts apart is never dropped.
// A part of the plan goes before it: "Claude Fable · work".
func cardShortName(_ name: String, part: String? = nil, account: Bool = true) -> String {
    let cut = [" · ", " #"].compactMap { name.range(of: $0)?.lowerBound }.min() ?? name.endIndex
    return gaugeShortName(String(name[..<cut])) + (part.map { " " + $0 } ?? "") + (account ? name[cut...] : "")
}

// The source a card belongs to: `grok--local`, `grok--remote` and an extra
// account's `grok--k3f9` are all Grok's.
func accountBaseID(_ id: String) -> String {
    guard let mark = id.range(of: "--") else { return id }
    return String(id[..<mark.lowerBound])
}
