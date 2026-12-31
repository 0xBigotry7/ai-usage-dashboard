import { readFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import {
  durationToWindow,
  expectAnswer,
  HUB_VERSION,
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
  authMessage:
    "Kimi Code credential is unavailable. Configure a long-lived KIMI_CODE_API_KEY.",
};

const DEFAULT_BASE_URL = "https://api.kimi.com";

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
    message:
      sourceKind === "cli_session"
        ? "Using the Kimi CLI's short-lived session; switches automatically once a long-lived API key is configured."
        : null,
  };
}

// Used only while the CLI's own token is still good, with a minute to spare.
// The CLI renews it; the collector never does, or the two would end each
// other's session.
async function readCliCredential(env) {
  const kimiHome = env.KIMI_CODE_HOME?.trim() || join(env.HOME || homedir(), ".kimi-code");
  try {
    const credential = await readJson(
      join(kimiHome, "credentials", "kimi-code.json"),
    );
    const token = typeof credential?.access_token === "string"
      ? credential.access_token.trim()
      : "";
    const rawExpiry = Number(credential?.expires_at);
    const expiresAt = rawExpiry >= 10_000_000_000 ? rawExpiry / 1000 : rawExpiry;
    if (
      !token ||
      !isSafeHeaderValue(token) ||
      !Number.isFinite(expiresAt) ||
      expiresAt <= Date.now() / 1000 + 60
    ) {
      return null;
    }
    return token;
  } catch {
    return null;
  }
}

async function readDeviceId(env) {
  const kimiHome = env.KIMI_CODE_HOME?.trim() || join(env.HOME || homedir(), ".kimi-code");
  try {
    const id = (await readFile(join(kimiHome, "device_id"), "utf8")).trim();
    return isSafeHeaderValue(id, { maxLength: 128 }) ? id : null;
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

export async function collectKimiUsage(env = process.env, { extraAccount = false } = {}) {
  const updatedAt = new Date().toISOString();
  const apiKey = env.KIMI_CODE_API_KEY?.trim();
  if (apiKey && !isSafeHeaderValue(apiKey)) {
    return {
      ...providerError(
        KIMI,
        new Error("KIMI_CODE_API_KEY contains invalid characters. Re-copy the key without spaces or line breaks."),
        "Kimi Code API Key",
        updatedAt,
      ),
      state: "needs_configuration",
      retryable: false,
      tokenUsage: null,
      tokenEstimates: [],
    };
  }
  // Additional keys have no CLI profile of their own. Never borrow the
  // default profile's sign-in, device identifier or session totals.
  const cliToken = apiKey || extraAccount ? null : await readCliCredential(env);
  const token = apiKey || cliToken;
  const source = apiKey ? "Kimi Code API Key" : "Kimi CLI temporary session";
  const sourceKind = apiKey ? "api_key" : "cli_session";

  if (!token) {
    const error = new Error("Missing long-lived Kimi Code API key");
    error.status = 401;
    const result = providerError(
      KIMI,
      error,
      "Waiting for Kimi Code API Key",
      updatedAt,
    );
    result.state = "needs_configuration";
    result.tokenUsage = null;
    return result;
  }

  let endpoint;
  try {
    endpoint = usageEndpoint(env.KIMI_CODE_BASE_URL?.trim() || DEFAULT_BASE_URL);
  } catch {
    // Only the user can mend the setting, so this is not retried.
    return {
      ...providerError(
        KIMI,
        new Error("KIMI_CODE_BASE_URL must be an HTTPS address without a user name, query or fragment, such as https://api.kimi.com."),
        source,
        updatedAt,
      ),
      state: "needs_configuration",
      retryable: false,
      tokenUsage: null,
      tokenEstimates: [],
    };
  }

  // The CLI's own sign-in goes to Kimi and nowhere else. Another address, such
  // as a gateway, needs a key that was made for it.
  if (cliToken && !/(^|\.)kimi\.(com|ai)$/.test(endpoint.hostname)) {
    return {
      ...providerError(
        KIMI,
        new Error("KIMI_CODE_BASE_URL is not a Kimi address, so the Kimi CLI sign-in is not sent there. Set KIMI_CODE_API_KEY to use it."),
        source,
        updatedAt,
      ),
      state: "needs_configuration",
      retryable: false,
      tokenUsage: null,
      tokenEstimates: [],
    };
  }

  try {
    const deviceId = extraAccount ? null : await readDeviceId(env);

    const payload = await fetchProviderJson(endpoint, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        "User-Agent": `AI-Usage-Dashboard/${HUB_VERSION}`,
        "X-Msh-Platform": "kimi_code_cli",
        ...(deviceId ? { "X-Msh-Device-Id": deviceId } : {}),
      },
    });
    const provider = normalizeKimiUsage(payload, {
      updatedAt,
      source,
      sourceKind,
    });
    const logEstimates = extraAccount ? [] : await readKimiLocalLogEstimates(env, provider.windows);
    return withQuotaEstimate(provider, env, logEstimates);
  } catch (error) {
    const logEstimates = extraAccount ? [] : await readKimiLocalLogEstimates(env);
    return withRetryAfter({
      ...providerError(KIMI, error, source, updatedAt),
      tokenUsage: preferredLocalTokenUsage(logEstimates),
      tokenEstimates: logEstimates,
    }, error);
  }
}
