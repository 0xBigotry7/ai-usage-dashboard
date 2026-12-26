import { splitAccountId } from "./accounts.mjs";

// Monthly meters do not all follow the same calendar. A reset alone is an
// end point, never a reason to assume that the cycle started a month ago.
const DAY = 86_400_000;
const OFFSET_ALLOWANCE = 2 * 3_600_000;
export const MAX_MONTH = 31 * DAY + OFFSET_ALLOWANCE;
export const MAX_ISO_MS = Date.UTC(9999, 11, 31, 23, 59, 59, 999);
const UTC_MONTHS = new Set(["github-copilot", "openrouter"]);
const SUBSCRIPTIONS = new Set(["kimi", "opencode-go"]);

export function quotaTimestamp(value) {
  if (Number.isFinite(value)) {
    if (value <= 0) return NaN;
    const ms = value < 10_000_000_000 ? value * 1000 : value;
    return ms > 0 && ms <= MAX_ISO_MS ? ms : NaN;
  }
  // Do not turn a date-only label or a zone-less local time into an instant.
  if (typeof value !== "string" ||
      !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i.test(value)) return NaN;
  const [year, month, day] = value.slice(0, 10).split("-").map(Number);
  if (year < 1970 || month < 1 || month > 12 || day < 1 || day > new Date(Date.UTC(year, month, 0)).getUTCDate()) return NaN;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed > 0 && parsed <= MAX_ISO_MS ? parsed : NaN;
}

function cycle(start, end, at, source) {
  const duration = end - start;
  // A change in UTC offset can add or remove an hour.
  if (!(Number.isFinite(start) && start <= at && at < end &&
    duration >= 28 * DAY - OFFSET_ALLOWANCE && duration <= MAX_MONTH)) return null;
  return {
    cycleStartAt: new Date(start).toISOString(),
    cycleSource: source,
    durationSeconds: duration / 1000,
  };
}

// Accept an explicit start only on the monthly meter itself. The date an
// account was created or an annual subscription renewed is not a meter start.
export function providerMonth(start, end, updatedAt) {
  return cycle(quotaTimestamp(start), quotaTimestamp(end), quotaTimestamp(updatedAt), "provider");
}

// The ordinary history retains 31 days. Save the pair of reset instants
// once, so the previous reading can age out even in a 31-day cycle. Keep
// only the current cycle per full account + meter, never a usage amount.
const stores = new WeakMap();
function cycleStore(database, now) {
  if (!database) return null;
  try {
    let store = stores.get(database);
    if (!store) {
      database.exec(`CREATE TABLE IF NOT EXISTS monthly_cycles (
        provider_id TEXT NOT NULL, window_id TEXT NOT NULL,
        starts_at INTEGER, ends_at INTEGER NOT NULL,
        PRIMARY KEY(provider_id, window_id)
      )`);
      store = {
        expire: database.prepare("DELETE FROM monthly_cycles WHERE ends_at <= ?"),
        get: database.prepare("SELECT starts_at, ends_at FROM monthly_cycles WHERE provider_id=? AND window_id=?"),
        save: database.prepare("INSERT OR REPLACE INTO monthly_cycles VALUES (?, ?, ?, ?)"),
        // Old snapshots may spell the same instant with another UTC offset
        // or omit the fractional part. Compare instants, not their text.
        last: database.prepare(`
          SELECT captured_at, resets_at, limit_value FROM usage_history
          WHERE provider_id=? AND window_id=? AND captured_at<=?
            AND resets_at IS NOT NULL AND julianday(resets_at) IS NOT NULL
            AND julianday(resets_at) IS NOT julianday(?)
          ORDER BY capture_bucket DESC LIMIT 1`),
        first: database.prepare(`
          SELECT captured_at FROM usage_history
          WHERE provider_id=? AND window_id=? AND captured_at<=? AND julianday(resets_at)=julianday(?)
          ORDER BY capture_bucket ASC LIMIT 1`),
      };
      stores.set(database, store);
    }
    store.expire.run(now);
    return store;
  } catch {
    // A read-only, missing or damaged history must never block a live card.
    return null;
  }
}

function subscriptionMonth(store, id, window, end, at) {
  const declared = quotaTimestamp(window.cycleStartAt);
  const supplied = cycle(declared, end, at, window.cycleSource === "history" ? "history" : "provider");
  if (!store) return supplied;
  try {
    const saved = store.get.get(id, window.id);
    if (supplied) {
      // A verified pair can replace a previous unknown or inferred start.
      // If the provider later omits it, the next reading cites history.
      if (saved?.ends_at !== end || saved.starts_at !== declared) store.save.run(id, window.id, declared, end);
      return supplied;
    }
    if (saved?.ends_at === end) {
      return cycle(saved.starts_at, end, at, "history");
    }
    const args = [id, window.id, new Date(at).toISOString(), new Date(end).toISOString()];
    const prior = store.last.get(...args);
    const start = quotaTimestamp(prior?.resets_at);
    const last = quotaTimestamp(prior?.captured_at);
    const first = quotaTimestamp(store.first.get(...args)?.captured_at) || at;
    // Require observations bracketing the expected change. A reset that
    // changed early, a long offline gap, or a missing reading is ambiguous.
    const adjacent = last < start && start <= first && first - last <= DAY &&
      prior.limit_value === (window.limit ?? null);
    const result = adjacent ? cycle(start, end, at, "history") : null;
    store.save.run(id, window.id, result ? start : null, end);
    return result;
  } catch {
    return supplied;
  }
}

export function withBillingCycles(providers, history, now = new Date()) {
  if (!Array.isArray(providers)) return [];
  const time = now instanceof Date ? now.getTime() : NaN;
  if (!Number.isFinite(time) || time <= 0 || time > MAX_ISO_MS) return providers;
  const store = cycleStore(history?.database, time);
  return providers.map((provider) => {
    if (provider?.state !== "ready" || typeof provider.id !== "string" ||
        provider.historyOnly || provider.stale || provider.isStale ||
        !Array.isArray(provider.windows)) return provider;
    const { base } = splitAccountId(provider.id);
    if (!UTC_MONTHS.has(base) && !SUBSCRIPTIONS.has(base)) return provider;
    const at = quotaTimestamp(provider.updatedAt);
    if (!(at <= time)) return provider;
    const windows = provider.windows.map((window) => {
      if (window?.id !== "monthly") return window;
      const end = quotaTimestamp(window.resetsAt);
      if (!(time < end && end - at <= MAX_MONTH)) return window;
      let measured;
      if (UTC_MONTHS.has(base)) {
        const date = new Date(at);
        const year = date.getUTCFullYear(), month = date.getUTCMonth();
        if (end === Date.UTC(year, month + 1, 1)) {
          measured = cycle(Date.UTC(year, month, 1), end, at, "calendar");
        }
      } else {
        measured = subscriptionMonth(store, provider.id, window, end, at);
      }
      return measured ? { ...window, ...measured } : window;
    });
    return { ...provider, windows };
  });
}
