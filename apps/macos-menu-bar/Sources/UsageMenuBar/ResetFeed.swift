import Foundation
import Combine

struct ResetEvent: Decodable, Identifiable, Sendable {
    let providerId, windowId, kind, observedAt, previousResetAt, nextResetAt: String
    let beforeRemaining, afterRemaining: Int
    var id: String { "\(providerId)/\(windowId)/\(observedAt)" }
    var date: Date { parseISO8601(observedAt) ?? .distantPast }

    static func read(recentWeekly: Bool = false) async throws -> [ResetEvent] {
        struct Response: Decodable { let events: [ResetEvent] }
        let endpoint = "http://127.0.0.1:4317/api/resets"
        let url = URL(string: recentWeekly ? endpoint + "?recent=weekly" : endpoint)!
        let data = try await ResetRequest.read(url)
        return try JSONDecoder().decode(Response.self, from: data).events
    }
}

// Separate from account readings: no part of the provider or its local
// history is passed into a request for the public feed, even as a filter.
struct ResetEstimate: Decodable, Sendable {
    enum Source: String, Decodable { case ai, codex, history }
    enum Scope: String, Decodable { case full, full_or_banked }
    enum Basis: String, Decodable { case historical_cadence, official_announcement }
    let provider: String
    let asOf: Date
    let p24, p48: Int
    let scope: Scope
    let source: Source
    let lowConfidence: Bool
    let samples: Int?
    var basis: Basis? = nil
    var historicalP24: Int? = nil
    var historicalP48: Int? = nil
}

struct ResetNotice: Identifiable, Decodable, Sendable {
    enum Kind: String, Decodable { case full, partial, banked, boost }
    let id, provider: String
    let kind: Kind
    let announcedAt, scheduled, observedAt, expires: Date?
    let provisional: Bool
    let link: URL?
    let sources: [String]
    let conflict: Bool
    var signalScore: Int? = nil
    // Device-only and deliberately absent from CodingKeys. Each account
    // leaves the forecast independently of other accounts on the same plan.
    var recoveredAccounts: Set<String> = []

    func pending(for id: String) -> Bool {
        matches(id) && !recoveredAccounts.contains(id)
    }

    enum CodingKeys: String, CodingKey {
        case id, provider, kind, announcedAt, observedAt, provisional, sources, conflict, signalScore
        case scheduled = "scheduledAt", expires = "expiresAt", link = "sourceUrl"
    }

    static let services = ["codex": "Codex", "claude": "Claude", "gemini": "Antigravity",
                           "kimi": "Kimi", "grok": "Grok"]
    var title: String { Self.services[provider] ?? provider }

    // Gemini here means Gemini in Antigravity, never the Gemini web plan.
    func matches(_ id: String) -> Bool { Self.matches(provider, account: id) }

    static func matches(_ provider: String, account id: String) -> Bool {
        let base = provider == "gemini" ? "antigravity" : provider
        return id == base || id.hasPrefix(base + "--")
    }

    private static func source(_ raw: String?) -> URL? {
        guard let raw, let url = URL(string: raw), url.scheme == "https", url.port == nil,
              url.user == nil, url.password == nil, let host = url.host?.lowercased(),
              ["x.com", "twitter.com", "support.claude.com", "claude.com", "anthropic.com",
               "openai.com", "help.openai.com", "kimi.com", "www.kimi.com", "antigravity.google"].contains(host)
        else { return nil }
        return url
    }

    static func decode(_ data: Data, at now: Date) throws -> (date: Date, notices: [Self], forecasts: [ResetEstimate], delayed: Bool) {
        struct Status: Decodable { let status: String }
        struct Bulletin: Decodable {
            let version: Int
            let generatedAt: Date
            let inputs: [String:Status]
            let events: [ResetNotice]
            let forecasts: [ResetEstimate]
        }
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .custom { decoder in
            let value = try decoder.singleValueContainer().decode(String.self)
            guard let date = parseISO8601(value) else { throw URLError(.cannotParseResponse) }
            return date
        }
        let feed = try decoder.decode(Bulletin.self, from: data)
        let stamp = feed.generatedAt
        guard feed.version == 1, stamp <= now.addingTimeInterval(300),
              now.timeIntervalSince(stamp) < 20 * 60, !feed.inputs.isEmpty,
              feed.events.count <= 30, feed.forecasts.count <= 10 else { throw URLError(.cannotParseResponse) }
        var seen = Set<String>()
        let notices = feed.events.compactMap { raw -> ResetNotice? in
            var n = raw
            if let score = n.signalScore, !(0...100).contains(score) {
                n.signalScore = nil
            }
            guard services[n.provider] != nil,
                  !n.id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                  source(n.link?.absoluteString) != nil,
                  let published = n.announcedAt, now.timeIntervalSince(published) <= 30 * 86400,
                  published <= stamp.addingTimeInterval(300),
                  !n.sources.isEmpty, n.sources.allSatisfy({ ["si", "codex", "ai"].contains($0) }) else { return nil }
            if let t = n.scheduled, t < published || t.timeIntervalSince(published) > 31 * 86400 { return nil }
            if let t = n.observedAt, t < published || t > now { return nil }
            if let t = n.expires, t < published { return nil }
            guard seen.insert(n.id).inserted else { return nil }
            return n
        }
        seen.removeAll()
        let forecasts = feed.forecasts.filter { f in
            services[f.provider] != nil && f.asOf <= stamp.addingTimeInterval(300)
                && now.timeIntervalSince(f.asOf) <= 12 * 3600 && f.p24 >= 0 && f.p48 <= 100
                && f.p24 <= f.p48 && (f.samples.map { $0 >= 0 } ?? true)
                && seen.insert(f.provider).inserted
        }
        return (stamp, notices, forecasts, feed.inputs.values.contains { $0.status != "ok" })
    }
}

private final class ResetRequest: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest) async -> URLRequest? { nil }

    // One shared ephemeral session avoids per-poll session/delegate churn while
    // keeping cookies, credentials, cache and redirects disabled.
    private static let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        config.urlCache = nil
        config.timeoutIntervalForResource = 18
        return URLSession(configuration: config, delegate: ResetRequest(), delegateQueue: nil)
    }()

    static func read(_ url: URL) async throws -> Data {
        let isLocalLoopback = url.scheme == "http" && url.host == "127.0.0.1"
        guard url.scheme == "https" || isLocalLoopback else { throw URLError(.unsupportedURL) }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 12)
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("AI-Usage-Dashboard", forHTTPHeaderField: "User-Agent")
        let (bytes, response) = try await session.bytes(for: request)
        let limit = 512 * 1024
        guard (response as? HTTPURLResponse)?.statusCode == 200, response.expectedContentLength <= limit
            else { throw URLError(.badServerResponse) }
        var data = Data()
        if response.expectedContentLength > 0 {
            data.reserveCapacity(min(limit, Int(response.expectedContentLength)))
        }
        for try await byte in bytes {
            if data.count >= limit { throw URLError(.dataLengthExceedsMaximum) }
            data.append(byte)
        }
        return data
    }
}

@MainActor
final class ResetFeed: ObservableObject {
    static let shared = ResetFeed()
    private let key = "publicResetAnnouncements"
    private let demo = ProcessInfo.processInfo.arguments.contains("--demo")
    private var paused = true
    private var request: Task<Void, Never>?
    private var requestGeneration = 0
    private var lastAttempt: Date?
    private var recoveryRequest: Task<Void, Never>?
    private var recoveryGeneration = 0
    private var lastRecoveryRead: Date?
    private var recentRecoveries: [ResetEvent] = []
    @Published private(set) var notices = [ResetNotice]()
    @Published private(set) var forecasts = [ResetEstimate]()
    @Published private(set) var delayed = false
    @Published private(set) var updated: Date?
    @Published private(set) var failed = false
    @Published private(set) var enabled = false

    private init() {
        if demo {
            enabled = ProcessInfo.processInfo.arguments.contains("--demo-reset-feed")
            if enabled {
                let now = Date()
                let yesterday = Calendar.current.startOfDay(for: now).addingTimeInterval(-86400)
                func example(_ provider: String, _ at: Date, plan: Date? = nil, observed: Date? = nil) -> ResetNotice {
                    ResetNotice(id: provider + at.ISO8601Format(), provider: provider, kind: .full,
                        announcedAt: at, scheduled: plan, observedAt: observed, expires: nil,
                        provisional: plan != nil, link: nil, sources: provider == "codex" ? ["si","codex"] : ["si","ai"],
                        conflict: false, signalScore: plan != nil ? 93 : nil)
                }
                notices = [
                    example("codex", now.addingTimeInterval(-3600), plan: now.addingTimeInterval(7200)),
                    example("codex", yesterday.addingTimeInterval(21000), observed: yesterday.addingTimeInterval(21700)),
                    example("gemini", now.addingTimeInterval(-86400), observed: now.addingTimeInterval(-84700)),
                    example("claude", yesterday.addingTimeInterval(-56000), observed: yesterday.addingTimeInterval(-55500))
                ]
                forecasts = [("codex",18,32), ("claude",6,11), ("gemini",11,22)].map { p, a, b in
                    ResetEstimate(provider:p, asOf:now, p24:a, p48:b, scope:p == "gemini" ? .full : .full_or_banked,
                                  source:p == "codex" ? .codex : (p == "claude" ? .ai : .history), lowConfidence:true, samples:p == "codex" ? 4 : 10)
                }
                updated = now
            }
        } else {
            enabled = UserDefaults.standard.bool(forKey: key)
        }
    }

    func currentNotices(at now: Date) -> [ResetNotice] {
        guard enabled, let updated,
              demo || (-300..<(20 * 60)).contains(now.timeIntervalSince(updated))
        else { return [] }
        if !failed { return notices }
        return notices.map { old in
            var copy = old
            copy.signalScore = nil
            return copy
        }
    }

    func setEnabled(_ value: Bool) {
        guard !demo else { return }
        enabled = value
        UserDefaults.standard.set(value, forKey: key)
        if value { refreshIfDue() } else { clear() }
    }

    func setPaused(_ value: Bool) {
        guard !demo else { return }
        paused = value
        if paused { clear() } else { refreshIfDue() }
    }

    private func clear() {
        recoveryGeneration &+= 1
        recoveryRequest?.cancel()
        recoveryRequest = nil
        lastRecoveryRead = nil
        recentRecoveries = []
        requestGeneration &+= 1
        request?.cancel()
        request = nil
        notices = []
        forecasts = []
        delayed = false
        lastAttempt = nil
        updated = nil
        failed = false
    }

    // A small loopback query only while a dated announcement is imminent.
    // Reuse the collector's confirmed recoveries instead of inferring a
    // reset from a single reading, an expired deadline or a moving timer.
    func refreshRecoveriesIfDue(now: Date = Date()) {
        guard !demo, enabled, !paused, recoveryRequest == nil,
              notices.contains(where: { $0.activeScore(now) != nil && ResetMatch.nearDeadline($0, at: now) })
        else { return }
        if let lastRecoveryRead, (0..<45).contains(now.timeIntervalSince(lastRecoveryRead)) { return }
        lastRecoveryRead = now
        recoveryGeneration &+= 1
        let token = recoveryGeneration
        recoveryRequest = Task {
            defer { if recoveryGeneration == token { recoveryRequest = nil } }
            guard let events = try? await ResetEvent.read(recentWeekly: true),
                  !Task.isCancelled, recoveryGeneration == token, enabled, !paused else { return }
            recentRecoveries = events
            let next = ResetMatch.applying(events, to: notices, now: Date())
            if next.map(\.recoveredAccounts) != notices.map(\.recoveredAccounts) { notices = next }
        }
    }

    // The existing one-minute collector timer drives this. No new wakeup,
    // no background network in demo mode or with collection switched off.
    func refreshIfDue() {
        guard NetworkConsent.allowsFeeds, enabled, !paused, !demo, request == nil else { return }
        if let lastAttempt {
            let elapsed = Date().timeIntervalSince(lastAttempt)
            if elapsed >= 0 && elapsed < (failed ? 60 : 300) { return }
        }
        lastAttempt = Date()
        requestGeneration &+= 1
        let token = requestGeneration
        request = Task {
            defer { if requestGeneration == token { request = nil } }
            do {
                let data = try await ResetRequest.read(URL(string: "https://ai-resets.sailinglabs.ai/v1/resets.json")!)
                let snapshot = try ResetNotice.decode(data, at: Date())
                guard !Task.isCancelled, requestGeneration == token, enabled, !paused else { return }
                updated = snapshot.date
                notices = ResetMatch.applying(recentRecoveries, to: snapshot.notices, now: Date())
                refreshRecoveriesIfDue()
                forecasts = snapshot.forecasts
                delayed = snapshot.delayed
                failed = false
            } catch {
                guard !Task.isCancelled, requestGeneration == token else { return }
                failed = true
                let age = Date().timeIntervalSince(updated ?? .distantPast)
                if age >= 20 * 60 || age < -300 {
                    notices = []
                    forecasts = []
                    updated = nil
                }
            }
        }
    }
}
