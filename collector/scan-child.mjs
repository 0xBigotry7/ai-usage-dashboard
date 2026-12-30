// The weekly log scans, run in a process that ends when they do.
//
// Reading gigabytes of session logs leaves the reader with memory that Node
// has freed but not handed back to the system. In the collector that memory
// stayed for as long as the collector ran. A scan started here runs in a
// second Node process: the collector gets the finished token estimates, a few
// kilobytes, and the memory goes back when that process exits. What each scan
// has already parsed is in the per-file cache on disk (log-cache.mjs), so the
// next process reads only what changed.
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";

const WORKER = fileURLToPath(new URL("./scan-worker.mjs", import.meta.url));

// A first scan of a large home takes tens of seconds. One that passes this is
// stopped; the files it finished are cached, so the next one resumes there.
const DEFAULT_TIMEOUT_MS = 5 * 60_000;
// Sources of one round ask within milliseconds of each other and share one
// process. It stays this long after its last answer in case one more asks.
const DEFAULT_LINGER_MS = 250;
// How long the last good answer stands in for a scan that failed.
const KEEP_LAST_MS = 10 * 60_000;
const KILL_AFTER_MS = 2_000;
// A result that may not be written to disk (a model name that is not a
// published one, a cache folder that cannot be used) is in memory only, and
// every new process parses that file again in full. Past this much of it, a
// scan process stops and the profile's logs are read inside the collector,
// where the memory cache holds them from round to round. The profile goes
// back outside below half of it. Parsing costs about 5 ms a megabyte, so
// under this limit a round spends at most some 0.6 s more than it would with
// the logs in memory, and the collector keeps its memory low.
const KEEP_HERE_BYTES = 128 * 1024 * 1024;

// All a scan reads from the environment it is handed, which can be one
// account's and not the collector's own: where the logs and the cache are,
// and the switches that turn a reader off. An account's keys are not sent.
// tests/scan-child.test.mjs compares this list with what the readers use.
export const SCAN_ENV_KEYS = Object.freeze([
  "HOME",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "KIMI_CODE_HOME",
  "USAGE_HUB_DATA_DIR",
  "USAGE_HUB_CLAUDE_SIGNIN_DIR",
  "USAGE_HUB_CLAUDE_LOG_ESTIMATE",
  "USAGE_HUB_CODEX_LOG_ESTIMATE",
  "USAGE_HUB_KIMI_LOG_ESTIMATE",
  "USAGE_HUB_ANTIGRAVITY_LOG_ESTIMATE",
]);

function pick(env, keys) {
  const result = {};
  for (const key of keys) if (typeof env?.[key] === "string") result[key] = env[key];
  return result;
}

const stale = (at) =>
  `The log reader stopped before it finished, so these are the counts it read at ${new Date(at).toISOString()}.`;

export function createScanHost({
  worker = WORKER,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  lingerMs = DEFAULT_LINGER_MS,
  keepLastMs = KEEP_LAST_MS,
  keepHereBytes = KEEP_HERE_BYTES,
  now = Date.now,
} = {}) {
  let current = null;
  let nextId = 0;
  // Set when a scan process cannot be started here at all. The logs are then
  // read inside the collector for as long as it runs.
  let unavailable = false;
  let closed = false;
  const all = new Set();
  const queues = new Map();
  const lastGood = new Map();
  // Profiles whose logs are read inside the collector, by what they are.
  const inside = new Set();

  function place(key, kind, result) {
    const unsaved = result?.unsavedBytes;
    if (!Number.isFinite(unsaved)) return;
    if (unsaved > keepHereBytes && !inside.has(key)) {
      inside.add(key);
      console.warn(`Over ${Math.round(keepHereBytes / 1048576)} MB of ${kind} logs cannot be kept in the disk cache. Reading them inside the collector.`);
    } else if (unsaved <= keepHereBytes / 2) {
      inside.delete(key);
    }
  }

  function start() {
    // The same Node, options and environment as the collector, so that the
    // time zone "today" is counted in and anything preloaded are the same.
    const child = fork(worker, [], {
      stdio: ["ignore", "inherit", "inherit", "ipc"],
      serialization: "advanced",
      windowsHide: true,
    });
    const host = { child, pending: new Map(), retired: false, ready: false, lingering: null, killing: null };
    all.add(host);
    const end = (message) => {
      all.delete(host);
      clearTimeout(host.lingering);
      clearTimeout(host.killing);
      if (current === host) current = null;
      host.retired = true;
      for (const [id, request] of host.pending) {
        host.pending.delete(id);
        clearTimeout(request.timer);
        // Gone before it said it was ready: no such program, a file missing
        // from the package, or no room for one more process.
        request.reject(Object.assign(new Error(message), { notStarted: !host.ready }));
      }
    };
    child.once("error", (error) => end(`The log reader could not be started: ${error.message}`));
    child.once("exit", (code, signal) => {
      end(`The log reader ended before it answered (${signal ?? `exit ${code}`}).`);
    });
    child.on("message", (message) => {
      if (message?.ready) {
        host.ready = true;
        return;
      }
      const request = host.pending.get(message?.id);
      if (!request) return;
      if (message.event) {
        // Sent while the scan runs: a first quota reading to show, or a
        // question only the collector can answer (which sessions another
        // profile has already counted).
        Promise.resolve()
          .then(() => request.events[message.event]?.(message.value))
          .then((answer) => ({ answer }), () => ({ answer: null, failed: true }))
          .then((reply) => {
            if (message.ask && child.connected) child.send({ id: message.id, ...reply }, () => {});
          });
        return;
      }
      host.pending.delete(message.id);
      clearTimeout(request.timer);
      if (message.error) request.reject(new Error(message.error));
      else request.resolve(message.result);
      rest(host);
    });
    return host;
  }

  function stop(host) {
    host.retired = true;
    if (current === host) current = null;
    clearTimeout(host.lingering);
    if (host.child.connected) host.child.disconnect();
    // Told to end by the closed channel. One that does not is ended.
    host.killing ??= setTimeout(() => host.child.kill("SIGKILL"), KILL_AFTER_MS);
    host.killing.unref();
  }

  function rest(host) {
    if (host.pending.size) return;
    if (host.retired) return stop(host);
    clearTimeout(host.lingering);
    host.lingering = setTimeout(() => { if (!host.pending.size) stop(host); }, lingerMs);
    host.lingering.unref();
  }

  function ask(kind, env, payload, events, timeoutMs) {
    return new Promise((resolve, reject) => {
      const host = current && !current.retired ? current : (current = start());
      clearTimeout(host.lingering);
      const id = ++nextId;
      const timer = setTimeout(() => {
        host.pending.delete(id);
        // Ended at once, so that the next scan of these logs never runs
        // beside this one. Other sources it was reading for fail with it and
        // show their last counts for this round.
        host.retired = true;
        if (current === host) current = null;
        host.child.kill("SIGKILL");
        reject(new Error(`The log reader did not finish within ${Math.round(timeoutMs / 1000)} seconds.`));
      }, timeoutMs);
      timer.unref();
      host.pending.set(id, { resolve, reject, timer, events });
      host.child.send({ id, kind, env, payload }, (error) => {
        if (!error || !host.pending.has(id)) return;
        host.pending.delete(id);
        clearTimeout(timer);
        reject(Object.assign(new Error(`The log reader could not be reached: ${error.message}`), { notStarted: !host.ready }));
        rest(host);
      });
    });
  }

  // Answers { estimates, ... } as the scan process sent it. `here` reads the
  // same logs in this process. It is used when no scan process can run, and
  // for a profile whose results cannot be kept on disk (KEEP_HERE_BYTES).
  async function scan(kind, env, payload, { events = {}, here, timeoutMs: limit = timeoutMs } = {}) {
    if (closed) throw new Error("The collector is stopping.");
    if (unavailable && here) return here();
    const forwarded = pick(env, SCAN_ENV_KEYS);
    // One scan of a profile at a time: a second request for the same logs
    // waits for the first, so neither prunes the cache the other is writing.
    const key = JSON.stringify([kind, forwarded]);
    const before = queues.get(key) ?? Promise.resolve();
    const { promise: done, resolve: release } = Promise.withResolvers();
    const tail = before.then(() => done);
    queues.set(key, tail);
    await before;
    try {
      if (closed) throw new Error("The collector is stopping.");
      if (here && inside.has(key)) {
        const result = await here();
        place(key, kind, result);
        return result;
      }
      // Only a scan that can be read here instead is told where to stop.
      const result = await ask(kind, forwarded, here ? { ...payload, stopAbove: keepHereBytes } : payload, events, limit);
      if (here) place(key, kind, result);
      if (here && result.stopped) {
        const whole = await here();
        place(key, kind, whole);
        return whole;
      }
      lastGood.set(key, { at: now(), result });
      return result;
    } catch (error) {
      if (error.notStarted && here) {
        if (!unavailable) console.warn(`${error.message} Reading the logs inside the collector instead.`);
        unavailable = true;
        return await here();
      }
      const last = lastGood.get(key);
      if (!last || now() - last.at > keepLastMs) {
        lastGood.delete(key);
        throw error;
      }
      console.warn(`${error.message} Showing the counts from ${new Date(last.at).toISOString()}.`);
      const note = stale(last.at);
      return {
        ...last.result,
        estimates: last.result.estimates.map((estimate) => ({
          ...estimate,
          estimated: true,
          assumption: estimate.coverageNote ? estimate.assumption : `${estimate.assumption} ${note}`,
          coverageNote: estimate.coverageNote ?? note,
        })),
      };
    } finally {
      release();
      if (queues.get(key) === tail) queues.delete(key);
    }
  }

  // Stopping the collector: no scan outlives it.
  function close() {
    closed = true;
    for (const host of all) {
      host.retired = true;
      clearTimeout(host.lingering);
      try {
        host.child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
    }
    current = null;
  }

  return { scan, close, processes: () => [...all].map((host) => host.child.pid) };
}

// Only the collector turns this on. Anything else that imports a log reader,
// and the scan process itself, reads in its own process.
let shared = null;

export function runScansOutside(options) {
  shared ??= createScanHost(options);
  return shared;
}

// For one release: USAGE_HUB_SCAN_IN_PROCESS=1 reads the logs inside the
// collector as before.
export function scansRunOutside() {
  return shared !== null && !/^(?:1|true|on|yes)$/i.test((process.env.USAGE_HUB_SCAN_IN_PROCESS || "").trim());
}

export function scanOutside(kind, env, payload, options) {
  return shared.scan(kind, env, payload, options);
}

export function stopScans() {
  shared?.close();
}
