import test from "node:test";
import assert from "node:assert/strict";
import { HistoryStore } from "../collector/history.mjs";
import { localResetEvents } from "../collector/reset-events.mjs";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const now = new Date("2026-12-27T00:00:00Z");
const anchor = +now - 12 * HOUR;
const previous = anchor + 2 * DAY;
const next = anchor + 7 * DAY;
const iso = time => new Date(time).toISOString();

function source(id, extra = {}) {
  return { id, state: "ready", windows: [{ id: "weekly", durationSeconds: 604800 }], ...extra };
}

function fixture(t) {
  const db = new HistoryStore(":memory:");
  t.after(() => db.close());
  // Use the real five-minute upsert without pruning against the host's clock.
  const point = (at, used, reset, { id = "codex", window = "weekly", limit = null } = {}) =>
    db.insert.run(id, window, used, null, limit, null, typeof reset === "number" ? iso(reset) : reset,
      iso(at), Math.floor(at / (5 * MINUTE)));
  const run = (providers = [source("codex")], end = now) => localResetEvents(db, providers, end).events;
  return { db, point, run };
}

test("a new deadline must be confirmed by a later reading, at the time of the first recovery", t => {
  const { point, run, db } = fixture(t);
  point(anchor - HOUR, 68.4, previous);
  point(anchor, 1.2, next);
  point(anchor, 1.2, next); // the same snapshot is polled again
  assert.deepEqual(run(), []);
  point(anchor + 10 * MINUTE, 2, next + 30_000);
  assert.deepEqual(run(), [{
    providerId: "codex", windowId: "weekly", kind: "early",
    observedAt: iso(anchor), previousResetAt: iso(previous), nextResetAt: iso(next),
    beforeRemaining: 32, afterRemaining: 99,
  }]);
  assert.equal(db.database.prepare("SELECT COUNT(*) AS n FROM usage_history").get().n, 3);
});

test("an unused full window can roll forward until first use, without extra events", t => {
  const { point, run } = fixture(t);
  point(anchor - HOUR, 24, previous);
  for (const minutes of [0, 10, 20, 30]) point(anchor + minutes * MINUTE, 0, next + minutes * MINUTE);
  point(anchor + HOUR, 6, next + HOUR);
  assert.deepEqual(run().map(e => e.kind), ["early"]);
});

test("a refill and a new short cycle can coexist even after the short limit goes idle", t => {
  const { point, run } = fixture(t);
  const claude = { id: "claude" };
  const short = { ...claude, window: "five_hour" };
  point(anchor - HOUR, 53, previous, claude);
  point(anchor, 1, previous, claude);
  point(anchor + 10 * MINUTE, 2, previous, claude);
  point(anchor - HOUR, 24, anchor + 2 * HOUR, short);
  point(anchor + 10 * MINUTE, 0, anchor + 5 * HOUR, short);
  point(anchor + 20 * MINUTE, 1, anchor + 5 * HOUR, short);
  assert.deepEqual(run([source("claude")]).map(e => [e.windowId, e.kind]),
    [["five_hour", "early"], ["weekly", "refill"]]);
});

test("ignore normal renewals, clock adjustments, weak drops, invalid samples and long gaps", t => {
  const { point, run } = fixture(t);
  const cases = [
    { prev: anchor - MINUTE }, { prev: anchor + 45 * MINUTE },
    { after: previous - HOUR }, { after: previous + 20 * MINUTE },
    { initial: 4 }, { initial: null }, { initial: 101 }, { used: 15 },
    { used: -1 }, { after: "invalid" }, { after: next + DAY },
    { gap: 13 * HOUR }, { lag: 7 * HOUR }, { newLimit: 200 }, { confirmed: 69 },
  ];
  const sources = cases.map(({
    prev = previous, after = next, initial = 69, used = 1, gap = HOUR,
    lag = HOUR, newLimit = 100, confirmed = 2,
  }, i) => {
    const id = "sample-" + i;
    point(anchor - gap, initial, prev, { id, limit: 100 });
    point(anchor, used, after, { id, limit: newLimit });
    point(anchor + lag, confirmed, after, { id, limit: newLimit });
    return source(id);
  });
  assert.deepEqual(run(sources), []);
});

test("a return to the old schedule invalidates even a confirmed change", t => {
  const { point, run } = fixture(t);
  point(anchor - HOUR, 31, previous);
  point(anchor, 0, next);
  point(anchor + 10 * MINUTE, 1, next);
  point(anchor + 2 * HOUR, 31, previous);
  assert.deepEqual(run(), []);
});

test("Kimi and OpenCode Go rolling 5h releases are not resets or refills, including secondary accounts", t => {
  const { point, run } = fixture(t);
  const sources = ["kimi", "kimi--remote", "opencode-go", "opencode-go--other"].map((id, i) => {
    const short = { id, window: "five_hour" };
    const monthly = { id, window: "monthly" };
    const old = anchor + 2 * HOUR;
    const updated = i % 2 === 0 ? old : anchor + 5 * HOUR;
    point(anchor - HOUR, 54, old, short);
    point(anchor, 0, updated, short);
    point(anchor + 10 * MINUTE, 0, updated, short);
    point(anchor - HOUR, 54, previous, monthly);
    point(anchor, 0, previous, monthly);
    point(anchor + 10 * MINUTE, 0, previous, monthly);
    return source(id, { windows: [{ id: "five_hour", durationSeconds: 18000 }, { id: "monthly" }] });
  });
  assert.deepEqual(run(sources).map(e => e.windowId), sources.map(() => "monthly"));
  assert.deepEqual(run(sources.map(s => source(s.id))), []);
});

test("never combine slots, replay a retired account, or count a repeated card twice", t => {
  const { point, run } = fixture(t);
  const id = "antigravity--local";
  point(anchor - HOUR, 25, previous, { id: "antigravity--remote" });
  point(anchor, 0, next, { id });
  point(anchor + 10 * MINUTE, 0, next, { id });
  assert.deepEqual(run([source(id), source("antigravity--remote")]), []);
  point(anchor - HOUR, 25, previous, { id });
  for (const extra of [{ historyOnly: true }, { sourceKind: "manual" }, { state: "error" },
    { billing: "prepaid" }, { windows: [] }]) {
    assert.deepEqual(run([source(id, extra)]), []);
  }
  assert.deepEqual(run([source("antigravity")]), []);
  assert.deepEqual(run([source(id), source(id)]).map(e => e.providerId), [id]);
});

test("use only the last 30 days, exclude future confirmations and handle history unavailable", t => {
  const { point, run } = fixture(t);
  point(anchor - HOUR, 55, previous);
  point(anchor, 1, next);
  point(anchor + 15 * MINUTE, 2, next);
  assert.deepEqual(run(undefined, new Date(anchor + MINUTE)), []);
  assert.equal(run(undefined, new Date(anchor + 30 * DAY)).length, 1);
  assert.deepEqual(run(undefined, new Date(anchor + 30 * DAY + MINUTE)), []);
  assert.deepEqual(localResetEvents({ recent() { return []; } }, [source("codex")]), { events: [] });
});

test("the first use can pin a moving full window between two observations", t => {
  const { point, run } = fixture(t);
  const sources = [0, 1, 6, 20].map((used, i) => {
    const id = "codex--" + i;
    point(anchor - HOUR, 40, previous, { id });
    point(anchor, 0, next, { id });
    point(anchor + 30 * MINUTE, used, next + (used ? 20 : 30) * MINUTE, { id });
    return source(id);
  });
  assert.deepEqual(run(sources).map(e => [e.providerId, e.kind, e.observedAt]),
    sources.map(s => [s.id, "early", iso(anchor)]));
  // A jump to a time before the full observation cannot be first use.
  point(anchor - HOUR, 40, previous);
  point(anchor, 0, next);
  point(anchor + 30 * MINUTE, 1, next - 20 * MINUTE);
  assert.deepEqual(run(), []);
});

test("an already-seen new schedule is an oscillation, including the last leg of a flip-flop", t => {
  const { point, run } = fixture(t);
  for (const [offset, used, deadline] of [[-30, 63, previous], [0, 0, next], [10, 1, next],
    [20, 63, previous], [30, 1, next], [40, 2, next]]) point(anchor + offset * MINUTE, used, deadline);
  assert.deepEqual(run(), []);
});

test("a flat same-deadline rollback to the exact previous reading is not a refill", t => {
  const { point, run } = fixture(t);
  for (const [offset, used] of [[-20, 61], [0, 1], [10, 1], [20, 61], [25, 1], [35, 1]]) {
    point(anchor + offset * MINUTE, used, previous);
  }
  assert.deepEqual(run(), []);
});

test("real new spending after a refill can return to the old percentage", t => {
  const { point, run } = fixture(t);
  for (const [offset, used] of [[-20, 16], [0, 1], [10, 4], [15, 8], [25, 16]]) {
    point(anchor + offset * MINUTE, used, previous);
  }
  assert.deepEqual(run().map(e => e.kind), ["refill"]);
});

test("late replays of an expired schedule cannot revoke an earlier confirmed recovery", t => {
  const { point, run } = fixture(t);
  const old = anchor + 2 * HOUR;
  point(anchor - HOUR, 55, old);
  point(anchor, 1, next);
  point(anchor + 15 * MINUTE, 2, next);
  point(anchor + 3 * HOUR, 55, old);
  assert.deepEqual(run().map(e => e.kind), ["early"]);
});

test("separate days of real consumption can earn separate refills before the same deadline", t => {
  const { point, run } = fixture(t);
  for (const [offset, used] of [[-1, 66], [0, 0], [1, 1], [10, 4], [17, 28], [24, 47], [26, 0], [27, 0]]) {
    point(anchor + offset * HOUR, used, previous);
  }
  assert.deepEqual(run(undefined, new Date(anchor + 28 * HOUR)).map(e => [e.kind, e.beforeRemaining]),
    [["refill", 53], ["refill", 34]]);
});

test("decimal percentages exactly at the five and three point thresholds count", t => {
  const { point, run } = fixture(t);
  point(anchor - HOUR, 8.2, previous);
  point(anchor, 3.2, previous);
  point(anchor + 10 * MINUTE, 5.2, previous);
  assert.deepEqual(run().map(e => e.kind), ["refill"]);
});

test("date labels, zone-less times, impossible dates and nonpositive caps never confirm recoveries", t => {
  const { point, run } = fixture(t);
  const cases = [["2026-12-28", null], ["2026-12-28T00:00:00", null], [iso(previous), 0], [iso(previous), -1]];
  const sources = cases.map(([reset, limit], i) => {
    const id = "sample--" + i;
    point(anchor - MINUTE, 30, reset, { id, limit });
    point(anchor, 1, reset, { id, limit });
    point(anchor + 10 * MINUTE, 2, reset, { id, limit });
    return source(id);
  });
  const feb = Date.parse("2027-02-27T12:00:00Z");
  for (const [m, used] of [[-20, 51], [0, 0], [10, 2]]) point(feb + m * MINUTE, used, "2027-02-29T00:00:00Z");
  assert.deepEqual(run(sources), []);
  assert.deepEqual(run(undefined, new Date(feb + HOUR)), []);
});

test("confirmation needs independent valid data before the old deadline and tolerates exact bounds", t => {
  const { point, run } = fixture(t);
  const events = [];
  const sources = [
    [2 * MINUTE - 1, 2 * HOUR, false], [2 * MINUTE, 2 * HOUR, true],
    [6 * HOUR, 10 * HOUR, true], [6 * HOUR + 1, 10 * HOUR, false],
    [2 * HOUR, 2 * HOUR, false], [10 * MINUTE, HOUR, false], [10 * MINUTE, HOUR + 1, true],
  ].map(([lag, old, accepted], i) => {
    const id = "codex--" + i;
    const at = anchor - MINUTE;
    point(at - HOUR, 90, at + old, { id });
    point(at, 1, next, { id });
    point(at + lag, 2, next, { id });
    if (accepted) events.push(id);
    return source(id);
  });
  assert.deepEqual(run(sources).map(e => e.providerId), events);
});

test("malformed and stale cards cannot shadow the same account's live reading", t => {
  const { point, run } = fixture(t);
  point(anchor - HOUR, 40, previous);
  point(anchor, 1, next);
  point(anchor + 10 * MINUTE, 2, next);
  const bad = [source("codex", { stale: true }), source("codex", { isStale: true }),
    source("codex", { windows: {} }), source("codex", { windows: [{ id: {}, durationSeconds: 604800 }] })];
  assert.deepEqual(run(bad), []);
  assert.equal(run([...bad, source("codex")]).length, 1);
});

test("the recent weekly view includes all accounts, true seven-day windows and legacy weekly aliases only", t => {
  const { db, point, run } = fixture(t);
  const providers = [];
  const expected = [];
  for (const [id, window, durationSeconds, selected] of [
    ["codex", "weekly", 604800, true], ["claude", "weekly", 604800, true],
    ["grok", "weekly", 604800, true], ["opencode-go", "weekly", 604800, true],
    ["kimi--a", "monthly", 2592000, false], ["kimi--b", "weekly", 604800, true],
    ["antigravity--a", "ag_gemini_weekly", 604800, true], ["antigravity--b", "gemini_weekly", undefined, true],
    ["custom", "seven_day", 604800, true], ["daily", "daily", 86400, false], ["session", "five_hour", 18000, false],
  ]) {
    const reset = anchor + 2 * HOUR;
    point(anchor - HOUR, 50, reset, { id, window });
    point(anchor, 1, reset, { id, window });
    point(anchor + 10 * MINUTE, 2, reset, { id, window });
    if (selected) expected.push(id);
    providers.push(source(id, { windows: [{ id: window, durationSeconds }] }));
  }
  const recent = localResetEvents(db, providers, now, { recentWeekly: true });
  assert.deepEqual(recent.events.map(e => e.providerId), expected);
  assert.deepEqual(localResetEvents(db, providers, now, { recentWeekly: "true" }).events, run(providers));
  assert.ok(run(providers).some(e => e.windowId === "monthly"));
});

test("recent weekly includes the exact 24h boundary with its preceding evidence and excludes future confirmations", t => {
  const { db, point, run } = fixture(t);
  const providers = [];
  const at = +now - DAY;
  for (const [id, time] of [["exact", at], ["older", at - 1], ["future", +now - MINUTE]]) {
    point(time - 12 * HOUR, 43, time + DAY, { id });
    point(time, 1, time + 7 * DAY, { id });
    point(time + 10 * MINUTE, 2, time + 7 * DAY, { id });
    providers.push(source(id));
  }
  assert.deepEqual(run(providers).map(e => e.providerId), ["exact", "older"]);
  assert.deepEqual(localResetEvents(db, providers, now, { recentWeekly: true }).events.map(e => e.providerId), ["exact"]);
});

test("recent weekly scans a bounded range of weekly buckets without touching monthly or session history", t => {
  const { db, point } = fixture(t);
  const card = source("codex", { windows: [{ id: "monthly" }, { id: "weekly", durationSeconds: 604800 },
    { id: "five_hour", durationSeconds: 18000 }] });
  const count = 31 * 24 * 12;
  const first = +now - count * 5 * MINUTE;
  db.database.exec("BEGIN");
  for (let i = 0; i < count; i++) {
    const time = first + i * 5 * MINUTE;
    const phase = i % (7 * 24 * 12);
    point(time, phase / (7 * 24 * 12) * 100, time + 7 * DAY - phase * 5 * MINUTE);
  }
  db.database.exec("COMMIT");
  const calls = [];
  const observed = { database: { prepare(sql) {
    const query = db.database.prepare(sql);
    return { all(...args) {
      const rows = query.all(...args);
      calls.push({ window: args[1], rows: rows.length });
      return rows;
    } };
  } } };
  const start = performance.now();
  const recent = localResetEvents(observed, [card], now, { recentWeekly: true });
  t.diagnostic(`${count} samples, ${calls[0]?.rows} read, ${(performance.now() - start).toFixed(1)} ms`);
  assert.deepEqual(recent.events, []);
  assert.deepEqual(calls.map(c => c.window), ["weekly"]);
  assert.ok(calls[0].rows >= 288 && calls[0].rows <= 576);
});

test("a refill just before the 24h cut suppresses its duplicate in both views", t => {
  const { db, point, run } = fixture(t);
  const at = +now - DAY;
  for (const [offset, used] of [[-6, 43], [-5, 1], [-4, 2], [-1, 40], [1, 0], [2, 1]]) {
    point(at + offset * HOUR, used, previous);
  }
  assert.deepEqual(run().map(e => e.observedAt), [iso(at - 5 * HOUR)]);
  assert.deepEqual(localResetEvents(db, [source("codex")], now, { recentWeekly: true }).events, []);
});

test("a moving deadline must stop moving once first use pins the new cycle", t => {
  const { point, run } = fixture(t);
  point(anchor - HOUR, 75, previous);
  point(anchor - MINUTE, 0, next - MINUTE);
  point(anchor, 1, next);
  point(anchor + 15 * MINUTE, 2, next + 15 * MINUTE);
  assert.deepEqual(run(), []);
});

test("invalid clocks, epoch 0, far-future dates and non-numeric durations return safely and cache statements", t => {
  const { db, point } = fixture(t);
  point(anchor - HOUR, 60, previous);
  point(anchor, 1, next);
  point(anchor + 10 * MINUTE, 2, next);

  for (const badNow of [null, 0, -1000, NaN, new Date(1e15), "not-a-date"]) {
    assert.deepEqual(localResetEvents(db, [source("codex")], badNow), { events: [] });
  }
  assert.deepEqual(
    localResetEvents(db, [source("codex", { windows: [{ id: "custom", durationSeconds: true }] })], now),
    { events: [] },
  );

  let prepares = 0;
  const wrapped = {
    database: {
      prepare(sql) {
        prepares += 1;
        return db.database.prepare(sql);
      },
    },
  };
  assert.equal(localResetEvents(wrapped, [source("codex")], now).events.length, 1);
  assert.equal(localResetEvents(wrapped, [source("codex")], now).events.length, 1);
  assert.equal(prepares, 1);
});
