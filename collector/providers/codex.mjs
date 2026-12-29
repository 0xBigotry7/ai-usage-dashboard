import { homedir, hostname } from "node:os";
import { join } from "node:path";
import {
  clampPercent,
  durationToWindow,
  expectAnswer,
  HUB_VERSION,
  numberOrNull,
  providerError,
  readJson,
  toIsoTime,
} from "../shared.mjs";
import {
  fetchProviderJson,
  isSafeHeaderValue,
  sanitizeErrorText,
  withRetryAfter,
} from "../provider-refresh.mjs";
import { estimateWeeklyQuotaTokens } from "../quota-estimate.mjs";
import { estimateCodexSessionLogTokenEstimates } from "../session-log-estimate.mjs";
import { describeDurationAgo, jwtExpiresAtMs } from "../jwt.mjs";
import { readCodexRateLimits, usagePayloadFromRateLimits } from "../codex-app-server.mjs";

const CODEX = {
  id: "codex",
  name: "OpenAI Codex",
  shortName: "CX",
  accent: "#7bf1a8",
  authMessage: "Codex sign-in has expired. Run codex on this machine to sign in again.",
};

const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";

// Tolerate modest clock drift before declaring a stored login expired.
const EXPIRY_CLOCK_SKEW_MS = 60_000;

function formatPlan(plan) {
  if (typeof plan !== "string") return null;
  const trimmed = plan.trim().slice(0, 60);
  if (!trimmed) return null;
  if (/^pro[\s_-]*lite$/i.test(trimmed)) return "Pro Lite";
  return trimmed
    .split("_")
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

export function normalizeCodexUsage(
  payload,
  updatedAt = new Date().toISOString(),
  { source = "Local Codex OAuth", sourceKind = "oauth" } = {},
) {
  const rateLimit =
    payload?.rate_limit &&
    typeof payload.rate_limit === "object" &&
    !Array.isArray(payload.rate_limit)
      ? payload.rate_limit
      : null;
  expectAnswer(Boolean(rateLimit) || typeof payload?.plan_type === "string");
  const rawWindows = [
    rateLimit?.primary_window,
    rateLimit?.secondary_window,
  ].filter(Boolean);

  const parsedWindows = rawWindows
    .map((window) => {
      const durationSeconds = Number(window.limit_window_seconds);
      if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return null;
      const descriptor = durationToWindow(durationSeconds);
      return {
        ...descriptor,
        usedPercent: clampPercent(numberOrNull(window.used_percent)),
        used: null,
        limit: null,
        remaining: null,
        resetsAt: toIsoTime(window.reset_at),
      };
    })
    .filter(Boolean);
  const windows = [
    ...new Map(parsedWindows.map((window) => [window.id, window])).values(),
  ].sort((a, b) => a.durationSeconds - b.durationSeconds);

  // Number(null) is 0, and "no credits reported" is not "0 credits left".
  const balanceNumber = numberOrNull(payload?.credits?.balance);
  const hasBalance = balanceNumber !== null;

  return {
    id: CODEX.id,
    name: CODEX.name,
    shortName: CODEX.shortName,
    accent: CODEX.accent,
    state: "ready",
    plan: formatPlan(payload?.plan_type),
    source,
    sourceKind,
    host: hostname(),
    updatedAt,
    windows,
    balance: hasBalance
      ? { label: "Available credits", value: balanceNumber, unit: "credits" }
      : null,
    message:
      windows.length === 0
        ? "OpenAI did not return any quota windows to display."
        : null,
  };
}

// A reason the stored sign-in cannot be used, in words for the card. Only the
// user can change any of them, so none is retried.
function signInProblem(message) {
  return Object.assign(new Error(message), { status: 401, authMessage: message });
}

const NOT_SIGNED_IN = "Codex is not signed in on this machine. Run codex to sign in.";

async function readStoredSignIn(authPath, cliUnavailable) {
  let auth;
  try {
    auth = await readJson(authPath);
  } catch (error) {
    if (error.code === "ENOENT") {
      // A CLI can use a keychain without creating auth.json. Failure of
      // both reading routes does not establish that its session ended.
      if (cliUnavailable) throw Object.assign(new Error("Could not read the Codex sign-in file."), { needsSetup: true });
      throw signInProblem(NOT_SIGNED_IN);
    }
    // Never the parser's own message: it quotes the file around the fault,
    // and that can be part of a token.
    if (error instanceof SyntaxError) {
      throw signInProblem("The Codex sign-in file is damaged. Run codex on this machine to sign in again.");
    }
    if (error?.code === "EACCES" || error?.code === "EPERM" || error?.code === "EISDIR") {
      throw signInProblem("Cannot read the Codex sign-in file. Check file permissions or run codex on this machine to sign in again.");
    }
    throw new Error("Could not read the Codex sign-in file.");
  }
  const rawToken = auth?.tokens?.access_token;
  const accessToken = typeof rawToken === "string" ? rawToken.trim() : "";
  if (!accessToken) {
    throw signInProblem(auth?.OPENAI_API_KEY
      ? "Codex is signed in with an API key, which has no plan limits to show. Run codex login to sign in with ChatGPT."
      : NOT_SIGNED_IN);
  }
  if (!isSafeHeaderValue(accessToken)) {
    throw signInProblem("The Codex sign-in file is damaged. Run codex on this machine to sign in again.");
  }
  // The access token is a JWT; decode its exp locally so an expired token
  // gets a precise, actionable message instead of a doomed network call.
  // Deliberately no auto-refresh: Codex refresh tokens are single-use
  // (rotating), so refreshing outside the CLI would invalidate the CLI's
  // stored session (see collector/jwt.mjs and docs/security.md).
  const expiresAtMs = jwtExpiresAtMs(accessToken);
  if (expiresAtMs !== null && expiresAtMs + EXPIRY_CLOCK_SKEW_MS < Date.now()) {
    throw Object.assign(new Error(
      `The cached Codex access token expired ${describeDurationAgo(Date.now() - expiresAtMs)}. Open Codex in this profile and refresh usage.`,
    ), { needsSetup: true });
  }
  const rawAccountId = typeof auth.tokens.account_id === "string" ? auth.tokens.account_id.trim() : "";
  const accountId = isSafeHeaderValue(rawAccountId, { maxLength: 256 }) ? rawAccountId : null;
  return { accessToken, accountId };
}

// Every Codex reading carries the same estimates, whichever way its weekly
// percentage was read.
function withTokenEstimates(provider, logEstimates, env) {
  const quotaEstimate = estimateWeeklyQuotaTokens(provider.windows, {
    id: "codex-subscription",
    label: "Codex subscription (combined)",
    capacityTokens: env.USAGE_HUB_CODEX_WEEKLY_TOKEN_CAPACITY,
  });
  provider.tokenUsage =
    logEstimates.find((estimate) => estimate.periodId === "today") ||
    quotaEstimate;
  provider.tokenEstimates = [...logEstimates, quotaEstimate].filter(Boolean);
  return provider;
}

export async function readCodexSessionQuota(env, now = Date.now(), preview) {
  const quota = {};
  if (preview) {
    quota.onReading = latest => preview(sessionQuotaCard({ latest }, [], env, now));
  }
  const estimates = await estimateCodexSessionLogTokenEstimates(env, now, quota);
  return sessionQuotaCard(quota, estimates, env, now);
}

function sessionQuotaCard(quota, estimates, env, now) {
  const windows = (quota.latest?.windows ?? []).filter(w => w.resetsAtMs > now).map(w => ({
    used_percent: w.usedPercent, reset_at: w.resetsAtMs, limit_window_seconds: w.windowSeconds,
  }));
  if (!windows.length) {
    if (!estimates.length) return null;
    return withTokenEstimates({
      id: CODEX.id, name: CODEX.name, shortName: CODEX.shortName, accent: CODEX.accent,
      state: "ready", updatedAt: new Date(now).toISOString(), windows: [],
      source: "Local Codex session logs", sourceKind: "session_logs",
      balance: null, plan: formatPlan(quota.latest?.planType ?? quota.latest?.plan ?? null), message: null,
    }, estimates, env);
  }
  const provider = normalizeCodexUsage(
    {
      plan_type: quota.latest.planType ?? quota.latest.plan ?? null,
      rate_limit: { primary_window: windows[0], secondary_window: windows[1] },
      credits: quota.latest.credits ?? null,
    },
    new Date(quota.latest.timestamp).toISOString(),
    { source: "Codex session events", sourceKind: "session_logs" },
  );
  return withTokenEstimates(provider, estimates, env);
}

export async function collectCodexUsage(env = process.env) {
  const codexHome = env.CODEX_HOME?.trim() || join(env.HOME || homedir(), ".codex");
  const authPath = join(codexHome, "auth.json");
  const updatedAt = new Date().toISOString();
  let logEstimates = [];
  try {
    logEstimates = await estimateCodexSessionLogTokenEstimates(env);
  } catch (error) {
    // Quota collection should continue if local logs are unavailable.
    console.warn(
      `Codex session-log token estimate failed: ${sanitizeErrorText(error?.message) || "unknown error"}`,
    );
  }

  // Preferred route: let the Codex CLI fetch its own rate limits. It renews
  // its sign-in as part of the call, so the reading does not stop when the
  // stored access token runs out. The stored-token route below remains for
  // machines where the executable is not configured or does not answer.
  const binary = env.USAGE_HUB_CODEX_BIN?.trim();
  if (binary) {
    try {
      const payload = usagePayloadFromRateLimits(await readCodexRateLimits(binary, env));
      return withTokenEstimates(
        normalizeCodexUsage(payload, updatedAt, { source: "Codex CLI", sourceKind: "cli" }),
        logEstimates,
        env,
      );
    } catch (error) {
      // A cancelled CLI read must not turn into a second, direct network request.
      if (error?.name === "AbortError") throw error;
      console.warn(`Codex CLI rate-limit request failed; using the stored sign-in: ${sanitizeErrorText(error?.message) || "unknown error"}`);
    }
  }

  try {
    const { accessToken, accountId } = await readStoredSignIn(authPath, Boolean(binary));
    const payload = await fetchProviderJson(USAGE_URL, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/json",
        "User-Agent": `AI-Usage-Dashboard/${HUB_VERSION}`,
        ...(accountId ? { "ChatGPT-Account-Id": accountId } : {}),
      },
    });
    return withTokenEstimates(normalizeCodexUsage(payload, updatedAt), logEstimates, env);
  } catch (error) {
    const descriptor =
      typeof error?.authMessage === "string" && error.authMessage
        ? { ...CODEX, authMessage: error.authMessage }
        : CODEX;
    return withRetryAfter({
      ...providerError(descriptor, error, "Local Codex OAuth", updatedAt),
      ...(error?.needsSetup ? { state: "needs_configuration", retryable: false } : {}),
      tokenUsage:
        logEstimates.find((estimate) => estimate.periodId === "today") ||
        logEstimates[0] ||
        null,
      tokenEstimates: logEstimates,
    }, error);
  }
}
