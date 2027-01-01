import XCTest
@testable import UsageMenuBar

@MainActor
final class CollectorSupervisorTests: XCTestCase {
    func testUnexpectedChildExitRestartsOnce() async {
        let harness = CollectorHarness(healthResults: [false, false])
        let supervisor = makeSupervisor(harness: harness)

        await supervisor.start()
        XCTAssertEqual(harness.launches.count, 1)

        harness.exitLaunch(at: 0, status: 9)
        await waitUntil { harness.launches.count == 2 }

        XCTAssertEqual(harness.launches.count, 2)
    }

    func testStopNeverRelaunchesCollector() async {
        let harness = CollectorHarness(healthResults: [false])
        let supervisor = makeSupervisor(harness: harness)

        await supervisor.start()
        XCTAssertEqual(harness.launches.count, 1)

        supervisor.stop()
        await drainTasks()

        XCTAssertEqual(harness.launches.count, 1)
        XCTAssertEqual(harness.launches[0].process.terminateCount, 1)
    }

    func testStopCancelsPendingRestart() async {
        let harness = CollectorHarness(healthResults: [false])
        let sleeper = CancellationAwareRestartSleep()
        let supervisor = makeSupervisor(
            harness: harness,
            restartDelays: [60],
            restartSleep: { delay in
                try await sleeper.sleep(delay)
            }
        )

        await supervisor.start()
        harness.exitLaunch(at: 0, status: 9)
        await waitUntilAsync { await sleeper.didStart }
        supervisor.stop()
        await waitUntilAsync { await sleeper.wasCancelled }

        XCTAssertEqual(harness.launches.count, 1)
    }

    func testStopBeforeQueuedStartPreventsLaunch() async {
        let harness = CollectorHarness(healthResults: [false])
        let supervisor = makeSupervisor(harness: harness)

        supervisor.stop()
        await supervisor.start()

        XCTAssertEqual(harness.launches.count, 0)
    }

    func testStopWhilePreparingPreventsLaunch() async {
        let harness = CollectorHarness(healthResults: [false])
        let preparation = HeldPreparation()
        let supervisor = makeSupervisor(harness: harness, prepare: preparation.wait)

        let start = Task { await supervisor.start() }
        await waitUntil { preparation.count == 1 }
        supervisor.stop()
        preparation.finish()
        await start.value

        XCTAssertEqual(harness.launches.count, 0)
    }

    func testChecksWhilePreparingAreNotFailures() async {
        let harness = CollectorHarness(healthResults: [])
        let preparation = HeldPreparation()
        var failures: [CollectorFailure] = []
        let supervisor = makeSupervisor(
            harness: harness,
            prepare: preparation.wait,
            onFailure: { failures.append($0) }
        )

        let start = Task { await supervisor.start() }
        await waitUntil { preparation.count == 1 }
        for _ in 0..<4 { await supervisor.checkHealth() }
        await drainTasks()
        XCTAssertEqual(failures, [])
        XCTAssertEqual(preparation.count, 1)
        XCTAssertEqual(harness.launches.count, 0)

        preparation.finish()
        await start.value
        XCTAssertEqual(harness.launches.count, 1)

        // The new child still gets all its chances to answer.
        await supervisor.checkHealth()
        await supervisor.checkHealth()
        XCTAssertEqual(harness.launches[0].process.terminateCount, 0)
        supervisor.stop()
    }

    func testHealthyExistingCollectorIsNotDuplicated() async {
        let harness = CollectorHarness(healthResults: [true, true, true])
        let supervisor = makeSupervisor(harness: harness)

        await supervisor.start()
        await supervisor.checkHealth()
        await supervisor.checkHealth()

        XCTAssertEqual(harness.launches.count, 0)
        supervisor.stop()
    }

    func testExternalCollectorTakingOverDuringBackoffIsAdopted() async {
        let harness = CollectorHarness(healthResults: [false, true])
        let supervisor = makeSupervisor(harness: harness)

        await supervisor.start()
        harness.exitLaunch(at: 0, status: 9)
        await waitUntil { harness.healthCheckCount == 2 }

        XCTAssertEqual(harness.launches.count, 1)
        XCTAssertEqual(harness.healthCheckCount, 2)
    }

    func testConcurrentChecksShareOneProbe() async {
        let harness = CollectorHarness(healthResults: [true])
        harness.holdsHealthAnswer = true
        let supervisor = makeSupervisor(harness: harness)

        let start = Task { @MainActor in
            await supervisor.start()
        }
        await waitUntil { harness.healthCheckCount == 1 }
        let periodicCheck = Task { @MainActor in
            await supervisor.checkHealth()
        }
        // The check is queued before this pause and joins the open probe in it.
        await drainTasks()
        harness.holdsHealthAnswer = false
        await start.value
        await periodicCheck.value

        XCTAssertEqual(harness.healthCheckCount, 1)
        XCTAssertEqual(harness.launches.count, 0)
    }

    func testOnlyConsecutiveHealthFailuresRestart() async {
        let harness = CollectorHarness(
            healthResults: [
                false,
                false, false, true,
                false, false, false,
                false,
            ]
        )
        let supervisor = makeSupervisor(harness: harness)

        await supervisor.start()
        let firstProcess = harness.launches[0].process

        await supervisor.checkHealth()
        await supervisor.checkHealth()
        await supervisor.checkHealth()
        await supervisor.checkHealth()
        await supervisor.checkHealth()
        XCTAssertEqual(firstProcess.terminateCount, 0)

        await supervisor.checkHealth()
        XCTAssertEqual(firstProcess.terminateCount, 1)
        await waitUntil { harness.launches.count == 2 }

        XCTAssertEqual(harness.launches.count, 2)
    }

    func testReplacementDoesNotInheritOldHealthFailures() async {
        let harness = CollectorHarness(
            healthResults: [false, false, false, false, false]
        )
        let supervisor = makeSupervisor(harness: harness)

        await supervisor.start()
        await supervisor.checkHealth()
        await supervisor.checkHealth()
        harness.exitLaunch(at: 0, status: 9)
        await waitUntil { harness.launches.count == 2 }

        let replacement = harness.launches[1].process
        await supervisor.checkHealth()

        XCTAssertEqual(replacement.terminateCount, 0)
    }

    func testDelayedExitFromOldGenerationIsIgnored() async {
        let harness = CollectorHarness(healthResults: [false, false])
        let supervisor = makeSupervisor(harness: harness)

        await supervisor.start()
        harness.exitLaunch(at: 0, status: 9)
        await waitUntil { harness.launches.count == 2 }

        harness.exitLaunch(at: 0, status: 9)
        await drainTasks()

        XCTAssertEqual(harness.launches.count, 2)
    }

    // A collector whose loop is stuck never acts on the request to stop, and
    // holds the port until it is gone.
    func testACollectorThatIgnoresTheRequestToStopIsKilledBeforeItsReplacementStarts() async {
        let harness = CollectorHarness(healthResults: [false, false, false, false, false])
        harness.ignoresTerminate = true
        let sleeper = HeldSleep()
        var failures: [CollectorFailure] = []
        let supervisor = makeSupervisor(
            harness: harness,
            restartSleep: { _ in await sleeper.wait() },
            onFailure: { failures.append($0) }
        )

        await supervisor.start()
        let hung = harness.launches[0].process
        for _ in 0..<3 { await supervisor.checkHealth() }
        await waitUntilAsync { await sleeper.waiting == 1 }
        XCTAssertEqual(hung.terminateCount, 1)
        XCTAssertEqual(hung.killCount, 0)
        XCTAssertEqual(harness.launches.count, 1)

        await sleeper.release()
        await waitUntil { hung.killCount == 1 }
        // The wait before the replacement.
        await waitUntilAsync { await sleeper.waiting == 1 }
        await sleeper.release()
        await waitUntil { harness.launches.count == 2 }
        XCTAssertEqual(failures, [.notAnswering])
    }

    func testStoppingKillsACollectorThatIgnoresTheRequest() async {
        let harness = CollectorHarness(healthResults: [false])
        harness.ignoresTerminate = true
        let supervisor = makeSupervisor(harness: harness)

        await supervisor.start()
        supervisor.stop()
        let hung = harness.launches[0].process
        await waitUntil { hung.killCount == 1 }

        XCTAssertEqual(hung.terminateCount, 1)
        XCTAssertEqual(harness.launches.count, 1)
    }

    func testAnExitSaysWithWhichStatus() async {
        let harness = CollectorHarness(healthResults: [false, true])
        var failures: [CollectorFailure] = []
        let supervisor = makeSupervisor(harness: harness, onFailure: { failures.append($0) })

        await supervisor.start()
        harness.exitLaunch(at: 0, status: 1)
        await waitUntil { harness.healthCheckCount == 2 }

        XCTAssertEqual(failures, [.exited(status: 1)])
    }

    func testHealthChecksWhileEndingHungChildDoNotDoubleKillOrDoubleReport() async {
        let harness = CollectorHarness(healthResults: Array(repeating: false, count: 10))
        harness.ignoresTerminate = true
        let sleeper = HeldSleep()
        var failures: [CollectorFailure] = []
        let supervisor = makeSupervisor(
            harness: harness,
            restartSleep: { _ in await sleeper.wait() },
            onFailure: { failures.append($0) }
        )

        await supervisor.start()
        let hung = harness.launches[0].process
        for _ in 0..<3 { await supervisor.checkHealth() }
        await waitUntilAsync { await sleeper.waiting == 1 }
        // Additional checks while the hung child is still waiting out killGrace are ignored.
        for _ in 0..<4 { await supervisor.checkHealth() }
        XCTAssertEqual(hung.terminateCount, 1)
        XCTAssertEqual(failures, [.notAnswering])
        hung.ignoresTerminate = false
        supervisor.stop()
        await sleeper.release()
    }

    func testExponentialBackoffGrowsAndResetsAfterRecovery() async {
        actor DelayLog {
            var values: [TimeInterval] = []
            func record(_ delay: TimeInterval) { values.append(delay) }
        }
        let log = DelayLog()
        let harness = CollectorHarness(healthResults: [false, false, false, false, false, true, false])
        let supervisor = makeSupervisor(
            harness: harness,
            restartDelays: [2, 5, 15],
            restartSleep: { delay in await log.record(delay) }
        )

        await supervisor.start()
        for attempt in 0..<4 {
            harness.exitLaunch(at: attempt, status: 1)
            await waitUntil { harness.launches.count == attempt + 2 }
        }
        let backoff = await log.values
        XCTAssertEqual(backoff, [2, 5, 15, 15])

        // Healthy check resets the backoff sequence back to the first delay.
        await supervisor.checkHealth()
        harness.exitLaunch(at: 4, status: 1)
        await waitUntil { harness.launches.count == 6 }
        let afterRecovery = await log.values
        XCTAssertEqual(afterRecovery.last, 2)
        supervisor.stop()
    }

    // Node.js was missing and has been fetched: the wait for the next try ends,
    // and so does the failure, without waiting for the timer.
    func testStartingAgainDoesNotWaitForTheNextTry() async {
        let harness = CollectorHarness(healthResults: [false, false, false, true])
        let sleeper = HeldSleep()
        var hasNode = false
        var failures: [CollectorFailure] = []
        var recoveries = 0
        let supervisor = CollectorSupervisor(
            healthCheck: harness.nextHealthResult,
            prepareLaunch: {
                { id, onExit in
                    guard hasNode else { throw CollectorFailure.nodeMissing(newest: nil) }
                    return harness.launch(id: id, onExit: onExit)
                }
            },
            restartDelays: [60],
            restartSleep: { delay in if delay >= 60 { await sleeper.wait() } },
            onFailure: { failures.append($0) },
            onRecovery: { recoveries += 1 }
        )
        await supervisor.start()
        XCTAssertEqual(failures, [.nodeMissing(newest: nil)])
        hasNode = true
        await supervisor.startAgain()
        XCTAssertEqual(harness.launches.count, 1)
        XCTAssertEqual(recoveries, 1)
        XCTAssertEqual(failures.count, 1)
        // The wait that was given up starts nothing.
        await sleeper.release()
        await drainTasks()
        XCTAssertEqual(harness.launches.count, 1)
        supervisor.stop()
    }

    func testQuittingWaitsForACollectorThatIsFinishingAndKillsOneThatIsNot() async {
        let harness = CollectorHarness(healthResults: [false])
        harness.ignoresTerminate = true
        let sleeper = HeldSleep()
        var now: TimeInterval = 100
        let supervisor = makeSupervisor(harness: harness, restartSleep: { _ in await sleeper.wait() }, uptime: { now })

        await supervisor.start()
        let collector = harness.launches[0].process
        XCTAssertTrue(supervisor.beginQuit())
        XCTAssertEqual(collector.terminateCount, 1)

        now += 2
        XCTAssertFalse(supervisor.hasQuit())
        // Asked to quit again, it neither asks the collector twice nor starts
        // the wait over.
        XCTAssertTrue(supervisor.beginQuit())
        XCTAssertEqual(collector.terminateCount, 1)
        XCTAssertEqual(collector.killCount, 0)

        now += 0.5
        XCTAssertTrue(supervisor.hasQuit())
        XCTAssertEqual(collector.killCount, 1)
        await sleeper.release()
    }

    func testQuittingAgainWhileWaitingLeavesTheCollectorOnlyAMoment() async {
        let harness = CollectorHarness(healthResults: [false])
        harness.ignoresTerminate = true
        let sleeper = HeldSleep()
        let supervisor = makeSupervisor(harness: harness, restartSleep: { _ in await sleeper.wait() })

        await supervisor.start()
        XCTAssertTrue(supervisor.beginQuit())
        let start = ProcessInfo.processInfo.systemUptime
        supervisor.stopBeforeQuit()

        XCTAssertLessThan(ProcessInfo.processInfo.systemUptime - start, 1)
        XCTAssertEqual(harness.launches[0].process.terminateCount, 2)
        XCTAssertEqual(harness.launches[0].process.killCount, 1)
        await sleeper.release()
    }

    func testQuittingEndsAsSoonAsTheCollectorIsGone() async {
        let harness = CollectorHarness(healthResults: [false])
        harness.ignoresTerminate = true
        let sleeper = HeldSleep()
        let supervisor = makeSupervisor(harness: harness, restartSleep: { _ in await sleeper.wait() }, uptime: { 100 })

        await supervisor.start()
        XCTAssertTrue(supervisor.beginQuit())
        harness.exitLaunch(at: 0, status: 0)

        XCTAssertTrue(supervisor.hasQuit())
        XCTAssertEqual(harness.launches[0].process.killCount, 0)
        await drainTasks()
        XCTAssertEqual(harness.launches.count, 1)
        await sleeper.release()
    }

    func testQuittingWithoutACollectorOfItsOwnWaitsForNothing() async {
        let harness = CollectorHarness(healthResults: [true])
        let supervisor = makeSupervisor(harness: harness)

        await supervisor.start()

        XCTAssertFalse(supervisor.beginQuit())
        XCTAssertTrue(supervisor.hasQuit())
    }

    func testUnlaunchedProcessKillIsASafeNoOp() {
        let unlaunched = Process()
        XCTAssertFalse(unlaunched.isRunning)
        XCTAssertEqual(unlaunched.processIdentifier, 0)
        unlaunched.kill()
    }

    private func makeSupervisor(
        harness: CollectorHarness,
        restartDelays: [TimeInterval] = [0],
        restartSleep: CollectorRestartSleep? = nil,
        prepare: @escaping @MainActor () async -> Void = {},
        uptime: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime },
        onFailure: @escaping (CollectorFailure) -> Void = { _ in }
    ) -> CollectorSupervisor {
        let healthCheck = { await harness.nextHealthResult() }
        let launch: CollectorSupervisor.Launcher = { id, onExit in
            harness.launch(id: id, onExit: onExit)
        }
        let prepareLaunch: CollectorSupervisor.LaunchPreparation = {
            await prepare()
            return launch
        }
        if let restartSleep {
            return CollectorSupervisor(
                healthCheck: healthCheck,
                prepareLaunch: prepareLaunch,
                restartDelays: restartDelays,
                restartSleep: restartSleep,
                healthFailureThreshold: 3,
                killGrace: 0,
                uptime: uptime,
                onFailure: onFailure
            )
        }
        return CollectorSupervisor(
            healthCheck: healthCheck,
            prepareLaunch: prepareLaunch,
            restartDelays: restartDelays,
            healthFailureThreshold: 3,
            killGrace: 0,
            uptime: uptime,
            onFailure: onFailure
        )
    }

    private func waitUntil(
        _ condition: @escaping @MainActor () -> Bool,
        file: StaticString = #filePath,
        line: UInt = #line
    ) async {
        for _ in 0..<1_000 where !condition() {
            try? await Task.sleep(nanoseconds: 1_000_000)
        }
        XCTAssertTrue(condition(), file: file, line: line)
    }

    private func drainTasks() async {
        try? await Task.sleep(nanoseconds: 10_000_000)
    }

    private func waitUntilAsync(
        _ condition: @escaping @Sendable () async -> Bool,
        file: StaticString = #filePath,
        line: UInt = #line
    ) async {
        for _ in 0..<1_000 {
            if await condition() { return }
            try? await Task.sleep(nanoseconds: 1_000_000)
        }
        XCTFail("Condition was not met", file: file, line: line)
    }
}

private actor CancellationAwareRestartSleep {
    private(set) var didStart = false
    private(set) var wasCancelled = false

    func sleep(_ delay: TimeInterval) async throws {
        didStart = true
        do {
            try await Task.sleep(
                nanoseconds: UInt64(delay * 1_000_000_000)
            )
        } catch {
            wasCancelled = true
            throw error
        }
    }
}

// A wait that ends when the test says so.
private actor HeldSleep {
    private(set) var waiting = 0
    private var continuations: [CheckedContinuation<Void, Never>] = []

    func wait() async {
        waiting += 1
        await withCheckedContinuation { continuations.append($0) }
    }

    func release() {
        waiting = 0
        continuations.forEach { $0.resume() }
        continuations = []
    }
}

// Preparation that takes as long as a test needs it to.
@MainActor
private final class HeldPreparation {
    private(set) var count = 0
    private var continuation: CheckedContinuation<Void, Never>?

    func wait() async {
        count += 1
        await withCheckedContinuation { continuation = $0 }
    }

    func finish() {
        continuation?.resume()
        continuation = nil
    }
}

@MainActor
private final class CollectorHarness {
    struct Launch {
        let id: UUID
        let process: FakeCollectorProcess
        let onExit: CollectorExitHandler
    }

    private var healthResults: [Bool]
    // While set, a probe stays open.
    var holdsHealthAnswer = false
    private(set) var healthCheckCount = 0
    private(set) var launches: [Launch] = []
    var ignoresTerminate = false

    init(healthResults: [Bool]) {
        self.healthResults = healthResults
    }

    func nextHealthResult() async -> Bool {
        healthCheckCount += 1
        while holdsHealthAnswer {
            try? await Task.sleep(nanoseconds: 1_000_000)
        }
        guard !healthResults.isEmpty else { return false }
        return healthResults.removeFirst()
    }

    func launch(
        id: UUID,
        onExit: @escaping CollectorExitHandler
    ) -> any CollectorProcessHandle {
        let process = FakeCollectorProcess()
        process.ignoresTerminate = ignoresTerminate
        process.onExit = { onExit(id, $0) }
        launches.append(Launch(id: id, process: process, onExit: onExit))
        return process
    }

    func exitLaunch(at index: Int, status: Int32) {
        let launch = launches[index]
        launch.process.isRunning = false
        launch.onExit(launch.id, status)
    }
}

@MainActor
private final class FakeCollectorProcess: CollectorProcessHandle {
    var isRunning = true
    var terminateCount = 0
    var killCount = 0
    var ignoresTerminate = false
    var onExit: ((Int32) -> Void)?

    func terminate() {
        terminateCount += 1
        guard !ignoresTerminate else { return }
        isRunning = false
        onExit?(0)
    }

    func kill() {
        killCount += 1
        isRunning = false
        onExit?(9)
    }
}
