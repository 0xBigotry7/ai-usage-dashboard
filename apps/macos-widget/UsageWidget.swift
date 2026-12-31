import SwiftUI
import WidgetKit

// The desktop widget: asks the collector on this Mac, keeps its last answer,
// and hands WidgetKit the pictures for the hours ahead. What it draws is in
// WidgetBoard.swift; what it makes of an answer is in the app's
// WidgetFeed.swift.

private struct Entry: TimelineEntry {
    var date: Date { reading.date }
    var reading = WidgetReading()
}

private let lastAnswerKey = "lastAnswer"
private let answeredKey = "lastAnswerAt"

private struct Provider: TimelineProvider {
    func placeholder(in context: Context) -> Entry { Entry(reading: .example()) }

    func getSnapshot(in context: Context, completion: @escaping (Entry) -> Void) {
        if context.isPreview { completion(placeholder(in: context)) }
        else { fetch(completion) }
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<Entry>) -> Void) {
        fetch { entry in
            guard entry.reading.enabled else {
                completion(Timeline(entries: [entry], policy: .never))
                return
            }
            // Ask again sooner after a missed answer, or half of one.
            let next = entry.date.addingTimeInterval((entry.reading.offline || entry.reading.starting ? 2 : 15) * 60)
            let later: [Entry] = entry.reading.pools.isEmpty ? [] : entry.reading.moments().map { date in
                var reading = entry.reading
                reading.date = date
                return Entry(reading: reading)
            }
            completion(Timeline(entries: [entry] + later, policy: .after(next)))
        }
    }

    private func fetch(_ completion: @escaping (Entry) -> Void) {
        var request = URLRequest(url: URL(string: "http://127.0.0.1:4317/api/widget")!)
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.timeoutInterval = 4
        URLSession.shared.dataTask(with: request) { data, response, _ in
            // These are the widget's own defaults, not the app's: the two share
            // no app group. A full answer is kept for when the collector is
            // away, and the language where `tr` looks for it.
            let own = UserDefaults.standard
            func decode(_ data: Data?) -> WidgetSnapshot? { data.flatMap { try? JSONDecoder().decode(WidgetSnapshot.self, from: $0) } }
            let answer = (response as? HTTPURLResponse)?.statusCode == 200 ? decode(data) : nil
            let reading = WidgetReading(answer: answer, last: decode(own.data(forKey: lastAnswerKey)),
                                        lastAt: own.object(forKey: answeredKey) as? Date)
            if let answer {
                own.set(answer.language, forKey: AppLanguage.preferenceKey)
                if !reading.starting, !reading.offline {
                    own.set(data, forKey: lastAnswerKey)
                    own.set(reading.answered, forKey: answeredKey)
                }
            }
            completion(Entry(reading: reading))
        }.resume()
    }
}

private struct WidgetView: View {
    @Environment(\.widgetFamily) private var family
    let entry: Entry

    var body: some View {
        let board = WidgetBoard(reading: entry.reading, size: WidgetSize(family))
        board
            .containerBackground(.background, for: .widget)
            .widgetURL(board.destination)
    }
}

@main
struct UsageWidget: Widget {
    var body: some WidgetConfiguration {
        // The kind is the widget's name to the system: under another, every
        // widget already on a desktop would be gone.
        StaticConfiguration(kind: "AIUsageQuotaPools", provider: Provider()) { WidgetView(entry: $0) }
            .configurationDisplayName("BurnRings")
            .description(tr("Remaining allowance and reset times for your connected quota pools."))
            .supportedFamilies([.systemSmall, .systemMedium, .systemLarge])
    }
}
