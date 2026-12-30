import Charts
import Foundation
import SwiftUI

// How far back a trend chart looks. Long-term collectors retain multi-month
// and multi-year rollups; shorter collectors simply return what they have.
enum HistoryRange: String, CaseIterable, Identifiable {
    case day, week, month, quarter, year, all

    static let preferenceKey = "historyRange"

    var id: String { rawValue }

    var hours: Int {
        switch self {
        case .day: return 24
        case .week: return 168
        case .month: return 720
        case .quarter: return 2_160
        case .year: return 8_760
        case .all: return 8_760
        }
    }

    // Value passed to `/api/history?hours=...`.
    var queryValue: String {
        switch self {
        case .all: return "all"
        default: return "\(hours)"
        }
    }

    var title: String {
        switch self {
        case .day: return tr("24 hours")
        case .week: return tr("7 days")
        case .month: return tr("30 days")
        case .quarter: return tr("90 days")
        case .year: return tr("1 year")
        case .all: return tr("All time")
        }
    }

    // Readings come five minutes apart; longer ranges keep one reading per
    // bucket so multi-month and full-year charts stay responsive and legible.
    var bucket: TimeInterval {
        switch self {
        case .day: return 300
        case .week: return 1_800
        case .month: return 7_200
        case .quarter: return 21_600
        case .year: return 43_200
        case .all: return 21_600
        }
    }

    // A silence longer than this ends the solid measured curve; gaps up to
    // 48 hours without a quota reset are bridged with a soft dashed line.
    var gap: TimeInterval {
        switch self {
        case .day: return 9_000        // 2.5 hours
        case .week: return 10_800      // 3 hours
        case .month: return 21_600     // 6 hours
        case .quarter: return 43_200   // 12 hours
        case .year: return 86_400      // 24 hours
        case .all: return 86_400       // 24 hours
        }
    }

    // How close to the pointer a reading must be to be listed for it.
    var reach: TimeInterval { max(bucket * 2, 1_800) }

    static func stored(_ raw: String) -> HistoryRange { HistoryRange(rawValue: raw) ?? .week }
}

// Upward jump in remaining percentage that marks a quota cycle reset.
let historyResetJumpThreshold: Double = 15.0
// Longest Mac-sleep gap bridged softly when no reset happened.
let historySleepBridgeLimit: TimeInterval = 48 * 3_600

struct HistoryPoint: Identifiable, Sendable, Equatable {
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
    private var includesCloud = false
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
        let cloud = providers.contains(where: \.isCloudCard)
        let options = cloud ? "&includeCloud=1" : ""
        if includesCloud == cloud, range == wanted, !failed, let loadedAt, (0..<300).contains(Date().timeIntervalSince(loadedAt)) { return }
        guard let url = URL(string: "http://127.0.0.1:4317/api/history?hours=\(wanted.queryValue)\(options)") else { return }
        // The next collector update retries a failed range. While switching
        // ranges that retry must not supersede the user's newer request.
        let replacingFailure = failed && range != wanted
        if replacingFailure { failed = false }
        defer {
            if replacingFailure, this == latest, Task.isCancelled { failed = true }
        }
        do {
            var request = URLRequest(url: url)
            request.cachePolicy = .reloadIgnoringLocalCacheData
            request.timeoutInterval = 15
            var (data, response) = try await fetch(request)
            guard this == latest, !Task.isCancelled else { return }
            // Older collectors that only accept numeric `hours` answer 400 for `hours=all`.
            if wanted == .all, let http = response as? HTTPURLResponse, http.statusCode == 400 || http.statusCode == 422,
               let fallbackURL = URL(string: "http://127.0.0.1:4317/api/history?hours=\(wanted.hours)\(options)") {
                var fallback = URLRequest(url: fallbackURL)
                fallback.cachePolicy = .reloadIgnoringLocalCacheData
                fallback.timeoutInterval = 15
                (data, response) = try await fetch(fallback)
                guard this == latest, !Task.isCancelled else { return }
            }
            guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
                throw URLError(.badServerResponse)
            }
            let bucket = wanted.bucket
            let read = try await Task.detached(priority: .userInitiated) {
                try UsageHistory.decode(data, bucket: bucket)
            }.value
            guard this == latest, !Task.isCancelled else { return }
            series = read
            includesCloud = cloud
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
        var rawByKey: [String: [HistoryPoint]] = [:]
        var valid = rows.isEmpty
        for item in rows {
            guard let row = item.value, !row.providerId.isEmpty, !row.windowId.isEmpty,
                  let date = UsageTimestamp.parse(row.capturedAt) else { continue }
            valid = true
            guard let used = row.usedPercent, used.isFinite else { continue }
            let key = key(row.providerId, row.windowId)
            rawByKey[key, default: []].append(HistoryPoint(date: date, left: max(0, min(100, 100 - used))))
        }
        guard valid else { throw URLError(.cannotParseResponse) }
        return rawByKey.compactMapValues { points in
            let ordered = points.sorted { $0.date < $1.date }
            var grouped: [Double: [HistoryPoint]] = [:]
            for incoming in ordered {
                // A bucket chooses which sample to keep (the latest in the bucket).
                // Preserve both endpoints only when remaining jumps UP by >= 15%
                // (a quota reset) so server-downsampled long ranges keep sharp resets
                // while normal intra-bucket usage still keeps the latest reading.
                let slot = (incoming.date.timeIntervalSince1970 / bucket).rounded(.down)
                guard slot.isFinite else { continue }
                var existing = grouped[slot] ?? []
                if let last = existing.last {
                    if incoming.left - last.left >= 15 {
                        existing.append(incoming)
                        if existing.count > 2 { existing = [existing.first!, existing.last!] }
                    } else {
                        existing[existing.count - 1] = incoming
                    }
                } else {
                    existing = [incoming]
                }
                grouped[slot] = existing
            }
            let flat = grouped.values.flatMap { $0 }.sorted { $0.date < $1.date }
            return flat.isEmpty ? nil : flat
        }
    }
}

// Made-up readings for the demo: each limit curves organically over its
// cycle, resets crisply at cycle boundaries, and simulates a natural
// overnight Mac sleep pause so bridges and resets look authentic.
private func demoHistory(_ providers: [UsageProvider], range: HistoryRange) -> [String: [HistoryPoint]] {
    let now = Date()
    let calendar = Calendar.current
    let spanHours = range == .all ? 2_160 : range.hours
    var result: [String: [HistoryPoint]] = [:]
    for provider in providers {
        for pool in provider.gauge?.value?.pools ?? [] {
            for ring in pool.rings {
                guard let duration = ring.durationSeconds, duration.isFinite, duration > 0,
                      let reset = parseISO8601(ring.resetsAt) else { continue }
                let start = reset.addingTimeInterval(-duration)
                let currentElapsed = max(1, now.timeIntervalSince(start))
                let rate = ring.usedPercent / currentElapsed
                var points: [HistoryPoint] = []
                var time = now.addingTimeInterval(-Double(spanHours) * 3_600)
                while time <= now {
                    // Simulate realistic Mac sleep between 01:30 and 07:00 in short views.
                    let hour = calendar.component(.hour, from: time)
                    let isOvernightSleep = (range == .day || range == .week) && (2...6).contains(hour) && now.timeIntervalSince(time) > 3_600
                    if !isOvernightSleep {
                        let into = (time.timeIntervalSince(start)).truncatingRemainder(dividingBy: duration)
                        let elapsed = into < 0 ? into + duration : into
                        let progress = elapsed / duration
                        // Gentle organic work-wave modulation anchored at 0 at start and exact rate at now.
                        let wave = sin(progress * .pi * 2) * 3.5 * min(1, rate * duration / 40)
                        let used = min(100, max(0, rate * elapsed + wave * (1 - progress)))
                        points.append(HistoryPoint(date: time, left: max(0, min(100, 100 - used))))
                    }
                    time.addTimeInterval(range.bucket)
                }
                // Anchor the latest point at the current live reading so badge and curve agree.
                if points.last.map({ now.timeIntervalSince($0.date) > 60 }) ?? true {
                    points.append(HistoryPoint(date: now, left: max(0, min(100, 100 - ring.usedPercent))))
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
    var opacity: Double { level == 0 ? 1 : level == 1 ? 0.82 : 0.64 }
}

// Pure geometry structures produced from raw readings for smooth rendering & tests.
struct HistoryChartSegment: Identifiable {
    let id: String
    let series: HistorySeries
    let points: [HistoryPoint]
}

struct HistorySleepBridge: Identifiable {
    let id: String
    let series: HistorySeries
    let from: HistoryPoint
    let to: HistoryPoint
}

struct HistoryResetMarker: Identifiable {
    let id: String
    let series: HistorySeries
    let previous: HistoryPoint
    let point: HistoryPoint
    let jump: Double
    let isAdjacent: Bool
}

struct HistoryPlotGeometry {
    let segments: [HistoryChartSegment]
    // Continuous area runs that stay joined across <= 48h sleep bridges and
    // split cleanly only at quota resets or > 48h outages.
    let areaRuns: [HistoryChartSegment]
    let bridges: [HistorySleepBridge]
    let resets: [HistoryResetMarker]
}

struct HistoryRangeSummary: Equatable {
    let minLeft: Double
    let maxLeft: Double
    let resetCount: Int
}

struct HistoryCycleBand: Identifiable, Equatable, Sendable {
    let id: String
    let start: Date
    let end: Date
    let shaded: Bool
}

// Alternating atmospheric shading across consecutive reset cycles so Cycle 1 ->
// Cycle 2 -> Current Cycle reads at a glance without heavy borders. Anchoring
// parity from the latest cycle keeps the active cycle clear and avoids flipping
// visible bands as older resets age off the left edge.
func historyCycleBands(
    resets: [HistoryResetMarker],
    start: Date,
    end: Date,
    primaryOnly: Bool
) -> [HistoryCycleBand] {
    guard end > start else { return [] }
    let candidates = resets
        .filter { (!primaryOnly || $0.series.level == 0) && $0.point.date > start && $0.point.date < end }
        .map(\.point.date)
        .sorted()
    guard !candidates.isEmpty else { return [] }

    var boundaries: [Date] = [start]
    for date in candidates {
        // Collapse near-simultaneous resets (e.g. two pools resetting together)
        // or micro-slivers right on the left edge into a single clean boundary.
        if let last = boundaries.last, date.timeIntervalSince(last) <= 60 { continue }
        boundaries.append(date)
    }
    guard boundaries.count >= 2 else { return [] }
    boundaries.append(end)

    let cycleCount = boundaries.count - 1
    return (0..<cycleCount).map { index in
        let fromEnd = cycleCount - 1 - index
        return HistoryCycleBand(
            id: "cycle#\(index)#\(Int(boundaries[index].timeIntervalSince1970))",
            start: boundaries[index],
            end: boundaries[index + 1],
            shaded: !fromEnd.isMultiple(of: 2)
        )
    }
}

// Hover tolerance around a Reset Beacon (~1.8% of the visible plot span, never
// narrower than the range's pointer reach) so beacons are effortless to inspect
// across 24-hour, 7-day, and multi-month charts.
func historyResetHoverReach(range: HistoryRange, span: TimeInterval) -> TimeInterval {
    let safeSpan = span.isFinite ? max(0, span) : 0
    return max(range.reach, safeSpan * 0.018)
}

// Nearest reset marker for a specific series within the hover tolerance.
func historyNearbyReset(
    for seriesID: String,
    at date: Date,
    resets: [HistoryResetMarker],
    reach: TimeInterval
) -> HistoryResetMarker? {
    guard reach.isFinite, reach >= 0 else { return nil }
    return resets
        .filter { $0.series.id == seriesID }
        .min { abs($0.point.date.timeIntervalSince(date)) < abs($1.point.date.timeIntervalSince(date)) }
        .flatMap { abs($0.point.date.timeIntervalSince(date)) <= reach ? $0 : nil }
}

// Compute the X-axis start date. For `.all`, frame around the earliest real
// point so a collector with < 30 days of data fills the full chart width.
func historyDomainStart(range: HistoryRange, series: [HistorySeries], end: Date) -> Date {
    guard range == .all else {
        return end.addingTimeInterval(-Double(range.hours) * 3_600)
    }
    if let earliest = series.flatMap(\.points).map(\.date).min() {
        return min(earliest, end.addingTimeInterval(-86_400))
    }
    return end.addingTimeInterval(-30 * 86_400)
}

// Split measured segments at quota resets (>= 15% upward jump) and silence
// gaps (> range.gap). Silence gaps <= 48h without a reset become soft dashed
// bridges so overnight Mac sleep no longer shatters charts into fragments.
func historyPlotGeometry(
    series: [HistorySeries],
    range: HistoryRange,
    start: Date
) -> HistoryPlotGeometry {
    var segments: [HistoryChartSegment] = []
    var areaRuns: [HistoryChartSegment] = []
    var bridges: [HistorySleepBridge] = []
    var resets: [HistoryResetMarker] = []

    for line in series {
        let visible = line.points.filter { $0.date >= start }
        guard !visible.isEmpty else { continue }
        var runs: [[HistoryPoint]] = []
        var current: [HistoryPoint] = []
        var continuousRuns: [[HistoryPoint]] = []
        var currentArea: [HistoryPoint] = []
        for point in visible {
            if let previous = current.last {
                let dt = point.date.timeIntervalSince(previous.date)
                let jump = point.left - previous.left
                if jump >= historyResetJumpThreshold {
                    runs.append(current)
                    current = [point]
                    continuousRuns.append(currentArea)
                    currentArea = [point]
                    resets.append(HistoryResetMarker(
                        id: "\(line.id)#reset#\(resets.count)",
                        series: line,
                        previous: previous,
                        point: point,
                        jump: jump,
                        isAdjacent: dt <= range.gap
                    ))
                    continue
                }
                if dt > range.gap {
                    runs.append(current)
                    current = [point]
                    if dt <= historySleepBridgeLimit {
                        bridges.append(HistorySleepBridge(
                            id: "\(line.id)#bridge#\(bridges.count)",
                            series: line,
                            from: previous,
                            to: point
                        ))
                        // Keep the translucent area sheet seamless across sleep bridges.
                        currentArea.append(point)
                    } else {
                        continuousRuns.append(currentArea)
                        currentArea = [point]
                    }
                    continue
                }
            }
            current.append(point)
            currentArea.append(point)
        }
        if !current.isEmpty { runs.append(current) }
        if !currentArea.isEmpty { continuousRuns.append(currentArea) }
        for (offset, run) in runs.enumerated() {
            segments.append(HistoryChartSegment(id: "\(line.id)#\(offset)", series: line, points: run))
        }
        for (offset, run) in continuousRuns.enumerated() {
            areaRuns.append(HistoryChartSegment(id: "\(line.id)#area#\(offset)", series: line, points: run))
        }
    }
    return HistoryPlotGeometry(segments: segments, areaRuns: areaRuns, bridges: bridges, resets: resets)
}

// Min, max and reset count for the card header pill.
func historyRangeSummary(series: [HistorySeries], range: HistoryRange, start: Date) -> HistoryRangeSummary? {
    let primary = series.filter { $0.level == 0 }
    let target = primary.isEmpty ? series : primary
    let points = target.flatMap { $0.points.filter { $0.date >= start } }
    guard let minLeft = points.map(\.left).min(), let maxLeft = points.map(\.left).max() else { return nil }
    let resets = historyPlotGeometry(series: target, range: range, start: start).resets.count
    return HistoryRangeSummary(minLeft: minLeft, maxLeft: maxLeft, resetCount: resets)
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

// What was left of each limit over the chosen range, with smooth monotone
// curves, translucent area gradients, soft sleep-gap bridges, reset markers,
// interactive legend isolation, and a glowing hover crosshair.
struct HistoryChart: View {
    let series: [HistorySeries]
    let range: HistoryRange
    // The alert threshold as a share left, to match the lines.
    let alertLeft: Double
    var height: CGFloat = 165
    var reading = false
    @State private var pointed: Date?
    @State private var width: CGFloat = 0
    @State private var focusedSeriesID: String?
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    // Room for one date or time on the axis in any of the app's languages, and
    // for the percentages down the side.
    private let tickLabelWidth: CGFloat = 62
    private let sideAxisWidth: CGFloat = 44

    private var activeFocusedID: String? {
        guard let focusedSeriesID, series.contains(where: { $0.id == focusedSeriesID && !$0.points.isEmpty }) else {
            return nil
        }
        return focusedSeriesID
    }

    // On multi-day spans (7d+), secondary short-cycle windows (e.g. 5-hour sessions)
    // reset dozens of times per week and tangle with the weekly curve in the same
    // color. Default to showing primary (level 0) curves cleanly; clicking any
    // secondary pill in the legend isolates and displays it on demand.
    private var displayedSeries: [HistorySeries] {
        let nonEmpty = series.filter { !$0.points.isEmpty }
        if let focused = activeFocusedID {
            return nonEmpty.filter { $0.id == focused }
        }
        if range != .day {
            let primary = nonEmpty.filter { $0.level == 0 }
            if !primary.isEmpty { return primary }
        }
        return nonEmpty
    }

    var body: some View {
        // Read once per drawing, so the axis and the lines agree on "now".
        let end = Date()
        let active = displayedSeries
        let start = historyDomainStart(range: range, series: active.isEmpty ? series : active, end: end)
        let geometry = historyPlotGeometry(series: active, range: range, start: start)
        VStack(alignment: .leading, spacing: 9) {
            if reading {
                ProgressView().controlSize(.small)
                    .frame(maxWidth: .infinity, minHeight: height)
            } else if geometry.areaRuns.isEmpty {
                Text(tr("No readings in this period yet"))
                    .font(.system(size: 11)).foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, minHeight: height)
            } else {
                chart(geometry, active: active, start: start, end: end).frame(height: height)
            }
            legend(active: active, resetTint: resetLegendTint(geometry.resets))
        }
    }

    private func shouldDrawArea(for line: HistorySeries, active: [HistorySeries]) -> Bool {
        if active.count == 1 { return true }
        return line.level == 0
    }

    // Endpoint-preserving visual smoothing: downsamples dense series to ~1 point
    // per ~6px while pinning start, end, and the cycle trough, then applies one
    // gentle [0.22, 0.56, 0.22] pass so noisy 5-minute jitter renders silky.
    private func smoothedPoints(_ points: [HistoryPoint]) -> [HistoryPoint] {
        guard points.count >= 4 else { return points }
        var sampled = points
        let budget = 64
        if sampled.count > budget {
            let minIdx = sampled.indices.min(by: { sampled[$0].left < sampled[$1].left }) ?? 0
            let step = Double(sampled.count - 1) / Double(budget - 1)
            var keep = Set<Int>([0, sampled.count - 1, minIdx])
            for i in 1..<(budget - 1) {
                keep.insert(Int((Double(i) * step).rounded()))
            }
            sampled = keep.sorted().map { sampled[$0] }
        }
        guard sampled.count >= 5 else { return sampled }
        let minIdx = sampled.indices.min(by: { sampled[$0].left < sampled[$1].left }) ?? 0
        var out = sampled
        for i in 1..<(sampled.count - 1) {
            if i == minIdx { continue }
            let blended = 0.22 * sampled[i - 1].left + 0.56 * sampled[i].left + 0.22 * sampled[i + 1].left
            out[i] = HistoryPoint(date: sampled[i].date, left: min(100, max(0, blended)))
        }
        return out
    }

    // Extend the tail of a pre-reset run right up to the reset timestamp when
    // the reset gap is within a normal collection/sleep interval so the area
    // sheet transitions cleanly instead of tearing open a blank vertical trench.
    private func displayRuns(from geometry: HistoryPlotGeometry) -> [HistoryChartSegment] {
        let resetByPrev: [String: HistoryResetMarker] = Dictionary(
            geometry.resets.map { ("\($0.series.id)|\($0.previous.date.timeIntervalSince1970)", $0) },
            uniquingKeysWith: { first, _ in first }
        )
        return geometry.areaRuns.map { run in
            var pts = smoothedPoints(run.points)
            if let last = pts.last,
               let reset = resetByPrev["\(run.series.id)|\(last.date.timeIntervalSince1970)"] {
                let dt = reset.point.date.timeIntervalSince(last.date)
                if dt > 1, dt <= historySleepBridgeLimit {
                    pts.append(HistoryPoint(date: reset.point.date.addingTimeInterval(-1), left: last.left))
                }
            }
            return HistoryChartSegment(id: run.id, series: run.series, points: pts)
        }
    }

    private func resetLegendTint(_ resets: [HistoryResetMarker]) -> Color? {
        resets.first(where: { $0.series.level == 0 })?.series.color ?? resets.first?.series.color
    }

    @ChartContentBuilder
    private func cycleBandMarks(_ bands: [HistoryCycleBand], dark: Bool) -> some ChartContent {
        ForEach(bands.filter(\.shaded)) { band in
            RectangleMark(
                xStart: .value("Cycle Start", band.start),
                xEnd: .value("Cycle End", band.end),
                yStart: .value("Left", 0.0),
                yEnd: .value("Left", 100.0)
            )
            .foregroundStyle(Color.primary.opacity(dark ? 0.028 : 0.022))
            .accessibilityHidden(true)
        }
    }

    @ChartContentBuilder
    private func resetBeaconBeams(
        _ resets: [HistoryResetMarker],
        activeCount: Int,
        dark: Bool
    ) -> some ChartContent {
        ForEach(resets) { reset in
            let isPrimary = activeCount == 1 || reset.series.level == 0
            let opacityScale = isPrimary ? 1.0 : reset.series.opacity
            let color = reset.series.color
            let topLeft = reset.point.left
            if topLeft > 0 {
                // Soft outer luminous glow beam rising from baseline to the reset crest.
                RectangleMark(
                    x: .value("Time", reset.point.date),
                    yStart: .value("Left", 0.0),
                    yEnd: .value("Left", topLeft),
                    width: .fixed(isPrimary ? 7 : 5)
                )
                .cornerRadius(isPrimary ? 3.5 : 2.5)
                .foregroundStyle(
                    LinearGradient(
                        stops: [
                            .init(color: color.opacity(0.0), location: 0.0),
                            .init(color: color.opacity((dark ? 0.09 : 0.07) * opacityScale), location: 0.52),
                            .init(color: color.opacity((dark ? 0.24 : 0.18) * opacityScale), location: 1.0),
                        ],
                        startPoint: .bottom,
                        endPoint: .top
                    )
                )
                .accessibilityHidden(true)

                // Crisp inner hairline (0.0 -> 0.14 -> 0.48 rising to the beacon jewel).
                RectangleMark(
                    x: .value("Time", reset.point.date),
                    yStart: .value("Left", 0.0),
                    yEnd: .value("Left", topLeft),
                    width: .fixed(isPrimary ? 1.5 : 1.1)
                )
                .cornerRadius(0.75)
                .foregroundStyle(
                    LinearGradient(
                        stops: [
                            .init(color: color.opacity(0.0), location: 0.0),
                            .init(color: color.opacity(0.14 * opacityScale), location: 0.48),
                            .init(color: color.opacity(0.48 * opacityScale), location: 1.0),
                        ],
                        startPoint: .bottom,
                        endPoint: .top
                    )
                )
                .accessibilityHidden(true)
            }
        }
    }

    @ChartContentBuilder
    private func resetBeaconDots(
        _ resets: [HistoryResetMarker],
        activeCount: Int,
        dark: Bool
    ) -> some ChartContent {
        ForEach(resets) { reset in
            let isPrimary = activeCount == 1 || reset.series.level == 0
            PointMark(x: .value("Time", reset.point.date), y: .value("Left", reset.point.left))
                .symbol {
                    ResetBeaconDot(
                        color: reset.series.color.opacity(isPrimary ? 1.0 : reset.series.opacity),
                        dark: dark,
                        diameter: isPrimary ? 7.5 : 6.2,
                        haloScale: isPrimary ? 2.0 : 1.85
                    )
                }
        }
    }

    private func chart(_ geometry: HistoryPlotGeometry, active: [HistorySeries], start: Date, end: Date) -> some View {
        let dark = colorScheme == .dark
        let span = end.timeIntervalSince(start)
        let runs = displayRuns(from: geometry)
        let cycleBands = historyCycleBands(
            resets: geometry.resets,
            start: start,
            end: end,
            primaryOnly: active.count > 1
        )
        let resetReach = historyResetHoverReach(range: range, span: span)
        let hoveredReadings: [(HistorySeries, HistoryPoint)] = pointed.map { date in
            active.compactMap { line in
                if let point = nearest(line, to: date) {
                    return (line, point)
                }
                if let reset = historyNearbyReset(for: line.id, at: date, resets: geometry.resets, reach: resetReach) {
                    return (line, reset.point)
                }
                return nil
            }
        } ?? []
        let hoveredResets: [String: HistoryResetMarker] = pointed.map { date in
            var matched: [String: HistoryResetMarker] = [:]
            for (line, _) in hoveredReadings {
                if let reset = historyNearbyReset(for: line.id, at: date, resets: geometry.resets, reach: resetReach) {
                    matched[line.id] = reset
                }
            }
            return matched
        } ?? [:]

        return Chart {
            // Ultra-subtle alternating cycle-band shading behind consecutive reset cycles.
            cycleBandMarks(cycleBands, dark: dark)

            // Subtle alert threshold guide.
            RuleMark(y: .value("Alert", alertLeft))
                .foregroundStyle(gaugeAlertColor.opacity(dark ? 0.52 : 0.60))
                .lineStyle(StrokeStyle(lineWidth: 1, dash: [4, 3]))

            // Silky translucent area gradient fills under primary (or isolated) curves.
            ForEach(runs.filter { shouldDrawArea(for: $0.series, active: active) && $0.points.count >= 2 }) { run in
                let line = run.series
                ForEach(run.points) { point in
                    AreaMark(
                        x: .value("Time", point.date),
                        y: .value("Left", point.left),
                        series: .value("Area", run.id),
                        stacking: .unstacked
                    )
                    .interpolationMethod(.monotone)
                    .foregroundStyle(
                        LinearGradient(
                            colors: [
                                line.color.opacity(dark ? 0.24 : 0.17),
                                line.color.opacity(dark ? 0.04 : 0.02),
                                line.color.opacity(0.0),
                            ],
                            startPoint: .top,
                            endPoint: .bottom
                        )
                    )
                }
            }

            // Soft luminous vertical gradient beams rising to each quota reset beacon.
            resetBeaconBeams(geometry.resets, activeCount: active.count, dark: dark)

            // Continuous silky monotone curves (seamless across Mac sleep intervals).
            ForEach(runs) { run in
                let line = run.series
                let isPrimary = active.count == 1 || line.level == 0
                let strokeWidth: CGFloat = isPrimary ? 2.2 : 1.65
                let dash: [CGFloat] = isPrimary ? [] : line.dash
                ForEach(run.points) { point in
                    LineMark(
                        x: .value("Time", point.date),
                        y: .value("Left", point.left),
                        series: .value("Line", run.id)
                    )
                    .interpolationMethod(.monotone)
                    .foregroundStyle(line.color.opacity(isPrimary ? 1.0 : line.opacity))
                    .lineStyle(StrokeStyle(lineWidth: strokeWidth, lineCap: .round, lineJoin: .round, dash: dash))
                }
                if run.points.count == 1, let only = run.points.first {
                    PointMark(x: .value("Time", only.date), y: .value("Left", only.left))
                        .foregroundStyle(line.color)
                        .symbolSize(22)
                }
            }

            // Glowing white-core jewel dots crowning each Reset Beacon.
            resetBeaconDots(geometry.resets, activeCount: active.count, dark: dark)

            // Hover crosshair + glowing point halos + glass tooltip card.
            if let pointed {
                RuleMark(x: .value("Time", pointed))
                    .foregroundStyle(Color.primary.opacity(dark ? 0.30 : 0.24))
                    .lineStyle(StrokeStyle(lineWidth: 1))
                    .annotation(
                        position: .top,
                        alignment: .center,
                        spacing: 4,
                        overflowResolution: .init(x: .fit(to: .chart), y: .disabled)
                    ) {
                        readings(at: pointed, found: hoveredReadings, nearbyResets: hoveredResets)
                    }

                ForEach(hoveredReadings, id: \.0.id) { line, point in
                    if let reset = hoveredResets[line.id], reset.point.date == point.date {
                        PointMark(x: .value("Time", point.date), y: .value("Left", point.left))
                            .symbol {
                                ResetBeaconDot(color: line.color, dark: dark, diameter: 8.5, haloScale: 2.3)
                            }
                    } else {
                        PointMark(x: .value("Time", point.date), y: .value("Left", point.left))
                            .foregroundStyle(line.color.opacity(dark ? 0.32 : 0.24))
                            .symbolSize(130)
                        PointMark(x: .value("Time", point.date), y: .value("Left", point.left))
                            .foregroundStyle(line.color)
                            .symbolSize(34)
                    }
                }
            }
        }
        .chartXScale(domain: start...end)
        .chartYScale(domain: 0...100)
        .chartLegend(.hidden)
        .chartYAxis {
            AxisMarks(position: .leading, values: [0, 25, 50, 75, 100]) { value in
                AxisGridLine(stroke: StrokeStyle(lineWidth: 0.75))
                    .foregroundStyle(Color.primary.opacity(0.07))
                AxisValueLabel {
                    if let left = value.as(Double.self) {
                        Text(formatPercent(left))
                            .font(.system(size: 9.5))
                            .monospacedDigit()
                            .foregroundStyle(.secondary)
                    }
                }
            }
        }
        .chartXAxis {
            AxisMarks(values: ticks(from: start, to: end)) { value in
                AxisGridLine(stroke: StrokeStyle(lineWidth: 0.75))
                    .foregroundStyle(Color.primary.opacity(0.05))
                AxisValueLabel {
                    if let date = value.as(Date.self) {
                        Text(formatAxisDate(date, span: span))
                            .font(.system(size: 9.5))
                            .monospacedDigit()
                            .foregroundStyle(.secondary)
                    }
                }
            }
        }
        .chartOverlay { proxy in
            GeometryReader { geo in
                Rectangle().fill(.clear).contentShape(Rectangle())
                    .onContinuousHover { phase in
                        switch phase {
                        case .active(let location):
                            guard let plot = proxy.plotFrame else { return }
                            let x = location.x - geo[plot].origin.x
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

    private func formatAxisDate(_ date: Date, span: TimeInterval) -> String {
        let locale = AppLanguage.current.locale
        if span <= 36 * 3_600 {
            return date.formatted(.dateTime.hour().minute().locale(locale))
        }
        if span <= 140 * 86_400 {
            return date.formatted(.dateTime.month(.abbreviated).day().locale(locale))
        }
        if span <= 420 * 86_400 {
            return date.formatted(.dateTime.month(.abbreviated).locale(locale))
        }
        return date.formatted(.dateTime.month(.abbreviated).year(.twoDigits).locale(locale))
    }

    // Adaptive tick intervals covering 24h, 7d, 30d, 90d, 1y, and multi-year spans.
    private func ticks(from start: Date, to end: Date) -> [Date] {
        let calendar = Calendar.current
        let span = end.timeIntervalSince(start)
        let step: (Calendar.Component, Int)
        var tick: Date
        if span <= 36 * 3_600 {
            step = (.hour, 6)
            tick = calendar.startOfDay(for: start)
        } else if span <= 10 * 86_400 {
            step = (.day, 1)
            tick = calendar.startOfDay(for: start)
        } else if span <= 45 * 86_400 {
            step = (.day, 7)
            tick = calendar.startOfDay(for: start)
        } else if span <= 140 * 86_400 {
            step = (.day, 14)
            tick = calendar.startOfDay(for: start)
        } else if span <= 420 * 86_400 {
            step = (.month, 1)
            let parts = calendar.dateComponents([.year, .month], from: start)
            tick = calendar.date(from: parts) ?? calendar.startOfDay(for: start)
        } else {
            step = (.month, 3)
            let parts = calendar.dateComponents([.year, .month], from: start)
            tick = calendar.date(from: parts) ?? calendar.startOfDay(for: start)
        }

        var candidates: [Date] = []
        while tick <= end {
            if tick >= start { candidates.append(tick) }
            guard let next = calendar.date(byAdding: step.0, value: step.1, to: tick), next > tick else { break }
            tick = next
        }
        return axisTicks(candidates, from: start, to: end, plotWidth: width - sideAxisWidth, labelWidth: tickLabelWidth)
    }

    // A line's reading by the pointer, unless the closest one is too far off to
    // speak for that moment.
    private func nearest(_ line: HistorySeries, to date: Date) -> HistoryPoint? {
        let closest = line.points.min { abs($0.date.timeIntervalSince(date)) < abs($1.date.timeIntervalSince(date)) }
        guard let closest, abs(closest.date.timeIntervalSince(date)) <= range.reach else { return nil }
        return closest
    }

    // Glass tooltip card that tracks the pointer cleanly.
    private func readings(
        at date: Date,
        found: [(HistorySeries, HistoryPoint)],
        nearbyResets: [String: HistoryResetMarker] = [:]
    ) -> some View {
        let dark = colorScheme == .dark
        return VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 5) {
                Text(date.formatted(.dateTime.month(.abbreviated).day().hour().minute().locale(AppLanguage.current.locale)))
                    .font(.system(size: 10, weight: .medium))
                    .foregroundStyle(.secondary)
                if !nearbyResets.isEmpty {
                    Text("·")
                        .font(.system(size: 10, weight: .medium))
                        .foregroundStyle(.tertiary)
                    Text(tr("Quota reset"))
                        .font(.system(size: 9.5, weight: .semibold))
                        .foregroundStyle(.secondary)
                }
            }
            if found.isEmpty {
                Text(tr("No reading at this time"))
                    .font(.system(size: 10))
                    .foregroundStyle(.secondary)
            }
            ForEach(found, id: \.0.id) { line, point in
                HStack(spacing: 6) {
                    if nearbyResets[line.id] != nil {
                        ResetBeaconDot(color: line.color, dark: dark, diameter: 6, haloScale: 1.5)
                            .frame(width: 6, height: 6)
                    } else {
                        Circle().fill(line.color).frame(width: 6, height: 6)
                    }
                    Text(line.label)
                        .foregroundStyle(.primary.opacity(0.9))
                    Spacer(minLength: 8)
                    if let reset = nearbyResets[line.id] {
                        HStack(spacing: 2.5) {
                            Image(systemName: "arrow.clockwise")
                                .font(.system(size: 8, weight: .bold))
                            Text("+\(formatPercent(reset.jump))")
                                .font(.system(size: 9.5, weight: .semibold))
                                .monospacedDigit()
                        }
                        .foregroundStyle(line.color)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1.5)
                        .background(Capsule().fill(line.color.opacity(dark ? 0.18 : 0.13)))
                        .overlay(Capsule().strokeBorder(line.color.opacity(dark ? 0.30 : 0.22), lineWidth: 0.75))
                    }
                    Text(formatPercent(point.left))
                        .fontWeight(.semibold)
                        .monospacedDigit()
                        .foregroundStyle(point.left <= alertLeft ? alertText : .primary)
                }
                .font(.system(size: 10.5))
            }
        }
        .padding(.horizontal, 9)
        .padding(.vertical, 7)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .strokeBorder(Color.white.opacity(dark ? 0.14 : 0.65), lineWidth: 1)
        )
        .shadow(color: .black.opacity(dark ? 0.35 : 0.12), radius: 8, y: 3)
        .fixedSize()
    }

    private func legend(active: [HistorySeries], resetTint: Color?) -> some View {
        let dark = colorScheme == .dark
        let visibleSeries = series.filter { !$0.points.isEmpty }
        let activeIDs = Set(active.map(\.id))
        let interactive = visibleSeries.count > 1

        return FlowLayout(spacing: 8, lineSpacing: 5) {
            ForEach(visibleSeries) { line in
                let isDisplayed = activeIDs.contains(line.id)
                let isExplicitFocus = activeFocusedID == line.id
                let isHighlighted = isExplicitFocus || (activeFocusedID == nil && isDisplayed && visibleSeries.count > active.count)
                if interactive {
                    Button {
                        let next: String? = isExplicitFocus ? nil : line.id
                        if reduceMotion { focusedSeriesID = next } else {
                            withAnimation(.easeOut(duration: 0.16)) { focusedSeriesID = next }
                        }
                    } label: {
                        HStack(spacing: 5) {
                            LegendStroke(color: line.color.opacity(isDisplayed ? 1 : 0.55), dash: isDisplayed && active.count == 1 ? [] : line.dash)
                            Text(line.label)
                                .foregroundStyle(isHighlighted ? Color.primary : Color.secondary)
                                .fontWeight(isHighlighted ? .semibold : .regular)
                        }
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .background(
                            Capsule().fill(
                                isHighlighted
                                    ? line.color.opacity(dark ? 0.2 : 0.14)
                                    : Color.primary.opacity(dark ? 0.06 : 0.045)
                            )
                        )
                        .overlay(
                            Capsule().strokeBorder(
                                isHighlighted ? line.color.opacity(0.45) : Color.clear,
                                lineWidth: 1
                            )
                        )
                        .opacity(isDisplayed ? 1 : 0.55)
                    }
                    .buttonStyle(.plain)
                    .help(isExplicitFocus ? tr("Show all limits") : tr("Click a limit to isolate its trend"))
                    .accessibilityAddTraits(isHighlighted ? .isSelected : [])
                } else {
                    HStack(spacing: 5) {
                        LegendStroke(color: line.color.opacity(line.opacity), dash: line.dash)
                        Text(line.label)
                    }
                    .padding(.vertical, 3)
                }
            }

            HStack(spacing: 5) {
                LegendStroke(color: gaugeAlertColor.opacity(0.75), dash: [4, 3])
                Text(tr("Alert line (%@ left)", formatPercent(alertLeft)))
            }
            .padding(.vertical, 3)

            if let resetTint {
                HStack(spacing: 4) {
                    ResetBeaconDot(color: resetTint, dark: dark, diameter: 6.5, haloScale: 1.75)
                        .frame(width: 11, height: 11)
                    Text(tr("Quota reset"))
                }
                .padding(.vertical, 3)
            }
        }
        .font(.system(size: 10))
        .foregroundStyle(.secondary)
    }
}

// Luminous white-core jewel dot shared by the chart's Reset Beacon and legend,
// harmonizing with BurnRings' signature Pace Bead: soft radial glow halo +
// saturated jewel ring + crisp white core.
private struct ResetBeaconDot: View {
    let color: Color
    let dark: Bool
    var diameter: CGFloat = 7.5
    var haloScale: CGFloat = 2.0

    var body: some View {
        let halo = diameter * haloScale
        let core = diameter * 0.46
        ZStack {
            Circle()
                .fill(
                    RadialGradient(
                        stops: [
                            .init(color: color.opacity(dark ? 0.44 : 0.30), location: 0.0),
                            .init(color: color.opacity(dark ? 0.16 : 0.10), location: 0.52),
                            .init(color: color.opacity(0.0), location: 1.0),
                        ],
                        center: .center,
                        startRadius: 0,
                        endRadius: halo / 2
                    )
                )
                .frame(width: halo, height: halo)
            Circle()
                .fill(color)
                .frame(width: diameter, height: diameter)
                .shadow(color: color.opacity(dark ? 0.45 : 0.25), radius: 2.5)
            Circle()
                .fill(Color.white)
                .frame(width: core, height: core)
        }
        .frame(width: halo, height: halo)
        .allowsHitTesting(false)
        .accessibilityHidden(true)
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

// The 24 hours / 7 days / 30 days / 90 days / 1 year / All time choice above a chart.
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
