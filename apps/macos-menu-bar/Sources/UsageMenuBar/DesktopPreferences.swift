import AppKit
import Darwin
import SwiftUI
import WidgetKit

// Writes sensitive local data (API keys, cached snapshots) with owner-only
// 0600 permissions from creation through atomic rename, ensuring parent
// directory permissions stay owner-only (0700) and leaving no partial file or
// world-readable window.
func writePrivateAtomically(_ data: Data, to file: URL) throws {
    let manager = FileManager.default
    let parent = file.deletingLastPathComponent()
    try manager.createDirectory(at: parent, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    try? manager.setAttributes([.posixPermissions: 0o700], ofItemAtPath: parent.path)
    let temporary = parent.appendingPathComponent(".\(file.lastPathComponent).tmp-" + UUID().uuidString)
    defer { try? manager.removeItem(at: temporary) }
    let fd = Darwin.open(temporary.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, S_IRUSR | S_IWUSR)
    guard fd >= 0 else {
        throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
    }
    var closed = false
    defer { if !closed { _ = Darwin.close(fd) } }
    guard Darwin.fchmod(fd, S_IRUSR | S_IWUSR) == 0 else {
        throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
    }
    try data.withUnsafeBytes { raw in
        guard let base = raw.baseAddress else { return }
        var remaining = raw.count
        var offset = 0
        while remaining > 0 {
            let written = Darwin.write(fd, base.advanced(by: offset), remaining)
            if written < 0 {
                if errno == EINTR { continue }
                throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
            }
            offset += written
            remaining -= written
        }
    }
    guard Darwin.fsync(fd) == 0 else {
        throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
    }
    closed = true
    guard Darwin.close(fd) == 0 else {
        throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
    }
    guard Darwin.rename(temporary.path, file.path) == 0 else {
        throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
    }
}

// The settings the app shares with the collector, in
// ~/.usage-hub/desktop-connections.json: which sources are on, how each is
// read, and the keys and paths typed into the Sources page. It holds keys in
// plain text, so it is written readable by its owner only.

// One setting of a source, from collector/desktop-sources.json. The collector
// reads the same file, so both know the same fields.
struct SourceField: Decodable, Identifiable {
    let key: String
    let label: String
    let kind: String
    var id: String { key }
}

// A source as that file describes it. `supportsMethods` is a list of its own:
// only these can be read from local files as well as by asking.
struct SourceSetup: Decodable, Identifiable {
    let id, name, method, help: String
    let fields: [SourceField]
    // A brand reads the same everywhere. A name with a plain word in it, such as
    // "Muse allowance", has a translation.
    var title: String { tr(name) }
    var supportsMethods: Bool { ["codex", "claude", "grok", "kimi", "antigravity"].contains(id) }
}
// One more account of a source on this Mac (see collector/accounts.mjs).
// Read leniently and written back in full, so that saving any other setting
// leaves the account alone. A field the collector learns has to be added
// here as well, or the next save drops it.
struct SourceAccount: Codable, Equatable {
    var key = ""
    var alias = ""
    var method: String?
    var values: [String: String] = [:]
    var publish: Bool?
    var from: String?

    init() {}

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        key = (try? container.decodeIfPresent(String.self, forKey: .key)) ?? ""
        alias = (try? container.decodeIfPresent(String.self, forKey: .alias)) ?? ""
        method = try? container.decodeIfPresent(String.self, forKey: .method)
        values = (try? container.decodeIfPresent([String: String].self, forKey: .values)) ?? [:]
        publish = try? container.decodeIfPresent(Bool.self, forKey: .publish)
        from = try? container.decodeIfPresent(String.self, forKey: .from)
    }
}

// Both types read as leniently as collector/desktop-preferences.mjs does: a
// file the collector accepts must not lock the app out of saving settings.
struct ConnectionChoice: Codable {
    var mode = "auto"
    var method = "default"
    var separateAccounts = false
    var localAlias = ""
    var remoteAlias = ""
    var values: [String: String] = [:]
    // What the default account is called once there are others, and the others.
    var alias = ""
    var accounts: [SourceAccount] = []

    init() {}

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        separateAccounts = try container.decodeIfPresent(Bool.self, forKey: .separateAccounts) ?? false
        localAlias = try container.decodeIfPresent(String.self, forKey: .localAlias) ?? ""
        remoteAlias = try container.decodeIfPresent(String.self, forKey: .remoteAlias) ?? ""
        method = try container.decodeIfPresent(String.self, forKey: .method) ?? "default"
        mode = try container.decodeIfPresent(String.self, forKey: .mode) ?? "auto"
        values = try container.decodeIfPresent([String: String].self, forKey: .values) ?? [:]
        alias = (try? container.decodeIfPresent(String.self, forKey: .alias)) ?? ""
        accounts = (try? container.decodeIfPresent([SourceAccount].self, forKey: .accounts)) ?? []
    }
}

private struct LooseID: Decodable {
    let id: String?
    init(from decoder: Decoder) throws { id = try? decoder.singleValueContainer().decode(String.self) }
}

struct DesktopChoices: Codable {
    var version = 1
    var widgetEnabled = true
    // The cards the widget leaves out, by id.
    var widgetHidden: [String] = []
    // The language picked in the app, for the widget; nil while it follows
    // the system.
    var language: String?
    var shortcuts: [String: Bool] = [:]
    var sources: [String: ConnectionChoice] = [:]

    init() {}

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        version = try container.decode(Int.self, forKey: .version)
        widgetEnabled = try container.decodeIfPresent(Bool.self, forKey: .widgetEnabled) ?? true
        // As the collector reads it: what isn't an id is passed over.
        widgetHidden = (try? container.decodeIfPresent([LooseID].self, forKey: .widgetHidden))?.compactMap(\.id) ?? []
        language = try? container.decodeIfPresent(String.self, forKey: .language)
        shortcuts = try container.decodeIfPresent([String: Bool].self, forKey: .shortcuts) ?? [:]
        sources = try container.decodeIfPresent([String: ConnectionChoice].self, forKey: .sources) ?? [:]
    }
}

@MainActor
final class DesktopPreferences: ObservableObject {
    static let shared = DesktopPreferences()
    @Published private(set) var choices = DesktopChoices()
    @Published var issue: String?
    let catalog: [SourceSetup]
    private let file: URL
    private let onSave: () -> Void
    // Set when the file is there but can't be read. Saving is refused from then
    // on: writing the defaults over it would wipe the user's keys.
    private var unreadable = false

    init(
        file: URL = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".usage-hub/desktop-connections.json"),
        catalog: [SourceSetup]? = nil,
        onSave: @escaping () -> Void = { WidgetCenter.shared.reloadTimelines(ofKind: "AIUsageQuotaPools") }
    ) {
        self.file = file
        self.onSave = onSave
        if let catalog {
            self.catalog = catalog
        } else {
            let paths = [Bundle.main.resourceURL?.appendingPathComponent("collector/desktop-sources.json"),
                         URL(fileURLWithPath: FileManager.default.currentDirectoryPath).appendingPathComponent("collector/desktop-sources.json")]
            self.catalog = paths.compactMap { $0 }.lazy.compactMap { url in
                try? JSONDecoder().decode([SourceSetup].self, from: Data(contentsOf: url))
            }.first ?? []
        }
        if FileManager.default.fileExists(atPath: file.path) {
            if let attrs = try? FileManager.default.attributesOfItem(atPath: file.path),
               attrs[.type] as? FileAttributeType == .typeRegular,
               let perms = (attrs[.posixPermissions] as? NSNumber)?.intValue,
               (perms & 0o077) != 0 {
                try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
            }
            do {
                choices = try JSONDecoder().decode(DesktopChoices.self, from: Data(contentsOf: file))
                if choices.version != 1 { throw CocoaError(.fileReadUnknown) }
            } catch {
                unreadable = true
                issue = tr("The settings in %@ could not be read. The file is left as it is, and nothing more is saved until it is repaired or removed.",
                           "~/.usage-hub/desktop-connections.json")
            }
        }
    }

    // The widget is sandboxed and can't read the app's own settings. Saving
    // also asks it to redraw.
    func shareLanguageWithWidget() {
        let chosen = AppLanguage.chosen?.rawValue
        guard !unreadable, choices.language != chosen else { return }
        guard FileManager.default.fileExists(atPath: file.path) else {
            save { $0.language = chosen }
            return
        }
        // Launch-time widget updates must preserve account metadata from
        // previous versions, private collectors and concurrent edits.
        do {
            let raw = try Data(contentsOf: file)
            guard var document = try JSONSerialization.jsonObject(with: raw) as? [String: Any],
                  document["version"] as? Int == 1 else { throw CocoaError(.fileReadCorruptFile) }
            document["language"] = chosen
            let data = try JSONSerialization.data(withJSONObject: document, options: [.sortedKeys])
            let updated = try JSONDecoder().decode(DesktopChoices.self, from: data)
            try writePrivateAtomically(data, to: file)
            choices = updated
            issue = nil
            onSave()
        } catch {
            issue = tr("Could not save the private connection settings.")
        }
    }

    // Writes a new file beside the old one and renames it into place, so the
    // collector never reads half a file and a failed save leaves the old one.
    @discardableResult func save(_ change: (inout DesktopChoices) -> Void) -> Bool {
        guard !unreadable else { return false }
        var updated = choices
        change(&updated)
        do {
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.sortedKeys]
            try writePrivateAtomically(encoder.encode(updated), to: file)
            choices = updated
            issue = nil
            onSave()
            return true
        } catch {
            issue = tr("Could not save the private connection settings.")
            return false
        }
    }
}
