import { ASKED_TO_WAIT, SERVER_ANSWERED } from "./shared.mjs";
import { WAKE_GRACE_MS } from "./sleep-watch.mjs";

// When each source is asked again. The collector ticks every minute; a source
// is only contacted when its own clock says so, however often a client polls
// or the user presses refresh. That keeps a busy screen from turning into
// traffic at the vendor.
//
//   answer        -> next attempt after the poll interval
//   brief failure -> one retry after 3 s, then 2, 5, 10, 30 min apart
//   HTTP 429      -> no retry after 3 s: the vendor has just asked for a wait
//   not signed in -> no quick retry: only the user can fix it
//   asleep        -> a request that got no answer around it says nothing about
//                    the source: it isn't counted, and a wake ends the wait it
//                    left. An HTTP status is an answer, asleep or not.

const DEFAULT_POLL_INTERVAL_MS = 5 * 60_000;
const DEFAULT_RETRY_DELAY_MS = 3_000;
const DEFAULT_BACKOFF_MS = [2 * 60_000, 5 * 60_000, 10 * 60_000, 30 * 60_000];
// Failed rounds before the last good reading gives way to the error.
const DEFAULT_FAILURE_THRESHOLD = 3;
// How soon a source is asked again when a wake spoiled its round.
const DEFAULT_WAKE_RETRY_MS = 10_000;

function waitFor(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function isTransientError(result) {
  return result?.state === "error" && result?.retryable !== false;
}

// For an adapter that throws. They are meant to return their own error card, so
// this is a bug in one of them; it still must not take the others down.
function unexpectedProviderError(adapter, error, updatedAt) {
  const status = Number(error?.status);
  const authError = status === 401 || status === 403;
  return {
    id: adapter.id,
    name: adapter.name,
    shortName: adapter.shortName || adapter.name.slice(0, 2).toUpperCase(),
    accent: adapter.accent || "#7bf1a8",
    state: authError ? "auth_error" : "error",
    plan: null,
    source: adapter.name,
    updatedAt,
    windows: [],
    balance: null,
    message: error?.message || "Provider adapter temporarily unavailable",
    retryable: !authError && (!status || status === 408 || status === 429 || status >= 500),
    [SERVER_ANSWERED]: Boolean(error?.[SERVER_ANSWERED]),
  };
}

// The last good reading, with its own `updatedAt`: clients work out from that
// how old it is.
function staleResult(lastReady, failedResult, failureCount, failureThreshold) {
  const retryMessage = `Stale data · retrying (${failureCount}/${failureThreshold}): ${
    failedResult.message || "Temporarily unable to fetch quota data"
  }`;
  return {
    ...lastReady,
    message: [lastReady.message, retryMessage].filter(Boolean).join(" · "),
  };
}

export function createProviderRefreshCoordinator({
  now = Date.now,
  wait = waitFor,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  retryDelayMs = DEFAULT_RETRY_DELAY_MS,
  backoffMs = DEFAULT_BACKOFF_MS,
  failureThreshold = DEFAULT_FAILURE_THRESHOLD,
  wakeGraceMs = WAKE_GRACE_MS,
  wakeRetryMs = DEFAULT_WAKE_RETRY_MS,
  sleptSince = () => false,
} = {}) {
  const providerState = new Map();

  function currentTime() {
    const value = Number(now());
    return Number.isFinite(value) ? value : Date.now();
  }

  async function collectOnce(adapter, env) {
    try {
      return await adapter.collect(env);
    } catch (error) {
      console.warn(
        `Adapter ${adapter.id} threw unexpectedly: ${error?.message || "unknown error"}`,
      );
      return unexpectedProviderError(
        adapter,
        error,
        new Date(currentTime()).toISOString(),
      );
    }
  }

  function acceptResult(state, result, intervalMs) {
    state.failureCount = 0;
    state.lastResult = result;
    state.nextAttemptAt = currentTime() + intervalMs;
    // Signed out or not set up is an answer too. The reading from before it must
    // not come back, as "retrying", when the next attempt merely times out.
    state.lastReady = result?.state === "ready" ? result : null;
    return result;
  }

  async function readAdapter(adapter, env, force) {
    const state = providerState.get(adapter.id) || {
      failureCount: 0,
      failureAnswered: false,
      lastReady: null,
      lastResult: null,
      nextManualAttemptAt: 0,
      nextAttemptAt: 0,
      attemptedAt: 0,
    };
    providerState.set(adapter.id, state);

    const intervalMs = adapter.pollIntervalMs || pollIntervalMs;
    const nowMs = currentTime();
    // A manual refresh skips the wait only when the last answer was "not set up"
    // or "not signed in": the user has probably just fixed it. Even then it
    // counts once per interval.
    const configurationFailure =
      state.lastResult?.state === "auth_error" ||
      state.lastResult?.state === "needs_configuration";
    const canRetryConfiguration =
      force &&
      configurationFailure &&
      nowMs >= state.nextManualAttemptAt;
    // A wait the vendor asked for, with a 429 or a 5xx, is not over because
    // the computer slept through part of it.
    const wokeWhileBackingOff =
      state.failureCount > 0 &&
      !state.failureAnswered &&
      sleptSince(state.attemptedAt);
    if (
      state.lastResult &&
      nowMs < state.nextAttemptAt &&
      !canRetryConfiguration &&
      !wokeWhileBackingOff
    ) {
      return state.lastResult;
    }
    if (force && configurationFailure) {
      state.nextManualAttemptAt = nowMs + intervalMs;
    }

    let result = await collectOnce(adapter, env);
    let answered = Boolean(result?.[SERVER_ANSWERED]);
    if (isTransientError(result) && !result[ASKED_TO_WAIT]) {
      await wait(retryDelayMs);
      result = await collectOnce(adapter, env);
      // A retry that gets no answer does not take back the one before it.
      answered ||= Boolean(result?.[SERVER_ANSWERED]);
    }
    state.attemptedAt = currentTime();

    // The computer slept through this round, or had only just woken up. A
    // request cut off by that times out, and a command line can even report
    // that nobody is signed in; a proxy still bringing its tunnel up can turn
    // a good key down. Keep what is on screen and ask again shortly. A 429 or
    // a 5xx is the vendor asking for a wait, and is counted as on any other
    // round.
    const doubtful = isTransientError(result)
      ? !answered
      : result?.state !== state.lastResult?.state;
    if (
      state.lastResult &&
      result?.state !== "ready" &&
      doubtful &&
      sleptSince(nowMs - wakeGraceMs)
    ) {
      state.nextAttemptAt = state.attemptedAt + wakeRetryMs;
      return state.lastResult;
    }

    if (!isTransientError(result)) {
      return acceptResult(state, result, intervalMs);
    }

    state.failureCount += 1;
    state.failureAnswered = answered;
    const backoffIndex = Math.min(
      state.failureCount - 1,
      Math.max(0, backoffMs.length - 1),
    );
    state.nextAttemptAt =
      currentTime() + (backoffMs[backoffIndex] || intervalMs);

    if (state.lastReady && state.failureCount < failureThreshold) {
      state.lastResult = staleResult(
        state.lastReady,
        result,
        state.failureCount,
        failureThreshold,
      );
      return state.lastResult;
    }

    state.lastResult = result;
    return result;
  }

  // The collector publishes a round without waiting for its slowest source,
  // so the next round can begin while that source is still being asked. It
  // joins the request then, instead of sending a second one.
  const pending = new Map();
  function collectAdapter(adapter, env, force) {
    if (!pending.has(adapter.id)) {
      pending.set(
        adapter.id,
        readAdapter(adapter, env, force).finally(() => pending.delete(adapter.id)),
      );
    }
    return pending.get(adapter.id);
  }

  return {
    async collect(adapters, env = process.env, { force = false } = {}) {
      return Promise.all(
        adapters.map((adapter) => collectAdapter(adapter, env, force)),
      );
    },
  };
}
