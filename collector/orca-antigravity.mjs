// Orca stores change points, not heartbeats. File mtime and later samples
// from other windows must never make an old quota look newly observed.
export function orcaAntigravity(data, now = Date.now()) {
  if (data?.version !== 1 || !data.series) return null;
  const windows = [];
  const times = [];
  // Named as the command line names the same two limits (providers/
  // antigravity.mjs): with Hybrid both readings take turns on one card, and
  // history and alerts follow a window by its id.
  for (const [key, id, minutes, label] of [
    ["gemini-5h", "gemini_5h", 300, "Gemini models · 5 hours"],
    ["gemini-weekly", "gemini_weekly", 10080, "Gemini models · Weekly"],
  ]) {
    const series = data.series["local|antigravity|default|" + key];
    if (series?.windowMinutes !== minutes || !Array.isArray(series.points)) continue;
    const point = series.points.at(-1);
    if (!Array.isArray(point)) continue;
    const [time, usedPercent, end] = point;
    if (!Number.isSafeInteger(time) || time <= 0 || time * 1000 > now ||
        !Number.isFinite(usedPercent) || usedPercent < 0 || usedPercent > 100 ||
        !Number.isSafeInteger(end) || end * 1000 <= now || end > time + minutes * 60 + 300) continue;
    times.push(time * 1000);
    windows.push({ id, label, durationSeconds: minutes * 60, usedPercent, group: "Gemini",
      groupBrand: null, groupRank: 0, resetsAt: new Date(end * 1000).toISOString(), used: null, limit: null, remaining: null });
  }
  if (!windows.length) return null;
  return { id: "antigravity", name: "Antigravity", shortName: "AG", accent: "#94b9ff",
    source: "Orca · Gemini", sourceKind: "local_cache", state: "ready", windows,
    updatedAt: new Date(Math.min(...times)).toISOString(), plan: null, balance: null, message: null };
}
