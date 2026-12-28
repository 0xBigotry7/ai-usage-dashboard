import SwiftUI
import UniformTypeIdentifiers

struct LeagueRow: Decodable {
    let date, source, model: String
    let total: Int
    let cache: Int?
    var reasoning: Int?
    var check: [String:Int]?
    var device: String?
    var observed: Double?
    var output, write: Int?
    var key: String?
}

struct LeagueReport: Decodable {
    var retainedDates: [String]? = []
    var rows: [LeagueRow] = []
    var partial = false
    var version: Int?
    var imports: Int?
    /// The first UTC day from which a scan of one source holds its logs in full.
    var completeSince: String?
    /// The same by source, for the titles on the share card.
    var reach: [String: String] = [:]

    private enum CodingKeys: String, CodingKey { case retainedDates, rows, partial, version, imports, completeSince }

    /// Imported rows reach back to their own first day only, and to no day at all
    /// when the other device could not read everything.
    mutating func shortenReach(to imported: LeagueReport) {
        for (source, rows) in Dictionary(grouping: imported.rows, by: \.source) {
            guard let first = imported.partial ? "9999-01-01" : rows.map(\.date).min() else { continue }
            reach[source] = max(reach[source] ?? first, first)
        }
    }
}

private enum LeagueReader {
    static let labels = [
        "codex": "Codex", "claude": "Claude Code", "kimi": "Kimi Code", "antigravity": "Antigravity",
        "opencode": "OpenCode", "gemini-cli": "Gemini CLI", "qwen-code": "Qwen Code", "command-code": "Command Code",
    ]
    static let offset = 0
    static let zone = "UTC"

    static func read(_ selected: Set<String>, history: Bool, retain: Bool, erase: Bool = false) async throws -> LeagueReport {
        let origin = "http://127.0.0.1:4317"
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        config.urlCache = nil
        let session = URLSession(configuration: config)
        defer { session.invalidateAndCancel() }
        var report = LeagueReport()
        for id in selected.sorted() where labels[id] != nil {
            try Task.checkCancellation()
            var request = URLRequest(url: URL(string: origin + "/league/scan/" + id)!, timeoutInterval: 180)
            request.httpMethod = "POST"
            if erase || retain { request.setValue(erase ? "erase" : "local",forHTTPHeaderField:"X-League-Retain") }
            if history { request.setValue("all",forHTTPHeaderField:"X-League-History") }
            request.setValue(origin, forHTTPHeaderField: "Origin")
            request.setValue("scan", forHTTPHeaderField: "X-League-Local")
            let (data, response) = try await session.data(for: request)
            if erase {
                guard (response as? HTTPURLResponse)?.statusCode == 204 else { throw URLError(.badServerResponse) }
                continue
            }
            guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
            let part = try JSONDecoder().decode(LeagueReport.self, from: data)
            report.partial = report.partial || part.partial
            report.rows += part.rows
            report.reach[id] = part.completeSince
            report.retainedDates?.append(contentsOf: part.retainedDates ?? [])
        }
        report.retainedDates = Array(Set(report.retainedDates ?? [])).sorted()
        return report
    }
}

struct LeagueAwards {
    let level: Int
    let badges: [Badge]
    let remaining: Int
    var name: String { [tr("Unranked"), tr("Ice"), tr("Aurora"), tr("Solar"), tr("Titan")][level] }
    /// The first colour of the level's sky on the share card, see tiers in card.mjs.
    var color: Color {
        [Color.secondary, Color(red: 0.50, green: 0.86, blue: 1), Color(red: 0.24, green: 1, blue: 0.66),
         Color(red: 0.94, green: 0.64, blue: 0.38), Color(red: 0.85, green: 0.45, blue: 0.78)][level]
    }
    var count: Int { badges.filter(\.earned).count }

    struct Badge {
        let icon: String
        let title: String
        let goal: String
        let earned: Bool
    }

    init(rows: [LeagueRow]) {
        let used = rows.filter { $0.total > 0 }
        let total = used.reduce(0) { $0 + $1.total }
        level = total >= 10_000_000_000 ? 4 : total >= 1_000_000_000 ? 3 : total >= 100_000_000 ? 2 : total > 0 ? 1 : 0
        remaining = max(0, [1, 100_000_000, 1_000_000_000, 10_000_000_000, 0][level] - total)
        let models = Set(used.map(\.model)).subtracting(["other"])
        let sources = Set(used.map(\.source))
        let days = Dictionary(grouping: used, by: \.date).mapValues { $0.reduce(0) { $0 + $1.total } }
        let parser = ISO8601DateFormatter()
        parser.formatOptions = [.withFullDate]
        parser.timeZone = TimeZone(secondsFromGMT: 0)
        var previous: Date?
        var run = 0, longest = 0
        for label in days.keys.sorted() {
            guard let day = parser.date(from: label) else { continue }
            run = previous.map { day.timeIntervalSince($0) == 86400 } == true ? run + 1 : 1
            longest = max(longest, run)
            previous = day
        }
        badges = [
            Badge(icon: "sparkles", title: tr("Ignition"), goal: tr("1M tokens"), earned: total >= 1_000_000),
            Badge(icon: "square.stack.3d.up.fill", title: tr("Polyglot"), goal: tr("3 named models"), earned: models.count >= 3),
            Badge(icon: "circle.hexagongrid.fill", title: tr("Orbit"), goal: tr("3 sources"), earned: sources.count >= 3),
            Badge(icon: "bolt.fill", title: tr("Surge"), goal: tr("100M in a day"), earned: (days.values.max() ?? 0) >= 100_000_000),
            Badge(icon: "flame.fill", title: tr("Momentum"), goal: tr("7 consecutive days"), earned: longest >= 7),
            Badge(icon: "crown.fill", title: tr("Titan"), goal: tr("10B tokens"), earned: total >= 10_000_000_000)
        ]
    }
}

private struct LeagueBadges: View {
    let awards: LeagueAwards
    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text(tr("LV %d  /  %@", awards.level, awards.name.uppercased())).bold()
                Text(tr("%d / 6 badges", awards.count)).font(.caption).foregroundStyle(.secondary)
                Spacer()
                if awards.remaining > 0 {
                    Text(tr("Next level in %@ tokens", awards.remaining.formatted(.number.locale(AppLanguage.current.locale))))
                        .font(.caption).foregroundStyle(.secondary)
                } else {
                    Text(tr("Highest level")).foregroundStyle(.secondary)
                }
            }
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 145), alignment: .leading)], spacing: 8) {
                ForEach(awards.badges, id: \.icon) { badge in
                    HStack {
                        Image(systemName: badge.earned ? badge.icon : "lock")
                            .frame(width: 24).foregroundStyle(badge.earned ? awards.color : Color.secondary)
                        VStack(alignment: .leading) {
                            Text(badge.title).fontWeight(.semibold)
                            Text(badge.goal).font(.caption).foregroundStyle(.secondary)
                        }
                    }.padding(10).frame(maxWidth: .infinity, alignment: .leading)
                        .background(.primary.opacity(0.05), in: RoundedRectangle(cornerRadius: 10))
                }
            }
        }
    }
}

/// A disclosure whose title opens it too, not only its small arrow.
struct WholeLineDisclosure: DisclosureGroupStyle {
    @Environment(\.layoutDirection) private var direction

    func makeBody(configuration: Configuration) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Button { configuration.isExpanded.toggle() } label: {
                HStack(spacing: 5) {
                    Image(systemName: "chevron.forward")
                        .font(.system(size: 9, weight: .bold)).frame(width: 10)
                        .rotationEffect(.degrees(configuration.isExpanded ? (direction == .rightToLeft ? -90 : 90) : 0))
                    configuration.label
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if configuration.isExpanded { configuration.content }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

struct LeaguePage: View {
    @AppStorage("league.retain") private var retain = false
    @State private var confirmErase = false
    @State private var fullHistory = false
    @State private var selected = Set<String>()
    @Binding var report: LeagueReport
    var initialTab = "boards"
    @State private var classic = false
    /// The period whose card the League view opens, once.
    @State private var card: String?
    @State private var revision = UUID()
    @State private var busy = false
    @State private var loadTask: Task<Void, Never>?
    @State private var showSources = false
    @State private var scanned = false
    @State private var message = ""
    @State private var range = 1
    @State private var models = false
    @State private var date = Date()

    private var period: String {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(secondsFromGMT: LeagueReader.offset)!
        let point = range == 2 ? calendar.date(byAdding: .month, value: -1, to: date)! : date
        let d = calendar.dateComponents([.year, .month, .day], from: point)
        return String(format: "%04d-%02d", d.year!, d.month!) + (range == 0 ? String(format: "-%02d", d.day!) : "")
    }

    var body: some View {
        VStack(spacing:8) {
            HStack(alignment:.top) {
                if !classic {
                    DisclosureGroup(tr("Local logs"),isExpanded:$showSources) {
                        controls
                        if !message.isEmpty { Text(message).font(.caption) }
                    }
                }
                Spacer()
                Button(classic ? tr("Back") : tr("Cards & settings")) { card = nil; classic.toggle() }
            }.padding(.horizontal,14)
            if classic {
                ScrollView { reportBody.padding(14) }
            } else {
                LeagueExplorer(report:report,language:AppLanguage.current.rawValue,tab:card == nil ? initialTab : "tracker",card:card,
                               scanned:scanned,openReading:{ showSources=true })
                    .id(revision).frame(maxWidth:.infinity,maxHeight:.infinity)
            }
        }
        .disclosureGroupStyle(WholeLineDisclosure())
        .onDisappear {
            loadTask?.cancel()
            loadTask = nil
        }
    }

    @ViewBuilder private var reportBody: some View {
        let rows = report.rows.filter { $0.date.hasPrefix(period) }
        let total = rows.reduce(0) { $0 + $1.total }
        let groups = Dictionary(grouping: rows) { models ? $0.model : (LeagueReader.labels[$0.source] ?? $0.source) }
            .mapValues { $0.reduce(0) { $0 + $1.total } }
        VStack(alignment: .leading, spacing: 16) {
            controls
            if !message.isEmpty { Text(message).foregroundStyle(.secondary) }
            if report.partial {
                Label(tr("Partial logs · observed tokens only"), systemImage: "info.circle")
            }
            Picker("", selection: $range) {
                Text(tr("Today")).tag(0)
                Text(tr("This month")).tag(1)
                Text(tr("Last month")).tag(2)
            }.labelsHidden().pickerStyle(.segmented)
            LeagueTokscale(period:period,total:total,partial:report.partial)
            LeagueCommunity(period:period,tokens:total,partial:report.partial)
            if total > 0 {
                let awards = LeagueAwards(rows: rows)
                ranking(groups, total)
                Button(tr("Share card")) {
                    card = ["today", "month", "previous"][range]
                    classic = false
                }.buttonStyle(.borderedProminent)
                LeagueBadges(awards: awards)
            } else {
                ContentUnavailableView(tr("No counters for this period"), systemImage: "chart.bar",
                    description: Text(tr("Select local logs and read them to begin.")))
            }
        }.frame(maxWidth: .infinity, alignment: .leading)
    }

    private var controls: some View {
        VStack(alignment: .leading, spacing: 12) {
            Label(tr("Local scan · No automatic uploads"), systemImage: "lock.fill")
                .font(.callout).foregroundStyle(.secondary)
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 115), alignment: .leading)]) {
                ForEach(LeagueReader.labels.keys.sorted(), id: \.self) { id in
                    Toggle(LeagueReader.labels[id]!, isOn: Binding(get: { selected.contains(id) }, set: { on in
                        if on { selected.insert(id) } else { selected.remove(id) }
                    })).toggleStyle(.checkbox)
                }
            }.disabled(busy)
            Toggle(tr("Keep daily counters and hashed session keys on this Mac"), isOn:$retain).toggleStyle(.checkbox).disabled(busy)
            Button(tr("Delete saved history for selected tools…")) { confirmErase = true }
                .disabled(selected.isEmpty || busy)
                .confirmationDialog(tr("Delete selected BurnBoard history and backup? Original logs are untouched."),isPresented:$confirmErase,titleVisibility:.visible) {
                    Button(tr("Delete history"),role:.destructive) { startLoad(erase:true) }
                }
            Toggle(tr("Include all retained logs"),isOn:$fullHistory).toggleStyle(.checkbox).disabled(busy)
            HStack {
                Button(tr("Read selected logs")) { startLoad() }
                    .buttonStyle(.borderedProminent).disabled(busy || selected.isEmpty)
                Button(tr("Import device…")) { importDevice() }.disabled(busy)
                if busy { ProgressView().controlSize(.small) }
                Button(tr("Clear view")) {
                    report = LeagueReport(); revision = UUID(); selected.removeAll(); message = ""; scanned = false
                }.disabled(busy)
            }
        }
    }

    private func importDevice() {
        let panel=NSOpenPanel()
        panel.allowedContentTypes=[.json]
        guard panel.runModal() == .OK, let url=panel.url else {return}
        do {
            if let fileSize = try url.resourceValues(forKeys:[.fileSizeKey]).fileSize, fileSize > 20_000_000 {
                throw URLError(.dataLengthExceedsMaximum)
            }
            let data=try Data(contentsOf:url,options:.mappedIfSafe)
            guard data.count<=20_000_000 else {throw URLError(.dataLengthExceedsMaximum)}
            let file=try JSONDecoder().decode(LeagueReport.self,from:data)
            guard file.version==1, !file.rows.isEmpty, file.rows.count+report.rows.count<=100_000 else {throw URLError(.cannotDecodeContentData)}
            let index=(report.imports ?? 0)+1
            var merged=report.rows
            var known=[String:Int]()
            func identity(_ x:LeagueRow)->String { [x.date,x.source,x.model,x.key ?? ""].joined(separator:"/") }
            for (i,x) in merged.enumerated() {known[identity(x)]=i}
            let today=String(Date().ISO8601Format().prefix(10))
            let parser=ISO8601DateFormatter()
            parser.formatOptions=[.withFullDate]
            parser.timeZone=TimeZone(secondsFromGMT:0)
            for var x in file.rows {
                let nums=[x.total,x.cache ?? 0,x.output ?? 0,x.write ?? 0,x.reasoning ?? 0]
                guard LeagueReader.labels[x.source] != nil, x.total>0,
                      x.date<=today,let parsed=parser.date(from:x.date),parser.string(from:parsed)==x.date,
                      nums.allSatisfy({(0...10_000_000_000_000).contains($0)}),
                      nums[1]+nums[2]+nums[3]<=x.total,
                      x.reasoning == nil || (x.output != nil && nums[4] <= nums[2]),
                      x.key?.range(of:#"^[a-f0-9]{32}$"#,options:.regularExpression) != nil,
                      x.model.range(of:#"^[a-zA-Z0-9._-]{1,80}$"#,options:.regularExpression) != nil
                else {throw URLError(.cannotDecodeContentData)}
                x.device=tr("Import %d",index)
                x.observed=nil
                x.check=nil
                let id=identity(x)
                if let pos=known[id] {
                    if merged[pos].total<x.total {merged[pos]=x}
                } else {known[id]=merged.count;merged.append(x)}
            }
            report.rows=merged
            report.shortenReach(to:file)
            report.partial=report.partial || file.partial
            report.imports=index
            revision=UUID()
            message=tr("Merged locally. A new scan replaces the report.")
        } catch {message=tr("Invalid BurnBoard export")}
    }

    private func startLoad(erase: Bool = false) {
        loadTask?.cancel()
        loadTask = Task {
            await load(erase: erase)
            if !Task.isCancelled { loadTask = nil }
        }
    }

    private func load(erase: Bool = false) async {
        busy = true
        defer { busy = false }
        do {
            report = try await LeagueReader.read(selected,history:fullHistory,retain:retain,erase:erase)
            guard !Task.isCancelled else { return }
            scanned = !erase
            revision = UUID()
            showSources=false
            date = Date()
            message = erase ? tr("History deleted") : tr("Last read %@",localDateTime(date))
        } catch {
            if !Task.isCancelled {
                message = tr("Read failed. Check source settings. Previous results retained.")
            }
        }
    }

    private func ranking(_ groups: [String:Int], _ total: Int) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(total.formatted(.number.locale(AppLanguage.current.locale))).font(.system(size: 36, weight: .bold, design: .rounded))
                .minimumScaleFactor(0.5).lineLimit(1)
            Text(tr("Tokens including cache")).foregroundStyle(.secondary)
            Picker("", selection: $models) {
                Text(tr("Sources")).tag(false)
                Text(tr("Models")).tag(true)
            }.labelsHidden().pickerStyle(.segmented)
            ForEach(groups.keys.sorted { groups[$0]! != groups[$1]! ? groups[$0]! > groups[$1]! : $0 < $1 }, id: \.self) { key in
                let count = groups[key]!
                VStack(spacing: 5) {
                    HStack { Text(key); Spacer(); Text(count.formatted(.number.locale(AppLanguage.current.locale))).monospacedDigit() }
                    ProgressView(value: Double(count), total: Double(total)).tint(.teal)
                }
            }
        }
    }
}
