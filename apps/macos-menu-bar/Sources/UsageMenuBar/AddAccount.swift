import AppKit
import SwiftUI

// Another account of a tool that is already read: a second or third Claude
// Code, Codex or Grok sign-in on this Mac. Each has a folder of its own, which
// the tool signs in to; the collector reads it as described in
// collector/accounts.mjs. The app writes the entry and shows the command. It
// never signs in and never sees a credential.

// What one more account needs, worked out without touching the disk.
struct NewAccount {
    // The tools whose sign-in lives in a folder that a variable selects, with
    // the setting the account keeps it in and the folder used without one.
    static let folders = [
        "claude": (key: "USAGE_HUB_CLAUDE_SIGNIN_DIR", usual: ".claude"),
        "codex": (key: "CODEX_HOME", usual: ".codex"),
        "grok": (key: "GROK_HOME", usual: ".grok"),
    ]
    // Asked through its program, an account has no quota without one. Codex
    // answers from the folder alone. Claude is not to be asked because an
    // account was added: it has the figures Claude Code leaves in the folder.
    private static let programs = ["grok": "USAGE_HUB_GROK_BIN"]

    let source: String
    // History is kept under the key, so one is never given out again.
    let key: String
    var alias = ""
    // Nil for the folder the app names.
    var chosenFolder: String?
    var program: String?
    let home: String

    static func isPossible(_ source: String) -> Bool { folders[source] != nil }

    init(source: String, choices: DesktopChoices, status: SourceStatus?,
         home: String = FileManager.default.homeDirectoryForCurrentUser.path,
         isProgram: (String) -> Bool = { FileManager.default.isExecutableFile(atPath: $0) },
         randomKey: () -> String = { String((0..<4).map { _ in "abcdefghjkmnpqrstuvwxyz23456789".randomElement()! }) }) {
        self.source = source
        self.home = home
        let taken = Set(choices.sources[source]?.accounts.map(\.key) ?? [])
        var key = randomKey()
        while taken.contains(key) { key = randomKey() }
        self.key = key
        program = status?.executable?.value
        if program == nil, Self.programs[source] != nil {
            program = ["\(home)/.local/bin", "/opt/homebrew/bin", "/usr/local/bin", "\(home)/.\(source)/bin"]
                .map { "\($0)/\(source)" }.first(where: isProgram)
        }
    }

    var ownFolder: String { "\(home)/.usage-hub/accounts/\(source)-\(key)" }
    var folder: String { chosenFolder ?? ownFolder }
    var needsProgram: Bool { program == nil && Self.programs[source] != nil }

    private static func resolved(_ path: String) -> String {
        URL(fileURLWithPath: path).resolvingSymlinksInPath().standardizedFileURL.path
    }

    // Two entries for one folder would be one account shown twice.
    func isTaken(choices: DesktopChoices, status: SourceStatus?) -> Bool {
        guard let own = Self.folders[source] else { return true }
        let first = status?.value(own.key) ?? status?.value("CLAUDE_CONFIG_DIR") ?? "\(home)/\(own.usual)"
        let others = (choices.sources[source]?.accounts ?? []).compactMap { $0.values[own.key] ?? $0.values["CLAUDE_CONFIG_DIR"] }
        return ([first] + others).map(Self.resolved).contains(Self.resolved(folder))
    }

    // Some people link the logs of every Claude Code sign-in to one place. Read
    // through each, the same sessions would stand on every card, so this one
    // looks for logs in the app's own folder and only its limits are read.
    private func sharesLogs(_ status: SourceStatus?) -> Bool {
        guard source == "claude", chosenFolder != nil else { return false }
        let first = status?.value("CLAUDE_CONFIG_DIR") ?? "\(home)/.claude"
        return Self.resolved(folder + "/projects") == Self.resolved(first + "/projects")
    }

    func command(_ status: SourceStatus?) -> (command: String, then: String?)? {
        guard let own = Self.folders[source] else { return nil }
        let fields = [SourceStatus.Field(key: own.key, set: true, from: "app", value: folder)]
            + (program.map { [SourceStatus.Field(key: "PROGRAM_BIN", set: true, from: "app", value: $0)] } ?? [])
        guard let steps = signInCommand(source, SourceStatus(id: source, mode: "on", fields: fields, version: nil)) else { return nil }
        // Codex refuses a folder that is not there. A new one opens with the
        // tool's own welcome, which asks for the sign-in by itself.
        return chosenFolder == nil
            ? ("mkdir -p \(shellPath(folder)) && " + steps.command, steps.then == nil ? nil : tr("Then follow its sign-in prompts."))
            : steps
    }

    func add(to choices: inout DesktopChoices, status: SourceStatus?) {
        guard let own = Self.folders[source] else { return }
        var choice = choices.sources[source] ?? ConnectionChoice()
        var account = SourceAccount()
        account.key = key
        account.alias = CardNames.cleaned(alias)
        account.values[own.key] = folder
        if sharesLogs(status) { account.values["CLAUDE_CONFIG_DIR"] = ownFolder }
        choice.accounts.append(account)
        if let setting = Self.programs[source], let program, status?.executable?.value != program {
            choice.values[setting] = program
            choice.mode = "on"
        } else if choice.mode == "off" {
            choice.mode = "auto"
        }
        choices.sources[source] = choice
    }
}

struct AddAccountSheet: View {
    let source: SourceSetup
    let status: SourceStatus?
    @ObservedObject var store: UsageStore
    @ObservedObject var preferences: DesktopPreferences
    let changed: () -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var account: NewAccount
    @State private var added = false
    @State private var working = false
    @State private var result: String?

    init(source: SourceSetup, status: SourceStatus?, store: UsageStore, preferences: DesktopPreferences,
         account: NewAccount? = nil, changed: @escaping () -> Void) {
        self.source = source
        self.status = status
        self.store = store
        self.preferences = preferences
        self.changed = changed
        _account = State(initialValue: account ?? NewAccount(source: source.id, choices: preferences.choices, status: status))
    }

    private var card: UsageProvider? { store.providers.first { $0.id == source.id + "--" + account.key } }
    private var isReady: Bool { added && card?.state == "ready" }
    private var problem: String? {
        if added { return nil }
        if account.needsProgram { return tr("Choose the %@ program first.", source.title) }
        if account.isTaken(choices: preferences.choices, status: status) { return tr("Another account already uses this folder.") }
        return nil
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(tr("Add another %@ account", source.title)).font(.headline)
            Text(tr("Each account signs in to a folder of its own, so the others stay signed in. This app never handles the sign-in."))
                .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            Grid(alignment: .leadingFirstTextBaseline, horizontalSpacing: 10, verticalSpacing: 8) {
                GridRow {
                    Text(tr("Name (optional)"))
                    TextField(tr("Work"), text: $account.alias).textFieldStyle(.roundedBorder)
                        .accessibilityLabel(tr("Name (optional)"))
                }
                GridRow {
                    Text(tr("Folder"))
                    HStack(spacing: 10) {
                        path(account.folder)
                        Button(tr("Choose…")) { choose(folder: true) }
                            .help(tr("Already signed in to this account somewhere? Choose that folder."))
                            .accessibilityLabel(tr("Folder") + ", " + tr("Choose…"))
                    }
                }
                if account.needsProgram || account.program != status?.executable?.value {
                    GridRow {
                        Text(tr("Program"))
                        HStack(spacing: 10) {
                            path(account.program)
                            Button(tr("Choose…")) { choose(folder: false) }
                                .accessibilityLabel(tr("Program") + ", " + tr("Choose…"))
                        }
                    }
                }
            }
            .font(.system(size: 12))
            .disabled(added)
            if let problem {
                Text(problem).font(.system(size: 11)).foregroundStyle(warningText)
            } else if let steps = account.command(status) {
                Divider().opacity(0.45)
                Text(account.chosenFolder == nil ? tr("Run this in Terminal to sign in:") : tr("Not signed in there yet? Run this in Terminal:"))
                    .font(.system(size: 12, weight: .medium))
                CommandBox(command: steps.command, then: steps.then) { EmptyView() }
                Text(tr("The browser may still be signed in to your other account. Switch accounts there first."))
                    .font(.system(size: 11)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            HStack(spacing: 8) {
                if let result { Text(result).font(.caption).lineLimit(2) }
                Spacer(minLength: 8)
                Button(tr(added ? "Done" : "Cancel")) { dismiss() }.keyboardShortcut(.cancelAction)
                if !isReady {
                    Button(tr(added ? "Check again" : "Add account")) { check() }
                        .keyboardShortcut(.defaultAction)
                        .disabled(working || problem != nil)
                }
            }
        }
        .padding(18)
        .frame(width: 500)
    }

    private func path(_ value: String?) -> some View {
        Text(value.map(homeAbbreviated) ?? "—")
            .font(.system(size: 11.5, design: .monospaced)).textSelection(.enabled)
            .lineLimit(1).truncationMode(.middle).help(value ?? "")
            .frame(maxWidth: .infinity, alignment: .leading)
            .environment(\.layoutDirection, .leftToRight)
    }

    private func choose(folder: Bool) {
        let dialog = NSOpenPanel()
        dialog.canChooseDirectories = folder
        dialog.canChooseFiles = !folder
        // These folders begin with a dot.
        dialog.showsHiddenFiles = true
        dialog.directoryURL = FileManager.default.homeDirectoryForCurrentUser
        guard dialog.runModal() == .OK, let path = dialog.url?.path else { return }
        if folder { account.chosenFolder = path } else { account.program = path }
    }

    private func check() {
        if !added {
            guard preferences.save({ account.add(to: &$0, status: status) }) else {
                result = preferences.issue
                return
            }
            added = true
        }
        working = true
        result = tr("Checking…")
        Task {
            await store.applyConnections()
            changed()
            working = false
            if card?.state == "ready" {
                result = "✓ " + tr("Working")
            } else {
                result = card?.message.map(trCollectorMessage) ?? tr("Saved. The collector has no reading for it yet.")
            }
        }
    }
}
