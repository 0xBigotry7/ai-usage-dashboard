import { lstat, mkdir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { nameRules, partMark, publicName, reportModel } from "./league/stats.mjs";
import { digest, logCache, safeLabel } from "./log-cache.mjs";

// Saved counts say which public name a model has that counts as "other". A log
// with an unknown one is read again once an app with more names finds it.
const names = digest(nameRules);
function savedModel(raw) {
  const model = reportModel(raw), name = model === "other" ? publicName(raw) : null;
  return name ? partMark + name : model;
}

function serialize(key, entry, countsOnly = false) {
  const { result } = entry;
  if (!countsOnly && (!safeLabel(result.model) || !result.records.every(r => safeLabel(r.model)) ||
      !result.quotaReadings.every(r => safeLabel(r.planType)))) return null;
  const parent = result.parentRolloutId ? digest(result.parentRolloutId) : null;
  return JSON.stringify({ key, parent, entry, ...(countsOnly ? { names } : {}) }, (field, value) =>
    countsOnly && field === "quotaReadings" ? [] :
    countsOnly && field === "rateLimitWindow" ? undefined :
    countsOnly && field === "model" ? savedModel(value) :
    field === "sessionId" || field === "rolloutId" || field === "parentRolloutId" ? undefined : value);
}

function validResult(result) {
  return Number.isSafeInteger(result?.lostRecords) && result.lostRecords >= 0 &&
    safeLabel(result.model) && Array.isArray(result.records) &&
    result.records.every(row => Number.isFinite(row?.timestamp) &&
      Number.isFinite(row.totalTokens) && safeLabel(row.model)) &&
    Array.isArray(result.quotaReadings) && result.quotaReadings.every(reading =>
      Number.isFinite(reading?.timestamp) && safeLabel(reading.planType) &&
      Array.isArray(reading.windows) && reading.windows.length > 0 &&
      reading.windows.every(w => Number.isFinite(w?.usedPercent) &&
        w.usedPercent >= 0 && w.usedPercent <= 100 && Number.isFinite(w.resetsAtMs) &&
        Number.isFinite(w.windowSeconds)));
}

export function codexLogCache(env, codexHome, rollouts, { readOnly = false, month = false, board = false } = {}) {
  let parents;
  function lookupParent(hash) {
    parents ??= new Map([...rollouts.keys()].map(id => [digest(id), id]));
    return parents.get(hash);
  }
  function restore(data, sessionId, rolloutId) {
    const parentRolloutId = data.parent ? lookupParent(data.parent) : null;
    if (data.parent && !parentRolloutId) return null;
    const { result } = data.entry;
    if (!validResult(result)) return null;
    if ((board || month) && data.names !== names && [result, ...result.records].some(row => row.model === "other")) return null;
    result.rolloutId = rolloutId;
    result.parentRolloutId = parentRolloutId;
    for (const row of result.records) {
      row.sessionId = sessionId;
      row.rolloutId = rolloutId;
      row.parentRolloutId = row.inheritedCounter ? parentRolloutId : null;
    }
    return data.entry;
  }
  const namespace = board ? "codex-board-v1" : month ? "codex-month-v1" : "codex-v1";
  return logCache(env, codexHome, namespace, {
    readOnly, restore, serialize: (key, entry) => serialize(key, entry, month || board),
  });
}

// Retained BurnBoard counts follow the local history directory, even when
// the dashboard caches use a custom location. logCache checks the directory
// tree starting at league-history. Check its parent before opening it too.
let savedBoard = new WeakMap();
export async function boardCodexLogCache(env, codexHome, rollouts, create = true) {
  if (!env.HOME || !isAbsolute(env.HOME)) return null;
  const hub = join(env.HOME, ".usage-hub");
  try {
    if (create) await mkdir(hub, { mode: 0o700 }).catch(error => {
      if (error.code !== "EEXIST") throw error;
    });
    const info = await lstat(hub);
    if (!info.isDirectory() || (info.mode & 0o022) ||
        (typeof process.getuid === "function" && info.uid !== process.getuid())) return null;
  } catch { return null; }
  const cache = codexLogCache({ USAGE_HUB_DATA_DIR: join(hub, "league-history") },
    codexHome, rollouts, { board: true });
  return {
    async load(name, rolloutId) {
      const entry = await cache.load(name, rolloutId);
      if (entry) {
        entry.reportOnly = true;
        savedBoard.set(entry, hub);
      }
      return entry;
    },
    async save(name, entry) {
      if (savedBoard.get(entry) === hub) return;
      await cache.save(name, entry);
      savedBoard.set(entry, hub);
    },
    prune: cache.prune,
  };
}

export async function clearBoardCodexCache(env) {
  if (!env.HOME) return;
  const profile = env.CODEX_HOME?.trim() || join(env.HOME, ".codex");
  const cache = await boardCodexLogCache(env, profile, new Map(), false);
  await cache?.prune([]);
  // A later opted-in read might still find these entries in memory.
  savedBoard = new WeakMap();
}
