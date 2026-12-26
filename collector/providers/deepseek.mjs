import { hostname } from "node:os";
import {
  expectAnswer,
  HUB_VERSION,
  numberOrNull,
  providerError,
} from "../shared.mjs";
import {
  fetchProviderJson,
  isSafeHeaderValue,
  withRetryAfter,
} from "../provider-refresh.mjs";

const DEEPSEEK = {
  id: "deepseek",
  name: "DeepSeek API",
  shortName: "DS",
  accent: "#78b7ff",
  authMessage: "DeepSeek API key is not usable. Check DEEPSEEK_API_KEY.",
};

const DEFAULT_BALANCE_URL = "https://api.deepseek.com/user/balance";

// A prepaid balance has no total and no reset, so clients list it apart from
// the subscription cards. Failed readings carry the mark too, or a broken
// source would jump back among the plans.
const BILLING = "prepaid";

export function normalizeDeepSeekBalance(
  payload,
  updatedAt = new Date().toISOString(),
) {
  expectAnswer(Array.isArray(payload?.balance_infos));
  const balances = payload.balance_infos
    .map((item) => {
      const currency = String(item?.currency || "").trim().toUpperCase();
      return {
        currency: /^[A-Z]{2,8}$/.test(currency) ? currency : "",
        total: numberOrNull(item?.total_balance),
      };
    })
    .filter((item) => item.currency && item.total !== null);
  // An account topped up in dollars still lists a CNY balance, at zero. The
  // one with money in it is the balance; CNY first when both have.
  const funded = balances.filter((item) => item.total > 0);
  const candidates = funded.length ? funded : balances;
  const primary =
    candidates.find((item) => item.currency === "CNY") || candidates[0] || null;
  const others = funded
    .filter((item) => item !== primary)
    .map((item) => `${Math.round(item.total * 100) / 100} ${item.currency}`);

  return {
    id: DEEPSEEK.id,
    name: DEEPSEEK.name,
    shortName: DEEPSEEK.shortName,
    accent: DEEPSEEK.accent,
    state: "ready",
    billing: BILLING,
    plan: "API Account",
    source: "DeepSeek Balance API",
    sourceKind: "api_key",
    host: hostname(),
    updatedAt,
    windows: [],
    balance: primary
      ? {
          label: `Available balance (${primary.currency})`,
          value: primary.total,
          unit: primary.currency,
        }
      : null,
    message:
      payload?.is_available === false
        ? "Account balance is currently not usable for API calls."
        : others.length
          ? `The account also holds ${others.join(" and ")}.`
          : "From DeepSeek's official balance API.",
    tokenUsage: null,
    tokenEstimates: [],
  };
}

export async function collectDeepSeekBalance(env = process.env) {
  const updatedAt = new Date().toISOString();
  const apiKey = env.DEEPSEEK_API_KEY?.trim();
  if (!apiKey) {
    const error = new Error("Missing DEEPSEEK_API_KEY");
    error.status = 401;
    const result = providerError(
      DEEPSEEK,
      error,
      "Waiting for DeepSeek API Key",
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
        DEEPSEEK,
        new Error("DEEPSEEK_API_KEY contains invalid characters. Re-copy the key without spaces or line breaks."),
        "DeepSeek Balance API",
        updatedAt,
      ),
      state: "needs_configuration",
      retryable: false,
      billing: BILLING,
      tokenUsage: null,
    };
  }

  try {
    const payload = await fetchProviderJson(DEFAULT_BALANCE_URL, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: "application/json",
        "User-Agent": `AI-Usage-Dashboard/${HUB_VERSION}`,
      },
    });
    return normalizeDeepSeekBalance(payload, updatedAt);
  } catch (error) {
    return withRetryAfter({
      ...providerError(DEEPSEEK, error, "DeepSeek Balance API", updatedAt),
      billing: BILLING,
    }, error);
  }
}
