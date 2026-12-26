import { hostname } from "node:os";
import {
  expectAnswer,
  HUB_VERSION,
  numberOrNull,
  providerError,
  usagePercent,
} from "../shared.mjs";
import {
  fetchProviderJson,
  isSafeHeaderValue,
  withRetryAfter,
} from "../provider-refresh.mjs";

const OPENROUTER = {
  id: "openrouter",
  name: "OpenRouter",
  shortName: "OR",
  accent: "#d5bcff",
  authMessage: "OpenRouter API key is not usable. Check OPENROUTER_API_KEY.",
};

const DEFAULT_USAGE_URL = "https://openrouter.ai/api/v1/key";

// Prepaid credit rather than a subscription: clients list it apart from the
// plan cards. Failed readings carry the mark too, or a broken source would
// jump back among the plans.
const BILLING = "prepaid";

const PERIODS = {
  daily: { field: "usage_daily", label: "Daily", durationSeconds: 86_400 },
  weekly: { field: "usage_weekly", label: "Weekly", durationSeconds: 604_800 },
  monthly: { field: "usage_monthly", label: "Monthly", durationSeconds: 2_592_000 },
  lifetime: { field: "usage", label: "Total", durationSeconds: null },
};

// OpenRouter's days, weeks (Monday to Sunday) and months are UTC. The endpoint
// names the period but gives no time for the reset, so it is worked out here.
function nextBoundary(reset, updatedAt) {
  const parsed = Date.parse(updatedAt);
  const now = Number.isFinite(parsed) ? new Date(parsed) : new Date();
  if (reset === "daily") {
    return new Date(
      Date.UTC(
        now.getUTCFullYear(),
        now.getUTCMonth(),
        now.getUTCDate() + 1,
      ),
    ).toISOString();
  }
  if (reset === "weekly") {
    const daysUntilMonday = (8 - now.getUTCDay()) % 7 || 7;
    return new Date(
      Date.UTC(
        now.getUTCFullYear(),
        now.getUTCMonth(),
        now.getUTCDate() + daysUntilMonday,
      ),
    ).toISOString();
  }
  if (reset === "monthly") {
    return new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1),
    ).toISOString();
  }
  return null;
}

export function normalizeOpenRouterUsage(
  payload,
  updatedAt = new Date().toISOString(),
) {
  const data = payload?.data;
  expectAnswer(data && typeof data === "object" && !Array.isArray(data));
  const rawLimit = numberOrNull(data.limit);
  const limit = rawLimit !== null && rawLimit >= 0 ? rawLimit : null;
  // A limit with no reset lasts as long as the key does, so it is measured
  // against everything the key has spent. Without a limit there is nothing to
  // measure and no credit to show as a balance: the message then carries this
  // month's spend, since it is the one text every client shows for such a key.
  const reset = Object.hasOwn(PERIODS, data.limit_reset)
    ? data.limit_reset
    : limit !== null ? "lifetime" : "monthly";
  const period = PERIODS[reset];
  const used = numberOrNull(data[period.field]) ?? numberOrNull(data.usage);
  const remaining =
    numberOrNull(data.limit_remaining) ??
    (limit !== null && used !== null ? Math.max(0, limit - used) : null);

  return {
    id: OPENROUTER.id,
    name: OPENROUTER.name,
    shortName: OPENROUTER.shortName,
    accent: OPENROUTER.accent,
    state: "ready",
    billing: BILLING,
    plan: data.is_free_tier ? "Free" : "Usage-based",
    source: "OpenRouter /api/v1/key",
    sourceKind: "api_key",
    host: hostname(),
    updatedAt,
    windows: [
      {
        id: reset,
        label: period.label,
        durationSeconds: period.durationSeconds,
        usedPercent: usagePercent({ used, limit, remaining }),
        used,
        limit,
        remaining,
        // Without a limit nothing resets, and a time here would be shown as
        // the next reset to wait for.
        resetsAt: limit === null ? null : nextBoundary(reset, updatedAt),
      },
    ],
    balance:
      remaining !== null
        ? { label: "Key credit remaining", value: remaining, unit: "USD" }
        : null,
    message:
      limit === null
        ? used === null
          ? "This key has no spending limit, and OpenRouter reported no spend for this month."
          : `This key has no spending limit. Spent this month: $${used.toFixed(2)}.`
        : reset === "lifetime"
          ? "Shown against this API key's total spending limit, which does not reset."
          : "Shown against this API key's spending limit and reset cycle.",
    tokenUsage: null,
    tokenEstimates: [],
  };
}

export async function collectOpenRouterUsage(env = process.env) {
  const updatedAt = new Date().toISOString();
  const apiKey = env.OPENROUTER_API_KEY?.trim();
  if (!apiKey) {
    const error = new Error("Missing OPENROUTER_API_KEY");
    error.status = 401;
    const result = providerError(
      OPENROUTER,
      error,
      "Waiting for OpenRouter API Key",
      updatedAt,
    );
    result.state = "needs_configuration";
    result.billing = BILLING;
    result.tokenUsage = null;
    return result;
  }
  if (!isSafeHeaderValue(apiKey)) {
    return {
      ...providerError(
        OPENROUTER,
        new Error("OPENROUTER_API_KEY contains invalid characters. Re-copy the key without spaces or line breaks."),
        "OpenRouter /api/v1/key",
        updatedAt,
      ),
      state: "needs_configuration",
      retryable: false,
      billing: BILLING,
      tokenUsage: null,
    };
  }

  try {
    const payload = await fetchProviderJson(DEFAULT_USAGE_URL, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: "application/json",
        "User-Agent": `AI-Usage-Dashboard/${HUB_VERSION}`,
      },
    });
    return normalizeOpenRouterUsage(payload, updatedAt);
  } catch (error) {
    return withRetryAfter({
      ...providerError(OPENROUTER, error, "OpenRouter /api/v1/key", updatedAt),
      billing: BILLING,
    }, error);
  }
}
