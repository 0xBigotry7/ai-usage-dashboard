import UserNotifications
import XCTest
@testable import UsageMenuBar

final class UpdaterTests: XCTestCase {
    func testWebFallbackParsesTagExpandedAssetsAndAtomDate() throws {
        XCTAssertEqual(
            UpdateCheck.tag(fromReleaseURL: URL(string: "https://github.com/0xBigotry7/burnrings/releases/tag/v0.10.2")),
            "v0.10.2"
        )
        XCTAssertNil(UpdateCheck.tag(fromReleaseURL: URL(string: "https://github.com/0xBigotry7/burnrings/releases")))
        let html = """
        <li><a href="/0xBigotry7/burnrings/releases/download/v0.10.3/AI-Usage-Dashboard-Menu-Bar-0.10.3-adhoc.zip">zip</a></li>
        <li><a href="/0xBigotry7/burnrings/releases/download/v0.10.3/AI-Usage-Dashboard-Menu-Bar-0.10.3-adhoc.zip.sha256">sha</a></li>
        """
        let atom = """
        <feed><entry><link href="https://github.com/0xBigotry7/burnrings/releases/tag/v0.10.3"/><updated>2026-12-23T12:00:00Z</updated></entry></feed>
        """
        let offer = try XCTUnwrap(UpdateCheck.offer(
            fromWebTag: "v0.10.3",
            repository: "0xBigotry7/burnrings",
            expandedAssetsHTML: html,
            atomXML: atom
        ))
        XCTAssertEqual(offer.version, "0.10.3")
        XCTAssertEqual(offer.page.absoluteString, "https://github.com/0xBigotry7/burnrings/releases/tag/v0.10.3")
        XCTAssertEqual(offer.archive.absoluteString, "https://github.com/0xBigotry7/burnrings/releases/download/v0.10.3/AI-Usage-Dashboard-Menu-Bar-0.10.3-adhoc.zip")
        XCTAssertEqual(offer.checksum?.absoluteString, "https://github.com/0xBigotry7/burnrings/releases/download/v0.10.3/AI-Usage-Dashboard-Menu-Bar-0.10.3-adhoc.zip.sha256")
        XCTAssertNotNil(offer.publishedAt)
    }

    func testNotificationsNotAllowedErrorIsDetected() {
        let denied = NSError(domain: UNErrorDomain, code: UNError.Code.notificationsNotAllowed.rawValue)
        let other = NSError(domain: NSURLErrorDomain, code: NSURLErrorBadServerResponse)
        XCTAssertTrue(UsageStore.isNotificationsNotAllowedError(denied))
        XCTAssertFalse(UsageStore.isNotificationsNotAllowedError(other))
    }

    func testVersionsCompareNumberByNumber() {
        XCTAssertTrue(UpdateCheck.isNewer("v0.10.3", than: "0.10.2"))
        XCTAssertTrue(UpdateCheck.isNewer("0.10.0", than: "0.9.9"))
        XCTAssertTrue(UpdateCheck.isNewer("1.0", than: "0.99.1"))
        XCTAssertFalse(UpdateCheck.isNewer("0.10.2", than: "0.10.2"))
        XCTAssertFalse(UpdateCheck.isNewer("0.10", than: "0.10.0"))
        XCTAssertFalse(UpdateCheck.isNewer("0.9.9", than: "0.10.0"))
        XCTAssertTrue(UpdateCheck.isNewer("0.11.0-beta.1", than: "0.10.2"))
        XCTAssertFalse(UpdateCheck.isNewer("nightly", than: "0.10.2"))
    }

    func testSemVerPrereleaseVersionComparison() {
        // Stable release beats its own release candidate.
        XCTAssertTrue(UpdateCheck.isNewer("1.0.0", than: "1.0.0-rc.1"))
        XCTAssertTrue(UpdateCheck.isNewer("v1.0.0", than: "1.0.0-rc.2"))
        XCTAssertFalse(UpdateCheck.isNewer("1.0.0-rc.1", than: "1.0.0"))
        // Prerelease ordering: numeric identifiers compare numerically; rc > beta > alpha.
        XCTAssertTrue(UpdateCheck.isNewer("1.0.0-rc.2", than: "1.0.0-rc.1"))
        XCTAssertTrue(UpdateCheck.isNewer("1.0.0-rc.10", than: "1.0.0-rc.2"))
        XCTAssertTrue(UpdateCheck.isNewer("1.0.0-rc.1", than: "1.0.0-beta.9"))
        XCTAssertTrue(UpdateCheck.isNewer("1.0.0-alpha.1", than: "1.0.0-alpha"))
        XCTAssertTrue(UpdateCheck.isNewer("1.0.0-alpha", than: "1.0.0-1"))
        XCTAssertFalse(UpdateCheck.isNewer("1.0.0-rc.1", than: "1.0.0-rc.1"))
        // Build metadata does not affect precedence; malformed versions are rejected.
        XCTAssertFalse(UpdateCheck.isNewer("1.0.0+build.2", than: "1.0.0+build.1"))
        XCTAssertFalse(UpdateCheck.isNewer("1.0.0-", than: "0.9.0"))
        XCTAssertFalse(UpdateCheck.isNewer("-1.0.0", than: "0.1.0"))
    }

    func testLatestReleaseGivesTheAppZipItsChecksumAndTheChangeTitles() throws {
        let json = """
        {"tag_name":"v0.10.3","html_url":"https://github.com/o/r/releases/tag/v0.10.3",
         "published_at":"2026-12-20T08:00:00Z","draft":false,"prerelease":false,
         "body":"## What's Changed\\n* Give the desktop window a sidebar by @someone in https://github.com/o/r/pull/58\\n* Fix the dots by @someone in https://github.com/o/r/pull/60\\n\\n## New Contributors\\n* @someone made their first contribution in https://github.com/o/r/pull/58\\n\\n**Full Changelog**: https://github.com/o/r/compare/v0.10.2...v0.10.3",
         "assets":[
          {"name":"AI-Usage-Dashboard-Menu-Bar-0.10.3-adhoc.zip.sha256","browser_download_url":"https://github.com/o/r/releases/download/v0.10.3/AI-Usage-Dashboard-Menu-Bar-0.10.3-adhoc.zip.sha256"},
          {"name":"AI-Usage-Dashboard-Menu-Bar-0.10.3-adhoc.zip","browser_download_url":"https://objects.githubusercontent.com/release/a.zip"}]}
        """
        let offer = try XCTUnwrap(UpdateCheck.offer(from: Data(json.utf8)))
        XCTAssertEqual(offer.version, "0.10.3")
        XCTAssertEqual(offer.archive.absoluteString, "https://objects.githubusercontent.com/release/a.zip")
        XCTAssertEqual(offer.checksum?.absoluteString, "https://github.com/o/r/releases/download/v0.10.3/AI-Usage-Dashboard-Menu-Bar-0.10.3-adhoc.zip.sha256")
        XCTAssertEqual(offer.notes, ["Give the desktop window a sidebar", "Fix the dots"])
        XCTAssertNotNil(offer.publishedAt)
    }

    func testStrictHTTPSAndTrustedGitHubHostValidation() throws {
        for trusted in [
            "https://github.com/o/r/releases/download/v1.0.0/app.zip",
            "https://objects.githubusercontent.com/github-production-release-asset/app.zip",
            "https://release-assets.githubusercontent.com/github-production-release-asset/app.zip",
        ] {
            XCTAssertTrue(UpdateCheck.isTrustedDownloadURL(try XCTUnwrap(URL(string: trusted))), trusted)
        }
        XCTAssertTrue(UpdateCheck.isTrustedPageURL(try XCTUnwrap(URL(string: "https://github.com/o/r/releases/tag/v1.0.0"))))
        XCTAssertFalse(UpdateCheck.isTrustedPageURL(try XCTUnwrap(URL(string: "https://objects.githubusercontent.com/a"))))

        for untrusted in [
            "http://github.com/o/r/releases/download/v1.0.0/app.zip",
            "https://example.com/app.zip",
            "https://github.com.evil.test/o/r/app.zip",
            "https://user@github.com/o/r/app.zip",
            "https://github.com:8443/o/r/app.zip",
            "file:///tmp/app.zip",
        ] {
            let url = try XCTUnwrap(URL(string: untrusted))
            XCTAssertFalse(UpdateCheck.isTrustedDownloadURL(url), untrusted)
            XCTAssertFalse(UpdateCheck.isTrustedPageURL(url), untrusted)
        }

        // Release JSON with untrusted archive host is rejected outright.
        let badArchiveJSON = """
        {"tag_name":"v1.0.0","html_url":"https://github.com/o/r/releases/tag/v1.0.0","assets":[
          {"name":"AI-Usage-Dashboard-Menu-Bar-1.0.0-adhoc.zip","browser_download_url":"https://example.com/a.zip"}]}
        """
        XCTAssertNil(try UpdateCheck.offer(from: Data(badArchiveJSON.utf8)))

        // Release JSON with untrusted checksum host drops the checksum URL so it cannot be fetched.
        let badChecksumJSON = """
        {"tag_name":"v1.0.0","html_url":"https://github.com/o/r/releases/tag/v1.0.0","assets":[
          {"name":"AI-Usage-Dashboard-Menu-Bar-1.0.0-adhoc.zip","browser_download_url":"https://github.com/o/r/releases/download/v1.0.0/AI-Usage-Dashboard-Menu-Bar-1.0.0-adhoc.zip"},
          {"name":"AI-Usage-Dashboard-Menu-Bar-1.0.0-adhoc.zip.sha256","browser_download_url":"https://example.com/a.zip.sha256"}]}
        """
        let partial = try XCTUnwrap(UpdateCheck.offer(from: Data(badChecksumJSON.utf8)))
        XCTAssertNil(partial.checksum)

        // Web fallback ignores links belonging to other repositories and avoids tag prefix collisions.
        let html = """
        <a href="/evil/repo/releases/download/v1.0/AI-Usage-Dashboard-Menu-Bar-1.0-adhoc.zip">bad</a>
        <a href="/o/r/releases/download/v1.0/AI-Usage-Dashboard-Menu-Bar-1.0-adhoc.zip">good</a>
        """
        let atom = """
        <feed>
          <entry><link href="https://github.com/o/r/releases/tag/v1.0.1"/><updated>2026-12-26T00:00:00Z</updated></entry>
          <entry><link href="https://github.com/o/r/releases/tag/v1.0"/><updated>2026-12-20T00:00:00Z</updated></entry>
        </feed>
        """
        let webOffer = try XCTUnwrap(UpdateCheck.offer(fromWebTag: "v1.0", repository: "o/r", expandedAssetsHTML: html, atomXML: atom))
        XCTAssertEqual(webOffer.archive.absoluteString, "https://github.com/o/r/releases/download/v1.0/AI-Usage-Dashboard-Menu-Bar-1.0-adhoc.zip")
        XCTAssertEqual(webOffer.publishedAt, parseISO8601("2026-12-20T00:00:00Z"))
        XCTAssertNil(UpdateCheck.offer(fromWebTag: "v1.0", repository: "../bad", expandedAssetsHTML: html, atomXML: nil))
    }

    func testWebFallbackOfferCachesCleanlyAcrossRelaunches() throws {
        let html = """
        <li><a href="/0xBigotry7/burnrings/releases/download/v1.0.0/AI-Usage-Dashboard-Menu-Bar-1.0.0-adhoc.zip">zip</a></li>
        <li><a href="/0xBigotry7/burnrings/releases/download/v1.0.0/AI-Usage-Dashboard-Menu-Bar-1.0.0-adhoc.zip.sha256">sha</a></li>
        """
        let atom = """
        <feed><entry><link href="https://github.com/0xBigotry7/burnrings/releases/tag/v1.0.0"/><updated>2026-12-27T12:00:00Z</updated></entry></feed>
        """
        let webOffer = try XCTUnwrap(UpdateCheck.offer(
            fromWebTag: "v1.0.0",
            repository: "0xBigotry7/burnrings",
            expandedAssetsHTML: html,
            atomXML: atom
        ))
        let encoded = try XCTUnwrap(UpdateCheck.encodeCachedOffer(webOffer))
        let decoded = try XCTUnwrap(UpdateCheck.decodeCachedOffer(encoded))
        XCTAssertEqual(decoded, webOffer)

        // Web-fallback cached offer takes precedence over an older API JSON cache.
        let legacyJSON = Data("""
        {"tag_name":"v0.12.0","html_url":"https://github.com/0xBigotry7/burnrings/releases/tag/v0.12.0",
         "assets":[{"name":"AI-Usage-Dashboard-Menu-Bar-0.12.0-adhoc.zip",
                    "browser_download_url":"https://github.com/0xBigotry7/burnrings/releases/download/v0.12.0/AI-Usage-Dashboard-Menu-Bar-0.12.0-adhoc.zip"}]}
        """.utf8)
        XCTAssertEqual(UpdateCheck.restoreCachedOffer(offerData: encoded, legacyReleaseData: legacyJSON)?.version, "1.0.0")
        XCTAssertEqual(UpdateCheck.restoreCachedOffer(offerData: nil, legacyReleaseData: legacyJSON)?.version, "0.12.0")

        // Untrusted offers are refused when encoding or decoding from cache.
        let bad = UpdateOffer(
            version: "1.0.0", publishedAt: nil, notes: [],
            page: URL(string: "https://example.com/release")!,
            archive: URL(string: "https://example.com/a.zip")!,
            checksum: URL(string: "https://example.com/a.zip.sha256")
        )
        XCTAssertNil(UpdateCheck.encodeCachedOffer(bad))
        let rawBad = try JSONEncoder().encode(bad)
        XCTAssertNil(UpdateCheck.decodeCachedOffer(rawBad))
    }

    func testAReleaseWithoutTheAppZipOffersNothing() throws {
        let json = """
        {"tag_name":"v0.10.3","html_url":"https://github.com/o/r/releases/tag/v0.10.3","assets":[]}
        """
        XCTAssertNil(try UpdateCheck.offer(from: Data(json.utf8)))
    }

    func testChecksumFilesAreReadAsTheirFirstWord() {
        let hex = String(repeating: "ab", count: 32)
        XCTAssertEqual(UpdateCheck.digest(in: "\(hex.uppercased())  AI-Usage-Dashboard-Menu-Bar-0.10.3-adhoc.zip\n"), hex)
        XCTAssertNil(UpdateCheck.digest(in: "not a checksum"))
        XCTAssertNil(UpdateCheck.digest(in: ""))
    }

    func testChecksumOfAFileMatchesShasum() throws {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("update-checksum-\(UUID().uuidString)")
        try Data("abc".utf8).write(to: file)
        defer { try? FileManager.default.removeItem(at: file) }
        XCTAssertEqual(try UpdateCheck.sha256(of: file), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
    }

    // A signed stand-in for a release, served from files: staging accepts it,
    // and refuses it with a wrong checksum or another app's identifier.
    func testStagingChecksTheDownloadBeforeUsingIt() async throws {
        let files = FileManager.default
        let folder = files.temporaryDirectory.appendingPathComponent("update-stage-\(UUID().uuidString)", isDirectory: true)
        defer { try? files.removeItem(at: folder) }
        let app = folder.appendingPathComponent("AI Usage Dashboard Menu Bar.app")
        try files.createDirectory(at: app.appendingPathComponent("Contents/MacOS"), withIntermediateDirectories: true)
        try files.copyItem(atPath: "/usr/bin/true", toPath: app.appendingPathComponent("Contents/MacOS/UsageMenuBar").path)
        let info: NSDictionary = ["CFBundleIdentifier": "dev.test.updater", "CFBundleShortVersionString": "9.9.9",
                                  "CFBundleExecutable": "UsageMenuBar", "CFBundlePackageType": "APPL"]
        try info.write(to: app.appendingPathComponent("Contents/Info.plist"))
        try shell("/usr/bin/codesign", "--force", "--sign", "-", app.path)
        let zip = folder.appendingPathComponent("AI-Usage-Dashboard-Menu-Bar-9.9.9-adhoc.zip")
        try shell("/usr/bin/ditto", "-c", "-k", "--keepParent", app.path, zip.path)
        let sum = folder.appendingPathComponent(zip.lastPathComponent + ".sha256")
        try "\(UpdateCheck.sha256(of: zip))  \(zip.lastPathComponent)\n".write(to: sum, atomically: true, encoding: .utf8)
        let offer = UpdateOffer(version: "9.9.9", publishedAt: nil, notes: [],
                                page: URL(string: "https://github.com/0xBigotry7/burnrings/releases/tag/v9.9.9")!,
                                archive: zip, checksum: sum)

        // Default staging rejects file:// and untrusted hosts before downloading.
        await assertStaging(offer, bundleID: "dev.test.updater", allowLocalFiles: false, fails: .untrustedSource)
        let untrustedOffer = UpdateOffer(
            version: "9.9.9", publishedAt: nil, notes: [],
            page: URL(string: "https://github.com/0xBigotry7/burnrings/releases/tag/v9.9.9")!,
            archive: URL(string: "http://github.com/0xBigotry7/burnrings/releases/download/v9.9.9/a.zip")!,
            checksum: URL(string: "https://example.com/a.zip.sha256")
        )
        await assertStaging(untrustedOffer, bundleID: "dev.test.updater", allowLocalFiles: false, fails: .untrustedSource)

        let staged = try await Updater.stage(offer, bundleID: "dev.test.updater", team: nil, allowLocalFiles: true)
        XCTAssertEqual(staged.lastPathComponent, "AI Usage Dashboard Menu Bar.app")
        XCTAssertNil(Updater.signingTeam(of: staged))
        Updater.discard(staged)
        XCTAssertFalse(files.fileExists(atPath: staged.path))

        // Nothing is left behind when a check fails.
        let before = try stagingFolders()
        await assertStaging(offer, bundleID: "dev.someone.else", allowLocalFiles: true, fails: .wrongApp)
        // A copy signed by a team takes nothing that team didn't sign.
        await assertStaging(offer, bundleID: "dev.test.updater", team: "ABCDE12345", allowLocalFiles: true, fails: .unsigned)
        try "\(String(repeating: "0", count: 64))  \(zip.lastPathComponent)\n".write(to: sum, atomically: true, encoding: .utf8)
        await assertStaging(offer, bundleID: "dev.test.updater", allowLocalFiles: true, fails: .mismatch)
        XCTAssertEqual(try stagingFolders(), before)
    }

    // The script that swaps the copies, with `true` or `false` in place of
    // the command that opens the app.
    func testTheOldCopyComesBackWhenTheNewOneDoesNotOpen() throws {
        let files = FileManager.default
        for opens in [true, false] {
            let folder = files.temporaryDirectory.appendingPathComponent("hand-over-\(UUID().uuidString)", isDirectory: true)
            defer { try? files.removeItem(at: folder) }
            let target = folder.appendingPathComponent("Applications/My App.app")
            let new = folder.appendingPathComponent("staged/app/My App.app")
            for (app, version) in [(target, "old"), (new, "new")] {
                try files.createDirectory(at: app, withIntermediateDirectories: true)
                try version.write(to: app.appendingPathComponent("version"), atomically: true, encoding: .utf8)
            }
            let process = Process()
            process.executableURL = URL(fileURLWithPath: "/bin/sh")
            // No process has this id, and nothing listens on port 1.
            process.arguments = ["-c", Updater.handOverScript, "update", "999999", new.path, target.path, "1",
                                 opens ? "/usr/bin/true" : "/usr/bin/false"]
            try process.run()
            process.waitUntilExit()
            XCTAssertEqual(try String(contentsOf: target.appendingPathComponent("version"), encoding: .utf8), opens ? "new" : "old")
            XCTAssertEqual(try files.contentsOfDirectory(atPath: target.deletingLastPathComponent().path), ["My App.app"])
            XCTAssertFalse(files.fileExists(atPath: folder.appendingPathComponent("staged").path))
        }
    }

    func testHandOverAbortsCleanlyWhenProcessNeverExitsAndHandlesCustomPorts() throws {
        let files = FileManager.default
        let folder = files.temporaryDirectory.appendingPathComponent("hand-over-timeout-\(UUID().uuidString)", isDirectory: true)
        defer { try? files.removeItem(at: folder) }
        let target = folder.appendingPathComponent("Applications/My App.app")
        let new = folder.appendingPathComponent("staged/app/My App.app")
        for (app, version) in [(target, "old"), (new, "new")] {
            try files.createDirectory(at: app, withIntermediateDirectories: true)
            try version.write(to: app.appendingPathComponent("version"), atomically: true, encoding: .utf8)
        }

        let sleeper = Process()
        sleeper.executableURL = URL(fileURLWithPath: "/bin/sleep")
        sleeper.arguments = ["30"]
        try sleeper.run()
        defer {
            if sleeper.isRunning { sleeper.terminate() }
        }

        let start = Date()
        let handover = Process()
        handover.executableURL = URL(fileURLWithPath: "/bin/sh")
        handover.environment = ProcessInfo.processInfo.environment.merging(["USAGE_HUB_HANDOVER_PID_TICKS": "3"]) { _, v in v }
        handover.arguments = ["-c", Updater.handOverScript, "update", String(sleeper.processIdentifier),
                              new.path, target.path, "4317", "/usr/bin/true"]
        try handover.run()
        handover.waitUntilExit()
        XCTAssertNotEqual(handover.terminationStatus, 0)
        XCTAssertLessThan(Date().timeIntervalSince(start), 5)
        XCTAssertEqual(try String(contentsOf: target.appendingPathComponent("version"), encoding: .utf8), "old")
        XCTAssertEqual(try files.contentsOfDirectory(atPath: target.deletingLastPathComponent().path), ["My App.app"])
        XCTAssertFalse(files.fileExists(atPath: folder.appendingPathComponent("staged").path))

        // Invalid or custom ports do not hang or break the swap.
        for port in ["", "abc", "0", "99999", "4318"] {
            let portFolder = files.temporaryDirectory.appendingPathComponent("hand-over-port-\(UUID().uuidString)", isDirectory: true)
            defer { try? files.removeItem(at: portFolder) }
            let portTarget = portFolder.appendingPathComponent("Applications/My App.app")
            let portNew = portFolder.appendingPathComponent("staged/app/My App.app")
            for (app, version) in [(portTarget, "old"), (portNew, "new")] {
                try files.createDirectory(at: app, withIntermediateDirectories: true)
                try version.write(to: app.appendingPathComponent("version"), atomically: true, encoding: .utf8)
            }
            let proc = Process()
            proc.executableURL = URL(fileURLWithPath: "/bin/sh")
            proc.arguments = ["-c", Updater.handOverScript, "update", "999999", portNew.path, portTarget.path, port, "/usr/bin/true"]
            try proc.run()
            proc.waitUntilExit()
            XCTAssertEqual(proc.terminationStatus, 0, "port=\(port)")
            XCTAssertEqual(try String(contentsOf: portTarget.appendingPathComponent("version"), encoding: .utf8), "new")
            XCTAssertFalse(files.fileExists(atPath: portFolder.appendingPathComponent("staged").path))
        }
    }

    private func stagingFolders() throws -> Set<String> {
        Set(try FileManager.default.contentsOfDirectory(atPath: FileManager.default.temporaryDirectory.path)
            .filter { $0.hasPrefix("ai-usage-update-") })
    }

    private func assertStaging(_ offer: UpdateOffer, bundleID: String, team: String? = nil, allowLocalFiles: Bool = false,
                               fails expected: UpdateFailure, line: UInt = #line) async {
        do {
            _ = try await Updater.stage(offer, bundleID: bundleID, team: team, allowLocalFiles: allowLocalFiles)
            XCTFail("staging should have failed", line: line)
        } catch {
            XCTAssertEqual(error as? UpdateFailure, expected, line: line)
        }
    }

    private func shell(_ tool: String, _ arguments: String...) throws {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: tool)
        process.arguments = arguments
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        try process.run()
        process.waitUntilExit()
        XCTAssertEqual(process.terminationStatus, 0, "\(tool) failed")
    }

    private func release(_ version: String) -> UpdateOffer {
        let page = URL(string: "https://github.com/0xBigotry7/burnrings/releases")!
        return UpdateOffer(version: version, publishedAt: nil, notes: [], page: page, archive: page, checksum: nil)
    }

    func testOnlyANewerReleaseThatWasNotSkippedIsOffered() {
        XCTAssertEqual(UpdateCheck.offer(of: release("0.10.3"), current: "0.10.2", skipped: nil)?.version, "0.10.3")
        XCTAssertNil(UpdateCheck.offer(of: release("0.10.3"), current: "0.10.2", skipped: "0.10.3"))
        XCTAssertNil(UpdateCheck.offer(of: release("0.10.2"), current: "0.10.2", skipped: nil))
        XCTAssertNil(UpdateCheck.offer(of: nil, current: "0.10.2", skipped: nil))
    }

    // Updated in Terminal, the app still has the release on record that the old
    // version found. "The latest release is 1.5.1" beside 1.6.0 would be wrong.
    func testAReleaseTheAppIsAlreadyPastIsNotNamedAsTheLatest() {
        XCTAssertNil(UpdateCheck.named(release("1.5.1"), current: "1.6.0"))
        XCTAssertEqual(UpdateCheck.named(release("1.6.0"), current: "1.6.0")?.version, "1.6.0")
        XCTAssertEqual(UpdateCheck.named(release("1.6.1"), current: "1.6.0")?.version, "1.6.1")
        // Run from source, the app has no version of its own.
        XCTAssertEqual(UpdateCheck.named(release("1.5.1"), current: "0")?.version, "1.5.1")
        XCTAssertNil(UpdateCheck.named(nil, current: "1.6.0"))
    }

    func testAVersionInstallsByItselfOnlyUnusedAndNotAfterItFailed() {
        XCTAssertTrue(UpdateCheck.installsByItself("0.10.3", mode: .install, inUse: false, failed: nil))
        XCTAssertFalse(UpdateCheck.installsByItself("0.10.3", mode: .install, inUse: true, failed: nil))
        XCTAssertFalse(UpdateCheck.installsByItself("0.10.3", mode: .install, inUse: false, failed: "0.10.3"))
        XCTAssertTrue(UpdateCheck.installsByItself("0.10.4", mode: .install, inUse: false, failed: "0.10.3"))
        XCTAssertFalse(UpdateCheck.installsByItself("0.10.3", mode: .remind, inUse: false, failed: nil))
    }

    // The offer lists what changed in plain words: no Markdown, and not the
    // pull request that only cut the release.
    func testReleaseNotesAreShownAsPlainText() {
        let body = """
        ## What's Changed
        * Release 0.10.3 by @someone in https://github.com/o/r/pull/61
        * Fix **the dots** on `small` cards ([#60](https://github.com/o/r/pull/60)) by @someone in https://github.com/o/r/pull/60
        """
        XCTAssertEqual(UpdateCheck.notes(body), ["Fix the dots on small cards (#60)"])
        XCTAssertEqual(UpdateCheck.plainText("__Bold__ and [a link](https://example.com)"), "Bold and a link")
    }

    // A version about to install itself is not announced as one to install
    // by hand, unless installing it already failed.
    func testAReminderIsLeftOutWhenTheVersionInstallsItself() {
        XCTAssertTrue(UpdateCheck.reminds("0.10.3", mode: .remind, failed: nil))
        XCTAssertFalse(UpdateCheck.reminds("0.10.3", mode: .install, failed: nil))
        XCTAssertTrue(UpdateCheck.reminds("0.10.3", mode: .install, failed: "0.10.3"))
        XCTAssertFalse(UpdateCheck.reminds("0.10.4", mode: .install, failed: "0.10.3"))
    }

    // macOS runs an app that is still where the browser put it from a hidden
    // copy. Downloading it again doesn't help there; moving it does.
    func testAnAppThatWasNeverMovedIsToldToMove() {
        let defaults = UserDefaults.standard
        let before = defaults.string(forKey: AppLanguage.preferenceKey)
        defer { defaults.set(before, forKey: AppLanguage.preferenceKey) }
        defaults.set("en", forKey: AppLanguage.preferenceKey)
        let hidden = UpdateFailure.readOnly("/private/var/folders/lc/x/T/AppTranslocation/D03C2799-FA52/d").message
        XCTAssertTrue(hidden.hasPrefix("Quit BurnRings") && hidden.contains("Applications folder"), hidden)
        XCTAssertFalse(hidden.contains("/private/var"), hidden)
        let locked = UpdateFailure.readOnly("/Applications").message
        XCTAssertTrue(locked.contains("/Applications") && locked.contains("release page"), locked)
    }

    @MainActor
    func testNearInstantCheckCadenceAndActivationThrottleContract() {
        XCTAssertEqual(Updater.backgroundCheckInterval, 15 * 60)
        XCTAssertEqual(Updater.backgroundCheckTolerance, 60)
        XCTAssertEqual(Updater.activationCheckThrottle, 2 * 60)

        let now = Date(timeIntervalSince1970: 1_800_000_000)

        // Background 15-minute cadence.
        XCTAssertTrue(UpdateCheck.isCheckDue(lastChecked: nil, now: now, interval: Updater.backgroundCheckInterval))
        XCTAssertFalse(UpdateCheck.isCheckDue(lastChecked: now.addingTimeInterval(-60), now: now, interval: Updater.backgroundCheckInterval))
        XCTAssertFalse(UpdateCheck.isCheckDue(lastChecked: now.addingTimeInterval(-(15 * 60 - 1)), now: now, interval: Updater.backgroundCheckInterval))
        XCTAssertTrue(UpdateCheck.isCheckDue(lastChecked: now.addingTimeInterval(-15 * 60), now: now, interval: Updater.backgroundCheckInterval))
        // Backwards clock jump counts as due.
        XCTAssertTrue(UpdateCheck.isCheckDue(lastChecked: now.addingTimeInterval(300), now: now, interval: Updater.backgroundCheckInterval))

        // Activation 2-minute throttle considers both last completion and last attempt.
        XCTAssertTrue(UpdateCheck.shouldCheckOnActivation(lastChecked: nil, lastAttempt: nil, now: now, throttle: Updater.activationCheckThrottle))
        XCTAssertFalse(UpdateCheck.shouldCheckOnActivation(lastChecked: now.addingTimeInterval(-119), lastAttempt: nil, now: now, throttle: Updater.activationCheckThrottle))
        XCTAssertTrue(UpdateCheck.shouldCheckOnActivation(lastChecked: now.addingTimeInterval(-120), lastAttempt: nil, now: now, throttle: Updater.activationCheckThrottle))
        XCTAssertFalse(UpdateCheck.shouldCheckOnActivation(lastChecked: now.addingTimeInterval(-600), lastAttempt: now.addingTimeInterval(-30), now: now, throttle: Updater.activationCheckThrottle))
        XCTAssertTrue(UpdateCheck.shouldCheckOnActivation(lastChecked: now.addingTimeInterval(-600), lastAttempt: now.addingTimeInterval(-121), now: now, throttle: Updater.activationCheckThrottle))

        // Help wording reflects automatic checks rather than "once a day".
        let defaults = UserDefaults.standard
        let before = defaults.string(forKey: AppLanguage.preferenceKey)
        defer { defaults.set(before, forKey: AppLanguage.preferenceKey) }
        defaults.set("en", forKey: AppLanguage.preferenceKey)
        XCTAssertFalse(UpdateMode.remind.help.lowercased().contains("once a day"))
        XCTAssertFalse(UpdateMode.install.help.lowercased().contains("once a day"))
        XCTAssertEqual(UpdateMode.remind.help, "Check automatically and notify me when a new version is out")
        XCTAssertEqual(UpdateMode.install.help, "Check automatically and install new versions when idle")
    }
}
