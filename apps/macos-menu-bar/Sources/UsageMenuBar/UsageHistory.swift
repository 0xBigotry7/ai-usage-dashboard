import Charts
import Foundation
import SwiftUI

// How far back a trend chart looks. The collector keeps 31 days of readings.
enum HistoryRange: String, CaseIterable, Identifiable {
    case day, week, month

    static let preferenceKey = "historyRange"

    var id: String { rawValue }

    var hours: Int {
        switch self {
        case .day: return 24
        case .week: return 168
        case .month: return 720
        }
    }

    var title: String {
        switch self {
        case .day: return tr("24 hours")
        case .week: return tr("7 days")
        case .month: return tr("30 days")
        }
    }

    // Readings come five minutes apart; a longer range is drawn from one
    // reading per bucket so a month stays light to draw.
    var bucket: TimeInterval {
        switch self {
        case .day: return 300
        case .week: return 1_800
        case .month: return 7_200
        }
    }

    // A silence longer than this (the Mac asleep, the source signed out)
    // breaks the line instead of bridging it.
    var gap: TimeInterval { max(bucket * 3, 9_000) }

    // How close to the pointer a reading must be to be listed for it.
    var reach: TimeInterval { max(bucket * 2, 1_800) }

    static func stored(_ raw: String) -> HistoryRange { HistoryRange(rawValue: raw) ?? .week }
}

struct HistoryPoint: Identifiable, Sendable {
    let date: Date
    // What was left of the limit, in percent: the chart draws what the cards show.
    let left: Double
    var id: Date { date }
}

// Every limit's past readings, from the collector's history. One range is
// held at a time, and read again once it is five minutes old.
@MainActor
final class UsageHistory: ObservableObject {
    static let shared = UsageHistory()
    typealias Fetch = @Sendable (URLRequest) async throws -> (Data, URLResponse)
    private let fetch: Fetch

    init(fetch: @escaping Fetch = { try await URLSession.shared.data(for: $0) }) {
        self.fetch = fetch
    }

    @Published private(set) var range: HistoryRange?
    @Published private(set) var failed = false
    @Published private var series: [String: [HistoryPoint]] = [:]
    private var loadedAt: Date?
    // Counts what was asked for, also when it is still held, so that an answer to
    // anything earlier is dropped.
    private var latest = 0

    nonisolated static func key(_ provider: String, _ window: String) -> String { "\(provider)/\(window)" }

    // As held, whatever the range; `isReading` says whether that is the one wanted.
    func points(_ provider: String, _ window: String) -> [HistoryPoint] {
        series[Self.key(provider, window)] ?? []
    }

    // Until a range is first read, what is held belongs to another range or to none.
    func isReading(_ wanted: HistoryRange) -> Bool { range != wanted }

    func load(_ wanted: HistoryRange, demo providers: [UsageProvider]) async {
        guard !Task.isCancelled else { return }
        latest += 1
        let this = latest
        // A detail page asks for just one account in demo mode. Do not
        // reuse that subset when the user opens the full history page.
        if ProcessInfo.processInfo.arguments.contains("--demo") {
            series = demoHistory(providers, range: wanted)
            finish(wanted)
            return
        }
        if range == wanted, !failed, let loadedAt, (0..<300).contains(Date().timeIntervalSince(loadedAt)) { return }
        guard let url = URL(string: "http://127.0.0.1:4317/api/history?hours=\(wanted.hours)") else { return }
        // The next collector update retries a failed range. While switching
        // ranges that retry must not supersede the user's newer request.
        let replacingFailure = failed && range != wanted
        if replacingFailure { failed = false }
        defer {
            if replacingFailure, this == latest, Task.isCancelled { failed = true }
        }
        var request = URLRequest(url: url)
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.timeoutInterval = 15
        do {
            let (data, response) = try await fetch(request)
            guard this == latest, !Task.isCancelled else { return }
            guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
                throw URLError(.badServerResponse)
            }
            let bucket = wanted.bucket
            let read = try await Task.detached(priority: .userInitiated) {
                try UsageHistory.decode(data, bucket: bucket)
            }.value
            guard this == latest, !Task.isCancelled else { return }
            series = read
            finish(wanted)
        } catch {
            // Given up for another range, or with the page that asked: that is
            // no failure, and whoever asked last sets what is shown.
            guard this == latest, !Task.isCancelled else { return }
            NSLog("Usage history read failed: %@", String(describing: error))
            // An older range is kept on screen only if it is the one asked for.
            if range != wanted { series = [:]; range = wanted; loadedAt = nil }
            failed = true
        }
    }

    private func finish(_ wanted: HistoryRange) {
        range = wanted
        loadedAt = Date()
        failed = false
    }

    // The readings, one per bucket (the last one in it), per limit.
    nonisolated static func decode(_ data: Data, bucket: TimeInterval) throws -> [String: [HistoryPoint]] {
        struct Row: Decodable {
            let providerId: String
            let windowId: String
            let usedPercent: Double?
            let capturedAt: String
        }
        struct Payload: Decodable { let points: [LossyDecodable<Row>] }
        guard bucket.isFinite, bucket > 0 else { throw URLError(.cannotParseResponse) }
        let rows = try JSONDecoder().decode(Payload.self, from: data).points
        var grouped: [String: [Double: HistoryPoint]] = [:]
        var valid = rows.isEmpty
        for item in rows {
            guard let row = item.value, !row.providerId.isEmpty, !row.windowId.isEmpty,
                  let date = UsageTimestamp.parse(row.capturedAt) else { continue }
            valid = true
            guard let used = row.usedPercent, used.isFinite else { continue }
            // A bucket chooses which sample to keep. Drawing at its start
            // could move a reset nearly two hours earlier in the month view.
            let slot = (date.timeIntervalSince1970 / bucket).rounded(.down)
            guard slot.isFinite else { continue }
            let key = key(row.providerId, row.windowId)
            if let saved = grouped[key]?[slot], saved.date > date { continue }
            grouped[key, default: [:]][slot] = HistoryPoint(date: date, left: max(0, min(100, 100 - used)))
        }
        guard valid else { throw URLError(.cannotParseResponse) }
        return grouped.mapValues { $0.values.sorted { $0.date < $1.date } }
    }
}

// Made-up readings for the demo: each limit fills up steadily over its
// cycle and starts again at its reset.
private func demoHistory(_ providers: [UsageProvider], range: HistoryRange) -> [String: [HistoryPoint]] {
    let now = Date()
    var result: [String: [HistoryPoint]] = [:]
    for provider in providers {
        for pool in provider.gauge?.value?.pools ?? [] {
            for ring in pool.rings {
                guard let duration = ring.durationSeconds, duration.isFinite, duration > 0,
                      let reset = parseISO8601(ring.resetsAt) else { continue }
                let start = reset.addingTimeInterval(-duration)
                let rate = ring.usedPercent / max(1, now.timeIntervalSince(start))
                var points: [HistoryPoint] = []
                var time = now.addingTimeInterval(-Double(range.hours) * 3_600)
                while time <= now {
                    // Where `time` falls in its own cycle, counting cycles back from the reset.
                    let into = (time.timeIntervalSince(start)).truncatingRemainder(dividingBy: duration)
                    let elapsed = into < 0 ? into + duration : into
                    points.append(HistoryPoint(date: time, left: max(0, 100 - min(100, rate * elapsed))))
                    time.addTimeInterval(range.bucket)
                }
                result[UsageHistory.key(ring.source, ring.windowId)] = points
            }
        }
    }
    return result
}

// The ticks a date axis has room to label. A label starts at its tick, so one
// too near the end would be cut off. Check the space between actual dates
// from newest to oldest, since local midnights can be 23 or 25 hours apart.
func axisTicks(_ ticks: [Date], from start: Date, to end: Date, plotWidth: CGFloat, labelWidth: CGFloat) -> [Date] {
    guard plotWidth.isFinite, labelWidth > 0, plotWidth > labelWidth, end > start else { return [] }
    let label = end.timeIntervalSince(start) * Double(labelWidth / plotWidth)
    var result: [Date] = []
    for tick in ticks.reversed() where tick >= start && (result.last ?? end).timeIntervalSince(tick) >= label {
        result.append(tick)
    }
    return result.reversed()
}

// One limit's line on a chart.
struct HistorySeries: Identifiable {
    let id: String
    let label: String
    let color: Color
    // 0 for the first limit of an allowance, then 1, 2: each drawn lighter
    // and more broken, so lines of one colour can be told apart.
    let level: Int
    let points: [HistoryPoint]

    var dash: [CGFloat] { level == 0 ? [] : level == 1 ? [5, 2.5] : [1.5, 2.5] }
    var opacity: Double { level == 0 ? 1 : level == 1 ? 0.8 : 0.6 }
}

// A plan's limits as lines, in the order kept for its card: the plan's
// colour (or a second allowance's own), never the alert colour, since the
// chart draws the alert line itself.
@MainActor
func historySeries(for provider: UsageProvider, history: UsageHistory, dark: Bool) -> [HistorySeries] {
    if let (gauge, rows) = keptGauge(provider, order: UserDefaults.standard.string(forKey: KeptOrder.ringsKey(provider.id))) {
        let palette = GaugePalette(provider: provider, gauge: gauge, alertAtUsed: .infinity, dark: dark)
        var seenInPool: [Int: Int] = [:]
        return rows.map { row in
            let level = seenInPool[row.pool, default: 0]
            seenInPool[row.pool] = level + 1
            return HistorySeries(
                id: UsageHistory.key(row.ring.source, row.ring.windowId),
                label: gaugeHeroCaption(gauge, pool: row.pool, ring: row.ring),
                color: palette.text(pool: row.pool, ring: row.ring),
                level: level,
                points: history.points(row.ring.source, row.ring.windowId)
            )
        }
    }
    let tint = providerQuotaTint(provider, dark: dark)
    return provider.windows.filter { $0.usedPercent != nil }.enumerated().map { offset, window in
        HistorySeries(
            id: UsageHistory.key(provider.id, window.id), label: trLimitName(window.label),
            color: tint, level: min(offset, 2), points: history.points(provider.id, window.id)
        )
    }
}

// What was left of each limit over the chosen range, with the alert line
// across it. Pointing at the chart lists the readings at that moment.
struct HistoryChart: View {
    let series: [HistorySeries]
    let range: HistoryRange
    // The alert threshold as a share left, to match the lines.
    let alertLeft: Double
    var height: CGFloat = 150
    var reading = false
    @State private var pointed: Date?
    @State private var width: CGFloat = 0

    // Room for one date or time on the axis in any of the app's languages, and
    // for the percentages down the side.
    private let tickLabelWidth: CGFloat = 60
    private let sideAxisWidth: CGFloat = 44

    private struct Segment: Identifiable {
        let id: String
        let series: HistorySeries
        let points: [HistoryPoint]
    }

    var body: some View {
        // Read once per drawing, so the axis and the lines agree on "now".
        let end = Date()
        let start = end.addingTimeInterval(-Double(range.hours) * 3_600)
        let segments = segments(from: start)
        VStack(alignment: .leading, spacing: 7) {
            if reading {
                ProgressView().controlSize(.small)
                    .frame(maxWidth: .infinity, minHeight: height)
            } else if segments.isEmpty {
                Text(tr("No readings in this period yet"))
                    .font(.system(size: 11)).foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, minHeight: height)
            } else {
                chart(segments, start: start, end: end).frame(height: height)
            }
            legend
        }
    }

    private func chart(_ segments: [Segment], start: Date, end: Date) -> some View {
        Chart {
            RuleMark(y: .value("Alert", alertLeft))
                .foregroundStyle(gaugeAlertColor.opacity(0.6))
                .lineStyle(StrokeStyle(lineWidth: 1, dash: [3, 3]))
            ForEach(segments) { segment in
                let line = segment.series
                ForEach(segment.points) { point in
                    LineMark(
                        x: .value("Time", point.date),
                        y: .value("Left", point.left),
                        series: .value("Line", segment.id)
                    )
                    .foregroundStyle(line.color.opacity(line.opacity))
                    .lineStyle(StrokeStyle(lineWidth: line.level == 0 ? 1.8 : 1.4, lineCap: .round, dash: line.dash))
                }
                if segment.points.count == 1, let only = segment.points.first {
                    PointMark(x: .value("Time", only.date), y: .value("Left", only.left))
                        .foregroundStyle(line.color.opacity(line.opacity))
                        .symbolSize(12)
                }
            }
            if let pointed {
                RuleMark(x: .value("Time", pointed))
                    .foregroundStyle(Color.primary.opacity(0.35))
                    .lineStyle(StrokeStyle(lineWidth: 1))
                    .annotation(position: .top, alignment: .center, spacing: 2,
                                overflowResolution: .init(x: .fit(to: .chart), y: .disabled)) {
                        readings(at: pointed)
                    }
            }
        }
        .chartXScale(domain: start...end)
        .chartYScale(domain: 0...100)
        .chartLegend(.hidden)
        .chartYAxis {
            AxisMarks(position: .leading, values: [0, 50, 100]) { value in
                AxisGridLine().foregroundStyle(Color.primary.opacity(0.12))
                AxisValueLabel { if let left = value.as(Double.self) { Text(formatPercent(left)) } }
            }
        }
        .chartXAxis {
            AxisMarks(values: ticks(from: start, to: end)) { _ in
                AxisGridLine().foregroundStyle(Color.primary.opacity(0.08))
                AxisValueLabel(format: range == .day
                    ? .dateTime.hour().minute().locale(AppLanguage.current.locale)
                    : .dateTime.month(.defaultDigits).day().locale(AppLanguage.current.locale))
            }
        }
        .chartOverlay { proxy in
            GeometryReader { geometry in
                Rectangle().fill(.clear).contentShape(Rectangle())
                    .onContinuousHover { phase in
                        switch phase {
                        case .active(let location):
                            guard let plot = proxy.plotFrame else { return }
                            let x = location.x - geometry[plot].origin.x
                            pointed = proxy.value(atX: x, as: Date.self).map { min(max($0, start), end) }
                        case .ended:
                            pointed = nil
                        }
                    }
            }
        }
        .accessibilityLabel(tr("Trend of what is left"))
        .onGeometryChange(for: CGFloat.self, of: \.size.width) { width = $0 }
    }

    // Every six hours over a day, every midnight over a week, every seventh
    // midnight over a month.
    private func ticks(from start: Date, to end: Date) -> [Date] {
        let calendar = Calendar.current
        let step: (Calendar.Component, Int) = range == .day ? (.hour, 6) : (.day, range == .week ? 1 : 7)
        var tick = calendar.startOfDay(for: start)
        var ticks: [Date] = []
        while tick <= end {
            if tick >= start { ticks.append(tick) }
            guard let next = calendar.date(byAdding: step.0, value: step.1, to: tick), next > tick else { break }
            tick = next
        }
        return axisTicks(ticks, from: start, to: end, plotWidth: width - sideAxisWidth, labelWidth: tickLabelWidth)
    }

    // Each line cut where its readings stop for a while.
    private func segments(from start: Date) -> [Segment] {
        series.flatMap { line -> [Segment] in
            var runs: [[HistoryPoint]] = []
            var current: [HistoryPoint] = []
            for point in line.points where point.date >= start {
                if let last = current.last, point.date.timeIntervalSince(last.date) > range.gap {
                    runs.append(current)
                    current = []
                }
                current.append(point)
            }
            if !current.isEmpty { runs.append(current) }
            return runs.enumerated().map { Segment(id: "\(line.id)#\($0.offset)", series: line, points: $0.element) }
        }
    }

    // A line's reading by the pointer, unless the closest one is too far off to
    // speak for that moment.
    private func nearest(_ line: HistorySeries, to date: Date) -> HistoryPoint? {
        let closest = line.points.min { abs($0.date.timeIntervalSince(date)) < abs($1.date.timeIntervalSince(date)) }
        guard let closest, abs(closest.date.timeIntervalSince(date)) <= range.reach else { return nil }
        return closest
    }

    // The little table that follows the pointer.
    private func readings(at date: Date) -> some View {
        let found = series.compactMap { line in nearest(line, to: date).map { (line, $0) } }
        return VStack(alignment: .leading, spacing: 2) {
            Text(date.formatted(.dateTime.month(.abbreviated).day().hour().minute().locale(AppLanguage.current.locale)))
                .foregroundStyle(.secondary)
            if found.isEmpty {
                Text(tr("No reading at this time"))
            }
            ForEach(found, id: \.0.id) { line, point in
                HStack(spacing: 5) {
                    Capsule().fill(line.color.opacity(line.opacity)).frame(width: 9, height: 3)
                    Text(line.label)
                    Text(formatPercent(point.left)).fontWeight(.semibold).monospacedDigit()
                }
            }
        }
        .font(.system(size: 10))
        .padding(.horizontal, 7).padding(.vertical, 5)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 6))
        .fixedSize()
    }

    private var legend: some View {
        FlowLayout(spacing: 12, lineSpacing: 4) {
            // A limit with no reading in the range has no line to name.
            ForEach(series.filter { !$0.points.isEmpty }) { line in
                HStack(spacing: 5) {
                    LegendStroke(color: line.color.opacity(line.opacity), dash: line.dash)
                    Text(line.label)
                }
            }
            HStack(spacing: 5) {
                LegendStroke(color: gaugeAlertColor.opacity(0.7), dash: [3, 3])
                Text(tr("Alert line (%@ left)", formatPercent(alertLeft)))
            }
        }
        .font(.system(size: 10))
        .foregroundStyle(.secondary)
    }
}

// A short sample of a line, dashed the way it is drawn.
private struct LegendStroke: View {
    let color: Color
    let dash: [CGFloat]

    var body: some View {
        Path { path in
            path.move(to: CGPoint(x: 0, y: 1.5))
            path.addLine(to: CGPoint(x: 14, y: 1.5))
        }
        .stroke(color, style: StrokeStyle(lineWidth: 2.2, lineCap: .round, dash: dash))
        .frame(width: 14, height: 3)
    }
}

// The 24 hours / 7 days / 30 days choice above a chart.
struct HistoryRangeChooser: View {
    @Binding var raw: String

    var body: some View {
        ChoiceStrip(
            options: HistoryRange.allCases, selected: HistoryRange.stored(raw),
            title: \.title, help: \.title,
            choose: { raw = $0.rawValue }
        )
        .font(.system(size: 11))
    }
}

// Items left to right, wrapping onto a new line where they run out of room.
struct FlowLayout: Layout {
    var spacing: CGFloat = 8
    var lineSpacing: CGFloat = 6

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width ?? .infinity
        var x: CGFloat = 0, y: CGFloat = 0, line: CGFloat = 0, widest: CGFloat = 0
        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if x > 0, x + size.width > width {
                y += line + lineSpacing
                x = 0
                line = 0
            }
            x += size.width + spacing
            line = max(line, size.height)
            widest = max(widest, x - spacing)
        }
        return CGSize(width: proposal.width ?? widest, height: y + line)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var x = bounds.minX, y = bounds.minY, line: CGFloat = 0
        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if x > bounds.minX, x + size.width > bounds.maxX {
                y += line + lineSpacing
                x = bounds.minX
                line = 0
            }
            subview.place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(size))
            x += size.width + spacing
            line = max(line, size.height)
        }
    }
}
