import { orcaAntigravity } from "./orca-antigravity.mjs";
import { lstat, readFile, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { normalizeAntigravityUsage } from "./providers/antigravity.mjs";
import { readClaudeStatusLine } from "./providers/claude-code.mjs";
import { readCodexSessionQuota } from "./providers/codex.mjs";
import { normalizeKimiUsage, withQuotaEstimate } from "./providers/kimi.mjs";
import { clampPercent, durationToWindow, toIsoTime } from "./shared.mjs";

async function snapshot(path, maxSize = 256 * 1024) {
  if (!path) return null;
  const info = await lstat(path);
  if (!info.isFile() || info.size > maxSize) return null;
  return JSON.parse(await readFile(path, "utf8"));
}

// Grok Bot uses base32 storage keys. Match only the weekly cache, never
// load account stores, and decline ambiguous profiles.
function weeklyBlob(name) {
  if (!/^[a-z2-7]+\.blob$/.test(name)) return false;
  let bits = 0, buffer = 0, key = "";
  for (const char of name.slice(0, -5)) {
    buffer = (buffer << 5) | "abcdefghijklmnopqrstuvwxyz234567".indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      key += String.fromCharCode((buffer >>> bits) & 255);
    }
  }
  return key.startsWith("sand.client.slice.account.") && key.endsWith(".weekly-usage.cache");
}

export async function readGrokCache(directory, now = Date.now()) {
  const names = (await readdir(directory)).filter(weeklyBlob);
  if (names.length !== 1) return null;
  const cache = (await snapshot(join(directory, names[0])))?.value;
  const reading = cache?.reading;
  const usage = reading?.usage;
  const end = usage?.nextResetMs;
  const at = reading?.readAtMs;
  const percent = usage?.percentUsed;
  if (cache?.kind !== "present" || !Number.isSafeInteger(at) || at <= 0 || at > now ||
      !Number.isSafeInteger(cache.expiresAtMs) || cache.expiresAtMs <= now ||
      !Number.isSafeInteger(end) || end <= now || end > at + 605100000 ||
      !Number.isFinite(percent) || percent < 0 || percent > 100 ||
      usage.isTeamSeat || (cache.selectedTeamId ?? null) !== (usage.readForTeamId ?? null)) return null;
  return {
    id: "grok", name: "Grok Build", shortName: "GB", accent: "#d7d9e0",
    source: "Grok Bot desktop cache", sourceKind: "local_cache", state: "ready",
    updatedAt: toIsoTime(at), plan: null, balance: null, message: null,
    windows: [{ ...durationToWindow(604800), usedPercent: clampPercent(percent), used: null, limit: null, remaining: null, resetsAt: toIsoTime(end) }],
  };
}

// Grok Bot keeps one cache in one place, for whoever is signed in to it, so
// it can only be taken for the default account's.
async function localReading(id, env, now, extraAccount) {
  switch (id) {
    case "codex": return readCodexSessionQuota(env, now);
    case "claude": return readClaudeStatusLine(env, now);
    case "grok": return extraAccount ? null : readGrokCache(join(homedir(), "Library/Application Support/Grok Bot/sand-client-persistence"), now);
    case "antigravity":
    case "kimi": {
      const path = env[`USAGE_HUB_${id.toUpperCase()}_QUOTA_FILE`]?.trim();
      const data = await snapshot(path, id === "antigravity" ? 8 * 1024 * 1024 : undefined);
      if (id === "antigravity" && data?.series) return orcaAntigravity(data, now);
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

// Only the supplied active callback can enter the refresh coordinator.
// A forced refresh still observes the policy, including the freshness test.
export async function collectByMethod(adapter, method, env, active, now = Date.now(), extraAccount = false) {
  if (method === "default") return active(env);
  const activeEnv = adapter.id === "claude" ? { ...env, USAGE_HUB_CLAUDE_QUOTA_FILE: "" } : env;
  if (method === "active") return active(activeEnv);

  const local = await localReading(adapter.id, env, now, extraAccount).catch(() => null);
  const windows = local?.windows.filter(w => Number.isFinite(w.usedPercent) &&
    (!w.resetsAt || Date.parse(w.resetsAt) > now)) ?? [];
  const reading = windows.length ? { ...local, windows } : null;
  const ttl = (adapter.id === "claude" ? 45 : 10) * 60000;
  const readAt = reading ? Date.parse(reading.updatedAt) : NaN;
  if (reading && Number.isFinite(readAt) && readAt <= now && now - readAt <= ttl) return [reading];

  if (method === "hybrid") {
    const result = await active(activeEnv);
    if (!reading || (result[0]?.state === "ready" && result[0].windows?.length &&
        Date.parse(result[0].updatedAt) >= Date.parse(reading.updatedAt))) return result;
    return [{ ...reading, message: "No newer account reading. Showing the last local snapshot." }];
  }
  return [reading ?? {
    id: adapter.id, name: adapter.name, shortName: adapter.id.slice(0, 2).toUpperCase(),
    accent: "#888888", updatedAt: null, state: "needs_configuration", windows: [],
    source: "Local data only", sourceKind: "local_cache", balance: null, plan: null,
    message: "Waiting for a local quota reading. Active queries are off.",
  }];
}
