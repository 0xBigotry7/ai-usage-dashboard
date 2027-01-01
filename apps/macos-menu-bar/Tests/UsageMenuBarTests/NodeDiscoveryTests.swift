import XCTest
@testable import UsageMenuBar

final class NodeDiscoveryTests: XCTestCase {
    func testAProbeReturnsWhatTheCommandPrinted() {
        XCTAssertEqual(capturedOutput(of: "/bin/echo", arguments: ["v24.1.0"]), "v24.1.0\n")
        XCTAssertNil(capturedOutput(of: "/usr/bin/false", arguments: []))
        XCTAssertNil(capturedOutput(of: "/nonexistent/node", arguments: ["--version"]))
    }

    func testAStuckProbeIsGivenUpOnAndLeavesNothingRunning() throws {
        let pidFile = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: pidFile) }
        let start = Date()
        // A startup file waiting for something that doesn't come back.
        XCTAssertNil(capturedOutput(
            of: "/bin/zsh",
            arguments: ["-c", "sleep 30 & echo $! > '\(pidFile.path)'; wait; echo /opt/node"],
            timeout: 1
        ))
        XCTAssertLessThan(Date().timeIntervalSince(start), 10)

        let text = try String(contentsOf: pidFile, encoding: .utf8)
        let sleeper = try XCTUnwrap(pid_t(text.trimmingCharacters(in: .whitespacesAndNewlines)))
        for _ in 0..<100 where kill(sleeper, 0) == 0 { usleep(20_000) }
        XCTAssertEqual(kill(sleeper, 0), -1)
    }

    // An agent started by a login shell keeps the shell's output open.
    func testAProcessLeftBehindDoesNotHoldUpTheAnswer() {
        let start = Date()
        XCTAssertEqual(
            capturedOutput(of: "/bin/zsh", arguments: ["-c", "sleep 5 & echo /opt/node"], timeout: 4),
            "/opt/node\n"
        )
        XCTAssertLessThan(Date().timeIntervalSince(start), 4)
    }

    func testVersionsInAFolderAreTriedNewestFirst() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        for name in ["node@20", "node@24", "node@22", "node", "nodenv", "ncurses"] {
            try FileManager.default.createDirectory(at: root.appendingPathComponent(name), withIntermediateDirectories: true)
        }
        XCTAssertEqual(
            versionManagerNodeCandidates(installRoot: root.path, prefix: "node@"),
            ["node@24", "node@22", "node@20"].map { "\(root.path)/\($0)/bin/node" }
        )
        for name in ["24.1.0", "v22.13.0", "system"] {
            try FileManager.default.createDirectory(at: root.appendingPathComponent("plain/" + name), withIntermediateDirectories: true)
        }
        XCTAssertEqual(
            versionManagerNodeCandidates(installRoot: root.path + "/plain"),
            ["24.1.0", "v22.13.0"].map { "\(root.path)/plain/\($0)/bin/node" }
        )
    }

    @MainActor
    func testTheMainThreadStaysFreeWhileLookingForNode() async throws {
        let node = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try "#!/bin/sh\nsleep 1\necho v99.0.0\n".write(to: node, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: node.path)
        defer { try? FileManager.default.removeItem(at: node) }

        var turns = 0
        let ticking = Task { @MainActor in
            while !Task.isCancelled {
                turns += 1
                try? await Task.sleep(for: .milliseconds(20))
            }
        }
        let found = await findNodeRuntime(environment: ["USAGE_HUB_NODE": node.path])
        ticking.cancel()

        XCTAssertEqual(found.nodeURL?.path, node.path)
        XCTAssertEqual(found.nodeVersion?.description, "v99.0.0")
        XCTAssertGreaterThan(turns, 5)
    }

    // Codex and Claude Code installed with npm start with `#!/usr/bin/env node`.
    func testTheCollectorsToolsFindTheNodeTheCollectorRunsOn() {
        let node = URL(fileURLWithPath: "/Users/me/.nvm/versions/node/v24.1.0/bin/node")
        let launchd = collectorEnvironment(["PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "HOME": "/Users/me"], nodeURL: node, ownerPID: 42)
        XCTAssertEqual(
            launchd["PATH"],
            "/Users/me/.nvm/versions/node/v24.1.0/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
        )
        XCTAssertEqual(launchd["HOME"], "/Users/me")
        XCTAssertEqual(launchd["USAGE_HUB_OWNER_PID"], "42")

        // A folder already listed keeps one place, and the app's port wins.
        let terminal = collectorEnvironment(
            ["PATH": "/opt/homebrew/bin:/usr/bin", "USAGE_HUB_PORT": "9999"],
            nodeURL: URL(fileURLWithPath: "/opt/homebrew/bin/node"), ownerPID: 1
        )
        XCTAssertEqual(terminal["PATH"], "/opt/homebrew/bin:/usr/local/bin:/usr/bin")
        XCTAssertEqual(terminal["USAGE_HUB_PORT"], "4317")
    }

    // The app, or install.sh, fetches one for a Mac without Node.js. It runs the collector
    // and must not become the Node.js of the user's own tools.
    func testThePrivateNodeIsNotPutAheadOfTheUsersTools() {
        let privateNode = privateNodePath(home: "/Users/me")
        XCTAssertEqual(privateNode, "/Users/me/.usage-hub/node/bin/node")
        let environment = collectorEnvironment(
            ["PATH": "/Users/me/.local/bin:/usr/bin:/bin"],
            nodeURL: URL(fileURLWithPath: privateNode), ownerPID: 42, privateNode: privateNode
        )
        XCTAssertEqual(
            environment["PATH"],
            "/opt/homebrew/bin:/usr/local/bin:/Users/me/.local/bin:/usr/bin:/bin:/Users/me/.usage-hub/node/bin"
        )
        // Any other Node.js still leads, as before.
        let own = collectorEnvironment(
            ["PATH": "/usr/bin:/bin"],
            nodeURL: URL(fileURLWithPath: "/opt/homebrew/bin/node"), ownerPID: 42, privateNode: privateNode
        )
        XCTAssertEqual(own["PATH"], "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin")
    }

    func testAPortSomethingListensOnIsTaken() {
        // On port 0 the system picks a free one.
        func boundSocket() -> (descriptor: Int32, port: UInt16) {
            let descriptor = socket(AF_INET, SOCK_STREAM, 0)
            var address = sockaddr_in()
            address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
            address.sin_family = sa_family_t(AF_INET)
            address.sin_addr.s_addr = inet_addr("127.0.0.1")
            var length = socklen_t(MemoryLayout<sockaddr_in>.size)
            let bound = withUnsafeMutablePointer(to: &address) {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { pointer -> Int32 in
                    guard Darwin.bind(descriptor, pointer, length) == 0 else { return -1 }
                    return getsockname(descriptor, pointer, &length)
                }
            }
            XCTAssertEqual(bound, 0)
            return (descriptor, UInt16(bigEndian: address.sin_port))
        }

        let listener = boundSocket()
        defer { close(listener.descriptor) }
        XCTAssertEqual(listen(listener.descriptor, 1), 0)
        XCTAssertTrue(loopbackPortIsTaken(listener.port))

        // A port that was just given back refuses the connection.
        let released = boundSocket()
        close(released.descriptor)
        XCTAssertFalse(loopbackPortIsTaken(released.port))
        XCTAssertFalse(loopbackPortIsTaken(0))
    }

    @MainActor
    func testDesktopPreferencesEnforceOwnerOnlyPermissionsAndAtomicWrites() throws {
        let files = FileManager.default
        let root = files.temporaryDirectory.appendingPathComponent("prefs-perm-\(UUID().uuidString)", isDirectory: true)
        defer { try? files.removeItem(at: root) }
        let dir = root.appendingPathComponent(".usage-hub", isDirectory: true)
        let target = dir.appendingPathComponent("desktop-connections.json")

        var savedCount = 0
        let prefs = DesktopPreferences(file: target, catalog: [], onSave: { savedCount += 1 })
        XCTAssertTrue(prefs.save { $0.widgetEnabled = false })
        XCTAssertEqual(savedCount, 1)

        let dirPerms = try XCTUnwrap(files.attributesOfItem(atPath: dir.path)[.posixPermissions] as? NSNumber).intValue
        let filePerms = try XCTUnwrap(files.attributesOfItem(atPath: target.path)[.posixPermissions] as? NSNumber).intValue
        XCTAssertEqual(dirPerms & 0o777, 0o700)
        XCTAssertEqual(filePerms & 0o777, 0o600)
        XCTAssertEqual(try files.contentsOfDirectory(atPath: dir.path), ["desktop-connections.json"])

        // Loose permissions on an existing settings file are tightened on load.
        try files.setAttributes([.posixPermissions: 0o644], ofItemAtPath: target.path)
        let reloaded = DesktopPreferences(file: target, catalog: [], onSave: {})
        XCTAssertFalse(reloaded.choices.widgetEnabled)
        let tightened = try XCTUnwrap(files.attributesOfItem(atPath: target.path)[.posixPermissions] as? NSNumber).intValue
        XCTAssertEqual(tightened & 0o777, 0o600)

        // An unreadable file is preserved and never overwritten with defaults.
        let corrupt = Data("{not json".utf8)
        try corrupt.write(to: target)
        let locked = DesktopPreferences(file: target, catalog: [], onSave: {})
        XCTAssertNotNil(locked.issue)
        XCTAssertFalse(locked.save { $0.widgetEnabled = true })
        XCTAssertEqual(try Data(contentsOf: target), corrupt)
    }

    func testAFailureIsOneSentenceAndNamesTheLogOnlyOnceItExists() {
        let defaults = UserDefaults.standard
        let before = defaults.string(forKey: AppLanguage.preferenceKey)
        defer { defaults.set(before, forKey: AppLanguage.preferenceKey) }
        defaults.set("en", forKey: AppLanguage.preferenceKey)

        let missing = CollectorFailure.nodeMissing(newest: nil).message
        XCTAssertEqual(missing, "BurnRings needs Node.js 22.13 or newer, and this Mac has none.")
        XCTAssertFalse(missing.contains("collector.log"), missing)
        XCTAssertTrue(CollectorFailure.nodeMissing(newest: "v20.11.0").message.contains("v20.11.0"))
        XCTAssertEqual(CollectorFailure.exited(status: 1).message,
                       "The collector stopped (exit status 1). See ~/Library/Logs/AIUsageDashboard/collector.log")
        XCTAssertTrue(CollectorFailure.portInUse.message.hasPrefix("Port 4317 is in use by another program"))

        defaults.set("zh-Hans", forKey: AppLanguage.preferenceKey)
        XCTAssertNotEqual(CollectorFailure.nodeMissing(newest: nil).message, missing)
    }

    // Without Node the login shell is asked again only every ten minutes: it
    // runs the user's whole profile, and the answer rarely changes.
    func testTheLoginShellIsAskedAgainOnlyAfterAWhile() {
        let start = Date(timeIntervalSince1970: 1_800_000_000)
        var pace = LoginShellPace()
        XCTAssertTrue(pace.isDue(now: start))
        pace.asked(found: false, now: start)
        XCTAssertFalse(pace.isDue(now: start.addingTimeInterval(60)))
        XCTAssertTrue(pace.isDue(now: start.addingTimeInterval(600)))
        pace.asked(found: true, now: start.addingTimeInterval(600))
        XCTAssertTrue(pace.isDue(now: start.addingTimeInterval(601)))
    }
}
