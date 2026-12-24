import UserNotifications
import XCTest
@testable import UsageMenuBar

final class UpdaterTests: XCTestCase {
    func testWebFallbackParsesTagExpandedAssetsAndAtomDate() throws {
        XCTAssertEqual(
            UpdateCheck.tag(fromReleaseURL: URL(string: "https://github.com/0xBigotry7/ai-usage-dashboard/releases/tag/v0.10.2")),
            "v0.10.2"
        )
        XCTAssertNil(UpdateCheck.tag(fromReleaseURL: URL(string: "https://github.com/0xBigotry7/ai-usage-dashboard/releases")))
        let html = """
        <li><a href="/0xBigotry7/ai-usage-dashboard/releases/download/v0.10.3/AI-Usage-Dashboard-Menu-Bar-0.10.3-adhoc.zip">zip</a></li>
        <li><a href="/0xBigotry7/ai-usage-dashboard/releases/download/v0.10.3/AI-Usage-Dashboard-Menu-Bar-0.10.3-adhoc.zip.sha256">sha</a></li>
        """
        let atom = """
        <feed><entry><link href="https://github.com/0xBigotry7/ai-usage-dashboard/releases/tag/v0.10.3"/><updated>2026-12-23T12:00:00Z</updated></entry></feed>
        """
        let offer = try XCTUnwrap(UpdateCheck.offer(
            fromWebTag: "v0.10.3",
            repository: "0xBigotry7/ai-usage-dashboard",
            expandedAssetsHTML: html,
            atomXML: atom
        ))
        XCTAssertEqual(offer.version, "0.10.3")
        XCTAssertEqual(offer.page.absoluteString, "https://github.com/0xBigotry7/ai-usage-dashboard/releases/tag/v0.10.3")
        XCTAssertEqual(offer.archive.absoluteString, "https://github.com/0xBigotry7/ai-usage-dashboard/releases/download/v0.10.3/AI-Usage-Dashboard-Menu-Bar-0.10.3-adhoc.zip")
        XCTAssertEqual(offer.checksum?.absoluteString, "https://github.com/0xBigotry7/ai-usage-dashboard/releases/download/v0.10.3/AI-Usage-Dashboard-Menu-Bar-0.10.3-adhoc.zip.sha256")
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

    func testLatestReleaseGivesTheAppZipItsChecksumAndTheChangeTitles() throws {
        let json = """
        {"tag_name":"v0.10.3","html_url":"https://github.com/o/r/releases/tag/v0.10.3",
         "published_at":"2026-12-20T08:00:00Z","draft":false,"prerelease":false,
         "body":"## What's Changed\\n* Give the desktop window a sidebar by @someone in https://github.com/o/r/pull/58\\n* Fix the dots by @someone in https://github.com/o/r/pull/60\\n\\n## New Contributors\\n* @someone made their first contribution in https://github.com/o/r/pull/58\\n\\n**Full Changelog**: https://github.com/o/r/compare/v0.10.2...v0.10.3",
         "assets":[
          {"name":"AI-Usage-Dashboard-Menu-Bar-0.10.3-adhoc.zip.sha256","browser_download_url":"https://example.com/a.zip.sha256"},
          {"name":"AI-Usage-Dashboard-Menu-Bar-0.10.3-adhoc.zip","browser_download_url":"https://example.com/a.zip"}]}
        """
        let offer = try XCTUnwrap(UpdateCheck.offer(from: Data(json.utf8)))
        XCTAssertEqual(offer.version, "0.10.3")
        XCTAssertEqual(offer.archive.absoluteString, "https://example.com/a.zip")
        XCTAssertEqual(offer.checksum?.absoluteString, "https://example.com/a.zip.sha256")
        XCTAssertEqual(offer.notes, ["Give the desktop window a sidebar", "Fix the dots"])
        XCTAssertNotNil(offer.publishedAt)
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
        let offer = UpdateOffer(version: "9.9.9", publishedAt: nil, notes: [], page: URL(string: "https://example.com")!,
                                archive: zip, checksum: sum)

        let staged = try await Updater.stage(offer, bundleID: "dev.test.updater", team: nil)
        XCTAssertEqual(staged.lastPathComponent, "AI Usage Dashboard Menu Bar.app")
        XCTAssertNil(Updater.signingTeam(of: staged))
        Updater.discard(staged)
        XCTAssertFalse(files.fileExists(atPath: staged.path))

        // Nothing is left behind when a check fails.
        let before = try stagingFolders()
        await assertStaging(offer, bundleID: "dev.someone.else", fails: .wrongApp)
        // A copy signed by a team takes nothing that team didn't sign.
        await assertStaging(offer, bundleID: "dev.test.updater", team: "ABCDE12345", fails: .unsigned)
        try "\(String(repeating: "0", count: 64))  \(zip.lastPathComponent)\n".write(to: sum, atomically: true, encoding: .utf8)
        await assertStaging(offer, bundleID: "dev.test.updater", fails: .mismatch)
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

    private func stagingFolders() throws -> Set<String> {
        Set(try FileManager.default.contentsOfDirectory(atPath: FileManager.default.temporaryDirectory.path)
            .filter { $0.hasPrefix("ai-usage-update-") })
    }

    private func assertStaging(_ offer: UpdateOffer, bundleID: String, team: String? = nil, fails expected: UpdateFailure,
                               line: UInt = #line) async {
        do {
            _ = try await Updater.stage(offer, bundleID: bundleID, team: team)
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
        let page = URL(string: "https://github.com/0xBigotry7/ai-usage-dashboard/releases")!
        return UpdateOffer(version: version, publishedAt: nil, notes: [], page: page, archive: page, checksum: nil)
    }

    func testOnlyANewerReleaseThatWasNotSkippedIsOffered() {
        XCTAssertEqual(UpdateCheck.offer(of: release("0.10.3"), current: "0.10.2", skipped: nil)?.version, "0.10.3")
        XCTAssertNil(UpdateCheck.offer(of: release("0.10.3"), current: "0.10.2", skipped: "0.10.3"))
        XCTAssertNil(UpdateCheck.offer(of: release("0.10.2"), current: "0.10.2", skipped: nil))
        XCTAssertNil(UpdateCheck.offer(of: nil, current: "0.10.2", skipped: nil))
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
}
