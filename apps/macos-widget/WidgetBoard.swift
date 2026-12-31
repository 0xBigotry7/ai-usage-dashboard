import AppKit
import SwiftUI
import WidgetKit

// The widget's three sizes. Small is the plan that needs a look first; medium
// and large are lists, one plan to a line. A single plan is no list: medium
// shows it as small does. The layout is the same in every state, so nothing
// jumps when a reading comes in.
//
// A widget on the desktop loses its colours while a window is in front, and
// the user can choose a single tint for all of them. So a low plan has a sign
// and a sentence besides its red number, and an old one has a clock.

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
        Group {
            if plans.isEmpty {
                WidgetEmpty(reading: reading, size: size)
            } else if size == .small || size == .medium && plans.count == 1 {
                WidgetOne(plan: plans[0], date: reading.date, wide: size != .small)
            } else {
                WidgetList(reading: reading, plans: plans, size: size)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .environment(\.layoutDirection, AppLanguage.current.layoutDirection)
        .environment(\.locale, AppLanguage.current.locale)
    }
}

// MARK: - Small

private struct WidgetOne: View {
    let plan: WidgetPlan
    let date: Date
    // Room to name the other limits, which small has only as rings.
    let wide: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 6) {
                WidgetLogo(plan: plan, size: 20)
                // The tier is the first thing to go when the name needs the
                // room, then the provider, whose mark stands beside it.
                ViewThatFits(in: .horizontal) {
                    HStack(alignment: .firstTextBaseline, spacing: 5) {
                        title(cardShortName(plan.pool.name))
                        if let tier = plan.pool.plan, !tier.isEmpty {
                            Text(tier).font(.system(size: 11)).foregroundStyle(.secondary).lineLimit(1)
                        }
                    }
                    title(cardShortName(plan.pool.name))
                    title(plan.pool.name.range(of: " · ").map { String(plan.pool.name[$0.upperBound...]) } ?? cardShortName(plan.pool.name))
                }
                Spacer(minLength: 0)
                WidgetSign(plan: plan, size: 12)
            }
            Spacer(minLength: 4)
            HStack(alignment: .center, spacing: 4) {
                VStack(alignment: .leading, spacing: 1) {
                    WidgetPercent(plan: plan, size: 34)
                    // Set sizes, not a scale: a line that may shrink is drawn
                    // small here even where it has the room.
                    ViewThatFits(in: .horizontal) {
                        Text(plan.lead.left)
                        Text(plan.lead.name)
                        Text(plan.lead.name).font(.system(size: 10))
                        Text(plan.lead.shortName)
                    }
                    .font(.system(size: 11)).foregroundStyle(.secondary).lineLimit(1)
                }
                Spacer(minLength: 0)
                if wide {
                    VStack(alignment: .trailing, spacing: 3) {
                        ForEach(Array(plan.others.prefix(3).enumerated()), id: \.offset) { _, limit in
                            Text(phrases([plan.short(limit)])).lineLimit(1)
                        }
                    }
                    .font(.system(size: 11)).monospacedDigit().foregroundStyle(.secondary)
                    .padding(.trailing, 10)
                }
                WidgetRings(plan: plan, side: 56, line: 7.25, gap: 2)
            }
            Spacer(minLength: 4)
            Text(plan.line(at: date)).font(.system(size: 12, weight: .semibold))
                .foregroundStyle(WidgetInk.line(plan)).lineLimit(1).minimumScaleFactor(0.75)
            Text(plan.resetLine(at: date)).font(.system(size: 11)).foregroundStyle(.secondary)
                .lineLimit(1).minimumScaleFactor(0.75)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(plan.spoken(at: date))
    }

    private func title(_ words: String) -> some View {
        Text(words).font(.system(size: 13, weight: .semibold)).lineLimit(1)
    }
}

// MARK: - Medium and large

private struct WidgetList: View {
    let reading: WidgetReading
    let plans: [WidgetPlan]
    let size: WidgetSize
    @Environment(\.widgetLinks) private var links

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            header.frame(height: 20, alignment: .top)
            ForEach(plans.prefix(size.lines)) { plan in
                let line = WidgetLine(plan: plan, date: reading.date, tall: size == .large, dated: !reading.offline)
                Group {
                    if links { Link(destination: WidgetBoard.page(plan)) { line } } else { line }
                }
                .frame(maxHeight: size == .large ? 50 : .infinity)
            }
            if size == .large {
                Spacer(minLength: 0)
                if !reading.balances.isEmpty { balances }
            }
        }
        .padding(.bottom, size == .large ? 0 : -3)
    }

    // The plan the list opens with, if it needs a thought. That all is well is
    // said only when every plan was read lately and lasts until its reset.
    private var header: some View {
        let first = plans[0]
        let old = reading.offline || first.stale
        let news = !old && first.pace.isNews
        let calm = plans.allSatisfy { !$0.stale && $0.state == .steady }
        // Under a long name the bare line has to do: the first row is the plan.
        let words = old ? [tr("Last reading")]
            : news ? first.pace.sentences(about: first.pool.name, part: first.lead.part) + [first.pace.line]
            : [calm ? tr("All on pace") : tr("Quota remaining")]
        return HStack(spacing: 5) {
            if news { WidgetSign(plan: first, size: 11) }
            ViewThatFits(in: .horizontal) {
                ForEach(words, id: \.self) { Text($0).minimumScaleFactor(0.8) }
            }
            .font(.system(size: 13, weight: .semibold)).lineLimit(1)
            Spacer(minLength: 6)
            if let answered = reading.answered {
                if old { Image(systemName: "clock").font(.system(size: 10)).foregroundStyle(.secondary).accessibilityHidden(true) }
                Text(answered.formatted(.dateTime.hour().minute().locale(AppLanguage.current.locale)))
                    .font(.system(size: 11)).monospacedDigit().foregroundStyle(.secondary).fixedSize()
            }
        }
        .accessibilityElement(children: .combine)
    }

    // As many as fit, and by their marks alone before one is left out. An
    // amount is never cut short.
    private var balances: some View {
        ViewThatFits(in: .horizontal) {
            balances(3, named: true)
            balances(3, named: false)
            balances(2, named: false)
            balances(1, named: false)
        }
        .font(.system(size: 11)).foregroundStyle(.secondary)
    }

    private func balances(_ count: Int, named: Bool) -> some View {
        HStack(spacing: 12) {
            ForEach(reading.balances.prefix(count)) { balance in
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
    // Whether an old reading is dated here: with the collector away every one
    // is, and the line at the top has said so.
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
                    if dated || !plan.stale { WidgetSign(plan: plan, size: 11) }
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
    // out whole: half a number is a wrong one.
    private var captions: [String] {
        let old = plan.stale && dated
        let first = old ? plan.line(at: date) : plan.lead.name
        let others = plan.others.prefix(2).map(plan.short)
        let forms: [[String]] = tall ? (0...others.count).reversed().map { [first] + others.prefix($0) }
            : old ? [[first]] : [[first, plan.resetLine(at: date)], [first, plan.resetIn(at: date) ?? ""], [first]]
        return forms.map { phrases($0) }.filter { !$0.isEmpty }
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

    @MainActor static func line(_ plan: WidgetPlan) -> some ShapeStyle {
        WidgetTone(tone: plan.stale || plan.state == .fast ? .warning : plan.state.marked ? .alert : .plain)
    }
}

// Text in the alert or warning colour where there are colours.
struct WidgetTone: ShapeStyle {
    enum Tone { case plain, alert, warning, old }
    let tone: Tone

    func resolve(in environment: EnvironmentValues) -> some ShapeStyle {
        let dark = environment.colorScheme == .dark
        let colours = environment.widgetRenderingMode == .fullColor
        return switch tone {
        case .alert where colours: AnyShapeStyle(WidgetInk.alert(dark: dark))
        case .warning where colours: AnyShapeStyle(WidgetInk.warning(dark: dark))
        case .old: AnyShapeStyle(.secondary)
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
            .foregroundStyle(WidgetTone(tone: plan.stale ? .old : plan.state.marked ? .alert : .plain))
            .lineLimit(1).fixedSize()
    }
}

private struct WidgetSign: View {
    let plan: WidgetPlan
    let size: CGFloat

    var body: some View {
        if plan.stale {
            Image(systemName: "clock").font(.system(size: size, weight: .semibold))
                .foregroundStyle(WidgetTone(tone: .warning)).accessibilityHidden(true)
        } else if plan.state.marked {
            Image(systemName: "exclamationmark.triangle.fill").font(.system(size: size, weight: .semibold))
                .foregroundStyle(WidgetTone(tone: .alert)).accessibilityHidden(true)
        }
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
            }
        }
        .frame(width: side, height: side)
        .opacity(plan.stale ? 0.45 : 1)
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
}

extension WidgetPlan {
    func tint(dark: Bool) -> Color {
        BrandAssets.tint(id: pool.id, fallback: pool.accent ?? "", dark: dark)
    }

    // How the plan is doing, or how old its reading is.
    func line(at date: Date) -> String {
        guard stale else { return pace.state == .out ? tr("Used up") : pace.measured || pace.state.marked ? pace.line : tr("Remaining") }
        guard let read = pool.readDate, read < date else { return tr("Last reading") }
        return tr("Read %@ ago", roughDuration(date.timeIntervalSince(read)))
    }

    func resetLine(at date: Date) -> String {
        guard let reset = lead.resetDate else { return lead.remaining >= 99.5 ? "" : tr("Reset time unavailable") }
        // Only the day is known: name it, and count nothing down.
        if lead.dayOnly { return tr("Resets %@", day(before: reset)) }
        let left = localizedShortDuration(reset.timeIntervalSince(date))
        return !stale && pace.state == .out ? tr("Back in %@", left) : tr("Resets in %@", left)
    }

    // The same as short as it goes, for a column under a number.
    func resetIn(at date: Date) -> String? {
        guard let reset = lead.resetDate, reset > date else { return nil }
        return lead.dayOnly ? day(before: reset) : localizedShortDuration(reset.timeIntervalSince(date))
    }

    // A limit that only knows the day of its reset counts until that day is
    // over; its date is the day itself.
    private func day(before end: Date) -> String {
        (Calendar.current.date(byAdding: .day, value: -1, to: end) ?? end)
            .formatted(.dateTime.month(.abbreviated).day().locale(AppLanguage.current.locale))
    }

    // Another of the plan's limits, beside the one that speaks for it: the
    // allowance is named only where it is a different one.
    func short(_ limit: WidgetLimit) -> String {
        (limit.pool == lead.pool ? trLimitName(limit.tag) : limit.shortName) + " " + percent(limit.remaining)
    }

    func spoken(at date: Date) -> String {
        let limits = [lead] + others
        return ([pool.name] + limits.map { ($0.name.isEmpty ? "" : $0.name + " ") + tr("%@ remaining", percent($0.remaining)) }
            + [line(at: date), resetLine(at: date)]).filter { !$0.isEmpty }.joined(separator: ", ")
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
