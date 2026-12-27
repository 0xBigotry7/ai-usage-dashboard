import { createHash } from "node:crypto";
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

const MINIMAX = {
  id: "minimax",
  name: "MiniMax",
  shortName: "MM",
  accent: "#f43f5e",
  authMessage: "MiniMax API key is not usable. Check MINIMAX_CODING_API_KEY or MINIMAX_API_KEY.",
};

const REQUEST_TIMEOUT_MS = 12_000;
const SPEND_TIMEOUT_MS = 4_000;

const REGION_CONFIG = {
  en: {
    region: "en",
    origin: "https://api.minimax.io",
    currency: "USD",
    label: "Global",
  },
  cn: {
    region: "cn",
    origin: "https://api.minimaxi.com",
    currency: "CNY",
    label: "CN",
  },
};

// Remembers the last working region per hashed key so auto-region mode hits
// the right endpoint on the first try without storing raw credentials.
const rememberedRegionByKey = new Map();

function keyFingerprint(value) {
  return createHash("sha256").update(value, "utf8").digest("hex").slice(0, 16);
}

function minimaxApiKey(env) {
  return env?.MINIMAX_CODING_API_KEY?.trim() || env?.MINIMAX_API_KEY?.trim() || "";
}

function resolveRegionPin(env) {
  const raw = (
    env?.MINIMAX_API_REGION?.trim() ||
    env?.MINIMAX_API_HOST?.trim() ||
    ""
  ).toLowerCase();
  if (!raw || raw === "auto") return null;
  if (
    raw === "cn" ||
    raw === "china" ||
    raw === "zh" ||
    raw === "domestic" ||
    raw.includes("minimaxi.com")
  ) {
    return "cn";
  }
  if (
    raw === "en" ||
    raw === "global" ||
    raw === "intl" ||
    raw === "international" ||
    raw.includes("minimax.io")
  ) {
    return "en";
  }
  return "invalid";
}

function resolveBillingMode(env) {
  const raw = env?.MINIMAX_BILLING_MODE?.trim().toLowerCase() || "";
  if (!raw || raw === "plan") return "plan";
  if (raw === "api") return "api";
  return "invalid";
}

export function isMiniMaxConfigured(env = process.env) {
  return Boolean(minimaxApiKey(env));
}

function parsePercentNumber(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;
  const trimmed = value.trim().replace(/%$/, "").trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseMinimaxResetIso(value) {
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

function baseRespStatusCode(payload) {
  return numberOrNull(payload?.base_resp?.status_code);
}

function isForeignOrAuthCode(payload) {
  const code = baseRespStatusCode(payload);
  return code === 1004;
}

function makeUnauthorizedError(payload, fallbackMessage = "MiniMax API key unauthorized") {
  const msg = sanitizeErrorText(payload?.base_resp?.status_msg) || fallbackMessage;
  const error = new Error(msg);
  error.status = 401;
  error.payload = payload ?? null;
  error[SERVER_ANSWERED] = true;
  return error;
}

function readMinimaxRows(payload) {
  if (Array.isArray(payload?.data?.model_remains)) return payload.data.model_remains;
  if (Array.isArray(payload?.model_remains)) return payload.model_remains;
  return null;
}

function selectMinimaxGeneralBucket(rows) {
  if (!Array.isArray(rows)) return null;
  return rows.find((row) => row?.model_name === "general") || null;
}

function buildRemainingWindow({ id, label, durationSeconds, remainingRaw, statusRaw, endTime }) {
  const remaining = parsePercentNumber(remainingRaw);
  const status = numberOrNull(statusRaw);
  // Placeholder guard: skip unpopulated slots or status===3 placeholders at >= 100% remaining.
  if (remaining === null || (status === 3 && remaining >= 100)) {
    return null;
  }
  // CRITICAL sign inversion: API key endpoints return REMAINING percent.
  const usedPercent = clampPercent(100 - remaining);
  if (usedPercent === null) return null;
  return {
    id,
    label,
    durationSeconds,
    usedPercent,
    used: null,
    limit: 100,
    remaining: clampPercent(remaining),
    resetsAt: parseMinimaxResetIso(endTime),
  };
}

export function normalizeMiniMaxUsage(
  payload,
  {
    region = "en",
    billingMode = null,
    spendBody = null,
    updatedAt = new Date().toISOString(),
    source = null,
    sourceKind = "api_key",
  } = {},
) {
  expectAnswer(payload && typeof payload === "object" && !Array.isArray(payload));
  if (isForeignOrAuthCode(payload)) {
    throw makeUnauthorizedError(payload);
  }

  const regionMeta = REGION_CONFIG[region] || REGION_CONFIG.en;
  const isApiWallet =
    billingMode === "api" ||
    (billingMode === null &&
      Object.hasOwn(payload, "available_amount") &&
      !readMinimaxRows(payload));

  if (isApiWallet) {
    const rawAmount = payload.available_amount;
    const availableAmount =
      rawAmount !== null && rawAmount !== undefined && rawAmount !== ""
        ? numberOrNull(rawAmount)
        : null;
    // Zero and negative balances are valid; missing or non-numeric is unavailable.
    expectAnswer(availableAmount !== null);

    let totalSpend = null;
    if (
      spendBody &&
      typeof spendBody === "object" &&
      baseRespStatusCode(spendBody) === 0
    ) {
      totalSpend = numberOrNull(spendBody.consume_cash_sum);
    }

    return {
      id: MINIMAX.id,
      name: MINIMAX.name,
      shortName: MINIMAX.shortName,
      accent: MINIMAX.accent,
      state: "ready",
      billing: "prepaid",
      plan: `API Wallet (${regionMeta.label})`,
      source: source || `MiniMax Balance API (${regionMeta.label})`,
      sourceKind,
      host: hostname(),
      updatedAt,
      windows: [],
      balance: {
        label: `Available balance (${regionMeta.currency})`,
        value: availableAmount,
        unit: regionMeta.currency,
        ...(totalSpend !== null ? { totalSpend } : {}),
      },
      message:
        totalSpend !== null
          ? `MiniMax API wallet balance (${regionMeta.label}). Cumulative cash spend: ${totalSpend} ${regionMeta.currency}.`
          : `MiniMax API wallet balance (${regionMeta.label}).`,
      tokenUsage: null,
      tokenEstimates: [],
    };
  }

  const statusCode = baseRespStatusCode(payload);
  if (statusCode !== null && statusCode !== 0) {
    const error = new Error(
      sanitizeErrorText(payload?.base_resp?.status_msg) || `MiniMax error code ${statusCode}`,
    );
    error.status = statusCode === 429 ? 429 : 502;
    error.payload = payload;
    error[SERVER_ANSWERED] = true;
    throw error;
  }

  const rows = readMinimaxRows(payload);
  expectAnswer(Array.isArray(rows));

  const general = selectMinimaxGeneralBucket(rows);
  const windows = [];

  if (general) {
    const fiveHour = buildRemainingWindow({
      id: "five_hour",
      label: "5-hour",
      durationSeconds: 18_000,
      remainingRaw: general.current_interval_remaining_percent,
      statusRaw: general.current_interval_status,
      endTime: general.end_time,
    });
    if (fiveHour) windows.push(fiveHour);

    const weekly = buildRemainingWindow({
      id: "weekly",
      label: "Weekly",
      durationSeconds: 604_800,
      remainingRaw: general.current_weekly_remaining_percent,
      statusRaw: general.current_weekly_status,
      endTime: general.weekly_end_time,
    });
    if (weekly) windows.push(weekly);
  }

  return {
    id: MINIMAX.id,
    name: MINIMAX.name,
    shortName: MINIMAX.shortName,
    accent: MINIMAX.accent,
    state: "ready",
    plan: `Token Plan (${regionMeta.label})`,
    source: source || `MiniMax Token Plan API (${regionMeta.label})`,
    sourceKind,
    host: hostname(),
    updatedAt,
    windows,
    balance: null,
    message:
      windows.length === 0
        ? "MiniMax returned no active general quota windows."
        : null,
    tokenUsage: null,
    tokenEstimates: [],
  };
}

function needsSetup(message, source, updatedAt, billingMode) {
  return {
    ...providerError(MINIMAX, new Error(message), source, updatedAt),
    state: "needs_configuration",
    retryable: false,
    ...(billingMode === "api" ? { billing: "prepaid" } : {}),
    tokenUsage: null,
    tokenEstimates: [],
  };
}

function classifyMinimaxError(error) {
  const status = error?.status;
  // Foreign-region key returns HTTP 400 + base_resp.status_code === 1004,
  // or HTTP 200 + status_code === 1004 (converted to status 401).
  if (
    status === 401 ||
    status === 403 ||
    (status === 400 && isForeignOrAuthCode(error?.payload))
  ) {
    return {
      kind: "auth",
      error: status === 400 ? makeUnauthorizedError(error.payload) : error,
    };
  }
  if (!error?.[SERVER_ANSWERED]) {
    return { kind: "transport", error };
  }
  return { kind: "server", error };
}

export async function collectMiniMaxUsage(env = process.env, options = {}) {
  const updatedAt = options.updatedAt || new Date().toISOString();
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const apiKey = minimaxApiKey(env);
  const billingMode = resolveBillingMode(env);

  if (billingMode === "invalid") {
    return needsSetup(
      "MINIMAX_BILLING_MODE must be \"plan\" or \"api\".",
      "MiniMax API",
      updatedAt,
      "plan",
    );
  }

  if (!apiKey) {
    return needsSetup(
      "Missing MINIMAX_CODING_API_KEY (or MINIMAX_API_KEY).",
      "Waiting for MiniMax API Key",
      updatedAt,
      billingMode,
    );
  }

  if (!isSafeHeaderValue(apiKey)) {
    return needsSetup(
      "MINIMAX API key contains invalid characters. Re-copy the key without spaces or line breaks.",
      "MiniMax API",
      updatedAt,
      billingMode,
    );
  }

  const pinnedRegion = resolveRegionPin(env);
  if (pinnedRegion === "invalid") {
    return needsSetup(
      "MINIMAX_API_REGION must be \"auto\", \"en\" (api.minimax.io), or \"cn\" (api.minimaxi.com).",
      "MiniMax API",
      updatedAt,
      billingMode,
    );
  }

  const fingerprint = keyFingerprint(apiKey);
  if (options.resetRegionCache) rememberedRegionByKey.delete(fingerprint);

  let regionOrder;
  if (pinnedRegion) {
    regionOrder = [pinnedRegion];
  } else {
    const remembered = options.rememberedRegion ?? rememberedRegionByKey.get(fingerprint);
    regionOrder = remembered === "cn" ? ["cn", "en"] : ["en", "cn"];
  }

  const headers = {
    Authorization: `Bearer ${apiKey}`,
    Accept: "application/json",
    "Content-Type": "application/json",
    "User-Agent": `AI-Usage-Dashboard/${HUB_VERSION}`,
  };

  let sawTransportFailure = false;
  let transportError = null;
  let lastError = null;
  let emptyPlanFallback = null;

  for (const region of regionOrder) {
    const regionMeta = REGION_CONFIG[region];

    if (billingMode === "api") {
      try {
        const payload = await fetchProviderJson(
          `${regionMeta.origin}/account/query_balance`,
          { headers },
          { timeoutMs, fetchImpl },
        );
        if (isForeignOrAuthCode(payload)) {
          throw makeUnauthorizedError(payload);
        }

        let spendBody = null;
        try {
          spendBody = await fetchProviderJson(
            `${regionMeta.origin}/account/amount?page=1&limit=10&aggregate=true`,
            { headers },
            { timeoutMs: options.spendTimeoutMs ?? SPEND_TIMEOUT_MS, fetchImpl },
          );
        } catch {
          // Period cash spend enrichment is optional.
        }

        const card = normalizeMiniMaxUsage(payload, {
          region,
          billingMode: "api",
          spendBody,
          updatedAt,
        });
        if (!pinnedRegion) {
          if (rememberedRegionByKey.size > 128) rememberedRegionByKey.clear();
          rememberedRegionByKey.set(fingerprint, region);
        }
        return card;
      } catch (err) {
        const classified = classifyMinimaxError(err);
        if (classified.kind === "transport") {
          sawTransportFailure = true;
          if (!transportError) transportError = classified.error;
          lastError = classified.error;
          continue;
        }
        lastError = classified.error;
        const status = classified.error?.status;
        if ((status && status >= 300 && status < 400) || status === 429) {
          return withRetryAfter(
            {
              ...providerError(MINIMAX, classified.error, `MiniMax Balance API (${regionMeta.label})`, updatedAt),
              billing: "prepaid",
              tokenUsage: null,
              tokenEstimates: [],
            },
            classified.error,
          );
        }
        if (classified.kind === "auth" && !pinnedRegion) {
          continue;
        }
        if (pinnedRegion) break;
        continue;
      }
    }

    const planEndpoints = [
      {
        url: `${regionMeta.origin}/v1/token_plan/remains`,
        source: `MiniMax Token Plan API (${regionMeta.label})`,
      },
      {
        url: `${regionMeta.origin}/v1/api/openplatform/coding_plan/remains`,
        source: `MiniMax Coding Plan API (${regionMeta.label})`,
      },
    ];

    for (const endpoint of planEndpoints) {
      try {
        const payload = await fetchProviderJson(
          endpoint.url,
          { headers },
          { timeoutMs, fetchImpl },
        );
        if (isForeignOrAuthCode(payload)) {
          throw makeUnauthorizedError(payload);
        }
        const card = normalizeMiniMaxUsage(payload, {
          region,
          billingMode: "plan",
          updatedAt,
          source: endpoint.source,
        });
        if (card.windows.length === 0) {
          emptyPlanFallback = card;
          continue;
        }
        if (!pinnedRegion) {
          if (rememberedRegionByKey.size > 128) rememberedRegionByKey.clear();
          rememberedRegionByKey.set(fingerprint, region);
        }
        return card;
      } catch (err) {
        const classified = classifyMinimaxError(err);
        if (classified.kind === "transport") {
          // Transport failure skips remaining URLs in this region and jumps
          // to the alternate region.
          sawTransportFailure = true;
          if (!transportError) transportError = classified.error;
          lastError = classified.error;
          break;
        }
        lastError = classified.error;
        const status = classified.error?.status;
        // Redirects or 429 rate limits must not silently hammer fallback paths.
        if (status && status >= 300 && status < 400) {
          return withRetryAfter(
            {
              ...providerError(MINIMAX, classified.error, endpoint.source, updatedAt),
              tokenUsage: null,
              tokenEstimates: [],
            },
            classified.error,
          );
        }
        if (status === 429) {
          return withRetryAfter(
            {
              ...providerError(MINIMAX, classified.error, endpoint.source, updatedAt),
              tokenUsage: null,
              tokenEstimates: [],
            },
            classified.error,
          );
        }
        // Trigger legacy fallback on 401/403/404/405 or server/unavailable errors.
      }
    }
  }

  if (emptyPlanFallback) {
    return emptyPlanFallback;
  }

  // Never mask an earlier transport failure with a foreign-region unauthorized
  // response from the alternate region.
  const finalError =
    sawTransportFailure &&
    (lastError?.status === 401 || lastError?.status === 403)
      ? transportError
      : lastError || new Error("Temporarily unable to fetch MiniMax usage data");

  const rawMsg =
    apiKey.length >= 4
      ? String(finalError?.message ?? "").split(apiKey).join("[credential]")
      : String(finalError?.message ?? "");
  const safeMessage =
    sanitizeErrorText(rawMsg) || "Temporarily unable to fetch MiniMax usage data";
  const safeError = Object.assign(new Error(safeMessage), finalError, {
    message: safeMessage,
  });
  const source =
    billingMode === "api" ? "MiniMax Balance API" : "MiniMax Token Plan API";

  return withRetryAfter(
    {
      ...providerError(MINIMAX, safeError, source, updatedAt),
      ...(billingMode === "api" ? { billing: "prepaid" } : {}),
      tokenUsage: null,
      tokenEstimates: [],
    },
    finalError,
  );
}
