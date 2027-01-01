import AppKit
import SwiftUI

// The Sources settings: one line per source, each with a status light, what
// it is doing, its version, the one fix it needs if any, and a switch.
// Signing in stays with each provider's own command line; the app only
// shows how. Keys are entered here but never shown back.

// What the collector reports about a source (GET /api/sources). A secret
// comes back only as `set`; paths come back as `value`.
struct SourceStatus: Decodable, Identifiable {
    struct Field: Decodable {
        let key: String
        let set: Bool
        let from: String?
        let value: String?
    }

    let id: String
    let mode: String
    let fields: [Field]
    let version: String?
    var update: ToolUpdate? = nil

    func value(_ key: String) -> String? { fields.first { $0.key == key }?.value }
    var executable: Field? { fields.first { $0.key.hasSuffix("_BIN") && $0.value != nil } }
}

// A change in a source's state, from the `[source]` lines of the collector log.
struct SourceEvent: Identifiable, Sendable {
    let id: Int
    let date: Date
    let started: Bool
    let state: String
    let reading: Bool
    let via: String
    let note: String?
}

// The collector's version as the Sources page gives it. The app starts the
// collector it ships with, so one of another version was started some other
// way (`npx burnrings`, `npm run collector`) and is used as it is.
func collectorVersionLine(_ collector: String, app: String?) -> String {
    guard let app, app != collector else { return tr("Version %@", collector) }
    return tr("Version %@, started outside the app (the app’s own is %@)", collector, app)
}

// What the Sources page knows beyond the settings themselves: each source as the
// collector sees it, and its recent changes.
@MainActor
final class SourcesModel: ObservableObject {
    static let shared = SourcesModel()

    @Published private(set) var statuses: [String: SourceStatus] = [:]
    // By Claude card; empty where there is nothing to switch on.
    @Published private(set) var claudeLines: [String: ClaudeLine] = [:]
    @Published private(set) var localLogs = Set<String>()
    @Published private(set) var collectorVersion: String?
    @Published private(set) var events: [String: [SourceEvent]] = [:]
    @Published private(set) var checking = false
    // The collector didn't answer, or is a version without /api/sources.
    @Published private(set) var unreported = false
    // That the note about the line the app added by itself is still up. It lasts
    // over a restart, until it is dismissed.
    @Published private var claudeNoteKept: Bool
    // What came of Undo in that note.
    @Published private(set) var claudeNoteAnswer: String?
    private var claudeLineRefused = false
    private var readClaudeLines = false
    private static let claudeNoteKey = "claude.lineNote"
    private var lookedAt: Date?
    private var looking = false
    private let demo: Bool
    private let defaults: UserDefaults

    init(demo: Bool = ProcessInfo.processInfo.arguments.contains("--demo"), defaults: UserDefaults = .standard) {
        self.demo = demo
        self.defaults = defaults
        claudeNoteKept = !demo && defaults.bool(forKey: Self.claudeNoteKey)
        if demo {
            statuses = demoStatuses()
            claudeLines = demoClaudeLines()
            claudeNoteKept = demoClaudeLine == "added"
        }
    }

    private func keepClaudeNote(_ kept: Bool) {
        claudeNoteKept = kept
        if !demo { defaults.set(kept, forKey: Self.claudeNoteKey) }
    }

    // Whether Overview has something to say about the line: it is about to be
    // added, was added, or was just undone.
    var showsClaudeNote: Bool {
        guard claudeNoteAnswer == nil, let line = claudeLines["claude"] else { return claudeNoteAnswer != nil }
        return line.byItself == true || (claudeNoteKept && line.isOn)
    }

    func dismissClaudeNote() {
        claudeNoteAnswer = nil
        keepClaudeNote(false)
    }

    func addClaudeLineByItself() async {
        guard claudeLines["claude"]?.byItself == true else { return }
        // Kept first: should the app end here, the note is there again.
        keepClaudeNote(true)
        guard let line = await askForClaudeLine(["byItself": true], demo: ClaudeLine(state: "on", own: false, heard: false)) else { return }
        // Refused, it is not tried again before the next start.
        claudeLineRefused = !line.isOn
        keepClaudeNote(line.isOn)
        claudeLines["claude"] = line
    }

    func undoClaudeNote() async {
        let refused = await setClaudeLine("claude", on: false)
        claudeNoteAnswer = refused ?? tr("Undone. BurnRings will not add the line again by itself. You can switch it on under Sources.")
    }

    // At the first answer of the collector, so that the note comes with the
    // first rings. Later the lines come with the sources.
    func lookForClaudeLines() async {
        guard !demo, !readClaudeLines else { return }
        readClaudeLines = true
        guard let (data, response) = try? await URLSession.shared.data(from: URL(string: "\(collectorOrigin)/api/claude-line")!),
              (response as? HTTPURLResponse)?.statusCode == 200,
              let lines = try? JSONDecoder().decode([String: ClaudeLine].self, from: data) else { return }
        take(lines)
    }

    private func take(_ lines: [String: ClaudeLine]) {
        claudeLines = lines
        if claudeLineRefused { claudeLines["claude"]?.byItself = nil }
    }

    // For a card. What is on and of no use is a matter for the Sources page.
    func claudeLine(for provider: UsageProvider) -> ClaudeLine? {
        provider.claudeLineCard.flatMap { claudeLines[$0] }.flatMap { $0.idle == nil ? $0 : nil }
    }

    // Returns what to tell the user when it did not come out as asked.
    func setClaudeLine(_ card: String, on: Bool) async -> String? {
        let changed = "The line in Claude Code’s settings was changed since. BurnRings leaves it alone."
        let played = !on && demoClaudeLine == "changed" ? ClaudeLine(state: "changed", message: changed)
            : ClaudeLine(state: on ? "on" : "off", own: claudeLines[card]?.own, heard: on ? false : nil)
        guard let line = await askForClaudeLine(["card": card, "on": on], demo: played) else { return tr("Connection error") }
        // Without the right key nothing changed, neither the line nor its note.
        if line.state == "refused" { return line.message.map(trCollectorMessage) }
        // Undone where it was of no use, it is not offered again.
        claudeLines[card] = line.canTurnOn && claudeLines[card]?.idle != nil ? nil : line
        // Pressed, it needs no note; a refused Undo leaves the note as it is.
        if card == "claude", on || !line.isOn { dismissClaudeNote() }
        return line.message.map(trCollectorMessage)
    }

    private func askForClaudeLine(_ wanted: [String: Any], demo played: ClaudeLine) async -> ClaudeLine? {
        if demo { return played }
        var request = URLRequest(url: URL(string: "\(collectorOrigin)/api/claude-line")!)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.timeoutInterval = 20
        request.httpBody = try? JSONSerialization.data(withJSONObject: wanted)
        request.sign()
        // Refused for want of the right key, the answer has a state as well.
        guard let (data, _) = try? await URLSession.shared.data(for: request) else { return nil }
        return try? JSONDecoder().decode(ClaudeLine.self, from: data)
    }

    // The update to mark on a card and its page. OpenCode's Go plan is used
    // through OpenCode, which has a source of its own. A card read on another
    // computer says nothing about the program on this one.
    func update(for provider: UsageProvider) -> ToolUpdate? {
        guard provider.sourceKind != "remote_snapshot" else { return nil }
        let source = accountBaseID(provider.id)
        guard let update = statuses[source == "opencode-go" ? "opencode-local" : source]?.update, update.auto != true else { return nil }
        return update
    }

    // The cards mark updates without the Sources page having been opened. The
    // collector asks for the newest versions once a day at most; asking the
    // collector is only how the app hears of one, or that it was installed.
    func lookForUpdates(after seconds: TimeInterval = 300) async {
        guard !demo, !checking, !looking, lookedAt.map({ Date().timeIntervalSince($0) >= seconds }) ?? true else { return }
        looking = true
        defer { looking = false }
        // Without an answer, the next round asks again.
        guard let report = try? await readReport(), (try? take(report)) != nil else { return }
        lookedAt = Date()
    }

    private func readReport() async throws -> Data {
        var request = URLRequest(url: URL(string: "\(collectorOrigin)/api/sources")!)
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.timeoutInterval = 20
        let (data, response) = try await URLSession.shared.data(for: request)
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            throw URLError(.badServerResponse)
        }
        return data
    }

    func take(_ data: Data) throws {
        struct Report: Decodable {
            let version: String?
            let sources: [SourceStatus]
            let claudeLines: [String: ClaudeLine]?
        }
        let report = try JSONDecoder().decode(Report.self, from: data)
        statuses = Dictionary(report.sources.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        take(report.claudeLines ?? [:])
        collectorVersion = report.version
        unreported = false
    }

    func check(demo: Bool = ProcessInfo.processInfo.arguments.contains("--demo")) async {
        checking = true
        defer { checking = false }
        if demo {
            statuses = demoStatuses()
            // The app ships with its collector, so they share a version. A
            // `swift run` build has none, and the line leaves it out.
            collectorVersion = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String
            return
        }
        async let discovered = try? LeagueReader.discover()
        do {
            try take(await readReport())
            lookedAt = Date()
        } catch {
            NSLog("Source check failed: %@", String(describing: error))
            unreported = true
        }
        if let found = await discovered { localLogs = found }
        events = await Task.detached(priority: .utility) { readSourceEvents() }.value
    }

    // Claude Code in the demo has a status line of its own with
    // `--demo-claude-line own`, a company with rules of its own with `blocked`,
    // and with `changed` somebody edits the line once it is on. With `due` the
    // app is about to add it by itself, with `added` it did.
    private var demoClaudeLine: String? {
        let arguments = ProcessInfo.processInfo.arguments
        return arguments.firstIndex(of: "--demo-claude-line").flatMap { arguments.dropFirst($0 + 1).first }
    }

    private func demoClaudeLines() -> [String: ClaudeLine] {
        let blocked = "Your organization decides about Claude Code’s status line. Nothing was changed."
        return ["claude": demoClaudeLine == "blocked" ? ClaudeLine(state: "blocked", message: blocked)
            : demoClaudeLine == "added" ? ClaudeLine(state: "on", own: false, heard: false)
            : ClaudeLine(state: "off", own: demoClaudeLine == "own", byItself: demoClaudeLine == "due" ? true : nil)]
    }

    // Invented, so the documentation's screenshots show nobody's real paths.
    private func demoStatuses() -> [String: SourceStatus] {
        let paths = ["claude": "USAGE_HUB_CLAUDE_BIN", "codex": "USAGE_HUB_CODEX_BIN",
                     "grok": "USAGE_HUB_GROK_BIN", "antigravity": "USAGE_HUB_AGY_BIN"]
        var result: [String: SourceStatus] = [:]
        for (id, key) in paths {
            let binary = "/opt/homebrew/bin/\(id == "antigravity" ? "agy" : id)"
            result[id] = SourceStatus(id: id, mode: "auto",
                                      fields: [.init(key: key, set: true, from: "env", value: binary)],
                                      version: id == "claude" ? "2.1.0" : "1.0.0")
        }
        // `--demo-updates` shows the marks for a newer version.
        if ProcessInfo.processInfo.arguments.contains("--demo-updates") {
            result["claude"]?.update = ToolUpdate(name: "Claude Code", installed: "2.1.0", latest: "2.1.4", command: "claude update")
            result["opencode-local"] = SourceStatus(id: "opencode-local", mode: "auto", fields: [], version: "1.0.0", update:
                ToolUpdate(name: "OpenCode", installed: "1.0.0", latest: "1.1.0", command: "brew upgrade opencode"))
        }
        return result
    }
}

private let collectorLogURL = FileManager.default.homeDirectoryForCurrentUser
    .appendingPathComponent("Library/Logs/AIUsageDashboard/collector.log")

// The last few changes per source. A collector restart repeats every
// source's state; a line that only repeats the one before it is dropped.
func readSourceEvents(keeping limit: Int = 6) -> [String: [SourceEvent]] {
    guard let handle = try? FileHandle(forReadingFrom: collectorLogURL) else { return [:] }
    defer { try? handle.close() }
    let size = (try? handle.seekToEnd()) ?? 0
    try? handle.seek(toOffset: size > 400_000 ? size - 400_000 : 0)
    guard let data = try? handle.readToEnd() else { return [:] }
    return parseSourceEvents(String(decoding: data, as: UTF8.self), keeping: limit)
}

// Reads the lines `logTransitions` writes in collector/providers/index.mjs. The
// pattern and that format have to change together.
func parseSourceEvents(_ log: String, keeping limit: Int = 6) -> [String: [SourceEvent]] {
    let pattern = try! NSRegularExpression(
        pattern: #"^\[source\] (\S+) ([a-z0-9-]+): (started as|now) ([a-z_]+), (reading|balance|no reading), via (.*)$"#
    )
    let fractional = ISO8601DateFormatter()
    fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    var events: [String: [SourceEvent]] = [:]
    var number = 0
    for line in log.split(separator: "\n") {
        let text = String(line)
        guard text.hasPrefix("[source]"),
              let match = pattern.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) else { continue }
        func group(_ index: Int) -> String { String(text[Range(match.range(at: index), in: text)!]) }
        guard let date = fractional.date(from: group(1)) else { continue }
        // "Codex CLI (a note)": the note may run on past this line.
        var via = group(6)
        var note: String?
        if let open = via.range(of: " (") {
            let rest = via[open.upperBound...]
            note = String(rest.hasSuffix(")") ? rest.dropLast() : rest)
            via = String(via[..<open.lowerBound])
        }
        number += 1
        let event = SourceEvent(id: number, date: date, started: group(3) == "started as", state: group(4),
                                reading: group(5) != "no reading", via: via, note: note)
        let id = group(2)
        if let last = events[id]?.last, last.state == event.state, last.reading == event.reading,
           last.via == event.via, last.note == event.note { continue }
        events[id, default: []].append(event)
    }
    return events.mapValues { Array($0.suffix(limit)) }
}

// A path as it is typed in Terminal: home as $HOME, quoted when needed.
func shellPath(_ path: String) -> String {
    let home = FileManager.default.homeDirectoryForCurrentUser.path
    let inHome = path.hasPrefix(home + "/")
    let rest = inHome ? String(path.dropFirst(home.count)) : path
    guard inHome || rest.contains(where: { !$0.isLetter && !$0.isNumber && !"/._-+@".contains($0) }) else { return rest }
    // What the shell would still act on inside double quotes. A backslash
    // doesn't keep "!" from recalling an earlier command; single quotes do.
    let quoted = rest.replacing(/[\\"$`]/) { "\\" + $0.output }.replacing("!", with: "\"'!'\"")
    return "\"" + (inHome ? "$HOME" : "") + quoted + "\""
}

// The OpenCode card is left out while its Go plan paid for every recent reply.
// Its source is still being read: these are the tokens on the plan's card.
func openCodeTokensAllOnGo(_ providers: [UsageProvider]) -> TokenEstimate? {
    guard !providers.contains(where: { $0.id == "opencode-local" }),
          let plan = providers.first(where: { $0.id == "opencode-go" }) else { return nil }
    return tokenLayers(plan).first { $0.basis == "session_logs" && ($0.totalTokens ?? 0) > 0 }
}

// A path as it is shown: home as ~.
func homeAbbreviated(_ path: String) -> String {
    let home = FileManager.default.homeDirectoryForCurrentUser.path
    return path.hasPrefix(home + "/") ? "~" + path.dropFirst(home.count) : path
}

// A configured executable is not evidence about an account's login.
enum SourceRecovery: Equatable {
    case signIn, setUp, checkAgain

    init(_ state: String, _ kind: String?, cli: Bool) {
        switch state {
        case "auth_error": self = cli ? .signIn : .setUp
        case "needs_configuration": self = kind == "local_cache" ? .checkAgain : .setUp
        default: self = .checkAgain
        }
    }
}

// The same for the account a card shows. An extra one keeps its sign-in in a
// folder of its own; without that folder the command would sign in the default
// account instead, so there is none.
func signInCommand(card id: String, status: SourceStatus?, choices: DesktopChoices) -> (command: String, then: String?)? {
    let source = accountBaseID(id)
    let key = String(id.dropFirst(source.count + 2))
    // Fable is read through Claude's sign-in. "local" is the default account
    // while the source is also read from another computer.
    if source == "claude-fable" || key == "remote" { return nil }
    if key.isEmpty || key == "local" { return signInCommand(source, status) }
    guard let account = choices.sources[source]?.accounts.first(where: { $0.key == key }) else { return nil }
    let folders = ["USAGE_HUB_CLAUDE_SIGNIN_DIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "GROK_HOME"].compactMap { name in
        account.values[name].flatMap { $0.isEmpty ? nil : SourceStatus.Field(key: name, set: true, from: "app", value: $0) }
    }
    guard !folders.isEmpty else { return nil }
    let own = SourceStatus(id: source, mode: "on", fields: folders + [status?.executable].compactMap { $0 }, version: nil)
    return signInCommand(source, own)
}

// The command that signs a command line in, and what to do once it runs.
func signInCommand(_ id: String, _ status: SourceStatus?) -> (command: String, then: String?)? {
    let binary = status?.executable?.value
    switch id {
    case "claude", "claude-fable":
        let folder = status?.value("USAGE_HUB_CLAUDE_SIGNIN_DIR") ?? status?.value("CLAUDE_CONFIG_DIR")
        let prefix = folder.map { "CLAUDE_CONFIG_DIR=\(shellPath($0)) " } ?? ""
        return (prefix + shellPath(binary ?? "claude"), tr("Then type /login and follow it."))
    case "codex":
        let prefix = status?.value("CODEX_HOME").map { "CODEX_HOME=\(shellPath($0)) " } ?? ""
        return (prefix + shellPath(binary ?? "codex") + " login", nil)
    case "grok":
        let prefix = status?.value("GROK_HOME").map { "GROK_HOME=\(shellPath($0)) " } ?? ""
        return (prefix + shellPath(binary ?? "grok"), tr("Then follow its sign-in prompts."))
    case "antigravity":
        return (shellPath(binary ?? "agy"), tr("Then follow its sign-in prompts."))
    default:
        return nil
    }
}

// The collector labels a balance in English, so the app uses a word of its own.
func namedBalance(_ balance: UsageBalance) -> String {
    let amount = formatBalance(balance)
    return balance.unit.uppercased() == "CREDITS" ? tr("%@ credits", amount) : tr("balance %@", amount)
}

// The page itself. Three groups by how a source is read: through its own command
// line, with an API key, or by hand.
struct SourcesPage: View {
    @ObservedObject var store: UsageStore
    @ObservedObject private var model = SourcesModel.shared
    @ObservedObject private var preferences = DesktopPreferences.shared
    @State private var expanded: String?
    @State private var editing: SourceSetup?
    // The source that is getting one more account.
    @State private var adding: SourceSetup?
    // The card of the account whose sign-in steps are open.
    @State private var signingIn: String?
    // Switched off since the page was opened. They keep their line until it is
    // closed, so that the same switch turns them on again.
    @State private var switchedOff: Set<String> = []
    @State private var width: CGFloat = 0
    private var narrow: Bool { width > 0 && width < 560 }
    @AppStorage(GlassTint.preferenceKey) private var glassTint = GlassTint.standard
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @AppStorage(KeptOrder.cardsKey) private var cardOrder = ""

    // In the order of the cards; a source drawn on another's card follows it.
    private func inCardOrder(_ sources: [SourceSetup]) -> [SourceSetup] {
        let order = KeptOrder.decode(cardOrder)
        func rank(_ id: String) -> Double {
            let owner = store.providers.first { $0.id == id }?.mergedInto
            let index = order.firstIndex(of: owner ?? id).map(Double.init) ?? Double(order.count)
            return index + (owner == nil ? 0 : 0.5)
        }
        return sources.enumerated().sorted {
            rank($0.element.id) != rank($1.element.id) ? rank($0.element.id) < rank($1.element.id) : $0.offset < $1.offset
        }.map(\.element)
    }

    private var commandLines: [SourceSetup] { inCardOrder(preferences.catalog.filter { $0.fields.contains { $0.kind == "executable" } }) }
    private var keyed: [SourceSetup] {
        inCardOrder(preferences.catalog.filter { source in
            source.fields.contains { $0.kind == "secret" } && !source.fields.contains { $0.kind == "executable" }
        })
    }
    private var logSources: [SourceSetup] {
        inCardOrder(preferences.catalog.filter { !$0.fields.isEmpty && $0.fields.allSatisfy { $0.kind == "directory" } })
    }
    private var manual: [SourceSetup] { preferences.catalog.filter { $0.fields.contains { $0.kind == "snapshot" } } }

    // An adapter in the catalog or an empty database can exist on a Mac
    // that has never used that tool. The log picker and Sources share evidence.
    static func isInUse(_ source: SourceSetup, choice: ConnectionChoice?, status: SourceStatus?,
                        logs: Set<String>, hasReading: Bool, justSwitchedOff: Bool = false) -> Bool {
        if justSwitchedOff { return true }
        guard choice?.mode != "off", status?.mode != "off" || choice?.mode == "on" else { return false }
        if let choice, choice.mode == "on" || !choice.accounts.isEmpty || choice.method != "default" ||
            choice.values.values.contains(where: { !$0.isEmpty }) { return true }
        if hasReading || logs.contains(source.id == "opencode-local" ? "opencode" : source.id) { return true }
        if source.id == "claude-fable" || source.fields.allSatisfy({ $0.kind == "directory" }) { return false }
        return status?.fields.contains(where: { $0.set }) == true
    }

    private func inUse(_ source: SourceSetup) -> Bool {
        if source.id == "muse", mode(source.id) != "off",
           preferences.choices.shortcuts["muse"] == true ||
            NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.meta.endo") != nil { return true }
        let logsOnly = source.fields.allSatisfy { $0.kind == "directory" }
        let hasReading = store.providers.contains {
            accountBaseID($0.id) == source.id && (logsOnly ? $0.state == "ready" : $0.state != "needs_configuration")
        }
        return !blockedByClaude(source.id) && Self.isInUse(source, choice: preferences.choices.sources[source.id],
            status: model.statuses[source.id], logs: model.localLogs, hasReading: hasReading,
            justSwitchedOff: switchedOff.contains(source.id))
    }

    // Fable is read with Claude's account query, so it can't be on without it.
    private func blockedByClaude(_ id: String) -> Bool {
        guard id == "claude-fable", let claude = preferences.choices.sources["claude"] else { return false }
        return claude.mode == "off" || ["passive", "hybrid"].contains(claude.method)
    }

    // What the switch shows: the choice made here, else what the collector does on
    // its own.
    private func mode(_ id: String) -> String {
        if blockedByClaude(id) { return "off" }
        return preferences.choices.sources[id]?.mode ?? model.statuses[id]?.mode ?? "auto"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            collector
            Text(tr("Provider keys stay in your private settings. Cloud sign-in is optional. Manage live queries in Sync & Privacy."))
                .font(.system(size: 11)).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.bottom, 4)
            sourceGroup(commandLines, tr("Official command lines"), tr("Version checks require provider queries."))
            sourceGroup(logSources, tr("Local session logs"), tr("Token counts only"))
            sourceGroup(keyed, tr("API keys"), tr("Read with a key. OpenCode Go can also use OpenCode's own sign-in."))
            manualGroup
            let idle = preferences.catalog.filter { !inUse($0) }
            let further = commandLines.filter { NewAccount.isPossible($0.id) && inUse($0) }
            if !idle.isEmpty || !further.isEmpty {
                Menu {
                    if !further.isEmpty {
                        Section(tr("Another account")) {
                            ForEach(further) { source in Button(source.title) { adding = source } }
                        }
                    }
                    ForEach(idle) { source in
                        Button(source.title) { editing = source }
                            .disabled(blockedByClaude(source.id))
                    }
                } label: {
                    Label(tr("Add source"), systemImage: "plus")
                }
                .fixedSize()
            }
            if let issue = preferences.issue { SettingsIssue(issue) }
        }
        .onGeometryChange(for: CGFloat.self, of: \.size.width) { width = $0 }
        .task { await model.check() }
        .onChange(of: store.requestedSignIn, initial: true) {
            guard let card = store.requestedSignIn else { return }
            store.requestedSignIn = nil
            // The page has to be in place for the steps to point at its line,
            // and an app started by the click has no readings yet. Which folder
            // and program the command names comes with the statuses; an older
            // collector has none to wait for.
            Task {
                for _ in 0..<150 where store.providers.isEmpty { try? await Task.sleep(for: .milliseconds(200)) }
                for _ in 0..<40 where model.statuses.isEmpty { try? await Task.sleep(for: .milliseconds(200)) }
                try? await Task.sleep(for: .milliseconds(400))
                // Signed in again since, there is nothing to point at.
                guard store.providers.first(where: { $0.id == card })?.state == "auth_error" else { return }
                expanded = nil
                signingIn = card
            }
        }
        .sheet(item: $editing) { source in
            SourceEditor(source: source, choices: keyed.contains(where: { $0.id == source.id })
                         ? keyed.filter { !inUse($0) || $0.id == source.id } : [source],
                         status: model.statuses, store: store, preferences: preferences) {
                Task { await model.check() }
            }
        }
        .sheet(item: $adding) { source in
            AddAccountSheet(source: source, status: model.statuses[source.id], store: store, preferences: preferences) {
                Task { await model.check() }
            }
        }
    }

    @ViewBuilder private func sourceGroup(_ sources: [SourceSetup], _ title: String, _ note: String) -> some View {
        let shown = sources.filter(inUse)
        if !shown.isEmpty {
            group(title, note)
            plate { lines(shown) }
        }
    }

    @ViewBuilder private var manualGroup: some View {
        let gemini = preferences.choices.shortcuts["gemini"] == true ||
            NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.google.GeminiMacOS") != nil
        let muse = manual.first { $0.id == "muse" && inUse($0) }
        let other = manual.filter { $0.id != "muse" && inUse($0) }
        if gemini || muse != nil || !other.isEmpty {
            group(tr("Checked by hand"), tr("No way to read these automatically; open them from here instead."))
            plate {
                if gemini {
                    shortcut("gemini", tr("Gemini app"), "com.google.GeminiMacOS",
                             note: tr("Its allowance shows only on gemini.google.com."))
                }
                if let muse {
                    if gemini { Divider().opacity(0.5) }
                    line(muse, displayTitle: "Muse", appBundleID: "com.meta.endo",
                         idleNote: tr("No readable usage; you can keep a snapshot by hand."))
                }
                if !other.isEmpty {
                    if gemini || muse != nil { Divider().opacity(0.5) }
                    lines(other)
                }
            }
        }
    }

    // MARK: - The collector

    private var collector: some View {
        let health = CollectorHealth(store: store)
        // Stopped, it reads nothing until it is switched on again.
        let details = [
            model.collectorVersion.map {
                collectorVersionLine($0, app: Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String)
            },
            health.stopped ? nil : store.lastUpdated.map { tr("round done at %@", $0.formatted(.dateTime.hour().minute().locale(AppLanguage.current.locale))) },
            health.stopped ? nil : tr("every 60 seconds"),
            tr("31 days of raw history, then hourly"),
            store.historyDays.map { tr("Retention limit: %d days", $0) },
        ].compactMap { $0 }
        return HStack(spacing: 10) {
            Circle().fill(health.color).frame(width: 8, height: 8)
            VStack(alignment: .leading, spacing: 2) {
                Text(health.long)
                    .font(.system(size: 13, weight: .semibold)).lineLimit(2)
                Text(details.joined(separator: " · ")).font(.system(size: 11)).foregroundStyle(.secondary)
            }
            Spacer(minLength: 8)
            if health.stopped {
                Button(tr("Resume")) { store.setCollecting(true) }
                    .buttonStyle(.borderedProminent)
                    .help(tr("Resume collecting usage data."))
            } else {
                Button(tr("Refresh")) {
                    if store.collectorNotAnswering {
                        store.setCollecting(true)
                    } else {
                        Task {
                            await store.refresh(collect: true)
                            await model.check()
                        }
                    }
                }
                .disabled(store.isRefreshing || model.checking)
                Button(tr("Pause")) { store.setCollecting(false) }
                    .help(tr("Pause collecting; cards keep their last reading."))
            }
            Button {
                NSWorkspace.shared.open(collectorLogURL)
            } label: {
                Image(systemName: "doc.text").frame(width: 22, height: 20).contentShape(Rectangle())
            }
            .buttonStyle(.borderless)
            .help(tr("Open the collector log"))
            .accessibilityLabel(tr("Open the collector log"))
        }
        .controlSize(.small)
        .padding(14)
        .background(GlassCardBackground(tint: glassTint))
        .overlay(GlassSheen())
    }

    // MARK: - Lines

    private func group(_ title: String, _ note: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Text(title).font(.system(size: 12, weight: .semibold))
            Text(note).font(.system(size: 11)).foregroundStyle(.secondary).lineLimit(1).help(note)
        }
        .padding(.top, 6)
    }

    private func plate<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 0) { content() }
            .padding(.horizontal, 14)
            .padding(.vertical, 6)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(GlassCardBackground(tint: glassTint))
            .overlay(GlassSheen())
    }

    @ViewBuilder private func lines(_ sources: [SourceSetup]) -> some View {
        ForEach(Array(sources.enumerated()), id: \.element.id) { offset, source in
            if offset > 0 { Divider().opacity(0.5) }
            line(source)
        }
    }

    // One source's state in a line: the light, the words, and the one thing that
    // would fix it, if anything would.
    private struct Condition {
        var color: Color
        var text: String
        var attention = false
        var fix: Fix?
        // The card `fix` is for, when it is not the default account's.
        var card: String?
        // How long ago it was read, for a source that is working.
        var freshness: String?
    }

    private typealias Fix = SourceRecovery

    // How the source is doing, going by all of its accounts on this Mac. An
    // extra account that needs attention is named, and signed in with its own
    // command; one without a folder of its own can only be checked again.
    private func condition(_ source: SourceSetup) -> Condition {
        let own = condition(source, provider(source))
        guard mode(source.id) != "off" else { return own }
        let extra = store.providers.filter { $0.accountNumber != nil && $0.id != source.id && accountBaseID($0.id) == source.id }
        // The account whose sign-in is asked for comes before the default one.
        if let asked = extra.first(where: { $0.id == signingIn }), let state = trouble(source, asked) { return state }
        return own.attention ? own : extra.lazy.compactMap { trouble(source, $0) }.first ?? own
    }

    private func trouble(_ source: SourceSetup, _ account: UsageProvider) -> Condition? {
        var state = condition(source, account)
        guard state.attention else { return nil }
        state.text = (account.accountAlias ?? "#\(account.accountNumber ?? 0)") + ": " + state.text
        let canSignIn = signInCommand(card: account.id, status: model.statuses[source.id], choices: preferences.choices) != nil
        state.fix = state.fix == .signIn && canSignIn ? .signIn : .checkAgain
        state.card = account.id
        return state
    }

    private func provider(_ source: SourceSetup) -> UsageProvider? {
        store.providers.first { $0.id == source.id || $0.id == source.id + "--local" }
    }

    // The same for one account, from its reading or the lack of one.
    private func condition(_ source: SourceSetup, _ provider: UsageProvider?) -> Condition {
        if mode(source.id) == "off" { return Condition(color: Color.secondary.opacity(0.4), text: tr("Off")) }
        let isCommandLine = source.fields.contains { $0.kind == "executable" } && preferences.choices.sources[source.id]?.method != "passive"
        guard let provider else {
            if store.lastUpdated == nil {
                return Condition(color: .secondary, text: tr(store.collectionStopped ? "Collection stopped" : "Waiting for the collector"))
            }
            if source.id == "opencode-local", let moved = openCodeTokensAllOnGo(store.providers) {
                // What could not be read may be other use.
                if let note = moved.coverageNote {
                    return Condition(color: .orange, text: trCollectorMessage(note), attention: true, fix: .checkAgain)
                }
                return Condition(color: .green, text: tr("Recent tokens are all on the OpenCode Go card"))
            }
            return Condition(color: Color.secondary.opacity(0.4), text: tr("Not set up"), fix: .setUp)
        }
        let message = provider.message.map(trCollectorMessage)
        switch provider.state {
        case "ready":
            let read = provider.updatedDate.map { freshnessText($0) }
            if provider.needsAttention {
                return Condition(color: .orange, text: tr("Stale · read %@", provider.updatedDate.map(shortDateTime) ?? "—"),
                                 attention: true, fix: .checkAgain)
            }
            let what = provider.balance.map(namedBalance) ?? provider.plan
            return Condition(color: .green, text: ([tr("Working")] + [what].compactMap { $0 }).joined(separator: " · "), freshness: read)
        case "waiting":
            return Condition(color: .secondary, text: provider.awaitedText)
        case "auth_error":
            return Condition(color: .red, text: message ?? tr("Sign-in required"), attention: true,
                             fix: SourceRecovery(provider.state, provider.sourceKind, cli: isCommandLine))
        case "needs_configuration":
            let fix = SourceRecovery(provider.state, provider.sourceKind, cli: isCommandLine)
            let waiting = fix == .checkAgain
            return Condition(color: waiting ? .secondary : .orange,
                             text: message ?? tr(waiting ? "Waiting for snapshot" : "Needs setup"),
                             attention: true, fix: fix)
        default:
            return Condition(color: .red, text: message ?? tr("Connection error"), attention: true, fix: .checkAgain)
        }
    }

    // A source's line, and its details underneath once opened.
    private func line(
        _ source: SourceSetup,
        displayTitle: String? = nil,
        appBundleID: String? = nil,
        idleNote: String? = nil
    ) -> some View {
        let provider = provider(source)
        let status = model.statuses[source.id]
        let isOpen = expanded == source.id
        let title = displayTitle ?? source.title
        let appURL = appBundleID.flatMap { NSWorkspace.shared.urlForApplication(withBundleIdentifier: $0) }
        let state = model.checking && status == nil
            ? Condition(color: .secondary, text: tr("Checking…"))
            : condition(source)
        let statusText = (state.fix == .setUp ? idleNote : nil) ?? state.text
        return VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 9) {
                Circle().fill(state.color).frame(width: 7, height: 7)
                if let appURL {
                    Image(nsImage: NSWorkspace.shared.icon(forFile: appURL.path))
                        .resizable().scaledToFit()
                        .frame(width: 20, height: 20)
                } else {
                    ProviderLogo(id: source.id, name: title, shortName: String(source.name.prefix(1)),
                                 accent: provider?.accent ?? "#8E8E93", size: 20)
                }
                Text(title).font(.system(size: 13, weight: .medium)).lineLimit(1).fixedSize()
                // How fresh the reading is goes first when the line is short of
                // room; half of it says nothing.
                ViewThatFits(in: .horizontal) {
                    if let freshness = state.freshness { Text(statusText + " · " + freshness).lineLimit(1) }
                    Text(statusText).lineLimit(1).truncationMode(.tail)
                }
                .font(.system(size: 11)).foregroundStyle(state.attention ? warningText : Color.secondary)
                .help(([statusText] + [state.freshness].compactMap { $0 }).joined(separator: " · "))
                let update = mode(source.id) == "off" ? nil : status?.update
                if let update, narrow {
                    UpdateButton(update: update, compact: true)
                } else if let update {
                    HStack(spacing: 5) {
                        Text(update.installed).foregroundStyle(.secondary)
                        Image(systemName: "arrow.forward").font(.system(size: 8, weight: .semibold)).foregroundStyle(.secondary)
                        Text(update.latest)
                    }
                    .font(.system(size: 10.5, design: .monospaced)).lineLimit(1).fixedSize()
                    .help(update.summary)
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(update.summary)
                } else if let version = status?.version, mode(source.id) != "off" {
                    Text(version).font(.system(size: 10.5, design: .monospaced)).monospacedDigit().foregroundStyle(.secondary).lineLimit(1).fixedSize()
                }
                Spacer(minLength: 6)
                if let update, !narrow { UpdateButton(update: update) }
                fixButton(state, source: source, status: status)
                if !source.fields.isEmpty, state.fix != .setUp {
                    Button(tr("Edit…")) { editing = source }.controlSize(.small)
                }
                Toggle(title, isOn: Binding(get: { mode(source.id) != "off" }, set: { turn(source.id, on: $0) }))
                    .toggleStyle(.switch).controlSize(.mini).labelsHidden()
                    .disabled(blockedByClaude(source.id))
                    .help(blockedByClaude(source.id) ? tr("Fable is read with Claude’s account query, so it stops when that does.") : tr("Collect and show %@", title))
                Button {
                    withAnimation(reduceMotion ? nil : .easeOut(duration: 0.15)) { expanded = isOpen ? nil : source.id }
                } label: {
                    Image(systemName: "chevron.down")
                        .font(.system(size: 10, weight: .semibold))
                        .rotationEffect(.degrees(isOpen ? 180 : 0))
                        .frame(width: 20, height: 20).contentShape(Rectangle())
                }
                .buttonStyle(.borderless)
                .foregroundStyle(.secondary)
                .accessibilityLabel(tr(isOpen ? "Hide details" : "Show details"))
            }
            .frame(minHeight: 36)
            if source.id == "claude" { claudeLines }
            if isOpen { details(source, provider: provider, status: status) }
        }
    }

    // One for each Claude account of this Mac, by name once there are several.
    // With Claude switched off there is still the way back.
    @ViewBuilder private var claudeLines: some View {
        ForEach(model.claudeLines.filter { mode("claude") != "off" || $0.value.isOn }.sorted { $0.key < $1.key }, id: \.key) { card, line in
            let name = model.claudeLines.count > 1 ? store.providers.first { $0.claudeLineCard == card }?.nameBesideMark : nil
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text([name, line.summary].compactMap { $0 }.joined(separator: " · "))
                    .font(.system(size: 11)).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 6)
                KeepCurrent(card: card, line: line)
            }
            .padding(.leading, 45)
            .padding(.bottom, 8)
        }
    }

    @ViewBuilder private func fixButton(_ state: Condition, source: SourceSetup, status: SourceStatus?) -> some View {
        switch state.fix {
        case .signIn:
            signInButton(source, card: state.card, status: status, title: tr("Sign in…"))
        case .setUp:
            Button(tr("Set up…")) { editing = source }.controlSize(.small)
        case .checkAgain:
            Button(tr("Check again")) { Task { await store.refresh(collect: true); await model.check() } }
                .controlSize(.small)
        case nil:
            EmptyView()
        }
    }

    // The steps are those of the account asked for: a notification can be about
    // another one than the button is.
    private func signInButton(_ source: SourceSetup, card: String? = nil, status: SourceStatus?, title: String) -> some View {
        Button(title) { signingIn = card ?? source.id }
            .controlSize(.small)
            .popover(isPresented: Binding(get: { signingIn.map(accountBaseID) == source.id }, set: { if !$0 { signingIn = nil } }), arrowEdge: .bottom) {
                let account = store.providers.first { $0.id == signingIn }
                if let steps = signingIn == source.id ? signInCommand(source.id, status)
                    : signingIn.flatMap({ signInCommand(card: $0, status: status, choices: preferences.choices) }) {
                    SignInSteps(name: source.title, account: account?.accountNumber == nil ? nil : account?.name,
                                command: steps.command, then: steps.then) {
                        signingIn = nil
                        Task { await store.refresh(collect: true); await model.check() }
                    }
                }
            }
    }

    // Paths, version and recent changes. A secret only ever says whether it is saved.
    private func details(_ source: SourceSetup, provider: UsageProvider?, status: SourceStatus?) -> some View {
        let rows: [(String, String)] = source.fields.compactMap { field in
            guard let reported = status?.fields.first(where: { $0.key == field.key }) else { return nil }
            let place = reported.from == "app" ? tr("set in this app") : reported.from == "env" ? tr("from ~/.usage-hub/env")
                : reported.from == "auto" ? tr("found on this Mac") : nil
            switch field.kind {
            case "secret", "text":
                return (tr(field.label), reported.set ? [tr("Saved"), place].compactMap { $0 }.joined(separator: " · ") : tr("Not set"))
            case "toggle":
                return nil
            default:
                guard let value = reported.value else { return nil }
                return (tr(field.label), homeAbbreviated(value) + (place.map { " (\($0))" } ?? ""))
            }
        }
        + (status?.version.map { [(tr("Version"), $0)] } ?? [])
        + (provider?.source.map { [(tr("Read through"), trCollectorMessage($0))] } ?? [])
        let events = model.events[source.id] ?? []
        return VStack(alignment: .leading, spacing: 9) {
            if !rows.isEmpty {
                Grid(alignment: .leading, horizontalSpacing: 12, verticalSpacing: 4) {
                    ForEach(Array(rows.enumerated()), id: \.offset) { _, row in
                        let (label, value) = row
                        GridRow {
                            Text(label).foregroundStyle(.secondary)
                            Text(value).textSelection(.enabled).lineLimit(2)
                        }
                    }
                }
                .font(.system(size: 11))
            } else if model.unreported {
                Text(tr("The collector did not say which files it reads. Choose Check Again once it is running."))
                    .font(.system(size: 11)).foregroundStyle(.secondary)
            }
            if source.id == "muse" {
                let museApp = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.meta.endo")
                HStack(spacing: 8) {
                    Text(museApp == nil ? tr("%@ (not installed)", tr("Show Muse shortcut in menu bar")) : tr("Show Muse shortcut in menu bar"))
                        .font(.system(size: 11))
                        .foregroundStyle(.secondary)
                    Spacer(minLength: 6)
                    Toggle(tr("Show Muse shortcut in menu bar"), isOn: Binding(
                        get: { preferences.choices.shortcuts["muse"] == true },
                        set: { enabled in if preferences.save({ $0.shortcuts["muse"] = enabled }) { Task { await store.applyConnections() } } }
                    ))
                    .toggleStyle(.switch).controlSize(.mini).labelsHidden()
                    .disabled(museApp == nil && preferences.choices.shortcuts["muse"] != true)
                    .help(tr("Show a button that opens %@ under the cards in the menu bar panel", "Muse"))
                }
            }
            accounts(source, status: status)
            HStack(spacing: 8) {
                if signInCommand(source.id, status) != nil, preferences.choices.sources[source.id]?.method != "passive", !blockedByClaude(source.id) {
                    signInButton(source, status: status, title: tr("How to sign in…"))
                }
                if NewAccount.isPossible(source.id) {
                    Button(tr("Add account…")) { adding = source }
                }
                Button(tr("Check again")) { Task { await store.refresh(collect: true); await model.check() } }
            }
            .controlSize(.small)
            Text(tr("Recent changes")).font(.system(size: 11, weight: .semibold)).padding(.top, 2)
            if events.isEmpty {
                Text(tr("Nothing logged yet")).font(.system(size: 11)).foregroundStyle(.secondary)
            }
            ForEach(events.reversed()) { event in
                HStack(alignment: .firstTextBaseline, spacing: 7) {
                    Text(event.date.formatted(.dateTime.month(.twoDigits).day(.twoDigits).hour().minute().locale(AppLanguage.current.locale)))
                        .monospacedDigit().foregroundStyle(.secondary)
                    Circle().fill(event.state == "ready" ? Color.green
                        : event.state == "error" || event.state == "auth_error" ? Color.red : Color.orange)
                        .frame(width: 6, height: 6)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(eventSummary(event))
                        if let note = event.note { Text(trCollectorMessage(note)).foregroundStyle(.secondary).lineLimit(2) }
                    }
                }
                .font(.system(size: 11))
            }
        }
        .padding(.leading, 36)
        .padding(.bottom, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    // The further accounts written in the settings. One that the collector
    // found by itself is not among them and has nothing here to take away.
    @ViewBuilder private func accounts(_ source: SourceSetup, status: SourceStatus?) -> some View {
        let list = preferences.choices.sources[source.id]?.accounts ?? []
        if NewAccount.isPossible(source.id), !list.isEmpty {
            Text(tr("Other accounts")).font(.system(size: 11, weight: .semibold)).padding(.top, 2)
            ForEach(list, id: \.key) { account in
                let card = store.providers.first { $0.id == source.id + "--" + account.key }
                let name = card?.name ?? (account.alias.isEmpty ? source.title : source.title + " · " + account.alias)
                HStack(spacing: 8) {
                    Text(name).lineLimit(1)
                    Text(NewAccount.folders[source.id].flatMap { account.values[$0.key] }.map(homeAbbreviated) ?? "")
                        .foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
                    Spacer(minLength: 6)
                    Button(tr("Remove")) { remove(account.key, from: source.id) }
                        .controlSize(.small)
                        .help(tr("Stops reading this account. Its folder, sign-in and history stay on this Mac."))
                        .accessibilityLabel(tr("Remove") + " " + name)
                }
                .font(.system(size: 11))
            }
        }
    }

    private func remove(_ key: String, from id: String) {
        let saved = preferences.save { $0.sources[id]?.accounts.removeAll { $0.key == key } }
        if saved { Task { await store.applyConnections(); await model.check() } }
    }

    private func eventSummary(_ event: SourceEvent) -> String {
        let state: String
        switch event.state {
        case "ready": state = event.reading ? tr("Working") : tr("Working, no reading")
        case "needs_configuration": state = tr("Needs setup")
        case "auth_error": state = tr("Sign-in required")
        default: state = tr("Connection error")
        }
        let head = event.started ? tr("Collector started: %@", state) : state
        return "\(head) · \(tr("via %@", trCollectorMessage(event.via)))"
    }

    // Off stops collecting a source and hides it; on goes back to the
    // values saved for it, or to the collector's own configuration.
    private func turn(_ id: String, on: Bool) {
        let saved = preferences.save { choices in
            var choice = choices.sources[id] ?? ConnectionChoice()
            choice.mode = on ? (choice.method != "default" || choice.values.values.contains { !$0.isEmpty } ? "on" : "auto") : "off"
            choices.sources[id] = choice
        }
        if saved, !on { switchedOff.insert(id) }
        if saved { Task { await store.applyConnections(); await model.check() } }
    }

    // An app that can only be opened, not read. The switch puts a button for it in
    // the menu bar panel.
    private func shortcut(_ key: String, _ title: String, _ bundle: String, note: String) -> some View {
        let app = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundle)
        return HStack(spacing: 9) {
            Group {
                if let app {
                    Image(nsImage: NSWorkspace.shared.icon(forFile: app.path)).resizable().scaledToFit()
                } else {
                    Image(systemName: "app.dashed").foregroundStyle(.secondary)
                }
            }
            .frame(width: 20, height: 20)
            .padding(.leading, 16)
            Text(app == nil ? tr("%@ (not installed)", title) : title).font(.system(size: 13, weight: .medium)).fixedSize()
            Text(note).font(.system(size: 11)).foregroundStyle(.secondary).lineLimit(1).help(note)
            Spacer(minLength: 6)
            Text(tr("Shortcut")).font(.system(size: 11)).foregroundStyle(.secondary)
            Toggle(tr("Shortcut"), isOn: Binding(
                get: { preferences.choices.shortcuts[key] == true },
                set: { enabled in if preferences.save({ $0.shortcuts[key] = enabled }) { Task { await store.applyConnections() } } }
            ))
            .toggleStyle(.switch).controlSize(.mini).labelsHidden()
            .disabled(app == nil && preferences.choices.shortcuts[key] != true)
            .help(tr("Show a button that opens %@ under the cards in the menu bar panel", title))
            Color.clear.frame(width: 20, height: 1)
        }
        .frame(minHeight: 36)
    }
}

// How to sign a command line in, for the user to run in Terminal.
struct SignInSteps: View {
    let name: String
    // The account's name, when `name` is one of several of this tool.
    var account: String?
    let command: String
    let then: String?
    let checkAgain: () -> Void

    var body: some View {
        TerminalSteps(
            title: tr("Sign in to %@ in Terminal", account ?? name),
            explanation: tr("You sign in with %@ itself, not with this app. Run this, then come back and choose Check Again.", name),
            command: command, then: then, checkAgain: checkAgain
        )
    }
}

// A command for the user to run in Terminal, and what to do before and after.
struct TerminalSteps: View {
    let title: String
    let explanation: String
    let command: String
    var then: String?
    let checkAgain: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            Text(title).font(.system(size: 13, weight: .semibold))
            Text(explanation)
                .font(.system(size: 11)).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            CommandBox(command: command, then: then) {
                Spacer()
                Button(tr("Check again"), action: checkAgain).keyboardShortcut(.defaultAction)
            }
        }
        .padding(14)
        .frame(width: 400)
    }
}

// The command itself, with the two buttons that bring it to Terminal.
struct CommandBox<Trailing: View>: View {
    let command: String
    let then: String?
    @ViewBuilder let trailing: Trailing
    @State private var copied = false

    var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            Text(command)
                .font(.system(size: 11.5, design: .monospaced))
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
                .padding(9)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Color.primary.opacity(0.07), in: RoundedRectangle(cornerRadius: 6))
                .environment(\.layoutDirection, .leftToRight)
            if let then { Text(then).font(.system(size: 11)) }
            HStack(spacing: 8) {
                Button(copied ? tr("Copied") : tr("Copy command")) {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(command, forType: .string)
                    copied = true
                }
                Button(tr("Open Terminal")) {
                    NSWorkspace.shared.openApplication(
                        at: URL(fileURLWithPath: "/System/Applications/Utilities/Terminal.app"),
                        configuration: NSWorkspace.OpenConfiguration()
                    )
                }
                trailing
            }
            .controlSize(.small)
        }
        .onChange(of: command) { copied = false }
    }
}

// Sets up one source's fields and overrides. On/Off collection is controlled
// directly by the row's switch on the Sources page; quota collection strategy
// lives inside a collapsed Advanced disclosure with a human-readable dropdown.
struct SourceEditor: View {
    private enum QuotaMethod: String, CaseIterable, Identifiable {
        case `default`, passive, hybrid, active
        var id: String { rawValue }
        var title: String {
            switch self {
            case .default: return tr("Automatic (recommended)")
            case .passive: return tr("Local files only (passive)")
            case .hybrid: return tr("Local first, query if stale (hybrid)")
            case .active: return tr("Always query account (active)")
            }
        }
    }

    let choices: [SourceSetup]
    let status: [String: SourceStatus]
    @ObservedObject var store: UsageStore
    @ObservedObject var preferences: DesktopPreferences
    let saved: () -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var sourceID: String
    @State private var draft: ConnectionChoice
    @State private var result: String?
    @State private var working = false
    @State private var showAdvanced = false

    init(source: SourceSetup, choices: [SourceSetup], status: [String: SourceStatus], store: UsageStore,
         preferences: DesktopPreferences, saved: @escaping () -> Void) {
        self.choices = choices.isEmpty ? [source] : choices
        self.status = status
        self.store = store
        self.preferences = preferences
        self.saved = saved
        _sourceID = State(initialValue: source.id)
        _draft = State(initialValue: preferences.choices.sources[source.id] ?? ConnectionChoice())
    }

    private var source: SourceSetup? { preferences.catalog.first { $0.id == sourceID } }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if let source {
                Text(source.id == "muse" ? "Muse" : source.title).font(.headline)
                if choices.count > 1 {
                    Picker(tr("Source"), selection: $sourceID) {
                        ForEach(choices) { Text($0.title).tag($0.id) }
                    }
                    .onChange(of: sourceID) {
                        draft = preferences.choices.sources[sourceID] ?? ConnectionChoice()
                        result = nil
                    }
                }
                ScrollView {
                    VStack(alignment: .leading, spacing: 12) {
                        Text(tr(source.help)).font(.caption).foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                        ForEach(source.fields.filter(showField)) { field in fieldView(field) }
                        if ["antigravity", "codex", "grok", "kimi"].contains(source.id) {
                            Toggle(tr("Separate local and remote accounts"), isOn: $draft.separateAccounts)
                            if draft.separateAccounts {
                                HStack {
                                    TextField(tr("Local alias"), text: $draft.localAlias)
                                    TextField(tr("Remote alias"), text: $draft.remoteAlias)
                                }
                                Text(tr("Uses an existing remote snapshot. Both cards stay on this Mac."))
                                    .font(.caption).foregroundStyle(.secondary)
                            }
                        }
                        if source.supportsMethods {
                            Divider().opacity(0.45)
                            DisclosureGroup(isExpanded: $showAdvanced) {
                                VStack(alignment: .leading, spacing: 8) {
                                    HStack(spacing: 12) {
                                        Text(tr("Quota reading method"))
                                            .font(.system(size: 12))
                                        Spacer(minLength: 8)
                                        SettingsPullDownMenu(
                                            options: QuotaMethod.allCases,
                                            selection: Binding(
                                                get: { QuotaMethod(rawValue: draft.method) ?? .default },
                                                set: { draft.method = $0.rawValue }
                                            ),
                                            title: \.title,
                                            accessibilityLabel: tr("Quota reading method")
                                        )
                                    }
                                    Text(methodHelp(source))
                                        .font(.caption).foregroundStyle(.secondary)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                                .padding(.top, 2)
                            } label: {
                                Text(tr("Advanced"))
                                    .font(.system(size: 12, weight: .semibold))
                                    .foregroundStyle(.secondary)
                            }
                            .disclosureGroupStyle(WholeLineDisclosure())
                        }
                        if draft.method != "passive" {
                            Text(tr("API keys are stored only in the owner-readable local settings file. Leave an override empty to use the collector’s existing configuration."))
                                .font(.caption2).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.trailing, 6)
                }
                .onChange(of: draft.method) { result = nil }
                .onChange(of: draft.values) { result = nil }
                .onChange(of: draft.separateAccounts) { result = nil }
                .disabled(working)
                Spacer(minLength: 0)
                HStack {
                    if let result { Text(result).font(.caption).lineLimit(2) }
                    Spacer()
                    Button(tr("Cancel")) { dismiss() }.keyboardShortcut(.cancelAction)
                    Button(result == nil ? tr("Save and check") : tr("Done")) {
                        if result != nil { dismiss(); return }
                        save(source)
                    }
                    .keyboardShortcut(.defaultAction)
                    .disabled(working)
                }
            }
        }
        .padding(18)
        .frame(width: 500, height: 470)
    }

    // Only the fields the chosen method uses.
    private func showField(_ field: SourceField) -> Bool {
        guard source?.supportsMethods == true else { return true }
        switch draft.method {
        case "passive": return field.key == "CODEX_HOME" || field.key.hasSuffix("_QUOTA_FILE")
        case "active": return !field.key.hasSuffix("_QUOTA_FILE")
        case "default": return sourceID == "claude" || !field.key.hasSuffix("_QUOTA_FILE")
        default: return true
        }
    }

    // Says which local file a passive read goes by, and what each method means.
    private func methodHelp(_ source: SourceSetup) -> String {
        let local: String
        switch source.id {
        case "codex": local = "Codex · token_count"
        case "claude": local = "Claude Code · /usage · StatusLine"
        case "grok": local = "Grok Bot · weekly-usage.cache"
        default: local = source.title + " · JSON"
        }
        let note = source.id == "claude" ? " " + tr("Fable is read with Claude’s account query, so it stops when that does.") : ""
        switch draft.method {
        case "passive": return local + " — " + tr("Read local data only, even on refresh.") + note
        case "hybrid": return local + " — " + tr("Query the account only if local data is missing or stale.") + note
        case "active": return tr("Use the configured account query for quota.")
        default: return tr(source.help)
        }
    }

    private func save(_ source: SourceSetup) {
        var toSave = draft
        let hasOverrides = toSave.method != "default"
            || toSave.separateAccounts
            || toSave.values.values.contains { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        toSave.mode = hasOverrides ? "on" : "auto"
        draft = toSave
        guard preferences.save({ $0.sources[source.id] = toSave }) else { return }
        working = true
        result = tr("Checking…")
        Task {
            await store.applyConnections()
            saved()
            working = false
            let provider = store.providers.first { $0.id == source.id || $0.id == source.id + "--local" }
            if let provider, provider.state == "ready" {
                result = "✓ " + tr("Connected · %@", provider.updatedDate.map(freshnessText) ?? tr("Working"))
            } else if let provider {
                result = provider.message.map(trCollectorMessage) ?? tr("Connection error")
            } else {
                result = tr("Saved. The collector has no reading for it yet.")
            }
        }
    }

    @ViewBuilder private func fieldView(_ field: SourceField) -> some View {
        let value = Binding(get: { draft.values[field.key] ?? "" }, set: { draft.values[field.key] = $0 })
        let reported = status[sourceID]?.fields.first { $0.key == field.key }
        switch field.kind {
        case "secret":
            SecureField(reported?.set == true && value.wrappedValue.isEmpty ? tr("Saved. Paste a new key to replace it.") : tr(field.label),
                        text: value)
                .textFieldStyle(.roundedBorder)
        case "toggle":
            Toggle(tr(field.label), isOn: Binding(get: { value.wrappedValue == "1" }, set: { value.wrappedValue = $0 ? "1" : "0" }))
        default:
            Text(tr(field.label)).font(.caption)
            HStack {
                TextField(reported?.value.map(homeAbbreviated) ?? tr(field.label), text: value).textFieldStyle(.roundedBorder)
                if field.kind != "text" {
                    Button(tr("Choose…")) { choose(field, into: value) }
                }
            }
        }
    }

    private func choose(_ field: SourceField, into value: Binding<String>) {
        if field.kind == "snapshot" {
            let dialog = NSSavePanel()
            dialog.nameFieldStringValue = "muse-usage.json"
            if dialog.runModal() == .OK, let path = dialog.url?.path { value.wrappedValue = path }
        } else {
            let dialog = NSOpenPanel()
            dialog.canChooseDirectories = field.kind == "directory"
            dialog.canChooseFiles = field.kind != "directory"
            if dialog.runModal() == .OK, let path = dialog.url?.path { value.wrappedValue = path }
        }
    }
}
