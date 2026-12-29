import { reportModel } from "./league/stats.mjs";
import { digest, logCache, safeLabel } from "./log-cache.mjs";

function serialize(key, entry, countsOnly = false) {
  const { result } = entry;
  if (!countsOnly && (!safeLabel(result.model) || !result.records.every(r => safeLabel(r.model)) ||
      !result.quotaReadings.every(r => safeLabel(r.planType)))) return null;
  const parent = result.parentRolloutId ? digest(result.parentRolloutId) : null;
  return JSON.stringify({ key, parent, entry }, (field, value) =>
    countsOnly && field === "quotaReadings" ? [] :
    countsOnly && field === "rateLimitWindow" ? undefined :
    countsOnly && field === "model" ? reportModel(value) :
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

export function codexLogCache(env, codexHome, rollouts, { readOnly = false, month = false } = {}) {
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
    result.rolloutId = rolloutId;
    result.parentRolloutId = parentRolloutId;
    for (const row of result.records) {
      row.sessionId = sessionId;
      row.rolloutId = rolloutId;
      row.parentRolloutId = row.inheritedCounter ? parentRolloutId : null;
    }
    return data.entry;
  }
  return logCache(env, codexHome, month ? "codex-month-v1" : "codex-v1", {
    readOnly, restore, serialize: (key, entry) => serialize(key, entry, month),
  });
}
