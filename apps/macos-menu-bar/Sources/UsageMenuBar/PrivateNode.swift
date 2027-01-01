import Darwin
import Foundation
import Network

// The Node.js this app fetches for a Mac that has none new enough. It is the
// copy install.sh makes: the same version from the same place, checked against
// the same sum and kept in the same folder. Only BurnRings uses it. It is in no
// PATH and needs no password.
//
// It is fetched without a question when the app may use the network and had one
// when it started; otherwise a button asks. A Node.js of the user's own is
// looked for before and meanwhile, and ends all of this.

// What is fetched. tests/install-sh.test.mjs compares it with install.sh. To
// move it, take the new sums from https://nodejs.org/dist/v<version>/SHASUMS256.txt.
struct PrivateNodeRelease: Equatable, Sendable {
    let version: String
    let platform: String
    let sha256: String
    let bytes: Int64

    static let appleSilicon = PrivateNodeRelease(
        version: "24.24.0", platform: "darwin-arm64",
        sha256: "b44dda7ea8b483f634fc68905757ce3f75f20a52467d748a12dfc364eb605960", bytes: 27_558_640)
    static let intel = PrivateNodeRelease(
        version: "24.24.0", platform: "darwin-x64",
        sha256: "9f749d88dc6e897408052afabe47634f9543b3f79a1e019324cbc8adba4c4862", bytes: 29_432_404)

    // Asked this way because an app under Rosetta is told it runs on Intel.
    static let forThisMac: PrivateNodeRelease = {
        var arm: Int32 = 0
        var size = MemoryLayout<Int32>.size
        return sysctlbyname("hw.optional.arm64", &arm, &size, nil, 0) == 0 && arm == 1 ? appleSilicon : intel
    }()
    static let site = URL(string: "https://nodejs.org/dist/")!

    var folder: String { "node-v\(version)-\(platform)" }
    var path: String { "v\(version)/\(folder).tar.xz" }
}

// Where the copy goes. Nothing else is told about it.
func privateNodeFolder(home: String = FileManager.default.homeDirectoryForCurrentUser.path) -> String {
    "\(home)/.usage-hub/node"
}

func privateNodePath(home: String = FileManager.default.homeDirectoryForCurrentUser.path) -> String {
    privateNodeFolder(home: home) + "/bin/node"
}

enum PrivateNodeProblem: Error, Equatable {
    case offline, unreachable, mismatch, noRoom, unusable
    case refused(Int)

    // Waiting for the network to come back is enough for these.
    var isNetwork: Bool { self == .offline || self == .unreachable }

    init(_ error: any Error) {
        if let problem = error as? PrivateNodeProblem { self = problem; return }
        guard let code = (error as? URLError)?.code else { self = .unusable; return }
        switch code {
        case .notConnectedToInternet, .dataNotAllowed, .internationalRoamingOff: self = .offline
        case .cannotCreateFile, .cannotOpenFile, .cannotWriteToFile, .cannotCloseFile, .cannotMoveFile: self = .unusable
        default: self = .unreachable
        }
    }

    var message: String {
        switch self {
        case .offline: tr("This Mac is offline. The download of Node.js goes on by itself once it is online again.")
        case .unreachable: tr("nodejs.org can't be reached from here. The app tries again by itself.")
        case .refused(let status): tr("nodejs.org answered with status %@. The app tries again by itself.", String(status))
        case .mismatch: tr("The downloaded Node.js didn't match its checksum and was deleted. The app tries again by itself.")
        case .noRoom: tr("Node.js needs %@ MB of free space. The app tries again by itself.", megabytes(PrivateNodeInstall.room))
        case .unusable: tr("Node.js couldn't be put in %@. The app tries again by itself.", "~/.usage-hub/node")
        }
    }
}

// What the window says instead of rings.
enum NodeSetup: Equatable {
    case asking
    case downloading(received: Int64, of: Int64)
    case unpacking
    case waiting(PrivateNodeProblem)

    var isWorking: Bool {
        switch self {
        case .downloading, .unpacking: true
        case .asking, .waiting: false
        }
    }

    // Cards of an earlier reading stay while it goes on by itself. The question
    // has to be seen.
    var comesBeforeCards: Bool { self == .asking }

    var progress: String? {
        guard case .downloading(let received, let total) = self else { return nil }
        return tr("%@ of %@ MB", megabytes(received), megabytes(total))
    }

    // One line, for the header, the sidebar's tooltip and the notch.
    var message: String {
        switch self {
        case .asking: tr("Node.js is missing. BurnRings can download it.")
        case .downloading: tr("Downloading Node.js from nodejs.org…") + " " + (progress ?? "")
        case .unpacking: tr("Checking and unpacking Node.js…")
        case .waiting(let problem): problem.message
        }
    }
}

func megabytes(_ bytes: Int64) -> String { String(Int((Double(bytes) / 1_000_000).rounded())) }

// One download. It can be taken up where the network cut it off, and it takes
// nothing from another site or longer than it should be.
private final class NodeDownload: NSObject, URLSessionDownloadDelegate, @unchecked Sendable {
    private let source: URL
    private let bytes: Int64
    private let destination: URL
    private let progress: @Sendable (Int64) -> Void
    private let lock = NSLock()
    private var continuation: CheckedContinuation<Void, any Error>?
    private var problem: (any Error)?
    private var reported: Int64 = 0

    init(source: URL, bytes: Int64, destination: URL, progress: @escaping @Sendable (Int64) -> Void) {
        (self.source, self.bytes, self.destination, self.progress) = (source, bytes, destination, progress)
    }

    func run(resuming: Data?) async throws {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpCookieStorage = nil
        configuration.urlCredentialStorage = nil
        configuration.urlCache = nil
        // Without a byte for this long the connection is taken for dead.
        configuration.timeoutIntervalForRequest = 30
        let session = URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        let task: URLSessionDownloadTask
        if let resuming {
            task = session.downloadTask(withResumeData: resuming)
        } else {
            var request = URLRequest(url: source)
            request.setValue("AI-Usage-Dashboard-Menu-Bar", forHTTPHeaderField: "User-Agent")
            task = session.downloadTask(with: request)
        }
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                lock.withLock { self.continuation = continuation }
                task.resume()
            }
        } onCancel: {
            task.cancel()
        }
    }

    private func refuse(_ task: URLSessionTask, _ error: any Error) {
        lock.withLock { problem = problem ?? error }
        task.cancel()
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didWriteData written: Int64,
                    totalBytesWritten total: Int64, totalBytesExpectedToWrite expected: Int64) {
        // Not the page that comes with a refusal, which can be of any length.
        if let http = downloadTask.response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
            return refuse(downloadTask, PrivateNodeProblem.refused(http.statusCode))
        }
        guard total <= bytes, expected <= bytes else { return refuse(downloadTask, PrivateNodeProblem.mismatch) }
        let due = lock.withLock { () -> Bool in
            guard total - reported >= bytes / 100 || total < reported || total == bytes else { return false }
            reported = total
            return true
        }
        if due { progress(total) }
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didResumeAtOffset offset: Int64,
                    expectedTotalBytes: Int64) {
        lock.withLock { reported = offset }
        progress(offset)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest) async -> URLRequest? {
        guard let url = request.url, url.scheme == source.scheme, url.host == source.host, url.port == source.port else { return nil }
        return request
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {
        do {
            if let http = downloadTask.response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
                throw PrivateNodeProblem.refused(http.statusCode)
            }
            try FileManager.default.moveItem(at: location, to: destination)
        } catch {
            lock.withLock { problem = problem ?? error }
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: (any Error)?) {
        let (waiting, failure) = lock.withLock { () -> (CheckedContinuation<Void, any Error>?, (any Error)?) in
            defer { continuation = nil }
            return (continuation, problem ?? error)
        }
        if let failure { waiting?.resume(throwing: failure) } else { waiting?.resume() }
    }
}

// Fetching, checking and putting in place. What is not finished lies in a
// folder nothing looks in, and the finished copy takes its place in one step.
enum PrivateNodeInstall {
    // The archive, the program and some air.
    static let room: Int64 = 200_000_000
    // install.sh makes `.node-install.XXXXXX`. This app's own name the process
    // at work in them, so that one left by a quit can go at once and that of a
    // second copy of the app, which may be open as well, stays.
    private static let stagePrefix = ".node-install."
    private static let ownStagePrefix = ".node-install.app-"

    static func run(
        _ release: PrivateNodeRelease, from site: URL, home: URL, resuming: Data? = nil,
        report: @escaping @Sendable (NodeSetup) -> Void
    ) async throws {
        let files = FileManager.default
        let data = home.appendingPathComponent(".usage-hub", isDirectory: true)
        try files.createDirectory(at: data, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        removeLeftovers(in: data)
        guard hasRoom(at: data) else { throw PrivateNodeProblem.noRoom }
        let stage = data.appendingPathComponent("\(ownStagePrefix)\(getpid())-\(UUID().uuidString)", isDirectory: true)
        try files.createDirectory(at: stage, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        defer { try? files.removeItem(at: stage) }

        let archive = stage.appendingPathComponent("node.tar.xz")
        try await NodeDownload(source: site.appendingPathComponent(release.path), bytes: release.bytes, destination: archive) {
            report(.downloading(received: $0, of: release.bytes))
        }.run(resuming: resuming)
        try Task.checkCancellation()

        report(.unpacking)
        guard try await onQueue({ try UpdateCheck.sha256(of: archive) }) == release.sha256 else { throw PrivateNodeProblem.mismatch }
        try Task.checkCancellation()
        // The program and its licence; npm and the headers are not unpacked.
        let fresh = stage.appendingPathComponent("node", isDirectory: true)
        try files.createDirectory(at: fresh, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        try await Updater.runAsync("/usr/bin/tar", [
            "-xJf", archive.path, "-C", fresh.path, "--strip-components", "1",
            "\(release.folder)/bin/node", "\(release.folder)/LICENSE",
        ])
        try Task.checkCancellation()
        let program = fresh.appendingPathComponent("bin/node").path
        // The first start of a new program takes macOS a moment to look at it.
        let version = try await onQueue { capturedOutput(of: program, arguments: ["--version"], timeout: 60) }
        guard version?.trimmingCharacters(in: .whitespacesAndNewlines) == "v\(release.version)" else { throw PrivateNodeProblem.unusable }
        try Task.checkCancellation()
        try put(fresh, at: URL(fileURLWithPath: privateNodeFolder(home: home.path), isDirectory: true))
    }

    // An older copy changes places with the new one, so there is a whole one at
    // every moment, and leaves with the folder the new one was made in.
    static func put(_ fresh: URL, at place: URL,
                    move: (String, String, UInt32) -> Int32 = { renamex_np($0, $1, $2) }) throws {
        if move(fresh.path, place.path, UInt32(RENAME_EXCL)) == 0 { return }
        if errno == EEXIST, move(fresh.path, place.path, UInt32(RENAME_SWAP)) == 0 { return }
        // A home on an external or network disk may know neither.
        guard errno == ENOTSUP else { throw PrivateNodeProblem.unusable }
        let older = fresh.appendingPathExtension("older")
        let hadOne = rename(place.path, older.path) == 0
        guard rename(fresh.path, place.path) == 0 else {
            if hadOne { rename(older.path, place.path) }
            throw PrivateNodeProblem.unusable
        }
    }

    static func removeLeftovers(in data: URL, now: Date = Date()) {
        let files = FileManager.default
        for name in (try? files.contentsOfDirectory(atPath: data.path)) ?? [] where name.hasPrefix(stagePrefix) {
            let stage = data.appendingPathComponent(name)
            let made = (try? files.attributesOfItem(atPath: stage.path)[.modificationDate]) as? Date
            guard isLeft(name) || made.map({ now.timeIntervalSince($0) > 3600 }) == true else { continue }
            try? files.removeItem(at: stage)
        }
    }

    // One of this app's whose process is gone. Of install.sh's that can't be told.
    private static func isLeft(_ name: String) -> Bool {
        guard name.hasPrefix(ownStagePrefix),
              let process = pid_t(name.dropFirst(ownStagePrefix.count).prefix(while: \.isNumber)), process > 0 else { return false }
        return kill(process, 0) != 0 && errno == ESRCH
    }

    private static func hasRoom(at folder: URL) -> Bool {
        let keys: Set<URLResourceKey> = [.volumeAvailableCapacityKey, .volumeAvailableCapacityForImportantUsageKey]
        guard let values = try? folder.resourceValues(forKeys: keys), let free = values.volumeAvailableCapacity else { return true }
        // The second counts what macOS would clear away for it.
        return max(Int64(free), values.volumeAvailableCapacityForImportantUsage ?? 0) >= room
    }

    private static func onQueue<Value: Sendable>(_ work: @escaping @Sendable () throws -> Value) async throws -> Value {
        try await withCheckedThrowingContinuation { continuation in
            DispatchQueue.global(qos: .userInitiated).async { continuation.resume(with: Result { try work() }) }
        }
    }
}

// Whether this Mac has a network, and a word when it gets one back.
@MainActor
final class NetworkWatch {
    private let monitor = NWPathMonitor()
    private var path: NWPath?
    private var onReturn: () -> Void = {}

    func start(onReturn: @escaping () -> Void) {
        self.onReturn = onReturn
        monitor.pathUpdateHandler = { [weak self] path in
            Task { @MainActor in
                guard let self else { return }
                let wasOnline = self.path.map { $0.status != .unsatisfied } ?? true
                self.path = path
                if !wasOnline, path.status != .unsatisfied { self.onReturn() }
            }
        }
        monitor.start(queue: .global(qos: .utility))
    }

    // A Mac that has just started may still be joining its Wi-Fi. In Low Data
    // Mode nothing is fetched unasked.
    func isOnline(within seconds: TimeInterval = 5) async -> Bool {
        let deadline = ProcessInfo.processInfo.systemUptime + seconds
        while path.map({ $0.status == .unsatisfied }) ?? true, ProcessInfo.processInfo.systemUptime < deadline {
            try? await Task.sleep(for: .milliseconds(50))
        }
        return path.map { $0.status != .unsatisfied && !$0.isConstrained } ?? false
    }
}

// When to fetch, when to ask and when to try again.
@MainActor
final class PrivateNodeFetcher {
    // `resuming` is what an attempt the network cut off left behind.
    typealias Install = @MainActor (_ resuming: Data?, _ report: @escaping @Sendable (NodeSetup) -> Void) async throws -> Void

    private let mayDownload: @MainActor () -> Bool
    private let isOnline: @MainActor () async -> Bool
    private let install: Install
    private let pause: @Sendable (TimeInterval) async throws -> Void
    private let onChange: (NodeSetup?) -> Void
    private let onReady: () -> Void

    private var work: Task<Void, Never>?
    private var waiting: Task<Void, Never>?
    private var resumeData: Data?
    // How far this attempt is, and how far the best of them came.
    private var reached: Int64 = 0
    private var furthest: Int64 = 0
    private var failures = 0
    private var stops = 0
    // Whether it goes ahead without a question; nil until first needed.
    private var goesAhead: Bool?
    private var mayDownloadBefore: Bool
    // A newer copy for a collector that runs on the older one meanwhile.
    private var isQuiet = false
    // One was put in place and has not been started yet.
    private var untried = false
    private var setup: NodeSetup? { didSet { if setup != oldValue { onChange(setup) } } }

    init(
        mayDownload: @escaping @MainActor () -> Bool,
        isOnline: @escaping @MainActor () async -> Bool,
        install: @escaping Install,
        pause: @escaping @Sendable (TimeInterval) async throws -> Void = { try await Task.sleep(for: .seconds($0)) },
        onChange: @escaping (NodeSetup?) -> Void,
        onReady: @escaping () -> Void
    ) {
        (self.mayDownload, self.isOnline, self.install, self.pause) = (mayDownload, isOnline, install, pause)
        (self.onChange, self.onReady) = (onChange, onReady)
        mayDownloadBefore = mayDownload()
    }

    // No Node.js will do. Said again with every search that finds none.
    func needed() async {
        if goesAhead == nil {
            let before = stops
            let online = mayDownload() ? await isOnline() : false
            // Paused or found meanwhile, it is not needed any more.
            guard stops == before else { return }
            goesAhead = online && mayDownload()
        }
        if untried, work == nil {
            // What was just put in place does not start here. Another one
            // would be the same, so it is not fetched right away.
            untried = false
            setup = .waiting(.unusable)
            begin(quiet: false, after: Self.delay(after: .unusable, failures: failures))
            failures += 1
        } else if work != nil {
            isQuiet = false
            if setup == nil { setup = Self.beginning }
        } else if goesAhead == true {
            begin(quiet: false)
        } else {
            setup = .asking
        }
    }

    // The collector has a Node.js to run on: the user's own, or the private copy.
    func found(outdatedCopy: Bool) {
        untried = false
        failures = 0
        if outdatedCopy, mayDownload() {
            if work == nil { begin(quiet: true) }
        } else {
            stop()
        }
    }

    // Also one that was started another way. A newer copy still comes in quietly.
    func collectorAnswers() {
        untried = false
        if !isQuiet { stop() }
    }

    // The button: to begin with, or not to wait for the next try.
    func start() {
        goesAhead = true
        failures = 0
        if work == nil { begin(quiet: false) } else { waiting?.cancel() }
    }

    func networkIsBack() {
        guard case .waiting(let problem) = setup, problem.isNetwork else { return }
        failures = 0
        waiting?.cancel()
    }

    // Local Only ends a download, and leaving it is a yes to one.
    func settingsChanged() {
        let may = mayDownload()
        guard may != mayDownloadBefore else { return }
        mayDownloadBefore = may
        guard goesAhead != nil || work != nil else { return }
        goesAhead = may
        if !may {
            endWork()
            if setup != nil { setup = .asking }
        } else if setup == .asking {
            begin(quiet: false)
        }
    }

    func stop() {
        stops += 1
        endWork()
        setup = nil
    }

    private func endWork() {
        work?.cancel()
        work = nil
        waiting?.cancel()
        waiting = nil
    }

    private func begin(quiet: Bool, after delay: TimeInterval? = nil) {
        isQuiet = quiet
        work = Task { [weak self] in
            if let delay { await self?.wait(delay) }
            while !Task.isCancelled {
                guard let self, let delay = await self.attempt() else { return }
                await self.wait(delay)
            }
        }
    }

    private func wait(_ delay: TimeInterval) async {
        let pause = self.pause
        let waiting = Task { _ = try? await pause(delay) }
        self.waiting = waiting
        await waiting.value
    }

    // Nil when there is nothing left to do, or how long to wait for the next try.
    private func attempt() async -> TimeInterval? {
        if !isQuiet, setup?.isWorking != true { setup = Self.beginning }
        reached = 0
        do {
            try await install(resumeData) { [weak self] step in
                Task { @MainActor in self?.show(step) }
            }
            guard !Task.isCancelled else { return nil }
            (work, resumeData, furthest) = (nil, nil, 0)
            setup = nil
            guard !isQuiet else { return nil }
            untried = true
            onReady()
            return nil
        } catch {
            guard !Task.isCancelled else { return nil }
            let problem = PrivateNodeProblem(error)
            // An attempt without a network leaves what there was before it.
            if let part = (error as? URLError)?.downloadTaskResumeData { resumeData = part } else if problem != .offline { resumeData = nil }
            NSLog("Private Node.js not fetched: %@, %@ %ld", String(describing: problem), (error as NSError).domain, (error as NSError).code)
            // A line that drops the connection now and then still brings it all,
            // piece by piece, and that is no reason to alarm anybody.
            if problem == .unreachable, resumeData != nil, reached > furthest {
                (furthest, failures) = (reached, 0)
                return 1
            }
            if resumeData == nil { furthest = 0 }
            if !isQuiet { setup = .waiting(problem) }
            defer { failures += 1 }
            return Self.delay(after: problem, failures: failures)
        }
    }

    // A step reported late must not replace what came after it.
    private func show(_ step: NodeSetup) {
        if case .downloading(let received, _) = step { reached = max(reached, received) }
        guard work != nil, !isQuiet, setup?.isWorking == true else { return }
        setup = step
    }

    private static let beginning = NodeSetup.downloading(received: 0, of: PrivateNodeRelease.forThisMac.bytes)

    // Soon where the network is to blame, seldom where the same answer is likely
    // and would cost the same megabytes again.
    static func delay(after problem: PrivateNodeProblem, failures: Int) -> TimeInterval {
        let steps: [TimeInterval] = switch problem {
        case .offline, .unreachable: [5, 15, 30, 60, 60, 120, 300, 600]
        case .noRoom: [60]
        case .refused: [60, 300, 1800]
        case .mismatch, .unusable: [300, 1800, 7200]
        }
        return steps[min(failures, steps.count - 1)]
    }
}
