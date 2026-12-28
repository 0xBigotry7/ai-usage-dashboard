// Official AGY statusLine input: https://antigravity.google/docs/cli/statusline/
// Keep the stock status line. Never log CLI input or start a provider process.
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

export function defaultAgyQuotaPath(home = homedir()) {
  return join(home, ".usage-hub", "antigravity-quota.json");
}

const meters = [
  ["gemini-5h", "gemini_5h", 18_000, "5 hours"],
  ["gemini-weekly", "gemini_weekly", 604_800, "Weekly"],
];

export function snapshotFromStatus(input, now = Date.now()) {
  if (input?.product !== "antigravity" || !input.quota ||
      !Number.isSafeInteger(now) || now <= 0) return null;
  const limits = {};
  for (const [key, id, seconds] of meters) {
    const bucket = input.quota[key];
    const fraction = bucket?.remaining_fraction;
    if (bucket?.disabled || !Number.isFinite(fraction) || fraction < 0 || fraction > 1) continue;
    const reset = bucket.reset_time;
    if (reset != null && typeof reset !== "string") continue;
    let end = reset ? Date.parse(reset) : null;
    if (end === null && bucket.reset_in_seconds != null) {
      if (!Number.isSafeInteger(bucket.reset_in_seconds)) continue;
      end = now + bucket.reset_in_seconds * 1000;
    }
    if (end !== null && (!Number.isFinite(end) || end <= now || end > now + seconds * 1000 + 300_000)) continue;
    // The unused rolling bucket can report "now + 5h" on every render.
    // Leave it full without inventing a fixed reset event.
    if (fraction === 1 && end !== null && Math.abs(end - now - seconds * 1000) <= 3_000) end = null;
    if (end === null && fraction !== 1) continue;
    limits[id] = { remaining: fraction, resetMs: end };
  }
  return Object.keys(limits).length ? { version: 1, capturedAt: now, limits } : null;
}

export function cardFromSnapshot(snapshot, now = Date.now()) {
  const at = snapshot?.capturedAt;
  if (snapshot?.version !== 1 || !Number.isSafeInteger(now) ||
      !Number.isSafeInteger(at) || at <= 0 || at > now || now > 8.64e15) return null;
  const windows = [];
  for (const [, id, seconds, label] of meters) {
    const limit = snapshot.limits?.[id];
    const remaining = limit?.remaining;
    if (!Number.isFinite(remaining) || remaining < 0 || remaining > 1) continue;
    const end = limit.resetMs;
    if (end === null) {
      if (remaining !== 1 || now >= at + seconds * 1000) continue;
    } else if (!Number.isSafeInteger(end) || end <= now || end > at + seconds * 1000 + 300_000) continue;
    windows.push({
      id, label: "Gemini models · " + label, durationSeconds: seconds,
      usedPercent: Math.round((1 - remaining) * 10_000) / 100,
      resetsAt: end === null ? null : new Date(end).toISOString(),
      group: "Gemini", groupBrand: null, groupRank: 0, used: null, limit: null, remaining: null,
    });
  }
  if (!windows.length) return null;
  return {
    id: "antigravity", name: "Antigravity", shortName: "AG", accent: "#94b9ff",
    source: "Antigravity CLI status line", sourceKind: "local_cache", state: "ready",
    updatedAt: new Date(at).toISOString(), windows, plan: null, balance: null, message: null,
    tokenUsage: null, tokenEstimates: [],
  };
}

async function previous(quotaPath) {
  try {
    const file = await lstat(quotaPath);
    if (file.isFile() && file.size <= 4096) return JSON.parse(await readFile(quotaPath, "utf8"));
  } catch { /* A new session can create or repair the snapshot. */ }
  return null;
}

async function capture(quotaPath) {
  const parts = [];
  let bytes = 0;
  for await (const part of process.stdin) {
    bytes += part.length;
    if (bytes > 256 * 1024) return;
    parts.push(part);
  }
  const data = snapshotFromStatus(JSON.parse(Buffer.concat(parts).toString("utf8")));
  if (!data) return;
  const last = await previous(quotaPath);
  // A repaint can occur several times per second. Changes are saved immediately.
  if (last?.version === 1 && last.capturedAt <= data.capturedAt &&
      data.capturedAt - last.capturedAt < 60_000 &&
      JSON.stringify(last.limits) === JSON.stringify(data.limits)) return;
  await mkdir(dirname(quotaPath), { recursive: true, mode: 0o700 });
  const temp = quotaPath + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temp, JSON.stringify(data), { flag: "wx", mode: 0o600 });
    await rename(temp, quotaPath);
  } finally {
    await rm(temp, { force: true });
  }
}

export async function captureStatusLine(path = defaultAgyQuotaPath()) {
  try { await capture(path); } catch { /* Never echo session data into the terminal. */ }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await captureStatusLine(process.argv[2]);
}
