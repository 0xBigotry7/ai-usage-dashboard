import SwiftUI
import WidgetKit

private struct Pool: Decodable, Identifiable {
    let id: String
    let name: String
    let remaining: Int
    let reset: String?
    let dayOnly: Bool
    var stale: Bool
    // When the reading turns stale by age or its date-only quota ends.
    var staleAt: String?
    var resetDate: Date? {
        guard let reset else { return nil }
        if dayOnly {
            let parser = DateFormatter()
            parser.locale = Locale(identifier: "en_US_POSIX")
            parser.dateFormat = "yyyy-MM-dd"
            return parser.date(from: reset)
        }
        return parseTimestamp(reset)
    }
    // When the limit is renewed and the reading stops counting. One that only
    // knows the day holds until that day is over, as in the collector.
    var expiry: Date? {
        dayOnly ? resetDate.flatMap { Calendar.current.date(byAdding: .day, value: 1, to: $0) } : resetDate
    }
    var staleDate: Date? { staleAt.flatMap(parseTimestamp) }
    var destination: URL { URL(string: "aiusage-dashboard://pool/")!.appendingPathComponent(id) }
}
// The collector sends times with fractional seconds; accept both forms.
private func parseTimestamp(_ value: String) -> Date? {
    (try? Date(value, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true)))
        ?? (try? Date(value, strategy: .iso8601))
}
private struct Snapshot: Decodable {
    let enabled: Bool
    let language: String?
    let pools: [Pool]
}
private struct Entry: TimelineEntry {
    var date = Date()
    var enabled = true
    var pools: [Pool] = []
    var offline = false
}
private let lastAnswerKey = "lastAnswer"
private struct Provider: TimelineProvider {
    func placeholder(in context: Context) -> Entry {
        let start = Date()
        let examples = [("codex", "OpenAI Codex", 42, 1), ("claude", "Claude Code", 68, 2), ("grok", "Grok Build", 86, 4)]
        return Entry(pools: examples.map { id, name, remaining, days in
            Pool(id: id, name: name, remaining: remaining,
                 reset: start.addingTimeInterval(Double(days) * 86_400).formatted(.iso8601),
                 dayOnly: false, stale: false)
        })
    }

    func getSnapshot(in context: Context, completion: @escaping (Entry) -> Void) {
        if context.isPreview { completion(placeholder(in: context)) }
        else { fetch(completion) }
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<Entry>) -> Void) {
        fetch { entry in
            guard entry.enabled else {
                completion(Timeline(entries: [entry], policy: .never))
                return
            }
            var entries = [entry]
            // Ask again sooner after a missed answer.
            let next = entry.date.addingTimeInterval((entry.offline ? 2 : 15) * 60)
            // WidgetKit may delay the next fetch for hours, so schedule the
            // changes already known: pools disappear once they reset, and
            // readings become stale at their scheduled staleness time.
            let changes = Set(entry.pools.flatMap { pool in
                [pool.expiry, pool.stale ? nil : pool.staleDate].compactMap { $0 }
            })
            for date in changes.sorted() where date > entry.date {
                var updated = entry
                updated.date = date
                updated.pools = entry.pools.compactMap { pool in
                    if let expiry = pool.expiry, expiry <= date { return nil }
                    var pool = pool
                    if let staleDate = pool.staleDate, staleDate <= date { pool.stale = true }
                    return pool
                }
                entries.append(updated)
            }
            completion(Timeline(entries: entries, policy: .after(next)))
        }
    }

    private func fetch(_ completion: @escaping (Entry) -> Void) {
        var request = URLRequest(url: URL(string: "http://127.0.0.1:4317/api/widget")!)
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.timeoutInterval = 4
        URLSession.shared.dataTask(with: request) { data, response, _ in
            guard (response as? HTTPURLResponse)?.statusCode == 200, let data,
                  let snapshot = try? JSONDecoder().decode(Snapshot.self, from: data) else {
                completion(lastAnswer(now: Date())); return
            }
            // These are the widget's own defaults, not the app's: the two share
            // no app group. The answer is kept for when the collector is away,
            // and the language where `tr` looks for it.
            UserDefaults.standard.set(data, forKey: lastAnswerKey)
            UserDefaults.standard.set(snapshot.language, forKey: AppLanguage.preferenceKey)
            completion(Entry(enabled: snapshot.enabled, pools: snapshot.pools))
        }.resume()
    }

    // With the collector stopped the cards keep their last reading, marked as
    // such, and so does the widget; a limit that has reset since is left out.
    private func lastAnswer(now: Date) -> Entry {
        guard let data = UserDefaults.standard.data(forKey: lastAnswerKey),
              let snapshot = try? JSONDecoder().decode(Snapshot.self, from: data) else { return Entry(offline: true) }
        let pools = snapshot.pools.compactMap { pool -> Pool? in
            if let expiry = pool.expiry, expiry <= now { return nil }
            var pool = pool
            pool.stale = true
            return pool
        }
        return Entry(date: now, enabled: snapshot.enabled, pools: pools, offline: true)
    }
}
private struct WidgetView: View {
    @Environment(\.widgetFamily) private var family
    let entry: Entry
    private let settings = URL(string: "aiusage-dashboard://settings")!
    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if entry.enabled, let first = entry.pools.first {
                if family == .systemSmall {
                    Text(first.name).font(.headline).lineLimit(2)
                    Spacer(minLength: 2)
                    Text(verbatim: "\(first.remaining)%").font(.system(size: 34, weight: .semibold)).monospacedDigit().minimumScaleFactor(0.7)
                    Text(first.stale ? tr("Remaining · last reading") : tr("Remaining")).font(.caption)
                    reset(first)
                } else {
                    Text(tr("Quota remaining")).font(.headline)
                    ForEach(entry.pools.prefix(family == .systemMedium ? 3 : 6)) { pool in
                        Link(destination: pool.destination) {
                            HStack {
                                VStack(alignment: .leading) {
                                    Text(pool.name).font(.subheadline).lineLimit(1)
                                    reset(pool)
                                }
                                Spacer()
                                if pool.stale { Image(systemName: "clock").accessibilityLabel(tr("Last reading")) }
                                Text(verbatim: "\(pool.remaining)%").monospacedDigit()
                            }
                        }
                    }
                }
            } else {
                Text("AI Usage").font(.headline)
                Text(!entry.enabled ? tr("Widget updates are off") : entry.offline ? tr("Open the dashboard to reconnect") : tr("No quota window available"))
                    .font(.caption).foregroundStyle(.secondary)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
        .containerBackground(.background, for: .widget)
        .environment(\.layoutDirection, AppLanguage.current.layoutDirection)
        .widgetURL(entry.enabled ? (entry.pools.first?.destination ?? settings) : settings)
    }
    @ViewBuilder private func reset(_ pool: Pool) -> some View {
        if let date = pool.resetDate {
            Text(tr("Resets %@", date.formatted(Date.FormatStyle(date: .abbreviated, time: pool.dayOnly ? .omitted : .shortened, locale: AppLanguage.current.locale))))
                .font(.caption2).foregroundStyle(.secondary).lineLimit(2)
        } else {
            Text(tr("Reset time unavailable")).font(.caption2).foregroundStyle(.secondary)
        }
    }
}
@main
struct UsageWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "AIUsageQuotaPools", provider: Provider()) { WidgetView(entry: $0) }
            .configurationDisplayName("AI Usage Dashboard")
            .description(tr("Remaining allowance and reset times for your connected quota pools."))
            .supportedFamilies([.systemSmall, .systemMedium, .systemLarge])
    }
}
