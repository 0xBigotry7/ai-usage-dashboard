import AppKit
import CryptoKit
import Darwin
import os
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
    // Check automatically in the background and say when there is something new.
    case remind
    // Check automatically and install what is found when idle, then reopen.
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
        case .remind: return tr("Check automatically and notify me when a new version is out")
        case .install: return tr("Check automatically and install new versions when idle")
        case .manual: return tr("Look only when I click Check for updates")
        }
    }
}

// The latest release, as far as updating cares.
struct UpdateOffer: Equatable, Sendable, Codable {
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
    private static let trustedDownloadHosts: Set<String> = [
        "github.com",
        "objects.githubusercontent.com",
        "release-assets.githubusercontent.com",
    ]

    private struct ParsedVersion {
        let core: [Int]
        let prerelease: [String]?
    }

    static func isTrustedRepository(_ repository: String) -> Bool {
        guard !repository.contains(".."),
              repository.range(of: #"^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$"#, options: .regularExpression) != nil
        else { return false }
        return true
    }

    private static func normalizedHTTPSHost(_ url: URL) -> String? {
        guard url.scheme?.lowercased() == "https",
              url.port == nil,
              url.user == nil,
              url.password == nil,
              let host = url.host?.lowercased(),
              !host.isEmpty
        else { return nil }
        return host
    }

    static func isTrustedPageURL(_ url: URL) -> Bool {
        normalizedHTTPSHost(url) == "github.com"
    }

    static func isTrustedDownloadURL(_ url: URL) -> Bool {
        guard let host = normalizedHTTPSHost(url) else { return false }
        return trustedDownloadHosts.contains(host)
    }

    static func isTrustedAPIURL(_ url: URL) -> Bool {
        normalizedHTTPSHost(url) == "api.github.com"
    }

    static func isTrustedOffer(_ offer: UpdateOffer) -> Bool {
        isTrustedPageURL(offer.page)
            && isTrustedDownloadURL(offer.archive)
            && (offer.checksum.map(isTrustedDownloadURL) ?? true)
    }

    static func encodeCachedOffer(_ offer: UpdateOffer) -> Data? {
        guard isTrustedOffer(offer) else { return nil }
        return try? JSONEncoder().encode(offer)
    }

    static func decodeCachedOffer(_ data: Data) -> UpdateOffer? {
        guard let offer = try? JSONDecoder().decode(UpdateOffer.self, from: data),
              !numbers(offer.version).isEmpty,
              isTrustedOffer(offer)
        else { return nil }
        return offer
    }

    // Restores the last known release across relaunches: prefers the newer
    // typed offer cache (populated by both API and web-fallback checks) and
    // falls back to the legacy GitHub API JSON cache for seamless upgrades.
    static func restoreCachedOffer(offerData: Data?, legacyReleaseData: Data?) -> UpdateOffer? {
        if let offerData, let restored = decodeCachedOffer(offerData) {
            return restored
        }
        if let legacyReleaseData, let restored = try? offer(from: legacyReleaseData) {
            return restored
        }
        return nil
    }

    private static func parseVersion(_ version: String) -> ParsedVersion? {
        let trimmed = version.trimmingCharacters(in: .whitespacesAndNewlines)
        let bare: Substring
        if trimmed.hasPrefix("v") || trimmed.hasPrefix("V") {
            bare = trimmed.dropFirst()
        } else {
            bare = Substring(trimmed)
        }
        let withoutBuild = bare.split(separator: "+", maxSplits: 1, omittingEmptySubsequences: false).first ?? bare
        let split = withoutBuild.split(separator: "-", maxSplits: 1, omittingEmptySubsequences: false)
        guard let corePart = split.first, !corePart.isEmpty else { return nil }
        let corePieces = corePart.split(separator: ".", omittingEmptySubsequences: false)
        var core: [Int] = []
        core.reserveCapacity(corePieces.count)
        for piece in corePieces {
            guard !piece.isEmpty,
                  piece.utf8.allSatisfy({ (UInt8(ascii: "0")...UInt8(ascii: "9")).contains($0) }),
                  let value = Int(piece)
            else { return nil }
            core.append(value)
        }
        if split.count == 2 {
            let prePart = split[1]
            guard !prePart.isEmpty else { return nil }
            let identifiers = prePart.split(separator: ".", omittingEmptySubsequences: false).map(String.init)
            guard identifiers.allSatisfy({ !$0.isEmpty }) else { return nil }
            return ParsedVersion(core: core, prerelease: identifiers)
        }
        return ParsedVersion(core: core, prerelease: nil)
    }

    private static func comparePrerelease(_ lhs: [String], _ rhs: [String]) -> Int {
        func isDigits(_ text: String) -> Bool {
            !text.isEmpty && text.utf8.allSatisfy { (UInt8(ascii: "0")...UInt8(ascii: "9")).contains($0) }
        }
        func compareNumeric(_ a: String, _ b: String) -> Int {
            let trimA = a.drop(while: { $0 == "0" })
            let trimB = b.drop(while: { $0 == "0" })
            if trimA.count != trimB.count { return trimA.count < trimB.count ? -1 : 1 }
            if trimA == trimB { return 0 }
            return trimA < trimB ? -1 : 1
        }
        for index in 0..<min(lhs.count, rhs.count) {
            let a = lhs[index], b = rhs[index]
            if a == b { continue }
            let aNum = isDigits(a), bNum = isDigits(b)
            if aNum && bNum { return compareNumeric(a, b) }
            if aNum != bNum { return aNum ? -1 : 1 }
            return a < b ? -1 : 1
        }
        if lhs.count != rhs.count { return lhs.count < rhs.count ? -1 : 1 }
        return 0
    }

    // "v0.10.3" against "0.10.2", one number at a time, so 0.10 is newer
    // than 0.9. Follows SemVer 2.0 prerelease precedence (so 1.0.0 is newer
    // than 1.0.0-rc.1, and rc.2 is newer than rc.1). Build metadata (+...)
    // is ignored. Unreadable is never newer.
    static func isNewer(_ candidate: String, than current: String) -> Bool {
        guard let new = parseVersion(candidate) else { return false }
        let old = parseVersion(current)
        let oldCore = old?.core ?? []
        for index in 0..<max(new.core.count, oldCore.count) {
            let a = index < new.core.count ? new.core[index] : 0
            let b = index < oldCore.count ? oldCore[index] : 0
            if a != b { return a > b }
        }
        guard let old else { return false }
        switch (new.prerelease, old.prerelease) {
        case (nil, nil): return false
        case (nil, _?): return true
        case (_?, nil): return false
        case (let newPre?, let oldPre?): return comparePrerelease(newPre, oldPre) > 0
        }
    }

    // The release to offer: a newer one that was not skipped.
    static func offer(of latest: UpdateOffer?, current: String, skipped: String?) -> UpdateOffer? {
        guard let latest, isNewer(latest.version, than: current), latest.version != skipped else { return nil }
        return latest
    }

    // The release to name beside the version that runs: not one it is already
    // past, as the one on record is for a while after an update in Terminal.
    static func named(_ latest: UpdateOffer?, current: String) -> UpdateOffer? {
        guard let latest, !isNewer(current, than: latest.version) else { return nil }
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

    // Whether enough time has elapsed since `lastChecked` for a scheduled check.
    // A clock jump backwards (negative interval) also counts as due.
    static func isCheckDue(lastChecked: Date?, now: Date = .now, interval: TimeInterval) -> Bool {
        guard let lastChecked else { return true }
        return !(0..<interval).contains(now.timeIntervalSince(lastChecked))
    }

    // Activation checks throttle against both the last completed check and the
    // most recent activation attempt so rapid app switches or offline retries
    // stay respectful while still surfacing newly shipped releases within 2 min.
    static func shouldCheckOnActivation(
        lastChecked: Date?,
        lastAttempt: Date?,
        now: Date = .now,
        throttle: TimeInterval
    ) -> Bool {
        let recent = [lastChecked, lastAttempt].compactMap { $0 }.max()
        return isCheckDue(lastChecked: recent, now: now, interval: throttle)
    }

    static func numbers(_ version: String) -> [Int] {
        parseVersion(version)?.core ?? []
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
        let version = release.tag_name.hasPrefix("v") || release.tag_name.hasPrefix("V")
            ? String(release.tag_name.dropFirst())
            : release.tag_name
        guard release.draft != true, release.prerelease != true, !numbers(version).isEmpty,
              isTrustedPageURL(release.html_url),
              let archive = release.assets.first(where: { $0.name.hasPrefix("AI-Usage-Dashboard-Menu-Bar-") && $0.name.hasSuffix(".zip") }),
              isTrustedDownloadURL(archive.browser_download_url)
        else { return nil }
        let checksum = release.assets.first { $0.name == archive.name + ".sha256" }
            .flatMap { isTrustedDownloadURL($0.browser_download_url) ? $0.browser_download_url : nil }
        return UpdateOffer(
            version: version,
            publishedAt: parseISO8601(release.published_at),
            notes: notes(release.body ?? ""),
            page: release.html_url,
            archive: archive.browser_download_url,
            checksum: checksum
        )
    }

    // Extracts the tag name from a redirected GitHub release page URL such as
    // `https://github.com/owner/repo/releases/tag/v0.10.2`.
    static func tag(fromReleaseURL url: URL?) -> String? {
        guard let url, isTrustedPageURL(url) else { return nil }
        let parts = url.pathComponents
        guard let idx = parts.firstIndex(of: "tag"), idx + 1 < parts.count else { return nil }
        let tag = parts[idx + 1]
        return tag.isEmpty ? nil : tag
    }

    // Builds an UpdateOffer from GitHub's web endpoints (expanded_assets HTML +
    // optional releases.atom XML), used when api.github.com is rate-limited.
    static func offer(fromWebTag tag: String, repository: String, expandedAssetsHTML: String, atomXML: String? = nil) -> UpdateOffer? {
        guard isTrustedRepository(repository),
              !tag.isEmpty,
              !tag.contains(".."),
              tag.rangeOfCharacter(from: CharacterSet(charactersIn: "/?#").union(.whitespacesAndNewlines)) == nil
        else { return nil }
        let version = tag.hasPrefix("v") || tag.hasPrefix("V") ? String(tag.dropFirst()) : tag
        guard !numbers(version).isEmpty,
              let page = URL(string: "https://github.com/\(repository)/releases/tag/\(tag)"),
              isTrustedPageURL(page)
        else { return nil }
        let pattern = #"href="(/[^"]*/releases/download/[^"]+)""#
        guard let regex = try? NSRegularExpression(pattern: pattern) else { return nil }
        let range = NSRange(expandedAssetsHTML.startIndex..., in: expandedAssetsHTML)
        let repoPrefix = "/\(repository.lowercased())/releases/download/"
        let paths = regex.matches(in: expandedAssetsHTML, range: range).compactMap { match -> String? in
            guard let r = Range(match.range(at: 1), in: expandedAssetsHTML) else { return nil }
            let path = String(expandedAssetsHTML[r])
            guard path.lowercased().hasPrefix(repoPrefix) else { return nil }
            return path
        }
        guard let archivePath = paths.first(where: {
            let name = URL(fileURLWithPath: $0).lastPathComponent
            return name.hasPrefix("AI-Usage-Dashboard-Menu-Bar-") && name.hasSuffix(".zip")
        }), let archive = URL(string: "https://github.com" + archivePath),
              isTrustedDownloadURL(archive)
        else { return nil }
        let archiveName = archive.lastPathComponent
        let checksum = paths.first(where: { URL(fileURLWithPath: $0).lastPathComponent == archiveName + ".sha256" })
            .flatMap { URL(string: "https://github.com" + $0) }
            .flatMap { isTrustedDownloadURL($0) ? $0 : nil }
        var publishedAt: Date?
        if let atomXML {
            let marker = "/releases/tag/\(tag)"
            var searchStart = atomXML.startIndex
            while let entryRange = atomXML.range(of: marker, range: searchStart..<atomXML.endIndex) {
                let after = entryRange.upperBound
                let atBoundary = after == atomXML.endIndex
                    || (!atomXML[after].isLetter && !atomXML[after].isNumber && !".-_".contains(atomXML[after]))
                if atBoundary {
                    let tail = atomXML[after...]
                    let entrySlice = tail.range(of: "</entry>").map { tail[..<$0.lowerBound] } ?? tail
                    if let start = entrySlice.range(of: "<updated>"),
                       let end = entrySlice[start.upperBound...].range(of: "</updated>") {
                        let raw = String(entrySlice[start.upperBound..<end.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
                        publishedAt = parseISO8601(raw)
                    }
                    break
                }
                searchStart = after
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
    case noChecksum, mismatch, wrongApp, unsigned, rateLimited, untrustedSource
    case serverError(Int)
    case readOnly(String)

    var message: String {
        switch self {
        case .noChecksum: return tr("This release has no checksum, so it can't be installed from here. Download it from the release page.")
        case .mismatch: return tr("The download didn't match its checksum, so it wasn't installed.")
        case .wrongApp: return tr("The download isn't this app, or isn't the version announced, so it wasn't installed.")
        case .unsigned: return tr("The downloaded app failed its signature check, so it wasn't installed.")
        case .rateLimited: return tr("GitHub rate limit reached. Try again in a few minutes.")
        case .untrustedSource: return tr("This update points to an untrusted address, so it wasn't downloaded.")
        case .serverError(let code): return tr("GitHub returned status %d. Try again later.", code)
        // macOS runs an app that is still where the browser put it from a
        // hidden copy, which can't be changed. Opening the moved app only
        // brings that copy forward, so it has to quit first.
        case .readOnly(let folder) where folder.contains("/AppTranslocation/"):
            return tr("Quit BurnRings, move it to the Applications folder and open it there. Then it can update itself.")
        case .readOnly(let folder): return tr("Can't replace the app in %@. Download the new version from the release page.", folder)
        }
    }
}

private final class TrustedUpdateRedirectDelegate: NSObject, URLSessionTaskDelegate {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest
    ) async -> URLRequest? {
        guard let url = request.url,
              UpdateCheck.isTrustedDownloadURL(url) || UpdateCheck.isTrustedAPIURL(url)
        else { return nil }
        return request
    }
}

private final class DownloadProgressDelegate: NSObject, URLSessionDownloadDelegate, @unchecked Sendable {
    private let allowLocalFiles: Bool
    private let onProgress: @Sendable (Double?) -> Void
    private let lastReported = OSAllocatedUnfairLock<Double>(initialState: -1)

    init(allowLocalFiles: Bool, onProgress: @escaping @Sendable (Double?) -> Void) {
        self.allowLocalFiles = allowLocalFiles
        self.onProgress = onProgress
    }

    func urlSession(
        _ session: URLSession,
        downloadTask: URLSessionDownloadTask,
        didWriteData bytesWritten: Int64,
        totalBytesWritten: Int64,
        totalBytesExpectedToWrite: Int64
    ) {
        guard totalBytesExpectedToWrite > 0 else {
            let shouldClear = lastReported.withLock { (last: inout Double) -> Bool in
                guard last != -2 else { return false }
                last = -2
                return true
            }
            if shouldClear { onProgress(nil) }
            return
        }
        let fraction = min(1, max(0, Double(totalBytesWritten) / Double(totalBytesExpectedToWrite)))
        let shouldEmit = lastReported.withLock { (last: inout Double) -> Bool in
            guard last < 0 || fraction >= 1 || abs(fraction - last) >= 0.02 else { return false }
            last = fraction
            return true
        }
        if shouldEmit { onProgress(fraction) }
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {}

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest
    ) async -> URLRequest? {
        guard let url = request.url else { return nil }
        if allowLocalFiles && url.isFileURL { return request }
        guard UpdateCheck.isTrustedDownloadURL(url) else { return nil }
        return request
    }
}

@MainActor
final class Updater: ObservableObject {
    static let shared = Updater()

    enum Phase: Equatable { case idle, checking, downloading, installing }

    @Published private(set) var phase = Phase.idle
    // A newer release that hasn't been skipped.
    @Published private(set) var offer: UpdateOffer?
    var available: UpdateOffer? { offer }
    // The latest release as of the last check that read one, newer or not.
    @Published private(set) var latest: UpdateOffer?
    @Published private(set) var lastChecked: Date?
    @Published private(set) var problem: String?
    // An error from an attempted install (distinct from transient background
    // check errors, which must not block a user clicking to install a cached offer).
    @Published private(set) var installProblem: String?
    // Download fraction in 0...1 while `phase == .downloading`, nil when unknown or idle.
    @Published private(set) var downloadProgress: Double?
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

    // Background timer cadence (15 minutes) and activation throttle (2 minutes).
    // Conditional ETag checks return HTTP 304 without consuming GitHub API quota,
    // and rate-limited networks fall back to github.com web redirects.
    static let backgroundCheckInterval: TimeInterval = 15 * 60
    static let backgroundCheckTolerance: TimeInterval = 60
    static let activationCheckThrottle: TimeInterval = 2 * 60

    private var timer: Timer?
    private var lastActivationCheckAttempt: Date?
    private let defaults = UserDefaults.standard
    // github.com sets cookies that live for a year. Kept, they would go out
    // again with every later check and tell one Mac from another.
    nonisolated static let session: URLSession = {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpCookieStorage = nil
        configuration.urlCredentialStorage = nil
        configuration.httpShouldSetCookies = false
        return URLSession(configuration: configuration, delegate: TrustedUpdateRedirectDelegate(), delegateQueue: nil)
    }()
    private static let checkedKey = "updates.lastChecked"
    private static let etagKey = "updates.latestETag"
    private static let cachedReleaseKey = "updates.latestReleaseJSON"
    private static let cachedOfferKey = "updates.latestOffer"
    private static let skippedKey = "updates.skippedVersion"
    private static let remindedKey = "updates.remindedVersion"
    private static let installingKey = "updates.installingVersion"
    private static let failedKey = "updates.failedVersion"
    private static let byItselfKey = "updates.installedByItself"
    // Starts the identifier of the notification that a version is out.
    nonisolated static let reminderID = "update-available-"

    private init() {
        let info = Bundle.main.infoDictionary ?? [:]
        current = info["CFBundleShortVersionString"] as? String ?? "0"
        fromSource = info["CFBundleShortVersionString"] == nil
        repository = info["UsageHubUpdateRepository"] as? String ?? "0xBigotry7/burnrings"
        released = info["UsageHubBuildOrigin"] as? String == "release"
        lastChecked = defaults.object(forKey: Self.checkedKey) as? Date
        if let failed = defaults.string(forKey: Self.failedKey), UpdateCheck.isNewer(failed, than: current) {
            failedVersion = failed
        } else {
            failedVersion = nil
            defaults.removeObject(forKey: Self.failedKey)
        }
        reopenedByItself = defaults.bool(forKey: Self.byItselfKey)
        defaults.removeObject(forKey: Self.byItselfKey)
        // Screenshots of the demo can show an update on offer.
        if CommandLine.arguments.contains("--demo"),
           let version = ProcessInfo.processInfo.environment["USAGE_HUB_DEMO_UPDATE"],
           let page = URL(string: "https://github.com/\(repository)/releases") {
            offer = UpdateOffer(version: version, publishedAt: nil, notes: [], page: page, archive: page, checksum: nil)
        } else {
            // What the last check found (whether via API or web fallback) holds
            // across relaunches until the next check is due.
            take(UpdateCheck.restoreCachedOffer(
                offerData: defaults.data(forKey: Self.cachedOfferKey),
                legacyReleaseData: defaults.data(forKey: Self.cachedReleaseKey)
            ))
        }
    }

    private func take(_ found: UpdateOffer?) {
        let trusted = found.flatMap { UpdateCheck.isTrustedOffer($0) ? $0 : nil }
        latest = trusted
        // A copy run from source can't be replaced by a release.
        let nextOffer = fromSource ? nil : UpdateCheck.offer(of: trusted, current: current, skipped: defaults.string(forKey: Self.skippedKey))
        if nextOffer?.version != offer?.version {
            installProblem = nil
        }
        offer = nextOffer
    }

    private func storeCachedOffer(_ found: UpdateOffer?) {
        if let found, let encoded = UpdateCheck.encodeCachedOffer(found) {
            defaults.set(encoded, forKey: Self.cachedOfferKey)
        } else {
            defaults.removeObject(forKey: Self.cachedOfferKey)
        }
    }

    var mode: UpdateMode {
        let stored = UpdateMode(rawValue: defaults.string(forKey: UpdateMode.preferenceKey) ?? "") ?? .remind
        return stored == .install && !released ? .remind : stored
    }

    // The choices this copy offers: no installing by itself unless released.
    var modes: [UpdateMode] { released ? UpdateMode.allCases : [.remind, .manual] }

    var versionText: String { fromSource ? tr("Development build") : tr("Version %@", current) }

    // True when an available offer can be downloaded, verified and installed in
    // one click directly from the main window or popover.
    var canInstallDirectly: Bool {
        guard !fromSource, Bundle.main.bundleURL.pathExtension == "app",
              let offer, offer.checksum != nil, UpdateCheck.isTrustedOffer(offer)
        else { return false }
        return true
    }

    func installAvailableUpdate() async {
        guard let offer else { return }
        await install(offer)
    }

    func start() {
        guard NetworkConsent.allowsFeeds, timer == nil, !fromSource else { return }
        reportLastInstall()
        timer = Timer.scheduledTimer(withTimeInterval: Self.backgroundCheckInterval, repeats: true) { [weak self] _ in
            Task { @MainActor [weak self] in await self?.checkIfDue() }
        }
        timer?.tolerance = Self.backgroundCheckTolerance
        Task { await checkIfDue() }
    }

    func stop() {
        timer?.invalidate()
        timer = nil
    }

    // Every 15 minutes in the background, unless checking is left to the user.
    // An update found while set to install waits until the app isn't in use,
    // and gives way to a newer one that comes out meanwhile.
    func checkIfDue() async {
        guard NetworkConsent.allowsFeeds, !fromSource, phase == .idle, mode != .manual else { return }
        if !UpdateCheck.isCheckDue(lastChecked: lastChecked, interval: Self.backgroundCheckInterval) {
            if let offer { await installUnasked(offer) }
        } else {
            await check(asked: false)
        }
    }

    // Near-instant check when the user activates BurnRings or opens the main
    // window, throttled to at most once every 2 minutes. Strictly gated by
    // network consent, idle phase, non-manual mode, and bundled builds.
    func checkOnActivation() {
        guard !ProcessInfo.processInfo.arguments.contains("--demo"),
              NetworkConsent.allowsFeeds,
              !fromSource,
              phase == .idle,
              mode != .manual
        else { return }
        let now = Date.now
        guard UpdateCheck.shouldCheckOnActivation(
            lastChecked: lastChecked,
            lastAttempt: lastActivationCheckAttempt,
            now: now,
            throttle: Self.activationCheckThrottle
        ) else { return }
        lastActivationCheckAttempt = now
        Task { await check(asked: false) }
    }

    private func installUnasked(_ offer: UpdateOffer) async {
        let inUse = NSApp.isActive || NSApp.windows.contains { $0.isVisible && $0.styleMask.contains(.titled) }
        guard UpdateCheck.installsByItself(offer.version, mode: mode, inUse: inUse, failed: failedVersion) else { return }
        await install(offer, byItself: true)
    }

    // `asked` is a click on Check for updates: it shows a skipped version
    // again and doesn't send a notification, since the page already shows it.
    func check(asked: Bool) async {
        guard NetworkConsent.allowsFeeds else { return }
        guard phase == .idle,
              UpdateCheck.isTrustedRepository(repository),
              let url = URL(string: "https://api.github.com/repos/\(repository)/releases/latest"),
              UpdateCheck.isTrustedAPIURL(url)
        else { return }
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
                do {
                    found = try UpdateCheck.offer(from: cached)
                } catch {
                    defaults.removeObject(forKey: Self.etagKey)
                    defaults.removeObject(forKey: Self.cachedReleaseKey)
                    throw error
                }
            } else if (200..<300).contains(status) {
                found = try UpdateCheck.offer(from: data)
                if let etag = http?.value(forHTTPHeaderField: "ETag"), !etag.isEmpty {
                    defaults.set(etag, forKey: Self.etagKey)
                    defaults.set(data, forKey: Self.cachedReleaseKey)
                } else {
                    defaults.removeObject(forKey: Self.etagKey)
                    defaults.removeObject(forKey: Self.cachedReleaseKey)
                }
            } else if status == 404 {
                // 404: the repository has no releases yet.
                defaults.removeObject(forKey: Self.etagKey)
                defaults.removeObject(forKey: Self.cachedReleaseKey)
                found = nil
            } else if status == 403 || status == 429 {
                // Shared NAT/proxy IPs frequently exhaust unauthenticated api.github.com
                // quota (60 req/hr). Fall back to github.com's public release endpoints.
                found = try await fetchLatestViaWeb()
                defaults.removeObject(forKey: Self.etagKey)
                defaults.removeObject(forKey: Self.cachedReleaseKey)
            } else if (300..<400).contains(status) {
                throw UpdateFailure.untrustedSource
            } else {
                throw UpdateFailure.serverError(status)
            }
            storeCachedOffer(found)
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
        guard UpdateCheck.isTrustedRepository(repository),
              let latestURL = URL(string: "https://github.com/\(repository)/releases/latest"),
              UpdateCheck.isTrustedPageURL(latestURL)
        else { throw UpdateFailure.rateLimited }
        var latestReq = URLRequest(url: latestURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20)
        latestReq.setValue("AI-Usage-Dashboard-Menu-Bar/\(current)", forHTTPHeaderField: "User-Agent")
        let (_, latestResp) = try await Self.session.data(for: latestReq)
        guard let latestHTTP = latestResp as? HTTPURLResponse else { throw UpdateFailure.rateLimited }
        if latestHTTP.statusCode == 404 { return nil }
        if (300..<400).contains(latestHTTP.statusCode) { throw UpdateFailure.untrustedSource }
        guard (200..<300).contains(latestHTTP.statusCode) else {
            throw latestHTTP.statusCode == 429 ? UpdateFailure.rateLimited : UpdateFailure.serverError(latestHTTP.statusCode)
        }
        guard let tag = UpdateCheck.tag(fromReleaseURL: latestHTTP.url) else { return nil }

        guard let assetsURL = URL(string: "https://github.com/\(repository)/releases/expanded_assets/\(tag)"),
              UpdateCheck.isTrustedPageURL(assetsURL)
        else { return nil }
        var assetsReq = URLRequest(url: assetsURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20)
        assetsReq.setValue("AI-Usage-Dashboard-Menu-Bar/\(current)", forHTTPHeaderField: "User-Agent")
        let (assetsData, assetsResp) = try await Self.session.data(for: assetsReq)
        guard let assetsHTTP = assetsResp as? HTTPURLResponse else { throw UpdateFailure.serverError(0) }
        if (300..<400).contains(assetsHTTP.statusCode) { throw UpdateFailure.untrustedSource }
        guard (200..<300).contains(assetsHTTP.statusCode) else {
            throw assetsHTTP.statusCode == 429 ? UpdateFailure.rateLimited : UpdateFailure.serverError(assetsHTTP.statusCode)
        }
        let html = String(decoding: assetsData, as: UTF8.self)
        var atomXML: String?
        if let atomURL = URL(string: "https://github.com/\(repository)/releases.atom"),
           UpdateCheck.isTrustedPageURL(atomURL) {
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
        guard NetworkConsent.allowsFeeds else { return }
        guard phase == .idle else { return }
        problem = nil
        installProblem = nil
        downloadProgress = nil
        phase = .downloading
        var staged: URL?
        do {
            guard !fromSource, Bundle.main.bundleURL.pathExtension == "app" else {
                throw UpdateFailure.readOnly(Bundle.main.bundleURL.deletingLastPathComponent().path)
            }
            guard offer.checksum != nil else { throw UpdateFailure.noChecksum }
            guard UpdateCheck.isTrustedOffer(offer) else { throw UpdateFailure.untrustedSource }
            // Before the download: a folder that can't be written won't take it.
            let folder = Bundle.main.bundleURL.deletingLastPathComponent()
            guard FileManager.default.isWritableFile(atPath: folder.path) else { throw UpdateFailure.readOnly(folder.path) }
            let app = try await Self.stage(
                offer,
                bundleID: Bundle.main.bundleIdentifier ?? "",
                team: Self.signingTeam(of: Bundle.main.bundleURL),
                onProgress: { [weak self] fraction in
                    Task { @MainActor [weak self] in
                        guard let self, self.phase == .downloading else { return }
                        self.downloadProgress = fraction
                    }
                }
            )
            staged = app
            downloadProgress = nil
            phase = .installing
            try handOver(to: app, version: offer.version, byItself: byItself)
        } catch {
            if let staged { Self.discard(staged) }
            downloadProgress = nil
            phase = .idle
            let message = (error as? UpdateFailure)?.message ?? error.localizedDescription
            problem = message
            installProblem = message
            // Not tried again every hour; Update now still tries.
            if byItself { noteFailed(offer.version) }
        }
    }

    // The new app, unpacked into a folder of its own once it has passed every
    // check: trusted HTTPS host, checksum, bundle identifier and version, signature.
    //
    // The checksum and an ad-hoc signature only show that the download is
    // whole; that it is ours rests on the GitHub release it came from. A copy
    // signed by a developer team asks for more: the same team's signature.
    nonisolated static func stage(
        _ offer: UpdateOffer,
        bundleID: String,
        team: String?,
        allowLocalFiles: Bool = false,
        onProgress: (@Sendable (Double?) -> Void)? = nil
    ) async throws -> URL {
        guard let checksumURL = offer.checksum else { throw UpdateFailure.noChecksum }
        func isAllowedDownload(_ url: URL) -> Bool {
            (allowLocalFiles && url.isFileURL) || UpdateCheck.isTrustedDownloadURL(url)
        }
        func isAllowedPage(_ url: URL) -> Bool {
            (allowLocalFiles && url.isFileURL) || UpdateCheck.isTrustedPageURL(url)
        }
        guard isAllowedPage(offer.page), isAllowedDownload(offer.archive), isAllowedDownload(checksumURL) else {
            throw UpdateFailure.untrustedSource
        }

        var sumReq = URLRequest(url: checksumURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 30)
        sumReq.setValue("AI-Usage-Dashboard-Menu-Bar", forHTTPHeaderField: "User-Agent")
        let (sum, sumResponse) = try await session.data(for: sumReq)
        try requireSuccess(sumResponse)
        guard sum.count <= 65_536,
              let expected = UpdateCheck.digest(in: String(decoding: sum, as: UTF8.self))
        else { throw UpdateFailure.noChecksum }

        var archiveReq = URLRequest(url: offer.archive, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 300)
        archiveReq.setValue("AI-Usage-Dashboard-Menu-Bar", forHTTPHeaderField: "User-Agent")
        let (downloaded, response): (URL, URLResponse)
        if let onProgress {
            let progressDelegate = DownloadProgressDelegate(allowLocalFiles: allowLocalFiles, onProgress: onProgress)
            (downloaded, response) = try await session.download(for: archiveReq, delegate: progressDelegate)
        } else {
            (downloaded, response) = try await session.download(for: archiveReq)
        }
        try requireSuccess(response)
        let files = FileManager.default
        let folder = files.temporaryDirectory.appendingPathComponent("ai-usage-update-\(UUID().uuidString)", isDirectory: true)
        let unpacked = folder.appendingPathComponent("app", isDirectory: true)
        var passed = false
        defer { if !passed { try? files.removeItem(at: folder) } }
        try files.createDirectory(at: unpacked, withIntermediateDirectories: true)
        let zip = folder.appendingPathComponent("update.zip")
        try files.moveItem(at: downloaded, to: zip)
        let actualDigest = try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<String, any Error>) in
            DispatchQueue.global(qos: .userInitiated).async {
                continuation.resume(with: Result { try UpdateCheck.sha256(of: zip) })
            }
        }
        guard actualDigest == expected else { throw UpdateFailure.mismatch }
        try await runAsync("/usr/bin/ditto", ["-x", "-k", zip.path, unpacked.path])
        let apps = try files.contentsOfDirectory(
            at: unpacked,
            includingPropertiesForKeys: nil,
            options: [.skipsHiddenFiles]
        ).filter { $0.pathExtension == "app" }
        guard apps.count == 1, let app = apps.first,
              let info = NSDictionary(contentsOf: app.appendingPathComponent("Contents/Info.plist")),
              info["CFBundleIdentifier"] as? String == bundleID,
              info["CFBundleShortVersionString"] as? String == offer.version
        else { throw UpdateFailure.wrongApp }
        let signer = team.map { ["-R", "=anchor apple generic and certificate leaf[subject.OU] = \"\($0)\""] } ?? []
        do {
            try await runAsync("/usr/bin/codesign", ["--verify", "--deep", "--strict"] + signer + [app.path])
        } catch {
            throw UpdateFailure.unsigned
        }
        passed = true
        return app
    }

    // A release pulled after it was offered answers 404, and its error page
    // is neither a checksum nor a zip. A 3xx means our redirect delegate refused
    // an untrusted redirect target.
    nonisolated private static func requireSuccess(_ response: URLResponse) throws {
        guard let http = response as? HTTPURLResponse else { return }
        if (200..<300).contains(http.statusCode) { return }
        if (300..<400).contains(http.statusCode) { throw UpdateFailure.untrustedSource }
        if http.statusCode == 403 || http.statusCode == 429 { throw UpdateFailure.rateLimited }
        throw UpdateFailure.serverError(http.statusCode)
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

    nonisolated static func runAsync(_ tool: String, _ arguments: [String], timeout: TimeInterval = 120) async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, any Error>) in
            let process = Process()
            process.executableURL = URL(fileURLWithPath: tool)
            process.arguments = arguments
            process.standardInput = FileHandle.nullDevice
            process.standardOutput = FileHandle.nullDevice
            process.standardError = FileHandle.nullDevice
            let settled = OSAllocatedUnfairLock<Bool>(initialState: false)
            let finish: @Sendable (Result<Void, any Error>) -> Void = { result in
                let first = settled.withLock { (done: inout Bool) -> Bool in
                    guard !done else { return false }
                    done = true
                    return true
                }
                guard first else { return }
                continuation.resume(with: result)
            }
            process.terminationHandler = { ended in
                if ended.terminationStatus == 0 {
                    finish(.success(()))
                } else {
                    finish(.failure(CocoaError(.executableLoad)))
                }
            }
            do {
                try process.run()
            } catch {
                finish(.failure(error))
                return
            }
            let pid = process.processIdentifier
            DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + timeout) {
                let timedOut = settled.withLock { (done: inout Bool) -> Bool in
                    guard !done else { return false }
                    done = true
                    return true
                }
                guard timedOut else { return }
                if pid > 0 {
                    Darwin.kill(-pid, SIGKILL)
                    Darwin.kill(pid, SIGKILL)
                }
                continuation.resume(throwing: CocoaError(.executableLoad))
            }
        }
    }

    // Waits for the app to quit (bounded so a vetoed or stuck quit never leaves
    // an orphan handover script waiting forever) and its collector to let go of
    // the port, then copies the new app in beside the old one and swaps the two
    // by renaming, so that being cut short during the copy leaves the old app
    // where it was. The old copy is deleted once the new one has opened, and put
    // back if that won't open. The arguments after the port are the command that
    // opens an app.
    nonisolated static let handOverScript = """
        pid="$1"; new="$2"; target="$3"; port="$4"; shift 4
        staging="$(dirname "$(dirname "$new")")"
        copy="$target.new"
        started_copy=0
        cleanup() {
          if [ "$started_copy" -eq 1 ]; then rm -rf "$copy"; fi
          case "$staging" in
            ""|"/"|"/tmp"|"/private/tmp"|"/var"|"/private/var"|"/Applications"|"$HOME") ;;
            *) rm -rf "$staging" ;;
          esac
        }
        trap cleanup EXIT
        case "$pid" in
          ''|*[!0-9]*) exit 1 ;;
        esac
        [ -d "$new" ] && [ -d "$target" ] || exit 1
        max_p="${USAGE_HUB_HANDOVER_PID_TICKS:-150}"
        case "$max_p" in
          ''|*[!0-9]*) max_p=150 ;;
        esac
        p=0
        while [ "$p" -lt "$max_p" ] && kill -0 "$pid" 2>/dev/null; do sleep 0.2; p=$((p+1)); done
        if kill -0 "$pid" 2>/dev/null; then exit 1; fi
        case "$port" in
          ''|*[!0-9]*) ;;
          *)
            if [ "$port" -ge 1 ] && [ "$port" -le 65535 ]; then
              n=0
              while [ "$n" -lt 75 ] && /usr/sbin/lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1; do sleep 0.2; n=$((n+1)); done
            fi
            ;;
        esac
        old="$target.previous"
        started_copy=1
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
        """

    private func handOver(to staged: URL, version: String, byItself: Bool) throws {
        let target = Bundle.main.bundleURL
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/bin/sh")
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        // `-g` leaves the app in the background.
        // The port the app's collector has; a new copy can't start its own until it's gone.
        process.arguments = ["-c", Self.handOverScript, "update", String(ProcessInfo.processInfo.processIdentifier),
                             staged.path, target.path, String(collectorPort), "/usr/bin/open"] + (byItself ? ["-g"] : [])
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
            failedVersion = nil
            installProblem = nil
            defaults.removeObject(forKey: Self.failedKey)
            if defaults.string(forKey: Self.skippedKey) == version {
                defaults.removeObject(forKey: Self.skippedKey)
            }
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
            SettingsPullDownMenu(
                options: updater.modes,
                selection: Binding(
                    get: { updater.mode },
                    set: { storedMode = $0.rawValue }
                ),
                title: \.title,
                accessibilityLabel: tr("When a new version is out")
            )
            .help(mode.help)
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
        // With no release on record, or only one older than this copy, there is
        // nothing to be up to date with.
        guard let latest = UpdateCheck.named(updater.latest, current: updater.current) else { return tr("Checked %@", when) }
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
                Button(installTitle) { Task { await updater.installAvailableUpdate() } }
                    .monospacedDigit()
                    .buttonStyle(.borderedProminent)
                    .disabled(updater.phase != .idle)
            }
            if updater.phase == .downloading, let progress = updater.downloadProgress {
                ProgressView(value: progress)
                    .progressViewStyle(.linear)
                    .controlSize(.small)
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
                if UpdateCheck.isTrustedPageURL(offer.page) {
                    Link(tr("Release page"), destination: offer.page).font(.system(size: 12))
                }
            }
        }
    }

    private var installTitle: String {
        switch updater.phase {
        case .downloading:
            if let progress = updater.downloadProgress {
                return tr("Downloading %@", formatPercent(progress * 100))
            }
            return tr("Downloading…")
        case .installing: return tr("Installing…")
        default: return tr("Update now")
        }
    }
}
