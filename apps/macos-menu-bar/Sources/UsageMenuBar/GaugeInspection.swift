import SwiftUI

// A single reading drives the dial, its rows and the clock below it. Slots
// are positions; keep a pin by row key so it follows a reordered limit.
struct GaugeReading {
    let now: Date
    let markers: [String: QuotaPace]
    let projections: [String: ResetProjection]
    let focused: GaugeRow?
    let togglePin: (GaugeRow) -> Void

    var comparison: QuotaPace? { focused.flatMap { markers[$0.slot] } }
    var comparing: Bool { comparison != nil }
}

struct GaugeInspection<Content: View>: View {
    let provider: UsageProvider
    let merged: [UsageProvider]
    let rows: [GaugeRow]
    @Binding var hovered: String?
    @ViewBuilder let content: (GaugeReading) -> Content
    @AppStorage(QuotaPace.preferenceKey) private var enabled = QuotaPace.standard
    @State private var pinned: String?
    @ObservedObject private var feed = ResetFeed.shared

    var body: some View {
        // Refresh locally, including when the collector has not sent a new
        // reading. SwiftUI suspends the timeline when it is not visible.
        TimelineView(.everyMinute) { context in
            let reading = read(at: context.date)
            content(reading)
                .onChange(of: rows.filter { reading.markers[$0.slot] != nil }.map(\.key)) {
                    if let pinned, !rows.contains(where: { $0.key == pinned && reading.markers[$0.slot] != nil }) {
                        self.pinned = nil
                    }
                }
        }
    }

    private func read(at now: Date) -> GaugeReading {
        var markers: [String: QuotaPace] = [:]
        var projections: [String: ResetProjection] = [:]
        let notices = feed.currentNotices(at: now)
        if enabled && !provider.isStale(at: now) {
            for row in rows {
                let source = merged.first { $0.id == row.ring.source }
                guard source?.isDegraded(at: now) != true else { continue }
                markers[row.slot] = QuotaPace(ring: row.ring, now: now)
                if !provider.isDegraded(at: now), markers[row.slot] != nil, !notices.isEmpty {
                    projections[row.slot] = ResetProjection.make(notices: notices, ring: row.ring, now: now)
                }
            }
        }
        let held = rows.first { $0.key == pinned && markers[$0.slot] != nil }
        let focus = rows.first { $0.slot == hovered } ?? held
        return GaugeReading(now: now, markers: markers, projections: projections, focused: focus) { row in
            guard markers[row.slot] != nil else { return }
            if pinned == row.key {
                pinned = nil
                hovered = nil
            } else {
                pinned = row.key
            }
        }
    }
}

extension QuotaPace {
    func tint(dark: Bool) -> Color {
        if deltaPoints == 0 { return .secondary }
        if deltaPoints > 0 {
            return dark ? Color(red: 1, green: 0.72, blue: 0.37) : Color(red: 0.61, green: 0.30, blue: 0)
        }
        return dark ? Color(red: 0.39, green: 0.88, blue: 0.72) : Color(red: 0, green: 0.40, blue: 0.29)
    }
}

struct PaceCaption: View {
    let pace: QuotaPace
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        HStack(spacing: 4) {
            Image(systemName: "clock").font(.system(size: 10)).accessibilityHidden(true)
            Text(pace.targetText)
            Spacer(minLength: 0)
            Text(pace.gapText).fontWeight(.semibold).foregroundStyle(pace.tint(dark: scheme == .dark))
        }
        .font(.system(size: 11)).monospacedDigit().foregroundStyle(.secondary)
        .lineLimit(1).minimumScaleFactor(0.8)
        .accessibilityElement(children: .combine)
    }
}

struct ResetDiamond: View {
    let size: CGFloat
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        RoundedRectangle(cornerRadius: size * 0.21)
            .fill(Color(red: 1, green: 0.78, blue: 0.32))
            .overlay(RoundedRectangle(cornerRadius: size * 0.21)
                .strokeBorder(scheme == .dark ? Color.black.opacity(0.84) : Color.brown, lineWidth: 1.2))
            .frame(width: size, height: size).rotationEffect(.degrees(45))
    }
}

extension ResetProjection {
    var descriptionText: String {
        tr("Expected by %@", resetDateTime(deadline)) + " · " + tr("Announcement confidence") +
        " \(formatPercent(Double(confidence))) · codex-reset.com"
    }
}

struct ProjectionCaption: View {
    let projection: ResetProjection
    let includeSource: Bool
    @Environment(\.colorScheme) private var scheme
    var body: some View {
        let today = Calendar.autoupdatingCurrent.isDateInToday(projection.deadline)
        let date = today ? projection.deadline.formatted(.dateTime.hour().minute().locale(AppLanguage.current.locale))
                         : resetDateTime(projection.deadline)
        HStack(spacing: 5) {
            Text(tr("Expected by %@", date)).monospacedDigit().fontWeight(.medium)
            if includeSource {
                Text("· \(formatPercent(Double(projection.confidence)))")
                Link("codex-reset.com", destination: URL(string: "https://codex-reset.com/")!)
            }
        }
        .font(.system(size: 11)).lineLimit(1).minimumScaleFactor(0.8)
        .foregroundStyle(scheme == .dark ? Color(red: 1, green: 0.79, blue: 0.44) : Color(red: 0.58, green: 0.31, blue: 0.04))
        .help(projection.descriptionText).accessibilityLabel(projection.descriptionText)
    }
}
