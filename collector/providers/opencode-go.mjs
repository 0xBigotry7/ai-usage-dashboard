import { hostname } from "node:os";
import { providerMonth } from "../billing-cycle.mjs";
import { wasDiscovered } from "../discovery.mjs";
import {
  clampPercent,
  clientEnvironment,
  EMPTY_LOCAL_READING,
  expectAnswer,
  HUB_VERSION,
  LOOK_LESS_OFTEN,
  numberOrNull,
  providerError,
  toIsoTime,
} from "../shared.mjs";
import {
  fetchProviderJson,
  isSafeHeaderValue,
  runJsonRpcLineProcess,
  withRetryAfter,
} from "../provider-refresh.mjs";
import { findOpenCode } from "../tool-updates.mjs";

const OPENCODE_GO = {
  id: "opencode-go",
  name: "OpenCode Go",
  shortName: "OC",
  accent: "#d2d2d2",
  authMessage:
    "OpenCode Go key was rejected by the usage endpoint. Check OPENCODE_GO_API_KEY, or create a new key in the OpenCode console.",
};

// Documented at https://opencode.ai/docs/go/ ("Usage endpoint"). The older
// /zen/ path is what the Console Go page used before the docs were written;
// it is tried only when the documented path is missing (404).
const USAGE_URLS = [
  "https://opencode.ai/inference/go/v1/usage",
  "https://opencode.ai/zen/go/v1/usage",
];

// All paid Go models share one allowance, so these three meters cover
// DeepSeek, GLM, Kimi and the rest together. The 5-hour window starts at
// first use; weekly resets Monday 00:00 UTC; monthly follows the billing
// period. Keep a nominal length until both boundaries are available.
const METERS = [
  { key: "rolling", id: "five_hour", label: "5-hour", durationSeconds: 18_000 },
  { key: "weekly", id: "weekly", label: "Weekly", durationSeconds: 604_800 },
  { key: "monthly", id: "monthly", label: "Monthly", durationSeconds: 2_592_000 },
];

export function normalizeOpenCodeGoUsage(
  payload,
  updatedAt = new Date().toISOString(),
) {
  const usage = payload?.usage ?? payload;
  expectAnswer(
    METERS.some(({ key }) => usage?.[key] && typeof usage[key] === "object" && !Array.isArray(usage[key])),
  );
  const windows = [];
  const limited = [];
  for (const meter of METERS) {
    const entry = usage[meter.key];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const usedPercent = clampPercent(numberOrNull(entry?.percent));
    if (usedPercent === null) continue;
    const status = typeof entry?.status === "string" ? entry.status : null;
    if (status && status !== "ok") limited.push(meter.label);
    windows.push({
      id: meter.id,
      label: meter.label,
      durationSeconds: meter.durationSeconds,
      ...(meter.id === "monthly"
        ? providerMonth(entry?.startsAt, entry?.resetsAt, updatedAt)
        : null),
      usedPercent,
      used: null,
      limit: null,
      remaining: null,
      resetsAt: toIsoTime(entry?.resetsAt),
    });
  }

  return {
    id: OPENCODE_GO.id,
    name: OPENCODE_GO.name,
    shortName: OPENCODE_GO.shortName,
    accent: OPENCODE_GO.accent,
    state: "ready",
    plan: "Go",
    source: "OpenCode Go usage endpoint",
    sourceKind: "api_key",
    host: hostname(),
    updatedAt,
    windows,
    balance: null,
    message:
      windows.length === 0
        ? "OpenCode Go returned no usage meters."
        : limited.length > 0
          ? `Limit reached: ${limited.join(", ")}. One shared allowance covers every paid Go model.`
          : "One shared allowance covers every paid Go model (DeepSeek, GLM, Kimi and others).",
    tokenUsage: null,
    tokenEstimates: [],
  };
}

const SIGN_IN_SOURCE = "OpenCode sign-in";

// OpenCode 2 reports the limits of the account it is signed in to. It sends the
// request itself and its key stays with it. With --standalone a private server
// answers and ends with the command: no background service is started, and one
// that is running is left alone. Resolves to undefined when this version has no
// such request, and to null without a sign-in.
function askOpenCode(binary, env) {
  return runJsonRpcLineProcess(binary, ["api", "--standalone", "GET", "/api/experimental/usage/limits"], {
    env: clientEnvironment(env, ["XDG_DATA_HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"]),
    timeoutMs: 20_000,
    timeoutMessage: "OpenCode usage request timed out.",
    onLine(line, { finish }) {
      let reply;
      try {
        reply = JSON.parse(line);
      } catch {
        return;
      }
      if (reply && Object.hasOwn(reply, "data")) finish(null, reply.data);
    },
    onExit({ signal, complaint }) {
      if (signal || /\bHTTP 5\d\d\b/.test(complaint)) return new Error("OpenCode could not read its usage limits.");
    },
  });
}

// Its meters in the form of the documented endpoint.
function endpointMeter(meter) {
  return meter && { percent: meter.percent, status: meter.limited ? "limited" : "ok", resetsAt: toIsoTime(meter.resetsAt) };
}

async function collectThroughOpenCode(binary, env, updatedAt) {
  try {
    const limits = await askOpenCode(binary, env);
    if (limits?.go) {
      const { rolling, weekly, monthly } = limits.go;
      return {
        ...normalizeOpenCodeGoUsage({
          rolling: endpointMeter(rolling), weekly: endpointMeter(weekly), monthly: endpointMeter(monthly),
        }, updatedAt),
        source: SIGN_IN_SOURCE,
        sourceKind: "cli",
      };
    }
    return {
      ...providerError(OPENCODE_GO, new Error(limits === undefined
        ? "This OpenCode version cannot report the Go plan's limits. Update OpenCode, or add a Go key."
        : "OpenCode is not signed in to an account with a Go plan. Run opencode auth login, or add a Go key."),
      SIGN_IN_SOURCE, updatedAt),
      state: "needs_configuration",
      retryable: false,
      tokenUsage: null,
    };
  } catch (error) {
    return providerError(OPENCODE_GO, error, SIGN_IN_SOURCE, updatedAt);
  }
}

// A key that was entered names the account. Without one, OpenCode's own sign-in does.
export async function collectOpenCodeGoUsage(env = process.env) {
  const binary = env.OPENCODE_GO_API_KEY?.trim() ? null : await findOpenCode(env);
  return binary
    ? collectThroughOpenCode(binary, env, new Date().toISOString())
    : collectOpenCodeGoWithKey(env);
}

// For an OpenCode user who never asked for this card: it is there once OpenCode
// has reported a Go plan. Until then nothing is said, not even about an outage,
// and someone without the plan is not asked about on every round.
const ASK_AGAIN_MS = 15 * 60_000;
const detected = new Map();

export async function collectDetectedOpenCodeGo(env = process.env, now = Date.now()) {
  if (env.OPENCODE_GO_API_KEY?.trim()) return collectOpenCodeGoWithKey(env);
  const account = JSON.stringify([env.HOME, env.XDG_DATA_HOME]);
  const before = detected.get(account);
  if (before?.none && now < before.until) return before.none;
  const card = await collectOpenCodeGoUsage(env);
  if (card.state === "ready") detected.set(account, {});
  if (card.state === "ready" || (before && !before.none && card.state === "error")) return card;
  const none = { ...card, [EMPTY_LOCAL_READING]: true };
  if (card.state === "needs_configuration") detected.set(account, { none, until: now + ASK_AGAIN_MS });
  return none;
}

export async function collectOpenCodeGoWithKey(env = process.env) {
  const updatedAt = new Date().toISOString();
  const apiKey = env.OPENCODE_GO_API_KEY?.trim();
  if (!apiKey) {
    const error = new Error("Missing OPENCODE_GO_API_KEY");
    error.status = 401;
    const result = providerError(
      OPENCODE_GO,
      error,
      "Waiting for OpenCode Go key",
      updatedAt,
    );
    result.state = "needs_configuration";
    result.message =
      "Add your OpenCode Go key with: npx burnrings configure opencode-go";
    result.tokenUsage = null;
    return result;
  }
  if (!isSafeHeaderValue(apiKey)) {
    return {
      ...providerError(
        OPENCODE_GO,
        new Error("OPENCODE_GO_API_KEY contains invalid characters. Re-copy the key without spaces or line breaks."),
        "OpenCode Go usage endpoint",
        updatedAt,
      ),
      state: "needs_configuration",
      retryable: false,
      tokenUsage: null,
    };
  }

  const headers = {
    Authorization: `Bearer ${apiKey}`,
    Accept: "application/json",
    "User-Agent": `AI-Usage-Dashboard/${HUB_VERSION}`,
  };
  let lastError = null;
  for (const url of USAGE_URLS) {
    try {
      const payload = await fetchProviderJson(url, { headers });
      return normalizeOpenCodeGoUsage(payload, updatedAt);
    } catch (error) {
      lastError = error;
      if (error?.status !== 404) break;
    }
  }
  const card = providerError(
    OPENCODE_GO,
    lastError,
    "OpenCode Go usage endpoint",
    updatedAt,
  );
  return withRetryAfter(
    {
      ...card,
      // OpenCode keeps the key of a plan that has ended.
      [LOOK_LESS_OFTEN]: card.state === "auth_error" && wasDiscovered(env, "OPENCODE_GO_API_KEY"),
    },
    lastError,
  );
}
