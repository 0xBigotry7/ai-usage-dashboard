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
const DAY_MS = DAY_SECONDS * 1000;
const HOUR_SECONDS = 3_600;
const HOUR_MS = HOUR_SECONDS * 1000;
const RAW_BUCKET_SECONDS = 300;
const RAW_RETENTION_DAYS = 31;
export const RAW_RETENTION_MS = RAW_RETENTION_DAYS * DAY_MS;
const COMPACTION_INTERVAL_MS = HOUR_MS;
const RESET_DROP_THRESHOLD = 15;
const RESET_DROP_EPSILON = 1e-9;
const MAX_HISTORY_HOURS = 87_600;
const MAX_RETENTION_DAYS = 36_500;
const DEFAULT_HISTORY_HOURS = 168;
const RAW_POINT_THRESHOLD = 2_400;
const MAX_RESPONSE_BYTES = 280_000;
const DOWNSAMPLE_LADDER = [1_800, 3_600, 7_200, 14_400, 21_600, 43_200, 86_400];
const RANGE_ALIASES = {
  "24h": 24,
  "1d": 24,
  "7d": 168,
  "30d": 720,
  "90d": 2_160,
  "1y": 8_760,
  "365d": 8_760,
};
const finiteOrNull = value => Number.isFinite(value) ? value : null;
const validPercent = value =>
  Number.isFinite(value) && value >= 0 && value <= 100 ? (value === 0 ? 0 : value) : null;
const balanceUnit = value => typeof value === "string" && value.trim() ? value.trim() : null;

export function resolveRetentionDays(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === "number") {
    if (raw === 0 || raw === Infinity) return null;
    if (!Number.isInteger(raw) || raw < RAW_RETENTION_DAYS) return null;
    return Math.min(raw, MAX_RETENTION_DAYS);
  }
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  if (
    !trimmed ||
    trimmed === "0" ||
    trimmed === "unlimited" ||
    trimmed === "infinite" ||
    trimmed === "forever"
  ) {
    return null;
  }
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < RAW_RETENTION_DAYS) return null;
  return Math.min(parsed, MAX_RETENTION_DAYS);
}

function parseHistoryWindow(hoursParam, rangeParam) {
  const rangeStr = typeof rangeParam === "string" ? rangeParam.trim().toLowerCase() : "";
  const hoursStr = typeof hoursParam === "string" ? hoursParam.trim().toLowerCase() : "";
  if (hoursStr === "all" || hoursParam === Infinity || rangeStr === "all") {
    return { isAll: true, hours: null, range: "all" };
  }
  if (
    hoursParam !== null &&
    hoursParam !== undefined &&
    (typeof hoursParam !== "string" || hoursStr !== "")
  ) {
    const raw = Number(hoursParam);
    if (Number.isFinite(raw) && raw > 0) {
      const bounded = Math.max(1, Math.min(MAX_HISTORY_HOURS, raw));
      return { isAll: false, hours: bounded, range: `${bounded}h` };
    }
  }
  if (rangeStr && Object.hasOwn(RANGE_ALIASES, rangeStr)) {
    const bounded = RANGE_ALIASES[rangeStr];
    return { isAll: false, hours: bounded, range: rangeStr };
  }
  return { isAll: false, hours: DEFAULT_HISTORY_HOURS, range: `${DEFAULT_HISTORY_HOURS}h` };
}

// Optional live cloud samples have the same four display fields as the SQL
// query. They never enter the database, retention, billing, exports or alerts.
function displayHistory(points, parsed, provider, since, nowMs) {
  let oldest = null;
  const from = Math.max(parsed.isAll ? 0 : nowMs - parsed.hours * HOUR_MS, Number.isFinite(since) ? since : 0);
  const rows = points.filter(row => {
    if (provider && row.providerId !== provider) return false;
    const at = Date.parse(row.capturedAt);
    if (!Number.isFinite(at) || at > nowMs) return false;
    if (!oldest || row.capturedAt < oldest) oldest = row.capturedAt;
    return at >= from;
  });
  return { rows, oldest };
}

export function downsamplePoints(
  rows,
  bucketSeconds,
  { resetDropThreshold = RESET_DROP_THRESHOLD, maxResetsPerBucket = Infinity } = {},
) {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  if (!Number.isFinite(bucketSeconds) || bucketSeconds <= 0) return rows;
  const bucketMs = bucketSeconds * 1000;
  const bySeries = new Map();
  for (const row of rows) {
    const key = `${row.providerId}\0${row.windowId}`;
    let list = bySeries.get(key);
    if (!list) {
      list = [];
      bySeries.set(key, list);
    }
    list.push(row);
  }
  const kept = [];
  for (const list of bySeries.values()) {
    const slots = new Array(list.length);
    for (let i = 0; i < list.length; i += 1) {
      const ms = Date.parse(list[i].capturedAt);
      slots[i] = Number.isFinite(ms) ? Math.floor(ms / bucketMs) : null;
    }
    const keep = new Set();
    // Always keep the latest reading in each bucket so steady trends stay accurate.
    for (let i = 0; i < list.length; i += 1) {
      if (slots[i] === null || i === list.length - 1 || slots[i + 1] !== slots[i]) {
        keep.add(i);
      }
    }
    // Preserve reset transitions (usedPercent drops >= threshold): keep both
    // pre-reset peak and post-reset trough so sawtooth reset curves stay sharp.
    const transitionsBySlot = maxResetsPerBucket === Infinity ? null : new Map();
    let lastFiniteIdx = -1;
    for (let i = 0; i < list.length; i += 1) {
      const pct = list[i].usedPercent;
      if (typeof pct === "number" && Number.isFinite(pct)) {
        if (lastFiniteIdx !== -1) {
          const drop = list[lastFiniteIdx].usedPercent - pct;
          if (drop >= resetDropThreshold - RESET_DROP_EPSILON) {
            if (maxResetsPerBucket === Infinity) {
              keep.add(lastFiniteIdx);
              keep.add(i);
            } else {
              const slot = slots[i];
              let bucketDrops = transitionsBySlot.get(slot);
              if (!bucketDrops) {
                bucketDrops = [];
                transitionsBySlot.set(slot, bucketDrops);
              }
              bucketDrops.push({ prevIdx: lastFiniteIdx, currIdx: i, drop });
            }
          }
        }
        lastFiniteIdx = i;
      }
    }
    if (transitionsBySlot) {
      for (const bucketDrops of transitionsBySlot.values()) {
        bucketDrops.sort((a, b) => b.drop - a.drop);
        for (const transition of bucketDrops.slice(0, maxResetsPerBucket)) {
          keep.add(transition.prevIdx);
          keep.add(transition.currIdx);
        }
      }
    }
    const indices = [...keep].sort((a, b) => a - b);
    for (const idx of indices) kept.push(list[idx]);
  }
  kept.sort((a, b) =>
    a.capturedAt < b.capturedAt ? -1
      : a.capturedAt > b.capturedAt ? 1
      : a.providerId < b.providerId ? -1
      : a.providerId > b.providerId ? 1
      : a.windowId < b.windowId ? -1
      : a.windowId > b.windowId ? 1 : 0,
  );
  return kept;
}

function payloadFits(points) {
  if (points.length * 90 > MAX_RESPONSE_BYTES) return false;
  return Buffer.byteLength(JSON.stringify(points), "utf8") <= MAX_RESPONSE_BYTES;
}

function trimToByteBudget(points) {
  let used = 2;
  let start = points.length;
  for (let i = points.length - 1; i >= 0; i -= 1) {
    const itemBytes = Buffer.byteLength(JSON.stringify(points[i]), "utf8") + (start < points.length ? 1 : 0);
    if (used + itemBytes > MAX_RESPONSE_BYTES) break;
    used += itemBytes;
    start = i;
  }
  return points.slice(start);
}

function applyHistoryDownsampling(rows, spanHours) {
  if (rows.length === 0) {
    return { points: [], bucketSeconds: RAW_BUCKET_SECONDS, truncated: false };
  }
  if (spanHours <= 24) {
    if (payloadFits(rows)) {
      return { points: rows, bucketSeconds: RAW_BUCKET_SECONDS, truncated: false };
    }
    const trimmed = trimToByteBudget(rows);
    return { points: trimmed, bucketSeconds: RAW_BUCKET_SECONDS, truncated: trimmed.length < rows.length };
  }
  if (spanHours <= 720 && rows.length <= RAW_POINT_THRESHOLD && payloadFits(rows)) {
    return { points: rows, bucketSeconds: RAW_BUCKET_SECONDS, truncated: false };
  }
  const baseBucket = spanHours <= 168 ? 1_800
    : spanHours <= 2_160 ? 3_600
    : spanHours <= 8_760 ? 14_400
    : 21_600;
  const ladder = DOWNSAMPLE_LADDER.filter((seconds) => seconds >= baseBucket);
  let best = rows;
  let usedBucket = baseBucket;
  for (const bucketSeconds of ladder) {
    best = downsamplePoints(rows, bucketSeconds);
    usedBucket = bucketSeconds;
    if (payloadFits(best)) {
      return { points: best, bucketSeconds: usedBucket, truncated: false };
    }
  }
  for (const maxResetsPerBucket of [1, 0]) {
    best = downsamplePoints(rows, usedBucket, { maxResetsPerBucket });
    if (payloadFits(best)) {
      return { points: best, bucketSeconds: usedBucket, truncated: false };
    }
  }
  const trimmed = trimToByteBudget(best);
  return { points: trimmed, bucketSeconds: usedBucket, truncated: trimmed.length < best.length };
}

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
  constructor(path = process.env.USAGE_HUB_DB?.trim() || DEFAULT_DB_PATH, options = {}) {
    const dbPath = (typeof path === "string" && path.trim()) || DEFAULT_DB_PATH;
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
    }
    this.closed = false;
    this.retentionDays = resolveRetentionDays(
      options?.retentionDays !== undefined
        ? options.retentionDays
        : process.env.USAGE_HUB_HISTORY_DAYS,
    );
    this.retentionMode = this.retentionDays === null ? "unlimited" : "bounded";
    this.compactionIntervalMs =
      Number.isFinite(options?.compactionIntervalMs) && options.compactionIntervalMs > 0
        ? options.compactionIntervalMs
        : COMPACTION_INTERVAL_MS;
    this.lastCompactedAt = null;
    this.compactedBeforeMs = null;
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
          local_observation TEXT,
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
      // Old rows carry no proof of origin. Keep them locally, including on
      // upgrade. A v1.2.1 writer can still update a five-minute bucket after
      // rollback, so eligibility is bound to the exact observation time.
      if (!this.database.prepare("PRAGMA table_info(usage_history)").all().some(c => c.name === "local_observation")) {
        this.database.exec("ALTER TABLE usage_history ADD COLUMN local_observation TEXT");
      }
      // WAL mode may just have created -wal and -shm siblings; restrict them too.
      tightenDatabasePermissions(dbPath);
      // The collector looks every minute and a row covers five, so most saves
      // repeat what is stored. Those write nothing: replacing each row every
      // minute came to hundreds of megabytes of disk writes a day.
      this.insert = this.database.prepare(`
        INSERT INTO usage_history (
          provider_id, window_id, used_percent, used_value, limit_value,
          remaining_value, resets_at, captured_at, capture_bucket, local_observation
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(provider_id, window_id, capture_bucket) DO UPDATE SET
          used_percent = excluded.used_percent,
          used_value = excluded.used_value,
          limit_value = excluded.limit_value,
          remaining_value = excluded.remaining_value,
          resets_at = excluded.resets_at,
          captured_at = excluded.captured_at,
          local_observation = excluded.local_observation
        WHERE excluded.captured_at >= captured_at AND (
          (local_observation IS captured_at) != (excluded.local_observation IS NOT NULL)
          OR used_percent IS NOT excluded.used_percent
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
      this.queryByProvider = this.database.prepare(`
        SELECT
          provider_id AS providerId,
          window_id AS windowId,
          used_percent AS usedPercent,
          captured_at AS capturedAt
        FROM usage_history
        WHERE provider_id = ? AND captured_at BETWEEN ? AND ? AND window_id != '${BALANCE_WINDOW_ID}'
        ORDER BY captured_at ASC
      `);
      this.queryAll = this.database.prepare(`
        SELECT
          provider_id AS providerId,
          window_id AS windowId,
          used_percent AS usedPercent,
          captured_at AS capturedAt
        FROM usage_history
        WHERE captured_at <= ? AND window_id != '${BALANCE_WINDOW_ID}'
        ORDER BY captured_at ASC
      `);
      this.queryAllByProvider = this.database.prepare(`
        SELECT
          provider_id AS providerId,
          window_id AS windowId,
          used_percent AS usedPercent,
          captured_at AS capturedAt
        FROM usage_history
        WHERE provider_id = ? AND captured_at <= ? AND window_id != '${BALANCE_WINDOW_ID}'
        ORDER BY captured_at ASC
      `);
      this.oldestQuery = this.database.prepare(`
        SELECT MIN(captured_at) AS oldest
        FROM usage_history
        WHERE window_id != '${BALANCE_WINDOW_ID}'
      `);
      this.oldestByProviderQuery = this.database.prepare(`
        SELECT MIN(captured_at) AS oldest
        FROM usage_history
        WHERE provider_id = ? AND window_id != '${BALANCE_WINDOW_ID}'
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
      this.hasOlderRow = this.database.prepare(`
        SELECT 1 AS found FROM usage_history WHERE captured_at < ? LIMIT 1
      `);
      this.compactScanAll = this.database.prepare(`
        SELECT
          h.id,
          h.provider_id AS providerId,
          h.window_id AS windowId,
          h.used_percent AS usedPercent,
          h.captured_at AS capturedAt,
          u.unit AS unit
        FROM usage_history AS h
        LEFT JOIN balance_units AS u
          ON u.history_id = h.id AND u.captured_at = h.captured_at
        WHERE h.captured_at < ?
        ORDER BY h.provider_id ASC, h.window_id ASC, h.captured_at ASC, h.id ASC
      `);
      this.compactScanRange = this.database.prepare(`
        SELECT
          h.id,
          h.provider_id AS providerId,
          h.window_id AS windowId,
          h.used_percent AS usedPercent,
          h.captured_at AS capturedAt,
          u.unit AS unit
        FROM usage_history AS h
        LEFT JOIN balance_units AS u
          ON u.history_id = h.id AND u.captured_at = h.captured_at
        WHERE h.captured_at >= ? AND h.captured_at < ?
        ORDER BY h.provider_id ASC, h.window_id ASC, h.captured_at ASC, h.id ASC
      `);
      this.compactPriorFinite = this.database.prepare(`
        SELECT id, used_percent AS usedPercent, captured_at AS capturedAt
        FROM usage_history
        WHERE provider_id = ? AND window_id = ? AND captured_at < ? AND used_percent IS NOT NULL
        ORDER BY captured_at DESC, id DESC
        LIMIT 1
      `);
      this.compactPriorBalance = this.database.prepare(`
        SELECT h.id, h.captured_at AS capturedAt, u.unit AS unit
        FROM usage_history AS h
        LEFT JOIN balance_units AS u
          ON u.history_id = h.id AND u.captured_at = h.captured_at
        WHERE h.provider_id = ? AND h.window_id = '${BALANCE_WINDOW_ID}' AND h.captured_at < ?
        ORDER BY h.captured_at DESC, h.id DESC
        LIMIT 1
      `);
      this.deleteById = this.database.prepare(`
        DELETE FROM usage_history WHERE id = ?
      `);
      // Compact pre-existing rows older than 31 days once at startup. On a new
      // or <31-day DB, the indexed LIMIT 1 check does zero writes; a transient
      // lock or read-only open must never prevent opening the store.
      try {
        const startupNow = Date.now();
        if (this.hasOlderRow.get(new Date(startupNow - RAW_RETENTION_MS).toISOString())) {
          this.compact(new Date(startupNow));
        }
      } catch {
        // Retry on the next periodic save() once the database is writable.
      }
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
    const prevLastCompactedAt = this.lastCompactedAt;
    const prevCompactedBeforeMs = this.compactedBeforeMs;
    this.database.exec("BEGIN IMMEDIATE");
    try {
      this.saveRows(providers, capturedAt);
      this.database.exec("COMMIT");
    } catch (error) {
      this.lastCompactedAt = prevLastCompactedAt;
      this.compactedBeforeMs = prevCompactedBeforeMs;
      try {
        this.database.exec("ROLLBACK");
      } catch {
        // SQLite may have already rolled back on disk-full or I/O errors.
      }
      throw error;
    }
  }

  // Atomically compact rows older than 31 days into hourly buckets while
  // preserving reset transitions (>=15% drop) and currency-switch boundaries.
  // Bounded retention (USAGE_HUB_HISTORY_DAYS >= 31) also prunes rows past
  // the configured horizon; unlimited mode (default) never deletes compacted history.
  compact(now = new Date()) {
    const rawTime = now instanceof Date ? now.getTime() : typeof now === "number" ? now : NaN;
    const end = Number.isFinite(rawTime) && rawTime >= RAW_RETENTION_MS && rawTime <= MAX_ISO_MS
      ? rawTime
      : Date.now();
    const prevLastCompactedAt = this.lastCompactedAt;
    const prevCompactedBeforeMs = this.compactedBeforeMs;
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const result = this.compactInTransaction(end, { incremental: false });
      this.database.exec("COMMIT");
      return result;
    } catch (error) {
      this.lastCompactedAt = prevLastCompactedAt;
      this.compactedBeforeMs = prevCompactedBeforeMs;
      try {
        this.database.exec("ROLLBACK");
      } catch {
        // SQLite may have already rolled back on disk-full or I/O errors.
      }
      throw error;
    }
  }

  compactInTransaction(endMs, { incremental = false } = {}) {
    let pruned = 0;
    if (this.retentionDays !== null) {
      const pruneCutoffMs = Math.max(0, endMs - this.retentionDays * DAY_MS);
      const pruneResult = this.prune.run(new Date(pruneCutoffMs).toISOString());
      pruned = Number(pruneResult?.changes ?? 0);
    }
    const rawCutoffMs = endMs - RAW_RETENTION_MS;
    const rawCutoffIso = new Date(rawCutoffMs).toISOString();
    if (!this.hasOlderRow.get(rawCutoffIso)) {
      this.lastCompactedAt = endMs;
      if (this.compactedBeforeMs === null || rawCutoffMs > this.compactedBeforeMs) {
        this.compactedBeforeMs = rawCutoffMs;
      }
      return { compacted: 0, pruned };
    }

    const useIncremental =
      incremental &&
      this.compactedBeforeMs !== null &&
      rawCutoffMs > this.compactedBeforeMs;
    const eligibleStartIso = useIncremental
      ? new Date(Math.floor(this.compactedBeforeMs / HOUR_MS) * HOUR_MS).toISOString()
      : null;
    const rows = eligibleStartIso !== null
      ? this.compactScanRange.all(eligibleStartIso, rawCutoffIso)
      : this.compactScanAll.all(rawCutoffIso);

    const deleteIds = [];
    for (let start = 0; start < rows.length;) {
      const { providerId, windowId } = rows[start];
      let stop = start + 1;
      while (
        stop < rows.length &&
        rows[stop].providerId === providerId &&
        rows[stop].windowId === windowId
      ) {
        stop += 1;
      }
      const len = stop - start;
      const hourBuckets = new Array(len);
      for (let i = 0; i < len; i += 1) {
        const ms = Date.parse(rows[start + i].capturedAt);
        hourBuckets[i] = Number.isFinite(ms) ? Math.floor(ms / HOUR_MS) * HOUR_SECONDS : null;
      }
      const keep = new Set();
      // Keep the latest reading in each hourly bucket (floor(unix_epoch / 3600) * 3600).
      for (let i = 0; i < len; i += 1) {
        if (hourBuckets[i] === null || i === len - 1 || hourBuckets[i + 1] !== hourBuckets[i]) {
          keep.add(rows[start + i].id);
        }
      }
      if (windowId === BALANCE_WINDOW_ID) {
        let prevRow = eligibleStartIso !== null
          ? (this.compactPriorBalance.get(providerId, eligibleStartIso) ?? null)
          : null;
        for (let i = 0; i < len; i += 1) {
          const row = rows[start + i];
          if (prevRow !== null && prevRow.unit !== row.unit) {
            keep.add(prevRow.id);
            keep.add(row.id);
          }
          prevRow = row;
        }
      } else {
        let lastFinite = eligibleStartIso !== null
          ? (this.compactPriorFinite.get(providerId, windowId, eligibleStartIso) ?? null)
          : null;
        for (let i = 0; i < len; i += 1) {
          const row = rows[start + i];
          if (typeof row.usedPercent === "number" && Number.isFinite(row.usedPercent)) {
            if (
              lastFinite !== null &&
              lastFinite.usedPercent - row.usedPercent >= RESET_DROP_THRESHOLD - RESET_DROP_EPSILON
            ) {
              keep.add(lastFinite.id);
              keep.add(row.id);
            }
            lastFinite = row;
          }
        }
      }
      for (let i = 0; i < len; i += 1) {
        const id = rows[start + i].id;
        if (!keep.has(id)) deleteIds.push(id);
      }
      start = stop;
    }

    for (const id of deleteIds) {
      this.deleteById.run(id);
    }
    this.lastCompactedAt = endMs;
    if (this.compactedBeforeMs === null || rawCutoffMs > this.compactedBeforeMs) {
      this.compactedBeforeMs = rawCutoffMs;
    }
    return { compacted: deleteIds.length, pruned };
  }

  saveRows(providers, capturedAt) {
    const rawTime = capturedAt instanceof Date ? capturedAt.getTime() : NaN;
    const end = Number.isFinite(rawTime) && rawTime >= RAW_RETENTION_MS && rawTime <= MAX_ISO_MS
      ? rawTime
      : Date.now();
    // Live poll samples must still fall within the 31-day raw admission window so
    // stale caches cannot inject backdated points, while already-stored history
    // older than 31 days is compacted (and only pruned if bounded retention is set).
    const start = end - RAW_RETENTION_MS;
    if (this.lastCompactedAt === null || end - this.lastCompactedAt >= this.compactionIntervalMs) {
      this.compactInTransaction(end, { incremental: this.compactedBeforeMs !== null });
    } else if (this.retentionDays !== null) {
      const pruneCutoffMs = Math.max(0, end - this.retentionDays * DAY_MS);
      this.prune.run(new Date(pruneCutoffMs).toISOString());
    }
    for (const provider of providers) {
      if (provider?.state !== "ready" || provider.historyOnly || provider.stale || provider.isStale ||
          typeof provider.id !== "string" || !provider.id) continue;
      const observed = quotaTimestamp(provider.updatedAt);
      // A cached reading without its own time must not acquire a new one
      // at each poll and thereby confirm an apparent recovery.
      const cached = ["remote_snapshot", "local_cache", "session_log", "status_line"].includes(provider.sourceKind);
      if (cached && !(observed <= end)) continue;
      const providerTime = observed <= end ? observed : end;
      const own = !provider.id.includes("--") && !provider.accountKey && !provider.accountSlot &&
        provider.sourceKind !== "remote_snapshot" && provider.sourceKind !== "manual";
      for (const window of Array.isArray(provider.windows) ? provider.windows : []) {
        if (typeof window?.id !== "string" || !window.id || window.id === BALANCE_WINDOW_ID) continue;
        const time = window.updatedAt == null ? providerTime : quotaTimestamp(window.updatedAt);
        if (!(start <= time && time <= end)) continue;
        const reset = quotaTimestamp(window.resetsAt);
        const capturedIso = new Date(time).toISOString();
        this.insert.run(
          provider.id,
          window.id,
          validPercent(window.usedPercent),
          finiteOrNull(window.used),
          finiteOrNull(window.limit),
          finiteOrNull(window.remaining),
          Number.isFinite(reset) ? new Date(reset).toISOString() : null,
          capturedIso,
          Math.floor(time / 300_000),
          own ? capturedIso : null,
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
          own ? capturedIso : null,
          unit,
        );
        if (saved) this.saveUnit.run(saved.id, capturedIso, unit);
      }
    }
  }

  queryHistory({ hours = null, range = null, since = null, provider = null, now = Date.now(), displayPoints = [] } = {}) {
    const rawNow = now instanceof Date ? now.getTime() : Number(now);
    const nowMs = Number.isFinite(rawNow) && rawNow > 0 && rawNow <= MAX_ISO_MS ? rawNow : Date.now();
    const parsed = parseHistoryWindow(hours, range);
    const providerId = typeof provider === "string" && provider.trim() ? provider.trim() : null;
    const oldestRow = providerId
      ? this.oldestByProviderQuery.get(providerId)
      : this.oldestQuery.get();
    const asked = Date.parse(since ?? "");
    const extra = displayHistory(displayPoints, parsed, providerId, asked, nowMs);
    const oldestCapturedAt = extra.oldest && (!oldestRow?.oldest || extra.oldest < oldestRow.oldest)
      ? extra.oldest : oldestRow?.oldest ?? null;
    // A future cursor (including 6-digit years that sort before "20xx" in ASCII)
    // has no readings yet and must never widen the scan window.
    if (Number.isFinite(asked) && asked > nowMs) {
      return {
        hours: parsed.hours,
        range: parsed.range,
        bucketSeconds: RAW_BUCKET_SECONDS,
        truncated: false,
        oldestCapturedAt,
        retentionMode: this.retentionMode,
        retentionDays: this.retentionDays,
        points: [],
      };
    }

    const nowIso = new Date(nowMs).toISOString();
    let rows;
    if (parsed.isAll) {
      if (Number.isFinite(asked)) {
        const fromIso = new Date(asked).toISOString();
        rows = providerId
          ? this.queryByProvider.all(providerId, fromIso, nowIso)
          : this.query.all(fromIso, nowIso);
      } else {
        rows = providerId
          ? this.queryAllByProvider.all(providerId, nowIso)
          : this.queryAll.all(nowIso);
      }
    } else {
      const periodStart = Math.max(0, nowMs - parsed.hours * HOUR_MS);
      const from = Number.isFinite(asked) && asked > periodStart ? asked : periodStart;
      const fromIso = new Date(from).toISOString();
      rows = providerId
        ? this.queryByProvider.all(providerId, fromIso, nowIso)
        : this.query.all(fromIso, nowIso);
    }

    // Merge before sampling so the response keeps the same byte cap.
    if (extra.rows.length) {
      rows = rows.concat(extra.rows).sort((a, b) => a.capturedAt < b.capturedAt ? -1 : a.capturedAt > b.capturedAt ? 1 : 0);
    }
    let spanHours;
    if (parsed.isAll) {
      if (rows.length >= 2) {
        const firstMs = Date.parse(rows[0].capturedAt);
        const lastMs = Date.parse(rows.at(-1).capturedAt);
        spanHours = Number.isFinite(firstMs) && Number.isFinite(lastMs)
          ? Math.max(1, (lastMs - firstMs) / HOUR_MS)
          : 24;
      } else {
        spanHours = 1;
      }
    } else {
      spanHours = parsed.hours;
    }

    const { points, bucketSeconds, truncated } = applyHistoryDownsampling(rows, spanHours);
    return {
      hours: parsed.hours,
      range: parsed.range,
      bucketSeconds,
      truncated,
      oldestCapturedAt,
      retentionMode: this.retentionMode,
      retentionDays: this.retentionDays,
      points,
    };
  }

  // `since` is for a client that holds the period already and wants what came
  // after its newest point: the web page asks every minute, and a week of
  // readings is megabytes.
  recent(hours = DEFAULT_HISTORY_HOURS, since = null, options = {}) {
    return this.queryHistory({ hours, since, ...options }).points;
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
    const until = Number.isFinite(untilMs) && untilMs >= RAW_RETENTION_MS && untilMs <= MAX_ISO_MS
      ? end
      : new Date();
    const rawDays = Number(days);
    const boundedDays = rawDays === Infinity
      ? 3_650
      : Number.isFinite(rawDays) && rawDays > 0
        ? Math.max(1, Math.min(3_650, rawDays))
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

function createNoopHistoryStore(options = {}) {
  const retentionDays = resolveRetentionDays(
    options?.retentionDays !== undefined
      ? options.retentionDays
      : process.env.USAGE_HUB_HISTORY_DAYS,
  );
  const retentionMode = retentionDays === null ? "unlimited" : "bounded";
  return {
    retentionDays,
    retentionMode,
    save() {},
    compact() {
      return { compacted: 0, pruned: 0 };
    },
    recent() {
      return [];
    },
    queryHistory({ hours, range, provider, since, now = Date.now(), displayPoints = [] } = {}) {
      const parsed = parseHistoryWindow(hours, range);
      const extra = displayHistory(displayPoints, parsed, provider?.trim(), Date.parse(since ?? ""), Number(now));
      return {
        hours: parsed.hours,
        range: parsed.range,
        ...applyHistoryDownsampling(extra.rows, parsed.hours ?? RAW_RETENTION_DAYS * 24),
        oldestCapturedAt: extra.oldest,
        retentionMode,
        retentionDays,
      };
    },
    balanceSpend() {
      return null;
    },
    close() {},
  };
}

// Returns a working HistoryStore, or a no-op stub when the local database
// cannot be opened (for example a corrupt ~/.usage-hub/usage.db), so the
// collector keeps serving live quota data without local history.
export function createHistoryStore(path, options) {
  try {
    return new HistoryStore(path, options);
  } catch (error) {
    console.warn(
      `Usage history store unavailable (${error?.message || error}); ` +
        `continuing without local history.`,
    );
    return createNoopHistoryStore(options);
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
