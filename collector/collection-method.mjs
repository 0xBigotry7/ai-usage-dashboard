import { lstat, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { cardFromSnapshot, defaultAgyQuotaPath } from "./agy-statusline.mjs";
import { claudeLineIsOn } from "./claude-line.mjs";
import { claudeAccountEnvironment } from "./claude-oauth-usage.mjs";
import { estimateClaudeSessionLogTokenEstimates } from "./claude-session-log.mjs";
import { estimateGrokTokenEstimates } from "./cli-log-parsers.mjs";
import { estimateLocalCliTokenEstimates, preferredLocalTokenUsage } from "./local-token-logs.mjs";
import { orcaAntigravity } from "./orca-antigravity.mjs";
import { readGrokCache } from "./grok-cache.mjs";
import { normalizeAntigravityUsage } from "./providers/antigravity.mjs";
import { claudePlanName, readClaudeLocal, readClaudeStatusLine } from "./providers/claude-code.mjs";
import { readCodexSessionQuota } from "./providers/codex.mjs";
import { normalizeKimiUsage, withQuotaEstimate } from "./providers/kimi.mjs";
import { EMPTY_LOCAL_READING, toIsoTime } from "./shared.mjs";

export { readGrokCache };

export function grokCacheDirectory(env) {
  return join(env.HOME || homedir(), "Library/Application Support/Grok Bot/sand-client-persistence");
}

function defaultGrokHome(env) {
  const home = env.GROK_HOME?.trim();
  return !home || resolve(home) === join(env.HOME || homedir(), ".grok");
}

async function snapshot(path, maxSize = 256 * 1024) {
  if (!path) return null;
  const info = await lstat(path);
  if (!info.isFile() || info.size > maxSize) return null;
  return JSON.parse(await readFile(path, "utf8"));
}

// A desktop cache or the default status line cannot identify an extra
// account. Extra AGY accounts must supply their own snapshot path.
async function localReading(id, env, now, extraAccount, preview, passive) {
  switch (id) {
    case "codex": return readCodexSessionQuota(env, now, preview);
    // Where Claude Code itself is asked, that answer is newer than the one it
    // saved, which must not hold the next question back.
    case "claude": {
      const ownFolder = !extraAccount || Boolean(env.CLAUDE_CONFIG_DIR?.trim());
      return passive && ownFolder ? readClaudeLocal(env, now) : readClaudeStatusLine(env, now, ownFolder);
    }
    case "grok":
      if (extraAccount || !defaultGrokHome(env)) return null;
      return readGrokCache(grokCacheDirectory(env), now);
    case "antigravity":
    case "kimi": {
      const selected = env[`USAGE_HUB_${id.toUpperCase()}_QUOTA_FILE`]?.trim();
      if (id === "antigravity" && !selected) {
        if (extraAccount) return null;
        return cardFromSnapshot(await snapshot(defaultAgyQuotaPath(env.HOME || homedir()), 4096), now);
      }
      const data = await snapshot(selected, id === "antigravity" ? 8 * 1024 * 1024 : undefined);
      if (id === "antigravity") {
        if (data?.limits) return cardFromSnapshot(data, now);
        // Older saved reports remain explicit imports. Never look up other apps.
        if (data?.series) return orcaAntigravity(data, now);
      }
      const updatedAt = toIsoTime(data?.capturedAt);
      if (!updatedAt || Date.parse(updatedAt) > now) return null;
      const card = id === "kimi"
        ? withQuotaEstimate(normalizeKimiUsage(data.report, { updatedAt }), env)
        : normalizeAntigravityUsage(data.report, updatedAt);
      return { ...card, source: "Local usage snapshot", sourceKind: "local_cache" };
    }
    default: return null;
  }
}

// Said beside the token totals: the one thing that brings the ring.
export const CLAUDE_NO_LIMITS =
  "Open /usage once in Claude Code and the remaining quota appears here. BurnRings never asks Claude by itself.";
// Said on the saved figures once they are old, as nothing here renews them.
export const CLAUDE_OLD_LIMITS =
  "Open /usage in Claude Code to update.";
// The same two once "Keep it current" is on.
export const CLAUDE_LIMITS_TO_COME =
  "The remaining quota appears with Claude Code’s next reply in a terminal.";
export const CLAUDE_HANDS_OVER =
  "Updates from a Claude Code terminal.";

const claudeWithoutLimits = async env => await claudeLineIsOn(env) ? CLAUDE_LIMITS_TO_COME : CLAUDE_NO_LIMITS;

// Reading quotas and counting tokens are independent. Never give an extra
// account the default account's logs. Codex already reads both in one pass.
async function withPassiveLogs(adapter, reading, env, now, extraAccount, accountEnv) {
  const { id } = adapter;
  let logs;
  if (id === "claude" && (!extraAccount || env.CLAUDE_CONFIG_DIR?.trim())) {
    logs = await estimateClaudeSessionLogTokenEstimates(env, now);
  } else if (id === "grok" && (!extraAccount || env.GROK_HOME?.trim())) {
    logs = await estimateGrokTokenEstimates(env, { now, windows: reading?.windows });
  } else if ((id === "kimi" || id === "antigravity") && !extraAccount) {
    logs = await estimateLocalCliTokenEstimates(id, env, { now, windows: reading?.windows });
  }
  if (!logs?.length) return reading;
  const card = reading ?? {
    id, name: adapter.name, shortName: adapter.shortName, accent: adapter.accent,
    state: "ready", updatedAt: new Date(now).toISOString(), windows: [],
    source: `Local ${adapter.name} session logs`, sourceKind: "session_logs",
    balance: null, plan: null,
    message: id !== "claude" ? null : await claudeWithoutLimits(accountEnv),
  };
  return {
    ...card, tokenUsage: preferredLocalTokenUsage(logs),
    tokenEstimates: [...logs, ...(card.tokenEstimates ?? [])],
  };
}

// Allow two one-minute ticks before the ten-minute stale indicator. Only
// default native sources have a matching CLI. An imported file may not.
const REFRESH_EARLY_AT_MS = 8 * 60_000;

function canRefreshEarly(adapter, env, extraAccount) {
  if (extraAccount) return false;
  const native = adapter.id === "grok" ? defaultGrokHome(env)
    : adapter.id === "antigravity" && !env.USAGE_HUB_ANTIGRAVITY_QUOTA_FILE?.trim();
  return native && adapter.canQuery?.(env);
}

function liveWindows(card, now) {
  return card?.windows?.filter(w => Number.isFinite(w.usedPercent) &&
    (!w.resetsAt || Date.parse(w.resetsAt) > now)) ?? [];
}

// Only the supplied active callback can enter the refresh coordinator.
// A forced refresh still observes the policy, including the freshness test.
export async function collectByMethod(adapter, method, env, active, now = Date.now(), extraAccount = false, cache = {}) {
  // Only the normal desktop path attaches the plan's name. File-only accounts
  // must never be given the default account's.
  const includePlan = method === "default" && adapter.id === "claude" &&
    (!extraAccount || env.CLAUDE_CONFIG_DIR?.trim());
  // Auto uses the same local readers as passive. API-only adapters do not
  // have local quotas and still go through the normal refresh coordinator.
  if (method === "default") {
    if (!adapter.canQuery) return active(env);
    method = adapter.canQuery(env) ? "hybrid" : "passive";
  }
  const activeEnv = adapter.id === "claude" ? { ...env, USAGE_HUB_CLAUDE_QUOTA_FILE: "" } : env;
  if (method === "active") return active(activeEnv);

  const accountEnv = adapter.id === "claude" && extraAccount ? claudeAccountEnvironment(env) : env;
  const local = await localReading(adapter.id, accountEnv, now, extraAccount, cache.preview, method === "passive").catch(() => null);
  const windows = liveWindows(local, now);
  let reading = windows.length ? { ...local, windows } : null;
  // A log can count tokens without reporting a quota. This alone must
  // never suppress a configured account lookup.
  if (method === "passive" && local?.sourceKind === "session_logs" && local.tokenEstimates?.length) reading ??= local;
  if (reading || method === "passive") {
    reading = await withPassiveLogs(adapter, reading, env, now, extraAccount, accountEnv).catch(() => reading);
  }
  if (includePlan && reading) reading = { ...reading, plan: await claudePlanName(accountEnv) };
  // Only the tool itself brings a newer one, so its age is no fault.
  if (method === "passive" && reading) reading = { ...reading, passive: true };
  const ttl = (adapter.id === "claude" ? 45 : 10) * 60000;
  const readAt = reading ? Date.parse(reading.updatedAt) : NaN;
  const fresh = readAt <= now && now - readAt <= ttl;
  if (adapter.id === "claude" && method === "passive" && reading && reading.sourceKind !== "session_logs" && !fresh) {
    const handsOver = (!extraAccount || env.CLAUDE_CONFIG_DIR?.trim()) && await claudeLineIsOn(accountEnv);
    if (handsOver) reading = { ...reading, message: CLAUDE_HANDS_OVER };
    else if (reading.sourceKind === "local_cache") reading = { ...reading, message: CLAUDE_OLD_LIMITS };
  }
  const early = method === "hybrid" && canRefreshEarly(adapter, env, extraAccount);
  if (fresh && early && cache.lastQuery) {
    // A delayed local update can arrive after a newer account reply. Each
    // window expires independently. Never fill gaps from another source.
    const at = Date.parse(cache.lastQuery.updatedAt);
    const remaining = liveWindows(cache.lastQuery, now);
    if (at > readAt && at <= now && now - at < REFRESH_EARLY_AT_MS && remaining.length) {
      return [{ ...cache.lastQuery, windows: remaining }];
    }
    cache.lastQuery = null;
  }
  if (fresh && (!early || now - readAt < REFRESH_EARLY_AT_MS)) return [reading];

  if (method === "hybrid") {
    let result = await active(activeEnv);
    if (early && result[0]?.state === "ready") {
      result = [{ ...result[0], windows: liveWindows(result[0], now) }];
    }
    const card = result[0];
    const ready = card?.state === "ready" && card.windows?.length;
    if (early) cache.lastQuery = ready ? card : null;
    if (!reading || (ready && Date.parse(card.updatedAt) >= readAt)) return result;
    if (fresh) return [reading];
    return [{ ...reading, message: "No newer account reading. Showing the last local snapshot." }];
  }
  return [reading ?? {
    [EMPTY_LOCAL_READING]: true,
    id: adapter.id, name: adapter.name, shortName: adapter.id.slice(0, 2).toUpperCase(),
    accent: "#888888", updatedAt: null, state: "needs_configuration", windows: [],
    source: "Local data only", sourceKind: "local_cache", balance: null, plan: null,
    message: adapter.id === "claude" && (!extraAccount || env.CLAUDE_CONFIG_DIR?.trim())
      ? await claudeWithoutLimits(accountEnv) : "Waiting for a local quota reading. Active queries are off.",
  }];
}
