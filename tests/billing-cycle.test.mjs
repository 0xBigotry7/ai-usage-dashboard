import assert from "node:assert/strict";
import test from "node:test";
import { providerMonth, quotaTimestamp, withBillingCycles } from "../collector/billing-cycle.mjs";
import { HistoryStore } from "../collector/history.mjs";
import { normalizeKimiUsage } from "../collector/providers/kimi.mjs";
import { normalizeOpenCodeGoUsage } from "../collector/providers/opencode-go.mjs";

const DAY = 86_400;
const boundary = "2040-02-15T00:00:00.000Z";
const before = "2040-02-14T23:55:00.000Z";
const after = "2040-02-15T00:05:00.000Z";
const next = "2040-03-15T00:00:00.000Z";

function card(id, updatedAt, resetsAt) {
  return {
    id, state: "ready", updatedAt,
    windows: [{ id: "monthly", durationSeconds: 30 * DAY, usedPercent: 21, resetsAt }],
  };
}

function memory(t) {
  const history = new HistoryStore(":memory:");
  t.after(() => history.close());
  return history;
}

function read(provider, history) {
  const time = new Date(provider.updatedAt);
  history?.save?.([provider], time);
  return withBillingCycles([provider], history, time)[0].windows[0];
}

test("a subscription end alone never implies a calendar month or a measured 30 days", () => {
  for (const id of ["kimi", "opencode-go", "other"]) {
    const provider = card(id, after, next);
    assert.deepEqual(read(provider, {}), provider.windows[0]);
  }
});

test("Kimi and OpenCode Go use a supplied meter start before history", (t) => {
  const history = memory(t);
  const start = "2040-02-14T08:00:00+08:00";
  const kimi = normalizeKimiUsage({
    usages: { limit_month_total: { used_ratio: 0.2, start_time: start, reset_time: next } },
  }, { updatedAt: after });
  const go = normalizeOpenCodeGoUsage({
    monthly: { percent: 20, startsAt: start, resetsAt: next },
  }, after);
  for (const provider of [kimi, go]) {
    read(card(provider.id, before, boundary), history);
    const window = read(provider, history);
    assert.equal(window.cycleSource, "provider");
    assert.equal(window.cycleStartAt, "2040-02-14T00:00:00.000Z");
    assert.equal(window.durationSeconds, 30 * DAY);
  }
});

test("date labels, impossible lengths and future starts are not trusted", () => {
  for (const start of ["2040-02-15", "2040-02-15T00:00:00", "2039-12-01T00:00:00Z", "2040-02-16T00:00:00Z"]) {
    const provider = normalizeKimiUsage({
      usages: { limit_month_total: { used_ratio: 0.2, start_time: start, reset_time: next } },
    }, { updatedAt: after });
    assert.equal(read(provider, {}).cycleSource, undefined);
  }
});

test("observed transitions are account- and window-specific, including a leap month", (t) => {
  const history = memory(t);
  read(card("kimi--a", before, boundary), history);
  const other = card("kimi--b", before, boundary);
  other.windows[0].id = "weekly";
  read(other, history);
  for (const id of ["kimi", "kimi--b", "opencode-go"]) {
    assert.equal(read(card(id, after, next), history).cycleSource, undefined);
  }
  const provider = card("kimi--a", after, next);
  const window = read(provider, history);
  assert.equal(window.cycleSource, "history");
  assert.equal(window.cycleStartAt, boundary);
  assert.equal(window.durationSeconds, 29 * DAY);
  assert.equal(provider.windows[0].durationSeconds, 30 * DAY);
});

test("a 31-day cycle survives history pruning and is removed on expiry", (t) => {
  const history = memory(t);
  const first = "2040-01-15T00:00:00.000Z";
  read(card("opencode-go", "2040-01-14T23:54:00.000Z", first), history);
  const window = read(card("opencode-go", "2040-01-15T00:04:00.000Z", boundary), history);
  assert.equal(window.durationSeconds, 31 * DAY);
  history.database.exec("DELETE FROM usage_history");
  assert.equal(read(card("opencode-go", before, boundary), history).cycleStartAt, first);
  withBillingCycles([], history, new Date(boundary));
  assert.equal(history.database.prepare("SELECT count(*) AS n FROM monthly_cycles").get().n, 0);
});

test("an early change, offline gap or invalid span is not a normal rollover", (t) => {
  for (const [oldAt, newAt, end] of [
    ["2040-02-14T23:45:00Z", before, next],
    ["2040-02-10T23:45:00Z", after, next],
    [before, after, "2040-02-20T00:00:00Z"],
  ]) {
    const history = memory(t);
    read(card("kimi", oldAt, boundary), history);
    assert.equal(read(card("kimi", newAt, end), history).cycleSource, undefined);
    assert.equal(read(card("kimi", "2040-02-16T00:05:00Z", end), history).cycleSource, undefined);
  }
});

test("only confirmed UTC calendar sources use the actual 28/29/30/31 days", () => {
  for (const [month, days] of [["2039-02", 28], ["2040-02", 29], ["2040-04", 30], ["2040-12", 31]]) {
    const start = month + "-01T00:00:00.000Z";
    const end = new Date(Date.parse(start) + days * DAY * 1000).toISOString();
    const at = month + "-02T00:00:00.000Z";
    for (const id of ["github-copilot--work", "openrouter"]) {
      const window = read(card(id, at, end), null);
      assert.equal(window.cycleSource, "calendar");
      assert.equal(window.cycleStartAt, start);
      assert.equal(window.durationSeconds, days * DAY);
    }
    assert.equal(read(card("kimi", at, end), null).cycleSource, undefined);
  }
  assert.equal(read(card("openrouter", after, next), null).cycleSource, undefined);
});

test("bad history, stale data and expired monthly windows leave readings intact", () => {
  const provider = card("kimi", after, next);
  assert.deepEqual(read(provider, { database: {} }), provider.windows[0]);
  const utc = card("github-copilot", after, "2040-03-01T00:00:00Z");
  for (const extra of [{ historyOnly: true }, { stale: true }, { state: "error" }]) {
    assert.deepEqual(read({ ...utc, ...extra }, {}), utc.windows[0]);
  }
  assert.deepEqual(withBillingCycles([utc], {}, new Date(next))[0], utc);
});

test("the measured span reaches the dial, and its reference dates stay off cloud sync", async (t) => {
  const {withGauges} = await import("../collector/gauge.mjs");
  const {outboundSnapshot} = await import("../collector/outbound-snapshot.mjs");
  const history = memory(t);
  read(card("kimi", before, boundary), history);
  const sample = card("kimi", after, next);
  sample.name = "Kimi Code";
  history.save([sample], new Date(after));
  const providers = withGauges(withBillingCycles([sample], history, new Date(after)));
  const ring = providers[0].gauge.pools[0].rings[0];
  assert.equal(ring.cycleStartAt, boundary);
  assert.equal(ring.cycleSource, "history");
  assert.equal(ring.durationSeconds, 29 * DAY);
  const sent = outboundSnapshot({providers, collector: {state:"online"},generatedAt:after});
  assert.equal(sent.providers.length, 1);
  assert.equal("cycleStartAt" in sent.providers[0].windows[0], false);
  assert.equal("cycleSource" in sent.providers[0].windows[0], false);
});

test("a later explicit start supersedes an estimate and survives its omission on the next reading", t => {
  const history = memory(t);
  assert.equal(read(card("kimi", after, next), history).cycleSource, undefined);
  const official = card("kimi", "2040-02-15T00:10:00Z", next);
  official.windows[0].cycleStartAt = boundary;
  assert.equal(read(official, history).cycleSource, "provider");
  const snapshot = read(card("kimi", "2040-02-16T00:10:00Z", next), history);
  assert.equal(snapshot.cycleStartAt, boundary);
  assert.equal(snapshot.cycleSource, "history");
  assert.equal(snapshot.durationSeconds, 29 * DAY);
  assert.equal(read(card("kimi--b", "2040-02-16T00:10:00Z", next), history).cycleSource, undefined);
  assert.equal(read(card("kimi", "2040-02-17T00:10:00Z", "2040-03-16T00:00:00Z"), history).cycleSource, undefined);
});

test("equivalent reset formats cannot hide a normal transition in an older database", t => {
  const history = memory(t);
  const row = (at, reset) => history.insert.run("opencode-go", "monthly", 1, null, null, null, reset,
    at, Math.floor(Date.parse(at) / 300_000));
  row(before, "2040-02-15T08:00:00+08:00");
  row(after, "2040-03-15T08:00:00+08:00");
  const live = card("opencode-go", "2040-02-15T00:10:00Z", "2040-03-15T00:00:00Z");
  const measured = read(live, history);
  assert.equal(measured.cycleSource, "history");
  assert.equal(measured.cycleStartAt, boundary);
});

test("a plan size change or a meter missing at rollover cannot establish a measured period", t => {
  for (const priorLimit of [50, null]) {
    const history = memory(t);
    const earlier = card("kimi", before, boundary);
    earlier.windows[0].limit = priorLimit;
    read(earlier, history);
    const latest = card("kimi", after, next);
    latest.windows[0].limit = 100;
    assert.equal(read(latest, history).cycleSource, undefined);
  }
});

test("an explicit monthly cycle supports both epoch units, DST and fractional seconds", () => {
  const start = Date.parse(boundary);
  for (const span of [28 * DAY - 3600, 31 * DAY + 3600, 30 * DAY + 0.125]) {
    const end = start + span * 1000;
    assert.deepEqual(providerMonth(start / 1000, end, start + 1000), {
      cycleSource: "provider", cycleStartAt: boundary, durationSeconds: span,
    });
  }
  for (const bad of ["2040-02-14T24:00:00Z", "2040-02-30T00:00:00Z", "2040-02-15T00:00:00", 1e40, 0, null]) {
    assert.equal(providerMonth(bad, next, after), null);
  }
});

test("read-only history does not block a live explicitly measured month", t => {
  const history = memory(t);
  history.database.exec("PRAGMA query_only = ON");
  const provider = card("opencode-go", after, next);
  provider.windows[0].cycleStartAt = boundary;
  const actual = withBillingCycles([provider], history, new Date(after))[0].windows[0];
  assert.equal(actual.cycleSource, "provider");
  assert.equal(actual.durationSeconds, 29 * DAY);
});

test("quotaTimestamp rejects epoch 0, negative numbers, impossible offsets, non-leap centuries and >9999 years", () => {
  for (const bad of [
    0, -1, -1e12, 1e15, NaN, Infinity, null, undefined, {},
    "1969-12-31T23:59:59Z", "0000-02-29T00:00:00Z", "2100-02-29T00:00:00Z",
    "2040-02-15T12:99:00Z", "2040-02-15T12:00:60Z", "2040-02-15T12:00:00+25:00",
    "9999-12-31T23:59:59.999-23:59",
  ]) {
    assert.equal(Number.isNaN(quotaTimestamp(bad)), true, `expected NaN for ${String(bad)}`);
  }
  assert.equal(quotaTimestamp("2000-02-29T00:00:00Z"), Date.UTC(2000, 1, 29));
  assert.equal(quotaTimestamp("2040-02-29T00:00:00Z"), Date.UTC(2040, 1, 29));
  assert.deepEqual(withBillingCycles(null, null, null), []);
  const sample = card("kimi", after, next);
  assert.deepEqual(withBillingCycles([sample], null, null), [sample]);
});

test("a transient row without resets_at does not poison rollover detection", t => {
  const history = memory(t);
  read(card("kimi", before, boundary), history);
  // Simulate a transient reading right after rollover where the vendor omitted resetsAt.
  history.insert.run("kimi", "monthly", 21, null, null, null, null, "2040-02-15T00:01:00.000Z", Math.floor(Date.parse("2040-02-15T00:01:00.000Z") / 300_000));
  const measured = read(card("kimi", "2040-02-15T00:10:00.000Z", next), history);
  assert.equal(measured.cycleSource, "history");
  assert.equal(measured.cycleStartAt, boundary);
  assert.equal(measured.durationSeconds, 29 * DAY);
});
