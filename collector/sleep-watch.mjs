// Tells when the computer has been asleep. Nothing announces that to a Node
// process, but a short timer that fires far too late gives it away. The wall
// clock is read on purpose: on some systems the monotonic one stops in sleep.
//
// A Mac with its lid closed also wakes for a few seconds every so often. Those
// count as wakes here; from the inside they look the same.

const TICK_MS = 5_000;
// A tick this much too late means sleep. A busy event loop is late by far less.
const GAP_MS = 15_000;
// After a wake the network needs a moment to come back. A request sent within
// this long of one may have failed for that reason alone.
export const WAKE_GRACE_MS = 60_000;

function pause(milliseconds, signal) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    };
    const onAbort = () => {
      clearTimeout(timer);
      finish();
    };
    const timer = setTimeout(finish, milliseconds);
    timer.unref();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function createSleepWatch({ now = Date.now, tickMs = TICK_MS, gapMs = GAP_MS } = {}) {
  const safeTickMs = Number.isFinite(tickMs) && tickMs > 0 ? tickMs : TICK_MS;
  const safeGapMs = Number.isFinite(gapMs) && gapMs > 0 ? gapMs : GAP_MS;
  let timer = null;
  let lastTick = 0;
  let wokeAt = 0;
  let onWake = null;

  function check() {
    if (!timer) return;
    const time = now();
    if (!Number.isFinite(time)) return;
    const late = time - lastTick - safeTickMs;
    lastTick = time;
    // The clock was set back past the wake. A smaller step is left alone:
    // clocks are often corrected right after a wake.
    if (wokeAt > time) wokeAt = 0;
    if (late < safeGapMs) return;
    wokeAt = time;
    try {
      onWake?.();
    } catch (error) {
      console.warn(`Wake callback failed: ${error?.message || "unknown error"}`);
    }
  }

  return {
    start(callback) {
      this.stop();
      onWake = callback;
      const initial = now();
      lastTick = Number.isFinite(initial) ? initial : Date.now();
      timer = setInterval(check, safeTickMs);
      timer.unref();
    },
    stop() {
      clearInterval(timer);
      timer = null;
      wokeAt = 0;
      onWake = null;
    },
    // Looks at the clock itself: right after a wake, other timers that ran out
    // during the sleep may fire before this one does.
    sleptSince(time) {
      check();
      return Number.isFinite(time) && wokeAt > 0 && wokeAt >= time;
    },
  };
}

// The rounds that follow a wake: one at once, the later ones for sources the
// network wasn't ready for. Each starts only when the one before it is done,
// and a newer wake starts over without overlapping an in-flight round.
export function createWakeRounds(round, { rounds = 3, gapMs = 20_000, wait = pause } = {}) {
  let latest = 0;
  let inFlight = null;
  let activeWait = null;

  function cancelWait() {
    activeWait?.abort();
    activeWait = null;
  }

  return {
    async start() {
      const mine = ++latest;
      cancelWait();
      for (let count = 0; count < rounds; count += 1) {
        if (count > 0) {
          const controller = new AbortController();
          activeWait = controller;
          await wait(gapMs, controller.signal);
          if (activeWait === controller) activeWait = null;
        }
        if (mine !== latest) return;
        while (inFlight) {
          await inFlight.catch(() => {});
          if (mine !== latest) return;
        }
        const current = Promise.resolve().then(() => round());
        inFlight = current;
        try {
          await current;
        } finally {
          if (inFlight === current) inFlight = null;
        }
      }
    },
    stop() {
      latest += 1;
      cancelWait();
    },
  };
}

// One per process. Until the collector starts it, nothing counts as sleep.
export const sleepWatch = createSleepWatch();

// What the collector does about sleep, in one call: the watch runs, and every
// wake is followed by its rounds.
export function watchForWakes(round, { watch = sleepWatch, ...pacing } = {}) {
  const wakeRounds = createWakeRounds(round, pacing);
  watch.start(() => {
    void wakeRounds.start().catch((error) => {
      console.warn(`Wake refresh round failed: ${error?.message || "unknown error"}`);
    });
  });
  return {
    stop() {
      watch.stop();
      wakeRounds.stop();
    },
  };
}
