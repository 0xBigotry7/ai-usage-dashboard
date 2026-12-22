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
}
