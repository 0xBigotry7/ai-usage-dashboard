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
    this.database.exec(`
      PRAGMA journal_mode = WAL;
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
    this.insert = this.database.prepare(`
      INSERT OR REPLACE INTO usage_history (
        provider_id, window_id, used_percent, used_value, limit_value,
        remaining_value, resets_at, captured_at, capture_bucket
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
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

  save(providers, capturedAt = new Date()) {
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

  recent(hours = 168) {
    const boundedHours = Math.max(1, Math.min(24 * 31, Number(hours) || 168));
    const since = new Date(Date.now() - boundedHours * 3600_000).toISOString();
    return this.query.all(since);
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
