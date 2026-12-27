import { freshSignalInput, publisherTime } from './evidence.mjs';

const DAY = 86_400_000;
export const MODEL_MAX_AGE = DAY / 2;
const WINDOW_DAYS = 90;
const OFFICIAL_SIGNAL_FLOOR = 70;
const OFFICIAL_SI_SCHEDULE_CONFIDENCE = 85;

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

function applyOfficialAnnouncements(best, raw, nowMs, events) {
  const announcements = new Map();
  for (const event of Array.isArray(events) ? events : []) {
    if (!event || event.conflict || event.observedAt != null || event.kind !== "full" || !event.scheduledAt) continue;
    const scheduledMs = publisherTime(event.scheduledAt);
    if (!Number.isFinite(scheduledMs) || scheduledMs <= nowMs || scheduledMs > nowMs + 2 * DAY) continue;
    const score = Number.isInteger(event.signalScore) && event.signalScore >= OFFICIAL_SIGNAL_FLOOR
      ? event.signalScore
      : (event.provider !== "codex" && Array.isArray(event.sources) && event.sources.includes("si")
        ? OFFICIAL_SI_SCHEDULE_CONFIDENCE : null);
    if (score == null || score > 100) continue;
    const hoursUntil = (scheduledMs - nowMs) / 3_600_000;
    const prev = announcements.get(event.provider);
    if (!prev || score > prev.score || (score === prev.score && scheduledMs < prev.scheduledMs)) {
      announcements.set(event.provider, {
        provider: event.provider,
        score,
        scheduledMs,
        within24h: hoursUntil <= 24,
        asOf: event.announcedAt,
      });
    }
  }

  // Fallback for a live, un-observed official Codex promise in "announced" mode
  // when upstream omitted a parseable deadline time.
  if (!announcements.has("codex")) {
    const outlook = raw?.odds?.reset_outlook;
    const signal = raw?.odds?.official_signal;
    const alert = raw?.odds?.latest_alert;
    const signalType = signal?.signal_type;
    const announcedMs = publisherTime(signal?.at);
    const alreadyObserved = (Array.isArray(events) ? events : []).some(
      (e) => e?.provider === "codex" && e.id === `codex:x:${signal?.tweet_id}` && e.observedAt != null,
    );
    if (outlook?.mode === "announced" && signal?.kind === "signal" &&
        (signalType === "dated_commitment" || signalType === "promise") &&
        !signal.corrected && !signal.retracted && !alert?.corrected && !alert?.retracted &&
        (alert?.state == null || alert.state === "active") &&
        freshSignalInput(raw?.odds?.updated_at, nowMs) &&
        Number.isFinite(announcedMs) && nowMs - announcedMs >= -5 * 60_000 && nowMs - announcedMs <= DAY &&
        !alreadyObserved) {
      const scoreVal = Number.isInteger(signal.score?.value) ? signal.score.value : 0;
      const floorVal = Number.isInteger(outlook.probabilities?.commitment_floor_percent)
        ? outlook.probabilities.commitment_floor_percent : 0;
      const score = Math.min(100, Math.max(scoreVal, floorVal));
      if (score >= OFFICIAL_SIGNAL_FLOOR) {
        const text = typeof signal.summary === "string" ? signal.summary : "";
        const within24h = /\b(?:today|tonight|tomorrow)\b/i.test(text);
        announcements.set("codex", {
          provider: "codex",
          score,
          scheduledMs: announcedMs + DAY,
          within24h,
          asOf: new Date(announcedMs).toISOString(),
        });
      }
    }
  }

  for (const [provider, ann] of announcements) {
    const base = best.get(provider);
    if (base) {
      const histP24 = base.p24;
      const histP48 = base.p48;
      const p24 = ann.within24h ? Math.max(histP24, ann.score) : histP24;
      const p48 = Math.max(histP48, ann.score, p24);
      best.set(provider, {
        ...base,
        p24,
        p48,
        lowConfidence: false,
        basis: "official_announcement",
        historicalP24: histP24,
        historicalP48: histP48,
      });
    } else if (Number.isFinite(publisherTime(ann.asOf))) {
      const p24 = ann.within24h ? ann.score : 0;
      const p48 = ann.score;
      best.set(provider, {
        provider,
        asOf: ann.asOf,
        p24,
        p48,
        scope: "full",
        source: provider === "codex" ? "codex" : "ai",
        lowConfidence: false,
        samples: null,
        basis: "official_announcement",
      });
    }
  }
}

export function buildForecasts(raw, nowMs, events = []) {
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
  applyOfficialAnnouncements(best, raw, nowMs, events);
  return Array.from(best.values());
}
