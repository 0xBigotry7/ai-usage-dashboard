import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createHistoryStore, HistoryStore, estimateBalanceSpend, withBalanceSpend } from "../collector/history.mjs";

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
const now = Math.floor(Date.now() / hour) * hour;
const iso = n => new Date(n).toISOString();
const current = new Date(now);

function memory(t) {
  const history = new HistoryStore(":memory:");
  t.after(() => history.close());
  return history;
}
function card(id, at, windows, extra = {}) {
  return { id, state: "ready", updatedAt: iso(at), windows, ...extra };
}
const quota = (id, usedPercent, reset) => ({ id, usedPercent, resetsAt: iso(reset) });
const week = pct => quota("weekly", pct, now + day);
const balance = (value, unit, at = now) =>
  card("deepseek", at, [], { billing: "prepaid", balance: { value, unit } });

test("a delayed sample cannot reverse a newer reading within one bucket", t => {
  const history = memory(t);
  history.save([card("codex", now - minute, [week(61)]), balance(3, "CNY", now - minute)], current);
  history.save([card("codex", now - 4 * minute, [week(56)]), balance(75, "USD", now - 4 * minute)], current);
  assert.deepEqual(history.recent(2).map(p => [p.usedPercent, p.capturedAt]), [[61, iso(now - minute)]]);
  history.save([balance(2, "CNY")], current);
  assert.equal(history.balanceSpend("deepseek", 1, current).amount, 1);
});

test("replayed, stale, malformed and future remote snapshots never create new confirmations", t => {
  const history = memory(t);
  const raw = card("codex", now, [week(50)]);
  for (const extra of [{ historyOnly: true }, { stale: true }, { isStale: true },
    { sourceKind: "remote_snapshot", updatedAt: null }, { sourceKind: "remote_snapshot", updatedAt: "invalid" },
    { sourceKind: "remote_snapshot", updatedAt: iso(now + hour) }, { updatedAt: iso(now - 32 * day) }]) {
    history.save([{ ...raw, ...extra }], current);
  }
  assert.equal(history.database.prepare("SELECT COUNT(*) AS n FROM usage_history").get().n, 0);
  history.save([{ ...raw, updatedAt: iso(now + hour) }], current);
  assert.equal(history.recent(2)[0].capturedAt, iso(now));
});

test("one malformed meter cannot discard another account or pollute the reserved balance series", t => {
  const history = memory(t);
  history.save([null, { ...card("bad", now, null) }, card("other", now, [null, {}, quota("balance", 1, now + day)]),
    card("codex", now, [week(19)]), card("bad-amount", now, [{ ...week(50), used: { percent: 50 } }])], current);
  assert.equal(history.recent(2).find(p => p.providerId === "codex").usedPercent, 19);
  assert.equal(history.database.prepare("SELECT COUNT(*) AS n FROM usage_history WHERE window_id='balance'").get().n, 0);
});

test("balance spend only includes consecutive observations in the current currency, including past queries", t => {
  const history = memory(t);
  for (const [offset, value, unit] of [[6, 100, "CNY"], [5, 90, "CNY"], [4, 7, "USD"], [3, 5, "USD"], [2, 5, "CNY"], [1, 4, "CNY"]]) {
    history.save([balance(value, unit, now - offset * day)], current);
  }
  assert.equal(history.balanceSpend("deepseek", 7, new Date(now - 5 * day)).amount, 10);
  assert.equal(history.balanceSpend("deepseek", 7, new Date(now - 4 * day)), null);
  assert.equal(history.balanceSpend("deepseek", 7, new Date(now - 3 * day)).amount, 2);
  assert.deepEqual(history.balanceSpend("deepseek", 7, current), {
    amount: 1, since: iso(now - 2 * day), periodSeconds: 86400,
  });
  const [fresh, wrong] = withBalanceSpend([balance(4, "CNY"), balance(4, "USD")], history, current);
  assert.equal(fresh.spend.runwayDays, 4);
  assert.equal(wrong.spend, null);
});

test("a currency change alone within a bucket breaks the previous spending baseline", t => {
  const history = memory(t);
  history.save([balance(9, "USD", now - day)], current);
  history.save([balance(5, "USD", now - 4 * minute)], current);
  history.save([balance(5, "CNY", now - minute)], current);
  assert.equal(history.balanceSpend("deepseek", 7, current), null);
  history.save([balance(4, "CNY")], current);
  assert.deepEqual(history.balanceSpend("deepseek", 7, current), {
    amount: 1, since: iso(now - minute), periodSeconds: 60,
  });
});

test("legacy balances remain readable without attributing an unknown currency to a new baseline", t => {
  const history = memory(t);
  for (const [offset, value] of [[5, 100], [4, 90]]) {
    const at = now - offset * day;
    history.insert.run("deepseek", "balance", null, null, null, value, null, iso(at), Math.floor(at / 300_000));
  }
  assert.equal(history.balanceSpend("deepseek", 7, current).amount, 10);
  history.save([balance(5, "USD", now - day)], current);
  assert.equal(history.balanceSpend("deepseek", 7, current), null);
  history.save([balance(4, "USD")], current);
  assert.equal(history.balanceSpend("deepseek", 7, current).amount, 1);
  assert.equal(history.database.prepare("SELECT COUNT(*) AS n FROM usage_history").get().n, 4);
});

test("old collectors can still write the original table, default retention preserves history past 31 days, and bounded pruning removes orphaned currency metadata", t => {
  const history = memory(t);
  history.save([balance(12, "CNY", now - day), balance(5, "CNY", now - 3 * minute)], current);
  const db = history.database;
  const count = () => db.prepare("SELECT COUNT(*) AS n FROM balance_units").get().n;
  assert.equal(count(), 2);
  // Original nine-parameter writer has no currency. It can update the row
  // in place, so the currency join must verify its observation timestamp.
  db.prepare(`INSERT INTO usage_history
    (provider_id, window_id, used_percent, used_value, limit_value, remaining_value, resets_at, captured_at, capture_bucket)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(provider_id, window_id, capture_bucket) DO UPDATE SET
       remaining_value=excluded.remaining_value, captured_at=excluded.captured_at`)
    .run("deepseek", "balance", null, null, null, 3, null, iso(now - minute), Math.floor((now - minute) / 300_000));
  assert.equal(history.balanceSpend("deepseek", 7, current), null);
  // Default unlimited mode retains history past 31 days (compacting instead of deleting).
  history.save([], new Date(now + 32 * day));
  assert.equal(count(), 2);
  assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");

  // Explicit bounded retention (31 days) prunes older rows and cascades orphaned currency rows.
  const bounded = new HistoryStore(":memory:", { retentionDays: 31 });
  t.after(() => bounded.close());
  bounded.save([balance(12, "CNY", now - day), balance(5, "CNY", now - 3 * minute)], current);
  assert.equal(bounded.database.prepare("SELECT COUNT(*) AS n FROM balance_units").get().n, 2);
  bounded.save([], new Date(now + 32 * day));
  assert.equal(bounded.database.prepare("SELECT COUNT(*) AS n FROM balance_units").get().n, 0);
  assert.equal(bounded.database.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
});

test("estimates reject invalid summaries and never report negative time left", () => {
  const source = balance(-4, "CNY").balance;
  const summary = { amount: 1, since: iso(now - day), periodSeconds: 86400 };
  assert.equal(estimateBalanceSpend(source, summary).runwayDays, 0);
  for (const extra of [{ amount: Infinity }, { amount: -1 }, { periodSeconds: NaN }, { periodSeconds: -1 }]) {
    assert.equal(estimateBalanceSpend(source, { ...summary, ...extra }), null);
  }
  // Tiny sub-millionth spend rounds perDay to 0 and must not emit a trillion-day runway.
  const tiny = estimateBalanceSpend({ value: 100, unit: "USD" }, { amount: 1e-10, since: iso(now - day), periodSeconds: 86400 });
  assert.equal(tiny.perDay, 0);
  assert.equal(tiny.runwayDays, null);
});

test("out-of-range percentages are stored as null and future/6-digit-year cursors never dump history", t => {
  const history = memory(t);
  history.save([
    card("codex", now - 2 * hour, [week(-5), quota("five_hour", 150, now + hour)]),
    card("claude", now - hour, [week(-0), quota("five_hour", 42, now + hour)]),
  ], current);
  const rows = history.recent(24);
  assert.equal(rows.find(p => p.providerId === "codex" && p.windowId === "weekly").usedPercent, null);
  assert.equal(rows.find(p => p.providerId === "codex" && p.windowId === "five_hour").usedPercent, null);
  assert.equal(Object.is(rows.find(p => p.providerId === "claude" && p.windowId === "weekly").usedPercent, 0), true);

  // A 6-digit year sorts before "2026-..." in ASCII; recent() must return [] instead of all rows.
  assert.deepEqual(history.recent(1, "+033658-09-27T01:46:40.000Z"), []);
  assert.deepEqual(history.recent(24, "2099-01-01T00:00:00.000Z"), []);
  assert.equal(history.recent(-5).length, rows.length);
  assert.equal(history.balanceSpend("deepseek", -5, null), null);
});

test("corrupt or truncated databases fall back safely and concurrent WAL writers coexist", t => {
  const dir = mkdtempSync(join(tmpdir(), "usage-history-torture-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  t.mock.method(console, "warn", () => {});

  for (const [name, payload] of [
    ["truncated.db", Buffer.from("SQLite format 3\0").subarray(0, 10)],
    ["corrupt-page.db", Buffer.concat([Buffer.from("SQLite format 3\0"), Buffer.alloc(4096, 0xff)])],
  ]) {
    const file = join(dir, name);
    writeFileSync(file, payload);
    const store = createHistoryStore(file);
    assert.equal(store instanceof HistoryStore, false);
    store.save([card("codex", now, [week(10)])], current);
    assert.deepEqual(store.recent(24), []);
    store.close();
  }

  const shared = join(dir, "concurrent.db");
  const writerA = new HistoryStore(shared);
  const writerB = new HistoryStore(shared);
  t.after(() => { writerA.close(); writerB.close(); });
  for (let i = 0; i < 20; i++) {
    const at = now - (20 - i) * 5 * minute;
    writerA.save([card("codex", at, [week(i)])], new Date(at));
    writerB.save([card("claude", at, [week(i + 1)])], new Date(at));
  }
  assert.equal(writerA.recent(24).length, 40);
  // Idempotent close must not throw when called twice.
  writerA.close();
  writerA.close();
});

test("HistoryStore restricts usage.db and WAL/SHM sibling permissions to 0600", { skip: process.platform === "win32" }, t => {
  const dir = mkdtempSync(join(tmpdir(), "usage-history-mode-"));
  chmodSync(dir, 0o755);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbFile = join(dir, "usage.db");
  const store = new HistoryStore(dbFile);
  t.after(() => store.close());
  store.save([card("codex", now, [week(25)])], current);
  assert.equal(statSync(dbFile).mode & 0o777, 0o600);
  for (const suffix of ["-wal", "-shm"]) {
    if (existsSync(`${dbFile}${suffix}`)) {
      assert.equal(statSync(`${dbFile}${suffix}`).mode & 0o777, 0o600, suffix);
    }
  }
  store.close();
  // Re-opening a loose pre-existing DB file tightens it back to 0600.
  chmodSync(dbFile, 0o644);
  const reopened = new HistoryStore(dbFile);
  t.after(() => reopened.close());
  assert.equal(statSync(dbFile).mode & 0o777, 0o600);
});

test("an upgraded history keeps old samples private and binds origin to the exact observation", t => {
  const dir = mkdtempSync(join(tmpdir(), "burnrings-origin-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "usage.db");
  const old = new HistoryStore(file);
  old.save([card("codex", now, [week(43)])], current);
  old.database.exec("ALTER TABLE usage_history DROP COLUMN local_observation");
  old.close();
  const history = new HistoryStore(file);
  t.after(() => history.close());
  const eligible = () => history.database.prepare(
    "SELECT provider_id FROM usage_history WHERE local_observation = captured_at ORDER BY provider_id",
  ).all().map(row => row.provider_id);
  assert.deepEqual(eligible(), []);
  assert.equal(history.recent(2)[0].usedPercent, 43);
  history.save([
    card("codex", now, [week(43)]), balance(5, "USD"),
    card("grok", now, [week(1)], { sourceKind: "remote_snapshot" }),
    card("muse", now, [week(5)], { sourceKind: "manual" }),
    card("codex--work", now, [week(90)], { accountPublish: true }),
    card("kimi--remote", now, [week(2)]),
  ], current);
  assert.deepEqual(eligible(), ["codex", "deepseek"]);
  history.save([card("codex", now, [week(43)], { sourceKind: "remote_snapshot" })], current);
  assert.deepEqual(eligible(), ["deepseek"]);
  history.database.prepare("UPDATE usage_history SET captured_at = ? WHERE provider_id = 'deepseek'").run(iso(now + minute));
  assert.deepEqual(eligible(), []);
  assert.equal(history.database.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
});
