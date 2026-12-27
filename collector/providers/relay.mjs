import { hostname } from "node:os";
import {
  clampPercent,
  expectAnswer,
  HUB_VERSION,
  numberOrNull,
  providerError,
  SERVER_ANSWERED,
  toIsoTime,
} from "../shared.mjs";
import {
  fetchProviderJson,
  isSafeHeaderValue,
  sanitizeErrorText,
  withRetryAfter,
} from "../provider-refresh.mjs";

const RELAY = {
  id: "relay",
  name: "API Relay",
  shortName: "RL",
  accent: "#14b8a6",
  authMessage: "Relay API credential was rejected. Check RELAY_API_KEY and RELAY_ADAPTER.",
};

const VALID_ADAPTERS = new Set([
  "newapi-account",
  "newapi-token",
  "oneapi-billing",
  "sub2api",
  "custom",
]);

const FORBIDDEN_SEGMENTS = new Set(["__proto__", "prototype", "constructor"]);
const LOCALHOST_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const DEFAULT_QUOTA_PER_UNIT = 500_000;
const REQUEST_TIMEOUT_MS = 12_000;
const PERIOD_SPEND_TIMEOUT_MS = 10_000;
const BILLING = "prepaid";

function roundMoney(value) {
  if (!Number.isFinite(value)) return null;
  return Math.round(value * 10_000) / 10_000;
}

function relayCardMeta(env) {
  const customName = typeof env?.RELAY_NAME === "string" ? env.RELAY_NAME.trim() : "";
  return {
    ...RELAY,
    name: customName ? customName.slice(0, 64) : RELAY.name,
  };
}

export function isRelayConfigured(env = process.env) {
  return Boolean(
    env?.RELAY_ADAPTER?.trim() &&
      env?.RELAY_BASE_URL?.trim() &&
      env?.RELAY_API_KEY?.trim(),
  );
}

export function normalizeRelayBaseUrl(rawUrl, { stripV1 = true } = {}) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    throw new Error("RELAY_BASE_URL is required.");
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error("RELAY_BASE_URL must be a valid URL.");
  }

  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("RELAY_BASE_URL must not include credentials, query parameters, or fragments.");
  }

  const isLocalHttp =
    parsed.protocol === "http:" && LOCALHOST_HOSTS.has(parsed.hostname.toLowerCase());
  if (parsed.protocol !== "https:" && !isLocalHttp) {
    throw new Error("RELAY_BASE_URL must use https:// (http:// is allowed only for localhost).");
  }

  let pathname = parsed.pathname.replace(/\/+$/, "");
  if (stripV1 && /\/v1$/i.test(pathname)) {
    pathname = pathname.slice(0, -3);
  }
  return `${parsed.origin}${pathname}`;
}

export function readDotPath(obj, path) {
  if (typeof path !== "string" || !path.trim()) {
    throw new Error("Dot-path must be a non-empty string.");
  }
  const segments = path.trim().split(".");
  if (segments.length === 0 || segments.length > 12) {
    throw new Error("Dot-path must have between 1 and 12 segments.");
  }
  for (const seg of segments) {
    if (!seg || FORBIDDEN_SEGMENTS.has(seg)) {
      throw new Error(`Unsafe or invalid dot-path segment: "${seg}".`);
    }
  }
  let current = obj;
  for (const seg of segments) {
    if (current === null || current === undefined || typeof current !== "object") {
      return undefined;
    }
    if (!Object.hasOwn(current, seg)) {
      return undefined;
    }
    current = current[seg];
  }
  return current;
}

function validateDotPath(path, label) {
  // Re-use readDotPath validation on an empty object without executing unsafe access.
  try {
    readDotPath({}, path);
    return path.trim();
  } catch (err) {
    throw new Error(`${label}: ${err.message}`);
  }
}

function validateCustomEndpointPath(rawPath) {
  const path = typeof rawPath === "string" && rawPath.trim() ? rawPath.trim() : "/user/balance";
  if (
    !path.startsWith("/") ||
    path.length > 256 ||
    path.includes("..") ||
    path.includes("\\") ||
    path.includes("//") ||
    path.includes("?") ||
    path.includes("#") ||
    // eslint-disable-next-line no-control-regex -- intentionally rejecting control chars and whitespace
    /[\x00-\x20\x7f]/.test(path)
  ) {
    throw new Error(
      "RELAY_CUSTOM_PATH must start with \"/\" and must not contain \"..\", \"\\\\\", \"//\", query strings, or fragments.",
    );
  }
  return path;
}

function parseTimestampIso(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return null;
    const ms = value < 1_000_000_000_000 ? value * 1000 : value;
    return toIsoTime(ms);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const numeric = Number(trimmed);
      if (!Number.isFinite(numeric) || numeric <= 0) return null;
      const ms = numeric < 1_000_000_000_000 ? numeric * 1000 : numeric;
      return toIsoTime(ms);
    }
    return toIsoTime(trimmed);
  }
  return toIsoTime(value);
}

function computeLocalPeriodStarts(now, tzOffsetMinutes = null) {
  if (Number.isFinite(tzOffsetMinutes)) {
    // tzOffsetMinutes matches Date.prototype.getTimezoneOffset() semantics
    // (UTC minus local, e.g. -480 for UTC+8, -330 for IST UTC+5:30).
    const shifted = new Date(now.getTime() - tzOffsetMinutes * 60_000);
    const y = shifted.getUTCFullYear();
    const m = shifted.getUTCMonth();
    const d = shifted.getUTCDate();
    const todayStartMs = Date.UTC(y, m, d) + tzOffsetMinutes * 60_000;
    const weekStartMs = todayStartMs - 6 * 86_400_000;
    const monthStartMs = Date.UTC(y, m, 1) + tzOffsetMinutes * 60_000;
    return { todayStartMs, weekStartMs, monthStartMs };
  }
  const todayStartMs = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const weekStartMs = todayStartMs - 6 * 86_400_000;
  const monthStartMs = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
  return { todayStartMs, weekStartMs, monthStartMs };
}

function sumNewApiDataRows(payload, unit) {
  if (!payload || typeof payload !== "object" || payload.success === false) return null;
  if (!Array.isArray(payload.data)) return null;
  let totalQuota = 0;
  for (const row of payload.data) {
    if (!row || typeof row !== "object") return null;
    // Strict field check: malformed rows or fork fields like sumQuota return null
    // so fallback preserves all-time spend rather than reporting wrong sums.
    const quota = numberOrNull(row.quota);
    if (quota === null) return null;
    totalQuota += Math.max(0, quota);
  }
  return roundMoney(totalQuota / unit);
}

function makeReadyCard(meta, { plan, source, updatedAt, windows = [], balance = null, message = null, extra = null }) {
  return {
    id: meta.id,
    name: meta.name,
    shortName: meta.shortName,
    accent: meta.accent,
    state: "ready",
    billing: BILLING,
    plan,
    source,
    sourceKind: "api_key",
    host: hostname(),
    updatedAt,
    windows,
    balance,
    message,
    tokenUsage: null,
    tokenEstimates: [],
    ...(extra ?? null),
  };
}

function needsSetup(meta, message, source, updatedAt) {
  return {
    ...providerError(meta, new Error(message), source, updatedAt),
    state: "needs_configuration",
    retryable: false,
    billing: BILLING,
    tokenUsage: null,
    tokenEstimates: [],
  };
}

async function fetchStatusMeta(baseUrl, headers, { timeoutMs, fetchImpl }) {
  try {
    const statusBody = await fetchProviderJson(
      `${baseUrl}/api/status`,
      { headers },
      { timeoutMs, fetchImpl },
    );
    const rawUnit = numberOrNull(statusBody?.data?.quota_per_unit);
    const unit = rawUnit !== null && rawUnit > 0 ? rawUnit : DEFAULT_QUOTA_PER_UNIT;
    const enableDataExport = statusBody?.data?.enable_data_export !== false;
    return { unit, enableDataExport };
  } catch {
    // /api/status is optional metadata; fall back to default 500,000 quota per USD.
    return { unit: DEFAULT_QUOTA_PER_UNIT, enableDataExport: true };
  }
}

async function collectNewApiAccount({ meta, baseUrl, apiKey, userId, updatedAt, now, options, fetchImpl, timeoutMs }) {
  const source = "Relay (newapi-account)";
  const headers = {
    Authorization: `Bearer ${apiKey}`,
    Accept: "application/json",
    "User-Agent": `AI-Usage-Dashboard/${HUB_VERSION}`,
    ...(userId ? { "New-Api-User": userId } : {}),
  };

  const [statusMeta, selfBody] = await Promise.all([
    fetchStatusMeta(baseUrl, { Accept: "application/json", "User-Agent": headers["User-Agent"] }, { timeoutMs, fetchImpl }),
    fetchProviderJson(`${baseUrl}/api/user/self`, { headers }, { timeoutMs, fetchImpl }).catch((err) => {
      if (err?.status === 401 && err?.payload?.code === "ACCESS_TOKEN_LEGACY_RETIRED") {
        const retired = new Error(
          "Legacy New API access token has been retired (ACCESS_TOKEN_LEGACY_RETIRED). Create a named nap_ token with profile:read scope.",
        );
        retired.status = 401;
        retired.payload = err.payload;
        retired[SERVER_ANSWERED] = true;
        throw retired;
      }
      throw err;
    }),
  ]);

  expectAnswer(
    selfBody &&
      typeof selfBody === "object" &&
      selfBody.success !== false &&
      selfBody.data &&
      typeof selfBody.data === "object" &&
      !Array.isArray(selfBody.data),
  );

  const { unit, enableDataExport } = statusMeta;
  const data = selfBody.data;
  const rawQuota = numberOrNull(data.quota);
  const rawUsed = numberOrNull(data.used_quota) ?? 0;
  const unlimited = data.unlimited_quota === true || rawQuota === -1;
  const remainingUsd =
    unlimited || rawQuota === null ? null : roundMoney(Math.max(0, rawQuota) / unit);
  const allTimeSpendUsd = roundMoney(Math.max(0, rawUsed) / unit);
  const totalUsd =
    unlimited || remainingUsd === null ? null : roundMoney(remainingUsd + allTimeSpendUsd);
  const rawReqCount = numberOrNull(data.request_count);
  const requestCount = rawReqCount !== null ? Math.trunc(Math.max(0, rawReqCount)) : null;
  const quotaGroup =
    typeof data.group === "string" && data.group.trim()
      ? data.group.trim().slice(0, 64)
      : null;

  let todaySpend = null;
  let weekSpend = null;
  let monthSpend = null;

  if (enableDataExport) {
    const { todayStartMs, weekStartMs, monthStartMs } = computeLocalPeriodStarts(
      now,
      options.tzOffsetMinutes ?? null,
    );
    const nowSec = Math.floor(now.getTime() / 1000);
    const fetchPeriod = async (startMs) => {
      // UTC-hour alignment guard: New API stores UTC-hour buckets, so half-hour
      // timezones (e.g. IST UTC+5:30) cannot reconstruct local midnight accurately.
      if (startMs % 3_600_000 !== 0) return null;
      const startSec = Math.floor(startMs / 1000);
      try {
        const body = await fetchProviderJson(
          `${baseUrl}/api/data/self?start_timestamp=${startSec}&end_timestamp=${nowSec}&default_time=day`,
          { headers },
          { timeoutMs: options.periodTimeoutMs ?? PERIOD_SPEND_TIMEOUT_MS, fetchImpl },
        );
        return sumNewApiDataRows(body, unit);
      } catch {
        // Optional usage:read enrichment; keep balance card intact on failure.
        return null;
      }
    };

    [todaySpend, weekSpend, monthSpend] = await Promise.all([
      fetchPeriod(todayStartMs),
      fetchPeriod(weekStartMs),
      fetchPeriod(monthStartMs),
    ]);
  }

  const windows =
    totalUsd !== null && totalUsd > 0
      ? [
          {
            id: "lifetime",
            label: "Total",
            durationSeconds: null,
            usedPercent: clampPercent((allTimeSpendUsd / totalUsd) * 100),
            used: allTimeSpendUsd,
            limit: totalUsd,
            remaining: remainingUsd,
            resetsAt: null,
          },
        ]
      : [];

  const msgParts = [];
  if (unlimited) {
    msgParts.push(`Unlimited quota. All-time spend: $${allTimeSpendUsd.toFixed(2)}.`);
  } else if (remainingUsd !== null) {
    msgParts.push(`Remaining: $${remainingUsd.toFixed(2)} · All-time spend: $${allTimeSpendUsd.toFixed(2)}.`);
  }
  if (monthSpend !== null) msgParts.push(`Month spend: $${monthSpend.toFixed(2)}.`);
  if (requestCount !== null) msgParts.push(`Requests: ${requestCount}.`);

  return makeReadyCard(meta, {
    plan: quotaGroup || (unlimited ? "Unlimited" : "Account"),
    source,
    updatedAt,
    windows,
    balance:
      remainingUsd !== null
        ? { label: "Remaining credit (USD)", value: remainingUsd, unit: "USD" }
        : null,
    message: msgParts.join(" ") || "From New API account endpoint.",
    extra: {
      unlimited,
      requestCount,
      quotaGroup,
      spend: {
        today: todaySpend,
        week: weekSpend,
        month: monthSpend,
        allTime: allTimeSpendUsd,
      },
    },
  });
}

async function collectNewApiToken({ meta, baseUrl, apiKey, updatedAt, fetchImpl, timeoutMs }) {
  const source = "Relay (newapi-token)";
  const headers = {
    Authorization: `Bearer ${apiKey}`,
    Accept: "application/json",
    "User-Agent": `AI-Usage-Dashboard/${HUB_VERSION}`,
  };

  const [statusMeta, tokenBody] = await Promise.all([
    fetchStatusMeta(baseUrl, { Accept: "application/json", "User-Agent": headers["User-Agent"] }, { timeoutMs, fetchImpl }),
    fetchProviderJson(`${baseUrl}/api/usage/token/`, { headers }, { timeoutMs, fetchImpl }),
  ]);

  expectAnswer(
    tokenBody &&
      typeof tokenBody === "object" &&
      tokenBody.success !== false &&
      tokenBody.data &&
      typeof tokenBody.data === "object" &&
      !Array.isArray(tokenBody.data),
  );

  const { unit } = statusMeta;
  const data = tokenBody.data;
  const unlimited = data.unlimited_quota === true;
  const rawAvailable = numberOrNull(data.total_available);
  const rawUsed = numberOrNull(data.total_used);
  const remaining =
    unlimited || rawAvailable === null ? null : roundMoney(Math.max(0, rawAvailable) / unit);
  const used = rawUsed !== null ? roundMoney(Math.max(0, rawUsed) / unit) : null;
  const total =
    unlimited || remaining === null || used === null ? null : roundMoney(remaining + used);
  const expiresAt = parseTimestampIso(data.expires_at);

  const windows =
    total !== null && total > 0
      ? [
          {
            id: "lifetime",
            label: "Token Limit",
            durationSeconds: null,
            usedPercent: clampPercent((used / total) * 100),
            used,
            limit: total,
            remaining,
            resetsAt: expiresAt,
          },
        ]
      : [];

  return makeReadyCard(meta, {
    plan: unlimited ? "Unlimited Token" : "API Token",
    source,
    updatedAt,
    windows,
    balance:
      remaining !== null
        ? { label: "Token credit remaining (USD)", value: remaining, unit: "USD" }
        : null,
    message: unlimited
      ? `Unlimited relay token.${used !== null ? ` Used: $${used.toFixed(2)}.` : ""}`
      : remaining !== null
        ? `Token credit remaining: $${remaining.toFixed(2)}.`
        : "From New API token usage endpoint.",
    extra: {
      unlimited,
      expiresAt,
    },
  });
}

async function collectOneApiBilling({ meta, baseUrl, apiKey, updatedAt, now, fetchImpl, timeoutMs }) {
  const source = "Relay (oneapi-billing)";
  const headers = {
    Authorization: `Bearer ${apiKey}`,
    Accept: "application/json",
    "User-Agent": `AI-Usage-Dashboard/${HUB_VERSION}`,
  };

  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, "0");
  const startDate = `${y}-${m}-01`;
  const tomorrow = new Date(Date.UTC(y, now.getUTCMonth(), now.getUTCDate() + 1));
  const endDate = tomorrow.toISOString().slice(0, 10);

  const [subBody, usageBody] = await Promise.all([
    fetchProviderJson(
      `${baseUrl}/v1/dashboard/billing/subscription`,
      { headers },
      { timeoutMs, fetchImpl },
    ),
    fetchProviderJson(
      `${baseUrl}/v1/dashboard/billing/usage?start_date=${startDate}&end_date=${endDate}`,
      { headers },
      { timeoutMs, fetchImpl },
    ),
  ]);

  const hardLimit = numberOrNull(subBody?.hard_limit_usd ?? subBody?.system_hard_limit_usd);
  const accessUntil = parseTimestampIso(subBody?.access_until);
  // OpenAI-compatible billing usage reports total_usage in CENTS -> divide by 100.
  const totalUsageCents = numberOrNull(usageBody?.total_usage);
  const usedUsd = totalUsageCents !== null ? roundMoney(Math.max(0, totalUsageCents) / 100) : null;

  expectAnswer(hardLimit !== null || usedUsd !== null);

  const remainingUsd =
    hardLimit !== null && usedUsd !== null
      ? roundMoney(Math.max(0, hardLimit - usedUsd))
      : null;

  const windows =
    hardLimit !== null && hardLimit > 0 && usedUsd !== null
      ? [
          {
            id: "monthly",
            label: "Monthly",
            durationSeconds: 2_592_000,
            usedPercent: clampPercent((usedUsd / hardLimit) * 100),
            used: usedUsd,
            limit: hardLimit,
            remaining: remainingUsd,
            resetsAt: accessUntil,
          },
        ]
      : [];

  return makeReadyCard(meta, {
    plan: "One API Billing",
    source,
    updatedAt,
    windows,
    balance:
      remainingUsd !== null
        ? { label: "Remaining credit (USD)", value: remainingUsd, unit: "USD" }
        : null,
    message:
      usedUsd !== null && hardLimit !== null
        ? `Used $${usedUsd.toFixed(2)} of $${hardLimit.toFixed(2)} limit.`
        : "From One API billing endpoints.",
  });
}

function assertSub2ApiEnvelope(payload) {
  expectAnswer(payload && typeof payload === "object" && !Array.isArray(payload));
  const code = numberOrNull(payload.code);
  if (code !== 0) {
    const error = new Error(
      sanitizeErrorText(payload.message || payload.msg) || `Sub2API error code ${String(payload.code)}`,
    );
    error.status = code === 401 || code === 403 ? code : 502;
    error.payload = payload;
    error[SERVER_ANSWERED] = true;
    throw error;
  }
  return payload.data;
}

async function collectSub2Api({ meta, baseUrl, apiKey, refreshToken, updatedAt, options, fetchImpl, timeoutMs }) {
  const source = "Relay (sub2api)";
  const userAgent = `AI-Usage-Dashboard/${HUB_VERSION}`;
  const makeHeaders = (token) => ({
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
    "User-Agent": userAgent,
  });

  let activeToken = apiKey;
  let mePayload;
  try {
    mePayload = await fetchProviderJson(
      `${baseUrl}/api/v1/auth/me`,
      { headers: makeHeaders(activeToken) },
      { timeoutMs, fetchImpl },
    );
  } catch (err) {
    if (err?.status === 401 && refreshToken) {
      const refreshPayload = await fetchProviderJson(
        `${baseUrl}/api/v1/auth/refresh`,
        {
          method: "POST",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
            "User-Agent": userAgent,
          },
          body: JSON.stringify({ refresh_token: refreshToken }),
        },
        { timeoutMs, fetchImpl },
      );
      const refreshData = assertSub2ApiEnvelope(refreshPayload);
      const newAccessToken =
        typeof refreshData?.access_token === "string" ? refreshData.access_token.trim() : "";
      const newRefreshToken =
        typeof refreshData?.refresh_token === "string" ? refreshData.refresh_token.trim() : "";
      if (
        !newAccessToken ||
        !newRefreshToken ||
        !isSafeHeaderValue(newAccessToken)
      ) {
        const authErr = new Error(
          "Sub2API refresh did not return both rotated access_token and refresh_token.",
        );
        authErr.status = 401;
        authErr.payload = refreshPayload;
        authErr[SERVER_ANSWERED] = true;
        throw authErr;
      }

      // Single-use refresh token rotation: persist via CAS callback BEFORE retrying /me.
      if (typeof options.onTokenRotate === "function") {
        const persisted = await options.onTokenRotate({
          previousAccessToken: apiKey,
          previousRefreshToken: refreshToken,
          accessToken: newAccessToken,
          refreshToken: newRefreshToken,
        });
        if (persisted === false) {
          throw new Error("Sub2API token rotation persistence conflict (CAS rejected).");
        }
      }

      activeToken = newAccessToken;
      mePayload = await fetchProviderJson(
        `${baseUrl}/api/v1/auth/me`,
        { headers: makeHeaders(activeToken) },
        { timeoutMs, fetchImpl },
      );
    } else {
      throw err;
    }
  }

  const meData = assertSub2ApiEnvelope(mePayload);
  // Strict check: valid numeric data.id is required alongside code === 0.
  const userIdNum = numberOrNull(meData?.id);
  expectAnswer(userIdNum !== null);

  const balanceUsd = roundMoney(numberOrNull(meData?.balance));
  expectAnswer(balanceUsd !== null);

  const timezone =
    options.timezone ||
    Intl.DateTimeFormat().resolvedOptions().timeZone ||
    "UTC";

  let monthSpend = null;
  let allTimeSpend = null;
  let usageStats = null;

  const [monthOutcome, allTimeOutcome] = await Promise.allSettled([
    fetchProviderJson(
      `${baseUrl}/api/v1/usage/stats?period=month&timezone=${encodeURIComponent(timezone)}`,
      { headers: makeHeaders(activeToken) },
      { timeoutMs, fetchImpl },
    ),
    fetchProviderJson(
      `${baseUrl}/api/v1/usage/dashboard/stats`,
      { headers: makeHeaders(activeToken) },
      { timeoutMs, fetchImpl },
    ),
  ]);

  if (monthOutcome.status === "fulfilled" && numberOrNull(monthOutcome.value?.code) === 0) {
    const md = monthOutcome.value.data;
    if (md && typeof md === "object") {
      monthSpend = roundMoney(numberOrNull(md.total_actual_cost));
      usageStats = {
        totalRequests: numberOrNull(md.total_requests),
        totalInputTokens: numberOrNull(md.total_input_tokens),
        totalOutputTokens: numberOrNull(md.total_output_tokens),
        totalCacheReadTokens: numberOrNull(md.total_cache_read_tokens),
        totalCacheCreationTokens: numberOrNull(md.total_cache_creation_tokens),
        totalTokens: numberOrNull(md.total_tokens),
        totalCost: numberOrNull(md.total_cost),
        totalActualCost: monthSpend,
        averageDurationMs: numberOrNull(md.average_duration_ms),
      };
    }
  }

  if (allTimeOutcome.status === "fulfilled" && numberOrNull(allTimeOutcome.value?.code) === 0) {
    allTimeSpend = roundMoney(numberOrNull(allTimeOutcome.value?.data?.total_actual_cost));
  }

  const msgParts = [`Available balance: $${balanceUsd.toFixed(2)}.`];
  if (monthSpend !== null) msgParts.push(`Month spend: $${monthSpend.toFixed(2)}.`);
  if (allTimeSpend !== null) msgParts.push(`All-time spend: $${allTimeSpend.toFixed(2)}.`);

  return makeReadyCard(meta, {
    plan: "Sub2API",
    source,
    updatedAt,
    windows: [],
    balance: { label: "Available balance (USD)", value: balanceUsd, unit: "USD" },
    message: msgParts.join(" "),
    extra: {
      spend: { month: monthSpend, allTime: allTimeSpend },
      ...(usageStats ? { usageStats } : {}),
    },
  });
}

async function collectCustomRelay({ meta, env, baseUrl, apiKey, updatedAt, fetchImpl, timeoutMs }) {
  const source = "Relay (custom)";
  let endpointPath;
  let remainingPath;
  let usedPath = null;
  let totalPath = null;
  let authMode;
  let currency;
  let divisor;

  try {
    endpointPath = validateCustomEndpointPath(env.RELAY_CUSTOM_PATH);
    authMode = String(env.RELAY_CUSTOM_AUTH || "bearer").trim().toLowerCase();
    if (authMode !== "bearer" && authMode !== "x-api-key") {
      throw new Error("RELAY_CUSTOM_AUTH must be \"bearer\" or \"x-api-key\".");
    }
    remainingPath = validateDotPath(
      env.RELAY_CUSTOM_REMAINING_PATH || "",
      "RELAY_CUSTOM_REMAINING_PATH",
    );
    if (env.RELAY_CUSTOM_USED_PATH?.trim()) {
      usedPath = validateDotPath(env.RELAY_CUSTOM_USED_PATH, "RELAY_CUSTOM_USED_PATH");
    }
    if (env.RELAY_CUSTOM_TOTAL_PATH?.trim()) {
      totalPath = validateDotPath(env.RELAY_CUSTOM_TOTAL_PATH, "RELAY_CUSTOM_TOTAL_PATH");
    }
    currency = String(env.RELAY_CUSTOM_CURRENCY || "USD").trim().toUpperCase();
    if (!/^[A-Z]{3,8}$/.test(currency)) {
      throw new Error("RELAY_CUSTOM_CURRENCY must be 3 to 8 uppercase letters (e.g. USD, CNY).");
    }
    const rawDivisor = env.RELAY_CUSTOM_DIVISOR?.trim();
    if (rawDivisor) {
      divisor = numberOrNull(rawDivisor);
      if (divisor === null || divisor <= 0 || divisor > 1e15) {
        throw new Error("RELAY_CUSTOM_DIVISOR must be a number > 0 and <= 1e15.");
      }
    } else {
      divisor = 1;
    }
  } catch (err) {
    return needsSetup(meta, err.message, source, updatedAt);
  }

  const headers = {
    Accept: "application/json",
    "User-Agent": `AI-Usage-Dashboard/${HUB_VERSION}`,
    ...(authMode === "x-api-key"
      ? { "x-api-key": apiKey }
      : { Authorization: `Bearer ${apiKey}` }),
  };

  const payload = await fetchProviderJson(
    `${baseUrl}${endpointPath}`,
    { headers },
    { timeoutMs, fetchImpl },
  );
  expectAnswer(payload && typeof payload === "object");

  const rawRemaining = numberOrNull(readDotPath(payload, remainingPath));
  expectAnswer(rawRemaining !== null);
  const remaining = roundMoney(rawRemaining / divisor);

  const rawUsed = usedPath ? numberOrNull(readDotPath(payload, usedPath)) : null;
  const used = rawUsed !== null ? roundMoney(rawUsed / divisor) : null;

  const rawTotal = totalPath ? numberOrNull(readDotPath(payload, totalPath)) : null;
  let total = rawTotal !== null ? roundMoney(rawTotal / divisor) : null;
  if (total === null && used !== null && remaining !== null) {
    total = roundMoney(used + remaining);
  }

  const windows =
    total !== null && total > 0
      ? [
          {
            id: "lifetime",
            label: "Credit",
            durationSeconds: null,
            usedPercent:
              used !== null
                ? clampPercent((used / total) * 100)
                : clampPercent(((total - remaining) / total) * 100),
            used: used ?? roundMoney(Math.max(0, total - remaining)),
            limit: total,
            remaining,
            resetsAt: null,
          },
        ]
      : [];

  return makeReadyCard(meta, {
    plan: "Custom Relay",
    source,
    updatedAt,
    windows,
    balance: { label: `Remaining balance (${currency})`, value: remaining, unit: currency },
    message: `Remaining balance: ${remaining} ${currency}.`,
  });
}

export async function collectRelayUsage(env = process.env, options = {}) {
  const updatedAt = options.updatedAt || new Date().toISOString();
  const now = options.now ? new Date(options.now) : new Date();
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const meta = relayCardMeta(env);

  const adapter = env?.RELAY_ADAPTER?.trim().toLowerCase() || "";
  const rawBaseUrl = env?.RELAY_BASE_URL?.trim() || "";
  const apiKey = env?.RELAY_API_KEY?.trim() || "";
  const userId = env?.RELAY_USER_ID?.trim() || "";
  const refreshToken = env?.RELAY_REFRESH_TOKEN?.trim() || "";

  if (!adapter && !rawBaseUrl && !apiKey) {
    return needsSetup(
      meta,
      "Configure RELAY_ADAPTER, RELAY_BASE_URL, and RELAY_API_KEY.",
      "Waiting for Relay configuration",
      updatedAt,
    );
  }

  if (!VALID_ADAPTERS.has(adapter)) {
    return needsSetup(
      meta,
      "RELAY_ADAPTER must be one of: newapi-account, newapi-token, oneapi-billing, sub2api, custom.",
      "Relay configuration",
      updatedAt,
    );
  }

  if (!apiKey) {
    return needsSetup(meta, "Missing RELAY_API_KEY.", `Relay (${adapter})`, updatedAt);
  }

  for (const [label, value] of [
    ["RELAY_API_KEY", apiKey],
    ["RELAY_USER_ID", userId],
    ["RELAY_REFRESH_TOKEN", refreshToken],
  ]) {
    if (value && !isSafeHeaderValue(value)) {
      return needsSetup(
        meta,
        `${label} contains invalid characters. Re-copy the value without spaces or line breaks.`,
        `Relay (${adapter})`,
        updatedAt,
      );
    }
  }

  let baseUrl;
  try {
    // Declarative `custom` adapter does NOT strip trailing /v1 from baseUrl.
    baseUrl = normalizeRelayBaseUrl(rawBaseUrl, { stripV1: adapter !== "custom" });
  } catch (err) {
    return needsSetup(meta, err.message, `Relay (${adapter})`, updatedAt);
  }

  const source = `Relay (${adapter})`;
  try {
    if (adapter === "newapi-account") {
      return await collectNewApiAccount({
        meta,
        baseUrl,
        apiKey,
        userId,
        updatedAt,
        now,
        options,
        fetchImpl,
        timeoutMs,
      });
    }
    if (adapter === "newapi-token") {
      return await collectNewApiToken({
        meta,
        baseUrl,
        apiKey,
        updatedAt,
        fetchImpl,
        timeoutMs,
      });
    }
    if (adapter === "oneapi-billing") {
      return await collectOneApiBilling({
        meta,
        baseUrl,
        apiKey,
        updatedAt,
        now,
        fetchImpl,
        timeoutMs,
      });
    }
    if (adapter === "sub2api") {
      return await collectSub2Api({
        meta,
        baseUrl,
        apiKey,
        refreshToken,
        updatedAt,
        options,
        fetchImpl,
        timeoutMs,
      });
    }
    return await collectCustomRelay({
      meta,
      env,
      baseUrl,
      apiKey,
      updatedAt,
      fetchImpl,
      timeoutMs,
    });
  } catch (error) {
    let rawMsg = String(error?.message ?? "");
    for (const secret of [apiKey, refreshToken]) {
      if (secret && secret.length >= 4) rawMsg = rawMsg.split(secret).join("[credential]");
    }
    const safeMessage =
      sanitizeErrorText(rawMsg) || "Temporarily unable to fetch relay balance";
    const safeError = Object.assign(new Error(safeMessage), error, { message: safeMessage });
    return withRetryAfter(
      {
        ...providerError(meta, safeError, source, updatedAt),
        billing: BILLING,
        tokenUsage: null,
        tokenEstimates: [],
      },
      error,
    );
  }
}
