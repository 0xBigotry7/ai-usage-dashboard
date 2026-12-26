import SwiftUI
import UniformTypeIdentifiers

struct TokscaleBoard: Decodable {
    let period: String
    let fetched: Int
    let names: [String]
    let scores: [Int]

    func position(_ tokens: Int) -> Int? {
        guard tokens > 0, !scores.isEmpty, !names.isEmpty else { return nil }
        return 1 + scores.prefix { $0 > tokens }.count
    }

    struct Row: Identifiable {
        let id: Int
        let rank: Int
        let name: String
        let tokens: Int
        var local: Bool { id == -1 }
    }

    func rows(_ total: Int) -> [Row] {
        var rows = zip(names.prefix(10),scores).enumerated().map { index, item in
            let (name, score) = item
            let ahead = scores.prefix { $0 > score }.count
            return Row(id:index, rank:ahead + 1 + (total > score ? 1 : 0), name:"@" + name, tokens:score)
        }
        if let rank = position(total) {
            rows.insert(Row(id:-1,rank:rank,name:"YOU",tokens:total), at:min(rows.count,rank-1))
        }
        return rows
    }

    var stamp: String { leagueStamp(fetched) }
}

/// When a copy was taken, from milliseconds.
func leagueStamp(_ fetched: Int) -> String {
    let date = Date(timeIntervalSince1970: Double(fetched)/1000)
    return String(date.ISO8601Format().prefix(16)).replacingOccurrences(of:"T",with:" ") + " UTC"
}

/// "1.234B": the same figures as on the web's boards.
func leagueAmount(_ n:Int) -> String {
    for (unit,m) in [("T",1e12),("B",1e9),("M",1e6),("K",1e3)] where Double(n) >= m {
        return String(format:"%.3f",locale:Locale(identifier:"en_US_POSIX"),Double(n)/m) + unit
    }
    return n.formatted()
}

struct TokscaleState: Decodable {
    let enabled, busy, failed: Bool
    /// Nobody has agreed to the downloads or refused them yet.
    let undecided: Bool?
    let last: Int
    let boards: [TokscaleBoard]
    /// nil from a collector that knows only Tokscale.
    let world: GlobalBoard?

    enum Question { case tokscale, allThree, theTwoOthers }
    /// What is still to be asked before anything is downloaded. An earlier yes
    /// to Tokscale does not cover the two other sites.
    var question: Question? {
        if undecided == true { return world == nil ? .tokscale : .allThree }
        return enabled && world?.decision == .undecided ? .theTwoOthers : nil
    }

    /// The Global board, for the month it covers and once it was agreed to.
    func board(for period: String) -> GlobalBoard? {
        world.flatMap { enabled && $0.decision == .on && $0.period == period ? $0 : nil }
    }
}

private enum TokscaleCollector {
    static func send(_ action:String,_ body:Data? = nil) async throws -> TokscaleState {
        let origin = "http://127.0.0.1:4317"
        var req = URLRequest(url:URL(string:origin + "/league/tokscale/" + action)!,timeoutInterval:8)
        req.httpMethod = "POST"
        req.setValue(origin,forHTTPHeaderField:"Origin")
        req.setValue("scan",forHTTPHeaderField:"X-League-Local")
        if let body {
            req.setValue("application/json",forHTTPHeaderField:"Content-Type")
            req.httpBody = body
        }
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        config.urlCache = nil
        let session = URLSession(configuration: config)
        defer { session.invalidateAndCancel() }
        let (data,response) = try await session.data(for:req)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
        return try JSONDecoder().decode(TokscaleState.self,from:data)
    }
}

struct LeagueTokscale: View {
    let period: String
    let total: Int
    let partial: Bool
    @State private var state: TokscaleState?
    @State private var changing = false
    @State private var problem = false
    @State private var saveError = false
    @State private var includeMe = true
    @State private var serial = 0

    /// The Global board's name stands here from the first question on, and goes with a no.
    private var named: Bool { state?.world != nil && state?.world?.decision != .off }

    var body: some View {
        VStack(alignment:.leading,spacing:10) {
            Text(named ? tr("Global board") : tr("Tokscale · Local comparison")).font(.headline)
            Text(explanation)
                .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal:false,vertical:true)
            question
            if state?.undecided != true && state?.enabled == false {
                Text(tr("Downloads paused. Resume in Download settings."))
            }
            if problem {
                Button(tr("Collector unavailable · Retry")) { Task { await command("status") } }
            }
            if let state, state.enabled {
                let global = state.board(for:period)
                if state.busy {
                    HStack { ProgressView().controlSize(.small); Text(tr("Downloading public scores…")) }
                } else if state.failed && global == nil {
                    Text(tr("Some boards could not be verified. Showing saved snapshots where available."))
                }
                if let global {
                    LeagueGlobal(board:global,total:total,partial:partial,changing:changing,includeMe:$includeMe,
                                 mark:{ name in Task { await mark(name) } },
                                 save:{ save($0.asPoster,as:$0.fileName) })
                } else {
                    tokscale(state)
                }
                TimelineView(.periodic(from:.now,by:10)) { tick in
                    Button(tr("Refresh public boards")) { Task { await command("refresh") } }
                        .disabled(changing || state.busy || tick.date.timeIntervalSince1970*1000 < Double(state.last)+120000)
                }
            }
            if state?.undecided != true { DisclosureGroup(tr("Download settings")) { settings } }
        }.frame(maxWidth:.infinity,alignment:.leading)
        .padding(13).background(.primary.opacity(0.045),in:RoundedRectangle(cornerRadius:12))
        .alert(tr("Could not save PNG"),isPresented:$saveError) { Button(tr("OK")) {} }
        .task {
            while !Task.isCancelled {
                if !changing { await command("status") }
                try? await Task.sleep(for:.seconds(state?.busy == true ? 2 : 15))
            }
        }
    }

    private var explanation: String {
        guard named else { return tr("Daily public scores. Your usage stays on this device.") }
        return state?.world?.decision == .on && state?.board(for:period) == nil
            ? tr("The combined board covers the present UTC month only. Today and last month compare with Tokscale only.")
            : tr("Combines three public leaderboards: Tokscale, Viberank and clawdboard. It is not every AI user, and your place is an estimate.")
    }

    @ViewBuilder private var question: some View {
        switch state?.question {
        case .tokscale:
            ask("Download the public standings from tokscale.ai once a day to compare with them here? Nothing of yours is sent. Tokscale sees your IP address.",
                yes:("Download daily",["on"]),no:("Not now","off"))
        case .allThree:
            ask("Download the public standings from tokscale.ai, viberank.app and clawdboard.ai once a day to see your place among them here? Nothing of yours is sent. The three sites see your IP address.",
                yes:("Download daily",["on","world-on"]),no:("Not now","off"))
        case .theTwoOthers:
            ask("Add viberank.app and clawdboard.ai to this comparison, downloaded once a day like Tokscale? Nothing of yours is sent. Both sites see your IP address.",
                yes:("Add both sites",["world-on"]),no:("Tokscale only","world-off"))
        case nil: EmptyView()
        }
    }

    @ViewBuilder private func ask(_ text:String,yes:(label:String,actions:[String]),no:(label:String,action:String)) -> some View {
        Text(tr(text)).fixedSize(horizontal:false,vertical:true)
        HStack {
            Button(tr(yes.label)) { Task { await command(yes.actions) } }.buttonStyle(.borderedProminent)
            Button(tr(no.label)) { Task { await command(no.action) } }
        }.disabled(changing)
    }

    @ViewBuilder private func tokscale(_ state:TokscaleState) -> some View {
        if let board = state.boards.first(where: { $0.period == period }), !board.scores.isEmpty {
            let tokens = includeMe ? total : 0
            if total > 0 {
                Toggle(tr("Insert my observed total locally"),isOn:$includeMe).toggleStyle(.checkbox)
            }
            TokscalePanel(board:board,total:tokens,partial:partial)
            if let rank = board.position(tokens),
               let season = LeagueSeason(period:board.period,rank:rank,size:board.scores.count+1,
                   tied:1+board.scores.filter { $0 == tokens }.count,local:true,partial:partial) {
                LeagueChallenge(season:season)
            }
            Button(tr("Save leaderboard PNG…")) {
                save(TokscalePanel(board:board,total:tokens,partial:partial,poster:true),as:"League-Tokscale-" + board.period + ".png")
            }
        } else if !state.busy {
            Text(tr("No verified scores for this period."))
        }
    }

    @ViewBuilder private var settings: some View {
        let world = state?.enabled == true ? state?.world?.decision : nil
        Text(world == .on ? tr("Each site sees your IP. Pausing clears the cache and your marked handle.")
             : tr("Tokscale sees your IP. Pausing clears the cache.")).font(.caption).fixedSize(horizontal:false,vertical:true)
        Button(state?.enabled == true ? tr("Pause downloads") : tr("Resume daily downloads")) {
            Task { await command(state?.enabled == true ? "off" : "on") }
        }.disabled(changing || state == nil)
        if world == .on {
            Button(tr("Remove Viberank and clawdboard")) { Task { await command("world-off") } }.disabled(changing)
        } else if world == .off {
            Text(tr("Add viberank.app and clawdboard.ai to this comparison, downloaded once a day like Tokscale? Nothing of yours is sent. Both sites see your IP address."))
                .font(.caption).fixedSize(horizontal:false,vertical:true)
            Button(tr("Add both sites")) { Task { await command("world-on") } }.disabled(changing)
        }
    }

    private func command(_ action:String) async { await command([action]) }

    /// Sends one action after the other and shows the last answer; a later one that fails keeps the earlier answer.
    private func command(_ actions:[String],_ body:Data? = nil) async {
        serial += 1
        let requestID = serial
        changing = actions != ["status"]
        defer { if serial == requestID { changing = false } }
        var answer: TokscaleState?
        var failed = false
        do {
            for action in actions { answer = try await TokscaleCollector.send(action,body) }
        } catch { failed = true }
        guard serial == requestID else { return }
        if let answer { state = answer }
        if !failed { problem = false } else if !Task.isCancelled { problem = true }
    }

    private func mark(_ name:String?) async {
        guard let body = try? JSONEncoder().encode(["name":name]) else { return }
        await command(["me"],body)
    }

    private func save(_ card:some View,as name:String) {
        let panel = NSSavePanel()
        panel.allowedContentTypes = [.png]
        panel.nameFieldStringValue = name
        guard panel.runModal() == .OK, let url = panel.url else { return }
        do {
            guard let data = leaguePoster(card) else { throw CocoaError(.fileWriteUnknown) }
            try data.write(to:url,options:.atomic)
        } catch { saveError = true }
    }
}

/// A board as the picture that is saved: 1200 by 1500 pixels.
@MainActor func leaguePoster(_ card:some View) -> Data? {
    let renderer = ImageRenderer(content:card.frame(width:480,height:600).background(Color(red:0.046,green:0.068,blue:0.113)))
    renderer.scale = 2.5
    return renderer.cgImage.flatMap { NSBitmapImageRep(cgImage:$0).representation(using:.png,properties:[:]) }
}

struct TokscalePanel: View {
    let board: TokscaleBoard
    let total: Int
    let partial: Bool
    var poster = false
    private let mint = Color(red:0.64,green:0.96,blue:0.88)

    var body: some View {
        let rank = board.position(total)
        let rows = board.rows(total)
        let maximum = max(1,rows.first?.tokens ?? 0)
        VStack(alignment:.leading,spacing:0) {
            HStack {
                Text("✳ AI Usage League").fontWeight(.semibold)
                Spacer()
                Text("TOKSCALE").font(.caption.monospaced()).foregroundStyle(mint)
            }
            HStack {
                VStack(alignment:.leading,spacing:5) {
                    Text(board.period + " UTC").font(.caption.monospaced())
                    if let rank {
                        Text("#\(rank) / \(board.scores.count + 1)").font(.system(size:poster ? 32 : 24,weight:.semibold,design:.rounded))
                        Text(leagueAmount(total) + " TOKENS").font(.caption.monospaced()).foregroundStyle(mint)
                    } else { Text("TOP 10").font(.title.bold()) }
                }.lineLimit(1).minimumScaleFactor(0.65)
                Spacer()
                TokscaleRing().frame(width:poster ? 148 : 84,height:poster ? 148 : 84)
            }.frame(height:poster ? 158 : 100)
            ForEach(rows) { row in
                HStack(spacing:8) {
                    Text(String(format:"%02d",row.rank)).monospacedDigit().frame(width:40,alignment:.leading)
                    Text(row.name).lineLimit(1).minimumScaleFactor(0.65)
                    Spacer(minLength:0)
                    if poster {
                        Capsule().fill(.white.opacity(0.10)).frame(width:90,height:4)
                            .overlay(alignment:.leading) {
                                Capsule().fill(LinearGradient(colors:[.indigo,mint],startPoint:.leading,endPoint:.trailing))
                                    .frame(width:max(2,90*Double(row.tokens)/Double(maximum)),height:4)
                            }
                    }
                    Text(leagueAmount(row.tokens)).font(.system(size:12,weight:.semibold,design:.monospaced)).layoutPriority(1)
                        .frame(width:76,alignment:.trailing)
                }.padding(.horizontal,6).frame(height:poster ? 30 : 25)
                    .foregroundStyle(row.local ? mint : .white)
                    .background(row.local ? mint.opacity(0.14) : .clear,in:RoundedRectangle(cornerRadius:6))
                    .help(row.tokens.formatted(.number.locale(AppLanguage.current.locale)))
            }
            if poster { Spacer(minLength:6) }
            Text(rank == nil ? tr("Public snapshot") :
                    tr(partial ? "Local insertion · not submitted · partial logs" : "Local insertion · not submitted"))
                .foregroundStyle(mint).font(.caption.bold()).padding(.top,8)
            Text(tr("Tokscale · %d public accounts · %@",board.scores.count,board.stamp))
                .font(.caption2).foregroundStyle(.white.opacity(0.72)).padding(.top,4)
        }.padding(poster ? 22 : 14).font(.system(size:13)).foregroundStyle(.white)
            .background(Color(red:0.046,green:0.068,blue:0.113), in:RoundedRectangle(cornerRadius:14))
    }
}

struct TokscaleRing: View {
    var body: some View {
        Canvas { c,size in
            c.translateBy(x:size.width/2,y:size.height/2)
            c.scaleBy(x:size.width/150,y:size.height/150)
            c.blendMode = .plusLighter
            let shade = GraphicsContext.Shading.linearGradient(Gradient(colors:[.mint,.blue,.indigo,.mint]),
                startPoint:.init(x:-58,y:-54),endPoint:.init(x:60,y:60))
            for i in 0..<110 {
                let f = Double(i)/109
                var path = Path()
                for j in 0...300 {
                    let t = Double(j)*Double.pi/150
                    let r = 46 + 12*sin(9*t+f*2.8) + 8*cos(3*t+f*6.28)
                    let point = CGPoint(x:r*cos(t+f)+7*sin(6.28*f+t*2),y:r*sin(t+f)*0.93+5*cos(3*t+6.28*f))
                    if j == 0 { path.move(to:point) } else { path.addLine(to:point) }
                }
                c.opacity = 0.3 + 0.33*pow(cos(f*6.28),2)
                c.stroke(path,with:shade,lineWidth:0.36)
            }
        }
    }
}
