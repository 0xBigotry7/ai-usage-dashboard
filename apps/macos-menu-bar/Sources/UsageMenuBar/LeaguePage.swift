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
}

private enum LeagueReader {
    static let labels = ["codex": "Codex", "claude": "Claude Code", "kimi": "Kimi Code", "antigravity": "Antigravity"]
    static let offset = 0
    static let zone = "UTC"

    static func read(_ selected: Set<String>, history: Bool, retain: Bool, erase: Bool = false) async throws -> LeagueReport {
        let origin = "http://127.0.0.1:4317"
        let session = URLSession(configuration: .ephemeral)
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
            report.retainedDates?.append(contentsOf: part.retainedDates ?? [])
        }
        return report
    }
}

struct LeagueAwards {
    let level: Int
    let badges: [Badge]
    let remaining: Int
    var theme: Int { [2, 2, 0, 1][level] }
    var name: String { ["Unranked", "Ice", "Aurora", "Solar"][level] }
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
        level = total >= 1_000_000_000 ? 3 : total >= 100_000_000 ? 2 : total > 0 ? 1 : 0
        remaining = max(0, [1, 100_000_000, 1_000_000_000, 0][level] - total)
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
                Text("LV " + String(awards.level) + "  /  " + awards.name.uppercased()).bold()
                Spacer()
                if awards.remaining > 0 {
                    Text(tr("Next level in %@ tokens", awards.remaining.formatted()))
                        .font(.caption).foregroundStyle(.secondary)
                } else {
                    Text(tr("Highest level")).foregroundStyle(.secondary)
                }
            }
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 145), alignment: .leading)], spacing: 8) {
                ForEach(awards.badges, id: \.icon) { badge in
                    HStack {
                        Image(systemName: badge.earned ? badge.icon : "lock")
                            .frame(width: 24).foregroundStyle(badge.earned ? LeagueCard.colors[awards.theme] : Color.secondary)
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

struct LeaguePage: View {
    @AppStorage("league.retain") private var retain = true
    @State private var confirmErase = false
    @State private var fullHistory = false
    @State private var selected = Set<String>()
    @Binding var report: LeagueReport
    var initialTab = "boards"
    @State private var classic = false
    @State private var revision = UUID()
    @State private var busy = false
    @State private var showSources = false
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
            HStack {
                if !classic {
                    DisclosureGroup(tr("Local logs"),isExpanded:$showSources) {
                        controls
                        if !message.isEmpty { Text(message).font(.caption) }
                    }
                }
                Spacer()
                Button(classic ? tr("Back") : tr("Cards & settings")) { classic.toggle() }
            }.padding(.horizontal,14)
            if classic {
                ScrollView { reportBody.padding(14) }
            } else {
                LeagueExplorer(report:report,language:AppLanguage.current.rawValue,tab:initialTab)
                    .id(revision).frame(maxWidth:.infinity,maxHeight:.infinity)
            }
        }
    }

    @ViewBuilder private var reportBody: some View {
        let rows = report.rows.filter { $0.date.hasPrefix(period) }
        let total = rows.reduce(0) { $0 + $1.total }
        let cached = rows.reduce(0) { $0 + ($1.cache ?? 0) }
        let split = rows.allSatisfy { $0.cache != nil }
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
                let card = LeagueCard(total: total, cache: split ? cached : nil, period: period + "  " + LeagueReader.zone,
                                      awards: awards, partial: report.partial)
                ViewThatFits(in: .horizontal) {
                    HStack(alignment: .top, spacing: 24) {
                        ranking(groups, total).frame(minWidth: 254)
                        preview(card)
                    }
                    VStack(spacing: 20) { ranking(groups, total); preview(card) }
                }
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
                .confirmationDialog(tr("Delete selected League history and backup? Original logs are untouched."),isPresented:$confirmErase,titleVisibility:.visible) {
                    Button(tr("Delete history"),role:.destructive) { Task { await load(erase:true) } }
                }
            Toggle(tr("Include all retained logs"),isOn:$fullHistory).toggleStyle(.checkbox).disabled(busy)
            HStack {
                Button(tr("Read selected logs")) { Task { await load() } }
                    .buttonStyle(.borderedProminent).disabled(busy || selected.isEmpty)
                Button(tr("Import device…")) { importDevice() }.disabled(busy)
                if busy { ProgressView().controlSize(.small) }
                Button(tr("Clear view")) {
                    report = LeagueReport(); revision = UUID(); selected.removeAll(); message = ""
                }.disabled(busy)
            }
        }
    }

    private func importDevice() {
        let panel=NSOpenPanel()
        panel.allowedContentTypes=[.json]
        guard panel.runModal() == .OK, let url=panel.url else {return}
        do {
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
                      nums[1]+nums[2]+nums[3]<=x.total,nums[4]<=nums[2],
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
            report.partial=report.partial || file.partial
            report.imports=index
            revision=UUID()
            message=tr("Merged locally. A new scan replaces the report.")
        } catch {message=tr("Invalid League export")}
    }

    private func load(erase: Bool = false) async {
        busy = true
        defer { busy = false }
        do {
            report = try await LeagueReader.read(selected,history:fullHistory,retain:retain,erase:erase)
            revision = UUID()
            showSources=false
            date = Date()
            message = erase ? tr("History deleted") : tr("Last read %@",localDateTime(date))
        } catch {
            message = tr("Read failed. Check source settings. Previous results retained.")
        }
    }

    private func ranking(_ groups: [String:Int], _ total: Int) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(total.formatted()).font(.system(size: 36, weight: .bold, design: .rounded))
                .minimumScaleFactor(0.5).lineLimit(1)
            Text(tr("Tokens including cache")).foregroundStyle(.secondary)
            Picker("", selection: $models) {
                Text(tr("Sources")).tag(false)
                Text(tr("Models")).tag(true)
            }.labelsHidden().pickerStyle(.segmented)
            ForEach(groups.keys.sorted { groups[$0]! > groups[$1]! }, id: \.self) { key in
                let count = groups[key]!
                VStack(spacing: 5) {
                    HStack { Text(key); Spacer(); Text(count.formatted()).monospacedDigit() }
                    ProgressView(value: Double(count), total: Double(total)).tint(.teal)
                }
            }
        }
    }

    private func preview(_ card: LeagueCard) -> some View {
        VStack(spacing: 12) {
            card
            HStack {
                Text(tr("%d / 6 badges", card.awards.count)).font(.caption)
                Spacer()
                Button(tr("Save PNG…")) { save(card) }
            }
        }.frame(width: 240)
    }

    private func save(_ card: LeagueCard) {
        let panel = NSSavePanel()
        panel.allowedContentTypes = [.png]
        panel.nameFieldStringValue = "AI-Usage-League-" + period + ".png"
        guard panel.runModal() == .OK, let url = panel.url else { return }
        let renderer = ImageRenderer(content: card)
        renderer.scale = 5
        do {
            guard let image = renderer.cgImage,
                  let png = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:])
            else { throw CocoaError(.fileWriteUnknown) }
            try png.write(to: url, options: .atomic)
        } catch { message = tr("Could not save PNG") }
    }
}

struct LeagueCard: View {
    let total: Int
    let cache: Int?
    let period: String
    let awards: LeagueAwards
    private var levelLabel: String {
        let name = awards.name.uppercased()
        let unit = awards.count == 1 ? "BADGE" : "BADGES"
        return "LV \(awards.level) · \(name) / \(awards.count) \(unit)" + (partial ? " · PARTIAL" : "")
    }
    private var theme: Int { awards.theme }
    let partial: Bool
    static let colors = [Color.mint, .orange, .cyan]

    var body: some View {
        let accent = Self.colors[theme]
        let secondary = [Color.indigo, .pink, .blue][theme]
        let petals = 5 + Int(5 * Double(cache ?? 0) / Double(max(total,1)))
        VStack(spacing: 6) {
            HStack {
                Text("✳ AI Usage League").bold()
                Spacer()
                Text(period).font(.system(size: 8, design: .monospaced)).foregroundStyle(accent)
            }
            Canvas { context, size in
                context.translateBy(x: size.width/2, y: size.height/2)
                for i in 0..<60 {
                    var path = Path()
                    let phase = Double(i) / 60
                    for j in 0...240 {
                        let angle = Double(j) * .pi / 120
                        let r = 42 + 11*sin(Double(petals)*angle+phase*3) + 8*cos(3*angle+phase*6)
                        let point = CGPoint(x: r*cos(angle+phase), y: r*sin(angle+phase))
                        if j == 0 { path.move(to: point) } else { path.addLine(to: point) }
                    }
                    context.stroke(path, with: .color((i < 30 ? accent : secondary).opacity(0.58)), lineWidth: 0.5)
                }
            }.frame(height: 126)
            Text(levelLabel).font(.system(size: 9, design: .monospaced)).foregroundStyle(accent)
            Text(total.formatted(.number.notation(.compactName).precision(.fractionLength(0...2))))
                .font(.system(size: 38, weight: .bold, design: .rounded)).lineLimit(1).minimumScaleFactor(0.55)
            Text(total.formatted() + " TOKENS · INCL. CACHE").monospacedDigit().lineLimit(1).minimumScaleFactor(0.7)
            if let cache { Text("CACHE READS   " + cache.formatted()).font(.system(size: 10)).foregroundStyle(accent) }
        }.font(.system(size: 11)).foregroundStyle(.white).padding(16).frame(width: 240,height: 300)
            .background(RadialGradient(colors: [secondary.opacity(0.35), .clear], center: .top, startRadius: 0, endRadius: 250))
            .background(Color(red: 0.05, green: 0.08, blue: 0.14)).clipShape(RoundedRectangle(cornerRadius: 16))
    }
}
