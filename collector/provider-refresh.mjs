import { homedir, networkInterfaces } from "node:os";
import { ASKED_TO_WAIT, LOOK_LESS_OFTEN, NOT_ASKED, SERVER_ANSWERED } from "./shared.mjs";
import { WAKE_GRACE_MS } from "./sleep-watch.mjs";

export { runJsonRpcLineProcess, stopProviderTools } from "./cli-process.mjs";

// When each source is asked again. The collector ticks every minute; a source
// is only contacted when its own clock says so, however often a client polls
// or the user presses refresh. That keeps a busy screen from turning into
// traffic at the vendor.
//
//   answer        -> next attempt after the poll interval
//   brief failure -> one retry after 3 s, then 2, 5, 10, 30 min apart
//   HTTP 429      -> no retry after 3 s: the vendor has just asked for a wait
//   not signed in -> no quick retry: only the user can fix it
//   found, unused -> 5, 10, then 30 min apart: maybe nobody ever signs in
//   nobody asked  -> the next round: only a file on this computer was read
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
const MAX_RETRY_AFTER_MS = 60 * 60_000;

// Internal wait hint parsed from an HTTP 429 Retry-After header. Kept as a
// symbol so it never enters the JSON snapshot sent to clients.
export const RETRY_AFTER_MS = Symbol("retryAfterMs");

export function parseRetryAfterMs(headerValue, nowMs = Date.now()) {
  if (typeof headerValue !== "string") return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds)) return null;
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, Math.round(seconds * 1_000)));
  }
  const timestamp = Date.parse(trimmed);
  if (!Number.isFinite(timestamp)) return null;
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, timestamp - nowMs));
}

// Strips CSI, OSC and 2-byte terminal escape sequences plus non-tab/newline
// control characters that a vendor CLI may emit on stdout or stderr.
// eslint-disable-next-line no-control-regex -- intentionally stripping terminal control bytes
const TERMINAL_ESCAPES = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]|[\x00-\x08\x0b-\x1f\x7f]/g;
const LOCAL_PATH = /(?:file:\/\/|(?<![\w./~-]))(?:~|\/(?:Users|home|root|private|var|tmp|opt|usr|mnt|Volumes|Applications|Library|System))\/[^\s"'`,;:)]*|\b[A-Za-z]:\\[^\s"'`,;)]*/g;
const EMAIL_ADDRESS = /[^\s"'<>(=:/]+@[^\s"'<>)=:/]+\.[A-Za-z]{2,}/g;
const CREDENTIAL_TOKEN = /\b(?:sk-|xai-|gh[pousr]_|github_pat_)[\w-]{8,}|\bAIza[\w-]{20,}|\bya29\.[\w.-]{16,}|\b1\/\/[\w-]{16,}|\bBearer\s+[\w.~+/=-]{8,}|\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*/g;

export function stripTerminalStyling(text) {
  return String(text ?? "").replace(/\r\n?/g, "\n").replace(TERMINAL_ESCAPES, "");
}

// The patterns below try every place in an unbroken run as a start, so their
// time grows with the square of a line's length, and with its cube when the
// line is full of "@": 4 s for 64 KB, on the only thread. Only the start of
// the line is shown, so only the start is read.
const REDACTION_READ_LIMIT = 500;

export function sanitizeErrorText(text, maxLength = 160) {
  const cleaned = stripTerminalStyling(text);
  const wholeLine = cleaned.split("\n").map((line) => line.trim()).find(Boolean) ?? "";
  const firstLine = wholeLine.slice(0, Math.max(REDACTION_READ_LIMIT, maxLength));
  if (!firstLine) return "";
  const home = homedir();
  const homePattern = home.length > 1
    ? new RegExp(`(?<![\\w.-])${home.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}(?![\\w.-])`, "g")
    : null;
  const redacted = (homePattern ? firstLine.replace(homePattern, "~") : firstLine)
    .replace(CREDENTIAL_TOKEN, "[credential]")
    .replace(LOCAL_PATH, "[path]")
    .replace(EMAIL_ADDRESS, "[account]");
  // Half an address or a key at the cut is not seen for what it is. It is
  // only shown when what came before it shrank, and then it is left out.
  const cutShows = firstLine.length < wholeLine.length && redacted.length <= maxLength;
  return (cutShows ? redacted.replace(/\S+$/, "").trimEnd() : redacted).slice(0, maxLength);
}

// Validates values placed into HTTP request headers so copy-pasted newlines,
// spaces or non-ASCII characters produce a clear setup message instead of a
// raw undici ByteString TypeError that retries indefinitely.
export function isSafeHeaderValue(value, { allowSpaces = false, maxLength = 4_096 } = {}) {
  if (typeof value !== "string" || value.length === 0 || value.length > maxLength) return false;
  return (allowSpaces ? /^[\x20-\x7e]+$/ : /^[\x21-\x7e]+$/).test(value);
}

export async function readBoundedText(response, maxBytes = 1024 * 1024) {
  const declared = Number(response?.headers?.get?.("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response?.body?.cancel?.().catch(() => {});
    throw new Error("Service response exceeded size limit.");
  }
  if (response?.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let total = 0;
    let text = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = typeof value === "string" ? Buffer.from(value, "utf8") : value;
        total += chunk.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error("Service response exceeded size limit.");
        }
        text += decoder.decode(chunk, { stream: true });
      }
      text += decoder.decode();
      return text;
    } finally {
      reader.releaseLock?.();
    }
  }
  if (typeof response?.text === "function") {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error("Service response exceeded size limit.");
    }
    return text;
  }
  return null;
}

function detailedNetworkError(error) {
  const code = error?.cause?.code || error?.code;
  if (!code) return null;
  const normalized = String(code).toUpperCase();
  let label = "Network connection failed";
  if (normalized === "ECONNRESET") label = "Connection reset";
  else if (normalized === "ECONNREFUSED") label = "Connection refused";
  else if (normalized === "ENOTFOUND" || normalized === "EAI_AGAIN") {
    label = "DNS lookup failed";
  } else if (normalized.includes("TIMEOUT") || normalized === "ETIMEDOUT") {
    label = "Connection timed out";
  }
  const detailed = new Error(`${label} (${normalized})`, { cause: error });
  detailed.code = normalized;
  return detailed;
}

// Fetches JSON from a provider endpoint without ever following redirects
// (which could leak Authorization/Cookie headers), with a single timeout
// covering headers + body and a strict response byte cap.
export async function fetchProviderJson(
  url,
  options = {},
  { timeoutMs = 20_000, maxBytes = 1024 * 1024, fetchImpl = fetch } = {},
) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      ...options,
      redirect: "manual",
      cache: "no-store",
      signal: controller.signal,
    });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel?.().catch(() => {});
      const error = new Error(
        `Unexpected redirect from service (HTTP ${response.status}); credentials were not forwarded.`,
      );
      error.status = response.status;
      error.payload = null;
      error[SERVER_ANSWERED] = true;
      throw error;
    }
    if (!response.ok) {
      let payload = null;
      try {
        const text = await readBoundedText(response, Math.min(maxBytes, 64 * 1024));
        if (text !== null) payload = text ? JSON.parse(text) : null;
        else if (typeof response.json === "function") payload = await response.json();
      } catch {
        payload = null;
      }
      const error = new Error(`HTTP ${response.status}`);
      error.status = response.status;
      error.payload = payload;
      error[SERVER_ANSWERED] = true;
      if (response.status === 429) {
        const retryAfterMs = parseRetryAfterMs(response.headers?.get?.("retry-after"));
        if (retryAfterMs !== null) error[RETRY_AFTER_MS] = retryAfterMs;
      }
      throw error;
    }
    const text = await readBoundedText(response, maxBytes);
    let payload = null;
    try {
      if (text !== null) payload = text ? JSON.parse(text) : null;
      else if (typeof response.json === "function") payload = await response.json();
    } catch {
      payload = null;
    }
    if (payload === null) {
      throw new Error("Service returned data that could not be parsed");
    }
    return payload;
  } catch (error) {
    if (error?.name === "AbortError" || error?.name === "TimeoutError") {
      throw new Error("Connection timed out");
    }
    const detailed = detailedNetworkError(error);
    if (detailed) throw detailed;
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export function withRetryAfter(card, error) {
  return error?.[RETRY_AFTER_MS] != null
    ? { ...card, [RETRY_AFTER_MS]: error[RETRY_AFTER_MS] }
    : card;
}

// The addresses this computer has on a network. Link-local ones come and go
// without one. A hardened service or a container can be refused the list; no
// change is seen there, and the usual clock decides.
function currentNetwork() {
  try {
    return Object.values(networkInterfaces()).flat()
      .filter(({ internal, address }) => !internal && !address.startsWith("fe80:"))
      .map(({ address }) => address).sort().join(" ");
  } catch {
    return "";
  }
}

function waitFor(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function isTransientError(result) {
  return result?.state === "error" && result?.retryable !== false;
}

// A reading, as opposed to a card that only says what would bring one.
function isReading(result) {
  return result?.state === "ready" && !result[LOOK_LESS_OFTEN] &&
    (!result[NOT_ASKED] || result.windows?.length > 0);
}

// For an adapter that throws. They are meant to return their own error card, so
// this is a bug in one of them; it still must not take the others down.
function unexpectedProviderError(adapter, error, updatedAt) {
  const status = Number(error?.status);
  const authError = status === 401 || status === 403;
  const message = sanitizeErrorText(error?.message) || "Provider adapter temporarily unavailable";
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
    message,
    retryable: !authError && (!status || status === 408 || status === 429 || status >= 500),
    [SERVER_ANSWERED]: Boolean(error?.[SERVER_ANSWERED]),
    [ASKED_TO_WAIT]: status === 429,
    ...(error?.[RETRY_AFTER_MS] != null ? { [RETRY_AFTER_MS]: error[RETRY_AFTER_MS] } : {}),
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
    // This time it was asked for, so its age counts.
    passive: undefined,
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
  network = currentNetwork,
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
        `Adapter ${adapter.id} threw unexpectedly: ${sanitizeErrorText(error?.message) || "unknown error"}`,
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
    state.unusedCount = result?.[LOOK_LESS_OFTEN] ? state.unusedCount + 1 : 0;
    const unusedMs = backoffMs[Math.min(state.unusedCount, backoffMs.length - 1)] ?? 0;
    state.nextAttemptAt = currentTime() + (result?.[NOT_ASKED] ? 0
      : state.unusedCount ? Math.max(intervalMs, unusedMs) : intervalMs);
    // Signed out or not set up is an answer too. The reading from before it must
    // not come back, as "retrying", when the next attempt merely times out.
    state.lastReady = isReading(result) ? result : null;
    return result;
  }

  async function readAdapter(adapter, env, force) {
    const state = providerState.get(adapter.id) || {
      failureCount: 0,
      failureAnswered: false,
      unusedCount: 0,
      lastReady: null,
      lastResult: null,
      nextManualAttemptAt: 0,
      nextAttemptAt: 0,
      attemptedAt: 0,
      network: "",
    };
    providerState.set(adapter.id, state);

    const intervalMs = adapter.pollIntervalMs || pollIntervalMs;
    const nowMs = currentTime();
    // A manual refresh skips the wait only when the last answer was "not set up"
    // or "not signed in": the user has probably just fixed it. Even then it
    // counts once per interval.
    const configurationFailure =
      state.lastResult?.state === "auth_error" ||
      state.lastResult?.state === "needs_configuration" ||
      state.unusedCount > 0;
    const canRetryConfiguration =
      force &&
      configurationFailure &&
      nowMs >= state.nextManualAttemptAt;
    // A wait the vendor asked for, with a 429 or a 5xx, is not over because
    // the computer slept through part of it or has joined another network.
    const worthAskingNow =
      state.failureCount > 0 &&
      !state.failureAnswered &&
      (sleptSince(state.attemptedAt) || network() !== state.network);
    if (
      state.lastResult &&
      nowMs < state.nextAttemptAt &&
      !canRetryConfiguration &&
      !worthAskingNow
    ) {
      return state.lastResult;
    }
    if (force && configurationFailure) {
      state.nextManualAttemptAt = nowMs + intervalMs;
    }

    state.network = network();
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
      : result?.state !== state.lastResult?.state || isReading(state.lastResult);
    if (
      state.lastResult &&
      !isReading(result) &&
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
    const baseDelay = backoffMs[backoffIndex] ?? intervalMs;
    const retryAfter = Number.isFinite(result?.[RETRY_AFTER_MS])
      ? Math.min(MAX_RETRY_AFTER_MS, Math.max(0, result[RETRY_AFTER_MS]))
      : 0;
    state.nextAttemptAt = currentTime() + Math.max(baseDelay, retryAfter);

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
