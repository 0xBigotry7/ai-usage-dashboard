import { rmSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { providerMonth } from "../billing-cycle.mjs";
import { discoveryEnabled, wasDiscovered } from "../discovery.mjs";
import { networkPolicy } from "../network-policy.mjs";
import {
  clampPercent,
  clientEnvironment,
  EMPTY_LOCAL_READING,
  expectAnswer,
  HUB_VERSION,
  LOOK_LESS_OFTEN,
  numberOrNull,
  providerError,
  SERVER_ANSWERED,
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
// For the key OpenCode saved, which nobody set here.
const SAVED_KEY_REFUSED =
  "OpenCode Go did not accept the key saved in OpenCode. Run opencode auth login, or add a Go key.";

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
// request itself and that sign-in stays with it. With --standalone a private
// server answers and ends with the command: no background service is started, and
// one that is running is left alone. Resolves to undefined when this version has
// no such request, and to null without a sign-in.
async function askOpenCode(binary, env) {
  // A reading must not change what is installed. That server would update and
  // install the plugins its settings name and start their MCP servers, so it gets
  // an empty folder in their place, and none from the folder it is started in.
  // The sign-in is not kept there.
  const noSettings = await mkdtemp(join(tmpdir(), "burnrings-opencode-"));
  try {
    return await runJsonRpcLineProcess(binary, ["api", "--standalone", "GET", "/api/experimental/usage/limits"], {
      env: {
        ...clientEnvironment(env, ["XDG_DATA_HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"]),
        OPENCODE_CONFIG_DIR: noSettings,
        OPENCODE_DISABLE_PROJECT_CONFIG: "1",
        OPENCODE_DISABLE_AUTOUPDATE: "1",
        OPENCODE_DISABLE_MODELS_FETCH: "1",
      },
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
  } finally {
    // At once, as the collector can be on its way out.
    try {
      rmSync(noSettings, { recursive: true, force: true });
    } catch {
      // The system clears its temporary folder.
    }
  }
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

// What OpenCode said last, per home. Where it can't report a plan, because of its
// version or its account, it is not started again on every round. `again` asks all
// the same. Once it has reported one, a failure is an outage of that plan.
const ASK_AGAIN_MS = 15 * 60_000;
const reports = new Map();
const accountOf = (env) => JSON.stringify([env.HOME, env.XDG_DATA_HOME]);

async function openCodeReport(env, saved, now, again) {
  const account = accountOf(env);
  const before = reports.get(account);
  if (before?.card && now < before.until && !again) return { card: before.card };
  const binary = await findOpenCode(env);
  if (!binary) return {};
  const card = await collectThroughOpenCode(binary, env, new Date().toISOString());
  const failed = card.state === "error";
  const reported = card.state === "ready" || (failed && before && !before.card);
  if (reported) reports.set(account, {});
  // With nothing else to ask, a failure is tried again on the usual clock.
  else if (!failed || saved) reports.set(account, { card, until: now + ASK_AGAIN_MS });
  return { card, reported };
}

// The order: a key that was entered, as it names the account; then OpenCode's own
// report; and the key OpenCode saved only where it can't report.
async function readGoPlan(env, {
  askOpenCode: mayAsk = true, again = false, now = Date.now(), wanted = () => true,
} = {}) {
  const saved = wasDiscovered(env, "OPENCODE_GO_API_KEY");
  if (env.OPENCODE_GO_API_KEY?.trim() && !saved) return { card: await collectOpenCodeGoWithKey(env), known: true };
  const { card, reported } = mayAsk && discoveryEnabled(env) ? await openCodeReport(env, saved, now, again) : {};
  // The source or all queries can have been switched off while OpenCode answered.
  if (saved && !reported && wanted() && networkPolicy().vendors) {
    const own = await collectOpenCodeGoWithKey(env);
    // Without a network neither can answer. That says nothing about what OpenCode
    // can report, so it is asked first again.
    if (card?.state === "error" && own.state === "error" && !own[SERVER_ANSWERED]) reports.delete(accountOf(env));
    return { card: own, known: true };
  }
  return { card: card ?? await collectOpenCodeGoWithKey({ ...env, OPENCODE_GO_API_KEY: "" }), known: Boolean(reported) };
}

export async function collectOpenCodeGoUsage(env = process.env, options) {
  return (await readGoPlan(env, options)).card;
}

// For an OpenCode user who never asked for this card: it is there once a Go plan
// was found. Until then nothing is said, not even about an outage.
export async function collectDetectedOpenCodeGo(env = process.env, options) {
  const { card, known } = await readGoPlan(env, options);
  return known ? card : { ...card, [EMPTY_LOCAL_READING]: true };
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
    // The Mac app takes the key itself, and its Mac may have no npx.
    result.message = process.env.USAGE_HUB_DESKTOP === "1"
      ? "Add your OpenCode Go key under Sources in the Mac app."
      : "Add your OpenCode Go key with: npx burnrings configure opencode-go";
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
  const saved = wasDiscovered(env, "OPENCODE_GO_API_KEY");
  const card = providerError(
    saved ? { ...OPENCODE_GO, authMessage: SAVED_KEY_REFUSED } : OPENCODE_GO,
    lastError,
    "OpenCode Go usage endpoint",
    updatedAt,
  );
  return withRetryAfter(
    {
      ...card,
      // OpenCode keeps the key of a plan that has ended.
      [LOOK_LESS_OFTEN]: card.state === "auth_error" && saved,
    },
    lastError,
  );
}
