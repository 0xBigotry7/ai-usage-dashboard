import { spawn } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { ASKED_TO_WAIT, killTool, SERVER_ANSWERED, TOOL_PROCESS } from "./shared.mjs";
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
const CREDENTIAL_TOKEN = /\b(?:sk-|ghp_|gho_|github_pat_)[\w-]{8,}|\bBearer\s+[\w.~+/=-]{8,}|\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*/g;

export function stripTerminalStyling(text) {
  return String(text ?? "").replace(/\r\n?/g, "\n").replace(TERMINAL_ESCAPES, "");
}

export function sanitizeErrorText(text, maxLength = 160) {
  const cleaned = stripTerminalStyling(text);
  const firstLine = cleaned.split("\n").map((line) => line.trim()).find(Boolean) ?? "";
  if (!firstLine) return "";
  const home = homedir();
  const homePattern = home.length > 1
    ? new RegExp(`(?<![\\w.-])${home.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}(?![\\w.-])`, "g")
    : null;
  const redacted = (homePattern ? firstLine.replace(homePattern, "~") : firstLine)
    .replace(CREDENTIAL_TOKEN, "[credential]")
    .replace(LOCAL_PATH, "[path]")
    .replace(EMAIL_ADDRESS, "[account]");
  return redacted.slice(0, maxLength);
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

// Runs a line-delimited JSON-RPC / control-stream vendor CLI with bounded
// stdout and stderr buffers, strict timeout cleanup, and whole-group SIGKILL
// so a stuck or verbose tool can never exhaust memory or leave orphans behind.
export function runJsonRpcLineProcess(
  binary,
  args,
  {
    env,
    timeoutMs = 15_000,
    maxStdoutBytes = 1024 * 1024,
    maxLineBytes = 512 * 1024,
    maxStderrBytes = 4_096,
    timeoutMessage = "CLI request timed out.",
    startMessages = [],
    onLine,
    onExit,
  },
) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      cwd: tmpdir(),
      env,
      stdio: ["pipe", "pipe", "pipe"],
      ...TOOL_PROCESS,
    });
    let settled = false;
    let complaint = "";
    let totalStdoutBytes = 0;
    let buffer = "";

    function finish(error, result) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      if (child.pid) killTool(child);
      if (error) reject(error);
      else resolve(result);
    }

    function send(message) {
      if (settled || child.stdin.destroyed) return;
      try {
        child.stdin.write(
          `${typeof message === "string" ? message : JSON.stringify(message)}\n`,
        );
      } catch {
        // Ignored: spawn error or close will report the real exit reason.
      }
    }

    const timeout = setTimeout(() => finish(new Error(timeoutMessage)), timeoutMs);

    child.stderr.setEncoding("utf8").on("data", (text) => {
      if (complaint.length < maxStderrBytes) {
        complaint += text.slice(0, maxStderrBytes - complaint.length);
      }
    });

    function deliverLine(rawLine) {
      const line = rawLine.replace(/^\uFEFF/, "").replace(/\r$/, "");
      if (line) onLine(line, { send, finish });
    }

    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      if (settled) return;
      totalStdoutBytes += Buffer.byteLength(chunk, "utf8");
      if (totalStdoutBytes > maxStdoutBytes) {
        finish(new Error("CLI produced more output than expected."));
        return;
      }
      const pieces = (buffer + chunk).split("\n");
      buffer = pieces.pop();
      for (const piece of pieces) {
        if (settled) return;
        if (Buffer.byteLength(piece, "utf8") > maxLineBytes) {
          finish(new Error("CLI produced more output than expected."));
          return;
        }
        deliverLine(piece);
      }
      if (!settled && Buffer.byteLength(buffer, "utf8") > maxLineBytes) {
        finish(new Error("CLI produced more output than expected."));
      }
    });

    child.on("error", finish);
    // Let spawn error (e.g. ENOENT) or close (with stderr complaint) report the
    // real reason instead of racing with an immediate stdin EPIPE.
    child.stdin.on("error", () => {});
    child.on("close", (code, signal) => {
      if (!settled && buffer) deliverLine(buffer);
      if (!settled) finish(onExit({ code, signal, complaint }));
    });

    for (const message of startMessages) send(message);
  });
}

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
