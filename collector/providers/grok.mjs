import { spawn } from "node:child_process";
import { hostname, tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { clampPercent, clientEnvironment, HUB_VERSION, providerError, toIsoTime } from "../shared.mjs";

// One card for the Grok subscription. The desktop product formerly called
// Cursor is now Grok Build and draws on this same allowance, so it has no
// card of its own; the id stays "grok" to keep the recorded history.
const GROK = {
  id: "grok",
  name: "Grok Build",
  shortName: "GB",
  accent: "#d7d9e0",
};
const SOURCE = "Grok Build usage";

// The local ACP billing extension is the same read-only request used by the
// official /usage panel. Grok manages login and sends the upstream request.
function getBilling(binary, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, ["agent", "stdio"], {
      cwd: tmpdir(),
      // GROK_HOME picks the sign-in when a second account has its own.
      env: clientEnvironment(env, ["GROK_HOME"]),
      stdio: ["pipe", "pipe", "ignore"],
    });
    const lines = createInterface({ input: child.stdout });
    const timeout = setTimeout(() => {
      finish(new Error("Grok Build usage request timed out."));
    }, 12_000);
    let settled = false;

    function finish(error, result) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      lines.close();
      child.stdin.destroy();
      child.kill();
      if (error) reject(error);
      else resolve(result);
    }

    function send(id, method, params) {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    }

    child.on("error", finish);
    child.stdin.on("error", () => finish(new Error("Grok Build stopped before returning usage.")));
    child.on("close", () => finish(new Error("Grok Build exited before returning usage.")));
    lines.on("line", (line) => {
      let reply;
      try {
        reply = JSON.parse(line);
      } catch {
        return;
      }
      if (reply?.id !== 1 && reply?.id !== 2) return;
      if (reply.error || !reply.result) {
        finish(new Error("Grok Build could not return subscription usage."));
      } else if (reply.id === 1) {
        send(2, "_x.ai/billing", {});
      } else {
        finish(null, reply.result);
      }
    });
    send(1, "initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "ai-usage-dashboard", version: HUB_VERSION },
    });
  });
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
  const prepaidCents = config.prepaidBalance?.val;
  return {
    ...GROK,
    state: "ready",
    plan: typeof payload.subscription_tier === "string"
      ? (CURRENT_TIER_NAMES[payload.subscription_tier] ?? payload.subscription_tier.slice(0, 80))
      : null,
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
    balance: Number.isFinite(prepaidCents) && prepaidCents !== 0
      ? { label: "Prepaid credits", value: Math.abs(prepaidCents) / 100, unit: "USD" }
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

export async function collectGrokUsage(env = process.env) {
  const updatedAt = new Date().toISOString();
  const binary = env.USAGE_HUB_GROK_BIN?.trim();
  if (!binary) {
    return {
      ...providerError(GROK, new Error("Grok Build is not configured."), SOURCE, updatedAt),
      state: "needs_configuration",
      retryable: false,
    };
  }
  try {
    return normalizeGrokBilling(await getBilling(binary, env), updatedAt);
  } catch (error) {
    return providerError(GROK, error, SOURCE, updatedAt);
  }
}
