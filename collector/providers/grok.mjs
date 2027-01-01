import { hostname } from "node:os";
import {
  clampPercent, clientEnvironment, HUB_VERSION, notAProgram, numberOrNull, providerError, toIsoTime,
} from "../shared.mjs";
import { runJsonRpcLineProcess, stripTerminalStyling } from "../provider-refresh.mjs";
import { estimateGrokTokenEstimates, preferredCliTokenUsage } from "../cli-log-parsers.mjs";

// One card for the Grok subscription. The desktop product formerly called
// Cursor is now Grok Build and draws on this same allowance, so it has no
// card of its own; the id stays "grok" to keep the recorded history.
const GROK = {
  id: "grok",
  name: "Grok Build",
  shortName: "GB",
  accent: "#d7d9e0",
  authMessage: "Grok Build is not signed in. Run grok login in a terminal.",
};
const SOURCE = "Grok Build usage";

// How the tool says that nobody is signed in, in a reply or on its way out.
const NOT_SIGNED_IN = /not logged in|not signed in|grok login|unauthenticated/i;

// A failure, marked as a sign-in matter when the tool's own words say so:
// only the user can mend that, so it is not retried.
function failure(message, said) {
  return Object.assign(
    new Error(message),
    NOT_SIGNED_IN.test(stripTerminalStyling(String(said ?? ""))) ? { status: 401 } : {},
  );
}

const METHOD_NOT_FOUND = -32601;

// Asked in the background, the program must not take the chance to update
// itself (docs.grok.com/build/cli/headless-scripting). A version from before
// that option names it in its complaint and is asked the way it knows.
const NO_UPDATE = "--no-auto-update";

const UNKNOWN_OPTION = Symbol("unknownOption");

async function withoutUpdate(ask, binary, env, args) {
  try {
    return await ask(binary, env, [NO_UPDATE, ...args]);
  } catch (error) {
    if (!error?.[UNKNOWN_OPTION]) throw error;
    return ask(binary, env, args);
  }
}

function exited(complaint, said = complaint) {
  return Object.assign(failure("Grok Build exited before returning usage.", said), {
    [UNKNOWN_OPTION]: String(complaint ?? "").includes(NO_UPDATE),
  });
}

// The local ACP billing extension is the same read-only request used by the
// official /usage panel. Grok manages login and sends the upstream request.
// Resolves to null when this version has no such extension: Grok Build 2.0
// dropped it.
function getBilling(binary, env, args) {
  return runJsonRpcLineProcess(binary, args, {
    // GROK_HOME picks the sign-in when a second account has its own.
    provider: "grok",
    env: clientEnvironment(env, ["GROK_HOME"]),
    timeoutMs: 12_000,
    timeoutMessage: "Grok Build usage request timed out.",
    startMessages: [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: "ai-usage-dashboard", version: HUB_VERSION },
        },
      },
    ],
    onLine(line, { send, finish }) {
      let reply;
      try {
        reply = JSON.parse(line);
      } catch {
        return;
      }
      if (reply?.id !== 1 && reply?.id !== 2) return;
      if (reply.id === 2 && reply.error?.code === METHOD_NOT_FOUND) {
        finish(null, null);
      } else if (reply.error || !reply.result) {
        finish(failure("Grok Build could not return subscription usage.", reply.error?.message ?? reply.error));
      } else if (reply.id === 1) {
        send({ jsonrpc: "2.0", id: 2, method: "_x.ai/billing", params: {} });
      } else {
        finish(null, reply.result);
      }
    },
    onExit({ complaint }) {
      return exited(complaint);
    },
  });
}

// What replaced the extension. Asked only once the extension is known to be
// gone: an older version would take these words as something else.
async function getUsage(binary, env, args) {
  let said = "";
  const usage = await runJsonRpcLineProcess(binary, args, {
    provider: "grok",
    env: clientEnvironment(env, ["GROK_HOME"]),
    timeoutMs: 12_000,
    timeoutMessage: "Grok Build usage request timed out.",
    // One object, printed over several lines.
    onLine(line, { finish }) {
      said += `${line}\n`;
      let reply;
      try {
        reply = JSON.parse(said);
      } catch {
        return;
      }
      finish(null, reply);
    },
    onExit({ complaint }) {
      return exited(complaint, complaint || said);
    },
  });
  if (usage?.status !== "ok") {
    throw failure("Grok Build could not return subscription usage.", usage?.status);
  }
  return {
    config: {
      // Here a zero is written out, so a missing figure is a failed reading.
      creditUsagePercent: usage.usedPercent ?? null,
      currentPeriod: {
        type: `USAGE_PERIOD_TYPE_${String(usage.period).toUpperCase()}`,
        end: usage.resetsAt,
      },
    },
    subscription_tier: usage.plan,
  };
}

// The CLI still reports the name a plan was bought under. Since October 2026
// the $30 tier is sold as Premium (https://docs.grok.com/x-subscription/pricing).
const CURRENT_TIER_NAMES = { SuperGrok: "Premium" };

export function normalizeGrokBilling(payload, updatedAt = new Date().toISOString()) {
  const config = payload?.config;
  const period = config?.currentPeriod;
  // The CLI serializes a zero by leaving the field out, so a period with no
  // usage yet arrives without a percentage. That is 0% used, not a failed
  // reading: without this the card errors from each reset until first use.
  const unused = config?.creditUsagePercent === undefined;
  const usedPercent = unused ? 0 : clampPercent(config.creditUsagePercent);
  const resetsAt = toIsoTime(period?.end);
  const monthly = period?.type === "USAGE_PERIOD_TYPE_MONTHLY";
  const weekly = period?.type === "USAGE_PERIOD_TYPE_WEEKLY";
  if (usedPercent === null || !resetsAt || (!weekly && !monthly)) {
    throw new Error("Grok Build did not report a subscription allowance and reset time.");
  }

  const seconds = (Date.parse(resetsAt) - Date.parse(period.start)) / 1_000;
  const durationSeconds = Number.isFinite(seconds) && seconds > 0
    ? Math.round(seconds)
    : weekly ? 604_800 : null;
  const prepaidCents = numberOrNull(config.prepaidBalance?.val);
  const rawTier = typeof payload?.subscription_tier === "string" ? payload.subscription_tier.trim() : "";
  const plan = rawTier
    ? (CURRENT_TIER_NAMES[rawTier] ?? rawTier.slice(0, 80))
    : null;
  return {
    id: GROK.id,
    name: GROK.name,
    shortName: GROK.shortName,
    accent: GROK.accent,
    state: "ready",
    plan,
    source: SOURCE,
    sourceKind: "cli",
    host: hostname(),
    updatedAt,
    windows: [{
      id: weekly ? "weekly" : "monthly",
      label: weekly ? "Weekly" : "Monthly",
      durationSeconds,
      usedPercent,
      used: null,
      limit: null,
      remaining: null,
      resetsAt,
    }],
    balance: prepaidCents !== null && prepaidCents !== 0
      ? { label: "Prepaid credits", value: Math.round(Math.abs(prepaidCents)) / 100, unit: "USD" }
      : null,
    message: [
      config.isUnifiedBillingUser === true
        ? "Shared account allowance reported by Grok Build."
        : "Subscription allowance reported by Grok Build.",
      unused ? "No usage reported yet in this period." : null,
    ].filter(Boolean).join(" "),
    tokenUsage: null,
    tokenEstimates: [],
  };
}

// Only the user can mend the setting, so this is not retried.
function needsSetup(message, updatedAt) {
  return {
    ...providerError(GROK, new Error(message), SOURCE, updatedAt),
    state: "needs_configuration",
    retryable: false,
  };
}

// The allowance covers the whole subscription, wherever it is used. Tokens are
// only those Grok Build recorded on this machine, so a failed query keeps them.
async function withLocalTokens(card, env) {
  const estimates = await estimateGrokTokenEstimates(env, { windows: card.windows });
  return { ...card, tokenUsage: preferredCliTokenUsage(estimates), tokenEstimates: estimates };
}

export async function collectGrokUsage(env = process.env) {
  const updatedAt = new Date().toISOString();
  const binary = env.USAGE_HUB_GROK_BIN?.trim();
  if (!binary) return needsSetup("Grok Build is not configured.", updatedAt);
  try {
    const billing = await withoutUpdate(getBilling, binary, env, ["agent", "stdio"])
      ?? await withoutUpdate(getUsage, binary, env, ["usage", "--json"]);
    return await withLocalTokens(normalizeGrokBilling(billing, updatedAt), env);
  } catch (error) {
    const wrongPath = notAProgram(error, "USAGE_HUB_GROK_BIN");
    return withLocalTokens(wrongPath ? needsSetup(wrongPath, updatedAt)
      : providerError(GROK, error, SOURCE, updatedAt), env);
  }
}
