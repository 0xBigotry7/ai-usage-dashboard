import AppKit
import SwiftUI
import WidgetKit

// The widget's three sizes. Small is the plan that needs a look first; medium
// and large are lists, one plan to a line. Where a list would be mostly empty
// they show their plans as small does: a single one, and two in a large. The
// layout is the same in every state, so nothing jumps when a reading comes in.
//
// A widget on the desktop loses its colours while a window is in front, and
// the user can choose a single tint for all of them. So a low plan has a sign
// and a sentence besides its red number, and an old reading has a clock and
// its age. A plan can be both: see `WidgetPlan.state`.

enum WidgetSize {
    case small, medium, large

    init(_ family: WidgetFamily) {
        switch family {
        case .systemSmall: self = .small
        case .systemMedium: self = .medium
        default: self = .large
        }
    }

    var lines: Int { self == .large ? 6 : 3 }
}

// Off only for the preview: a picture of a link comes out as a placeholder.
private struct WidgetLinksKey: EnvironmentKey { static let defaultValue = true }
extension EnvironmentValues {
    var widgetLinks: Bool {
        get { self[WidgetLinksKey.self] }
        set { self[WidgetLinksKey.self] = newValue }
    }
}

struct WidgetBoard: View {
    let reading: WidgetReading
    let size: WidgetSize

    static let settings = URL(string: "aiusage-dashboard://settings")!
    static func page(_ plan: WidgetPlan) -> URL {
        URL(string: "aiusage-dashboard://pool/")!.appendingPathComponent(plan.id)
    }

    // Where a click lands that is on no line of its own.
    var destination: URL {
        guard reading.enabled else { return Self.settings }
        return reading.plans.first.map(Self.page) ?? Self.settings
    }

    var body: some View {
        let plans = reading.enabled ? reading.plans : []
        VStack(alignment: .leading, spacing: 0) {
            if plans.isEmpty {
                WidgetEmpty(reading: reading, size: size)
            } else if size == .small || plans.count == 1 {
                WidgetOne(plan: plans[0], date: reading.date, size: size)
            } else if size == .large, plans.count == 2 {
                WidgetLink(plan: plans[0]) { WidgetOne(plan: plans[0], date: reading.date, size: .medium) }
                Divider().padding(.vertical, 12)
                WidgetLink(plan: plans[1]) { WidgetOne(plan: plans[1], date: reading.date, size: .medium) }
            } else {
                WidgetList(reading: reading, plans: plans, size: size)
            }
            if size == .large, !plans.isEmpty, !reading.balances.isEmpty {
                WidgetBalances(balances: reading.balances).padding(.top, 10)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .environment(\.layoutDirection, AppLanguage.current.layoutDirection)
        .environment(\.locale, AppLanguage.current.locale)
    }
}

// A part of the widget that opens its own plan's page.
private struct WidgetLink<Content: View>: View {
    let plan: WidgetPlan
    @ViewBuilder let content: Content
    @Environment(\.widgetLinks) private var links

    var body: some View {
        if links { Link(destination: WidgetBoard.page(plan)) { content } } else { content }
    }
}

// MARK: - One plan

private struct WidgetOne: View {
    let plan: WidgetPlan
    let date: Date
    let size: WidgetSize

    var body: some View {
        // The dial and the number are twice as large in a large widget, and
        // the words around them grow a little with them.
        let scale: CGFloat = size == .large ? 2 : 1
        // Three digits beside the rings of a small widget are a little smaller.
        let figure: CGFloat = size == .small && plan.lead.remaining >= 99.5 ? 30 : 34
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 6) {
                WidgetLogo(plan: plan, size: type(20))
                // The tier is the first thing to go when the name needs the
                // room, then the provider, whose mark stands beside it.
                ViewThatFits(in: .horizontal) {
                    HStack(alignment: .firstTextBaseline, spacing: 5) {
                        title(cardShortName(plan.pool.name))
                        if let tier = plan.pool.plan, !tier.isEmpty {
                            Text(tier).font(.system(size: type(11))).foregroundStyle(.secondary).lineLimit(1)
                        }
                    }
                    title(cardShortName(plan.pool.name))
                    title(plan.pool.name.range(of: " · ").map { String(plan.pool.name[$0.upperBound...]) } ?? cardShortName(plan.pool.name))
                }
                Spacer(minLength: 0)
                WidgetSign(plan: plan, size: type(12))
            }
            Spacer(minLength: 4)
            // The words may reach under the round of the rings.
            HStack(alignment: .center, spacing: 0) {
                VStack(alignment: .leading, spacing: 1) {
                    WidgetPercent(plan: plan, size: figure * scale)
                    // Set sizes, not a scale: a line that may shrink is drawn
                    // small here even where it has the room.
                    ViewThatFits(in: .horizontal) {
                        Text(plan.lead.left)
                        Text(plan.lead.leftInShort)
                        Text(plan.lead.name)
                        Text(plan.lead.name).font(.system(size: 10))
                        Text(plan.lead.shortName)
                    }
                    .font(.system(size: type(11))).foregroundStyle(.secondary).lineLimit(1)
                }
                Spacer(minLength: 0)
                // Room to name the other limits, which small has only as rings.
                if size == .medium { others.padding(.trailing, 14) }
                WidgetRings(plan: plan, side: 56 * scale, line: 7.25 * scale, gap: 2 * scale)
            }
            Spacer(minLength: 4)
            HStack(alignment: .bottom, spacing: 12) {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(plan.lines(at: date).enumerated()), id: \.offset) { index, line in
                        Text(line).font(.system(size: type(index == 0 ? 12 : 11), weight: index == 0 ? .semibold : .regular))
                            .foregroundStyle(WidgetTone(tone: index == 0 ? plan.tone : .quiet))
                            .lineLimit(1).minimumScaleFactor(0.75)
                    }
                }
                if size == .large {
                    Spacer(minLength: 0)
                    others.fixedSize()
                }
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(plan.spoken(at: date))
    }

    private func type(_ points: CGFloat) -> CGFloat { size == .large ? points * 1.3 : points }

    private func title(_ words: String) -> some View {
        Text(words).font(.system(size: type(13), weight: .semibold)).lineLimit(1)
    }

    private var others: some View {
        VStack(alignment: .trailing, spacing: size == .large ? 1 : 3) {
            ForEach(Array(plan.others.prefix(3).enumerated()), id: \.offset) { _, limit in
                Text(phrases([plan.short(limit)])).lineLimit(1)
            }
        }
        .font(.system(size: type(11))).monospacedDigit().foregroundStyle(.secondary)
    }
}

// MARK: - Medium and large

private struct WidgetList: View {
    let reading: WidgetReading
    let plans: [WidgetPlan]
    let size: WidgetSize

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            header.frame(height: 20, alignment: .top)
            ForEach(plans.prefix(size.lines)) { plan in
                WidgetLink(plan: plan) {
                    WidgetLine(plan: plan, date: reading.date, tall: size == .large, dated: reading.dates(plan))
                }
                .frame(maxHeight: size == .large ? 50 : .infinity)
            }
            if size == .large { Spacer(minLength: 0) }
        }
        .padding(.bottom, size == .large ? 0 : -3)
    }

    @ViewBuilder private var header: some View {
        if let heading = reading.heading {
            // A plan is named even if the age of its reading then has no room:
            // where its own line has that too, the clock alone will do.
            let ages = heading.old && reading.dates(plans[0]) ? [true, false] : [true]
            let forms = heading.words.flatMap { words in ages.map { (words: words, timed: $0) } }
            ViewThatFits(in: .horizontal) {
                ForEach(Array(forms.enumerated()), id: \.offset) { _, form in
                    header(heading, form.words, timed: form.timed)
                }
            }
            .accessibilityElement(children: .combine)
        }
    }

    private func header(_ heading: WidgetHeading, _ words: String, timed: Bool) -> some View {
        HStack(spacing: 5) {
            if heading.marked { WidgetSign.low(11) }
            Text(words).font(.system(size: 13, weight: .semibold)).lineLimit(1).minimumScaleFactor(0.8)
            Spacer(minLength: 0)
            if heading.old { WidgetSign.old(10, passive: heading.passive) }
            if timed, let time = heading.time {
                Text(heading.old ? readingAge(reading.date.timeIntervalSince(time))
                    : time.formatted(.dateTime.hour().minute().locale(AppLanguage.current.locale)))
                    .font(.system(size: 11)).monospacedDigit().foregroundStyle(.secondary).fixedSize()
            }
        }
    }
}

// What is left of the pay-as-you-go sources, at the foot of a large widget: as
// many as fit, and by their marks alone before one is left out. An amount is
// never cut short.
private struct WidgetBalances: View {
    let balances: [WidgetBalance]

    var body: some View {
        ViewThatFits(in: .horizontal) {
            row(3, named: true)
            row(3, named: false)
            row(2, named: false)
            row(1, named: false)
        }
        .font(.system(size: 11)).foregroundStyle(.secondary)
    }

    private func row(_ count: Int, named: Bool) -> some View {
        HStack(spacing: 12) {
            ForEach(balances.prefix(count)) { balance in
                let mark = WidgetLogo.image(balance.id)
                HStack(spacing: 4) {
                    if let mark {
                        Image(decorative: mark, scale: 3).renderingMode(.template).resizable().scaledToFit().frame(width: 11, height: 11)
                    }
                    if named || mark == nil { Text(balance.name).lineLimit(1) }
                    Text(balance.text).monospacedDigit().fontWeight(.semibold).lineLimit(1)
                }
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(balance.name + ", " + balance.text)
            }
        }
    }
}

private struct WidgetLine: View {
    let plan: WidgetPlan
    let date: Date
    let tall: Bool
    // Whether the reading's age is said here (see `WidgetReading.dates`).
    let dated: Bool

    var body: some View {
        HStack(spacing: 10) {
            WidgetRingedLogo(plan: plan, side: tall ? 34 : 28)
            VStack(alignment: .leading, spacing: 1) {
                Text(plan.pool.name).font(.system(size: 13, weight: .semibold)).lineLimit(1)
                caption.font(.system(size: 11)).foregroundStyle(.secondary)
            }
            Spacer(minLength: 4)
            VStack(alignment: .trailing, spacing: 1) {
                HStack(spacing: 5) {
                    WidgetSign(plan: plan, size: 11, dated: dated)
                    WidgetPercent(plan: plan, size: tall ? 15 : 16)
                }
                if tall, let left = plan.resetIn(at: date) {
                    Text(left).font(.system(size: 11)).monospacedDigit().foregroundStyle(.secondary).lineLimit(1)
                }
            }
            .fixedSize()
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
        .contentShape(Rectangle())
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(plan.spoken(at: date))
    }

    // What the number counts and when it is renewed. The large widget has the
    // time under the number, and the plan's other limits here instead. An old
    // reading says how old it is before anything.
    @ViewBuilder private var caption: some View {
        let words = captions
        if let last = words.last {
            ViewThatFits(in: .horizontal) {
                ForEach(words, id: \.self) { Text($0).lineLimit(1) }
                Text(last).lineLimit(1).minimumScaleFactor(0.8)
            }
        }
    }

    // The caption in full, then shorter and shorter. What does not fit is left
    // out whole: half a number is a wrong one. The limit's name is shortened
    // before the words that say what the time beside it is.
    private var captions: [String] {
        let first = dated ? plan.age(at: date) : plan.lead.name
        let others = plan.others.prefix(2).map(plan.short), reset = plan.resetLine(at: date)
        let forms: [[String]] = tall ? (0...others.count).reversed().map { [first] + others.prefix($0) }
            : dated ? [[first, reset], [first]]
            : [[first, reset], [plan.lead.shortName, reset], [first, plan.resetIn(at: date) ?? ""], [first]]
        var seen: Set<String> = [""]
        return forms.map { phrases($0) }.filter { seen.insert($0).inserted }
    }
}

// MARK: - Nothing to show

private struct WidgetEmpty: View {
    let reading: WidgetReading
    let size: WidgetSize

    private var words: (title: String, more: String?) {
        if !reading.enabled { return (tr("Widget updates are off"), nil) }
        if reading.offline { return (tr("Open the dashboard to reconnect"), nil) }
        if reading.starting { return (tr("Waiting for the collector’s first reading…"), nil) }
        if reading.connected == 0, reading.balances.isEmpty { return (tr("No plans yet"), tr("Add one in BurnRings")) }
        return (tr("No quota window available"), nil)
    }

    var body: some View {
        let rings = ZStack {
            Circle().stroke(.secondary.opacity(0.55), style: StrokeStyle(lineWidth: 4, lineCap: .round, dash: [1, 8]))
            Circle().stroke(.secondary.opacity(0.3), lineWidth: 4).padding(9)
        }
        .frame(width: 46, height: 46)
        let text = VStack(alignment: .leading, spacing: 2) {
            Text(words.title).font(.system(size: 13, weight: .semibold)).lineLimit(3)
            if let more = words.more {
                Text(more).font(.system(size: 11)).foregroundStyle(.secondary).lineLimit(2)
            }
        }
        VStack(alignment: .leading, spacing: 0) {
            Text(verbatim: "BurnRings").font(.system(size: 13, weight: .semibold))
            Spacer(minLength: 6)
            if size == .small {
                rings
                Spacer(minLength: 6)
                text
            } else {
                HStack(spacing: 16) { rings; text }
                Spacer(minLength: 6)
            }
        }
        .accessibilityElement(children: .combine)
    }
}

// MARK: - Pieces

// The colours of a widget. In one-colour modes the system keeps only how
// light each part is, so everything is drawn in the text's own colour there.
enum WidgetInk {
    static func alert(dark: Bool) -> Color { dark ? Color(hex: "#FF8A8A")! : Color(hex: "#A8211A")! }
    static func warning(dark: Bool) -> Color { dark ? Color(hex: "#FFB454")! : Color(hex: "#8F4A00")! }
}

// Text in the alert or warning colour where there are colours.
struct WidgetTone: ShapeStyle {
    enum Tone { case plain, alert, warning, quiet }
    let tone: Tone

    func resolve(in environment: EnvironmentValues) -> some ShapeStyle {
        let dark = environment.colorScheme == .dark
        let colours = environment.widgetRenderingMode == .fullColor
        return switch tone {
        case .alert where colours: AnyShapeStyle(WidgetInk.alert(dark: dark))
        case .warning where colours: AnyShapeStyle(WidgetInk.warning(dark: dark))
        case .quiet: AnyShapeStyle(.secondary)
        default: AnyShapeStyle(.primary)
        }
    }
}

private struct WidgetPercent: View {
    let plan: WidgetPlan
    let size: CGFloat

    var body: some View {
        // Beside a large number the sign stays small.
        let large = size > 20
        let value = Text(verbatim: "\(Int(plan.lead.remaining.rounded()))").font(.system(size: size, weight: .bold)).kerning(large ? -0.8 : 0)
        let sign = Text(verbatim: percentSign).font(.system(size: large ? size * 0.5 : size, weight: large ? .semibold : .bold))
        Text("\(value)\(sign)").monospacedDigit()
            .foregroundStyle(WidgetTone(tone: plan.state.marked ? .alert : plan.stale ? .quiet : .plain))
            .lineLimit(1).fixedSize()
    }
}

// The clock of an old reading, the triangle of a low plan, or both.
private struct WidgetSign: View {
    let plan: WidgetPlan
    let size: CGFloat
    var dated = true

    var body: some View {
        let old = plan.stale && dated
        if old || plan.state.marked {
            HStack(spacing: 4) {
                if old { Self.old(size, passive: plan.passive) }
                if plan.state.marked { Self.low(size) }
            }
        }
    }

    static func old(_ size: CGFloat, passive: Bool) -> some View { sign("clock", size, passive ? .quiet : .warning) }
    static func low(_ size: CGFloat) -> some View { sign("exclamationmark.triangle.fill", size, .alert) }

    private static func sign(_ symbol: String, _ size: CGFloat, _ tone: WidgetTone.Tone) -> some View {
        Image(systemName: symbol).font(.system(size: size, weight: .semibold))
            .foregroundStyle(WidgetTone(tone: tone)).accessibilityHidden(true)
    }
}

// The provider's own mark, in its own colour.
struct WidgetLogo: View {
    let plan: WidgetPlan
    let size: CGFloat
    @Environment(\.colorScheme) private var scheme
    @Environment(\.widgetRenderingMode) private var mode

    var body: some View {
        let tint = mode == .fullColor ? plan.tint(dark: scheme == .dark) : .primary
        ZStack {
            RoundedRectangle(cornerRadius: size * 0.3, style: .continuous).fill(tint.opacity(0.16))
            WidgetMark(plan: plan, side: size * 0.62, tint: tint)
        }
        .frame(width: size, height: size)
        .widgetAccentable()
    }

    // Drawn once into a small picture: a widget is archived, and a plain
    // bitmap survives that where a file-backed vector image may not.
    @MainActor private static var drawn: [String: CGImage?] = [:]

    @MainActor static func image(_ id: String) -> CGImage? {
        let base = accountBaseID(id)
        if let mark = drawn[base] { return mark }
        let mark = draw(base)
        drawn[base] = mark
        return mark
    }

    @MainActor private static func draw(_ id: String) -> CGImage? {
        guard let mark = BrandAssets.image(for: id), mark.size.width > 0, mark.size.height > 0 else { return nil }
        let side = 48, scale = CGFloat(side) / max(mark.size.width, mark.size.height)
        guard let context = CGContext(data: nil, width: side, height: side, bitsPerComponent: 8, bytesPerRow: 0,
                                      space: CGColorSpace(name: CGColorSpace.sRGB)!,
                                      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
        let width = mark.size.width * scale, height = mark.size.height * scale
        let graphics = NSGraphicsContext(cgContext: context, flipped: false)
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = graphics
        mark.draw(in: NSRect(x: (CGFloat(side) - width) / 2, y: (CGFloat(side) - height) / 2, width: width, height: height))
        NSGraphicsContext.restoreGraphicsState()
        return context.makeImage()
    }
}

private struct WidgetMark: View {
    let plan: WidgetPlan
    let side: CGFloat
    let tint: Color

    var body: some View {
        if let mark = WidgetLogo.image(plan.id) {
            Image(decorative: mark, scale: 3).renderingMode(.template).resizable().scaledToFit()
                .frame(width: side, height: side).foregroundStyle(tint)
        } else {
            Text(verbatim: String(plan.pool.name.prefix(1))).font(.system(size: side * 0.85, weight: .bold)).foregroundStyle(tint)
        }
    }
}

// One limit's remaining share. It keeps its plan's colour in every state.
private struct WidgetArc: View {
    let remaining: Double
    let tint: Color
    let line: CGFloat

    var body: some View {
        let share = max(0, min(100, remaining)) / 100
        ZStack {
            Circle().stroke(tint.opacity(0.2), lineWidth: line)
            if share > 0 {
                Circle().trim(from: 0, to: share)
                    .stroke(tint, style: StrokeStyle(lineWidth: line, lineCap: share >= 0.9995 ? .butt : .round))
                    .rotationEffect(.degrees(-90))
            }
        }
        .padding(line / 2)
        // A dial turns the same way in every language.
        .environment(\.layoutDirection, .leftToRight)
    }
}

// The limits on one allowance, the longest window outside, as on the card.
private struct WidgetRings: View {
    let plan: WidgetPlan
    let side: CGFloat
    let line: CGFloat
    let gap: CGFloat
    @Environment(\.colorScheme) private var scheme
    @Environment(\.widgetRenderingMode) private var mode

    var body: some View {
        let tint = mode == .fullColor ? plan.tint(dark: scheme == .dark) : .primary
        // Three rings are a little thinner, to leave the middle open.
        let line = plan.rings.count > 2 ? line * 0.82 : line
        ZStack {
            ForEach(Array(plan.rings.enumerated()), id: \.offset) { index, limit in
                WidgetArc(remaining: limit.remaining, tint: tint, line: line).padding(CGFloat(index) * (line + gap))
                    .opacity(plan.pool.stale || limit.stale == true ? 0.45 : 1)
            }
        }
        .frame(width: side, height: side)
        .widgetAccentable()
    }
}

// On a list the ring goes around the plan's mark: one shape says who and how
// much, and the number beside it says the same limit.
private struct WidgetRingedLogo: View {
    let plan: WidgetPlan
    let side: CGFloat
    @Environment(\.colorScheme) private var scheme
    @Environment(\.widgetRenderingMode) private var mode

    var body: some View {
        let tint = mode == .fullColor ? plan.tint(dark: scheme == .dark) : .primary
        ZStack {
            WidgetArc(remaining: plan.lead.remaining, tint: tint, line: side * 0.125)
                .opacity(plan.stale ? 0.45 : 1)
            WidgetMark(plan: plan, side: side * 0.44, tint: tint)
        }
        .frame(width: side, height: side)
        .widgetAccentable()
    }
}

// MARK: - Words

// French sets a narrow no-break space before the sign, as the app does.
private var percentSign: String { AppLanguage.current == .french ? "\u{202F}%" : "%" }

// Inside a line that is read right to left the sign stays behind its number,
// as it does in the figures that stand alone.
private func percent(_ value: Double) -> String {
    let figure = "\(Int(value.rounded()))" + percentSign
    return AppLanguage.current.layoutDirection == .rightToLeft ? "\u{2066}" + figure + "\u{2069}" : figure
}

private extension WidgetLimit {
    // The widget stands on its own, so its one large number says that it is
    // what is left, not what is used.
    var left: String {
        guard allowance == nil else { return name }
        switch caption {
        case "This week": return tr("Left this week")
        case "This month": return tr("Left this month")
        case "This session": return tr("Left this session")
        case "": return tr("Remaining")
        default: return name
        }
    }

    // The same where a language needs more room for it than there is.
    var leftInShort: String { phrases([tr("Remaining"), shortName]) }
}

extension WidgetPlan {
    func tint(dark: Bool) -> Color {
        BrandAssets.tint(id: pool.id, fallback: pool.accent ?? "", dark: dark)
    }

    // The colour of the line that says how the plan is doing.
    var tone: WidgetTone.Tone {
        state.marked ? .alert : state == .fast || stale && !passive ? .warning : stale ? .quiet : .plain
    }

    // Another of the plan's limits, beside the one that speaks for it: the
    // allowance is named only where it is a different one.
    func short(_ limit: WidgetLimit) -> String {
        (limit.pool == lead.pool ? trLimitName(limit.tag) : limit.shortName) + " " + percent(limit.remaining)
    }

    func spoken(at date: Date) -> String {
        let limits = [lead] + others
        return ([pool.name] + limits.map { ($0.name.isEmpty ? "" : $0.name + " ") + tr("%@ remaining", percent($0.remaining)) }
            + lines(at: date)).joined(separator: ", ")
    }
}

extension WidgetBalance {
    var text: String {
        let amount = value.formatted(.number.precision(.fractionLength(0...2)).locale(AppLanguage.current.locale))
        switch unit.uppercased() {
        case "USD": return "$" + value.formatted(.number.precision(.fractionLength(2)).locale(AppLanguage.current.locale))
        case "CNY": return "¥" + value.formatted(.number.precision(.fractionLength(2)).locale(AppLanguage.current.locale))
        case "CREDITS", "": return amount
        default: return amount + " " + unit.uppercased()
        }
    }
}
