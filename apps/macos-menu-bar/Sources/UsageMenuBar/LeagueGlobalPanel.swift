import SwiftUI

/// The Global board on the League page: the place, the filter, the sites and the user's own handle.
struct LeagueGlobal: View {
    let board: GlobalBoard
    let total: Int
    let partial: Bool
    let changing: Bool
    @Binding var includeMe: Bool
    /// Marks a public handle as the user's own, or takes the mark back.
    let mark: (String?) -> Void
    let save: (GlobalPanel) -> Void
    @State private var site: GlobalSite?

    var body: some View {
        let tokens = includeMe ? total : 0
        let standing = board.standing(total:tokens,site:site)
        let panel = GlobalPanel(board:board,standing:standing,total:tokens,partial:partial,site:site)
        VStack(alignment:.leading,spacing:10) {
            Picker(tr("Source"),selection:$site) {
                Text(tr("All")).tag(GlobalSite?.none)
                ForEach(GlobalSite.allCases) { Text($0.name).tag(GlobalSite?.some($0)) }
            }.pickerStyle(.segmented).labelsHidden()
            if total > 0 {
                Toggle(tr("Insert my observed total locally"),isOn:$includeMe).toggleStyle(.checkbox)
            } else {
                Text(tr("Read your local logs to see your place."))
            }
            if standing.rows.isEmpty {
                Text(tr("No verified scores for this period."))
            } else {
                panel.marking(changing ? nil : mark)
            }
            if !standing.missing.isEmpty {
                Label(tr("Incomplete board. Missing: %@.",GlobalSite.names(standing.missing)),systemImage:"exclamationmark.triangle")
                    .fixedSize(horizontal:false,vertical:true)
            }
            if standing.atBest && standing.place != nil {
                Label(tr("%@ shows only the top of its list. People ahead of you may be missing, so your place is “at best”.",
                         GlobalSite.names(standing.cutOff)),systemImage:"info.circle")
                    .fixedSize(horizontal:false,vertical:true)
            }
            GlobalSites(board:board)
            GlobalHandle(board:board,inserted:tokens > 0,changing:changing,mark:mark)
            // The record is kept for the whole board only: one site is another field.
            if site == nil, let season = standing.season(period:board.period,partial:partial) {
                LeagueChallenge(season:season)
            }
            if !standing.rows.isEmpty {
                Button(tr("Save leaderboard PNG…")) { save(panel) }
            }
        }
    }
}

/// Which sites the board is made of, how many accounts each gave and when.
private struct GlobalSites: View {
    let board: GlobalBoard

    var body: some View {
        VStack(alignment:.leading,spacing:5) {
            ForEach(GlobalSite.allCases) { site in
                HStack(alignment:.firstTextBaseline) {
                    Link(site.name,destination:site.page)
                    Spacer(minLength:12)
                    let (text,problem) = status(board.source(site))
                    Text(text).foregroundStyle(problem ? AnyShapeStyle(.orange) : AnyShapeStyle(.secondary))
                        .multilineTextAlignment(.trailing).monospacedDigit()
                }
            }
        }.font(.caption).padding(.vertical,2)
    }

    private func status(_ source:GlobalBoard.Source?) -> (String,Bool) {
        guard let source, let date = source.date else {
            return source?.failed == true ? (tr("Could not be read"),true) : (tr("Not downloaded yet"),false)
        }
        let time = shortDateTime(date)
        return source.failed ? (tr("Last refresh failed · copy from %@",time),true)
            : (tr("%d public accounts",source.count) + " · " + time,false)
    }
}

/// "This is me": finds the user's public handle, so that nobody is counted twice.
private struct GlobalHandle: View {
    let board: GlobalBoard
    let inserted: Bool
    let changing: Bool
    let mark: (String?) -> Void
    @State private var text = ""

    var body: some View {
        if let me = board.me {
            HStack(alignment:.firstTextBaseline) {
                Text(!board.hasMarkedRow ? tr("@%@ is marked as you, but is not on this board this month.",me)
                     : inserted ? tr("You are @%@. That row is left out, so you are not counted twice.",me)
                     : tr("You are @%@.",me))
                    .fixedSize(horizontal:false,vertical:true)
                Spacer(minLength:12)
                Button(tr("Undo")) { mark(nil) }.disabled(changing)
            }
        } else {
            DisclosureGroup(tr("Already on one of these boards?")) {
                VStack(alignment:.leading,spacing:8) {
                    Text(tr("Mark your public handle, so you are not counted twice. The mark stays on this computer."))
                        .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal:false,vertical:true)
                    TextField(tr("Your public handle"),text:$text).textFieldStyle(.roundedBorder).frame(maxWidth:280)
                    let found = board.handles(matching:text)
                    ForEach(found,id:\.name) { entry in
                        HStack {
                            VStack(alignment:.leading,spacing:1) {
                                Text(handle(entry.name)).lineLimit(1).truncationMode(.middle)
                                Text(GlobalSite.names(entry.sources)).font(.caption).foregroundStyle(.secondary)
                            }
                            Spacer(minLength:12)
                            Text(leagueAmount(entry.score)).monospacedDigit().foregroundStyle(.secondary)
                            Button(tr("This is me")) { text = ""; mark(entry.name) }.disabled(changing)
                        }
                    }
                    if found.isEmpty, !text.trimmingCharacters(in:.whitespaces).isEmpty {
                        Text(tr("No such handle on this board this month.")).foregroundStyle(.secondary)
                    }
                }
            }
        }
    }
}

/// A handle keeps its @ in front in a page that reads from right to left too.
private func handle(_ name:String) -> String { "\u{2066}@" + name + "\u{2069}" }

/// The board itself, on the page and in the saved picture.
struct GlobalPanel: View {
    let board: GlobalBoard
    let standing: GlobalStanding
    let total: Int
    let partial: Bool
    let site: GlobalSite?
    var poster = false
    private var mark: ((String) -> Void)?
    @Environment(\.accessibilityReduceMotion) private var still
    @Environment(\.layoutDirection) private var direction
    private let mint = Color(red:0.64,green:0.96,blue:0.88)

    init(board:GlobalBoard,standing:GlobalStanding,total:Int,partial:Bool,site:GlobalSite?) {
        self.board = board
        self.standing = standing
        self.total = total
        self.partial = partial
        self.site = site
    }

    /// Lets a row be marked as the user's own.
    func marking(_ mark:((String?) -> Void)?) -> GlobalPanel {
        var panel = self
        panel.mark = mark
        return panel
    }
    var asPoster: GlobalPanel {
        var panel = self
        panel.poster = true
        return panel
    }
    var fileName: String { "League-Global-" + (site.map { $0.name + "-" } ?? "") + board.period + ".png" }

    private var sites: [GlobalSite] { (site.map { [$0] } ?? GlobalSite.allCases).filter { !standing.missing.contains($0) } }
    /// The time of the oldest copy in the board.
    private var stamp: String { sites.compactMap { board.source($0)?.fetched }.min().map(leagueStamp) ?? "" }
    private var accounts: Int { standing.size - (standing.place == nil ? 0 : 1) }

    var body: some View {
        VStack(alignment:.leading,spacing:0) {
            HStack {
                Text("✳ AI Usage League").fontWeight(.semibold)
                Spacer()
                Text(tr("Global board").uppercased() + (site.map { " · " + $0.name } ?? ""))
                    // The fixed-width face pulls joined Arabic letters apart.
                    .font(AppLanguage.current == .arabic ? .caption : .caption.monospaced()).foregroundStyle(mint).lineLimit(1)
            }
            HStack(spacing:12) {
                hero
                Spacer(minLength:0)
                TokscaleRing().frame(width:poster ? 128 : 96,height:poster ? 128 : 96)
            }.frame(height:poster ? 142 : 124)
            ForEach(standing.shown(top:10,around:poster ? 0 : 2)) { row in
                if row.afterGap && !poster {
                    Text("⋯").foregroundStyle(.white.opacity(0.5)).frame(maxWidth:.infinity).frame(height:14).accessibilityHidden(true)
                }
                line(row)
            }
            if poster { Spacer(minLength:4) }
            Text(standing.place == nil ? tr("Public snapshot") :
                    tr(partial ? "Local insertion · not submitted · partial logs" : "Local insertion · not submitted"))
                .foregroundStyle(mint).font(.caption.bold()).padding(.top,8)
            // On the page the sites are listed under the board.
            if poster {
                Group {
                    if !standing.missing.isEmpty { Text(tr("Incomplete board. Missing: %@.",GlobalSite.names(standing.missing))) }
                    Text(tr("%@ · %d public accounts · %@",GlobalSite.names(sites),accounts,stamp))
                }.font(.caption2).foregroundStyle(.white.opacity(0.72)).padding(.top,3)
            }
        }.padding(poster ? 22 : 14).font(.system(size:13)).foregroundStyle(.white)
            .background(Color(red:0.046,green:0.068,blue:0.113),in:RoundedRectangle(cornerRadius:14))
            .environment(\.colorScheme,.dark)
    }

    private var hero: some View {
        VStack(alignment:.leading,spacing:3) {
            Text(board.period + " UTC").font(.caption.monospaced()).foregroundStyle(.white.opacity(0.72))
            if let place = standing.place {
                HStack(alignment:.firstTextBaseline,spacing:8) {
                    if standing.atBest { Text(tr("at best")).font(.system(size:15,weight:.medium)).foregroundStyle(mint) }
                    HStack(alignment:.firstTextBaseline,spacing:7) {
                        // Where the line runs from the right, # stays on the left of its number
                        // and the stroke stands between the place and the field.
                        Text("\u{2066}#\(place)\u{2069}").font(.system(size:46,weight:.semibold,design:.rounded)).tracking(-0.8)
                            .contentTransition(.numericText())
                        Text((direction == .rightToLeft ? "\u{200F}" : "") + "/ \(standing.size)" + (standing.atBest ? "+" : "")).font(.system(size:20,weight:.medium,design:.rounded))
                            .foregroundStyle(.white.opacity(0.7))
                    }.monospacedDigit()
                }.animation(still ? nil : .snappy,value:place)
                if let ahead = standing.ahead, ahead > 0 {
                    Text(ahead == 100 ? tr("Ahead of everyone on this board") : tr("Ahead of %d%% of this board",ahead))
                        .font(.system(size:14,weight:.semibold))
                }
                Text(leagueAmount(total) + " TOKENS").font(.caption.monospaced()).foregroundStyle(mint)
            } else {
                Text("TOP 10").font(.system(size:34,weight:.semibold,design:.rounded))
                Text(tr("%d public accounts",accounts)).font(.system(size:14,weight:.semibold))
            }
        }.lineLimit(1).minimumScaleFactor(0.6)
    }

    @ViewBuilder private func line(_ row:GlobalStanding.Row) -> some View {
        let own = row.local || row.mine
        let view = HStack(spacing:8) {
            Text(String(format:"%02d",row.rank)).monospacedDigit().minimumScaleFactor(0.7).frame(width:34,alignment:.leading)
            Text(row.local ? row.name : handle(row.name)).truncationMode(.middle)
            Text(row.local ? "" : GlobalSite.names(row.sources)).font(.system(size:10)).foregroundStyle(.white.opacity(0.6))
                .layoutPriority(1)
            Spacer(minLength:0)
            Text(leagueAmount(row.score)).font(.system(size:12,weight:.semibold,design:.monospaced))
                .frame(width:64,alignment:.trailing).layoutPriority(2)
        }.lineLimit(1).padding(.horizontal,6).frame(height:poster ? 30 : 25)
            .foregroundStyle(own ? mint : .white)
            .background(own ? mint.opacity(0.14) : .clear,in:RoundedRectangle(cornerRadius:6))
            .contentShape(Rectangle())
            .help((row.local ? "" : handle(row.name) + " · ") + row.score.formatted(.number.locale(AppLanguage.current.locale)))
        if let mark, !own, board.me == nil {
            view.contextMenu { Button(tr("This is me")) { mark(row.name) } }
        } else { view }
    }
}
