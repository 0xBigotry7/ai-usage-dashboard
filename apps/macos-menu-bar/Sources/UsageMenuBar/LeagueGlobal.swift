import Foundation

/// The three public leaderboards that the collector joins into the Global board.
enum GlobalSite: String, CaseIterable, Identifiable {
    case tokscale, viberank, clawdboard

    var id: String { rawValue }
    /// As each site writes its own name; the same in every language.
    var name: String {
        switch self {
        case .tokscale: "Tokscale"
        case .viberank: "Viberank"
        case .clawdboard: "clawdboard"
        }
    }
    /// For the browser only. The app itself never contacts the sites.
    var page: URL {
        switch self {
        case .tokscale: URL(string: "https://tokscale.ai/leaderboard")!
        case .viberank: URL(string: "https://www.viberank.app")!
        case .clawdboard: URL(string: "https://clawdboard.ai")!
        }
    }

    /// The names of the sites with these ids, in the usual order.
    static func names(_ ids: [String]) -> String {
        names(allCases.filter { ids.contains($0.rawValue) })
    }
    static func names(_ sites: [GlobalSite]) -> String { sites.map(\.name).joined(separator: " · ") }
}

/// The `world` part of the collector's answer: this UTC month on the three sites,
/// one entry per handle, highest total first. A collector older than it sends none.
struct GlobalBoard: Decodable, Equatable {
    enum Decision: String, Decodable { case undecided, on, off }

    struct Source: Decodable, Equatable {
        let id: String
        let count: Int
        /// In milliseconds; nil until a first copy is in.
        let fetched: Int?
        let failed: Bool
        /// The site cut its list off, so people may be missing from it.
        let truncated: Bool

        var date: Date? { fetched.map { Date(timeIntervalSince1970: Double($0) / 1000) } }
    }

    struct Entry: Decodable, Equatable {
        let name: String
        let score: Int
        let sources: [String]
    }

    let decision: Decision
    let period: String
    /// The public handle that the user marked as their own.
    let me: String?
    let sources: [Source]
    let entries: [Entry]

    func source(_ site: GlobalSite) -> Source? { sources.first { $0.id == site.rawValue } }

    private func isMe(_ name: String) -> Bool { me.map { $0.lowercased() == name.lowercased() } ?? false }
    var hasMarkedRow: Bool { me != nil && entries.contains { isMe($0.name) } }

    /// The board of one site, or of all three, with the local total in its place.
    /// The marked handle's row is out while the local total is in, so nobody counts twice.
    func standing(total: Int, site: GlobalSite? = nil) -> GlobalStanding {
        var rows = entries.filter { entry in
            (site.map { entry.sources.contains($0.rawValue) } ?? true) && !(total > 0 && isMe(entry.name))
        }.map { GlobalStanding.Row(name: $0.name, score: $0.score, sources: $0.sources, mine: isMe($0.name)) }
        if total > 0, !rows.isEmpty {
            let above = rows.prefix { $0.score > total }.count
            rows.insert(.init(name: "YOU", score: total, sources: [], local: true), at: above)
        }
        for index in rows.indices {
            rows[index].id = index
            rows[index].rank = index > 0 && rows[index - 1].score == rows[index].score ? rows[index - 1].rank : index + 1
        }
        let shown = site.map { [$0] } ?? GlobalSite.allCases
        return GlobalStanding(rows: rows, missing: shown.filter { source($0)?.fetched == nil },
                              cutOff: shown.filter { source($0)?.truncated == true })
    }

    /// Entries whose handle holds `text`: the exact handle, then those that begin with it, then the rest.
    func handles(matching text: String, limit: Int = 5) -> [Entry] {
        var wanted = text.trimmingCharacters(in: .whitespaces).lowercased()
        if wanted.hasPrefix("@") { wanted.removeFirst() }
        guard !wanted.isEmpty else { return [] }
        var groups: [[Entry]] = [[], [], []]
        for entry in entries {
            let name = entry.name.lowercased()
            if name == wanted { groups[0].append(entry) }
            else if name.hasPrefix(wanted) { groups[1].append(entry) }
            else if name.contains(wanted) { groups[2].append(entry) }
        }
        return Array(groups.joined().prefix(limit))
    }
}

/// A ranked board: a place is one more than the number of higher totals, and equals share it.
struct GlobalStanding: Equatable {
    struct Row: Identifiable, Equatable {
        /// The position from the top, which equals do not share.
        var id = 0
        var rank = 0
        let name: String
        let score: Int
        let sources: [String]
        var local = false
        var mine = false
        /// Rows were passed over in front of this one.
        var afterGap = false
    }

    let rows: [Row]
    /// Sites that belong on this board and have no copy yet.
    let missing: [GlobalSite]
    /// Sites that sent only the top of their list.
    let cutOff: [GlobalSite]

    private var own: Row? { rows.first(where: \.local) }
    var place: Int? { own?.rank }
    var size: Int { rows.count }
    var tied: Int { own.map { own in rows.filter { $0.score == own.score }.count } ?? 0 }
    var atBest: Bool { !cutOff.isEmpty }
    /// How many percent of the others have a lower total, rounded down. nil when
    /// a list was cut off: nobody knows how many people the rest of it would add.
    var ahead: Int? {
        guard let place, size > 1, !atBest else { return nil }
        return 100 * (size - (place - 1) - tied) / (size - 1)
    }

    /// The first `top` rows and those around the user's own.
    func shown(top: Int, around: Int) -> [Row] {
        let own = rows.firstIndex(where: \.local) ?? rows.firstIndex(where: \.mine)
        var result = Array(rows.prefix(top))
        guard let own else { return result }
        var first = max(0, own - around)
        // A gap that hides one row only is no shorter than the row.
        if first == top + 1 { first = top }
        let near = rows[first...min(rows.count - 1, own + around)].drop { $0.id < top }
        let gap = (near.first?.id ?? top) > top
        result += near
        if gap { result[top].afterGap = true }
        return result
    }

    /// nil while a site is missing or cut off: a place in the smaller field would
    /// stay on record as the best, and its badge too.
    func season(period: String, partial: Bool) -> LeagueSeason? {
        guard let place, missing.isEmpty, !atBest else { return nil }
        return LeagueSeason(period: period, rank: place, size: size, tied: tied, local: true, partial: partial, global: true)
    }
}
