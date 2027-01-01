import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { claudeConfigDir } from "./claude-oauth-usage.mjs";
import { clampPercent, durationToWindow, readJson, toIsoTime } from "./shared.mjs";

// The plan's limits as Claude Code hands them to a status-line command.
// claude-statusline.sh or claude-statusline.mjs saves them; the collector reads
// them back from that file. The names on the left are Claude Code's.

const durations = { five_hour: 18_000, seven_day: 604_800 };
const MAX_QUOTA_FILE_BYTES = 256 * 1024;

// Only a limit that is whole and still running counts. Its reset is the one
// sign that the percentage belongs to the current window.
export function claudeSubscriptionLimits(rateLimits, now = Date.now()) {
  const limits = {};
  for (const id of Object.keys(durations)) {
    const entry = rateLimits?.[id];
    const used = entry?.used_percentage;
    const reset = entry?.resets_at;
    const resetMs = Number.isSafeInteger(reset)
      ? (reset < 10_000_000_000 ? reset * 1_000 : reset)
      : NaN;
    if (Number.isFinite(used) && used >= 0 && used <= 100 &&
        Number.isFinite(resetMs) && resetMs > now && toIsoTime(reset)) {
      limits[id] = { used_percentage: used, resets_at: reset };
    }
  }
  return limits;
}

// Where claude-statusline.sh keeps the limits of a Claude folder. It works the
// name out by itself, from inside Claude Code, and in the same way.
export async function claudeLimitsFile(env = process.env) {
  const folder = Buffer.from(await realpath(claudeConfigDir(env))).toString("latin1");
  return join(env.HOME || homedir(), ".usage-hub", "claude-limits", `${folder.replace(/[^A-Za-z0-9]/g, "-")}.json`);
}

export async function readClaudeQuota(path, now = Date.now()) {
  if (!path) return null;
  let snapshot;
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > MAX_QUOTA_FILE_BYTES) return null;
    snapshot = await readJson(path);
  } catch {
    return null;
  }

  const capturedAt = toIsoTime(snapshot?.capturedAt);
  if (!capturedAt || Date.parse(capturedAt) > now) return null;

  const limits = claudeSubscriptionLimits(snapshot?.rateLimits, now);
  const windows = Object.entries(limits).map(([id, limit]) => ({
    ...durationToWindow(durations[id]),
    usedPercent: clampPercent(limit.used_percentage),
    used: null,
    limit: null,
    remaining: null,
    resetsAt: toIsoTime(limit.resets_at),
  }));
  return windows.length > 0 ? { capturedAt, windows } : null;
}
