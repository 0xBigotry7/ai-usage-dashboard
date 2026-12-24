import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const DEFAULT_DB_PATH = join(homedir(), ".usage-hub", "usage.db");

// A prepaid balance is stored beside the quota windows under this window id,
// with the amount in remaining_value.
const BALANCE_WINDOW_ID = "balance";
const DAY_SECONDS = 86_400;

function roundTo(value, decimals) {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

export class HistoryStore {
  constructor(path = process.env.USAGE_HUB_DB || DEFAULT_DB_PATH) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.database = new DatabaseSync(path);
    // First, so that it covers the statements below: another process that
    // holds the file for a moment (a backup, a second collector on its way
    // out) is waited for instead of costing the reading, or at startup the
    // whole run's history.
    this.database.exec("PRAGMA busy_timeout = 1000");
    // NORMAL: with a write-ahead log, a power cut can cost the last few
    // readings but never the database, and each save is one disk sync less.
    this.database.exec(`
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
    `);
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
      WHERE used_percent IS NOT excluded.used_percent
        OR used_value IS NOT excluded.used_value
        OR limit_value IS NOT excluded.limit_value
        OR remaining_value IS NOT excluded.remaining_value
        OR resets_at IS NOT excluded.resets_at
    `);
    this.query = this.database.prepare(`
      SELECT
        provider_id AS providerId,
        window_id AS windowId,
        used_percent AS usedPercent,
        captured_at AS capturedAt
      FROM usage_history
      WHERE captured_at >= ? AND window_id != '${BALANCE_WINDOW_ID}'
      ORDER BY captured_at ASC
    `);
    this.balanceQuery = this.database.prepare(`
      SELECT
        remaining_value AS balance,
        captured_at AS capturedAt
      FROM usage_history
      WHERE provider_id = ?
        AND window_id = '${BALANCE_WINDOW_ID}'
        AND remaining_value IS NOT NULL
        AND captured_at >= ?
        AND captured_at <= ?
      ORDER BY captured_at ASC
    `);
    this.prune = this.database.prepare(`
      DELETE FROM usage_history WHERE captured_at < ?
    `);
  }

  // One transaction: every row of a round is stored with a single disk sync,
  // or none is.
  save(providers, capturedAt = new Date()) {
    this.database.exec("BEGIN");
    try {
      this.saveRows(providers, capturedAt);
      this.database.exec("COMMIT");
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }

  saveRows(providers, capturedAt) {
    // Drop rows older than 31 days so local history stays bounded.
    this.prune.run(new Date(Date.now() - 31 * 24 * 3600_000).toISOString());
    const fallbackTime =
      capturedAt instanceof Date && !Number.isNaN(capturedAt.getTime())
        ? capturedAt
        : new Date();
    for (const provider of providers) {
      if (provider.state !== "ready") continue;
      const providerTime = new Date(provider.updatedAt);
      const observationTime =
        !Number.isNaN(providerTime.getTime()) && providerTime <= fallbackTime
          ? providerTime
          : fallbackTime;
      const capturedIso = observationTime.toISOString();
      // One row per window every five minutes, however often it is polled.
      const fiveMinuteBucket = Math.floor(observationTime.getTime() / 300_000);
      for (const window of provider.windows) {
        this.insert.run(
          provider.id,
          window.id,
          window.usedPercent ?? null,
          window.used ?? null,
          window.limit ?? null,
          window.remaining ?? null,
          window.resetsAt ?? null,
          capturedIso,
          fiveMinuteBucket,
        );
      }
      const balance = provider.balance?.value;
      if (provider.billing === "prepaid" && Number.isFinite(balance)) {
        this.insert.run(
          provider.id,
          BALANCE_WINDOW_ID,
          null,
          null,
          null,
          balance,
          null,
          capturedIso,
          fiveMinuteBucket,
        );
      }
    }
  }

  // `since` is for a client that holds the period already and wants what came
  // after its newest point: the web page asks every minute, and a week of
  // readings is megabytes.
  recent(hours = 168, since = null) {
    const boundedHours = Math.max(1, Math.min(24 * 31, Number(hours) || 168));
    const periodStart = Date.now() - boundedHours * 3600_000;
    const asked = Date.parse(since ?? "");
    return this.query.all(new Date(asked > periodStart ? asked : periodStart).toISOString());
  }

  // What a prepaid balance lost over the last `days`: the sum of every drop
  // between consecutive readings. A rise is a top-up, not negative spend, so
  // it is left out. Null until two readings exist.
  balanceSpend(providerId, days = 7, now = new Date()) {
    const end = new Date(now);
    const until = Number.isNaN(end.getTime()) ? new Date() : end;
    const boundedDays = Math.max(1, Math.min(31, Number(days) || 7));
    const from = new Date(until.getTime() - boundedDays * DAY_SECONDS * 1000);
    const rows = this.balanceQuery.all(
      providerId,
      from.toISOString(),
      until.toISOString(),
    );
    if (rows.length < 2) return null;
    let amount = 0;
    for (let index = 1; index < rows.length; index += 1) {
      const drop = rows[index - 1].balance - rows[index].balance;
      if (drop > 0) amount += drop;
    }
    const since = rows[0].capturedAt;
    const last = rows[rows.length - 1].capturedAt;
    return {
      // Subtracting decimal amounts leaves binary noise (0.1299999…).
      amount: roundTo(amount, 6),
      since,
      periodSeconds: (Date.parse(last) - Date.parse(since)) / 1000,
    };
  }

  close() {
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
  const perDay =
    periodSeconds >= DAY_SECONDS ? amount / (periodSeconds / DAY_SECONDS) : null;
  return {
    amount,
    unit: balance.unit,
    since,
    periodSeconds,
    perDay: perDay === null ? null : roundTo(perDay, 6),
    runwayDays: perDay > 0 ? roundTo(balance.value / perDay, 1) : null,
    estimated: true,
  };
}

// Adds `spend` to each prepaid source read on this machine. A relayed
// snapshot keeps the figure its own collector worked out from its history.
export function withBalanceSpend(providers, history, now = new Date()) {
  return providers.map((provider) => {
    if (
      provider.billing !== "prepaid" ||
      provider.sourceKind === "remote_snapshot"
    ) {
      return provider;
    }
    let summary = null;
    if (provider.state === "ready") {
      try {
        summary = history.balanceSpend(provider.id, 7, now);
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
