// A change in *this account's* quota, not evidence of a service-wide reset.
// The observation time is the first reading showing the recovery. Nothing
// here triggers collection, stores another copy of history or contacts a feed.
import { splitAccountId } from "./accounts.mjs";
import { MAX_ISO_MS, MAX_MONTH, quotaTimestamp } from "./billing-cycle.mjs";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const CLOCK_DRIFT = 5 * MINUTE;
const MAX_GAP = 12 * HOUR;
const REPLAY_GAP = 30 * MINUTE;

// Kimi releases usage in batches. OpenCode Go exposes a "rolling" meter.
// Neither short meter is reliable evidence of an exceptional reset, or of
// whose account a reading is.
export const ROLLING_SHORT_LIMITS = new Set(["kimi", "opencode-go"]);

function valid(point, duration) {
  return Number.isFinite(point.used) && point.used >= 0 && point.used <= 100 &&
    (point.limit == null || (Number.isFinite(point.limit) && point.limit > 0)) &&
    point.reset > point.time && point.reset <= point.time + duration + CLOCK_DRIFT;
}

const sameDeadline = (a, b) => Math.abs(a.reset - b.reset) <= CLOCK_DRIFT;
// Ignore binary rounding noise at the 5 and 3 percentage-point thresholds.
const gained = (before, after, points) => before.used - after.used >= points - 1e-10;

// Before the first use of a new cycle Codex can return "now + 7 days"
// on each reading. The moving deadline isn't an additional reset.
function waitingForFirstUse(point, duration) {
  return duration <= 7 * DAY && point.used === 0 &&
    Math.abs(point.reset - point.time - duration) <= CLOCK_DRIFT;
}

function contradictedEarlier(rows, index, duration, early) {
  const after = rows[index];
  // Reject both legs of an A/B/A/B oscillation. A same-deadline refill
  // needs a closer match: a single spike between identical readings.
  for (let i = index - 2; i >= 0; i--) {
    const prior = rows[i];
    if (after.time - prior.time > (early ? DAY : REPLAY_GAP)) break;
    if (valid(prior, duration) && prior.limit === after.limit && sameDeadline(prior, after) &&
        (early || prior.used === after.used)) return true;
    if (!early) break;
  }
  return false;
}

function recovery(rows, index, duration) {
  const before = rows[index - 1];
  const after = rows[index];
  if (!valid(before, duration) || !valid(after, duration) ||
      after.time <= before.time || after.time - before.time > Math.min(MAX_GAP, duration / 2) ||
      before.reset - after.time <= HOUR || before.limit !== after.limit ||
      after.used > 5 || !gained(before, after, 5)) return null;

  // Ignore a countdown correction, an earlier deadline or a regular renewal.
  // Claude can give quota back while leaving the original deadline in place.
  const shift = after.reset - before.reset;
  const early = shift >= HOUR;
  if ((!early && !sameDeadline(before, after)) || contradictedEarlier(rows, index, duration, early)) return null;

  // Require a second, independent observation of the new state, before the
  // original deadline. A source alternating between two schedules can look
  // like a reset every few minutes. Discard it if the old one comes back.
  let confirmed = false;
  let flat = true;
  let reference = after;
  for (let i = index + 1; i < rows.length; i++) {
    const next = rows[i];
    const lag = next.time - after.time;
    if (lag > DAY || next.time >= before.reset) break;
    const comparable = valid(next, duration) && next.limit === after.limit;
    if (comparable && sameDeadline(next, before) &&
        (early || (flat && lag <= REPLAY_GAP && next.used === before.used))) return null;
    if (next.used !== after.used) flat = false;
    if (confirmed) continue;
    // First use can anchor a moving deadline anywhere between the two
    // observations. A nonzero reading can no longer keep moving it.
    const started = early && waitingForFirstUse(reference, duration) &&
      (waitingForFirstUse(next, duration) ||
        (next.used > 0 && next.reset - duration >= reference.time - CLOCK_DRIFT));
    if (lag <= 0 || lag > 6 * HOUR || !comparable ||
        (!started && !sameDeadline(next, reference)) || !gained(before, next, 3)) return null;
    if (started) reference = next;
    if (lag >= 2 * MINUTE) confirmed = true;
  }
  if (!confirmed) return null;
  return early ? "early" : "refill";
}

function windowDurations(provider, recentWeekly) {
  const durations = new Map();
  const { base } = splitAccountId(provider.id);
  const rolling = ROLLING_SHORT_LIMITS.has(base);
  for (const window of Array.isArray(provider.windows) ? provider.windows : []) {
    if (typeof window?.id !== "string" || !window.id || window.id === "balance") continue;
    if (rolling && (window.id === "five_hour" || window.durationSeconds === 18_000)) continue;
    const weeklyId = window.id === "weekly" || window.id.endsWith("_weekly");
    const duration = window.id === "monthly" ? MAX_MONTH :
      weeklyId && window.durationSeconds == null ? 7 * DAY :
      typeof window.durationSeconds === "number" ? window.durationSeconds * 1000 : NaN;
    if (recentWeekly && duration !== 7 * DAY) continue;
    if (Number.isFinite(duration) && duration > 0) durations.set(window.id, duration);
  }
  // A short window can disappear between sessions. Keep that history while
  // the account is connected, without reviving retired weekly or model pools.
  if (!recentWeekly && !rolling && durations.size) {
    if (!durations.has("five_hour")) durations.set("five_hour", 5 * HOUR);
    if (base === "antigravity") {
      if (!durations.has("ag_gemini_5h")) durations.set("ag_gemini_5h", 5 * HOUR);
      if (!durations.has("gemini_5h")) durations.set("gemini_5h", 5 * HOUR);
    }
  }
  return durations;
}

const iso = (time) => new Date(time).toISOString();
const queries = new WeakMap();

function historyQuery(database) {
  let query = queries.get(database);
  if (!query) {
    // The unique (provider_id, window_id, capture_bucket) index separates
    // accounts, keeps readings ordered and gives just one reading per bucket.
    query = database.prepare(`
      SELECT captured_at, used_percent, resets_at, limit_value FROM usage_history
      WHERE provider_id = ? AND window_id = ? AND capture_bucket BETWEEN ? AND ?
        AND captured_at BETWEEN ? AND ?
      ORDER BY capture_bucket
    `);
    queries.set(database, query);
  }
  return query;
}

export function localResetEvents(history, providers, now = new Date(), options = {}) {
  const events = [];
  const end = now instanceof Date
    ? now.getTime()
    : typeof now === "number"
      ? now
      : typeof now === "string"
        ? quotaTimestamp(now)
        : NaN;
  if (!history?.database || !Array.isArray(providers) ||
      !Number.isFinite(end) || end <= 31 * DAY || end > MAX_ISO_MS) return { events };
  const recentWeekly = options?.recentWeekly === true;
  const start = end - (recentWeekly ? 1 : 30) * DAY;
  // One earlier day is needed for the first candidate's oscillation check.
  // Restrict the bucket index as well as the exact wall-clock interval.
  const from = start - DAY;
  const range = [Math.floor(from / 300_000), Math.floor(end / 300_000), iso(from), iso(end)];
  const query = historyQuery(history.database);
  const seen = new Set();
  for (const provider of providers) {
    if (typeof provider?.id !== "string" || !provider.id || seen.has(provider.id) || provider.state !== "ready" ||
        provider.historyOnly || provider.stale || provider.isStale ||
        provider.sourceKind === "manual" || provider.billing === "prepaid") continue;
    const durations = windowDurations(provider, recentWeekly);
    if (!durations.size) continue;
    seen.add(provider.id);
    for (const [windowId, duration] of durations) {
      const rows = query.all(provider.id, windowId, ...range).map(row => ({
        time: quotaTimestamp(row.captured_at),
        used: row.used_percent,
        reset: quotaTimestamp(row.resets_at),
        limit: row.limit_value,
      }));
      let lastReset = null;
      for (let i = 1; i < rows.length - 1; i++) {
        const before = rows[i - 1];
        const after = rows[i];
        // A second refill on the same deadline needs a separate day of
        // use, with intermediate spending independently observed.
        if (lastReset && sameDeadline(after, lastReset)) {
          const prior = rows[i - 2];
          if (after.time - lastReset.time < DAY || !prior || !valid(prior, duration) ||
              !sameDeadline(prior, before) || prior.limit !== before.limit ||
              prior.time <= lastReset.time || prior.used <= lastReset.used || prior.used > before.used) continue;
        }
        const kind = recovery(rows, i, duration);
        if (!kind) continue;
        lastReset = after;
        if (after.time < start) continue;
        events.push({
          providerId: provider.id, windowId, kind,
          observedAt: iso(after.time), previousResetAt: iso(before.reset), nextResetAt: iso(after.reset),
          beforeRemaining: Math.round(100 - before.used), afterRemaining: Math.round(100 - after.used),
        });
      }
    }
  }
  events.sort((a, b) => b.observedAt.localeCompare(a.observedAt));
  return { events };
}
