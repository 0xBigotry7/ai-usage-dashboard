import ImageIO
import SwiftUI
import UniformTypeIdentifiers

struct LeagueRow: Codable, Sendable {
    let date, source: String
    var model: String
    var total: Int
    var cache: Int?
    var reasoning: Int?
    var check: [String:Int]?
    var device: String?
    var observed: Double?
    var output, write: Int?
    var key: String?
    /// The models of a row "other" that have a public name. The row counts them already.
    var parts: [Part]?

    struct Part: Codable, Sendable {
        let model: String
        let total: Int
        var cache, output, write, reasoning: Int?
    }

    /// The row as it is shown and priced: one for each of its names and one for the
    /// rest, as in `pieces` of collector/league/stats.mjs. Two readings can know the
    /// same name: the largest part that fits counts, and what doesn't stays in the rest.
    var pieces: [LeagueRow] {
        var rest = self
        (rest.parts, rest.check) = (nil, nil)
        var pieces: [LeagueRow] = []
        for part in (parts ?? []).sorted(by: { ($1.total, $0.model) < ($0.total, $1.model) }) {
            guard !pieces.contains(where: { $0.model == part.model }), let left = rest.without(part) else { continue }
            var piece = rest
            (piece.model, piece.total, piece.cache) = (part.model, part.total, part.cache)
            (piece.output, piece.write, piece.reasoning) = (part.output, part.write, reasoning == nil ? nil : part.reasoning)
            pieces.append(piece)
            rest = left
        }
        if rest.total > 0 || pieces.isEmpty { pieces.append(rest) }
        // The check of a Codex session stays whole, at one of them.
        pieces[0].check = check
        return pieces
    }

    private func without(_ part: Part) -> LeagueRow? {
        func fits(_ total: Int, _ cache: Int, _ output: Int, _ write: Int, _ reasoning: Int) -> Bool {
            min(cache, output, write, reasoning) >= 0 && cache <= total && output <= total - cache &&
                write <= total - cache - output && reasoning <= output
        }
        // What the row knows, the part has to know too.
        guard part.total > 0, part.total <= total, cache == nil || part.cache != nil, output == nil || part.output != nil,
              min(cache ?? 0, output ?? 0, write ?? 0, reasoning ?? 0) >= 0,
              fits(part.total, part.cache ?? 0, part.output ?? 0, part.write ?? 0, part.reasoning ?? 0) else { return nil }
        var left = self
        left.total -= part.total
        left.cache = cache.map { $0 - (part.cache ?? 0) }
        left.output = output.map { $0 - (part.output ?? 0) }
        left.reasoning = reasoning.map { $0 - (part.reasoning ?? 0) }
        // A row without a split can hold a part whose split is known.
        let written = (write ?? 0) - (part.write ?? 0)
        left.write = cache == nil && output == nil ? max(0, written) : written
        return fits(left.total, left.cache ?? 0, left.output ?? 0, left.write ?? 0, left.reasoning ?? 0) ? left : nil
    }
}

struct LeagueReport: Decodable, Sendable {
    var retainedDates: [String]? = []
    var rows: [LeagueRow] = []
    var partial = false
    var version: Int?
    var imports: Int?
    // In-memory only. Switching sidebar tabs should neither rescan immediately
    // nor replace a report into which the user merged another device.
    var lastScan: Date?
    static let freshFor: TimeInterval = 60
    func needsLocalRead(now: Date = Date()) -> Bool {
        guard (imports ?? 0) == 0 else { return false }
        guard let lastScan else { return true }
        return lastScan > now || now.timeIntervalSince(lastScan) >= Self.freshFor
    }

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

/// The web view can become ready before SwiftUI runs the page's task.
/// Resolve the same read decision for both, then leave it settled on failure.
struct LeagueReadStatus: Equatable {
    enum Phase {
        case opening, idle, automatic, manual

        var busy: Bool { self == .automatic || self == .manual }
    }

    let loading: Bool
    let scanned: Bool
    let allowsFirstRows: Bool
    let previewSources: [String]
    let previewAll: Bool

    init(phase: Phase, report: LeagueReport, sources: Set<String>, retain: Bool, all: Bool, card: String?,
         discovering: Bool = false) {
        let automatic = phase == .automatic ||
            (phase == .opening && (discovering || !sources.isEmpty) && report.needsLocalRead())
        loading = automatic || phase.busy
        scanned = report.lastScan != nil
        allowsFirstRows = automatic && card == nil && !sources.isEmpty &&
            report.rows.isEmpty && (report.imports ?? 0) == 0
        previewSources = allowsFirstRows && retain ? sources.sorted() : []
        previewAll = !previewSources.isEmpty && all
    }
}

enum LeagueReader {
    static let liveCirclesKey = "League.liveCircles"

    static func setLiveCircles(_ enabled: Bool, in defaults: UserDefaults = .standard) {
        guard !enabled || PrivacyNetworkMode.stored(in: defaults) == .cloudSync,
              defaults.bool(forKey: liveCirclesKey) != enabled else { return }
        defaults.set(enabled, forKey: liveCirclesKey)
    }

    static let labels = [
        "codex": "Codex", "claude": "Claude Code", "kimi": "Kimi Code", "antigravity": "Antigravity",
        "opencode": "OpenCode", "gemini-cli": "Gemini CLI", "qwen-code": "Qwen Code", "command-code": "Command Code",
        "zcode": "ZCode", "grok": "Grok Build", "mcode": "MiniMax Code",
    ]
    static let offset = 0
    static let zone = "UTC"

    struct ReadResult {
        var report: LeagueReport
        var skippedDisabled: [String]
    }

    private static let origin = collectorOrigin

    private final class LocalOnly: NSObject, URLSessionTaskDelegate {
        func urlSession(_ session: URLSession, task: URLSessionTask,
                        willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest) async -> URLRequest? { nil }
    }

    private static func localSession() -> URLSession {
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        config.urlCache = nil
        return URLSession(configuration: config, delegate: LocalOnly(), delegateQueue: nil)
    }

    // Resolve mirrored sessions in the loopback collector. Its account-scoped
    // identifiers never need to reach WebKit, the export or the original scan.
    static func combinedRequest(rows: [LeagueRow], all: Bool) throws -> URLRequest {
        struct Input: Encodable { let rows: [LeagueRow]; let all: Bool }
        var request = URLRequest(url: URL(string: origin + "/league/combined")!, timeoutInterval: 10)
        request.httpMethod = "POST"
        request.allHTTPHeaderFields = ["Origin": origin, "X-League-Local": "scan", "Content-Type": "application/json"]
        let local = rows.map { row in
            var copy = row
            copy.device = nil
            copy.observed = nil
            return copy
        }
        request.httpBody = try JSONEncoder().encode(Input(rows: local, all: all))
        return request
    }

    static func combined(_ local: LeagueReport, all: Bool) async throws -> LeagueReport? {
        guard (local.imports ?? 0) == 0, local.rows.allSatisfy({ $0.device == nil || $0.device == "local" }) else { return nil }
        let request = try combinedRequest(rows: local.rows, all: all)
        let session = localSession()
        defer { session.invalidateAndCancel() }
        let (data, response) = try await session.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { return nil }
        let result = try JSONDecoder().decode(LeagueReport.self, from: data)
        guard result.version == 1, result.rows.contains(where: { $0.device == "cloud" }) else { return nil }
        var projected = local
        projected.rows = result.rows
        projected.partial = local.partial || result.partial
        projected.lastScan = local.lastScan ?? Date()
        return projected
    }

    static var discoveryRequest: URLRequest {
        var request = URLRequest(url: URL(string: origin + "/league/discover")!, timeoutInterval: 5)
        request.httpMethod = "POST"
        request.allHTTPHeaderFields = ["Origin": origin, "X-League-Local": "scan"]
        return request
    }

    static func discover() async throws -> Set<String> {
        struct Result: Decodable { let sources: [String] }
        let session = localSession()
        defer { session.invalidateAndCancel() }
        // The sidebar may open while the collector is still binding its
        // loopback port. Retry only a missing listener, never a rejection.
        for delay in [0, 150, 350, 750, 1_500] {
            if delay > 0 { try await Task.sleep(for: .milliseconds(delay)) }
            do {
                let (data, response) = try await session.data(for: discoveryRequest)
                guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
                return Set(try JSONDecoder().decode(Result.self, from: data).sources).intersection(labels.keys)
            } catch let error as URLError where error.code == .cannotConnectToHost { continue }
        }
        throw URLError(.cannotConnectToHost)
    }

    // One batch per retained scan. The collector builds the snapshot from
    // its own results, so no displayed rows or device imports are sent back.
    static func requests(_ selected: Set<String>, history: Bool, retain: Bool, erase: Bool = false)
        -> [(id: String, request: URLRequest)] {
        let sources = selected.filter { labels[$0] != nil }.sorted()
        var headers = ["Origin": origin, "X-League-Local": "scan"]
        if history { headers["X-League-History"] = "all" }
        if erase {
            headers["X-League-Retain"] = "erase"
        } else if retain {
            headers["X-League-Retain"] = "local"
            headers["X-League-Batch"] = UUID().uuidString.lowercased()
            headers["X-League-Sources"] = sources.joined(separator: ",")
        }
        return sources.map { id in
            var request = URLRequest(url: URL(string: origin + "/league/scan/" + id)!, timeoutInterval: 180)
            request.httpMethod = "POST"
            request.allHTTPHeaderFields = headers
            return (id, request)
        }
    }

    static func read(_ selected: Set<String>, history: Bool, retain: Bool, erase: Bool = false,
                     firstRows: @MainActor @Sendable ([LeagueRow]) -> Void) async throws -> ReadResult {
        let session = localSession()
        defer { session.invalidateAndCancel() }
        var report = LeagueReport()
        var skippedDisabled: [String] = []
        var succeeded = 0
        let scans = requests(selected, history: history, retain: retain, erase: erase)
        for (id, request) in scans {
            try Task.checkCancellation()
            let (data, response) = try await session.data(for: request)
            let code = (response as? HTTPURLResponse)?.statusCode ?? 0
            if erase {
                if code == 403 { skippedDisabled.append(id); continue }
                guard code == 204 else { throw URLError(.badServerResponse) }
                succeeded += 1
                continue
            }
            // A tool turned off in Settings › Sources returns 403; skip it cleanly
            // instead of aborting the other enabled local tools.
            if code == 403 {
                skippedDisabled.append(id)
                continue
            }
            guard code == 200, let part = try? JSONDecoder().decode(LeagueReport.self, from: data) else {
                // Another source can still contribute local counters. An
                // incomplete report is never eligible for a score submission.
                report.partial = true
                continue
            }
            // Send at most one preview while the remaining tools are read.
            if report.rows.isEmpty && !part.rows.isEmpty && id != scans.last?.id {
                try Task.checkCancellation()
                await firstRows(part.rows)
            }
            report.partial = report.partial || part.partial
            report.rows += part.rows
            report.reach[id] = part.completeSince
            report.retainedDates?.append(contentsOf: part.retainedDates ?? [])
            succeeded += 1
        }
        guard succeeded > 0 || (!erase && !report.partial && !skippedDisabled.isEmpty) else { throw URLError(.badServerResponse) }
        if !erase { report.lastScan = Date() }
        report.retainedDates = Array(Set(report.retainedDates ?? [])).sorted()
        return ReadResult(report: report, skippedDisabled: skippedDisabled)
    }
}

enum LeaguePricing {
    struct Rate: Sendable {
        let input: Double
        let output: Double
        let cacheRead: Double
        let cacheWrite: Double
    }

    private static let aliases: [String: String] = [
        "claude-opus-4-0": "claude-opus-4",
        "claude-sonnet-4-0": "claude-sonnet-4",
        "claude-haiku-4-0": "claude-haiku-4",
        "claude-opus-4.6": "claude-opus-4-6",
        "claude-sonnet-4.6": "claude-sonnet-4-6",
        "claude-opus-4.5": "claude-opus-4-5",
        "claude-sonnet-4.5": "claude-sonnet-4-5",
        "claude-haiku-4.5": "claude-haiku-4-5",
        "gpt-5.6": "gpt-5.6-sol",
        "gpt-daybreak-blue-latest": "gpt-5.6-sol",
        "gpt-daybreak-red-latest": "gpt-5.6-cyber",
        "k3.1-pro": "kimi-k3.1-pro",
        "k3.2-flash": "kimi-k3.2-flash",
        "kimi-code": "kimi-k2.7-code",
        "kimi-for-coding": "kimi-k2.7-code",
        "kimi-for-coding-highspeed": "kimi-k2.7-code-highspeed",
        "gemini-4-hydrogen-tiered-high": "gemini-4-hydrogen",
        "gemini-4-neon-tiered-high": "gemini-4-neon",
        "gemini-4-pro-tiered-high": "gemini-4-pro",
        "gemini-4-flash-tiered-high": "gemini-4-flash",
        "grok-4.7-build": "grok-4.7",
        "grok-build-latest": "grok-4.5",
        "big-pickle": "glm-4.7",
        "grok-4.1-fast": "grok-4-1-fast",
        "doubao-seed-2.0-code": "seed-2-0-code-preview",
        "doubao-seed-2.0-pro": "seed-2-0-pro",
        "doubao-seed-2.0-lite": "seed-2-0-lite",
        "doubao-seed-2.0-mini": "seed-2-0-mini",
        "dola-seed-2.0-code": "seed-2-0-code-preview",
        "dola-seed-2.0-pro": "seed-2-0-pro",
        "dola-seed-2.0-lite": "seed-2-0-lite",
    ]

    // The figures of collector/league/pricing-core.mjs. A test compares the two lists.
    private static let rates: [String: Rate] = [
        "claude-fable-5-2": Rate(input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10),
        "claude-mythos-5-2": Rate(input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10),
        "claude-fable-5-1": Rate(input: 10, output: 50, cacheRead: 0.25, cacheWrite: 12.5),
        "claude-mythos-5-1": Rate(input: 10, output: 50, cacheRead: 0.25, cacheWrite: 12.5),
        "claude-fable-5": Rate(input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5),
        "claude-mythos-5": Rate(input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5),
        "claude-opus-5-6": Rate(input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5),
        "claude-opus-5-5": Rate(input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5),
        "claude-opus-5": Rate(input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25),
        "claude-opus-4-8": Rate(input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25),
        "claude-opus-4-7": Rate(input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25),
        "claude-opus-4-6": Rate(input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25),
        "claude-sonnet-5-6": Rate(input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5),
        "claude-sonnet-5-5": Rate(input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5),
        "claude-sonnet-5": Rate(input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5),
        "claude-opus-4-5": Rate(input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25),
        "claude-opus-4-1": Rate(input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75),
        "claude-opus-4": Rate(input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75),
        "claude-sonnet-4-6": Rate(input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75),
        "claude-sonnet-4-5": Rate(input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75),
        "claude-sonnet-4": Rate(input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75),
        "claude-haiku-4-5": Rate(input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25),
        "claude-haiku-4": Rate(input: 0.8, output: 4, cacheRead: 0.08, cacheWrite: 1),
        "claude-3-7-sonnet": Rate(input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75),
        "claude-3-5-sonnet": Rate(input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75),
        "claude-3-5-haiku": Rate(input: 0.8, output: 4, cacheRead: 0.08, cacheWrite: 1),
        "claude-3-opus": Rate(input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75),
        "claude-3-sonnet": Rate(input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75),
        "claude-3-haiku": Rate(input: 0.25, output: 1.25, cacheRead: 0.03, cacheWrite: 0.3),
        "claude-haiku-5-5": Rate(input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125),
        "gpt-4o": Rate(input: 2.5, output: 10, cacheRead: 1.25, cacheWrite: 0),
        "gpt-4o-mini": Rate(input: 0.15, output: 0.6, cacheRead: 0.075, cacheWrite: 0),
        "gpt-4.1": Rate(input: 2, output: 8, cacheRead: 0.5, cacheWrite: 0),
        "gpt-4.1-mini": Rate(input: 0.4, output: 1.6, cacheRead: 0.1, cacheWrite: 0),
        "gpt-4.1-nano": Rate(input: 0.1, output: 0.4, cacheRead: 0.025, cacheWrite: 0),
        "gpt-5": Rate(input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0),
        "gpt-5-mini": Rate(input: 0.25, output: 2, cacheRead: 0.025, cacheWrite: 0),
        "gpt-5-nano": Rate(input: 0.05, output: 0.4, cacheRead: 0.005, cacheWrite: 0),
        "gpt-5-pro": Rate(input: 15, output: 120, cacheRead: 15, cacheWrite: 0),
        "gpt-5-codex": Rate(input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0),
        "gpt-5.1": Rate(input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0),
        "gpt-5.1-codex": Rate(input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0),
        "gpt-5.1-codex-max": Rate(input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0),
        "gpt-5.1-codex-mini": Rate(input: 0.25, output: 2, cacheRead: 0.025, cacheWrite: 0),
        "gpt-5.2": Rate(input: 1.75, output: 14, cacheRead: 0.175, cacheWrite: 0),
        "gpt-5.2-codex": Rate(input: 1.75, output: 14, cacheRead: 0.175, cacheWrite: 0),
        "gpt-5.2-pro": Rate(input: 21, output: 168, cacheRead: 21, cacheWrite: 0),
        "gpt-5.3-codex": Rate(input: 1.75, output: 14, cacheRead: 0.175, cacheWrite: 0),
        "gpt-5.4": Rate(input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 0),
        "gpt-5.4-mini": Rate(input: 0.75, output: 4.5, cacheRead: 0.075, cacheWrite: 0),
        "gpt-5.4-nano": Rate(input: 0.2, output: 1.25, cacheRead: 0.02, cacheWrite: 0),
        "gpt-5.4-codex": Rate(input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 0),
        "gpt-5.4-pro": Rate(input: 30, output: 180, cacheRead: 30, cacheWrite: 0),
        "gpt-5.5": Rate(input: 5, output: 30, cacheRead: 0.5, cacheWrite: 0),
        "gpt-5.5-codex": Rate(input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 0),
        "gpt-5.5-pro": Rate(input: 30, output: 180, cacheRead: 30, cacheWrite: 0),
        "gpt-5.5-cyber-preview": Rate(input: 12.5, output: 75, cacheRead: 1.25, cacheWrite: 0),
        "gpt-5.6-sol": Rate(input: 5, output: 30, cacheRead: 0.5, cacheWrite: 6.25),
        "gpt-5.6-terra": Rate(input: 2, output: 12, cacheRead: 0.2, cacheWrite: 2.5),
        "gpt-5.6-luna": Rate(input: 0.2, output: 1.2, cacheRead: 0.02, cacheWrite: 0.25),
        "gpt-5.6-cyber": Rate(input: 12.5, output: 75, cacheRead: 1.25, cacheWrite: 15.625),
        "gpt-6": Rate(input: 3, output: 18, cacheRead: 0.3, cacheWrite: 0),
        "gpt-6-mini": Rate(input: 0.6, output: 3.6, cacheRead: 0.06, cacheWrite: 0),
        "gpt-6-astra": Rate(input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5),
        "gpt-6-sol": Rate(input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5),
        "gpt-6-luna": Rate(input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125),
        "gpt-6-rosalind": Rate(input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5),
        "gpt-6-cyber": Rate(input: 20, output: 100, cacheRead: 2, cacheWrite: 25),
        "gpt-6-codex": Rate(input: 3, output: 18, cacheRead: 0.3, cacheWrite: 0),
        "gpt-6.1-sol": Rate(input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5),
        "gpt-6.1-terra": Rate(input: 1, output: 5, cacheRead: 0.05, cacheWrite: 1.25),
        "gpt-6.2-sol": Rate(input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5),
        "gpt-6.1-astra": Rate(input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 0),
        "gpt-6.2-astra": Rate(input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10),
        "gpt-6.2-cyber": Rate(input: 40, output: 200, cacheRead: 2, cacheWrite: 50),
        "gpt-6.3-astra": Rate(input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10),
        "o3": Rate(input: 2, output: 8, cacheRead: 0.5, cacheWrite: 0),
        "o3-mini": Rate(input: 1.1, output: 4.4, cacheRead: 0.55, cacheWrite: 0),
        "o3-pro": Rate(input: 20, output: 80, cacheRead: 20, cacheWrite: 0),
        "o4-mini": Rate(input: 1.1, output: 4.4, cacheRead: 0.275, cacheWrite: 0),
        "codex-auto-review": Rate(input: 1.75, output: 14, cacheRead: 0.175, cacheWrite: 0),
        "codex-mini-latest": Rate(input: 1.5, output: 6, cacheRead: 0.375, cacheWrite: 0),
        "gemini-2.5-pro": Rate(input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 1.25),
        "gemini-2.5-flash": Rate(input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0.3),
        "gemini-2.5-flash-lite": Rate(input: 0.1, output: 0.4, cacheRead: 0.01, cacheWrite: 0.1),
        "gemini-3-pro": Rate(input: 2, output: 12, cacheRead: 0.2, cacheWrite: 2),
        "gemini-3-pro-preview": Rate(input: 2, output: 12, cacheRead: 0.2, cacheWrite: 2),
        "gemini-3-flash": Rate(input: 0.5, output: 3, cacheRead: 0.05, cacheWrite: 0.5),
        "gemini-3-flash-preview": Rate(input: 0.5, output: 3, cacheRead: 0.05, cacheWrite: 0.5),
        "gemini-3-flash-lite": Rate(input: 0.15, output: 0.6, cacheRead: 0.015, cacheWrite: 0),
        "gemini-3.1-pro": Rate(input: 2, output: 12, cacheRead: 0.2, cacheWrite: 2),
        "gemini-3.1-pro-preview": Rate(input: 2, output: 12, cacheRead: 0.2, cacheWrite: 2),
        "gemini-3.1-flash-lite": Rate(input: 0.25, output: 1.5, cacheRead: 0.025, cacheWrite: 0.25),
        "gemini-3.5-flash": Rate(input: 1.5, output: 9, cacheRead: 0.15, cacheWrite: 1.5),
        "gemini-3.5-flash-lite": Rate(input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0.3),
        "gemini-3.6-flash": Rate(input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite: 1.5),
        "gemini-3.7-flash": Rate(input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite: 1.5),
        "gemini-3.8-flash": Rate(input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite: 1.5),
        "gemini-4-pro": Rate(input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 0),
        "gemini-4-flash": Rate(input: 0.5, output: 3, cacheRead: 0.05, cacheWrite: 0),
        "gemini-4-flash-lite": Rate(input: 0.15, output: 0.6, cacheRead: 0.015, cacheWrite: 0),
        "gemini-4-neon": Rate(input: 3, output: 15, cacheRead: 0.15, cacheWrite: 3),
        "gemini-4-carbon": Rate(input: 4, output: 20, cacheRead: 0.2, cacheWrite: 4),
        "gemini-4-argon": Rate(input: 4, output: 20, cacheRead: 0.2, cacheWrite: 4),
        "gemini-4-helium": Rate(input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 1.5),
        "gemini-helium": Rate(input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 1.5),
        "gemini-4-hydrogen": Rate(input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 1.5),
        "kimi-k2": Rate(input: 0.6, output: 2.5, cacheRead: 0.15, cacheWrite: 0.6),
        "kimi-k2-0711-preview": Rate(input: 0.6, output: 2.5, cacheRead: 0.15, cacheWrite: 0.6),
        "kimi-k2-0905-preview": Rate(input: 0.6, output: 2.5, cacheRead: 0.15, cacheWrite: 0.6),
        "kimi-k2-turbo-preview": Rate(input: 1.15, output: 8, cacheRead: 0.15, cacheWrite: 1.15),
        "kimi-k2-thinking": Rate(input: 0.6, output: 2.5, cacheRead: 0.15, cacheWrite: 0.6),
        "kimi-k2-thinking-turbo": Rate(input: 1.15, output: 8, cacheRead: 0.15, cacheWrite: 1.15),
        "kimi-k2.5": Rate(input: 0.6, output: 3, cacheRead: 0.1, cacheWrite: 0.6),
        "kimi-k2.6": Rate(input: 0.95, output: 4, cacheRead: 0.16, cacheWrite: 0.95),
        "kimi-k2.7-code": Rate(input: 0.95, output: 4, cacheRead: 0.19, cacheWrite: 0.95),
        "kimi-k2.7-code-highspeed": Rate(input: 1.9, output: 8, cacheRead: 0.38, cacheWrite: 1.9),
        "kimi-k3": Rate(input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3),
        "kimi-k3.1-pro": Rate(input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2),
        "kimi-k3.1-pro-highspeed": Rate(input: 4, output: 20, cacheRead: 0.2, cacheWrite: 4),
        "kimi-k3.2-flash": Rate(input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0.3),
        "deepseek-chat": Rate(input: 0.28, output: 0.42, cacheRead: 0.028, cacheWrite: 0.28),
        "deepseek-reasoner": Rate(input: 0.28, output: 0.42, cacheRead: 0.028, cacheWrite: 0.28),
        "deepseek-v3": Rate(input: 0.27, output: 1.1, cacheRead: 0.07, cacheWrite: 0.27),
        "deepseek-v3.1": Rate(input: 0.56, output: 1.68, cacheRead: 0.07, cacheWrite: 0.56),
        "deepseek-v3.2": Rate(input: 0.28, output: 0.42, cacheRead: 0.028, cacheWrite: 0.28),
        "deepseek-r1": Rate(input: 0.55, output: 2.19, cacheRead: 0.14, cacheWrite: 0.55),
        "deepseek-v4-pro": Rate(input: 0.66, output: 1.98, cacheRead: 0.022, cacheWrite: 0.66),
        "deepseek-v4-flash": Rate(input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0.15),
        "deepseek-v4.1-flash": Rate(input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0.15),
        "deepseek-flash": Rate(input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0.15),
        "glm-4.5": Rate(input: 0.6, output: 2.2, cacheRead: 0.11, cacheWrite: 0.6),
        "glm-4.5-x": Rate(input: 2.2, output: 8.9, cacheRead: 0.45, cacheWrite: 2.2),
        "glm-4.5-air": Rate(input: 0.2, output: 1.1, cacheRead: 0.03, cacheWrite: 0.2),
        "glm-4.5-airx": Rate(input: 1.1, output: 4.5, cacheRead: 0.22, cacheWrite: 1.1),
        "glm-4.5-flash": Rate(input: 0, output: 0, cacheRead: 0, cacheWrite: 0),
        "glm-4.5v": Rate(input: 0.6, output: 1.8, cacheRead: 0.11, cacheWrite: 0.6),
        "glm-4.6": Rate(input: 0.6, output: 2.2, cacheRead: 0.11, cacheWrite: 0.6),
        "glm-4.6v": Rate(input: 0.3, output: 0.9, cacheRead: 0.05, cacheWrite: 0.3),
        "glm-4.6v-flash": Rate(input: 0, output: 0, cacheRead: 0, cacheWrite: 0),
        "glm-4.6v-flashx": Rate(input: 0.04, output: 0.4, cacheRead: 0.004, cacheWrite: 0.04),
        "glm-4.7": Rate(input: 0.6, output: 2.2, cacheRead: 0.11, cacheWrite: 0.6),
        "glm-4.7-flash": Rate(input: 0, output: 0, cacheRead: 0, cacheWrite: 0),
        "glm-4.7-flashx": Rate(input: 0.07, output: 0.4, cacheRead: 0.01, cacheWrite: 0.07),
        "glm-5": Rate(input: 1, output: 3.2, cacheRead: 0.2, cacheWrite: 1),
        "glm-5-turbo": Rate(input: 1.2, output: 4, cacheRead: 0.24, cacheWrite: 1.2),
        "glm-5v-turbo": Rate(input: 1.2, output: 4, cacheRead: 0.24, cacheWrite: 1.2),
        "glm-5.1": Rate(input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 1.4),
        "glm-5.2": Rate(input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 1.4),
        "glm-5.3": Rate(input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 1.4),
        "glm-5.3-flash": Rate(input: 0.15, output: 0.5, cacheRead: 0.03, cacheWrite: 0.15),
        "glm-5.3-flashx": Rate(input: 0.37, output: 1.25, cacheRead: 0.075, cacheWrite: 0.37),
        "glm-5.4": Rate(input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 1.4),
        "minimax-m2": Rate(input: 0.3, output: 1.2, cacheRead: 0.03, cacheWrite: 0.375),
        "minimax-m2.1": Rate(input: 0.3, output: 1.2, cacheRead: 0.03, cacheWrite: 0.375),
        "minimax-m2.1-lightning": Rate(input: 0.3, output: 2.4, cacheRead: 0.03, cacheWrite: 0.375),
        "minimax-m2.1-highspeed": Rate(input: 0.6, output: 2.4, cacheRead: 0.03, cacheWrite: 0.375),
        "minimax-m2.5": Rate(input: 0.3, output: 1.2, cacheRead: 0.03, cacheWrite: 0.375),
        "minimax-m2.5-lightning": Rate(input: 0.3, output: 2.4, cacheRead: 0.03, cacheWrite: 0.375),
        "minimax-m2.5-highspeed": Rate(input: 0.6, output: 2.4, cacheRead: 0.03, cacheWrite: 0.375),
        "minimax-m2.7": Rate(input: 0.3, output: 1.2, cacheRead: 0.06, cacheWrite: 0.375),
        "minimax-m2.7-highspeed": Rate(input: 0.6, output: 2.4, cacheRead: 0.06, cacheWrite: 0.375),
        "minimax-m3": Rate(input: 0.3, output: 1.2, cacheRead: 0.06, cacheWrite: 0.3),
        "minimax-m3.1-flash": Rate(input: 0.15, output: 0.6, cacheRead: 0.015, cacheWrite: 0.15),
        "minimax-m4": Rate(input: 0.8, output: 3.1, cacheRead: 0.05, cacheWrite: 0.8),
        "minimax-m4-highspeed": Rate(input: 1.6, output: 6.2, cacheRead: 0.1, cacheWrite: 1.6),
        "qwen3-coder": Rate(input: 0.3, output: 1.2, cacheRead: 0.06, cacheWrite: 0),
        "qwen3-coder-plus": Rate(input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25),
        "qwen3-coder-flash": Rate(input: 0.3, output: 1.5, cacheRead: 0.03, cacheWrite: 0.375),
        "qwen3-coder-next": Rate(input: 0.3, output: 1.5, cacheRead: 0.3, cacheWrite: 0.3),
        "qwen3-coder-480b-a35b-instruct": Rate(input: 1.5, output: 7.5, cacheRead: 1.5, cacheWrite: 1.5),
        "qwen3-coder-30b-a3b-instruct": Rate(input: 0.45, output: 2.25, cacheRead: 0.45, cacheWrite: 0.45),
        "qwen3-235b-a22b": Rate(input: 0.7, output: 2.8, cacheRead: 0.7, cacheWrite: 0.7),
        "qwen3-235b-a22b-instruct-2507": Rate(input: 0.23, output: 0.92, cacheRead: 0.23, cacheWrite: 0.23),
        "qwen3-235b-a22b-thinking-2507": Rate(input: 0.23, output: 2.3, cacheRead: 0.23, cacheWrite: 0.23),
        "qwq-32b": Rate(input: 0.15, output: 0.4, cacheRead: 0.03, cacheWrite: 0),
        "qwen3-max": Rate(input: 1.2, output: 6, cacheRead: 0.12, cacheWrite: 1.5),
        "qwen3.5-plus": Rate(input: 0.4, output: 2.4, cacheRead: 0.04, cacheWrite: 0.5),
        "qwen3.5-flash": Rate(input: 0.1, output: 0.4, cacheRead: 0.01, cacheWrite: 0.125),
        "qwen3.6-plus": Rate(input: 0.5, output: 3, cacheRead: 0.05, cacheWrite: 0.625),
        "qwen3.6-flash": Rate(input: 0.25, output: 1.5, cacheRead: 0.025, cacheWrite: 0.3125),
        "qwen3.7-max": Rate(input: 2.5, output: 7.5, cacheRead: 0.25, cacheWrite: 3.125),
        "qwen3.7-plus": Rate(input: 0.4, output: 1.6, cacheRead: 0.04, cacheWrite: 0.5),
        "qwen3.7-flash": Rate(input: 0.03, output: 0.13, cacheRead: 0.003, cacheWrite: 0.038),
        "qwen3.8-max": Rate(input: 2, output: 6, cacheRead: 0.17, cacheWrite: 2.5),
        "qwen3.8-flash": Rate(input: 0.15, output: 0.47, cacheRead: 0.016, cacheWrite: 0.2),
        "qwen4-max": Rate(input: 1.5, output: 4.5, cacheRead: 0.075, cacheWrite: 1.875),
        "qwen4-35b-a3b": Rate(input: 0.06, output: 0.36, cacheRead: 0.003, cacheWrite: 0.075),
        "doubao-seed-code": Rate(input: 0.18, output: 1.1, cacheRead: 0.036, cacheWrite: 0),
        "doubao-seed-1.6": Rate(input: 0.25, output: 2, cacheRead: 0.05, cacheWrite: 0.25),
        "seed-2-0-code-preview": Rate(input: 0.5, output: 3, cacheRead: 0.1, cacheWrite: 0.5),
        "seed-2-0-pro": Rate(input: 0.5, output: 3, cacheRead: 0.1, cacheWrite: 0.5),
        "seed-2-0-lite": Rate(input: 0.25, output: 2, cacheRead: 0.05, cacheWrite: 0.25),
        "seed-2-0-mini": Rate(input: 0.1, output: 0.4, cacheRead: 0.02, cacheWrite: 0.1),
        "dola-seed-2-1-turbo": Rate(input: 0.5, output: 2.5, cacheRead: 0.1, cacheWrite: 0.5),
        "grok-3": Rate(input: 3, output: 15, cacheRead: 0.75, cacheWrite: 3),
        "grok-3-mini": Rate(input: 0.3, output: 0.5, cacheRead: 0.075, cacheWrite: 0.3),
        "grok-4": Rate(input: 3, output: 15, cacheRead: 0.75, cacheWrite: 3),
        "grok-4-fast": Rate(input: 0.2, output: 0.5, cacheRead: 0.05, cacheWrite: 0.2),
        "grok-4-1-fast": Rate(input: 0.2, output: 0.5, cacheRead: 0.05, cacheWrite: 0.2),
        "grok-4.20": Rate(input: 1.25, output: 2.5, cacheRead: 0.2, cacheWrite: 1.25),
        "grok-4.3": Rate(input: 1.25, output: 2.5, cacheRead: 0.2, cacheWrite: 1.25),
        "grok-4.5": Rate(input: 2, output: 6, cacheRead: 0.3, cacheWrite: 2),
        "grok-4.6": Rate(input: 2, output: 6, cacheRead: 0.5, cacheWrite: 2),
        "grok-4.7": Rate(input: 2, output: 6, cacheRead: 0.5, cacheWrite: 2),
        "grok-code-fast-1": Rate(input: 0.2, output: 1.5, cacheRead: 0.02, cacheWrite: 0.2),
        "grok-build-0.1": Rate(input: 1, output: 2, cacheRead: 0.2, cacheWrite: 1),
    ]

    static func price(_ row: LeagueRow) -> (costUsd: Double, netCacheSavingsUsd: Double)? {
        guard let cache = row.cache, let output = row.output else { return nil }
        let write = row.write ?? 0
        guard let rate = rates[aliases[row.model] ?? row.model] else { return nil }
        if write > 0 && rate.cacheWrite == 0 { return nil }
        let input = row.total - cache - output - write
        guard input >= 0 else { return nil }
        let cost = (Double(input) * rate.input
            + Double(output) * rate.output
            + Double(cache) * rate.cacheRead
            + Double(write) * rate.cacheWrite) / 1_000_000.0
        let writeSurcharge = max(0, rate.cacheWrite - rate.input)
        let netSavings = (Double(cache) * (rate.input - rate.cacheRead)
            - Double(write) * writeSurcharge) / 1_000_000.0
        return (cost, netSavings)
    }
}

struct LeagueAwards: Sendable {
    static let tierThresholds: [Int] = [
        0,
        1,
        100_000_000,
        1_000_000_000,
        10_000_000_000,
        50_000_000_000,
        100_000_000_000,
        500_000_000_000,
        1_000_000_000_000,
    ]

    enum Category: String, CaseIterable, Identifiable, Sendable {
        case daily, weekly, streaks, consistency, milestones, efficiency
        var id: String { rawValue }
    }

    enum Rarity: String, Sendable {
        case common, rare, epic, mythic

        func color(for scheme: ColorScheme) -> Color {
            switch (self, scheme) {
            case (.common, .dark): Color(red: 0.52, green: 0.85, blue: 1.0)
            case (.rare, .dark): Color(red: 0.30, green: 0.91, blue: 0.72)
            case (.epic, .dark): Color(red: 0.85, green: 0.52, blue: 1.0)
            case (.mythic, .dark): Color(red: 1.0, green: 0.82, blue: 0.40)
            case (.common, _): Color(red: 0.01, green: 0.52, blue: 0.78)
            case (.rare, _): Color(red: 0.06, green: 0.46, blue: 0.43)
            case (.epic, _): Color(red: 0.49, green: 0.23, blue: 0.93)
            case (.mythic, _): Color(red: 0.71, green: 0.33, blue: 0.04)
            }
        }
    }

    struct Badge: Identifiable, Sendable {
        let id: String
        let category: Category
        let rarity: Rarity
        let icon: String
        let title: String
        let goal: String
        let earned: Bool
        let progress: Double
        let current: Double
        let target: Double
        let earnedDate: String?
    }

    let level: Int
    let periodTotal: Int
    let lifetimeTotal: Int
    let lifetimeLevel: Int
    let badges: [Badge]
    let remaining: Int
    let multiplier: Double?
    let lifetimeMultiplier: Double?

    static func levelFor(_ total: Int) -> Int {
        guard total > 0 else { return 0 }
        for lv in stride(from: tierThresholds.count - 1, through: 1, by: -1) {
            if total >= tierThresholds[lv] { return lv }
        }
        return 1
    }

    static func multiplierFor(_ total: Int) -> Double? {
        guard total > 1_000_000_000_000 else { return nil }
        return floor(Double(total) / 100_000_000_000.0) / 10.0
    }

    static func tierName(for level: Int) -> String {
        switch level {
        case 1: tr("Ice")
        case 2: tr("Aurora")
        case 3: tr("Solar")
        case 4: tr("Titan")
        case 5: tr("Pulsar")
        case 6: tr("Supernova")
        case 7: tr("Quasar")
        case 8: tr("Singularity")
        default: tr("Unranked")
        }
    }

    static func accentColor(for level: Int, scheme: ColorScheme) -> Color {
        if scheme == .dark {
            switch level {
            case 1: Color(red: 0.50, green: 0.86, blue: 1.0)
            case 2: Color(red: 0.24, green: 1.0, blue: 0.66)
            case 3: Color(red: 0.94, green: 0.64, blue: 0.38)
            case 4: Color(red: 0.85, green: 0.45, blue: 0.78)
            case 5: Color(red: 0.34, green: 0.78, blue: 1.0)
            case 6: Color(red: 1.0, green: 0.82, blue: 0.40)
            case 7: Color(red: 0.78, green: 0.49, blue: 1.0)
            case 8: Color(red: 1.0, green: 0.90, blue: 0.63)
            default: .secondary
            }
        } else {
            switch level {
            case 1: Color(red: 0.01, green: 0.52, blue: 0.78)
            case 2: Color(red: 0.06, green: 0.46, blue: 0.43)
            case 3: Color(red: 0.76, green: 0.25, blue: 0.05)
            case 4: Color(red: 0.64, green: 0.11, blue: 0.69)
            case 5: Color(red: 0.11, green: 0.31, blue: 0.85)
            case 6: Color(red: 0.71, green: 0.33, blue: 0.04)
            case 7: Color(red: 0.43, green: 0.16, blue: 0.85)
            case 8: Color(red: 0.57, green: 0.25, blue: 0.05)
            default: .secondary
            }
        }
    }

    var name: String { Self.tierName(for: level) }
    var lifetimeName: String { Self.tierName(for: lifetimeLevel) }
    var displayName: String {
        guard let multiplier else { return name }
        return "\(name) ×\(String(format: "%.1f", multiplier))"
    }
    var lifetimeDisplayName: String {
        guard let lifetimeMultiplier else { return lifetimeName }
        return "\(lifetimeName) ×\(String(format: "%.1f", lifetimeMultiplier))"
    }
    /// The first colour of the level's sky on the share card, see tiers in card.mjs.
    var color: Color { Self.accentColor(for: level, scheme: .dark) }
    var count: Int { badges.filter(\.earned).count }
    var totalCount: Int { badges.count }

    var tierProgress: Double {
        guard level > 0 else { return 0 }
        guard level < Self.tierThresholds.count - 1 else { return 1 }
        let start = Self.tierThresholds[level]
        let end = Self.tierThresholds[level + 1]
        return min(1, max(0, Double(periodTotal - start) / Double(max(1, end - start))))
    }

    init(rows: [LeagueRow], allRows: [LeagueRow]? = nil) {
        let used = rows.filter { $0.total > 0 }.sorted { $0.date < $1.date }
        let history = (allRows ?? rows).filter { $0.total > 0 }.sorted { $0.date < $1.date }

        let total = used.reduce(0) { $0 + $1.total }
        periodTotal = total
        level = Self.levelFor(total)
        remaining = level < Self.tierThresholds.count - 1 ? max(0, Self.tierThresholds[level + 1] - total) : 0
        multiplier = Self.multiplierFor(total)

        let parser = ISO8601DateFormatter()
        parser.formatOptions = [.withFullDate]
        parser.timeZone = TimeZone(secondsFromGMT: 0)
        var utcCalendar = Calendar(identifier: .gregorian)
        utcCalendar.timeZone = TimeZone(secondsFromGMT: 0)!

        func parseDay(_ s: String) -> Date? {
            guard s.count == 10, let d = parser.date(from: s), parser.string(from: d) == s else { return nil }
            return d
        }

        // Period aggregations (sorted chronologically for first-crossing dates).
        var models = Set<String>()
        var sources = Set<String>()
        var bySource: [String: Int] = [:]
        var known = 0, cacheTotal = 0, outputTotal = 0, reasoningTotal = 0
        var pricedTokens = 0
        var apiValue = 0.0, netCacheSavings = 0.0
        var polyglotDate: String?
        var collectorDate: String?
        var orbitDate: String?
        var fleetAdmiralDate: String?
        var value1kDate: String?
        var value10kDate: String?
        var deepThinkerDate: String?
        var outputForgeDate: String?

        for row in used {
            sources.insert(row.source)
            bySource[row.source, default: 0] += row.total
            if sources.count >= 3 && orbitDate == nil { orbitDate = row.date }
            if sources.count >= 5 && fleetAdmiralDate == nil { fleetAdmiralDate = row.date }
            if row.model != "other" {
                models.insert(row.model)
                if models.count >= 3 && polyglotDate == nil { polyglotDate = row.date }
                if models.count >= 6 && collectorDate == nil { collectorDate = row.date }
            }
            if let cache = row.cache, let output = row.output {
                known += row.total
                cacheTotal += cache
                outputTotal += output
                if outputTotal >= 50_000_000 && outputForgeDate == nil { outputForgeDate = row.date }
                if let priced = LeaguePricing.price(row) {
                    pricedTokens += row.total
                    apiValue += priced.costUsd
                    netCacheSavings += priced.netCacheSavingsUsd
                    if apiValue >= 1_000 && value1kDate == nil { value1kDate = row.date }
                    if apiValue >= 10_000 && value10kDate == nil { value10kDate = row.date }
                }
            }
            if let reasoning = row.reasoning, reasoning > 0 {
                reasoningTotal += reasoning
                if reasoningTotal >= 10_000_000 && deepThinkerDate == nil { deepThinkerDate = row.date }
            }
        }

        let periodDaysMap = Dictionary(grouping: used, by: \.date).mapValues { $0.reduce(0) { $0 + $1.total } }
        let periodDaysSorted: [(date: String, total: Int, parsed: Date)] = periodDaysMap.keys.sorted().compactMap { key in
            guard let parsed = parseDay(key) else { return nil }
            return (key, periodDaysMap[key]!, parsed)
        }
        let allDaysMap = Dictionary(grouping: history, by: \.date).mapValues { $0.reduce(0) { $0 + $1.total } }
        let allDaysSorted: [(date: String, total: Int, parsed: Date)] = allDaysMap.keys.sorted().compactMap { key in
            guard let parsed = parseDay(key) else { return nil }
            return (key, allDaysMap[key]!, parsed)
        }

        // Daily spikes in period.
        var peakDay = 0
        var ignitionDate: String?, surgeDate: String?, gigaDayDate: String?, tenBDayDate: String?, overdriveDate: String?
        for entry in periodDaysSorted {
            if entry.total > peakDay { peakDay = entry.total }
            if entry.total >= 10_000_000 && ignitionDate == nil { ignitionDate = entry.date }
            if entry.total >= 100_000_000 && surgeDate == nil { surgeDate = entry.date }
            if entry.total >= 1_000_000_000 && gigaDayDate == nil { gigaDayDate = entry.date }
            if entry.total >= 10_000_000_000 && tenBDayDate == nil { tenBDayDate = entry.date }
            if entry.total >= 50_000_000_000 && overdriveDate == nil { overdriveDate = entry.date }
        }

        // Weekend Burner: Sat & Sun in same weekend both >=100M.
        var candidateSaturdays = Set<String>()
        for entry in periodDaysSorted {
            let weekday = utcCalendar.component(.weekday, from: entry.parsed) // Sun=1, Sat=7
            if weekday == 7 {
                candidateSaturdays.insert(entry.date)
            } else if weekday == 1 {
                candidateSaturdays.insert(parser.string(from: entry.parsed.addingTimeInterval(-86_400)))
            }
        }
        var bestWeekendCapped = 0
        var weekendEarned = false
        var weekendDate: String?
        for satDate in candidateSaturdays.sorted() {
            guard let satParsed = parseDay(satDate) else { continue }
            let sunDate = parser.string(from: satParsed.addingTimeInterval(86_400))
            let sat = allDaysMap[satDate] ?? 0
            let sun = allDaysMap[sunDate] ?? 0
            let capped = min(sat, 100_000_000) + min(sun, 100_000_000)
            if capped > bestWeekendCapped { bestWeekendCapped = capped }
            if sat >= 100_000_000 && sun >= 100_000_000 {
                weekendEarned = true
                if weekendDate == nil { weekendDate = sunDate }
            }
        }

        // Full history: lifetime total, streaks, comeback, ISO Mon-Sun weeks.
        var allTotal = 0
        var prevAllDate: Date?
        var runAll = 0, longestAll = 0
        var momentumDate: String?, fortnightDate: String?, ironMonthDate: String?, centuryFlameDate: String?
        var comebackEarned = false, comebackBest = 0
        var comebackDate: String?
        var titanDate: String?, pulsarDate: String?, supernovaDate: String?, quasarDate: String?, singularityDate: String?

        struct WeekBucket {
            let mondayDate: Date
            var total: Int = 0
            var entries: [(date: String, total: Int)] = []
        }
        var weeks: [String: WeekBucket] = [:]

        for entry in allDaysSorted {
            allTotal += entry.total
            if allTotal >= 10_000_000_000 && titanDate == nil { titanDate = entry.date }
            if allTotal >= 50_000_000_000 && pulsarDate == nil { pulsarDate = entry.date }
            if allTotal >= 100_000_000_000 && supernovaDate == nil { supernovaDate = entry.date }
            if allTotal >= 500_000_000_000 && quasarDate == nil { quasarDate = entry.date }
            if allTotal >= 1_000_000_000_000 && singularityDate == nil { singularityDate = entry.date }

            if let prev = prevAllDate {
                let gapDays = Int(round(entry.parsed.timeIntervalSince(prev) / 86_400)) - 1
                if gapDays >= 3 {
                    if entry.total > comebackBest { comebackBest = entry.total }
                    if entry.total >= 1_000_000_000 {
                        comebackEarned = true
                        if comebackDate == nil { comebackDate = entry.date }
                    }
                }
                runAll = Int(round(entry.parsed.timeIntervalSince(prev) / 86_400)) == 1 ? runAll + 1 : 1
            } else {
                runAll = 1
            }
            if runAll > longestAll { longestAll = runAll }
            if runAll >= 7 && momentumDate == nil { momentumDate = entry.date }
            if runAll >= 14 && fortnightDate == nil { fortnightDate = entry.date }
            if runAll >= 30 && ironMonthDate == nil { ironMonthDate = entry.date }
            if runAll >= 100 && centuryFlameDate == nil { centuryFlameDate = entry.date }
            prevAllDate = entry.parsed

            let weekday = utcCalendar.component(.weekday, from: entry.parsed) // Sun=1, Mon=2..Sat=7
            let offsetFromMonday = (weekday + 5) % 7
            let mondayParsed = entry.parsed.addingTimeInterval(Double(-offsetFromMonday) * 86_400)
            let mondayKey = parser.string(from: mondayParsed)
            var bucket = weeks[mondayKey] ?? WeekBucket(mondayDate: mondayParsed)
            bucket.total += entry.total
            bucket.entries.append((entry.date, entry.total))
            weeks[mondayKey] = bucket
        }

        lifetimeTotal = allTotal
        lifetimeLevel = Self.levelFor(allTotal)
        lifetimeMultiplier = Self.multiplierFor(allTotal)

        var peakWeek = 0, bestWeekDays = 0
        var week100mDate: String?, week1bDate: String?, week10bDate: String?, week100bDate: String?, perfectWeekDate: String?
        var doubleUpEarned = false, bestDoubleUpRatio = 0.0
        var doubleUpDate: String?

        for mondayKey in weeks.keys.sorted() {
            let w = weeks[mondayKey]!
            if w.total > peakWeek { peakWeek = w.total }
            if w.entries.count > bestWeekDays { bestWeekDays = w.entries.count }
            if w.entries.count == 7 && perfectWeekDate == nil { perfectWeekDate = w.entries[6].date }
            var running = 0
            for item in w.entries {
                running += item.total
                if running >= 100_000_000 && week100mDate == nil { week100mDate = item.date }
                if running >= 1_000_000_000 && week1bDate == nil { week1bDate = item.date }
                if running >= 10_000_000_000 && week10bDate == nil { week10bDate = item.date }
                if running >= 100_000_000_000 && week100bDate == nil { week100bDate = item.date }
            }
            let prevMondayKey = parser.string(from: w.mondayDate.addingTimeInterval(-7 * 86_400))
            if let prevWeek = weeks[prevMondayKey], prevWeek.total > 0 {
                let needed = max(2 * prevWeek.total, 500_000_000)
                let ratio = min(1.0, Double(w.total) / Double(needed))
                if ratio > bestDoubleUpRatio { bestDoubleUpRatio = ratio }
                if w.total >= needed {
                    doubleUpEarned = true
                    if doubleUpDate == nil {
                        var sum = 0
                        for item in w.entries {
                            sum += item.total
                            if sum >= needed {
                                doubleUpDate = item.date
                                break
                            }
                        }
                    }
                }
            }
        }

        func thresholdStreak(minDaily: Int, targetDays: Int) -> (best: Int, earned: Bool, progress: Double, date: String?) {
            var run = 0, best = 0
            var prev: Date?
            var earnedDate: String?
            for entry in allDaysSorted {
                if entry.total >= minDaily {
                    if let p = prev, Int(round(entry.parsed.timeIntervalSince(p) / 86_400)) == 1 {
                        run += 1
                    } else {
                        run = 1
                    }
                    prev = entry.parsed
                    if run > best { best = run }
                    if run >= targetDays && earnedDate == nil { earnedDate = entry.date }
                } else {
                    run = 0
                    prev = nil
                }
            }
            return (best, best >= targetDays, min(1.0, Double(best) / Double(targetDays)), earnedDate)
        }

        let s100m7d = thresholdStreak(minDaily: 100_000_000, targetDays: 7)
        let s1b3d = thresholdStreak(minDaily: 1_000_000_000, targetDays: 3)
        let s1b5d = thresholdStreak(minDaily: 1_000_000_000, targetDays: 5)
        let s10b3d = thresholdStreak(minDaily: 10_000_000_000, targetDays: 3)

        let clamp01 = { (v: Double) in min(1.0, max(0.0, v)) }
        let lastPeriodDate = periodDaysSorted.last?.date
        let promptTotal = max(0, known - outputTotal)
        let cacheHitRate = promptTotal > 0 ? Double(cacheTotal) / Double(promptTotal) : 0.0

        let cacheWizardEarned = known >= 100_000_000 && promptTotal > 0 && cacheHitRate >= 0.90
        let cacheWizardProgress = cacheWizardEarned
            ? 1.0
            : min(0.99, (clamp01(Double(known) / 100_000_000.0) + clamp01(cacheHitRate / 0.90)) / 2.0)

        let hasPricedSavings = pricedTokens > 0
        let cacheGodSavingCurrent = hasPricedSavings ? max(0.0, netCacheSavings) : Double(cacheTotal)
        let cacheGodSavingTarget = hasPricedSavings ? 1_000.0 : 1_000_000_000.0
        let cacheGodEarned = promptTotal > 0 && cacheHitRate >= 0.97 && cacheGodSavingCurrent >= cacheGodSavingTarget
        let cacheGodProgress = cacheGodEarned
            ? 1.0
            : min(0.99, (clamp01(cacheHitRate / 0.97) + clamp01(cacheGodSavingCurrent / cacheGodSavingTarget)) / 2.0)

        let sortedSources = bySource.values.sorted(by: >)
        let secondShare = total > 0 && sortedSources.count >= 2 ? Double(sortedSources[1]) / Double(total) : 0.0
        let dualWieldEarned = total >= 10_000_000 && secondShare >= 0.30
        let dualWieldProgress = dualWieldEarned
            ? 1.0
            : min(0.99, (clamp01(Double(total) / 10_000_000.0) + clamp01(secondShare / 0.30)) / 2.0)

        func mk(
            _ id: String, _ category: Category, _ rarity: Rarity, _ icon: String,
            _ title: String, _ goal: String, _ earned: Bool, _ progress: Double,
            _ current: Double, _ target: Double, _ date: String?
        ) -> Badge {
            Badge(
                id: id, category: category, rarity: rarity, icon: icon,
                title: title, goal: goal, earned: earned,
                progress: earned ? 1.0 : clamp01(progress),
                current: current, target: target, earnedDate: earned ? date : nil
            )
        }

        badges = [
            // Daily (6)
            mk("ignition", .daily, .common, "sparkles", tr("Ignition"), tr("10M in one day"), peakDay >= 10_000_000, Double(peakDay) / 1e7, Double(peakDay), 1e7, ignitionDate),
            mk("surge", .daily, .common, "bolt.fill", tr("Surge"), tr("100M in a day"), peakDay >= 100_000_000, Double(peakDay) / 1e8, Double(peakDay), 1e8, surgeDate),
            mk("giga_day", .daily, .rare, "bolt.circle.fill", tr("Giga-Day"), tr("1B in one day"), peakDay >= 1_000_000_000, Double(peakDay) / 1e9, Double(peakDay), 1e9, gigaDayDate),
            mk("ten_b_day", .daily, .epic, "sun.max.fill", tr("10B Day"), tr("10B in one day"), peakDay >= 10_000_000_000, Double(peakDay) / 1e10, Double(peakDay), 1e10, tenBDayDate),
            mk("overdrive", .daily, .mythic, "flame.circle.fill", tr("Overdrive"), tr("50B in one day"), peakDay >= 50_000_000_000, Double(peakDay) / 5e10, Double(peakDay), 5e10, overdriveDate),
            mk("weekend_burner", .daily, .rare, "moon.stars.fill", tr("Weekend Burner"), tr("Sat & Sun ≥100M same weekend"), weekendEarned, Double(bestWeekendCapped) / 2e8, Double(bestWeekendCapped), 2e8, weekendDate),

            // Weekly (6)
            mk("week_100m", .weekly, .common, "calendar.badge.plus", tr("Weekly 100M"), tr("100M in a calendar week"), peakWeek >= 100_000_000, Double(peakWeek) / 1e8, Double(peakWeek), 1e8, week100mDate),
            mk("week_1b", .weekly, .rare, "gauge.with.needle.fill", tr("Weekly 1B"), tr("1B in a calendar week"), peakWeek >= 1_000_000_000, Double(peakWeek) / 1e9, Double(peakWeek), 1e9, week1bDate),
            mk("week_10b", .weekly, .epic, "bolt.shield.fill", tr("Weekly 10B"), tr("10B in a calendar week"), peakWeek >= 10_000_000_000, Double(peakWeek) / 1e10, Double(peakWeek), 1e10, week10bDate),
            mk("week_100b", .weekly, .mythic, "atom", tr("Weekly 100B"), tr("100B in a calendar week"), peakWeek >= 100_000_000_000, Double(peakWeek) / 1e11, Double(peakWeek), 1e11, week100bDate),
            mk("perfect_week", .weekly, .rare, "checkmark.seal.fill", tr("Perfect Week"), tr("Active all 7 days of a week"), bestWeekDays >= 7, Double(bestWeekDays) / 7.0, Double(bestWeekDays), 7, perfectWeekDate),
            mk("double_up_week", .weekly, .rare, "arrow.up.right.circle.fill", tr("Double-Up"), tr("Week ≥2× previous & ≥500M"), doubleUpEarned, bestDoubleUpRatio, round(bestDoubleUpRatio * 100), 100, doubleUpDate),

            // Threshold Streaks (4)
            mk("streak_100m_7d", .streaks, .epic, "flame.fill", tr("100M × 7d"), tr("7 consecutive days ≥100M"), s100m7d.earned, s100m7d.progress, Double(s100m7d.best), 7, s100m7d.date),
            mk("streak_1b_3d", .streaks, .rare, "bolt.horizontal.fill", tr("1B × 3d"), tr("3 consecutive days ≥1B"), s1b3d.earned, s1b3d.progress, Double(s1b3d.best), 3, s1b3d.date),
            mk("streak_1b_5d", .streaks, .epic, "bolt.heart.fill", tr("1B × 5d"), tr("5 consecutive days ≥1B"), s1b5d.earned, s1b5d.progress, Double(s1b5d.best), 5, s1b5d.date),
            mk("streak_10b_3d", .streaks, .mythic, "burst.fill", tr("10B × 3d"), tr("3 consecutive days ≥10B"), s10b3d.earned, s10b3d.progress, Double(s10b3d.best), 3, s10b3d.date),

            // Consistency & Rhythm (5)
            mk("momentum", .consistency, .common, "flame", tr("Momentum"), tr("7 consecutive days"), longestAll >= 7, Double(longestAll) / 7.0, Double(longestAll), 7, momentumDate),
            mk("fortnight", .consistency, .rare, "calendar", tr("Fortnight"), tr("14 consecutive days"), longestAll >= 14, Double(longestAll) / 14.0, Double(longestAll), 14, fortnightDate),
            mk("iron_month", .consistency, .epic, "shield.lefthalf.filled", tr("Iron Month"), tr("30 consecutive days"), longestAll >= 30, Double(longestAll) / 30.0, Double(longestAll), 30, ironMonthDate),
            mk("century_flame", .consistency, .mythic, "sun.horizon.fill", tr("Century Flame"), tr("100 consecutive days"), longestAll >= 100, Double(longestAll) / 100.0, Double(longestAll), 100, centuryFlameDate),
            mk("comeback", .consistency, .rare, "arrow.counterclockwise.circle.fill", tr("Comeback"), tr("≥3 inactive days then ≥1B day"), comebackEarned, Double(comebackBest) / 1e9, Double(comebackBest), 1e9, comebackDate),

            // Period & Lifetime Milestones (5)
            mk("titan", .milestones, .rare, "crown.fill", tr("Titan"), tr("10B tokens"), allTotal >= 10_000_000_000, Double(allTotal) / 1e10, Double(allTotal), 1e10, titanDate),
            mk("pulsar", .milestones, .epic, "waveform.path.ecg", tr("Pulsar"), tr("50B tokens"), allTotal >= 50_000_000_000, Double(allTotal) / 5e10, Double(allTotal), 5e10, pulsarDate),
            mk("supernova", .milestones, .epic, "rays", tr("Supernova"), tr("100B tokens"), allTotal >= 100_000_000_000, Double(allTotal) / 1e11, Double(allTotal), 1e11, supernovaDate),
            mk("quasar", .milestones, .mythic, "hurricane", tr("Quasar"), tr("500B tokens"), allTotal >= 500_000_000_000, Double(allTotal) / 5e11, Double(allTotal), 5e11, quasarDate),
            mk("singularity", .milestones, .mythic, "circle.circle.fill", tr("Singularity"), tr("1T tokens"), allTotal >= 1_000_000_000_000, Double(allTotal) / 1e12, Double(allTotal), 1e12, singularityDate),

            // Efficiency, ROI & Craft (11)
            mk("polyglot", .efficiency, .common, "square.stack.3d.up.fill", tr("Polyglot"), tr("3 named models"), models.count >= 3, Double(models.count) / 3.0, Double(models.count), 3, polyglotDate),
            mk("collector", .efficiency, .rare, "books.vertical.fill", tr("Model Collector"), tr("6 named models"), models.count >= 6, Double(models.count) / 6.0, Double(models.count), 6, collectorDate),
            mk("orbit", .efficiency, .common, "circle.hexagongrid.fill", tr("Orbit"), tr("3 sources"), sources.count >= 3, Double(sources.count) / 3.0, Double(sources.count), 3, orbitDate),
            mk("fleet_admiral", .efficiency, .epic, "square.grid.3x3.fill", tr("Fleet Admiral"), tr("5 tools"), sources.count >= 5, Double(sources.count) / 5.0, Double(sources.count), 5, fleetAdmiralDate),
            mk("cache_wizard", .efficiency, .rare, "wand.and.stars", tr("Cache Wizard"), tr("≥90% cache hit & ≥100M"), cacheWizardEarned, cacheWizardProgress, round(cacheHitRate * 1000) / 10, 90, lastPeriodDate),
            mk("cache_god", .efficiency, .mythic, "crown", tr("Cache God"), tr("≥97% cache hit & ≥$1K saved"), cacheGodEarned, cacheGodProgress, cacheGodSavingCurrent, cacheGodSavingTarget, lastPeriodDate),
            mk("value_1k", .efficiency, .rare, "banknote.fill", tr("$1K Value"), tr("$1,000 API equivalent"), apiValue >= 1_000, apiValue / 1_000.0, apiValue, 1_000, value1kDate),
            mk("value_10k", .efficiency, .mythic, "diamond.fill", tr("$10K Whale"), tr("$10,000 API equivalent"), apiValue >= 10_000, apiValue / 10_000.0, apiValue, 10_000, value10kDate),
            mk("deep_thinker", .efficiency, .rare, "brain.head.profile", tr("Deep Thinker"), tr("10M reasoning tokens"), reasoningTotal >= 10_000_000, Double(reasoningTotal) / 1e7, Double(reasoningTotal), 1e7, deepThinkerDate),
            mk("output_forge", .efficiency, .epic, "hammer.fill", tr("Output Forge"), tr("50M output tokens"), outputTotal >= 50_000_000, Double(outputTotal) / 5e7, Double(outputTotal), 5e7, outputForgeDate),
            mk("dual_wield", .efficiency, .rare, "arrow.triangle.branch", tr("Dual-Wield"), tr("Top 2 tools each ≥30% (≥10M)"), dualWieldEarned, dualWieldProgress, round(secondShare * 1000) / 10, 30, lastPeriodDate),
        ]
    }
}

// Shared with the BurnBoard gallery and PNG renderer. Index by award ID,
// never by the current filter position. Crops share the atlas's pixel storage.
struct LeagueMedalAtlas: Sendable {
    private let images: [String: CGImage]
    subscript(id: String) -> CGImage? { images[id] }

    static let bundled = Task.detached(priority: .userInitiated) {
        Bundle.main.resourceURL.flatMap { LeagueMedalAtlas(in: $0.appendingPathComponent("collector/league")) }
    }

    init?(in folder: URL) {
        guard let manifest = try? Data(contentsOf: folder.appendingPathComponent("medals.json")),
              let ids = try? JSONDecoder().decode([String].self, from: manifest),
              let source = CGImageSourceCreateWithURL(folder.appendingPathComponent("medals.webp") as CFURL, nil),
              let sheet = CGImageSourceCreateImageAtIndex(source, 0, [kCGImageSourceShouldCacheImmediately: true] as CFDictionary)
        else { return nil }
        self.init(ids: ids, sheet: sheet)
    }

    init?(ids: [String], sheet: CGImage) {
        let columns = 8, rows = 6
        let size = sheet.width / columns
        guard size > 0, sheet.width == columns * size, sheet.height == rows * size,
              !ids.isEmpty, ids.count <= columns * rows else { return nil }
        var tiles: [String: CGImage] = [:]
        for (index, id) in ids.enumerated() {
            let rect = CGRect(x: index % columns * size, y: index / columns * size, width: size, height: size)
            guard !id.isEmpty, tiles[id] == nil, let tile = sheet.cropping(to: rect) else { return nil }
            tiles[id] = tile
        }
        images = tiles
    }
}

private struct LeagueBadgeTile: View {
    let badge: LeagueAwards.Badge
    let image: CGImage?
    @Environment(\.colorScheme) private var scheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var hovered = false
    @State private var expanded = false

    private var ink: Color { badge.earned ? badge.rarity.color(for: scheme) : .secondary }
    private var percent: String { "\(Int(badge.progress * 100))%" }

    private func medal(size: CGFloat) -> some View {
        Group {
            if let image {
                // Darken only the strokes on light surfaces, preserving the atlas's transparent gaps.
                Image(decorative: image, scale: 1)
                    .resizable()
                    .interpolation(.high)
                    .colorMultiply(scheme == .light ? Color(white: 0.52) : .white)
                    .saturation(badge.earned ? (scheme == .light ? 1.25 : 1) : 0)
                    .opacity(badge.earned ? 1 : 0.68)
            } else {
                Image(systemName: badge.earned ? badge.icon : "lock")
                    .font(.system(size: size * 0.52, weight: .medium))
                    .foregroundStyle(ink)
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }

    private func content(large: Bool) -> some View {
        let emphasize = hovered && !large && !reduceMotion
        return VStack(spacing: 5) {
            medal(size: large ? 216 : 108)
                .scaleEffect(emphasize ? 1.035 : 1)
                .animation(reduceMotion ? nil : .easeOut(duration: 0.18), value: emphasize)
                .padding(.bottom, large ? 8 : 3)
            Text(badge.title)
                .font(large ? .title3.bold() : .subheadline.weight(.semibold))
                .fixedSize(horizontal: false, vertical: true)
            Text(badge.goal)
                .font(large ? .body : .caption)
                .foregroundStyle(.secondary)
                .lineLimit(large ? nil : 2)
                .frame(minHeight: large ? nil : 28)
            Group {
                if badge.earned {
                    Label(badge.earnedDate ?? tr("Unlocked"), systemImage: "checkmark.circle.fill")
                        .foregroundStyle(ink)
                } else {
                    HStack(spacing: 6) {
                        Image(systemName: "lock.fill")
                        Capsule().fill(.quaternary)
                            .overlay { Capsule().scaleEffect(x: badge.progress, anchor: .leading) }
                            .frame(height: 4)
                        Text(percent)
                    }
                    .frame(maxWidth: 128)
                    .foregroundStyle(.secondary)
                }
            }
            .font(.caption.monospacedDigit())
            .padding(.top, 4)
        }
        .multilineTextAlignment(.center)
    }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
        Button { expanded = true } label: {
            content(large: false)
                .padding(12)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(ink.opacity(hovered ? 0.065 : 0.025), in: shape)
                .overlay(shape.strokeBorder(ink.opacity(hovered ? 0.56 : 0.20), lineWidth: 0.75))
                .contentShape(shape)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(badge.title + " · " + badge.goal)
        .accessibilityValue(badge.earned
            ? [tr("Unlocked"), badge.earnedDate].compactMap { $0 }.joined(separator: " · ")
            : percent)
        .onHover { hovered = $0 }
        .popover(isPresented: $expanded) {
            content(large: true).padding(20).frame(width: 264)
        }
    }
}

private struct LeagueBadges: View {
    @Environment(\.colorScheme) private var colorScheme
    @State private var filter: Filter = .all
    @State private var atlas: LeagueMedalAtlas?
    let awards: LeagueAwards

    private enum Filter: String, CaseIterable, Identifiable {
        case all, unlocked, daily, weekly, streaks, milestones, efficiency
        var id: String { rawValue }

        var title: String {
            switch self {
            case .all: tr("All")
            case .unlocked: tr("Unlocked")
            case .daily: tr("Daily")
            case .weekly: tr("Weekly")
            case .streaks: tr("Streaks")
            case .milestones: tr("Milestones")
            case .efficiency: tr("Efficiency")
            }
        }

        func matches(_ badge: LeagueAwards.Badge) -> Bool {
            switch self {
            case .all: true
            case .unlocked: badge.earned
            case .daily: badge.category == .daily
            case .weekly: badge.category == .weekly
            case .streaks: badge.category == .streaks || badge.category == .consistency
            case .milestones: badge.category == .milestones
            case .efficiency: badge.category == .efficiency
            }
        }
    }

    private var accent: Color {
        LeagueAwards.accentColor(for: awards.level, scheme: colorScheme)
    }

    private var filteredBadges: [LeagueAwards.Badge] {
        awards.badges.filter { filter.matches($0) }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            VStack(alignment: .leading, spacing: 6) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(tr("LV %d  /  %@", awards.level, awards.displayName.uppercased()))
                        .fontWeight(.bold)
                        .foregroundStyle(accent)
                    Text("\(awards.count) / \(awards.totalCount)")
                        .font(.caption.monospacedDigit().weight(.semibold))
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .foregroundStyle(accent)
                        .background(accent.opacity(colorScheme == .dark ? 0.16 : 0.12), in: Capsule())
                        .overlay(Capsule().strokeBorder(accent.opacity(0.30), lineWidth: 0.75))
                    Spacer()
                    if awards.remaining > 0 {
                        Text(tr("Next level in %@ tokens", awards.remaining.formatted(.number.locale(AppLanguage.current.locale))))
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    } else if awards.multiplier != nil {
                        Text(awards.displayName)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(accent)
                    } else {
                        Text(tr("Highest level"))
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
                if awards.lifetimeTotal > awards.periodTotal && awards.lifetimeLevel > 0 {
                    Text(tr("All-time %@ · LV %d %@",
                        awards.lifetimeTotal.formatted(.number.notation(.compactName).locale(AppLanguage.current.locale)),
                        awards.lifetimeLevel,
                        awards.lifetimeDisplayName))
                    .font(.caption)
                    .foregroundStyle(.secondary)
                }
                ProgressView(value: awards.tierProgress)
                    .tint(accent)
                    .controlSize(.small)
            }

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    ForEach(Filter.allCases) { item in
                        let selected = filter == item
                        Button {
                            filter = item
                        } label: {
                            Text(item.title)
                                .font(.caption.weight(selected ? .semibold : .medium))
                                .padding(.horizontal, 10)
                                .padding(.vertical, 4)
                                .foregroundStyle(selected ? accent : Color.secondary)
                                .background(
                                    selected
                                        ? accent.opacity(colorScheme == .dark ? 0.18 : 0.12)
                                        : Color.primary.opacity(colorScheme == .dark ? 0.05 : 0.04),
                                    in: Capsule()
                                )
                                .overlay(
                                    Capsule().strokeBorder(
                                        selected ? accent.opacity(0.45) : Color.primary.opacity(0.10),
                                        lineWidth: 0.75
                                    )
                                )
                        }
                        .buttonStyle(.plain)
                    }
                }
            }

            if filteredBadges.isEmpty {
                Text(tr("No badges unlocked in this view yet."))
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .padding(.vertical, 8)
            } else {
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 160), spacing: 10)], spacing: 10) {
                    ForEach(filteredBadges) { badge in
                        LeagueBadgeTile(badge: badge, image: atlas?[badge.id])
                    }
                }
            }
        }
        .task { atlas = await LeagueMedalAtlas.bundled.value }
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
    @AppStorage(PrivacyNetworkMode.storageKey) private var privacyMode = ""
    @AppStorage(CollectorSwitch.stoppedKey) private var stopped = false
    @AppStorage("league.retain") private var retain = false
    @AppStorage("league.fullHistory") private var fullHistory = true
    @AppStorage("league.selectedSources") private var savedSources = "*"
    @AppStorage("league.addedSources") private var addedSources: String?
    @State private var discovered: Set<String>?
    @State private var confirmErase = false
    @State private var windowID = UUID()
    @Binding var report: LeagueReport
    @ObservedObject private var sync = CloudSyncClient.shared
    @State private var combined: LeagueReport?
    @State private var combinedID: ProjectionID?
    @State private var displayRevision = UUID()

    private struct ProjectionID: Equatable {
        let scan: UUID
        let enabled: Bool
        let device: String?
        let synced: String?
        let all: Bool
    }

    private var projectionID: ProjectionID {
        ProjectionID(scan: revision, enabled: !stopped && privacyMode == PrivacyNetworkMode.cloudSync.rawValue &&
                     phase == .idle && (report.imports ?? 0) == 0 && !ProcessInfo.processInfo.arguments.contains("--demo"),
                     device: sync.status.connected ? sync.status.deviceId : nil, synced: sync.status.lastSyncedAt, all: fullHistory)
    }

    private var displayed: LeagueReport { combinedID == projectionID ? combined ?? report : report }
    var initialTab = "boards"
    var background: CircleBackground?
    @State private var classic = false
    /// The period whose card the League view opens, once.
    @State private var card: String?
    @State private var revision = UUID()
    @State private var phase = LeagueReadStatus.Phase.opening
    @State private var previewRows: [LeagueRow] = []
    @State private var loadTask: Task<Void, Never>?
    @State private var showSources = false
    @State private var message = ""
    @State private var range = 1
    @State private var models = false
    @State private var date = Date()

    // Previous releases preselected the entire catalog. Keep explicit
    // exclusions, but never treat a checked default as evidence of use.
    static func decodeSources(_ raw: String) -> Set<String> {
        if raw == "*" { return Set(LeagueReader.labels.keys) }
        return Set(raw.split(separator: ",").map(String.init).filter { LeagueReader.labels[$0] != nil })
    }

    @MainActor struct LogChoices {
        let visible: Set<String>
        let requested: Set<String>
        var selected: Set<String> { requested.intersection(visible) }
        var other: Set<String> { Set(LeagueReader.labels.keys).subtracting(visible) }

        func removing(_ id: String) -> Set<String> {
            let remaining = requested.subtracting([id])
            return remaining.isDisjoint(with: visible) ? [] : remaining
        }

        init(saved: String, added: String?, discovered: Set<String>) {
            let catalog = Set(LeagueReader.labels.keys)
            let stored = LeaguePage.decodeSources(saved)
            let pinned = LeaguePage.decodeSources(added ?? "")
            visible = discovered.union(pinned).intersection(catalog)
            // ZCode, Grok Build and MiniMax Code were added after the original eight
            // defaults. A deliberate empty selection and partial selections stay
            // exactly as chosen.
            let oldDefaults = added == nil && stored == catalog.subtracting(["zcode", "grok", "mcode"])
            requested = oldDefaults ? catalog : stored
        }
    }

    private var choices: LogChoices {
        LogChoices(saved: savedSources, added: addedSources, discovered: discovered ?? [])
    }

    private var selected: Set<String> { choices.selected }

    private func select(_ id: String, on: Bool) {
        var wanted = choices.requested
        var pins = Self.decodeSources(addedSources ?? "")
        if on {
            wanted.insert(id)
            if discovered?.contains(id) != true { pins.insert(id) }
        } else {
            wanted = choices.removing(id)
            pins.remove(id)
        }
        addedSources = pins.sorted().joined(separator: ",")
        savedSources = wanted == Set(LeagueReader.labels.keys) ? "*" : wanted.sorted().joined(separator: ",")
    }

    private var busy: Bool { phase.busy || (phase == .opening && discovered == nil) }

    private var readStatus: LeagueReadStatus {
        LeagueReadStatus(phase: phase, report: displayed, sources: discovered == nil ? [] : selected,
                         retain: retain, all: fullHistory, card: card,
                         discovering: discovered == nil && !Self.decodeSources(savedSources).isEmpty)
    }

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
                if busy && !classic && !showSources { ProgressView().controlSize(.small) }
                Button(classic ? tr("Back") : tr("Cards & settings")) { card = nil; classic.toggle() }
            }.padding(.horizontal,14)
            if classic {
                ScrollView { reportBody.padding(14) }
            } else {
                LeagueExplorer(report:displayed,language:AppLanguage.current.rawValue,tab:card == nil ? initialTab : "tracker",card:card,
                               revision:combinedID == projectionID && combined != nil ? displayRevision : revision,status:readStatus,previewRows:previewRows,openReading:{ showSources=true },
                               circleEnabled: !stopped && privacyMode == PrivacyNetworkMode.cloudSync.rawValue)
                    .frame(maxWidth:.infinity,maxHeight:.infinity)
            }
        }
        .disclosureGroupStyle(WholeLineDisclosure())
        .onChange(of: card, initial: true) { _, value in
            background?.shareCard(windowID, open: value != nil)
        }
        .task(id: projectionID) {
            let key = projectionID
            guard key.enabled else {
                combined = nil
                combinedID = nil
                return
            }
            // A sync may finish while this window stays open. Only a new
            // local scan or changed sync stamp needs another merge.
            if !sync.isLoading && (!sync.hasLoadedStatus || !sync.status.connected) { await sync.refreshStatus() }
            guard !Task.isCancelled, key == projectionID else { return }
            if sync.status.connected {
                let next = try? await LeagueReader.combined(report, all: key.all)
                guard !Task.isCancelled, key == projectionID else { return }
                combined = next
                combinedID = key
                displayRevision = UUID()
            }
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(60)) } catch { return }
                if !sync.isLoading { await sync.refreshStatus() }
            }
        }
        .task {
            guard phase == .opening else { return }
            let found = try? await LeagueReader.discover()
            guard !Task.isCancelled else { return }
            discovered = found ?? []
            if found == nil {
                // Never fall back to an automatic scan of the whole catalog.
                message = tr("Read failed. Check source settings. Previous results retained.")
                showSources = true
                phase = .idle
            } else if readStatus.loading {
                startLoad(phase: .automatic)
            } else {
                phase = .idle
            }
        }
        .onDisappear {
            background?.shareCard(windowID, open: false)
            loadTask?.cancel()
            loadTask = nil
            previewRows = []
            discovered = nil
            phase = .opening
        }
    }

    @ViewBuilder private var reportBody: some View {
        let report = displayed
        let rows = report.rows.filter { $0.date.hasPrefix(period) }.flatMap(\.pieces)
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
                let awards = LeagueAwards(rows: rows, allRows: report.rows)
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
            HStack {
                Label(tr("Sources on this Mac"), systemImage: "desktopcomputer")
                    .font(.callout).foregroundStyle(.secondary)
                Spacer()
                if !choices.other.isEmpty {
                    Menu {
                        ForEach(choices.other.sorted(), id: \.self) { id in
                            Button(LeagueReader.labels[id]!) { select(id, on: true) }
                        }
                    } label: {
                        Label(tr("Add source"), systemImage: "plus")
                    }
                    .fixedSize().controlSize(.small).disabled(busy)
                }
            }
            if !choices.visible.isEmpty {
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 125), alignment: .leading)]) {
                    ForEach(choices.visible.sorted(), id: \.self) { id in
                        Toggle(LeagueReader.labels[id]!, isOn: Binding(get: { selected.contains(id) },
                                                                      set: { select(id, on: $0) }))
                            .toggleStyle(.checkbox)
                    }
                }.disabled(busy)
            }
            Toggle(tr("Keep daily counters and hashed session keys on this Mac"), isOn:$retain).toggleStyle(.checkbox).disabled(busy)
            if privacyMode == PrivacyNetworkMode.cloudSync.rawValue {
                Text(tr("Cloud Sync uses Overview totals even if you don’t save this extra history."))
                    .font(.caption).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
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
                    report = LeagueReport(); revision = UUID(); savedSources = ""; addedSources = ""; message = ""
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
            func isName(_ model:String)->Bool { model.range(of:#"^[a-zA-Z0-9._-]{1,80}$"#,options:.regularExpression) != nil }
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
                      isName(x.model)
                else {throw URLError(.cannotDecodeContentData)}
                x.device=tr("Import %d",index)
                x.observed=nil
                x.check=nil
                x.parts=x.model == "other" ? x.parts?.filter {isName($0.model)} : nil
                let id=identity(x)
                if let pos=known[id] {
                    // Either file can know names that the app behind the other one did not.
                    let parts=(merged[pos].parts ?? [])+(x.parts ?? [])
                    if merged[pos].total<x.total {merged[pos]=x}
                    merged[pos].parts=parts.isEmpty ? nil : parts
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

    private func startLoad(erase: Bool = false, phase reason: LeagueReadStatus.Phase = .manual) {
        guard !busy else { return }
        phase = reason
        loadTask = Task {
            await load(erase: erase, reason: reason)
            if !Task.isCancelled {
                previewRows = []
                phase = .idle
                loadTask = nil
            }
        }
    }

    private func load(erase: Bool, reason: LeagueReadStatus.Phase) async {
        do {
            let result = try await LeagueReader.read(selected, history: fullHistory, retain: retain, erase: erase) { rows in
                guard !Task.isCancelled, readStatus.allowsFirstRows else { return }
                previewRows = rows
                revision = UUID()
            }
            guard !Task.isCancelled else { return }
            report = result.report
            revision = UUID()
            if reason == .manual { showSources = false }
            date = Date()
            // A source disabled in Settings may later be switched back on.
            // Its temporary 403 never changes this user's saved log choices.
            if erase {
                message = tr("History deleted")
            } else if reason == .manual && !result.skippedDisabled.isEmpty {
                let names = result.skippedDisabled.compactMap { LeagueReader.labels[$0] }.joined(separator: ", ")
                message = tr("Skipped tools turned off in Settings: %@", names)
            } else {
                message = tr("Last read %@", localDateTime(date))
            }
        } catch {
            if !Task.isCancelled {
                showSources = true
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
