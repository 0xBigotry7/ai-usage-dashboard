import { chmodSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MAX_ISO_MS, quotaTimestamp } from "./billing-cycle.mjs";

const DEFAULT_DB_PATH = join(homedir(), ".usage-hub", "usage.db");

// A prepaid balance is stored beside the quota windows under this window id,
// with the amount in remaining_value.
const BALANCE_WINDOW_ID = "balance";
const DAY_SECONDS = 86_400;
const HISTORY_MS = 31 * DAY_SECONDS * 1000;
const finiteOrNull = value => Number.isFinite(value) ? value : null;
const validPercent = value =>
  Number.isFinite(value) && value >= 0 && value <= 100 ? (value === 0 ? 0 : value) : null;
const balanceUnit = value => typeof value === "string" && value.trim() ? value.trim() : null;

function roundTo(value, decimals) {
  const factor = 10 ** decimals;
  const scaled = value * factor;
  if (!Number.isFinite(scaled)) return Math.round(value);
  return Math.round(scaled) / factor;
}

function tightenDatabasePermissions(dbPath) {
  if (process.platform === "win32" || dbPath === ":memory:") return;
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      chmodSync(`${dbPath}${suffix}`, 0o600);
    } catch {
      // File may not exist yet (e.g. -wal/-shm before writes) or filesystem may not support chmod.
    }
  }
}

export class HistoryStore {
  constructor(path = process.env.USAGE_HUB_DB?.trim() || DEFAULT_DB_PATH) {
    const dbPath = (typeof path === "string" && path.trim()) || DEFAULT_DB_PATH;
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
    }
    this.closed = false;
    this.database = new DatabaseSync(dbPath);
    tightenDatabasePermissions(dbPath);
    try {
      // First, so that it covers the statements below: another process that
      // holds the file for a moment (a backup, a second collector on its way
      // out) is waited for instead of costing the reading, or at startup the
      // whole run's history.
      this.database.exec("PRAGMA busy_timeout = 1000");
      // NORMAL: with a write-ahead log, a power cut can cost the last few
      // readings but never the database, and each save is one disk sync less.
      this.database.exec(`
        PRAGMA foreign_keys = ON;
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        CREATE TABLE IF NOT EXISTS usage_history (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          provider_id TEXT NOT NULL,
          window_id TEXT NOT NULL,
          used_percent REAL,
          used_value REAL,
          limit_value REAL,
          remaining_value REAL,
          resets_at TEXT,
          captured_at TEXT NOT NULL,
          capture_bucket INTEGER NOT NULL,
          UNIQUE(provider_id, window_id, capture_bucket)
        );
        CREATE INDEX IF NOT EXISTS usage_history_time_idx
          ON usage_history(captured_at);
        -- Keep the old table and its insert format usable on rollback. Older
        -- balances have no verifiable currency and form a separate baseline.
        CREATE TABLE IF NOT EXISTS balance_units (
          history_id INTEGER PRIMARY KEY REFERENCES usage_history(id) ON DELETE CASCADE,
          captured_at TEXT NOT NULL,
          unit TEXT
        );
      `);
      // WAL mode may just have created -wal and -shm siblings; restrict them too.
      tightenDatabasePermissions(dbPath);
      // The collector looks every minute and a row covers five, so most saves
      // repeat what is stored. Those write nothing: replacing each row every
      // minute came to hundreds of megabytes of disk writes a day.
      this.insert = this.database.prepare(`
        INSERT INTO usage_history (
          provider_id, window_id, used_percent, used_value, limit_value,
          remaining_value, resets_at, captured_at, capture_bucket
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(provider_id, window_id, capture_bucket) DO UPDATE SET
          used_percent = excluded.used_percent,
          used_value = excluded.used_value,
          limit_value = excluded.limit_value,
          remaining_value = excluded.remaining_value,
          resets_at = excluded.resets_at,
          captured_at = excluded.captured_at
        WHERE excluded.captured_at >= captured_at AND (
          used_percent IS NOT excluded.used_percent
          OR used_value IS NOT excluded.used_value
          OR limit_value IS NOT excluded.limit_value
          OR remaining_value IS NOT excluded.remaining_value
          OR resets_at IS NOT excluded.resets_at
          OR (excluded.window_id = '${BALANCE_WINDOW_ID}' AND (
            SELECT unit FROM balance_units
            WHERE history_id = usage_history.id AND captured_at = usage_history.captured_at
          ) IS NOT ?)
        )
        RETURNING id
      `);
      this.saveUnit = this.database.prepare(`
        INSERT OR REPLACE INTO balance_units (history_id, captured_at, unit) VALUES (?, ?, ?)
      `);
      this.query = this.database.prepare(`
        SELECT
          provider_id AS providerId,
          window_id AS windowId,
          used_percent AS usedPercent,
          captured_at AS capturedAt
        FROM usage_history
        WHERE captured_at BETWEEN ? AND ? AND window_id != '${BALANCE_WINDOW_ID}'
        ORDER BY captured_at ASC
      `);
      this.balanceQuery = this.database.prepare(`
        SELECT
          remaining_value AS balance,
          h.captured_at AS capturedAt, u.unit
        FROM usage_history AS h LEFT JOIN balance_units AS u
          ON u.history_id = h.id AND u.captured_at = h.captured_at
        WHERE provider_id = ?
          AND window_id = '${BALANCE_WINDOW_ID}'
          AND remaining_value IS NOT NULL
          AND h.captured_at BETWEEN ? AND ?
        ORDER BY h.captured_at ASC
      `);
      this.prune = this.database.prepare(`
        DELETE FROM usage_history WHERE captured_at < ?
      `);
    } catch (error) {
      try {
        this.closed = true;
        this.database.close();
      } catch {
        // Ignore secondary close error on a failed database open.
      }
      throw error;
    }
  }

  // One transaction: every row of a round is stored with a single disk sync,
  // or none is. IMMEDIATE acquires the write lock upfront so SQLite honors
  // busy_timeout under concurrent WAL writers instead of failing on upgrade.
  save(providers, capturedAt = new Date()) {
    if (!Array.isArray(providers)) return;
    this.database.exec("BEGIN IMMEDIATE");
    try {
      this.saveRows(providers, capturedAt);
      this.database.exec("COMMIT");
    } catch (error) {
      try {
        this.database.exec("ROLLBACK");
      } catch {
        // SQLite may have already rolled back on disk-full or I/O errors.
      }
      throw error;
    }
  }

  saveRows(providers, capturedAt) {
    const rawTime = capturedAt instanceof Date ? capturedAt.getTime() : NaN;
    const end = Number.isFinite(rawTime) && rawTime >= HISTORY_MS && rawTime <= MAX_ISO_MS
      ? rawTime
      : Date.now();
    // Prune and admit samples against the same clock. Re-reading an old
    // cache must not put a just-pruned row back in the database.
    const start = end - HISTORY_MS;
    this.prune.run(new Date(start).toISOString());
    for (const provider of providers) {
      if (provider?.state !== "ready" || provider.historyOnly || provider.stale || provider.isStale ||
          typeof provider.id !== "string" || !provider.id) continue;
      const observed = quotaTimestamp(provider.updatedAt);
      // A cached reading without its own time must not acquire a new one
      // at each poll and thereby confirm an apparent recovery.
      const cached = ["remote_snapshot", "local_cache", "session_log", "status_line"].includes(provider.sourceKind);
      if (cached && !(observed <= end)) continue;
      const providerTime = observed <= end ? observed : end;
      for (const window of Array.isArray(provider.windows) ? provider.windows : []) {
        if (typeof window?.id !== "string" || !window.id || window.id === BALANCE_WINDOW_ID) continue;
        const time = window.updatedAt == null ? providerTime : quotaTimestamp(window.updatedAt);
        if (!(start <= time && time <= end)) continue;
        const reset = quotaTimestamp(window.resetsAt);
        this.insert.run(
          provider.id,
          window.id,
          validPercent(window.usedPercent),
          finiteOrNull(window.used),
          finiteOrNull(window.limit),
          finiteOrNull(window.remaining),
          Number.isFinite(reset) ? new Date(reset).toISOString() : null,
          new Date(time).toISOString(),
          Math.floor(time / 300_000),
          null,
        );
      }
      const balance = provider.balance?.value;
      if (provider.billing === "prepaid" && providerTime >= start && Number.isFinite(balance)) {
        const unit = balanceUnit(provider.balance.unit);
        const capturedIso = new Date(providerTime).toISOString();
        const saved = this.insert.get(
          provider.id,
          BALANCE_WINDOW_ID,
          null,
          null,
          null,
          balance,
          null,
          capturedIso,
          Math.floor(providerTime / 300_000),
          unit,
        );
        if (saved) this.saveUnit.run(saved.id, capturedIso, unit);
      }
    }
  }

  // `since` is for a client that holds the period already and wants what came
  // after its newest point: the web page asks every minute, and a week of
  // readings is megabytes.
  recent(hours = 168, since = null) {
    const rawHours = Number(hours);
    const boundedHours = rawHours === Infinity
      ? 24 * 31
      : Number.isFinite(rawHours) && rawHours > 0
        ? Math.max(1, Math.min(24 * 31, rawHours))
        : 168;
    const now = Date.now();
    const periodStart = now - boundedHours * 3600_000;
    const asked = Date.parse(since ?? "");
    // A future cursor (including 6-digit years that sort before "20xx" in ASCII)
    // has no readings yet and must never widen the scan window.
    if (Number.isFinite(asked) && asked > now) return [];
    const from = asked > periodStart ? asked : periodStart;
    return this.query.all(new Date(from).toISOString(), new Date(now).toISOString());
  }

  // What a prepaid balance lost over the last `days`: the sum of every drop
  // between consecutive readings. A rise is a top-up, not negative spend, so
  // it is left out. Null until two readings exist.
  balanceSpend(providerId, days = 7, now = new Date(), expectedUnit = undefined) {
    if (typeof providerId !== "string" || !providerId) return null;
    const end = now instanceof Date
      ? now
      : now == null || now === ""
        ? new Date()
        : new Date(now);
    const untilMs = end.getTime();
    const until = Number.isFinite(untilMs) && untilMs >= 31 * DAY_SECONDS * 1000 && untilMs <= MAX_ISO_MS
      ? end
      : new Date();
    const rawDays = Number(days);
    const boundedDays = rawDays === Infinity
      ? 31
      : Number.isFinite(rawDays) && rawDays > 0
        ? Math.max(1, Math.min(31, rawDays))
        : 7;
    const from = new Date(until.getTime() - boundedDays * DAY_SECONDS * 1000);
    const rows = this.balanceQuery.all(
      providerId,
      from.toISOString(),
      until.toISOString(),
    );
    if (rows.length < 2) return null;
    // DeepSeek can switch from a depleted CNY balance to a USD one. A
    // difference across currencies says nothing about spend in either.
    const unit = rows.at(-1).unit;
    if (expectedUnit !== undefined && unit !== balanceUnit(expectedUnit)) return null;
    let first = rows.length - 1;
    while (first > 0 && rows[first - 1].unit === unit) first--;
    if (first === rows.length - 1) return null;
    let amount = 0;
    for (let index = first + 1; index < rows.length; index += 1) {
      const previous = rows[index - 1].balance;
      const current = rows[index].balance;
      if (!Number.isFinite(previous) || !Number.isFinite(current)) continue;
      const drop = previous - current;
      if (drop > 0) amount += drop;
    }
    const since = rows[first].capturedAt;
    const last = rows[rows.length - 1].capturedAt;
    const periodSeconds = (Date.parse(last) - Date.parse(since)) / 1000;
    if (!Number.isFinite(periodSeconds) || periodSeconds <= 0) return null;
    return {
      // Subtracting decimal amounts leaves binary noise (0.1299999…).
      amount: roundTo(amount, 6),
      since,
      periodSeconds,
    };
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.database.close();
  }
}

const NOOP_HISTORY_STORE = {
  save() {},
  recent() {
    return [];
  },
  balanceSpend() {
    return null;
  },
  close() {},
};

// Returns a working HistoryStore, or a no-op stub when the local database
// cannot be opened (for example a corrupt ~/.usage-hub/usage.db), so the
// collector keeps serving live quota data without local history.
export function createHistoryStore(path) {
  try {
    return new HistoryStore(path);
  } catch (error) {
    console.warn(
      `Usage history store unavailable (${error?.message || error}); ` +
        `continuing without local history.`,
    );
    return NOOP_HISTORY_STORE;
  }
}

// Burn rate and runway from a balance-history summary. Both are projections,
// so they stay empty until the readings span a full day: a few minutes of
// spend says nothing about a week.
export function estimateBalanceSpend(balance, summary) {
  if (!balance || !Number.isFinite(balance.value) || !summary) return null;
  const { amount, since, periodSeconds } = summary;
  if (!Number.isFinite(amount) || amount < 0 ||
      !Number.isFinite(periodSeconds) || periodSeconds <= 0) return null;
  const perDay =
    periodSeconds >= DAY_SECONDS ? amount / (periodSeconds / DAY_SECONDS) : null;
  const roundedPerDay = perDay === null ? null : roundTo(perDay, 6);
  const rawRunway = roundedPerDay > 0 ? Math.max(0, balance.value) / perDay : null;
  return {
    amount,
    unit: balance.unit,
    since,
    periodSeconds,
    perDay: roundedPerDay,
    runwayDays: rawRunway !== null && Number.isFinite(rawRunway) ? roundTo(rawRunway, 1) : null,
    estimated: true,
  };
}

// Adds `spend` to each prepaid source read on this machine. A relayed
// snapshot keeps the figure its own collector worked out from its history.
export function withBalanceSpend(providers, history, now = new Date()) {
  if (!Array.isArray(providers)) return [];
  return providers.map((provider) => {
    if (
      !provider ||
      provider.billing !== "prepaid" ||
      provider.sourceKind === "remote_snapshot"
    ) {
      return provider;
    }
    let summary = null;
    if (provider.state === "ready") {
      try {
        summary = history.balanceSpend(provider.id, 7, now, provider.balance?.unit);
      } catch (error) {
        console.warn(
          `Failed to read balance history for ${provider.id}: ${
            error?.message || "unknown error"
          }`,
        );
      }
    }
    return { ...provider, spend: estimateBalanceSpend(provider.balance, summary) };
  });
}
