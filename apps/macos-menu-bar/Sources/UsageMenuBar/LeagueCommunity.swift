import SwiftUI

// UTC is shared across installations. Personal calendars may use another time zone.
struct LeagueDistribution: Decodable {
    struct Cut: Decodable { let lessThan, below: Int }
    struct Place: Decodable { let thousands, place, tied: Int }
    let limited: Bool?
    let size: Int?
    let cuts: [Cut]?
    let personal: Place?

    func interval(for tokens: Int) -> ClosedRange<Int>? {
        guard let size, size >= 20, size < 1_000_000_000, let cuts, !cuts.isEmpty, tokens > 0 else { return nil }
        var lower = 0, upper = size, last = 0, previous = 0
        for cut in cuts {
            guard cut.lessThan > last, cut.below >= previous + 5, cut.below <= size - 5 else { return nil }
            if tokens / 1000 >= cut.lessThan { lower = cut.below }
            else { upper = min(upper, cut.below) }
            last = cut.lessThan
            previous = cut.below
        }
        return (100 * lower / size)...((100 * upper + size - 1) / size)
    }
}

// Jellyfish, AI Engineering Trends, December 2026 edition: "The median developer
// consumed 61M tokens per week in November". collector/league/ui.mjs has the
// same figure for the report page.
let leagueWeeklyMedian = 61e6

// What a month's tokens come to per week, as the report page works it out: over
// the days so far for the running UTC month, over all its days for one that is
// over. A day has no such average.
func leagueWeeklyAverage(tokens: Int, period: String, now: Date = Date()) -> (tokens: Double, running: Bool)? {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = .gmt
    let parts = period.split(separator: "-").compactMap { Int($0) }
    guard period.count == 7, parts.count == 2,
          let month = calendar.date(from: DateComponents(year: parts[0], month: parts[1])),
          let days = calendar.range(of: .day, in: .month, for: month)?.count else { return nil }
    let running = calendar.isDate(now, equalTo: month, toGranularity: .month)
    return (Double(tokens) / Double(running ? calendar.component(.day, from: now) : days) * 7, running)
}

private final class LeagueTransport: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }

    static func send(_ request: URLRequest) async throws -> Data {
        let isPublicRead = request.httpMethod == "GET" && request.value(forHTTPHeaderField: "Authorization") == nil
        guard isPublicRead ? NetworkConsent.allowsFeeds : PrivacyNetworkMode.stored() == .cloudSync else {
            throw URLError(.notConnectedToInternet)
        }
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpShouldSetCookies = false
        configuration.httpCookieStorage = nil
        configuration.urlCredentialStorage = nil
        configuration.urlCache = nil
        configuration.timeoutIntervalForRequest = 15
        configuration.timeoutIntervalForResource = 20
        let session = URLSession(configuration: configuration, delegate: LeagueTransport(), delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        let (bytes,response) = try await session.bytes(for: request)
        try Task.checkCancellation()
        let limit = 512 * 1024
        guard (response as? HTTPURLResponse)?.statusCode == 200, response.expectedContentLength <= limit
            else { throw URLError(.badServerResponse) }
        var data = Data()
        for try await byte in bytes {
            try Task.checkCancellation()
            if data.count >= limit { throw URLError(.dataLengthExceedsMaximum) }
            data.append(byte)
        }
        return data
    }
}

struct LeagueCommunity: View {
    let period: String
    let tokens: Int?
    let partial: Bool
    @AppStorage("league.community.joined") private var participating = false
    @State private var board: LeagueDistribution?
    @State private var status = ""
    @State private var job: Task<Void,Never>?
    @State private var confirmWithdrawal = false
    private let endpoint = "https://league-api.sailinglabs.ai/v1/league"

    var body: some View {
        VStack(alignment:.leading,spacing:10) {
            HStack {
                Label(tr("Community"),systemImage:"person.3").font(.headline)
                Spacer()
                Text(period + " UTC").monospacedDigit().foregroundStyle(.secondary)
            }
            Toggle(tr("Join the community ranking"),isOn:$participating).toggleStyle(.switch)
            Group {
                Text(participating
                    ? tr("Self-reported scores. The service sees your IP. Use one client only.")
                    : tr("Read only. Check the distribution without sending a score or credential. The service sees your IP."))
                if let tokens, tokens > 0 {
                    Text(tr(partial ? "Observed UTC tokens · %@ · partial" : "Observed UTC tokens · %@",tokens.formatted(.number.locale(AppLanguage.current.locale))))
                } else { Text(tr("Waiting for UTC counters.")) }
                if let board { comparison(board) }
                if !status.isEmpty { Text(status).foregroundStyle(.secondary) }
                HStack {
                    Button(participating ? tr("Refresh") : tr("Check standings")) { run() }.disabled(job != nil)
                    if job != nil { ProgressView().controlSize(.small) }
                }
                if participating { participation }
            }
            Divider()
            benchmark
        }
        .font(.callout).padding(13)
        .background(.primary.opacity(0.045),in:RoundedRectangle(cornerRadius:12))
        .onAppear { if participating { run() } }
        .onChange(of: participating) { reload() }
        .onChange(of: period) { reload() }
        .onDisappear { reset() }
    }

    private var benchmark: some View {
        VStack(alignment:.leading,spacing:5) {
            Text(tr("Industry reference · weekly coding tokens")).font(.headline)
            Text(tr("Median 61M · November 2026")).monospacedDigit()
            if let tokens, tokens > 0, !partial, let average = leagueWeeklyAverage(tokens:tokens,period:period) {
                let ratio = (average.tokens/leagueWeeklyMedian).formatted(.number.precision(.fractionLength(2)).locale(AppLanguage.current.locale))
                Text(tr(average.running ? "This month so far averages %@ a week, %@× the published median."
                                        : "Last month averaged %@ a week, %@× the published median.",formatTokens(average.tokens),ratio))
            }
            Text(tr("Tokens per developer per week, summed over four coding tools. A reference, not a rank."))
                .foregroundStyle(.secondary)
            Text(tr("Jellyfish · AI Engineering Trends, December 2026 · 308K engineers at 1,300+ companies"))
                .foregroundStyle(.secondary)
            Text("jellyfish.co/ai-engineering-trends/")
                .font(.caption2).textSelection(.enabled).foregroundStyle(.secondary)
        }
    }

    @ViewBuilder private func comparison(_ result: LeagueDistribution) -> some View {
        if result.limited == true {
            Text(tr("Fewer than 20 entries. Waiting for more participants."))
        } else if let n = result.size, n >= 20 {
            if participating, let p = result.personal, p.thousands == (tokens ?? 0)/1000, !partial,
               let season = LeagueSeason(period:period,rank:p.place,size:n,tied:p.tied,local:false) {
                Text(tr(p.tied > 1 ? "Community rank #%d / %d · tied" : "Community rank #%d / %d",p.place,n)).font(.title2.bold()).monospacedDigit()
                LeagueChallenge(season:season)
            } else if let band = result.interval(for: tokens ?? 0) {
                Text(tr("Local estimate · above %d–%d%% of %d entries",band.lowerBound,band.upperBound,n)).bold()
            } else {
                Text(tr("%d entries · no reliable range yet.",n))
            }
        }
    }

    private func reset() {
        job?.cancel()
        job = nil
        board = nil
        confirmWithdrawal = false
        status = ""
    }

    private func reload() {
        reset()
        if participating { run() }
    }

    private func run(_ action: Int = 0) {
        guard job == nil, action == 0 || participating else { return }
        status = ""
        job = Task {
            defer { if !Task.isCancelled { job = nil } }
            do {
                try Task.checkCancellation()
                if action != 0 {
                    try await update(action)
                    status = action == 1 ? tr("Submitted once.") : tr("Entries withdrawn.")
                    if action == 2 { board = nil; return }
                }
                try Task.checkCancellation()
                var components = URLComponents(string: endpoint)
                components?.queryItems = [
                    URLQueryItem(name: "period", value: period),
                    URLQueryItem(name: "tier", value: "Private")
                ]
                guard let url = components?.url else { throw URLError(.badURL) }
                var request = URLRequest(url: url)
                request.setValue("http://127.0.0.1:4317",forHTTPHeaderField:"Origin")
                if participating, PrivacyNetworkMode.stored() == .cloudSync, let key = credential { request.setValue("Bearer " + key,forHTTPHeaderField:"Authorization") }
                let data = try await LeagueTransport.send(request)
                try Task.checkCancellation()
                board = try JSONDecoder().decode(LeagueDistribution.self,from:data)
            } catch {
                if !Task.isCancelled { status = [status,tr("Could not confirm. Check standings before retrying.")].filter { !$0.isEmpty }.joined(separator:" ") }
            }
        }
    }

    private let identityKey = "League.credential.v1.league-api.sailinglabs.ai"
    private var credential: String? { UserDefaults.standard.string(forKey:identityKey) }
    private var eligible: Bool { !partial && (1000...10_000_000_000_000).contains(tokens ?? 0) }

    private var participation: some View {
        VStack(alignment:.leading,spacing:7) {
            if eligible {
                Text("league-api.sailinglabs.ai · " + period + " UTC · " +
                    tr("%@ tokens, rounded down to 1K. Overall only. A random local credential links entries. No model, account or device names. IP visible. Use only one client.", ((tokens ?? 0)/1000*1000).formatted(.number.locale(AppLanguage.current.locale))))
                    .foregroundStyle(.secondary)
            } else {
                Text(tr("Requires a complete scan of at least 1,000 tokens.")).foregroundStyle(.secondary)
            }
            HStack {
                Button(tr("Submit")) { run(1) }.disabled(!eligible || job != nil)
                Button(tr("Withdraw all…")) { confirmWithdrawal = true }.disabled(credential == nil || job != nil)
            }
        }.alert(tr("Withdraw all entries?"), isPresented: $confirmWithdrawal) {
            Button(tr("Withdraw"), role: .destructive) { run(2) }
            Button(tr("Cancel"), role: .cancel) {}
        } message: {
            Text(tr("Deletes every period for this Mac credential."))
        }
    }

    private func update(_ action: Int) async throws {
        guard participating, action == 2 || (action == 1 && eligible) else { throw URLError(.badURL) }
        var request = URLRequest(url:URL(string:endpoint)!)
        request.setValue("http://127.0.0.1:4317",forHTTPHeaderField:"Origin")
        var key = credential
        if action == 1 {
            if key == nil {
                key = (0..<32).map { _ in String(format:"%02x",UInt8.random(in:0...255)) }.joined()
                UserDefaults.standard.set(key,forKey:identityKey)
            }
            request.httpMethod = "PUT"
            request.setValue("application/json",forHTTPHeaderField:"Content-Type")
            request.httpBody = try JSONSerialization.data(withJSONObject:["period":period,"thousands":(tokens ?? 0)/1000,"tier":"Private"])
        } else { request.httpMethod = "DELETE" }
        guard let key else { throw URLError(.badURL) }
        request.setValue("Bearer " + key,forHTTPHeaderField:"Authorization")
        let data = try await LeagueTransport.send(request)
        let flags = try JSONDecoder().decode([String:Bool].self,from:data)
        guard flags[action == 1 ? "accepted" : "deleted"] == true else { throw URLError(.badServerResponse) }
        if action == 2 { UserDefaults.standard.removeObject(forKey:identityKey) }
    }
}
