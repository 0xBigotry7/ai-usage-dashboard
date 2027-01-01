import { readFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";

// Read, and not imported with an attribute: the command line loads this file
// before it checks the Node version, and a Node too old for that syntax would
// stop on it without ever saying which version is needed.
export const HUB_VERSION = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
).version;

// How often the collector looks at its sources. How often a source is really
// contacted is up to provider-refresh.mjs. Node's setInterval uses a signed
// 32-bit integer and silently turns values above 2^31-1 ms into a 1ms loop.
const MAX_TIMER_MS = 2_147_483_647;

export function resolvePollIntervalMs(
  raw,
  { fallbackMs = 60_000, minimumMs = 30_000, maximumMs = MAX_TIMER_MS } = {},
) {
  const fallback = Math.min(maximumMs, Math.max(minimumMs, fallbackMs));
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw !== "string" && typeof raw !== "number") {
    console.warn(
      `Invalid USAGE_HUB_POLL_INTERVAL_MS value; falling back to ${fallbackMs}ms.`,
    );
    return fallback;
  }
  const trimmed = String(raw).trim();
  const parsed = trimmed === "" ? fallbackMs : Number(trimmed);
  if (!Number.isFinite(parsed)) {
    console.warn(
      `Invalid USAGE_HUB_POLL_INTERVAL_MS value "${raw}"; falling back to ${fallbackMs}ms.`,
    );
    return fallback;
  }
  if (parsed < minimumMs) {
    console.warn(
      `USAGE_HUB_POLL_INTERVAL_MS=${trimmed} is below the minimum; using ${minimumMs}ms.`,
    );
    return minimumMs;
  }
  if (parsed > maximumMs) {
    console.warn(
      `USAGE_HUB_POLL_INTERVAL_MS=${trimmed} exceeds the maximum; using ${maximumMs}ms.`,
    );
    return maximumMs;
  }
  return Math.round(parsed);
}

export function parseEnvAssignment(rawLine) {
  if (typeof rawLine !== "string") return null;
  const line = rawLine.trim();
  if (!line || line.startsWith("#")) return null;
  const assignment = /^export\s+/.test(line)
    ? line.replace(/^export\s+/, "").trim()
    : line;
  const separator = assignment.indexOf("=");
  if (separator <= 0) return null;
  const key = assignment.slice(0, separator).trim();
  if (!key) return null;
  let value = assignment.slice(separator + 1).trim();
  if (
    value.length >= 2 &&
    ((value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'")))
  ) {
    value = value.slice(1, -1);
  }
  return { key, value };
}

// One decimal, as the vendors show it. Not a number stays null: a missing
// reading must never turn into 0%.
export function clampPercent(value) {
  if (!Number.isFinite(value)) return null;
  return Math.max(0, Math.min(100, Math.round(value * 10) / 10));
}

export function numberOrNull(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

const MAX_ISO_MS = Date.UTC(9999, 11, 31, 23, 59, 59, 999);

export function toIsoTime(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return null;
    // Vendors send either unit. Ten billion is the year 2286 in seconds and
    // April 1970 in milliseconds, so no real time is ambiguous.
    const milliseconds = value < 10_000_000_000 ? value * 1000 : value;
    if (milliseconds <= 0 || milliseconds > MAX_ISO_MS) return null;
    return new Date(milliseconds).toISOString();
  }
  if (typeof value !== "string" && !(value instanceof Date)) return null;
  if (typeof value === "string" && !value.trim()) return null;
  const date = new Date(value);
  const time = date.getTime();
  return Number.isFinite(time) && time > 0 && time <= MAX_ISO_MS ? date.toISOString() : null;
}

export function durationToWindow(durationSeconds) {
  if (durationSeconds === 18_000) {
    return { id: "five_hour", label: "5-hour", durationSeconds };
  }
  if (durationSeconds === 604_800) {
    return { id: "weekly", label: "Weekly", durationSeconds };
  }
  if (durationSeconds === 86_400) {
    return { id: "daily", label: "Daily", durationSeconds };
  }
  const hours = Math.round((durationSeconds / 3600) * 10) / 10;
  return {
    id: `window_${durationSeconds}`,
    label: hours >= 24 ? `${Math.round(hours / 24)}-day` : `${hours}-hour`,
    durationSeconds,
  };
}

// Null without a limit to measure against. Nothing here guesses one.
export function usagePercent({ used, limit, remaining }) {
  const usedNumber = numberOrNull(used);
  const limitNumber = numberOrNull(limit);
  const remainingNumber = numberOrNull(remaining);

  if (usedNumber !== null && limitNumber !== null && limitNumber > 0) {
    return clampPercent((usedNumber / limitNumber) * 100);
  }
  if (remainingNumber !== null && limitNumber !== null && limitNumber > 0) {
    return clampPercent(((limitNumber - remainingNumber) / limitNumber) * 100);
  }
  return null;
}

// Far more than a sign-in or a saved reading can be. What is no regular file,
// such as a pipe, could keep its reader waiting for ever.
const MAX_JSON_FILE_BYTES = 16 * 1024 * 1024;

export async function readJson(path) {
  const info = await stat(path);
  // A directory is refused by readFile, with a code its callers know.
  if (!info.isDirectory() && (!info.isFile() || info.size > MAX_JSON_FILE_BYTES)) throw new Error("unreadable");
  return JSON.parse(await readFile(path, "utf8"));
}

export function resolveHomePath(path) {
  if (!path) return path;
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return resolve(homedir(), path.slice(2));
  return resolve(path);
}

// `fetch` reports every network failure as "fetch failed"; the reason is one
// level down, in `cause` (or `cause.errors` for dual-stack AggregateError).
// Cards show this text, so it has to say what happened.
function detailedNetworkError(error) {
  const code =
    error?.cause?.code ||
    error?.cause?.errors?.find((entry) => entry?.code)?.code ||
    error?.code;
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

// On a failure, and on its card, when the vendor's server answered with an
// HTTP status: the request got through, unlike one that timed out or found no
// network. The refresh clock puts only the second kind down to sleep. A symbol,
// so it is the collector's own and never part of the JSON a client is sent.
export const SERVER_ANSWERED = Symbol("serverAnswered");

// On a failure, and on its card, when the vendor answered HTTP 429: it asked
// for a wait, so the request is not sent again three seconds later.
export const ASKED_TO_WAIT = Symbol("askedToWait");

// On an answer that says the account has no such thing to show, a limit its
// plan does not include. The refresh clock keeps it as the answer it is, and
// no card is made of it: nothing is wrong and the user has nothing to set up.
export const NOT_ON_THIS_ACCOUNT = Symbol("notOnThisAccount");

// A local tool was detected but has no usage to show. Keep this distinct
// from a failed read or a real zero, and out of serialized snapshots.
export const EMPTY_LOCAL_READING = Symbol("emptyLocalReading");

// On an environment: the values that were found and not set, { KEY: value }.
export const DISCOVERED = Symbol("discovered");

// On an answer found without asking anyone. The refresh clock looks again on
// the next round, as there is no vendor to spare.
export const NOT_ASKED = Symbol("notAsked");

// On the answer that a source which was only found has nobody signed in, or a
// key that is no longer good. Whoever does not use it will not change that, so
// the refresh clock looks less and less often.
export const LOOK_LESS_OFTEN = Symbol("lookLessOften");

// On the OpenCode card, how to total the tokens its Go plan paid for; on the
// OpenCode Go card, that it shows them. One reading serves both cards.
export const OPENCODE_GO_TOKENS = Symbol("openCodeGoTokens");

// On the OpenCode card, the same card with nothing taken off it. It is shown
// for as long as no OpenCode Go card is there to show its part.
export const OPENCODE_ALL_TOKENS = Symbol("openCodeAllTokens");

const MAX_JSON_RESPONSE_BYTES = 10 * 1024 * 1024;

async function readBoundedText(response, maxBytes = MAX_JSON_RESPONSE_BYTES) {
  const declared = Number(response.headers?.get?.("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel?.().catch(() => {});
    throw new Error("Service returned a response that is too large");
  }
  if (!response.body || typeof response.body[Symbol.asyncIterator] !== "function") {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error("Service returned a response that is too large");
    }
    return text;
  }
  const decoder = new TextDecoder("utf-8");
  let bytes = 0;
  let text = "";
  for await (const chunk of response.body) {
    const view = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    bytes += view.byteLength;
    if (bytes > maxBytes) {
      await response.body?.cancel?.().catch(() => {});
      throw new Error("Service returned a response that is too large");
    }
    text += typeof chunk === "string" ? chunk : decoder.decode(view, { stream: true });
  }
  return text + decoder.decode();
}

export async function fetchJson(url, options = {}, timeoutMs = 20_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  const signal = options.signal
    ? AbortSignal.any([options.signal, controller.signal])
    : controller.signal;
  try {
    const response = await fetch(url, {
      ...options,
      cache: "no-store",
      signal,
    });
    const text = await readBoundedText(response);
    let payload = null;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch {
      payload = null;
    }
    if (!response.ok) {
      const error = new Error(`HTTP ${response.status}`);
      error.status = response.status;
      error.payload = payload;
      error[SERVER_ANSWERED] = true;
      throw error;
    }
    if (payload === null) {
      throw new Error("Service returned data that could not be parsed");
    }
    return payload;
  } catch (error) {
    if (controller.signal.aborted || error?.name === "AbortError") {
      throw new Error("Connection timed out");
    }
    const detailed = detailedNetworkError(error);
    if (detailed) throw detailed;
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

// For an answer that parsed but is not the document asked for: an error sent
// with HTTP 200, a proxy's page, an empty object. Each normalizer names the
// field that proves the document. Read with defaults instead, such an answer
// would show as a healthy source that has nothing to report.
export function expectAnswer(proof) {
  if (!proof) throw new Error("The service returned an unexpected answer.");
}

// The League reads every retained log, far more than the dashboard's week,
// and keeps what it parsed so that a second look is quick. Ten minutes after
// the last one nobody is looking any more, and the records are let go instead
// of staying in memory for as long as the collector runs.
const LEAGUE_CACHE_IDLE_MS = 10 * 60_000;
const leagueCacheTimers = new WeakMap();

export function keepLeagueCacheWhileUsed(caches, key) {
  const cache = caches?.get?.(key);
  if (!cache || (typeof cache !== "object" && typeof cache !== "function")) return;
  clearTimeout(leagueCacheTimers.get(cache));
  leagueCacheTimers.set(
    cache,
    setTimeout(() => {
      if (caches.get(key) === cache) caches.delete(key);
    }, LEAGUE_CACHE_IDLE_MS).unref(),
  );
}

// The environment handed to a vendor's own CLI: enough to find its sign-in
// and reach the network, and nothing else. Keys loaded from the private env
// file for other providers never reach it.
const CLIENT_ENV_KEYS = [
  "USER", "LOGNAME", "TMPDIR", "LANG", "LC_ALL",
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
  "http_proxy", "https_proxy", "all_proxy", "no_proxy",
];

export function clientEnvironment(env = process.env, extraKeys = []) {
  const source = env ?? {};
  const result = { HOME: source.HOME || homedir(), PATH: source.PATH || "/usr/bin:/bin" };
  for (const key of [...CLIENT_ENV_KEYS, ...extraKeys]) {
    if (typeof source[key] === "string" && source[key].trim()) result[key] = source[key];
  }
  return result;
}

// agy looks for a newer version of itself whenever it runs, and can then
// replace the program. This is its documented switch against that: a reading
// must not change what the user has installed.
export function agyEnvironment(env = process.env) {
  return { ...clientEnvironment(env), AGY_CLI_DISABLE_AUTO_UPDATE: "true" };
}

// A vendor tool leads its own process group. A timeout must also stop any
// workers started by a wrapper, without signalling an existing terminal.
export const TOOL_PROCESS = { detached: process.platform !== "win32" };

export function killTool(child, signal = "SIGKILL") {
  if (!child) return;
  if (TOOL_PROCESS.detached && Number.isInteger(child.pid) && child.pid > 0) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // No such group: the tool never started or is gone, or this is Windows,
      // which has none.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Already gone.
  }
}

// What starting a program reports when the path is not one: nothing there, a
// folder, a file that may not be run. Null for any other failure.
const NOT_A_PROGRAM = new Set(["ENOENT", "EACCES", "ENOTDIR"]);

export function notAProgram(error, variable) {
  return NOT_A_PROGRAM.has(error?.code) && String(error.syscall).startsWith("spawn")
    ? `${variable} does not point to a program that can be run.`
    : null;
}

// The card of a source that could not be read. `retryable` drives the refresh
// clock: a rejected key or a wrong address won't mend itself in three seconds.
export function providerError(provider, error, source, updatedAt = new Date().toISOString()) {
  const status = error?.status;
  // The vendors refuse a key in JSON. A 403 with any other body comes from a
  // proxy or a firewall on the way: the key may be fine, and it can pass.
  const blocked = status === 403 && error.payload === null;
  const authError = (status === 401 || status === 403) && !blocked;
  const retryable =
    !authError &&
    (!status || blocked || status === 408 || status === 429 || status >= 500);
  return {
    id: provider.id,
    name: provider.name,
    shortName: provider.shortName,
    accent: provider.accent,
    state: authError ? "auth_error" : "error",
    plan: null,
    source,
    updatedAt,
    windows: [],
    balance: null,
    message: authError
      ? provider.authMessage
      : blocked
        ? "Access blocked (HTTP 403)"
        : (typeof error?.message === "string" && error.message) || "Temporarily unable to fetch quota data",
    retryable,
    [SERVER_ANSWERED]: Boolean(error?.[SERVER_ANSWERED]),
    [ASKED_TO_WAIT]: status === 429,
  };
}

// The card of a tool whose quota can't be asked for right now, though nothing
// is broken: what its logs counted, and the sentence that says what brings the
// ring. With nothing counted either, it waits.
export function cardWithoutLimits(provider, { message, updatedAt, tokenUsage = null, tokenEstimates = [] }) {
  const counted = tokenEstimates.length > 0;
  return {
    id: provider.id,
    name: provider.name,
    shortName: provider.shortName,
    accent: provider.accent,
    state: counted ? "ready" : "needs_configuration",
    plan: null,
    source: `Local ${provider.name} session logs`,
    sourceKind: counted ? "session_logs" : "local_cache",
    updatedAt,
    windows: [],
    balance: null,
    message,
    tokenUsage,
    tokenEstimates,
  };
}
