import Foundation

// Keeps the bundled collector running: starts it unless one already answers,
// checks on it, and starts it again, a little later each time, when it exits or
// stops answering. How to check, how to launch and how to wait are all passed
// in, so the tests run it without a process or a clock.

// The part of `Process` the supervisor needs.
@MainActor
protocol CollectorProcessHandle: AnyObject {
    var isRunning: Bool { get }
    func terminate()
    // Ends it without asking.
    func kill()
}

extension Process: CollectorProcessHandle {
    func kill() {
        let pid = processIdentifier
        guard isRunning, pid > 0 else { return }
        Darwin.kill(pid, SIGKILL)
    }
}

// Why the bundled collector isn't running.
enum CollectorFailure: Error, Equatable {
    // No Node.js new enough for the collector; `newest` is the best one found.
    case nodeMissing(newest: String?)
    case launchFailed
    case exited(status: Int32)
    case notAnswering
    // Something else accepts connections on the collector's port.
    case portInUse
}

// Where the collector listens. A debug build takes another port from
// USAGE_HUB_PORT, so that two of them can run on one Mac as two computers.
let collectorPort: UInt16 = {
    #if DEBUG
    if let port = ProcessInfo.processInfo.environment["USAGE_HUB_PORT"].flatMap(UInt16.init), port > 0 { return port }
    #endif
    return 4317
}()
let collectorOrigin = "http://127.0.0.1:\(collectorPort)"

// Which launch ended, and its exit status. The id tells a late exit of an old
// child from the end of the current one.
typealias CollectorExitHandler = @Sendable (UUID, Int32) -> Void
typealias CollectorRestartSleep = @Sendable (TimeInterval) async throws -> Void

@MainActor
final class CollectorSupervisor {
    typealias HealthCheck = () async -> Bool
    typealias Launcher = (
        _ id: UUID,
        _ onExit: @escaping CollectorExitHandler
    ) throws -> any CollectorProcessHandle
    // Whatever has to be looked up before a launch, such as which Node.js to
    // use. It may take seconds, so it runs before the launch, not as part of
    // it: once the launcher is in hand, starting the child is synchronous.
    typealias LaunchPreparation = @MainActor () async -> Launcher

    private struct Child {
        let id: UUID
        let process: any CollectorProcessHandle
    }

    // The child the app waits for before it quits, and until when.
    private struct Quit {
        let process: any CollectorProcessHandle
        let deadline: TimeInterval
    }

    // The check under way. Whoever else asks meanwhile waits for its answer
    // instead of sending another.
    private struct HealthProbe {
        let id: UUID
        let task: Task<Bool, Never>
    }

    private let healthCheck: HealthCheck
    private let prepareLaunch: LaunchPreparation
    private let restartDelays: [TimeInterval]
    private let restartSleep: CollectorRestartSleep
    private let healthFailureThreshold: Int
    private let killGrace: TimeInterval
    private let uptime: () -> TimeInterval
    private let onFailure: (CollectorFailure) -> Void
    private let onRecovery: () -> Void

    // Only what this supervisor launched. A collector that was already running is
    // used as it is and never ended from here.
    private var child: Child?
    // The child being ended because it stopped answering.
    private var endingChild: UUID?
    private var quitting: Quit?
    private var activeHealthProbe: HealthProbe?
    private var pendingRestartTask: Task<Void, Never>?
    private var consecutiveHealthFailures = 0
    private var restartAttempt = 0
    private var healthCheckInFlight = false
    private var isPreparingLaunch = false
    private var hasReportedFailure = false
    private var hasStarted = false
    private var isStopping = false

    init(
        healthCheck: @escaping HealthCheck,
        prepareLaunch: @escaping LaunchPreparation,
        restartDelays: [TimeInterval] = [2, 5, 15, 30, 60],
        restartSleep: @escaping CollectorRestartSleep = { delay in
            guard delay.isFinite, delay > 0 else { return }
            try await Task.sleep(for: .seconds(min(delay, 86_400)))
        },
        healthFailureThreshold: Int = 3,
        killGrace: TimeInterval = 3,
        uptime: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime },
        onFailure: @escaping (CollectorFailure) -> Void = { _ in },
        onRecovery: @escaping () -> Void = {}
    ) {
        self.healthCheck = healthCheck
        self.prepareLaunch = prepareLaunch
        self.restartDelays = restartDelays.isEmpty ? [60] : restartDelays
        self.restartSleep = restartSleep
        self.healthFailureThreshold = max(1, healthFailureThreshold)
        self.killGrace = killGrace
        self.uptime = uptime
        self.onFailure = onFailure
        self.onRecovery = onRecovery
    }

    // Once per supervisor. If something already answers on the port, such as
    // `npm run collector`, that one is used and nothing is launched.
    func start() async {
        guard !hasStarted, !isStopping else { return }
        hasStarted = true

        let healthy = await probeHealth()
        guard hasStarted, !isStopping else { return }
        if healthy {
            noteHealthy()
            return
        }
        await launchNow()
    }

    // Called on a timer. One missed answer is nothing: the collector may be busy.
    // Several in a row mean it hangs, and it is ended and started again.
    func checkHealth() async {
        // Nothing can answer until the launch being prepared has happened,
        // and a child already being terminated must not be double-killed or
        // double-reported while its exit settles.
        guard hasStarted, !isStopping, !isPreparingLaunch, !healthCheckInFlight, endingChild == nil else { return }
        healthCheckInFlight = true
        let healthy = await probeHealth()
        healthCheckInFlight = false
        guard !isStopping, !isPreparingLaunch, endingChild == nil else { return }

        if healthy {
            noteHealthy()
            return
        }

        consecutiveHealthFailures += 1
        guard consecutiveHealthFailures >= healthFailureThreshold else { return }
        consecutiveHealthFailures = 0

        if let ownedChild = child {
            // It holds the port until it is gone, so the next one is launched
            // when it has exited, not now.
            reportFailure(.notAnswering)
            endingChild = ownedChild.id
            end(ownedChild.process)
            return
        }
        // With no child running, a more specific reason (Node.js missing,
        // launch failed) may already be on screen; this must not replace it.
        if !hasReportedFailure { reportFailure(.notAnswering) }
        scheduleRestart()
    }

    // What the last launch was missing is there now: no more waiting. The timer
    // would notice the answer only at its next turn, so it is asked for here.
    func startAgain() async {
        while isPreparingLaunch { try? await restartSleep(0.2); await Task.yield() }
        guard hasStarted, !isStopping, child == nil else { return }
        pendingRestartTask?.cancel()
        pendingRestartTask = nil
        restartAttempt = 0
        await restartIfNeeded()
        for _ in 0..<40 where child != nil && hasReportedFailure && !isStopping {
            try? await restartSleep(0.25)
            if await probeHealth() { noteHealthy() }
        }
    }

    // For good: a stopped supervisor is dropped, and a new one made to start again.
    func stop() {
        isStopping = true
        hasStarted = false
        endingChild = nil
        activeHealthProbe?.task.cancel()
        activeHealthProbe = nil
        pendingRestartTask?.cancel()
        pendingRestartTask = nil

        if let process = child?.process { end(process) }
        child = nil
    }

    // At quit nothing runs afterwards to kill a collector that hangs, so the app
    // stays until it is gone: at most 2.5 seconds, to let provider tools finish
    // (monotonic uptime, so clock jumps cannot extend it), and then it is killed.
    // False when there is nothing to wait for.
    func beginQuit() -> Bool {
        if quitting == nil, let process = child?.process {
            quitting = Quit(process: process, deadline: uptime() + 2.5)
        }
        stop()
        return !hasQuit()
    }

    // Asked over and over once quitting has begun, so the app can go on drawing
    // and answering meanwhile.
    func hasQuit() -> Bool {
        guard let quitting, quitting.process.isRunning else { return true }
        guard uptime() >= quitting.deadline else { return false }
        quitting.process.kill()
        return true
    }

    // For a quit that can't wait any other way. When the app was already waiting
    // and is told to quit again, macOS ends it without asking: the collector,
    // which stops at once when told twice, then gets only a moment.
    func stopBeforeQuit() {
        if let waiting = quitting, waiting.process.isRunning {
            waiting.process.terminate()
            quitting = Quit(process: waiting.process, deadline: min(waiting.deadline, uptime() + 0.25))
        }
        guard beginQuit() else { return }
        while !hasQuit() { usleep(20_000) }
    }

    // The collector handles the request to stop in JavaScript, so one whose
    // loop is stuck never acts on it and has to be killed.
    private func end(_ process: any CollectorProcessHandle) {
        guard process.isRunning else { return }
        process.terminate()
        guard process.isRunning else { return }
        Task { @MainActor [restartSleep, killGrace] in
            try? await restartSleep(killGrace)
            if process.isRunning { process.kill() }
        }
    }

    private func launchNow() async {
        guard hasStarted, !isStopping, child == nil, !isPreparingLaunch else { return }
        isPreparingLaunch = true
        let launch = await prepareLaunch()
        isPreparingLaunch = false
        // It may have been stopped in the meantime.
        guard hasStarted, !isStopping else { return }

        let id = UUID()
        let onExit: CollectorExitHandler = { [weak self] id, status in
            Task { @MainActor in
                self?.childDidExit(id: id, status: status)
            }
        }

        do {
            let process = try launch(id, onExit)
            if isStopping {
                end(process)
                return
            }
            child = Child(id: id, process: process)
            consecutiveHealthFailures = 0
        } catch {
            reportFailure(error as? CollectorFailure ?? .launchFailed)
            scheduleRestart()
        }
    }

    private func childDidExit(id: UUID, status: Int32) {
        guard child?.id == id else { return }
        child = nil
        consecutiveHealthFailures = 0
        guard !isStopping else { return }

        // One ended for not answering has said why already.
        if endingChild != id { reportFailure(.exited(status: status)) }
        endingChild = nil
        scheduleRestart()
    }

    // The waits grow and then stay at the longest, so a collector that can't run
    // here isn't launched over and over. A healthy answer resets them.
    private func scheduleRestart() {
        guard
            hasStarted,
            !isStopping,
            pendingRestartTask == nil,
            child == nil
        else {
            return
        }

        let index = min(restartAttempt, restartDelays.count - 1)
        let rawDelay = restartDelays[index]
        let delay = rawDelay.isFinite ? max(0, rawDelay) : 60
        restartAttempt = min(restartAttempt + 1, restartDelays.count)
        pendingRestartTask = Task { @MainActor [weak self] in
            guard let self else { return }
            do {
                try await self.restartSleep(delay)
            } catch {
                return
            }
            guard !Task.isCancelled else { return }
            self.pendingRestartTask = nil
            await self.restartIfNeeded()
        }
    }

    // Asks once more first: by now another collector may hold the port.
    private func restartIfNeeded() async {
        guard hasStarted, !isStopping, child == nil else { return }
        let healthy = await probeHealth()
        guard hasStarted, !isStopping, child == nil else { return }
        if healthy {
            noteHealthy()
            return
        }
        await launchNow()
    }

    private func probeHealth() async -> Bool {
        if let activeHealthProbe {
            return await activeHealthProbe.task.value
        }

        let id = UUID()
        let check = healthCheck
        let task = Task { @MainActor in
            await check()
        }
        activeHealthProbe = HealthProbe(id: id, task: task)
        let result = await task.value
        if activeHealthProbe?.id == id {
            activeHealthProbe = nil
        }
        return result
    }

    private func reportFailure(_ failure: CollectorFailure) {
        hasReportedFailure = true
        onFailure(failure)
    }

    private func noteHealthy() {
        consecutiveHealthFailures = 0
        restartAttempt = 0
        pendingRestartTask?.cancel()
        pendingRestartTask = nil
        guard hasReportedFailure else { return }
        hasReportedFailure = false
        onRecovery()
    }
}
