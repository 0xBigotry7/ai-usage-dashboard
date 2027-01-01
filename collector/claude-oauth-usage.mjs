import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { clampPercent, HUB_VERSION, numberOrNull, toIsoTime } from "./shared.mjs";
import { isSafeHeaderValue, parseRetryAfterMs, readBoundedText } from "./provider-refresh.mjs";

// The stored-token route to Claude's plan usage. The collector reads the
// access token Claude Code keeps and calls the usage endpoint with it. That
// token lasts a few hours and only Claude Code can renew it, so this route
// goes dark whenever the terminal CLI has not been used for a while. The
// route in claude-cli-usage.mjs, where Claude Code fetches its own usage, has
// no such gap and is preferred whenever USAGE_HUB_CLAUDE_BIN is set.
//
// The endpoint is the same data the /usage dialog in Claude Code shows. It is a plain GET against the signed-in account and does not
// call a model, so it spends no tokens. Besides the weekly total it lists
// per-model weekly windows (for example Fable) that the status line never
// receives.
const USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const KEYCHAIN_SERVICE = "Claude Code-credentials";
const CACHE_MS = 5 * 60_000;
// The endpoint's rate limit is strict, and asking again early extends it.
const RATE_LIMIT_WAIT_MS = 15 * 60_000;
// A token this close to its expiry is treated as expired, so a request is
// never sent with a token that lapses on the way.
const EXPIRY_MARGIN_MS = 60_000;
const MAX_CREDENTIALS_BYTES = 256 * 1024;
const MAX_USAGE_RESPONSE_BYTES = 1024 * 1024;

export function claudeOAuthUsageEnabled(env = process.env) {
  return env.USAGE_HUB_CLAUDE_OAUTH_USAGE?.trim() === "1";
}

export function claudeConfigDir(env) {
  return env.CLAUDE_CONFIG_DIR?.trim() || join(env.HOME || homedir(), ".claude");
}

// An extra account whose logs are linked to another's has a log folder of its
// own (see AddAccount.swift). Its limits and its settings are where it signs in.
export function claudeAccountEnvironment(env) {
  const folder = env.USAGE_HUB_CLAUDE_SIGNIN_DIR?.trim();
  return folder ? { ...env, CLAUDE_CONFIG_DIR: folder } : env;
}

// Claude Code keeps ~/.claude.json next to the config directory by default,
// and inside CLAUDE_CONFIG_DIR when that is set.
export function claudeAccountFile(env) {
  return env.CLAUDE_CONFIG_DIR?.trim()
    ? join(env.CLAUDE_CONFIG_DIR.trim(), ".claude.json")
    : join(env.HOME || homedir(), ".claude.json");
}

const TIER_LABELS = { pro: "Pro", max: "Max", team: "Team", enterprise: "Enterprise" };

export async function readClaudePlanName(env = process.env) {
  try {
    const filePath = claudeAccountFile(env);
    const info = await stat(filePath);
    if (!info.isFile()) return null;
    const account = JSON.parse(await readFile(filePath, "utf8"))?.oauthAccount;
    const name = account?.planDisplayName;
    if (typeof name === "string" && name.trim()) return name.trim().slice(0, 60);
  } catch {
    // Fall through: no account file or no plan recorded yet.
  }
  return null;
}

export function planLabelFromSubscription(subscriptionType) {
  if (typeof subscriptionType !== "string") return null;
  return TIER_LABELS[subscriptionType.toLowerCase()] ?? null;
}

function keychainSecret() {
  return new Promise((resolve) => {
    execFile(
      "/usr/bin/security",
      ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-w"],
      { timeout: 10_000, killSignal: "SIGKILL", maxBuffer: 64 * 1024, encoding: "utf8" },
      (error, stdout) => resolve(error ? null : stdout.trim() || null),
    );
  });
}

// Reads the OAuth access token Claude Code stores (macOS Keychain, or the
// credentials file on other systems). The token is used only for the request
// below and is never logged, cached on disk or returned to callers.
export async function readClaudeOAuthCredentials(env = process.env) {
  let raw = process.platform === "darwin" && !env.CLAUDE_CONFIG_DIR?.trim() ? await keychainSecret() : null;
  if (!raw) {
    try {
      const credPath = join(claudeConfigDir(env), ".credentials.json");
      const info = await stat(credPath);
      if (!info.isFile() || info.size > MAX_CREDENTIALS_BYTES) return null;
      raw = await readFile(credPath, "utf8");
    } catch {
      return null;
    }
  }
  try {
    const oauth = JSON.parse(raw)?.claudeAiOauth;
    const accessToken = typeof oauth?.accessToken === "string" ? oauth.accessToken.trim() : "";
    if (!accessToken) return null;
    const rawExpires = numberOrNull(oauth.expiresAt);
    const expiresAt =
      rawExpires !== null && rawExpires > 0 && rawExpires < 10_000_000_000
        ? rawExpires * 1000
        : rawExpires;
    return {
      accessToken,
      expiresAt,
      subscriptionType: oauth.subscriptionType ?? null,
    };
  } catch {
    return null;
  }
}

// The endpoint reports the same reset a few milliseconds apart on each call.
// Rounding to the minute keeps it stable for history and alert de-duplication.
export function resetTime(value) {
  const iso = toIsoTime(value);
  return iso && new Date(Math.round(Date.parse(iso) / 60_000) * 60_000).toISOString();
}

export function weeklyWindow(id, label, usedPercent, resetsAt) {
  return {
    id,
    label,
    durationSeconds: 604_800,
    usedPercent,
    used: null,
    limit: null,
    remaining: null,
    resetsAt,
  };
}

export function normalizeClaudeOAuthUsage(payload) {
  const windows = [];
  const fiveHour = payload?.five_hour;
  const fivePercent = clampPercent(numberOrNull(fiveHour?.utilization));
  if (fivePercent !== null) {
    windows.push({
      id: "five_hour",
      label: "5-hour",
      durationSeconds: 18_000,
      usedPercent: fivePercent,
      used: null,
      limit: null,
      remaining: null,
      resetsAt: resetTime(fiveHour?.resets_at),
    });
  }
  const weekly = payload?.seven_day;
  const weeklyPercent = clampPercent(numberOrNull(weekly?.utilization));
  if (weeklyPercent !== null) {
    windows.push(weeklyWindow("weekly", "Weekly", weeklyPercent, resetTime(weekly?.resets_at)));
  }

  const scoped = [];
  for (const limit of Array.isArray(payload?.limits) ? payload.limits : []) {
    if (limit?.kind !== "weekly_scoped") continue;
    const name = limit?.scope?.model?.display_name;
    const usedPercent = clampPercent(numberOrNull(limit?.percent));
    if (typeof name !== "string" || !name.trim() || usedPercent === null) continue;
    scoped.push({
      model: name.trim(),
      window: weeklyWindow("weekly", "Weekly", usedPercent, resetTime(limit?.resets_at)),
    });
  }
  return { windows, scoped };
}

const readings = new Map();

export function resetClaudeOAuthUsageCache() {
  readings.clear();
}

function isExpired(credentials, now) {
  return Boolean(credentials?.expiresAt) && credentials.expiresAt - EXPIRY_MARGIN_MS <= now;
}

async function fetchUsage(credentials, fetchImpl) {
  if (!credentials) {
    return { ok: false, reason: "no_credentials", message: "Claude Code is not signed in on this Mac." };
  }
  if (!isSafeHeaderValue(credentials.accessToken)) {
    return {
      ok: false,
      reason: "http_401",
      subscriptionType: credentials.subscriptionType,
      message: "Claude sign-in token is damaged. Run claude in a terminal to sign in again.",
    };
  }
  const response = await fetchImpl(USAGE_URL, {
    redirect: "manual",
    cache: "no-store",
    headers: {
      Authorization: `Bearer ${credentials.accessToken}`,
      "anthropic-beta": "oauth-2025-04-20",
      Accept: "application/json",
      "User-Agent": `AI-Usage-Dashboard/${HUB_VERSION}`,
    },
    signal: AbortSignal.timeout(20_000),
  });
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel?.().catch(() => {});
    return {
      ok: false,
      reason: `http_${response.status}`,
      subscriptionType: credentials.subscriptionType,
      message: `Claude usage endpoint answered HTTP ${response.status}.`,
    };
  }
  if (!response.ok) {
    if (response.status === 403) {
      let bodyText = null;
      let oversized = false;
      try {
        bodyText = await readBoundedText(response, 64 * 1024);
      } catch (error) {
        if (error?.message === "Service response exceeded size limit.") oversized = true;
      }
      if (oversized) {
        return {
          ok: false,
          reason: "http_403_blocked",
          subscriptionType: credentials.subscriptionType,
          message: "Access blocked (HTTP 403)",
        };
      }
      if (bodyText !== null) {
        let parsed = null;
        try {
          parsed = bodyText ? JSON.parse(bodyText) : null;
        } catch {
          parsed = null;
        }
        if (parsed === null && bodyText.trim()) {
          return {
            ok: false,
            reason: "http_403_blocked",
            subscriptionType: credentials.subscriptionType,
            message: "Access blocked (HTTP 403)",
          };
        }
      }
    } else {
      await response.body?.cancel?.().catch(() => {});
    }
    const retryAfterMs =
      response.status === 429
        ? parseRetryAfterMs(response.headers?.get?.("retry-after"))
        : null;
    return {
      ok: false,
      reason: `http_${response.status}`,
      subscriptionType: credentials.subscriptionType,
      message: `Claude usage endpoint answered HTTP ${response.status}.`,
      ...(retryAfterMs !== null ? { retryAfterMs } : {}),
    };
  }
  let payload;
  try {
    const text = await readBoundedText(response, MAX_USAGE_RESPONSE_BYTES);
    if (text !== null) payload = text ? JSON.parse(text) : null;
    else if (typeof response.json === "function") payload = await response.json();
    else payload = null;
  } catch (error) {
    if (error?.message === "Service response exceeded size limit.") {
      return {
        ok: false,
        reason: "unexpected_answer",
        subscriptionType: credentials.subscriptionType,
        message: "Claude usage endpoint returned an unexpected answer.",
      };
    }
    payload = null;
  }
  // A page from a proxy, an error envelope, or an empty object: an answer,
  // only not the usage document.
  const looksLikeUsage =
    payload &&
    typeof payload === "object" &&
    !Array.isArray(payload) &&
    (Object.hasOwn(payload, "five_hour") ||
      Object.hasOwn(payload, "seven_day") ||
      Object.hasOwn(payload, "limits"));
  if (!looksLikeUsage) {
    return {
      ok: false,
      reason: "unexpected_answer",
      subscriptionType: credentials.subscriptionType,
      message: "Claude usage endpoint returned an unexpected answer.",
    };
  }
  return {
    ok: true,
    subscriptionType: credentials.subscriptionType,
    ...normalizeClaudeOAuthUsage(payload),
  };
}

// Shared by the Claude and Claude-per-model cards: one request per cache
// period no matter how many cards read it. Only a reading and a rate limit
// are kept. When to ask again after any other failure is for the refresh
// coordinator, which knows about Refresh, a wake and its own retry schedule.
export async function getClaudeOAuthUsage(
  env = process.env,
  { fetchImpl = fetch, now = Date.now() } = {},
) {
  if (!claudeOAuthUsageEnabled(env)) return null;
  const fetchedAt = new Date(Number.isFinite(now) ? now : Date.now()).toISOString();
  const credentials = await readClaudeOAuthCredentials(env);
  if (isExpired(credentials, now)) {
    return {
      ok: false,
      reason: "expired",
      subscriptionType: credentials.subscriptionType,
      message:
        "The cached Claude access token expired. Open Claude Code in this profile or set USAGE_HUB_CLAUDE_BIN to use the CLI.",
      fetchedAt,
    };
  }
  // Hashed, so the token itself never sits in the cache as a key.
  const key = createHash("sha256").update(JSON.stringify([claudeConfigDir(env),
    credentials?.accessToken, credentials?.expiresAt])).digest("hex");
  for (const [id, record] of readings) {
    if (!record.pending && record.until <= now) readings.delete(id);
  }
  const previous = readings.get(key);
  if (previous) return previous.pending ?? previous.result;
  const record = {};
  readings.set(key, record);
  record.pending = (async () => {
    let result;
    try {
      result = await fetchUsage(credentials, fetchImpl);
    } catch (error) {
      result = {
        ok: false,
        reason: "network",
        message: `Claude usage endpoint unreachable: ${error?.name === "TimeoutError" || error?.name === "AbortError" ? "timeout" : "network error"}.`,
      };
    }
    result.fetchedAt = fetchedAt;
    record.result = result;
    record.pending = null;
    if (result.ok) {
      record.until = now + CACHE_MS;
    } else if (result.reason === "http_429") {
      record.until = now + Math.max(RATE_LIMIT_WAIT_MS, result.retryAfterMs ?? 0);
    } else if (readings.get(key) === record) {
      readings.delete(key);
    }
    return result;
  })();
  return record.pending;
}
