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

private final class LeagueTransport: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }

    static func send(_ request: URLRequest) async throws -> Data {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpShouldSetCookies = false
        configuration.httpCookieStorage = nil
        configuration.urlCredentialStorage = nil
        configuration.urlCache = nil
        configuration.timeoutIntervalForRequest = 15
        let session = URLSession(configuration: configuration, delegate: LeagueTransport(), delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        let (data,response) = try await session.data(for: request)
        try Task.checkCancellation()
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
        return data
    }
}

struct LeagueCommunity: View {
    let period: String
    let tokens: Int?
    let partial: Bool
    @State private var participating = false
    @State private var board: LeagueDistribution?
    @State private var status = ""
    @State private var job: Task<Void,Never>?
    @State private var prompt = 0
    private let endpoint = "https://league-api.sailinglabs.ai/v1/league"

    private func copy(_ en: String, _ zh: String) -> String {
        AppLanguage.current == .simplifiedChinese ? zh : en
    }

    var body: some View {
        VStack(alignment:.leading,spacing:10) {
            HStack {
                Label(copy("Community","社区榜"),systemImage:"person.3").font(.headline)
                Spacer()
                Text(period + " UTC").monospacedDigit().foregroundStyle(.secondary)
            }
            Toggle(copy("Join the community ranking","参与社区排名"),isOn:$participating).toggleStyle(.switch)
            Group {
                Text(participating
                    ? copy("Self-reported scores. The service sees your IP. Use one client only.","社区自报成绩。服务可见 IP，请仅用一个客户端参与。")
                    : copy("Read only. Check the distribution without sending a score or credential. The service sees your IP.","只读查询仅下载分布，不发成绩或身份标识。服务可见 IP。"))
                if let tokens, tokens > 0 {
                    Text(copy("Observed UTC tokens · ","UTC 周期已记录 · ") + tokens.formatted() + (partial ? copy(" · partial"," · 部分记录") : ""))
                } else { Text(copy("Waiting for UTC counters.","等待 UTC 统计，请刷新已有记录。")) }
                if let board { comparison(board) }
                if !status.isEmpty { Text(status).foregroundStyle(.secondary) }
                HStack {
                    Button(copy("Check standings","查询社区榜")) { run() }.disabled(job != nil)
                    if job != nil { ProgressView().controlSize(.small) }
                }
                if participating { participation }
            }
            Divider()
            benchmark
        }
        .font(.callout).padding(13)
        .background(.primary.opacity(0.045),in:RoundedRectangle(cornerRadius:12))
        .onChange(of: participating) { reset() }
        .onChange(of: period) { reset() }
        .onChange(of: tokens) { reset() }
        .onChange(of: partial) { reset() }
        .onDisappear { reset() }
    }

    private var benchmark: some View {
        VStack(alignment:.leading,spacing:5) {
            Text(copy("Industry reference · monthly coding tokens","行业参考 · 每月 AI 编程 Token")).font(.headline)
            Text(copy("Median 51M   /   P90 380M","中位数 5100 万   /   P90 3.8 亿")).monospacedDigit()
            if period.count == 7, let tokens, tokens > 0 {
                let ratio = (Double(tokens)/51e6).formatted(.number.precision(.fractionLength(2)))
                Text(copy("Observed so far · ","该月已记录用量约为样本中位数的 ") + ratio + copy("× median"," 倍"))
            }
            Text(copy("Jellyfish · Q1 2026 · 12,000 developers at 200 companies. Includes cache. Monthly reference only. Tool coverage differs.","Jellyfish · 2026 Q1 · 200 家公司、1.2 万名开发者，含缓存。工具覆盖可能不同，仅作整月参考，不推算全球名次。"))
                .foregroundStyle(.secondary)
            Text("jellyfish.co/blog/is-tokenmaxxing-cost-effective-new-data-from-jellyfish-explains/")
                .font(.caption2).textSelection(.enabled).foregroundStyle(.secondary)
        }
    }

    @ViewBuilder private func comparison(_ result: LeagueDistribution) -> some View {
        if result.limited == true {
            Text(copy("Fewer than 20 entries. Waiting for more participants.","本期不足 20 份提交，暂不公布排名。"))
        } else if let n = result.size, n >= 20 {
            if let p = result.personal, p.thousands == (tokens ?? 0)/1000, !partial {
                let place = copy("Community rank ","社区排名 ") + "#\(p.place) / \(n)" + (p.tied > 1 ? copy(" · tied"," · 并列") : "")
                Text(place).font(.title2.bold()).monospacedDigit()
                ShareLink(item:"AI Usage League · " + period + " UTC · " + place) {
                    Label(copy("Share rank","分享名次"),systemImage:"square.and.arrow.up")
                }
            } else if let band = result.interval(for: tokens ?? 0) {
                Text(copy("Local estimate · above ","本机估算 · 超过约 ") + "\(band.lowerBound)–\(band.upperBound)%" + copy(" of \(n) entries"," 的社区记录（共 \(n) 份）")).bold()
            } else {
                Text(copy("\(n) entries · no reliable range yet.","共 \(n) 份提交，暂时无法划分可信区间。"))
            }
        }
    }

    private func reset() {
        job?.cancel()
        job = nil
        board = nil
        prompt = 0
        status = ""
    }

    private func run(_ action: Int = 0) {
        guard job == nil, action == 0 || participating else { return }
        status = ""
        board = nil
        job = Task {
            defer { if !Task.isCancelled { job = nil } }
            do {
                try Task.checkCancellation()
                if action != 0 {
                    try await update(action)
                    status = action == 1 ? copy("Submitted once.","已提交一次。") : copy("Entries withdrawn.","已撤回全部记录。")
                    if action == 2 { return }
                }
                try Task.checkCancellation()
                var request = URLRequest(url:URL(string:endpoint + "?period=" + period + "&tier=Private")!)
                request.setValue("http://127.0.0.1:4317",forHTTPHeaderField:"Origin")
                if participating, let key = credential { request.setValue("Bearer " + key,forHTTPHeaderField:"Authorization") }
                let data = try await LeagueTransport.send(request)
                try Task.checkCancellation()
                board = try JSONDecoder().decode(LeagueDistribution.self,from:data)
            } catch {
                if !Task.isCancelled { status += copy(" Could not confirm. Check standings before retrying."," 暂时无法确认结果，请先查询再重试。") }
            }
        }
    }

    private let identityKey = "League.credential.v1.league-api.sailinglabs.ai"
    private var credential: String? { UserDefaults.standard.string(forKey:identityKey) }
    private var eligible: Bool { !partial && (1000...10_000_000_000_000).contains(tokens ?? 0) }

    private var participation: some View {
        VStack(alignment:.leading,spacing:7) {
            Text(copy("One confirmation per submission. No background uploads. Withdraw before switching off to delete previous entries.","每次提交都需确认，无后台上传。关闭不会删除既有记录，如需删除请先撤回。"))
            if !eligible { Text(copy("Requires a complete scan of at least 1,000 tokens.","仅支持至少 1000 Token 的完整扫描。")).foregroundStyle(.secondary) }
            HStack {
                Button(copy("Review score…","预览脱敏数据…")) { prompt = 1 }.disabled(!eligible || job != nil)
                Button(copy("Withdraw all…","撤回全部…")) { prompt = 2 }.disabled(credential == nil || job != nil)
            }
        }.alert(prompt == 2 ? copy("Withdraw all entries?","撤回此客户端的全部成绩？") : copy("Submit once?","仅提交这一次？"),
                isPresented:Binding(get:{prompt != 0},set:{if !$0 { prompt = 0 }}),presenting:prompt) { choice in
            Button(choice == 2 ? copy("Withdraw","撤回") : copy("Submit","确认提交")) { run(choice) }
            Button(copy("Cancel","取消"),role:.cancel) {}
        } message: { choice in
            Text(choice == 2 ? copy("Deletes every period for this Mac credential.","将删除此 Mac 随机凭据对应的所有周期记录。") :
                 "league-api.sailinglabs.ai · " + period + " UTC · " + ((tokens ?? 0)/1000*1000).formatted() +
                 copy(" tokens, rounded down to 1K. Overall only. A random local credential links entries. No model, account or device names. IP visible. Use only one client."," Token，向下取整至千位。仅参与总榜。随机凭据关联历次提交，不含模型、账号或设备名。服务可见 IP。请勿在多个客户端重复参与。"))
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
