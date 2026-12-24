import AppKit
import CryptoKit
import Security
import SwiftUI
import UserNotifications

// Checking for a newer release, and installing it. A release is the zip the
// release workflow attaches to each GitHub release, with a .sha256 file
// beside it. The check asks GitHub's API for the latest release: no sign-in,
// nothing about this Mac beyond the request itself.
//
// A copy built on someone's Mac rather than by the release workflow only
// ever offers an update. It may carry changes that were never released, and
// installing a release over it by itself would quietly drop them.

enum UpdateMode: String, CaseIterable, Identifiable {
    // Look once a day and say when there is something new.
    case remind
    // Look once a day and install what is found, then reopen.
    case install
    // Look only when asked.
    case manual

    static let preferenceKey = "updates.mode"

    var id: String { rawValue }

    var title: String {
        switch self {
        case .remind: return tr("Remind me")
        case .install: return tr("Install")
        case .manual: return tr("Only on request")
        }
    }

    var help: String {
        switch self {
        case .remind: return tr("Look once a day and notify me of a new version; it also shows here if notifications are off")
        case .install: return tr("Look once a day and install new versions by itself")
        case .manual: return tr("Look only when I click Check for updates")
        }
    }
}

// The latest release, as far as updating cares.
struct UpdateOffer: Equatable, Sendable {
    let version: String
    let publishedAt: Date?
    let notes: [String]
    let page: URL
    let archive: URL
    let checksum: URL?
}

// Reading GitHub's answer and comparing versions; no state, so it can be
// tested on its own.
enum UpdateCheck {
    // "v0.10.3" against "0.10.2", one number at a time, so 0.10 is newer
    // than 0.9. Anything after a hyphen is ignored. Unreadable is never newer.
    static func isNewer(_ candidate: String, than current: String) -> Bool {
        let new = numbers(candidate), old = numbers(current)
        guard !new.isEmpty else { return false }
        for index in 0..<max(new.count, old.count) {
            let a = index < new.count ? new[index] : 0
            let b = index < old.count ? old[index] : 0
            if a != b { return a > b }
        }
        return false
    }

    // The release to offer: a newer one that was not skipped.
    static func offer(of latest: UpdateOffer?, current: String, skipped: String?) -> UpdateOffer? {
        guard let latest, isNewer(latest.version, than: current), latest.version != skipped else { return nil }
        return latest
    }

    // Whether a version found is installed without being asked for: only in
    // that mode, only while nobody is at the app, since installing closes its
    // windows, and not a version that has already failed to install.
    static func installsByItself(_ version: String, mode: UpdateMode, inUse: Bool, failed: String?) -> Bool {
        mode == .install && !inUse && version != failed
    }

    // Whether a version found is announced. Set to install, the app says
    // "Updated to…" afterwards, and "open Settings to update" just before
    // would be wrong; a version that failed to install is one to be told of.
    static func reminds(_ version: String, mode: UpdateMode, failed: String?) -> Bool {
        mode != .install || version == failed
    }

    static func numbers(_ version: String) -> [Int] {
        let bare = version.hasPrefix("v") ? version.dropFirst() : Substring(version)
        let core = bare.split(separator: "-", maxSplits: 1).first ?? bare
        let parts = core.split(separator: ".", omittingEmptySubsequences: false).map { Int($0) }
        return parts.contains(nil) ? [] : parts.compactMap { $0 }
    }

    // GitHub's `releases/latest`, or nil when that release has no app zip.
    static func offer(from data: Data) throws -> UpdateOffer? {
        struct Release: Decodable {
            struct Asset: Decodable {
                let name: String
                let browser_download_url: URL
            }
            let tag_name: String
            let html_url: URL
            let body: String?
            let published_at: String?
            let draft: Bool?
            let prerelease: Bool?
            let assets: [Asset]
        }
        let release = try JSONDecoder().decode(Release.self, from: data)
        let version = release.tag_name.hasPrefix("v") ? String(release.tag_name.dropFirst()) : release.tag_name
        guard release.draft != true, release.prerelease != true, !numbers(version).isEmpty,
              let archive = release.assets.first(where: { $0.name.hasPrefix("AI-Usage-Dashboard-Menu-Bar-") && $0.name.hasSuffix(".zip") })
        else { return nil }
        let checksum = release.assets.first { $0.name == archive.name + ".sha256" }
        return UpdateOffer(
            version: version,
            publishedAt: release.published_at.flatMap { ISO8601DateFormatter().date(from: $0) },
            notes: notes(release.body ?? ""),
            page: release.html_url,
            archive: archive.browser_download_url,
            checksum: checksum?.browser_download_url
        )
    }

    // Extracts the tag name from a redirected GitHub release page URL such as
    // `https://github.com/owner/repo/releases/tag/v0.10.2`.
    static func tag(fromReleaseURL url: URL?) -> String? {
        guard let url else { return nil }
        let parts = url.pathComponents
        guard let idx = parts.firstIndex(of: "tag"), idx + 1 < parts.count else { return nil }
        let tag = parts[idx + 1]
        return tag.isEmpty ? nil : tag
    }

    // Builds an UpdateOffer from GitHub's web endpoints (expanded_assets HTML +
    // optional releases.atom XML), used when api.github.com is rate-limited.
    static func offer(fromWebTag tag: String, repository: String, expandedAssetsHTML: String, atomXML: String? = nil) -> UpdateOffer? {
        let version = tag.hasPrefix("v") ? String(tag.dropFirst()) : tag
        guard !numbers(version).isEmpty,
              let page = URL(string: "https://github.com/\(repository)/releases/tag/\(tag)") else { return nil }
        let pattern = #"href="(/[^"]*/releases/download/[^"]+)""#
        guard let regex = try? NSRegularExpression(pattern: pattern) else { return nil }
        let range = NSRange(expandedAssetsHTML.startIndex..., in: expandedAssetsHTML)
        let paths = regex.matches(in: expandedAssetsHTML, range: range).compactMap { match -> String? in
            guard let r = Range(match.range(at: 1), in: expandedAssetsHTML) else { return nil }
            return String(expandedAssetsHTML[r])
        }
        guard let archivePath = paths.first(where: {
            let name = URL(fileURLWithPath: $0).lastPathComponent
            return name.hasPrefix("AI-Usage-Dashboard-Menu-Bar-") && name.hasSuffix(".zip")
        }), let archive = URL(string: "https://github.com" + archivePath) else { return nil }
        let archiveName = archive.lastPathComponent
        let checksum = paths.first(where: { URL(fileURLWithPath: $0).lastPathComponent == archiveName + ".sha256" })
            .flatMap { URL(string: "https://github.com" + $0) }
        var publishedAt: Date?
        if let atomXML, let entryRange = atomXML.range(of: "/releases/tag/\(tag)") {
            let tail = atomXML[entryRange.upperBound...]
            let entrySlice = tail.range(of: "</entry>").map { tail[..<$0.lowerBound] } ?? tail
            if let start = entrySlice.range(of: "<updated>"),
               let end = entrySlice[start.upperBound...].range(of: "</updated>") {
                let raw = String(entrySlice[start.upperBound..<end.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
                publishedAt = ISO8601DateFormatter().date(from: raw)
            }
        }
        return UpdateOffer(version: version, publishedAt: publishedAt, notes: [], page: page, archive: archive, checksum: checksum)
    }

    // GitHub's generated notes list each change as "* Title by @someone in
    // https://…" under a heading. Keep the titles, less the pull request that
    // only set the version number ("Release 0.10.2"); for notes written by
    // hand, keep the first lines that aren't headings. The list is drawn as
    // plain text, so Markdown is taken out of it.
    static func notes(_ body: String) -> [String] {
        let lines = body.split(whereSeparator: \.isNewline).map { $0.trimmingCharacters(in: .whitespaces) }
        let items = lines.filter { ($0.hasPrefix("* ") || $0.hasPrefix("- ")) && !$0.contains("made their first contribution") }
            .map { line -> String in
                let text = line.dropFirst(2)
                guard let credit = text.range(of: " by @", options: .backwards) else { return String(text) }
                return String(text[..<credit.lowerBound])
            }
            .filter { $0.range(of: #"^Release v?\d"#, options: .regularExpression) == nil }
        let kept = items.isEmpty
            ? lines.filter { !$0.isEmpty && !$0.hasPrefix("#") && !$0.lowercased().contains("full changelog") }
            : items
        return kept.prefix(6).map(plainText)
    }

    // "**New:** the [League](https://…) page" as "New: the League page".
    static func plainText(_ markdown: String) -> String {
        markdown
            .replacingOccurrences(of: #"\[([^\]]*)\]\([^)]*\)"#, with: "$1", options: .regularExpression)
            .replacingOccurrences(of: #"\*\*|__|`"#, with: "", options: .regularExpression)
    }

    // A .sha256 file reads "<64 hex digits>  <file name>".
    static func digest(in text: String) -> String? {
        guard let first = text.split(whereSeparator: \.isWhitespace).first, first.count == 64,
              first.allSatisfy(\.isHexDigit) else { return nil }
        return first.lowercased()
    }

    static func sha256(of file: URL) throws -> String {
        let handle = try FileHandle(forReadingFrom: file)
        defer { try? handle.close() }
        var hasher = SHA256()
        while let chunk = try handle.read(upToCount: 1 << 20), !chunk.isEmpty { hasher.update(data: chunk) }
        return hasher.finalize().map { String(format: "%02x", $0) }.joined()
    }
}

enum UpdateFailure: Error, Equatable {
    case noChecksum, mismatch, wrongApp, unsigned, rateLimited
    case serverError(Int)
    case readOnly(String)

    var message: String {
        switch self {
        case .noChecksum: return tr("This release has no checksum, so it can't be installed from here. Download it from the release page.")
        case .mismatch: return tr("The download didn't match its checksum, so it wasn't installed.")
        case .wrongApp: return tr("The download isn't this app, or isn't the version announced, so it wasn't installed.")
        case .unsigned: return tr("The downloaded app failed its signature check, so it wasn't installed.")
        case .rateLimited: return tr("GitHub rate limit reached. Try again in a few minutes.")
        case .serverError(let code): return tr("GitHub returned status %d. Try again later.", code)
        case .readOnly(let folder): return tr("Can't replace the app in %@. Download the new version from the release page.", folder)
        }
    }
}

@MainActor
final class Updater: ObservableObject {
    static let shared = Updater()

    enum Phase { case idle, checking, downloading, installing }

    @Published private(set) var phase = Phase.idle
    // A newer release that hasn't been skipped.
    @Published private(set) var offer: UpdateOffer?
    // The latest release as of the last check that read one, newer or not.
    @Published private(set) var latest: UpdateOffer?
    @Published private(set) var lastChecked: Date?
    @Published private(set) var problem: String?
    // The version whose install didn't take. Kept apart from `problem`, which
    // the next check clears, and across launches: the copy that reopens after
    // a failed update shows no window to say so.
    @Published private(set) var failedVersion: String?

    let current: String
    // Run from source (`swift run`): no bundle, so no version to compare a
    // release with. Such a copy doesn't look for updates.
    let fromSource: Bool
    // "owner/name" on GitHub, set when the app is built.
    let repository: String
    // Built by the release workflow, not on someone's Mac.
    let released: Bool
    // This launch ends an update the app installed by itself. Whoever is at
    // the Mac is busy with something else, so no window opens.
    let reopenedByItself: Bool

    private var timer: Timer?
    private let defaults = UserDefaults.standard
    // github.com sets cookies that live for a year. Kept, they would go out
    // again with every later check and tell one Mac from another.
    nonisolated static let session: URLSession = {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpCookieStorage = nil
        return URLSession(configuration: configuration)
    }()
    private static let checkedKey = "updates.lastChecked"
    private static let etagKey = "updates.latestETag"
    private static let cachedReleaseKey = "updates.latestReleaseJSON"
    private static let skippedKey = "updates.skippedVersion"
    private static let remindedKey = "updates.remindedVersion"
    private static let installingKey = "updates.installingVersion"
    private static let failedKey = "updates.failedVersion"
    private static let byItselfKey = "updates.installedByItself"
    // The collector the app runs; a new copy can't start its own until it's gone.
    private static let collectorPort = "4317"
    // Starts the identifier of the notification that a version is out.
    nonisolated static let reminderID = "update-available-"

    private init() {
        let info = Bundle.main.infoDictionary ?? [:]
        current = info["CFBundleShortVersionString"] as? String ?? "0"
        fromSource = info["CFBundleShortVersionString"] == nil
        repository = info["UsageHubUpdateRepository"] as? String ?? "0xBigotry7/ai-usage-dashboard"
        released = info["UsageHubBuildOrigin"] as? String == "release"
        lastChecked = defaults.object(forKey: Self.checkedKey) as? Date
        failedVersion = defaults.string(forKey: Self.failedKey)
        reopenedByItself = defaults.bool(forKey: Self.byItselfKey)
        defaults.removeObject(forKey: Self.byItselfKey)
        // Screenshots of the demo can show an update on offer.
        if CommandLine.arguments.contains("--demo"),
           let version = ProcessInfo.processInfo.environment["USAGE_HUB_DEMO_UPDATE"],
           let page = URL(string: "https://github.com/\(repository)/releases") {
            offer = UpdateOffer(version: version, publishedAt: nil, notes: [], page: page, archive: page, checksum: nil)
        } else if let cached = defaults.data(forKey: Self.cachedReleaseKey) {
            // What the last check found still holds after a relaunch; the
            // next check is up to a day away.
            take(try? UpdateCheck.offer(from: cached))
        }
    }

    private func take(_ found: UpdateOffer?) {
        latest = found
        // A copy run from source can't be replaced by a release.
        offer = fromSource ? nil : UpdateCheck.offer(of: found, current: current, skipped: defaults.string(forKey: Self.skippedKey))
    }

    var mode: UpdateMode {
        let stored = UpdateMode(rawValue: defaults.string(forKey: UpdateMode.preferenceKey) ?? "") ?? .remind
        return stored == .install && !released ? .remind : stored
    }

    // The choices this copy offers: no installing by itself unless released.
    var modes: [UpdateMode] { released ? UpdateMode.allCases : [.remind, .manual] }

    var versionText: String { fromSource ? tr("Development build") : tr("Version %@", current) }

    func start() {
        guard timer == nil, !fromSource else { return }
        reportLastInstall()
        timer = Timer.scheduledTimer(withTimeInterval: 3600, repeats: true) { _ in
            Task { @MainActor in await Updater.shared.checkIfDue() }
        }
        Task { await checkIfDue() }
    }

    // Once a day, unless checking is left to the user. An update found while
    // set to install waits until the app isn't in use, and gives way to a
    // newer one that comes out meanwhile.
    func checkIfDue() async {
        guard phase == .idle, mode != .manual else { return }
        if let lastChecked, Date.now.timeIntervalSince(lastChecked) < 24 * 3600 {
            if let offer { await installUnasked(offer) }
        } else {
            await check(asked: false)
        }
    }

    private func installUnasked(_ offer: UpdateOffer) async {
        let inUse = NSApp.isActive || NSApp.windows.contains { $0.isVisible && $0.styleMask.contains(.titled) }
        guard UpdateCheck.installsByItself(offer.version, mode: mode, inUse: inUse, failed: failedVersion) else { return }
        await install(offer, byItself: true)
    }

    // `asked` is a click on Check for updates: it shows a skipped version
    // again and doesn't send a notification, since the page already shows it.
    func check(asked: Bool) async {
        guard phase == .idle,
              let url = URL(string: "https://api.github.com/repos/\(repository)/releases/latest") else { return }
        phase = .checking
        problem = nil
        do {
            var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20)
            request.setValue("application/vnd.github+json", forHTTPHeaderField: "Accept")
            request.setValue("AI-Usage-Dashboard-Menu-Bar/\(current)", forHTTPHeaderField: "User-Agent")
            if let etag = defaults.string(forKey: Self.etagKey),
               defaults.data(forKey: Self.cachedReleaseKey) != nil {
                request.setValue(etag, forHTTPHeaderField: "If-None-Match")
            }
            let (data, response) = try await Self.session.data(for: request)
            let http = response as? HTTPURLResponse
            let status = http?.statusCode ?? 0
            let found: UpdateOffer?
            if status == 304, let cached = defaults.data(forKey: Self.cachedReleaseKey) {
                found = try UpdateCheck.offer(from: cached)
            } else if (200..<300).contains(status) {
                if let etag = http?.value(forHTTPHeaderField: "ETag") {
                    defaults.set(etag, forKey: Self.etagKey)
                    defaults.set(data, forKey: Self.cachedReleaseKey)
                }
                found = try UpdateCheck.offer(from: data)
            } else if status == 404 {
                // 404: the repository has no releases yet.
                found = nil
            } else if status == 403 || status == 429 {
                // Shared NAT/proxy IPs frequently exhaust unauthenticated api.github.com
                // quota (60 req/hr). Fall back to github.com's public release endpoints.
                found = try await fetchLatestViaWeb()
            } else {
                throw UpdateFailure.serverError(status)
            }
            lastChecked = .now
            defaults.set(lastChecked, forKey: Self.checkedKey)
            phase = .idle
            if asked { defaults.removeObject(forKey: Self.skippedKey) }
            take(found)
            if let offer, !asked {
                if UpdateCheck.reminds(offer.version, mode: mode, failed: failedVersion) { remind(offer) }
                await installUnasked(offer)
            }
        } catch {
            phase = .idle
            if let failure = error as? UpdateFailure {
                problem = failure.message
            } else {
                problem = tr("Couldn't check for updates: %@", error.localizedDescription)
            }
        }
    }

    private func fetchLatestViaWeb() async throws -> UpdateOffer? {
        guard let latestURL = URL(string: "https://github.com/\(repository)/releases/latest") else {
            throw UpdateFailure.rateLimited
        }
        var latestReq = URLRequest(url: latestURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20)
        latestReq.setValue("AI-Usage-Dashboard-Menu-Bar/\(current)", forHTTPHeaderField: "User-Agent")
        let (_, latestResp) = try await Self.session.data(for: latestReq)
        guard let latestHTTP = latestResp as? HTTPURLResponse else { throw UpdateFailure.rateLimited }
        if latestHTTP.statusCode == 404 { return nil }
        guard (200..<300).contains(latestHTTP.statusCode) else {
            throw latestHTTP.statusCode == 429 ? UpdateFailure.rateLimited : UpdateFailure.serverError(latestHTTP.statusCode)
        }
        guard let tag = UpdateCheck.tag(fromReleaseURL: latestHTTP.url) else { return nil }

        guard let assetsURL = URL(string: "https://github.com/\(repository)/releases/expanded_assets/\(tag)") else {
            return nil
        }
        var assetsReq = URLRequest(url: assetsURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20)
        assetsReq.setValue("AI-Usage-Dashboard-Menu-Bar/\(current)", forHTTPHeaderField: "User-Agent")
        let (assetsData, assetsResp) = try await Self.session.data(for: assetsReq)
        guard let assetsHTTP = assetsResp as? HTTPURLResponse, (200..<300).contains(assetsHTTP.statusCode) else {
            throw UpdateFailure.serverError((assetsResp as? HTTPURLResponse)?.statusCode ?? 0)
        }
        let html = String(decoding: assetsData, as: UTF8.self)
        var atomXML: String?
        if let atomURL = URL(string: "https://github.com/\(repository)/releases.atom") {
            var atomReq = URLRequest(url: atomURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 10)
            atomReq.setValue("AI-Usage-Dashboard-Menu-Bar/\(current)", forHTTPHeaderField: "User-Agent")
            if let (atomData, atomResp) = try? await Self.session.data(for: atomReq),
               let atomHTTP = atomResp as? HTTPURLResponse, (200..<300).contains(atomHTTP.statusCode) {
                atomXML = String(decoding: atomData, as: UTF8.self)
            }
        }
        return UpdateCheck.offer(fromWebTag: tag, repository: repository, expandedAssetsHTML: html, atomXML: atomXML)
    }

    func skip() {
        guard let offer else { return }
        defaults.set(offer.version, forKey: Self.skippedKey)
        self.offer = nil
    }

    // Download, check, then hand over to a small script that waits for this
    // copy to quit, puts the new one in its place and opens it.
    func install(_ offer: UpdateOffer, byItself: Bool = false) async {
        guard phase == .idle else { return }
        problem = nil
        phase = .downloading
        var staged: URL?
        do {
            // Before the download: a folder that can't be written won't take it.
            let folder = Bundle.main.bundleURL.deletingLastPathComponent()
            guard FileManager.default.isWritableFile(atPath: folder.path) else { throw UpdateFailure.readOnly(folder.path) }
            let app = try await Self.stage(offer, bundleID: Bundle.main.bundleIdentifier ?? "",
                                           team: Self.signingTeam(of: Bundle.main.bundleURL))
            staged = app
            phase = .installing
            try handOver(to: app, version: offer.version, byItself: byItself)
        } catch {
            if let staged { Self.discard(staged) }
            phase = .idle
            problem = (error as? UpdateFailure)?.message ?? error.localizedDescription
            // Not tried again every hour; Update now still tries.
            if byItself { noteFailed(offer.version) }
        }
    }

    // The new app, unpacked into a folder of its own once it has passed every
    // check: the checksum, its bundle identifier and version, its signature.
    //
    // The checksum and an ad-hoc signature only show that the download is
    // whole; that it is ours rests on the GitHub release it came from. A copy
    // signed by a developer team asks for more: the same team's signature.
    nonisolated static func stage(_ offer: UpdateOffer, bundleID: String, team: String?) async throws -> URL {
        guard let checksumURL = offer.checksum else { throw UpdateFailure.noChecksum }
        let (sum, sumResponse) = try await session.data(from: checksumURL)
        try requireSuccess(sumResponse)
        guard let expected = UpdateCheck.digest(in: String(decoding: sum, as: UTF8.self)) else { throw UpdateFailure.noChecksum }
        let (downloaded, response) = try await session.download(from: offer.archive)
        try requireSuccess(response)
        let files = FileManager.default
        let folder = files.temporaryDirectory.appendingPathComponent("ai-usage-update-\(UUID().uuidString)", isDirectory: true)
        let unpacked = folder.appendingPathComponent("app", isDirectory: true)
        var passed = false
        defer { if !passed { try? files.removeItem(at: folder) } }
        try files.createDirectory(at: unpacked, withIntermediateDirectories: true)
        let zip = folder.appendingPathComponent("update.zip")
        try files.moveItem(at: downloaded, to: zip)
        guard try UpdateCheck.sha256(of: zip) == expected else { throw UpdateFailure.mismatch }
        try run("/usr/bin/ditto", ["-x", "-k", zip.path, unpacked.path])
        let apps = try files.contentsOfDirectory(at: unpacked, includingPropertiesForKeys: nil).filter { $0.pathExtension == "app" }
        guard apps.count == 1, let app = apps.first,
              let info = NSDictionary(contentsOf: app.appendingPathComponent("Contents/Info.plist")),
              info["CFBundleIdentifier"] as? String == bundleID,
              info["CFBundleShortVersionString"] as? String == offer.version
        else { throw UpdateFailure.wrongApp }
        let signer = team.map { ["-R", "=anchor apple generic and certificate leaf[subject.OU] = \"\($0)\""] } ?? []
        do {
            try run("/usr/bin/codesign", ["--verify", "--deep", "--strict"] + signer + [app.path])
        } catch {
            throw UpdateFailure.unsigned
        }
        passed = true
        return app
    }

    // A release pulled after it was offered answers 404, and its error page
    // is neither a checksum nor a zip.
    nonisolated private static func requireSuccess(_ response: URLResponse) throws {
        if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
            throw UpdateFailure.serverError(http.statusCode)
        }
    }

    // Removes what `stage` unpacked and downloaded.
    nonisolated static func discard(_ staged: URL) {
        try? FileManager.default.removeItem(at: staged.deletingLastPathComponent().deletingLastPathComponent())
    }

    // The developer team that signed an app; nil when it was signed ad hoc.
    nonisolated static func signingTeam(of app: URL) -> String? {
        var code: SecStaticCode?
        var details: CFDictionary?
        guard SecStaticCodeCreateWithPath(app as CFURL, [], &code) == errSecSuccess, let code,
              SecCodeCopySigningInformation(code, SecCSFlags(rawValue: kSecCSSigningInformation), &details) == errSecSuccess
        else { return nil }
        return (details as? [String: Any])?[kSecCodeInfoTeamIdentifier as String] as? String
    }

    nonisolated private static func run(_ tool: String, _ arguments: [String]) throws {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: tool)
        process.arguments = arguments
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        try process.run()
        process.waitUntilExit()
        guard process.terminationStatus == 0 else { throw CocoaError(.executableLoad) }
    }

    // Waits for the app to quit and its collector to let go of the port, then
    // copies the new app in beside the old one and swaps the two by renaming,
    // so that being cut short during the copy leaves the old app where it was.
    // The old copy is deleted once the new one has opened, and put back if
    // that won't open. The arguments after the port are the command that opens
    // an app.
    nonisolated static let handOverScript = """
        pid="$1"; new="$2"; target="$3"; port="$4"; shift 4
        while kill -0 "$pid" 2>/dev/null; do sleep 0.2; done
        n=0
        while [ "$n" -lt 75 ] && /usr/sbin/lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1; do sleep 0.2; n=$((n+1)); done
        old="$target.previous"; copy="$target.new"
        rm -rf "$old" "$copy"
        if /usr/bin/ditto "$new" "$copy" && mv "$target" "$old"; then
          if mv "$copy" "$target" && "$@" "$target"; then
            rm -rf "$old"
          else
            rm -rf "$target" "$copy"
            mv "$old" "$target" && "$@" "$target"
          fi
        else
          rm -rf "$copy"
          "$@" "$target"
        fi
        rm -rf "$(dirname "$(dirname "$new")")"
        """

    private func handOver(to staged: URL, version: String, byItself: Bool) throws {
        let target = Bundle.main.bundleURL
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/bin/sh")
        // `-g` leaves the app in the background.
        process.arguments = ["-c", Self.handOverScript, "update", String(ProcessInfo.processInfo.processIdentifier),
                             staged.path, target.path, Self.collectorPort, "/usr/bin/open"] + (byItself ? ["-g"] : [])
        try process.run()
        defaults.set(version, forKey: Self.installingKey)
        defaults.set(byItself, forKey: Self.byItselfKey)
        NSApp.terminate(nil)
    }

    // After an update the new copy says so; if the version didn't change,
    // the update didn't take.
    private func reportLastInstall() {
        guard let version = defaults.string(forKey: Self.installingKey) else { return }
        defaults.removeObject(forKey: Self.installingKey)
        if version == current {
            Task { await notify(id: "update-installed-\(version)", title: tr("Updated to %@", version), body: nil) }
        } else {
            noteFailed(version)
        }
    }

    private func noteFailed(_ version: String) {
        failedVersion = version
        defaults.set(version, forKey: Self.failedKey)
    }

    // One notification per version, counted once it has been sent. Remind me
    // is a request to be told, so the first version found asks for permission
    // if nothing has asked yet.
    private func remind(_ offer: UpdateOffer) {
        guard defaults.string(forKey: Self.remindedKey) != offer.version else { return }
        let asks = mode == .remind
        Task {
            let center = UNUserNotificationCenter.current()
            if asks, await center.notificationSettings().authorizationStatus == .notDetermined {
                _ = try? await center.requestAuthorization(options: [.alert, .sound])
            }
            if await notify(id: Self.reminderID + offer.version, title: tr("Version %@ is available", offer.version),
                            body: tr("Open General in Settings to update.")) {
                defaults.set(offer.version, forKey: Self.remindedKey)
            }
        }
    }

    // Whether it was sent: only where notifications are allowed.
    @discardableResult
    private func notify(id: String, title: String, body: String?) async -> Bool {
        let center = UNUserNotificationCenter.current()
        guard await center.notificationSettings().authorizationStatus == .authorized else { return false }
        let content = UNMutableNotificationContent()
        content.title = title
        if let body { content.body = body }
        return (try? await center.add(UNNotificationRequest(identifier: id, content: content, trigger: nil))) != nil
    }
}

// The Updates group under General.
struct UpdateSettings: View {
    @ObservedObject private var updater = Updater.shared
    @AppStorage(UpdateMode.preferenceKey) private var storedMode = UpdateMode.remind.rawValue
    @State private var pointing = false
    // A check started here: running, then done until the page is left.
    @State private var asked = false
    @State private var answered = false

    var body: some View {
        let mode = updater.mode
        SettingsRow(updater.versionText) {
            HStack(spacing: 8) {
                // A check asked for here always ends in something to read:
                // this, the new version below, or why it failed. A copy run
                // from source has no version to be up to date; the line
                // below names the latest release instead.
                if answered, updater.offer == nil, updater.problem == nil, !updater.fromSource {
                    Label(tr("Up to date"), systemImage: "checkmark.circle.fill")
                        .font(.system(size: 11)).foregroundStyle(.secondary)
                }
                checkButton
            }
        }
        Text(checkedText).font(.system(size: 11)).foregroundStyle(.secondary)
        SettingsRow(tr("When a new version is out")) {
            ChoiceStrip(options: updater.modes, selected: mode, title: \.title, help: \.help) { storedMode = $0.rawValue }
        }
        Text(updater.released ? mode.help
             : updater.fromSource ? tr("This copy runs from source and has no version, so it doesn't look for new ones.")
             : tr("This copy was built on this Mac, so new versions are never installed by themselves; you're only reminded."))
            .font(.system(size: 11)).foregroundStyle(.secondary)
            .fixedSize(horizontal: false, vertical: true)
        if let offer = updater.offer { offerView(offer) }
        if let problem = updater.problem {
            SettingsIssue(problem)
        } else if updater.phase == .idle, let failed = updater.failedVersion, failed == updater.offer?.version {
            SettingsIssue(tr("Couldn't install version %@. Try again, or download it from the release page.", failed))
        }
    }

    // Takes the accent colour under the pointer and while the check it
    // started runs.
    @ViewBuilder private var checkButton: some View {
        let checking = updater.phase == .checking
        let lit = (pointing && updater.phase == .idle) || (asked && checking)
        let button = Button(checking ? tr("Checking…") : tr("Check for updates")) {
            guard updater.phase == .idle else { return }
            asked = true
            answered = false
            Task {
                await updater.check(asked: true)
                asked = false
                answered = true
            }
        }
        .disabled(updater.phase == .downloading || updater.phase == .installing)
        Group {
            if lit {
                button.buttonStyle(.borderedProminent)
            } else {
                button.buttonStyle(.bordered)
            }
        }
        .onHover { pointing = $0 }
    }

    private var checkedText: String {
        guard let date = updater.lastChecked else { return tr("Not checked yet") }
        let locale = AppLanguage.current.locale
        let when = date.formatted(.dateTime.month().day().hour().minute().locale(locale))
        guard updater.offer == nil else { return tr("Checked %@", when) }
        // Its date shows why there is nothing newer: work that has not been
        // released yet is not an update.
        // With no release on record there is nothing to be up to date with.
        guard let latest = updater.latest else { return tr("Checked %@", when) }
        guard let released = latest.publishedAt else { return tr("Checked %@ · up to date", when) }
        return tr("Checked %@ · the latest release is %@, from %@", when, latest.version,
                  released.formatted(.dateTime.month().day().locale(locale)))
    }

    private func offerView(_ offer: UpdateOffer) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Divider().padding(.vertical, 2)
            HStack(alignment: .firstTextBaseline, spacing: 12) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(tr("Version %@ is available", offer.version)).font(.system(size: 13, weight: .semibold))
                    if let date = offer.publishedAt {
                        Text(tr("Released %@", date.formatted(.dateTime.month().day().locale(AppLanguage.current.locale))))
                            .font(.system(size: 11)).foregroundStyle(.secondary)
                    }
                }
                Spacer(minLength: 12)
                Button(installTitle) { Task { await updater.install(offer) } }
                    .buttonStyle(.borderedProminent)
                    .disabled(updater.phase != .idle)
            }
            ForEach(offer.notes, id: \.self) { note in
                Text("• " + note).font(.system(size: 12)).fixedSize(horizontal: false, vertical: true)
            }
            HStack(spacing: 12) {
                Text(tr("Updating quits the app, replaces it and opens it again. Your settings stay."))
                    .font(.system(size: 11)).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 8)
                Button(tr("Skip this version")) { updater.skip() }.disabled(updater.phase != .idle)
                Link(tr("Release page"), destination: offer.page).font(.system(size: 12))
            }
        }
    }

    private var installTitle: String {
        switch updater.phase {
        case .downloading: return tr("Downloading…")
        case .installing: return tr("Installing…")
        default: return tr("Update now")
        }
    }
}
