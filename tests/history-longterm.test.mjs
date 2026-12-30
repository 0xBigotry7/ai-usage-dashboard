import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  createHistoryStore,
  downsamplePoints,
  HistoryStore,
  resolveRetentionDays,
} from "../collector/history.mjs";
import {
  hasLocalLogs,
  needsCheckpoint,
  retainHistory,
  runLeagueHistoryCheckpoint,
  scheduleLeagueHistoryCheckpoint,
  sourceLogDirs,
} from "../collector/league/history.mjs";
import { scan } from "../collector/league/route.mjs";
import { collectorCommand } from "./collector-under-test.mjs";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const serverPath = fileURLToPath(new URL("../collector/server.mjs", import.meta.url));

const iso = (ms) => new Date(ms).toISOString();

function card(id, at, windows, extra = {}) {
  return { id, state: "ready", updatedAt: iso(at), windows, ...extra };
}

function quota(id, usedPercent, resetAt) {
  return { id, usedPercent, resetsAt: iso(resetAt) };
}

function balance(value, unit, at) {
  return card("deepseek", at, [], { billing: "prepaid", balance: { value, unit } });
}

function insertRaw(history, providerId, windowId, usedPercent, at, resetAt = null) {
  history.insert.run(
    providerId,
    windowId,
    usedPercent,
    null,
    null,
    null,
    resetAt ? iso(resetAt) : null,
    iso(at),
    Math.floor(at / 300_000),
    null,
  );
}

async function freePort() {
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function askCollector(port, path) {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: "127.0.0.1", port, path, method: "GET", headers: { Host: `127.0.0.1:${port}` } },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          text += chunk;
        });
        res.on("end", () => resolve({ status: res.statusCode, text }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

test("resolveRetentionDays defaults to unlimited and only enables bounded pruning for integers >= 31", () => {
  for (const unlimited of [undefined, null, "", "   ", 0, "0", "unlimited", "UNLIMITED", "infinite", "forever", Infinity]) {
    assert.equal(resolveRetentionDays(unlimited), null, String(unlimited));
  }
  for (const invalid of [-1, -31, 1, 15, 30, "10", "30", "31.5", "abc", NaN, {}]) {
    assert.equal(resolveRetentionDays(invalid), null, String(invalid));
  }
  assert.equal(resolveRetentionDays(31), 31);
  assert.equal(resolveRetentionDays("31"), 31);
  assert.equal(resolveRetentionDays("90"), 90);
  assert.equal(resolveRetentionDays(365), 365);
  assert.equal(resolveRetentionDays("999999"), 36_500);
});

test("HistoryStore keeps 31 days at 5-minute resolution, compacts older rows hourly, and preserves reset transitions", (t) => {
  const history = new HistoryStore(":memory:");
  t.after(() => history.close());
  assert.equal(history.retentionMode, "unlimited");
  assert.equal(history.retentionDays, null);

  const now = Date.UTC(2026, 11, 27, 12, 0, 0);
  const oldHour = now - 45 * DAY; // 45 days ago, aligned to :00
  const recentHour = now - 10 * DAY; // 10 days ago (inside 31-day raw window)

  // Hour A (45d ago): steady rise across 12 five-minute samples -> should compact to 1 row (:55).
  for (let i = 0; i < 12; i += 1) {
    insertRaw(history, "codex", "weekly", 10 + i * 2, oldHour + i * 5 * MINUTE, oldHour + 7 * DAY);
  }

  // Hour B (45d ago + 1h): contains a sharp reset transition (85% -> 4% at :15 -> :20), then climbs to 14% at :55.
  // Compaction must keep pre-reset (:15, 85%), post-reset (:20, 4%), AND latest in hour (:55, 14%).
  const hourB = oldHour + HOUR;
  const hourBSamples = [
    [0, 60], [5, 70], [10, 78], [15, 85], [20, 4], [25, 6], [30, 8], [55, 14],
  ];
  for (const [min, pct] of hourBSamples) {
    insertRaw(history, "codex", "weekly", pct, hourB + min * MINUTE, hourB + 7 * DAY);
  }

  // Hour C (45d ago + 2h): small drop (<15%) from 50% -> 40% is NOT a reset -> compacts to latest (:55) only.
  const hourC = oldHour + 2 * HOUR;
  for (const [min, pct] of [[0, 50], [10, 40], [30, 44], [55, 48]]) {
    insertRaw(history, "codex", "weekly", pct, hourC + min * MINUTE, hourC + 7 * DAY);
  }

  // Hour D (45d ago + 3h): cross-hour reset! Hour C ended at 48%, Hour D starts at :00 with 2% (drop=46 >= 15)
  // and ends at :55 with 30%. Both :00 (post-reset) and :55 (latest) must be kept!
  const hourD = oldHour + 3 * HOUR;
  for (const [min, pct] of [[0, 2], [10, 10], [20, 18], [55, 30]]) {
    insertRaw(history, "codex", "weekly", pct, hourD + min * MINUTE, hourD + 7 * DAY);
  }

  // Recent hour (10d ago): all 12 raw 5-minute rows must remain untouched!
  for (let i = 0; i < 12; i += 1) {
    insertRaw(history, "codex", "weekly", 20 + i, recentHour + i * 5 * MINUTE, recentHour + 7 * DAY);
  }

  const beforeTotal = history.database.prepare("SELECT COUNT(*) AS n FROM usage_history").get().n;
  assert.equal(beforeTotal, 12 + 8 + 4 + 4 + 12);

  const firstPass = history.compact(new Date(now));
  assert.equal(firstPass.pruned, 0);
  // Hour A: 12->1 (-11), Hour B: 8->3 (-5), Hour C: 4->1 (-3), Hour D: 4->2 (-2) => 21 deleted.
  assert.equal(firstPass.compacted, 21);

  // Compaction must be idempotent on repeated passes.
  const secondPass = history.compact(new Date(now));
  assert.deepEqual(secondPass, { compacted: 0, pruned: 0 });

  const oldRows = history.database.prepare(`
    SELECT used_percent AS usedPercent, captured_at AS capturedAt
    FROM usage_history
    WHERE captured_at < ?
    ORDER BY captured_at ASC
  `).all(iso(now - 31 * DAY)).map((row) => ({ ...row }));

  assert.deepEqual(oldRows, [
    { usedPercent: 32, capturedAt: iso(oldHour + 55 * MINUTE) }, // Hour A latest
    { usedPercent: 85, capturedAt: iso(hourB + 15 * MINUTE) },   // Hour B pre-reset
    { usedPercent: 4, capturedAt: iso(hourB + 20 * MINUTE) },    // Hour B post-reset
    { usedPercent: 14, capturedAt: iso(hourB + 55 * MINUTE) },   // Hour B latest
    { usedPercent: 48, capturedAt: iso(hourC + 55 * MINUTE) },   // Hour C latest (also pre-reset for Hour D)
    { usedPercent: 2, capturedAt: iso(hourD) },                  // Hour D post-reset (cross-hour drop)
    { usedPercent: 30, capturedAt: iso(hourD + 55 * MINUTE) },   // Hour D latest
  ]);

  // All 12 recent rows inside the 31-day raw window are still present untouched.
  const recentRows = history.database.prepare(
    "SELECT COUNT(*) AS n FROM usage_history WHERE captured_at >= ?",
  ).get(iso(now - 31 * DAY)).n;
  assert.equal(recentRows, 12);
  assert.equal(history.database.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
});

test("Compaction preserves balance_units foreign keys for kept rows and currency switches while cascading dropped rows", (t) => {
  const history = new HistoryStore(":memory:");
  t.after(() => history.close());

  const now = Date.UTC(2026, 11, 27, 12, 0, 0);
  const oldHour = now - 50 * DAY;

  // Hour 1 (same currency CNY): 4 readings -> compacts to latest (:45) with its CNY unit preserved.
  for (const [min, val] of [[0, 100], [15, 97], [30, 95], [45, 92]]) {
    history.save([balance(val, "CNY", oldHour + min * MINUTE)], new Date(oldHour + min * MINUTE));
  }

  // Hour 2 (currency switches CNY -> USD mid-hour): switch boundary (:15 CNY, :30 USD) + latest (:45 USD) kept.
  const hour2 = oldHour + HOUR;
  history.save([balance(90, "CNY", hour2)], new Date(hour2));
  history.save([balance(88, "CNY", hour2 + 15 * MINUTE)], new Date(hour2 + 15 * MINUTE));
  history.save([balance(12, "USD", hour2 + 30 * MINUTE)], new Date(hour2 + 30 * MINUTE));
  history.save([balance(11, "USD", hour2 + 45 * MINUTE)], new Date(hour2 + 45 * MINUTE));

  assert.equal(history.database.prepare("SELECT COUNT(*) AS n FROM balance_units").get().n, 8);

  const result = history.compact(new Date(now));
  assert.equal(result.pruned, 0);
  // Hour 1: 4->1 (-3); Hour 2: 4->3 (-1) => 4 deleted.
  assert.equal(result.compacted, 4);

  const remaining = history.database.prepare(`
    SELECT h.remaining_value AS balance, h.captured_at AS capturedAt, u.unit AS unit
    FROM usage_history AS h
    LEFT JOIN balance_units AS u ON u.history_id = h.id AND u.captured_at = h.captured_at
    WHERE h.window_id = 'balance'
    ORDER BY h.captured_at ASC
  `).all().map((row) => ({ ...row }));
  assert.deepEqual(remaining, [
    { balance: 92, capturedAt: iso(oldHour + 45 * MINUTE), unit: "CNY" },
    { balance: 88, capturedAt: iso(hour2 + 15 * MINUTE), unit: "CNY" },
    { balance: 12, capturedAt: iso(hour2 + 30 * MINUTE), unit: "USD" },
    { balance: 11, capturedAt: iso(hour2 + 45 * MINUTE), unit: "USD" },
  ]);
  assert.equal(history.database.prepare("SELECT COUNT(*) AS n FROM balance_units").get().n, 4);
  assert.equal(history.database.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
});

test("Compaction is throttled in save(), runs on startup for pre-existing old data, and honors bounded retention", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "usage-history-longterm-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const now = Math.floor(Date.now() / HOUR) * HOUR;

  // 1. Throttling inside save()
  const mem = new HistoryStore(":memory:", { compactionIntervalMs: HOUR });
  t.after(() => mem.close());
  // Trigger initial save at `now` (sets lastCompactedAt = now).
  mem.save([card("codex", now, [quota("weekly", 10, now + DAY)])], new Date(now));
  // Manually insert 6 old rows (40d ago) in one hour, then save 10 minutes later -> still throttled!
  const old = now - 40 * DAY;
  for (let i = 0; i < 6; i += 1) {
    insertRaw(mem, "codex", "weekly", 20 + i, old + i * 5 * MINUTE);
  }
  mem.save([card("codex", now + 10 * MINUTE, [quota("weekly", 11, now + DAY)])], new Date(now + 10 * MINUTE));
  assert.equal(
    mem.database.prepare("SELECT COUNT(*) AS n FROM usage_history WHERE captured_at < ?").get(iso(now - 31 * DAY)).n,
    6,
    "compaction should remain throttled before 1 hour elapses",
  );
  // Save 65 minutes after initial compaction -> throttle expired -> compacts older hour down to 1 row.
  // Because rows were inserted behind the watermark in this synthetic test, explicit compact also handles them;
  // verify normal aging across the 31-day boundary triggers incremental compaction cleanly!
  const boundaryHour = now - 31 * DAY + 10 * MINUTE;
  for (let i = 0; i < 4; i += 1) {
    insertRaw(mem, "claude", "weekly", 30 + i, boundaryHour + i * 5 * MINUTE);
  }
  mem.save([card("codex", now + 2 * HOUR, [quota("weekly", 12, now + DAY)])], new Date(now + 2 * HOUR));
  assert.equal(
    mem.database.prepare("SELECT COUNT(*) AS n FROM usage_history WHERE provider_id = 'claude'").get().n,
    1,
    "aging rows across the 31-day cutoff should be compacted once throttle interval passes",
  );

  // 2. Startup compaction on a persisted DB with pre-existing >31-day raw rows
  const dbPath = join(dir, "startup.db");
  const initial = new HistoryStore(dbPath);
  for (let i = 0; i < 10; i += 1) {
    insertRaw(initial, "claude", "weekly", 10 + i, now - 60 * DAY + i * 5 * MINUTE);
  }
  initial.close();
  // Reopening compacts the 10 raw 60-day-old rows into 1 hourly row on startup.
  const reopened = new HistoryStore(dbPath);
  t.after(() => reopened.close());
  assert.equal(reopened.database.prepare("SELECT COUNT(*) AS n FROM usage_history").get().n, 1);

  // 3. Bounded retention (USAGE_HUB_HISTORY_DAYS=90): keeps <=90d (compacting >31d), prunes >90d
  const bounded = new HistoryStore(":memory:", { retentionDays: 90 });
  t.after(() => bounded.close());
  assert.equal(bounded.retentionMode, "bounded");
  assert.equal(bounded.retentionDays, 90);
  // 100 days old -> pruned; 50 days old (6 rows in 1h) -> compacted to 1; 5 days old (4 rows) -> kept raw
  for (let i = 0; i < 3; i += 1) insertRaw(bounded, "codex", "weekly", 10 + i, now - 100 * DAY + i * 5 * MINUTE);
  for (let i = 0; i < 6; i += 1) insertRaw(bounded, "codex", "weekly", 20 + i, now - 50 * DAY + i * 5 * MINUTE);
  for (let i = 0; i < 4; i += 1) insertRaw(bounded, "codex", "weekly", 30 + i, now - 5 * DAY + i * 5 * MINUTE);

  bounded.save([], new Date(now));
  const counts = bounded.database.prepare(`
    SELECT
      SUM(CASE WHEN captured_at < ? THEN 1 ELSE 0 END) AS olderThan90,
      SUM(CASE WHEN captured_at >= ? AND captured_at < ? THEN 1 ELSE 0 END) AS between31And90,
      SUM(CASE WHEN captured_at >= ? THEN 1 ELSE 0 END) AS within31
    FROM usage_history
  `).get(iso(now - 90 * DAY), iso(now - 90 * DAY), iso(now - 31 * DAY), iso(now - 31 * DAY));
  assert.equal(counts.olderThan90 ?? 0, 0);
  assert.equal(counts.between31And90, 1);
  assert.equal(counts.within31, 4);
});

test("queryHistory supports extended ranges (90d, 1y, 10y, all), provider filtering, sharp reset preservation, and <300KB payload budget", (t) => {
  const history = new HistoryStore(":memory:");
  t.after(() => history.close());
  const now = Date.UTC(2026, 11, 27, 12, 0, 0);

  // Populate 400 days of hourly history for 2 providers x 2 windows with realistic weekly resets.
  history.database.exec("BEGIN IMMEDIATE");
  for (let dayOffset = 400; dayOffset >= 1; dayOffset -= 1) {
    for (let h = 0; h < 24; h += 4) {
      const at = now - dayOffset * DAY + h * HOUR;
      const cyclePos = ((400 - dayOffset) * 24 + h) % 168;
      const weeklyPct = Math.round((cyclePos / 168) * 95);
      const shortPct = Math.round(((h % 5) / 5) * 80);
      insertRaw(history, "claude", "weekly", weeklyPct, at);
      insertRaw(history, "claude", "five_hour", shortPct, at);
      insertRaw(history, "codex", "weekly", weeklyPct, at);
    }
  }
  // Add a distinct 92% -> 1% reset inside a single 4-hour bucket 100 days ago for claude/weekly.
  const resetBase = now - 100 * DAY;
  insertRaw(history, "claude", "weekly", 92, resetBase + HOUR);
  insertRaw(history, "claude", "weekly", 1, resetBase + HOUR + 5 * MINUTE);
  insertRaw(history, "claude", "weekly", 12, resetBase + 3 * HOUR);

  // Add 12 raw 5-minute points inside the last 6 hours.
  for (let i = 0; i < 12; i += 1) {
    insertRaw(history, "claude", "weekly", 50 + i, now - 6 * HOUR + i * 5 * MINUTE);
  }
  history.database.exec("COMMIT");

  // 24h query returns raw 5-min points without downsampling.
  const q24 = history.queryHistory({ hours: 24, provider: "claude", now });
  assert.equal(q24.hours, 24);
  assert.equal(q24.range, "24h");
  assert.equal(q24.bucketSeconds, 300);
  assert.equal(q24.truncated, false);
  assert.equal(q24.retentionMode, "unlimited");
  assert.equal(q24.retentionDays, null);
  assert.equal(q24.oldestCapturedAt, iso(now - 400 * DAY));
  assert.ok(q24.points.every((p) => p.providerId === "claude"));
  assert.ok(q24.points.filter((p) => p.windowId === "weekly").length >= 12);

  // 90d query (hours=2160) & range=90d alias
  const q90 = history.queryHistory({ hours: 2160, provider: "codex", now });
  assert.equal(q90.hours, 2160);
  assert.equal(q90.bucketSeconds >= 3600, true);
  assert.ok(q90.points.every((p) => p.providerId === "codex"));
  assert.ok(Buffer.byteLength(JSON.stringify(q90), "utf8") < 300_000);

  // 1y query (hours=8760) for claude preserves the 92% -> 1% reset transition inside the 4h bucket!
  const q1y = history.queryHistory({ hours: 8760, provider: "claude", now });
  assert.equal(q1y.hours, 8760);
  assert.ok(q1y.bucketSeconds >= 14_400);
  assert.ok(Buffer.byteLength(JSON.stringify(q1y), "utf8") < 300_000);
  const weekly1y = q1y.points.filter((p) => p.windowId === "weekly");
  assert.ok(
    weekly1y.some((p) => p.capturedAt === iso(resetBase + HOUR) && p.usedPercent === 92),
    "pre-reset 92% point must be preserved in 1y downsampled output",
  );
  assert.ok(
    weekly1y.some((p) => p.capturedAt === iso(resetBase + HOUR + 5 * MINUTE) && p.usedPercent === 1),
    "post-reset 1% point must be preserved in 1y downsampled output",
  );

  // Full history via hours="all" and range="all" spans all 400 days and stays < 300 KB across all providers!
  for (const params of [{ hours: "all", now }, { range: "all", now }]) {
    const qAll = history.queryHistory(params);
    assert.equal(qAll.hours, null);
    assert.equal(qAll.range, "all");
    assert.equal(qAll.oldestCapturedAt, iso(now - 400 * DAY));
    assert.ok(qAll.points.length > 0);
    assert.ok(Date.parse(qAll.points[0].capturedAt) <= now - 390 * DAY);
    const bytes = Buffer.byteLength(JSON.stringify(qAll), "utf8");
    assert.ok(bytes < 300_000, `expected <300KB JSON payload for all-history query, got ${bytes} bytes`);
  }

  // Up to 10 years (87600h) accepted and clamped safely.
  const q10y = history.queryHistory({ hours: 999_999, now });
  assert.equal(q10y.hours, 87_600);
  assert.ok(Buffer.byteLength(JSON.stringify(q10y), "utf8") < 300_000);

  // Future / 6-digit-year cursors never return points even with hours=all.
  assert.deepEqual(history.queryHistory({ hours: "all", since: "+033658-09-27T01:46:40.000Z", now }).points, []);
  assert.deepEqual(history.queryHistory({ hours: 8760, since: "2099-01-01T00:00:00.000Z", now }).points, []);

  // Direct downsamplePoints check: exact sawtooth preservation inside a 6-hour bucket.
  const base = Date.UTC(2026, 6, 1, 0, 0, 0);
  const sample = [
    { providerId: "codex", windowId: "weekly", usedPercent: 50, capturedAt: iso(base) },
    { providerId: "codex", windowId: "weekly", usedPercent: 88, capturedAt: iso(base + HOUR) },
    { providerId: "codex", windowId: "weekly", usedPercent: 3, capturedAt: iso(base + HOUR + 5 * MINUTE) },
    { providerId: "codex", windowId: "weekly", usedPercent: 10, capturedAt: iso(base + 3 * HOUR) },
    { providerId: "codex", windowId: "weekly", usedPercent: 25, capturedAt: iso(base + 5 * HOUR) },
  ];
  assert.deepEqual(
    downsamplePoints(sample, 21_600).map((p) => p.usedPercent),
    [88, 3, 25],
  );
});

test("Heavy multi-provider 7d and multi-year queries stay strictly under 300KB JSON budget", (t) => {
  const history = new HistoryStore(":memory:");
  t.after(() => history.close());
  const now = Date.UTC(2026, 11, 27, 12, 0, 0);

  // 5 providers x 2 windows x 7 days at 5-minute resolution (~20,160 rows!) + 2 years of hourly rows.
  const providers = ["claude", "codex", "kimi", "antigravity", "opencode-go"];
  history.database.exec("BEGIN IMMEDIATE");
  for (let slot = 7 * 24 * 12; slot >= 1; slot -= 1) {
    const at = now - slot * 5 * MINUTE;
    const pct = (slot * 7) % 100;
    for (const provider of providers) {
      insertRaw(history, provider, "five_hour", pct, at);
      insertRaw(history, provider, "weekly", (slot * 2) % 100, at);
    }
  }
  for (let dayOffset = 730; dayOffset >= 32; dayOffset -= 1) {
    for (let h = 0; h < 24; h += 6) {
      const at = now - dayOffset * DAY + h * HOUR;
      for (const provider of providers) {
        insertRaw(history, provider, "weekly", ((dayOffset + h) * 11) % 100, at);
      }
    }
  }
  history.database.exec("COMMIT");

  for (const query of [
    { hours: 168, now },
    { hours: 720, now },
    { hours: 2160, now },
    { hours: 8760, now },
    { hours: "all", now },
  ]) {
    const res = history.queryHistory(query);
    const bytes = Buffer.byteLength(JSON.stringify(res), "utf8");
    assert.ok(res.points.length > 0, `expected points for ${JSON.stringify(query)}`);
    assert.ok(bytes < 300_000, `expected <300KB for ${JSON.stringify(query)}, got ${bytes} bytes`);
  }
});

test("GET /api/history serves extended ranges, provider filters, retention metadata, and USAGE_HUB_HISTORY_DAYS over HTTP", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "usage-hub-http-history-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, ".usage-hub"), { recursive: true });

  const now = Math.floor(Date.now() / HOUR) * HOUR;
  const dbPath = join(home, ".usage-hub", "usage.db");
  const seed = new HistoryStore(dbPath);
  for (let d = 120; d >= 1; d -= 10) {
    insertRaw(seed, "claude", "weekly", (120 - d) % 90, now - d * DAY);
    insertRaw(seed, "codex", "weekly", (d * 3) % 95, now - d * DAY);
  }
  seed.close();

  const port = await freePort();
  const child = spawn(...collectorCommand(), {
    env: {
      HOME: home,
      PATH: process.env.PATH,
      USAGE_HUB_PORT: String(port),
      USAGE_HUB_PROVIDERS: "muse",
      USAGE_HUB_DISABLE_AUTO_CHECKPOINT: "1",
    },
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  t.after(() => child.kill("SIGKILL"));
  await new Promise((resolve, reject) => {
    child.once("message", resolve);
    child.once("exit", (code) => reject(new Error(`collector exited with ${code}`)));
  });

  const allRes = await askCollector(port, "/api/history?hours=all");
  assert.equal(allRes.status, 200);
  const allBody = JSON.parse(allRes.text);
  assert.equal(allBody.hours, null);
  assert.equal(allBody.range, "all");
  assert.equal(allBody.retentionMode, "unlimited");
  assert.equal(allBody.retentionDays, null);
  assert.equal(allBody.truncated, false);
  assert.equal(allBody.oldestCapturedAt, iso(now - 120 * DAY));
  assert.equal(allBody.points.length, 24);

  const rangeAll = JSON.parse((await askCollector(port, "/api/history?range=all&provider=claude")).text);
  assert.equal(rangeAll.range, "all");
  assert.equal(rangeAll.points.length, 12);
  assert.ok(rangeAll.points.every((p) => p.providerId === "claude"));

  const yearRes = JSON.parse((await askCollector(port, "/api/history?hours=8760")).text);
  assert.equal(yearRes.hours, 8760);
  assert.equal(yearRes.points.length, 24);
  assert.ok(Buffer.byteLength(JSON.stringify(yearRes), "utf8") < 300_000);

  // Bounded retention via USAGE_HUB_HISTORY_DAYS=45 on a second collector
  const boundedHome = await mkdtemp(join(tmpdir(), "usage-hub-http-bounded-"));
  t.after(() => rm(boundedHome, { recursive: true, force: true }));
  await mkdir(join(boundedHome, ".usage-hub"), { recursive: true });
  const boundedSeed = new HistoryStore(join(boundedHome, ".usage-hub", "usage.db"));
  insertRaw(boundedSeed, "claude", "weekly", 40, now - 80 * DAY);
  insertRaw(boundedSeed, "claude", "weekly", 55, now - 20 * DAY);
  boundedSeed.close();

  const boundedPort = await freePort();
  const boundedChild = spawn(...collectorCommand(), {
    env: {
      HOME: boundedHome,
      PATH: process.env.PATH,
      USAGE_HUB_PORT: String(boundedPort),
      USAGE_HUB_PROVIDERS: "muse",
      USAGE_HUB_HISTORY_DAYS: "45",
      USAGE_HUB_DISABLE_AUTO_CHECKPOINT: "1",
    },
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  t.after(() => boundedChild.kill("SIGKILL"));
  await new Promise((resolve, reject) => {
    boundedChild.once("message", resolve);
    boundedChild.once("exit", (code) => reject(new Error(`bounded collector exited with ${code}`)));
  });

  const boundedBody = JSON.parse((await askCollector(boundedPort, "/api/history?hours=all")).text);
  assert.equal(boundedBody.retentionMode, "bounded");
  assert.equal(boundedBody.retentionDays, 45);
  assert.equal(boundedBody.oldestCapturedAt, iso(now - 20 * DAY));
  assert.equal(boundedBody.points.length, 1);

  // Also verify NOOP history store returns additive metadata cleanly on corrupt DB.
  t.mock.method(console, "warn", () => {});
  const corrupt = join(home, "corrupt.db");
  await writeFile(corrupt, "not-sqlite");
  const noop = createHistoryStore(corrupt, { retentionDays: 90 });
  const noopRes = noop.queryHistory({ range: "all" });
  assert.equal(noopRes.retentionMode, "bounded");
  assert.equal(noopRes.retentionDays, 90);
  assert.equal(noopRes.oldestCapturedAt, null);
  assert.deepEqual(noopRes.points, []);
});

test("Quiet daily league-history auto-checkpoint preserves Claude logs across 30-day pruning and respects opt-outs", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "usage-hub-auto-cp-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  const env = { HOME: home };
  const historyDir = join(home, ".usage-hub", "league-history");
  const claudeProject = join(home, ".claude", "projects", "demo-repo");

  // With no local log directories on disk, nothing is detected or scanned.
  assert.equal(await hasLocalLogs("claude", env), false);
  assert.equal(await hasLocalLogs("codex", env), false);
  assert.deepEqual(sourceLogDirs("unknown", env), []);
  let scanCalls = 0;
  const emptyPass = await runLeagueHistoryCheckpoint({
    scan: async (...args) => {
      scanCalls += 1;
      return scan(...args);
    },
    env,
    dir: historyDir,
  });
  assert.equal(emptyPass.skipped, null);
  assert.deepEqual(emptyPass.checkpointed, []);
  assert.equal(scanCalls, 0);

  // Create a synthetic Claude Code transcript 10 days ago.
  await mkdir(claudeProject, { recursive: true });
  const day1 = Date.UTC(2026, 10, 20, 12, 0, 0); // 2026-11-20
  const transcriptPath = join(claudeProject, "session-one.jsonl");
  await writeFile(
    transcriptPath,
    `${JSON.stringify({
      type: "assistant",
      timestamp: new Date(day1 - 2 * DAY).toISOString(),
      sessionId: "sess-1",
      message: {
        id: "msg-1",
        model: "claude-sonnet-4-6",
        usage: { input_tokens: 1_200, cache_read_input_tokens: 800, cache_creation_input_tokens: 100, output_tokens: 400 },
      },
    })}\n`,
  );
  assert.equal(await hasLocalLogs("claude", env), true);

  // Opt-out via USAGE_HUB_DISABLE_AUTO_CHECKPOINT=1 skips completely.
  const disabledPass = await runLeagueHistoryCheckpoint({
    scan: async () => {
      throw new Error("should not scan when disabled");
    },
    env: { ...env, USAGE_HUB_DISABLE_AUTO_CHECKPOINT: "1" },
    dir: historyDir,
    now: day1,
  });
  assert.equal(disabledPass.skipped, "disabled");

  // Opt-out via desktop-connections.json league.retain=false skips completely.
  await mkdir(join(home, ".usage-hub"), { recursive: true });
  const desktopPath = join(home, ".usage-hub", "desktop-connections.json");
  await writeFile(desktopPath, JSON.stringify({ version: 1, league: { retain: false } }));
  const retainOffPass = await runLeagueHistoryCheckpoint({
    scan: async () => {
      throw new Error("should not scan when league.retain is false");
    },
    env,
    dir: historyDir,
    desktopPath,
    now: day1,
  });
  assert.equal(retainOffPass.skipped, "retain_disabled");

  // Re-enable retain (default desktop-connections.json without league.retain=false).
  await writeFile(desktopPath, JSON.stringify({ version: 1, sources: {} }));

  // First real checkpoint scans ONLY Claude (the only existing local log dir) and writes checkpoint + .bak.
  const scannedSources = [];
  const pass1 = await runLeagueHistoryCheckpoint({
    scan: async (source, scanEnv, ts, all) => {
      scannedSources.push(source);
      assert.equal(all, false);
      return scan(source, scanEnv, ts, all);
    },
    env,
    dir: historyDir,
    desktopPath,
    now: day1,
  });
  assert.deepEqual(scannedSources, ["claude"]);
  assert.equal(pass1.errors.length, 0);
  assert.equal(pass1.checkpointed.length, 1);
  assert.equal(pass1.checkpointed[0].source, "claude");
  assert.equal(pass1.checkpointed[0].rows, 1);

  const filesWritten = (await readdir(historyDir)).sort();
  assert.equal(filesWritten.length, 2); // primary .json + .json.bak
  const primary = join(historyDir, filesWritten.find((name) => name.endsWith(".json")));
  // Align mtime with simulated day1 so age checks match day1.
  await utimes(primary, new Date(day1), new Date(day1));

  // Within 24h (day1 + 12h): needsCheckpoint is false, so second run skips scanning entirely.
  assert.equal(
    await needsCheckpoint("claude", { ...env, CLAUDE_CONFIG_DIR: join(home, ".claude") }, day1 + 12 * HOUR, historyDir),
    false,
  );
  scannedSources.length = 0;
  const pass2 = await runLeagueHistoryCheckpoint({
    scan: async (source, scanEnv, ts, all) => {
      scannedSources.push(source);
      return scan(source, scanEnv, ts, all);
    },
    env,
    dir: historyDir,
    desktopPath,
    now: day1 + 12 * HOUR,
  });
  assert.deepEqual(scannedSources, []);
  assert.deepEqual(pass2.checkpointed, []);

  // Simulate 35 days passing and Claude Code auto-deleting the old transcript!
  await rm(transcriptPath);
  const day35 = day1 + 35 * DAY;
  const newTranscript = join(claudeProject, "session-two.jsonl");
  await writeFile(
    newTranscript,
    `${JSON.stringify({
      type: "assistant",
      timestamp: new Date(day35 - DAY).toISOString(),
      sessionId: "sess-2",
      message: {
        id: "msg-2",
        model: "claude-sonnet-4-6",
        usage: { input_tokens: 2_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 500 },
      },
    })}\n`,
  );

  // Checkpoint on day 35 runs again (>24h elapsed) and merges new day with retained old day!
  const pass3 = await runLeagueHistoryCheckpoint({
    scan,
    env,
    dir: historyDir,
    desktopPath,
    now: day35,
  });
  assert.equal(pass3.errors.length, 0);
  assert.equal(pass3.checkpointed.length, 1);

  // Reading full history (`all = true`) STILL has BOTH 2026-11-18 (even though deleted from disk!) and 2026-12-24!
  const claudeEnv = { ...env, CLAUDE_CONFIG_DIR: join(home, ".claude") };
  const full = await retainHistory("claude", claudeEnv, await scan("claude", claudeEnv, day35, true), day35, true, historyDir);
  assert.deepEqual(full.rows.map((r) => r.date).sort(), ["2026-11-18", "2026-12-24"]);
  assert.equal(full.rows.find((r) => r.date === "2026-11-18").total, 2_500);
  assert.equal(full.rows.find((r) => r.date === "2026-12-24").total, 2_500);

  // Scheduler handles scanner errors gracefully without throwing and stops cleanly.
  const scheduler = scheduleLeagueHistoryCheckpoint({
    scan: async () => {
      throw new Error("simulated local read error");
    },
    env,
    dir: join(home, ".usage-hub", "league-history-err"),
    desktopPath,
    initialDelayMs: 60_000,
    pollIntervalMs: 60_000,
    now: day35,
  });
  t.after(() => scheduler.stop());
  const errResult = await scheduler.runNow();
  assert.equal(errResult.errors.length, 1);
  assert.equal(errResult.errors[0].source, "claude");
  scheduler.stop();
  const afterStop = await scheduler.runNow();
  assert.equal(afterStop.skipped, "stopped");
});
