import CryptoKit
import Network
import XCTest
@testable import UsageMenuBar

// Fetching a Node.js of the app's own, from a server on this Mac that hands out
// a made-up archive whole, in part, wrong or not at all.
final class PrivateNodeTests: XCTestCase {
    private var home = URL(fileURLWithPath: "/nonexistent")

    private func newHome() throws {
        home = FileManager.default.temporaryDirectory.appendingPathComponent("private-node-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true)
    }

    private func removeHome() { try? FileManager.default.removeItem(at: home) }

    private var data: URL { home.appendingPathComponent(".usage-hub") }
    private var program: String { privateNodePath(home: home.path) }

    // An archive laid out like nodejs.org's, with a `node` that says `says`.
    private func archive(says: String = "v9.9.9", version: String = "9.9.9") throws -> (release: PrivateNodeRelease, data: Data) {
        let files = FileManager.default
        let folder = home.appendingPathComponent("made-\(UUID().uuidString)", isDirectory: true)
        let top = folder.appendingPathComponent("node-v\(version)-test", isDirectory: true)
        try files.createDirectory(at: top.appendingPathComponent("bin"), withIntermediateDirectories: true)
        try "#!/bin/sh\necho \(says)\n".write(to: top.appendingPathComponent("bin/node"), atomically: true, encoding: .utf8)
        try files.setAttributes([.posixPermissions: 0o755], ofItemAtPath: top.appendingPathComponent("bin/node").path)
        try "npm".write(to: top.appendingPathComponent("bin/npm"), atomically: true, encoding: .utf8)
        // Random, so that it stays large and arrives in several pieces.
        try Data((0..<600_000).map { _ in UInt8.random(in: 0...255) }).write(to: top.appendingPathComponent("LICENSE"))
        let tar = Process()
        tar.executableURL = URL(fileURLWithPath: "/usr/bin/tar")
        tar.arguments = ["-cJf", folder.path + "/made.tar.xz", "-C", folder.path, top.lastPathComponent]
        try tar.run()
        tar.waitUntilExit()
        let made = try Data(contentsOf: folder.appendingPathComponent("made.tar.xz"))
        let sum = SHA256.hash(data: made).map { String(format: "%02x", $0) }.joined()
        return (PrivateNodeRelease(version: version, platform: "test", sha256: sum, bytes: Int64(made.count)), made)
    }

    private func fetch(_ release: PrivateNodeRelease, from server: FileServer, resuming: Data? = nil) async -> (problem: (any Error)?, steps: [NodeSetup]) {
        let steps = Steps()
        do {
            try await PrivateNodeInstall.run(release, from: server.site, home: home, resuming: resuming) { steps.add($0) }
            return (nil, steps.all)
        } catch {
            return (error, steps.all)
        }
    }

    // Everything in the app's folder, so that nothing half done can hide.
    private func left() -> [String] { ((try? FileManager.default.contentsOfDirectory(atPath: data.path)) ?? []).sorted() }

    func testTheProgramAndItsLicenceArePutInPlaceAndNothingElse() async throws {
        try newHome()
        defer { removeHome() }
        let (release, body) = try archive()
        // The last piece is a small one.
        let server = try await FileServer(body, pausesAt: body.count - 50)
        defer { server.stop() }
        let (problem, steps) = await fetch(release, from: server)
        XCTAssertNil(problem)
        XCTAssertEqual(server.paths, ["/v9.9.9/node-v9.9.9-test.tar.xz"])
        XCTAssertEqual(capturedOutput(of: program, arguments: ["--version"]), "v9.9.9\n")
        XCTAssertEqual(left(), ["node"])
        let inside = try FileManager.default.subpathsOfDirectory(atPath: data.path + "/node").sorted()
        XCTAssertEqual(inside, ["LICENSE", "bin", "bin/node"])
        let mode = try FileManager.default.attributesOfItem(atPath: data.path)[.posixPermissions] as? Int
        XCTAssertEqual(mode, 0o700)
        XCTAssertTrue(steps.contains(.downloading(received: release.bytes, of: release.bytes)))
        XCTAssertEqual(steps.last, .unpacking)
    }

    func testADownloadThatDoesNotMatchIsDeletedAndTheOldCopyStays() async throws {
        try newHome()
        defer { removeHome() }
        let (old, oldBody) = try archive()
        let first = try await FileServer(oldBody)
        defer { first.stop() }
        _ = await fetch(old, from: first)

        // The right size and the wrong bytes, and then too many of them.
        var (release, body) = try archive(says: "v10.0.0", version: "10.0.0")
        body[body.count / 2] ^= 1
        for wrong in [body, body + Data(repeating: 0, count: 50_000)] {
            let server = try await FileServer(wrong)
            defer { server.stop() }
            let (problem, _) = await fetch(release, from: server)
            XCTAssertEqual(problem as? PrivateNodeProblem, .mismatch)
            XCTAssertEqual(left(), ["node"])
            XCTAssertEqual(capturedOutput(of: program, arguments: ["--version"]), "v9.9.9\n")
        }
        // It matches and is another version than it says.
        (release, body) = try archive(says: "v8.0.0", version: "10.0.0")
        let server = try await FileServer(body)
        defer { server.stop() }
        let (problem, _) = await fetch(release, from: server)
        XCTAssertEqual(problem as? PrivateNodeProblem, .unusable)
        XCTAssertEqual(capturedOutput(of: program, arguments: ["--version"]), "v9.9.9\n")
    }

    func testAnOlderCopyIsReplacedAndRemoved() async throws {
        try newHome()
        defer { removeHome() }
        // As install.sh leaves it, with something in it that the new one lacks.
        try FileManager.default.createDirectory(atPath: data.path + "/node/bin", withIntermediateDirectories: true)
        try "old".write(toFile: data.path + "/node/only-in-the-old-one", atomically: true, encoding: .utf8)
        try "#!/bin/sh\necho v1.0.0\n".write(toFile: program, atomically: true, encoding: .utf8)
        // Left behind by a quit, and by install.sh now and long ago.
        for name in [".node-install.app-99999999-A", ".node-install.AbCdEf", ".node-install.GhIjKl"] {
            try FileManager.default.createDirectory(atPath: data.path + "/" + name + "/node/bin", withIntermediateDirectories: true)
        }
        try FileManager.default.setAttributes([.modificationDate: Date(timeIntervalSinceNow: -7200)],
                                              ofItemAtPath: data.path + "/.node-install.GhIjKl")
        let (release, body) = try archive()
        let server = try await FileServer(body)
        defer { server.stop() }
        let (problem, _) = await fetch(release, from: server)
        XCTAssertNil(problem)
        XCTAssertEqual(capturedOutput(of: program, arguments: ["--version"]), "v9.9.9\n")
        XCTAssertFalse(FileManager.default.fileExists(atPath: data.path + "/node/only-in-the-old-one"))
        XCTAssertEqual(left(), [".node-install.AbCdEf", "node"])
    }

    // Opened twice, each copy of the app works in a folder of its own.
    func testASecondCopyOfTheAppLeavesTheFirstOnesDownloadAlone() async throws {
        try newHome()
        defer { removeHome() }
        let (release, body) = try archive()
        let slow = try await FileServer(body, stallsAt: body.count / 2)
        let server = try await FileServer(body)
        defer { slow.stop(); server.stop() }
        let home = self.home
        let first = Task { try await PrivateNodeInstall.run(release, from: slow.site, home: home) { _ in } }
        for _ in 0..<200 where slow.paths.isEmpty { try await Task.sleep(for: .milliseconds(20)) }
        let (problem, _) = await fetch(release, from: server)
        XCTAssertNil(problem)
        XCTAssertEqual(left().count, 2, "\(left())")
        first.cancel()
        _ = await first.result
        XCTAssertEqual(left(), ["node"])
    }

    // A home on another kind of disk, where a folder can't change places in one step.
    func testADiskThatCannotSwapGetsTheNewCopyToo() throws {
        try newHome()
        defer { removeHome() }
        let files = FileManager.default
        let fresh = home.appendingPathComponent("stage/node"), place = home.appendingPathComponent("node")
        for version in ["one", "two"] {
            try files.createDirectory(at: fresh, withIntermediateDirectories: true)
            try version.write(to: fresh.appendingPathComponent("version"), atomically: true, encoding: .utf8)
            try PrivateNodeInstall.put(fresh, at: place) { _, _, _ in errno = ENOTSUP; return -1 }
            XCTAssertEqual(try String(contentsOf: place.appendingPathComponent("version"), encoding: .utf8), version)
        }
        // With nothing new to put there, the old one stays.
        XCTAssertThrowsError(try PrivateNodeInstall.put(fresh, at: place) { _, _, _ in errno = ENOTSUP; return -1 })
        XCTAssertTrue(files.fileExists(atPath: place.path))
    }

    func testACutOffDownloadLeavesNothingAndIsTakenUpWhereItEnded() async throws {
        try newHome()
        defer { removeHome() }
        let (release, body) = try archive()
        let server = try await FileServer(body, cutAt: body.count / 2)
        defer { server.stop() }
        let (problem, _) = await fetch(release, from: server)
        XCTAssertEqual(problem.map { PrivateNodeProblem($0) }, .unreachable)
        XCTAssertEqual(left(), [])
        let resume = try XCTUnwrap((problem as? URLError)?.downloadTaskResumeData)

        server.cutAt = nil
        let (again, _) = await fetch(release, from: server, resuming: resume)
        XCTAssertNil(again)
        XCTAssertEqual(capturedOutput(of: program, arguments: ["--version"]), "v9.9.9\n")
        XCTAssertTrue(server.ranges.last.map { $0 > 0 } ?? false, "\(server.ranges)")
    }

    func testEndingADownloadLeavesNothing() async throws {
        try newHome()
        defer { removeHome() }
        let (release, body) = try archive()
        let server = try await FileServer(body, stallsAt: body.count / 2)
        defer { server.stop() }
        let home = self.home
        let work = Task { try await PrivateNodeInstall.run(release, from: server.site, home: home) { _ in } }
        for _ in 0..<200 where server.paths.isEmpty { try await Task.sleep(for: .milliseconds(20)) }
        try await Task.sleep(for: .milliseconds(200))
        work.cancel()
        let result = await work.result
        XCTAssertThrowsError(try result.get())
        XCTAssertEqual(left(), [])
    }

    func testAnotherSiteOrARefusalIsNotFollowed() async throws {
        try newHome()
        defer { removeHome() }
        let (release, body) = try archive()
        let other = try await FileServer(body)
        defer { other.stop() }
        for (status, location) in [(302, other.site.absoluteString + release.path), (404, nil), (503, nil)] as [(Int, String?)] {
            let server = try await FileServer(body, status: status, location: location)
            defer { server.stop() }
            let (problem, _) = await fetch(release, from: server)
            XCTAssertEqual(problem as? PrivateNodeProblem, .refused(status))
            XCTAssertEqual(left(), [])
        }
        XCTAssertEqual(other.paths, [])
    }

    func testTheLongPageOfARefusalIsNotFetched() async throws {
        try newHome()
        defer { removeHome() }
        let (release, _) = try archive()
        // It never ends.
        let server = try await FileServer(Data(repeating: 32, count: 2_000_000), stallsAt: 1_000_000, refusesWithBody: 503)
        defer { server.stop() }
        let (problem, _) = await fetch(release, from: server)
        XCTAssertEqual(problem as? PrivateNodeProblem, .refused(503))
    }

    func testAServerNobodyReachesIsSaidToBeOutOfReach() async throws {
        try newHome()
        defer { removeHome() }
        let (release, body) = try archive()
        let server = try await FileServer(body)
        server.stop()
        let (problem, _) = await fetch(release, from: server)
        XCTAssertEqual(problem.map { PrivateNodeProblem($0) }, .unreachable)
        XCTAssertEqual(PrivateNodeProblem(URLError(.notConnectedToInternet)), .offline)
        XCTAssertEqual(PrivateNodeProblem(CocoaError(.fileWriteNoPermission)), .unusable)
    }

    func testOnlyAnOlderPrivateCopyIsOutdated() {
        func discovery(_ version: String, at path: String) -> NodeDiscovery {
            NodeDiscovery(nodeURL: URL(fileURLWithPath: path), nodeVersion: .parse(version), bestRejectedVersion: nil)
        }
        let copy = "/Users/me/.usage-hub/node/bin/node"
        let release = PrivateNodeRelease(version: "24.24.0", platform: "test", sha256: "", bytes: 1)
        XCTAssertTrue(discovery("v24.23.9", at: copy).isOutdatedCopy(path: copy, release: release))
        XCTAssertFalse(discovery("v24.24.0", at: copy).isOutdatedCopy(path: copy, release: release))
        XCTAssertFalse(discovery("v25.0.0", at: copy).isOutdatedCopy(path: copy, release: release))
        XCTAssertFalse(discovery("v22.13.0", at: "/opt/homebrew/bin/node").isOutdatedCopy(path: copy, release: release))
    }
}

// When it goes ahead, asks, waits and stops, without a download.
@MainActor
final class PrivateNodeFetcherTests: XCTestCase {
    @MainActor private final class Bench {
        var allowed = true
        var online = true
        var installs = 0
        var ready = 0
        var cancelled = 0
        var shown: [NodeSetup?] = []
        var resumed: [Data?] = []
        var results: [Result<Void, any Error>] = []
        var steps: [Int: NodeSetup] = [:]
        // Ends an install that has no result yet.
        var held: [CheckedContinuation<Void, any Error>] = []
        let sleeper = Sleeper()
        lazy var fetcher = PrivateNodeFetcher(
            mayDownload: { self.allowed },
            isOnline: { self.online },
            install: { try await self.install($0, $1) },
            pause: { [sleeper] in try await sleeper.sleep($0) },
            onChange: { self.shown.append($0) },
            onReady: { self.ready += 1 }
        )
        private func install(_ resuming: Data?, _ report: @escaping @Sendable (NodeSetup) -> Void) async throws {
            installs += 1
            resumed.append(resuming)
            if let step = steps[installs] {
                report(step)
                try await Task.sleep(for: .milliseconds(20))
            }
            if !results.isEmpty { return try results.removeFirst().get() }
            try await withCheckedThrowingContinuation { held.append($0) }
            if Task.isCancelled { cancelled += 1 }
        }
        func finish() { held.removeFirst().resume() }
    }

    private func until(_ condition: () -> Bool) async {
        for _ in 0..<500 {
            if condition() { return }
            try? await Task.sleep(for: .milliseconds(5))
        }
        XCTFail("waited for nothing")
    }

    func testOnlineItGoesAheadOnceAndTheCollectorIsToldWhenItIsDone() async {
        let bench = Bench()
        await bench.fetcher.needed()
        await until { bench.installs == 1 }
        // The search goes on every minute meanwhile.
        await bench.fetcher.needed()
        XCTAssertEqual(bench.installs, 1)
        bench.finish()
        await until { bench.ready == 1 }
        XCTAssertEqual(bench.shown.map { $0 != nil }, [true, false])
    }

    func testLocalOnlyAndAStartWithoutANetworkAskFirst() async {
        for (allowed, online) in [(false, true), (true, false)] {
            let bench = Bench()
            (bench.allowed, bench.online) = (allowed, online)
            await bench.fetcher.needed()
            // A network that comes later is no answer to the question.
            bench.online = true
            bench.fetcher.networkIsBack()
            await bench.fetcher.needed()
            XCTAssertEqual(bench.installs, 0)
            XCTAssertEqual(bench.shown, [.asking])
            bench.fetcher.start()
            await until { bench.installs == 1 }
            bench.finish()
            await until { bench.ready == 1 }
        }
    }

    func testStoppedWhileItLooksForTheNetworkItFetchesNothing() async {
        let bench = Bench()
        var looking: CheckedContinuation<Bool, Never>?
        let fetcher = PrivateNodeFetcher(
            mayDownload: { true }, isOnline: { await withCheckedContinuation { looking = $0 } },
            install: { _, _ in bench.installs += 1 }, onChange: { bench.shown.append($0) }, onReady: {}
        )
        for installs in [0, 1] {
            let search = Task { await fetcher.needed() }
            await until { looking != nil }
            if installs == 0 { fetcher.stop() }
            looking?.resume(returning: true)
            looking = nil
            await search.value
            try? await Task.sleep(for: .milliseconds(20))
            XCTAssertEqual(bench.installs, installs)
        }
    }

    func testOnlyTheQuestionTakesThePlaceOfCardsOfAnEarlierReading() {
        XCTAssertTrue(NodeSetup.asking.comesBeforeCards)
        for setup in [NodeSetup.downloading(received: 1, of: 2), .unpacking, .waiting(.offline)] {
            XCTAssertFalse(setup.comesBeforeCards, "\(setup)")
        }
    }

    func testAFailureSaysWhyAndGoesOnWhenTheNetworkIsBack() async {
        let bench = Bench()
        let part = Data([1, 2, 3])
        bench.results = [
            .failure(URLError(.networkConnectionLost, userInfo: [NSURLSessionDownloadTaskResumeData: part])),
            .failure(URLError(.notConnectedToInternet)),
        ]
        await bench.fetcher.needed()
        await until { bench.sleeper.asked == [5] }
        XCTAssertEqual(bench.shown.last, .waiting(.unreachable))
        bench.sleeper.wake()
        await until { bench.sleeper.asked == [5, 15] }
        XCTAssertEqual(bench.shown.last, .waiting(.offline))
        bench.fetcher.networkIsBack()
        await until { bench.installs == 3 }
        XCTAssertEqual(bench.resumed, [nil, part, part])
        bench.finish()
        await until { bench.ready == 1 }
    }

    func testALineThatDropsNowAndThenGoesOnWithoutAWord() async {
        let bench = Bench()
        let part = Data([1, 2, 3])
        let cut = Result<Void, any Error>.failure(URLError(.secureConnectionFailed, userInfo: [NSURLSessionDownloadTaskResumeData: part]))
        bench.results = [cut, cut, cut]
        bench.steps = [1: .downloading(received: 5, of: 30), 2: .downloading(received: 9, of: 30), 3: .downloading(received: 9, of: 30)]
        await bench.fetcher.needed()
        for pauses in [[1], [1, 1]] as [[TimeInterval]] {
            await until { bench.sleeper.asked == pauses }
            XCTAssertTrue(bench.shown.allSatisfy { $0?.isWorking == true })
            bench.sleeper.wake()
        }
        // The third brought nothing new: that is a failure like any other.
        await until { bench.sleeper.asked == [1, 1, 5] }
        XCTAssertEqual(bench.shown.last, .waiting(.unreachable))
        XCTAssertEqual(bench.resumed, [nil, part, part])
        bench.fetcher.stop()
    }

    func testAWrongFileIsNotFetchedAgainRightAwayUnlessAsked() async {
        let bench = Bench()
        bench.results = [.failure(PrivateNodeProblem.mismatch)]
        await bench.fetcher.needed()
        await until { bench.sleeper.asked == [300] }
        bench.fetcher.networkIsBack()
        await bench.fetcher.needed()
        XCTAssertEqual(bench.installs, 1)
        bench.fetcher.start()
        await until { bench.installs == 2 }
        XCTAssertEqual(PrivateNodeFetcher.delay(after: .mismatch, failures: 99), 7200)
    }

    func testANodeOfTheUsersOwnEndsTheDownload() async {
        let bench = Bench()
        await bench.fetcher.needed()
        await until { bench.installs == 1 }
        bench.fetcher.found(outdatedCopy: false)
        XCTAssertEqual(bench.shown.map { $0 != nil }, [true, false])
        bench.finish()
        try? await Task.sleep(for: .milliseconds(50))
        XCTAssertEqual(bench.ready, 0)
    }

    func testChoosingLocalOnlyEndsItAndLeavingLocalOnlyBeginsIt() async {
        let bench = Bench()
        await bench.fetcher.needed()
        await until { bench.installs == 1 }
        bench.fetcher.settingsChanged()
        XCTAssertEqual(bench.installs, 1)
        bench.allowed = false
        bench.fetcher.settingsChanged()
        XCTAssertEqual(bench.shown.last, .asking)
        bench.allowed = true
        bench.fetcher.settingsChanged()
        await until { bench.installs == 2 }
        XCTAssertFalse(bench.shown.contains(nil))
        bench.held.forEach { $0.resume() }
    }

    func testTheQuestionStaysWhenLocalOnlyIsChosenWhileItIsAsked() async {
        let bench = Bench()
        bench.online = false
        await bench.fetcher.needed()
        bench.allowed = false
        bench.fetcher.settingsChanged()
        XCTAssertEqual(bench.shown, [.asking])
    }

    func testAnOutdatedCopyIsReplacedWithoutAWordAndOnlyOnline() async {
        let bench = Bench()
        bench.allowed = false
        bench.fetcher.found(outdatedCopy: true)
        try? await Task.sleep(for: .milliseconds(20))
        XCTAssertEqual(bench.installs, 0)
        bench.allowed = true
        bench.fetcher.found(outdatedCopy: true)
        await until { bench.installs == 1 }
        bench.fetcher.collectorAnswers()
        bench.finish()
        try? await Task.sleep(for: .milliseconds(50))
        XCTAssertEqual([bench.ready, bench.cancelled], [0, 0])
        XCTAssertEqual(bench.shown, [])
    }

    func testACollectorStartedAnotherWayEndsTheDownload() async {
        let bench = Bench()
        await bench.fetcher.needed()
        await until { bench.installs == 1 }
        bench.fetcher.collectorAnswers()
        bench.finish()
        await until { bench.cancelled == 1 }
        XCTAssertEqual(bench.shown.map { $0 != nil }, [true, false])
        XCTAssertEqual(bench.ready, 0)
    }

    // Or the same megabytes would be fetched over and over.
    func testACopyThatDoesNotStartIsNotFetchedAgainAtOnce() async {
        let bench = Bench()
        await bench.fetcher.needed()
        await until { bench.installs == 1 }
        bench.finish()
        await until { bench.ready == 1 }
        await bench.fetcher.needed()
        await until { bench.sleeper.asked == [300] }
        XCTAssertEqual(bench.shown.last, .waiting(.unusable))
        XCTAssertEqual(bench.installs, 1)
        bench.fetcher.stop()
    }

    func testEveryStateHasItsWordsInEveryLanguage() {
        let defaults = UserDefaults.standard
        let before = defaults.string(forKey: AppLanguage.preferenceKey)
        defer { defaults.set(before, forKey: AppLanguage.preferenceKey) }
        let states = ["asking", "downloading", "unpacking", "offline", "unreachable", "refused", "mismatch", "noRoom", "unusable"]
        defaults.set("en", forKey: AppLanguage.preferenceKey)
        let english = states.compactMap { NodeSetup(demo: $0)?.message }
        XCTAssertEqual(Set(english).count, states.count)
        XCTAssertTrue(english[1].hasSuffix("12 of 28 MB"), english[1])
        for language in AppLanguage.allCases where language != .system && language != .english {
            defaults.set(language.rawValue, forKey: AppLanguage.preferenceKey)
            for (state, words) in zip(states, english) {
                XCTAssertNotEqual(NodeSetup(demo: state)?.message, words, "\(language) \(state)")
            }
        }
    }
}

private final class Steps: @unchecked Sendable {
    private let lock = NSLock()
    private var steps: [NodeSetup] = []
    func add(_ step: NodeSetup) { lock.withLock { steps.append(step) } }
    var all: [NodeSetup] { lock.withLock { steps } }
}

@MainActor private final class Sleeper {
    private(set) var asked: [TimeInterval] = []
    private var awake = false
    func wake() { awake = true }
    func sleep(_ seconds: TimeInterval) async throws {
        asked.append(seconds)
        awake = false
        while !awake { try await Task.sleep(for: .milliseconds(5)) }
    }
}

// Answers every GET with one file, from an offset where it is asked to.
private final class FileServer: @unchecked Sendable {
    private let listener: NWListener
    private let body: Data
    private let status: Int
    private let location: String?
    private let stallsAt: Int?
    private let refusesWithBody: Int?
    private let pausesAt: Int?
    private let lock = NSLock()
    private var asked: [(path: String, from: Int)] = []
    private var cut: Int?

    var cutAt: Int? {
        get { lock.withLock { cut } }
        set { lock.withLock { cut = newValue } }
    }
    var paths: [String] { lock.withLock { asked.map(\.path) } }
    var ranges: [Int] { lock.withLock { asked.map(\.from) } }
    var site: URL { URL(string: "http://127.0.0.1:\(listener.port?.rawValue ?? 1)/")! }

    // `refusesWithBody` is a status that comes with all of `body`.
    init(_ body: Data, status: Int = 200, location: String? = nil, cutAt: Int? = nil, stallsAt: Int? = nil,
         refusesWithBody: Int? = nil, pausesAt: Int? = nil) async throws {
        (self.body, self.status, self.location, self.stallsAt, cut) = (body, status, location, stallsAt, cutAt)
        (self.refusesWithBody, self.pausesAt) = (refusesWithBody, pausesAt)
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        listener = try NWListener(using: parameters)
        listener.newConnectionHandler = { [weak self] in self?.serve($0) }
        let started = Steps()
        listener.stateUpdateHandler = { if case .ready = $0 { started.add(.asking) } }
        listener.start(queue: .global())
        for _ in 0..<200 where started.all.isEmpty { try await Task.sleep(for: .milliseconds(10)) }
    }

    func stop() { listener.cancel() }

    private func serve(_ connection: NWConnection) {
        connection.start(queue: .global())
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [weak self] data, _, _, _ in
            guard let self, let data else { return }
            let lines = String(decoding: data, as: UTF8.self).components(separatedBy: "\r\n")
            let from = lines.first { $0.lowercased().hasPrefix("range: bytes=") }
                .flatMap { Int($0.dropFirst("range: bytes=".count).prefix(while: \.isNumber)) } ?? 0
            lock.withLock { asked.append((lines[0].components(separatedBy: " ")[1], from)) }
            guard status == 200 else {
                let head = "HTTP/1.1 \(status) No\r\nContent-Length: 2\r\nConnection: close\r\n"
                    + (location.map { "Location: \($0)\r\n" } ?? "") + "\r\nno"
                return connection.send(content: Data(head.utf8), completion: .contentProcessed { _ in connection.cancel() })
            }
            let rest = body.dropFirst(from)
            var head = "HTTP/1.1 \(refusesWithBody.map { "\($0) No" } ?? (from > 0 ? "206 Partial Content" : "200 OK"))\r\nContent-Length: \(rest.count)\r\n"
                + "Accept-Ranges: bytes\r\nETag: \"one\"\r\nConnection: close\r\n"
            if from > 0 { head += "Content-Range: bytes \(from)-\(body.count - 1)/\(body.count)\r\n" }
            let end = cutAt ?? stallsAt ?? pausesAt
            let sent = end.map { Data(rest.prefix($0)) } ?? Data(rest)
            connection.send(content: Data((head + "\r\n").utf8) + sent, completion: .contentProcessed { [stallsAt, pausesAt] _ in
                guard stallsAt == nil else { return }
                if let pausesAt {
                    return DispatchQueue.global().asyncAfter(deadline: .now() + 0.2) {
                        connection.send(content: rest.dropFirst(pausesAt), completion: .contentProcessed { _ in connection.cancel() })
                    }
                }
                DispatchQueue.global().asyncAfter(deadline: .now() + 0.3) { connection.cancel() }
            })
        }
    }
}
