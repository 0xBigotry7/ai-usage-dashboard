import { publisherTime } from './evidence.mjs';

const DAY = 86_400_000;
export const MODEL_MAX_AGE = DAY / 2;
const WINDOW_DAYS = 90;

// These horizons start at the publisher's model run, never at the time the
// Worker rechecks the feed. Retire estimates halfway through the first horizon.
function freshTime(value, nowMs) {
  const time = publisherTime(value);
  if (time < nowMs - MODEL_MAX_AGE || time > nowMs + 5 * 60_000) return NaN;
  return time;
}

function estimate(provider, time, p24, p48, scope, source, samples, lowConfidence) {
  if (!Number.isFinite(time) || !Number.isFinite(p24) || !Number.isFinite(p48)
    || p24 < 0 || p48 > 1 || p24 > p48) return null;
  if (samples != null && (!Number.isSafeInteger(samples) || samples < 1)) return null;
  return {
    provider, asOf: new Date(time).toISOString(),
    p24: Math.round(100 * p24) || 0, p48: Math.round(100 * p48) || 0,
    scope, source, lowConfidence, samples: samples ?? null,
  };
}

function codexOutlook(odds, nowMs) {
  const joint = odds?.reset_outlook;
  if (joint?.scope !== "global_or_new_banked") return null;
  // Only the joint cadence model. Signal scores and commitment floors are
  // announcement indicators, and are not calibrated probabilities.
  const model = joint.probabilities;
  return estimate(
    "codex", freshTime(joint.updated_at, nowMs),
    model?.raw_24h, model?.raw_48h, "full_or_banked", "codex",
    joint.pace?.sample, true,
  );
}

// AI Resets (https://airesets.dev/forecast/, CC BY 4.0). Scope follows
// the documented model for each provider. Ignore new models until verified.
function aiForecast(row, nowMs) {
  if (!["codex", "claude", "grok"].includes(row?.provider)) return null;
  const samples = row.sampleSize ?? row.weibull?.n;
  const lowConfidence = !["Medium", "High"].includes(row.confidence)
    || !(Number.isFinite(row.backtest?.edge) && row.backtest.edge > 0) || !(samples >= 10);
  return estimate(
    row.provider, freshTime(row.asOf, nowMs), row.p24, row.p48,
    row.provider === "claude" ? "full_or_banked" : "full",
    "ai", samples, lowConfidence,
  );
}

function antigravityHistory(ai, nowMs) {
  const time = freshTime(ai?.checkedAt, nowMs);
  if (!Number.isFinite(time) || !Array.isArray(ai.items)) return null;

  // Use completed UTC days. Require an older verified observation to avoid
  // treating a truncated feed as 90 days of continuous observations.
  const end = Math.floor(time / DAY);
  const start = end - WINDOW_DAYS;
  const days = new Set();
  let hasCoverage = false;
  for (const row of ai.items.slice(0, 10_000)) {
    if (row?.provider !== "gemini" || row.kind !== "hard-reset" || row.evidence !== "verified") continue;
    if (![row.id, row.headline, row.body].some(x => typeof x === "string" && /\bantigravity\b/i.test(x))) continue;
    const day = Math.floor(publisherTime(row.publishedAt) / DAY);
    if (day < start) hasCoverage = true;
    if (day >= start && day < end) days.add(day);
  }
  if (!hasCoverage || days.size < 3) return null;

  // Empirical proportion of adjacent two-day windows containing at least one
  // reset. This preserves clustering without assuming independent days.
  let pairs = 0;
  for (let day = start; day < end - 1; day++) {
    if (days.has(day) || days.has(day + 1)) pairs++;
  }
  return estimate(
    "gemini", time, days.size / WINDOW_DAYS, pairs / (WINDOW_DAYS - 1),
    "full", "history", days.size, true,
  );
}

export function buildForecasts(raw, nowMs) {
  if (!Number.isFinite(nowMs)) return [];
  const best = new Map();
  function consider(item) {
    if (!item) return;
    const previous = best.get(item.provider);
    if (!previous || item.asOf > previous.asOf) best.set(item.provider, item);
  }
  consider(codexOutlook(raw?.odds, nowMs));
  if (Array.isArray(raw?.forecast?.forecasts)) {
    for (const row of raw.forecast.forecasts.slice(0, 512)) consider(aiForecast(row, nowMs));
  }
  consider(antigravityHistory(raw?.ai, nowMs));
  return Array.from(best.values());
}
