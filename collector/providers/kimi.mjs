import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import { decodeJwtPayload } from "../jwt.mjs";
import {
  cardWithoutLimits,
  durationToWindow,
  expectAnswer,
  HUB_VERSION,
  NOT_ASKED,
  numberOrNull,
  providerError,
  readJson,
  toIsoTime,
  usagePercent,
} from "../shared.mjs";
import {
  fetchProviderJson,
  isSafeHeaderValue,
  sanitizeErrorText,
  withRetryAfter,
} from "../provider-refresh.mjs";
import {
  estimateKimiSessionLogTokenEstimates,
  preferredLocalTokenUsage,
} from "../local-token-logs.mjs";
import { estimateWeeklyQuotaTokens } from "../quota-estimate.mjs";
import { providerMonth } from "../billing-cycle.mjs";

const KIMI = {
  id: "kimi",
  name: "Kimi Code",
  shortName: "KM",
  accent: "#b7c8ff",
};

const NOT_SIGNED_IN = "Kimi Code is not signed in. Open it and sign in with /login, or enter a Kimi Code API key.";
const SIGN_IN_REFUSED = "Kimi did not accept the saved sign-in. Open Kimi Code once to renew it.";
const KEY_REFUSED = "Kimi Code API key is not usable. Check KIMI_CODE_API_KEY.";
const OPEN_ONCE = "Open Kimi Code once and the remaining quota appears here.";
const OLD_FIGURES = "Open Kimi Code again to update.";

const DEFAULT_BASE_URL = "https://api.kimi.com";

// Kimi Code keeps a file per site it is signed in to. The second is named after
// a digest of auth.kimi.ai and api.kimi.ai (resolveKimiCodeOAuthKey in its
// source). A sign-in for any other pair of addresses is not looked for.
const SIGN_INS = [
  { site: "kimi.com", base: DEFAULT_BASE_URL, file: "kimi-code.json" },
  { site: "kimi.ai", base: "https://api.kimi.ai", file: "kimi-code-env-0e4f99c69cc27850.json" },
];

const SECONDS_BY_TIME_UNIT = new Map([
  ["SECOND", 1],
  ["MINUTE", 60],
  ["HOUR", 3600],
  ["DAY", 86_400],
  ["WEEK", 604_800],
  ["MONTH", 2_592_000],
]);
const warnedUnknownTimeUnits = new Set();

function durationInSeconds(window) {
  const duration = Number(window?.duration);
  if (!Number.isFinite(duration) || duration <= 0) return null;
  const unit = String(window?.timeUnit || "").toUpperCase();
  const normalized = unit.startsWith("TIME_UNIT_")
    ? unit.slice("TIME_UNIT_".length)
    : unit;
  // Exact matching only: substring checks would misread e.g.
  // TIME_UNIT_MILLISECOND as seconds (a 1000x error).
  const secondsPerUnit = SECONDS_BY_TIME_UNIT.get(normalized);
  if (!secondsPerUnit) {
    if (!warnedUnknownTimeUnits.has(unit) && warnedUnknownTimeUnits.size < 50) {
      warnedUnknownTimeUnits.add(unit);
      console.warn(
        `Kimi usage API returned unrecognized time unit "${String(window?.timeUnit ?? "").slice(0, 40)}"; skipping that quota window.`,
      );
    }
    return null;
  }
  return duration * secondsPerUnit;
}

function normalizeDetail(detail, descriptor) {
  const used = numberOrNull(detail?.used);
  const limit = numberOrNull(detail?.limit);
  const remaining = numberOrNull(detail?.remaining);
  return {
    ...descriptor,
    usedPercent: usagePercent({ used, limit, remaining }),
    used,
    limit,
    remaining,
    resetsAt: toIsoTime(detail?.resetTime ?? detail?.reset_time ?? detail?.resetAt),
  };
}

export function normalizeKimiUsage(
  payload,
  { updatedAt = new Date().toISOString(), source = "Kimi Code API Key", sourceKind = "api_key" } = {},
) {
  const limits = payload?.limits ?? [];
  const quotaUsages =
    payload?.usages && typeof payload.usages === "object" && !Array.isArray(payload.usages)
      ? payload.usages
      : null;
  const accountUsage =
    payload?.usage && typeof payload.usage === "object" && !Array.isArray(payload.usage)
      ? payload.usage
      : null;
  expectAnswer(Array.isArray(limits) && Boolean(quotaUsages || accountUsage || payload?.limits));
  const windows = [];

  const fromRatio = (entry) => {
    const ratio = numberOrNull(entry?.used_ratio);
    if (ratio === null || ratio < 0) return null;
    const usedPercent = usagePercent({ used: ratio * 100, limit: 100 });
    return {
      usedPercent,
      used: null,
      limit: 100,
      remaining:
        usedPercent === null
          ? null
          : Math.max(0, Math.round((100 - usedPercent) * 10) / 10),
      resetsAt: toIsoTime(entry?.reset_time ?? entry?.resetTime),
    };
  };

  if (quotaUsages) {
    const addUsageWindow = (entry, descriptor) => {
      if (!entry || typeof entry !== "object") return;
      const detail = fromRatio(entry);
      if (detail) windows.push({ ...detail, ...descriptor });
    };
    addUsageWindow(quotaUsages.limit_5h, durationToWindow(18_000));
    addUsageWindow(quotaUsages.limit_7d, {
      id: "weekly",
      label: "Weekly",
      durationSeconds: 604_800,
    });
    const month = quotaUsages.limit_month_total;
    addUsageWindow(month, {
      id: "monthly",
      label: "Monthly",
      durationSeconds: 30 * 86_400,
      ...providerMonth(month?.start_time ?? month?.startTime,
        month?.reset_time ?? month?.resetTime, updatedAt),
    });
  }

  if (!windows.length) {
    if (accountUsage) {
      windows.push(
        normalizeDetail(accountUsage, {
          id: "weekly",
          label: "Weekly",
          durationSeconds: 604_800,
        }),
      );
    }

    for (const limit of limits) {
      const durationSeconds = durationInSeconds(limit?.window);
      if (!durationSeconds || !limit?.detail || typeof limit.detail !== "object") continue;
      windows.push(
        normalizeDetail(limit.detail, durationToWindow(durationSeconds)),
      );
    }
  }

  // The account total and a limit can describe the same window. The limit is
  // added later, so it wins.
  const uniqueWindows = [
    ...new Map(windows.map((window) => [window.id, window])).values(),
  ].sort((a, b) => a.durationSeconds - b.durationSeconds);

  return {
    id: KIMI.id,
    name: KIMI.name,
    shortName: KIMI.shortName,
    accent: KIMI.accent,
    state: "ready",
    plan: "Kimi Code",
    source,
    sourceKind,
    host: hostname(),
    updatedAt,
    windows: uniqueWindows,
    balance: null,
    message: null,
  };
}

const signInPath = (env, { file }) =>
  join(env.KIMI_CODE_HOME?.trim() || join(env.HOME || homedir(), ".kimi-code"), "credentials", file);

// Only whether a sign-in is there, not what it is worth.
export const hasKimiSignIn = (env) => SIGN_INS.some((entry) => existsSync(signInPath(env, entry)));

// Kimi Code signs in for a short time, often 15 minutes, and renews that while
// it is open. The collector never does, or the two would end each other's
// session. So a sign-in is good, with a minute to spare, or it has run out and
// Kimi Code only has to be opened, or it is void: Kimi Code empties the token
// once Kimi has taken it back. The best one is first, then the newest.
async function readSignIns(env, now) {
  const found = await Promise.all(SIGN_INS.map(async (entry) => {
    try {
      const saved = await readJson(signInPath(env, entry));
      const token = typeof saved?.access_token === "string" ? saved.access_token.trim() : "";
      const expiry = Number(saved?.expires_at) || 0;
      const expiresAt = expiry >= 10_000_000_000 ? expiry : expiry * 1000;
      const state = !isSafeHeaderValue(token) ? "void" : expiresAt > now + 60_000 ? "good" : "expired";
      return [{ ...entry, token, expiresAt, state }];
    } catch {
      return [];
    }
  }));
  const order = ["good", "expired", "void"];
  return found.flat().sort((a, b) => order.indexOf(a.state) - order.indexOf(b.state) || b.expiresAt - a.expiresAt);
}

// The figures of the last answer, for the time when the sign-in has run out. Of
// the account only a digest is kept, so that another one is not shown them. Where
// the token does not name its user, only that same token is known to be theirs.
function lastReadingPath(env) {
  const folder = env.USAGE_HUB_DATA_DIR?.trim() || (env.HOME && join(env.HOME, ".usage-hub"));
  return folder ? join(folder, "kimi-last-reading.json") : null;
}

function accountDigest({ site, token }) {
  const user = decodeJwtPayload(token)?.user_id ?? { token };
  return createHash("sha256").update(JSON.stringify([site, user])).digest("hex").slice(0, 16);
}

async function keepReading(env, signIn, { updatedAt, windows }) {
  const path = lastReadingPath(env);
  if (!path || !windows.length) return;
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(temp, JSON.stringify({ version: 1, account: accountDigest(signIn), updatedAt, windows }), { flag: "wx", mode: 0o600 });
    await rename(temp, path);
  } catch {
    // The next answer is kept instead.
    await rm(temp, { force: true }).catch(() => {});
  }
}

async function lastReading(env, signIn, now) {
  try {
    const saved = await readJson(lastReadingPath(env));
    const readAt = Date.parse(saved.updatedAt);
    if (saved.version !== 1 || saved.account !== accountDigest(signIn) || !(readAt <= now)) return null;
    // A limit that has started over since says nothing about now.
    const windows = saved.windows.filter((window) => Number.isFinite(window?.usedPercent) &&
      now < (window.resetsAt ? Date.parse(window.resetsAt) : readAt + window.durationSeconds * 1000));
    return windows.length ? { updatedAt: new Date(readAt).toISOString(), windows, old: now - readAt > 10 * 60_000 } : null;
  } catch {
    return null;
  }
}

async function readKimiLocalLogEstimates(env, windows = []) {
  try {
    return await estimateKimiSessionLogTokenEstimates(env, { windows });
  } catch (error) {
    console.warn(
      `Kimi session-log token estimate failed: ${sanitizeErrorText(error?.message) || "unknown error"}`,
    );
    return [];
  }
}

// Every Kimi reading carries the conversion, whichever way its weekly
// percentage was read, alongside local Kimi Code session-log layers when
// available on this machine.
export function withQuotaEstimate(provider, env, logEstimates = []) {
  const logs = Array.isArray(logEstimates) ? logEstimates.filter(Boolean) : [];
  const quotaEstimate = estimateWeeklyQuotaTokens(provider.windows, {
    id: "kimi-code-subscription",
    label: "Kimi Code subscription (combined)",
    capacityTokens: env.USAGE_HUB_KIMI_WEEKLY_TOKEN_CAPACITY,
  });
  const tokenUsage = preferredLocalTokenUsage(logs) || quotaEstimate || null;
  const tokenEstimates = [...logs, quotaEstimate].filter(Boolean);
  return { ...provider, tokenUsage, tokenEstimates };
}

// Where usage is asked, from the address of the API, of its /coding or
// /coding/v1 part, or of the endpoint itself. Throws for anything else: a
// query or a fragment would end up in the middle of the path.
function usageEndpoint(rawBase) {
  const base = new URL(rawBase);
  if (base.protocol !== "https:" || base.username || base.password || base.search || base.hash) {
    throw new Error("not a plain HTTPS address");
  }
  const path = base.pathname.replace(/\/+$/, "");
  const rest = ["/coding/v1/usages", "/coding/v1", "/coding", ""].find((known) => path.endsWith(known));
  return new URL(`${base.origin}${path}${"/coding/v1/usages".slice(rest.length)}`);
}

// A setting only the user can mend, so it is not retried.
function wrongSetting(message, source, updatedAt) {
  return {
    ...providerError(KIMI, new Error(message), source, updatedAt),
    state: "needs_configuration",
    retryable: false,
    tokenUsage: null,
    tokenEstimates: [],
  };
}

export async function collectKimiUsage(env = process.env, { extraAccount = false, now = Date.now() } = {}) {
  const updatedAt = new Date(now).toISOString();
  const apiKey = env.KIMI_CODE_API_KEY?.trim();
  if (apiKey && !isSafeHeaderValue(apiKey)) {
    return wrongSetting("KIMI_CODE_API_KEY contains invalid characters. Re-copy the key without spaces or line breaks.",
      "Kimi Code API Key", updatedAt);
  }
  const source = apiKey ? "Kimi Code API Key" : "Kimi CLI temporary session";
  const sourceKind = apiKey ? "api_key" : "cli_session";
  // What was used on this computer is known, whatever becomes of the question.
  // Additional keys have no CLI profile of their own: never lend them the
  // default profile's sign-in or session totals.
  const logs = (windows) => extraAccount ? [] : readKimiLocalLogEstimates(env, windows);
  async function refused(state, message) {
    const tokenEstimates = await logs();
    return {
      ...providerError({ ...KIMI, authMessage: message }, Object.assign(new Error(message), { status: 401 }), source, updatedAt),
      state,
      tokenUsage: preferredLocalTokenUsage(tokenEstimates),
      tokenEstimates,
    };
  }

  let signIns = apiKey || extraAccount ? [] : await readSignIns(env, now);
  if (!apiKey && !signIns.length) return refused("needs_configuration", extraAccount ? KEY_REFUSED : NOT_SIGNED_IN);

  const ownBase = env.KIMI_CODE_BASE_URL?.trim();
  let endpoint;
  try {
    endpoint = usageEndpoint(ownBase || DEFAULT_BASE_URL);
  } catch {
    return wrongSetting("KIMI_CODE_BASE_URL must be an HTTPS address without a user name, query or fragment, such as https://api.kimi.com.",
      source, updatedAt);
  }

  // Kimi Code's own sign-in goes to the site it was made at and nowhere else.
  // Another address, such as a gateway, needs a key that was made for it.
  if (!apiKey && ownBase) {
    const site = /(?:^|\.)(kimi\.(?:com|ai))$/.exec(endpoint.hostname)?.[1];
    if (!site) {
      return wrongSetting("KIMI_CODE_BASE_URL is not a Kimi address, so the Kimi CLI sign-in is not sent there. Set KIMI_CODE_API_KEY to use it.",
        source, updatedAt);
    }
    signIns = signIns.filter((entry) => entry.site === site);
    if (!signIns.length) return refused("needs_configuration", NOT_SIGNED_IN);
  }

  const [signIn] = signIns;
  if (signIn && !ownBase) endpoint = usageEndpoint(signIn.base);
  if (signIn?.state === "void") return refused("auth_error", NOT_SIGNED_IN);
  if (signIn?.state === "expired") {
    const last = await lastReading(env, signIn, now);
    if (last) {
      const card = {
        ...KIMI,
        state: "ready",
        plan: "Kimi Code",
        source: "Local usage snapshot",
        sourceKind: "local_cache",
        passive: true,
        host: hostname(),
        updatedAt: last.updatedAt,
        windows: last.windows,
        balance: null,
        message: last.old ? OLD_FIGURES : null,
      };
      return { ...withQuotaEstimate(card, env, await logs(last.windows)), [NOT_ASKED]: true };
    }
    const tokenEstimates = await logs();
    return {
      ...cardWithoutLimits(KIMI, {
        message: OPEN_ONCE, updatedAt, tokenUsage: preferredLocalTokenUsage(tokenEstimates), tokenEstimates,
      }),
      [NOT_ASKED]: true,
    };
  }

  try {
    // Kimi's rules ask every client to say who it is, so nothing here claims to
    // be Kimi's own program or passes on the device it is known by.
    const payload = await fetchProviderJson(endpoint, {
      headers: {
        Authorization: `Bearer ${apiKey || signIn.token}`,
        Accept: "application/json",
        "User-Agent": `AI-Usage-Dashboard/${HUB_VERSION}`,
      },
    });
    const provider = normalizeKimiUsage(payload, {
      updatedAt,
      source,
      sourceKind,
    });
    if (signIn) await keepReading(env, signIn, provider);
    return withQuotaEstimate(provider, env, await logs(provider.windows));
  } catch (error) {
    const logEstimates = await logs();
    return withRetryAfter({
      ...providerError({ ...KIMI, authMessage: apiKey ? KEY_REFUSED : SIGN_IN_REFUSED }, error, source, updatedAt),
      tokenUsage: preferredLocalTokenUsage(logEstimates),
      tokenEstimates: logEstimates,
    }, error);
  }
}
