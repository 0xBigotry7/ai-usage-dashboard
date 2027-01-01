import AppKit
import SwiftUI

// The last line of the General page: the version, which can be selected and
// copied, then the guide and a way to report a problem, as quiet text
// buttons. One line of facts, not a row of links.
struct AboutLine: View {
    @ObservedObject var store: UsageStore
    @ObservedObject private var updater = Updater.shared

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 6) {
                versionItem
                dot
                guideItem
                dot
                reportItem
            }
            .fixedSize(horizontal: true, vertical: false)
            VStack(alignment: .leading, spacing: 4) {
                versionItem
                HStack(spacing: 6) {
                    guideItem
                    dot
                    reportItem
                }
            }
        }
        .font(.system(size: 11))
        .padding(.horizontal, 14)
    }

    private var versionItem: some View {
        Text(updater.versionText).monospacedDigit().foregroundStyle(.secondary).textSelection(.enabled)
    }

    private var guideItem: some View {
        QuietLink(tr("User guide")) {
            if let url = ProblemReport.guideURL(repository: updater.repository, language: AppLanguage.current) {
                NSWorkspace.shared.open(url)
            }
        }
    }

    private var reportItem: some View {
        QuietLink(tr("Report a problem…")) { report() }
            .help(tr("Opens a new issue on GitHub with the app and macOS versions and each source's state filled in. Nothing is sent until you submit it there."))
    }

    private var dot: some View { Text("·").foregroundStyle(.secondary).accessibilityHidden(true) }

    private func report() {
        let facts = ProblemReport.Facts(
            appVersion: updater.current,
            released: updater.released,
            macOS: ProcessInfo.processInfo.operatingSystemVersion,
            collector: ProblemReport.collectorState(store),
            sources: store.providers.map { ($0.id, $0.accountNumber, $0.state) }
        )
        let repository = updater.repository
        Task {
            let node = await findNodeRuntime().nodeVersion?.description
            if let url = ProblemReport.url(repository: repository, facts: facts, node: node) {
                NSWorkspace.shared.open(url)
            }
        }
    }
}

// A text button in the About line: secondary like the facts beside it,
// underlined under the pointer.
struct QuietLink: View {
    let title: String
    let action: () -> Void
    @State private var pointing = false

    init(_ title: String, action: @escaping () -> Void) {
        self.title = title
        self.action = action
    }

    var body: some View {
        Button(action: action) {
            Text(title).underline(pointing).foregroundStyle(pointing ? .primary : .secondary)
        }
        .buttonStyle(.plain)
        .onHover { point($0) }
        // Gone from under the pointer, it would leave the hand behind.
        .onDisappear { point(false) }
    }

    private func point(_ inside: Bool) {
        guard inside != pointing else { return }
        pointing = inside
        if inside { NSCursor.pointingHand.push() } else { NSCursor.pop() }
    }
}

// A new issue on the project's GitHub, with its bug report form filled in
// from what helps and nothing that identifies the Mac or its user: no host
// name, paths, accounts, keys or readings.
enum ProblemReport {
    struct Facts {
        let appVersion: String
        let released: Bool
        let macOS: OperatingSystemVersion
        let collector: String
        let sources: [(id: String, account: Int?, state: String)]
    }

    static func guideURL(repository: String, language: AppLanguage) -> URL? {
        let chinese = language == .simplifiedChinese || language == .traditionalChinese
        return URL(string: chinese
            ? "https://github.com/\(repository)/blob/main/README.zh-CN.md"
            : "https://github.com/\(repository)#readme")
    }

    // The collector's state in a few plain words, for whoever reads the issue.
    @MainActor
    static func collectorState(_ store: UsageStore) -> String {
        if store.collectionStopped { return "stopped by the user" }
        if let setup = store.nodeSetup { return setup.isWorking ? "getting Node.js" : "without Node.js" }
        if store.collectorNotAnswering { return "not answering" }
        if store.awaitingCollector || store.lastUpdated == nil { return "starting" }
        if store.collectorIsStalled { return "stalled" }
        if store.errorMessage != nil { return "answering, with a data problem" }
        return "running"
    }

    static func url(repository: String, facts: Facts, node: String?) -> URL? {
        let os = facts.macOS
        let sources = facts.sources.isEmpty
            ? ["(none yet)"]
            : facts.sources.map { "\(plainID($0.id, account: $0.account)): \($0.state)" }
        let filled = [
            "Filled in by the app:",
            "App: \(facts.appVersion) (\(facts.released ? "release build" : "built on this Mac"))",
            "macOS: \(os.majorVersion).\(os.minorVersion).\(os.patchVersion)",
            "Collector: \(facts.collector)",
            "Sources:",
        ] + sources.map { "  " + $0 }
        var parts = URLComponents()
        parts.scheme = "https"
        parts.host = "github.com"
        parts.path = "/\(repository)/issues/new"
        // The field ids of .github/ISSUE_TEMPLATE/bug_report.yml.
        parts.queryItems = [
            URLQueryItem(name: "template", value: "bug_report.yml"),
            URLQueryItem(name: "title", value: "[Bug]: "),
            URLQueryItem(name: "os", value: "macOS \(os.majorVersion).\(os.minorVersion).\(os.patchVersion)"),
            URLQueryItem(name: "node-version", value: node ?? "not found"),
            // Must match one of the form's options word for word, or GitHub
            // leaves the menu empty.
            URLQueryItem(name: "install-method", value: facts.released
                ? "macOS app from a GitHub release"
                : "Packaged macOS menu bar build (`npm run build:menubar`)"),
            URLQueryItem(name: "collector-log", value: filled.joined(separator: "\n")),
        ]
        return parts.url
    }

    // A card's id as the report names it. An extra account's id ends in a
    // key its owner chose, `grok--work`: the account's number stands for it.
    // `--local` and `--remote` are the app's own and stay. The rest is cut at
    // the first character that is not a lowercase letter, a digit or a hyphen.
    static func plainID(_ id: String, account: Int?) -> String {
        let source = accountBaseID(id)
        let plain = source.prefix { $0.isASCII && ($0.isLowercase || $0.isNumber || $0 == "-") }
        let name = plain.isEmpty ? "source" : String(plain)
        let ending = id.dropFirst(source.count)
        if ending.isEmpty || ending == "--local" || ending == "--remote" { return name + ending }
        return name + (account.map { " #\($0)" } ?? " (another account)")
    }
}
