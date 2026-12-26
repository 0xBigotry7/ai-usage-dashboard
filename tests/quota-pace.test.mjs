import assert from "node:assert/strict";
import test from "node:test";
import { quotaBurnForecast, quotaPace } from "../lib/quota-pace.ts";

const t = Date.parse("2028-02-01T00:00:00Z");
const window = { usedPercent: 72, durationSeconds: 604800, resetsAt: new Date(t + 302400000).toISOString() };

test("a pace bead compares the rounded remaining amount to the remaining time", () => {
  assert.deepEqual(quotaPace(window, t), { share: .5, target: 50, approximate: false, delta: 22 });
  assert.equal(quotaPace({ ...window, usedPercent: 16 }, t).delta, -34);
  assert.equal(quotaPace({ ...window, usedPercent: 50.2 }, t).delta, 0);
});

test("an inactive, malformed or stale window has no marker", () => {
  for (const overrides of [
    { usedPercent: null }, { usedPercent: 101 }, { usedPercent: NaN },
    { durationSeconds: 0 }, { durationSeconds: Infinity }, { durationSeconds: 7200 },
    { resetsAt: new Date(t).toISOString() }, { resetsAt: null }, { resetsAt: "2028-02-03" },
    { resetsAt: "2028-02-02T00:00:00" }, { resetDate: "2028-02-03" },
    { cycleStartAt: "2028-01-01T00:00:00Z" },
  ]) assert.equal(quotaPace({ ...window, ...overrides }, t), null);
});

test("a measured month can be 28–31 days, including an exact 30", () => {
  for (const days of [28, 29, 30, 31]) {
    const meter = { ...window, durationSeconds: days * 86400, resetsAt: new Date(t + days * 86400000).toISOString() };
    const exact = quotaPace({ ...meter, cycleStartAt: new Date(t).toISOString() }, t + days * 43200000);
    assert.equal(exact.share, .5);
    assert.equal(exact.approximate, false);
    assert.equal(quotaPace(meter, t).approximate, days === 30);
  }
});

test("non-finite clocks, overflowing spans, invalid types, and boundaries never produce NaN or Infinity", () => {
  assert.equal(quotaPace(null, t), null);
  for (const badNow of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.equal(quotaPace(window, badNow), null);
  }
  for (const overrides of [
    { usedPercent: -0.1 },
    { usedPercent: Number.POSITIVE_INFINITY },
    { durationSeconds: -60 },
    { durationSeconds: 1e306 },
    { durationSeconds: "604800" },
    { resetsAt: t + 302400000 },
    { cycleStartAt: t },
    { cycleStartAt: new Date(t + 1000).toISOString() },
  ]) {
    assert.equal(quotaPace({ ...window, ...overrides }, t), null, JSON.stringify(overrides));
  }
  // Exact 0% and 100% usage boundaries stay finite and clean.
  assert.deepEqual(quotaPace({ ...window, usedPercent: 0 }, t), {
    share: 0.5, approximate: false, target: 50, delta: -50,
  });
  assert.deepEqual(quotaPace({ ...window, usedPercent: 100 }, t), {
    share: 0.5, approximate: false, target: 50, delta: 50,
  });
});

test("quotaBurnForecast projects exhaustion and safe daily/hourly budget only when genuinely over pace", () => {
  // Halfway through a 7-day window (3.5d elapsed, 3.5d left), 70% used (30% left):
  // burn rate = 20%/day -> exhausts in 1.5d (< 3.5d left), safe budget = 30 / 3.5%/day.
  const weeklyForecast = quotaBurnForecast({ ...window, usedPercent: 70 }, t);
  assert.ok(weeklyForecast);
  assert.equal(weeklyForecast.status, "ahead");
  assert.equal(weeklyForecast.approximate, false);
  assert.equal(Math.round(weeklyForecast.exhaustsInMs), Math.round(1.5 * 86_400_000));
  assert.equal(weeklyForecast.exhaustsAt, t + weeklyForecast.exhaustsInMs);
  assert.ok(weeklyForecast.exhaustsAt < Date.parse(window.resetsAt));
  assert.equal(weeklyForecast.safeBudgetPerHour, null);
  assert.ok(Math.abs(weeklyForecast.safeBudgetPerDay - 30 / 3.5) < 1e-9);

  // Short <=24h window (5 hours = 18000s, 2h elapsed, 3h left), 60% used (40% left):
  // exhausts in 2h * (40/60) = 1h 20m (< 3h left), safe hourly budget = 40 / 3%/hr.
  const fiveHour = {
    usedPercent: 60,
    durationSeconds: 18_000,
    resetsAt: new Date(t + 3 * 3_600_000).toISOString(),
  };
  const hourlyForecast = quotaBurnForecast(fiveHour, t);
  assert.ok(hourlyForecast);
  assert.equal(hourlyForecast.status, "ahead");
  assert.equal(hourlyForecast.safeBudgetPerDay, null);
  assert.equal(Math.round(hourlyForecast.exhaustsInMs), Math.round((4 / 3) * 3_600_000));
  assert.ok(Math.abs(hourlyForecast.safeBudgetPerHour - 40 / 3) < 1e-9);

  // Unanchored 30-day cycle past 10% elapsed and over pace marks approximate: true.
  const approxMonth = {
    usedPercent: 50,
    durationSeconds: 30 * 86_400,
    resetsAt: new Date(t + 20 * 86_400_000).toISOString(),
  };
  const monthForecast = quotaBurnForecast(approxMonth, t);
  assert.ok(monthForecast);
  assert.equal(monthForecast.approximate, true);
  assert.ok(monthForecast.safeBudgetPerDay > 0);

  // Suppressed when under pace, on pace, <15% used, <10% elapsed, already at 100%, or unstarted 31d month.
  for (const suppressed of [
    { ...window, usedPercent: 30 }, // under pace
    { ...window, usedPercent: 50 }, // exactly on pace
    { ...window, usedPercent: 14.9, resetsAt: new Date(t + 540_000_000).toISOString() }, // <15% used
    { ...window, usedPercent: 30, resetsAt: new Date(t + 0.91 * 604_800_000).toISOString() }, // <10% elapsed
    { ...window, usedPercent: 100 }, // remainingPercent === 0 (already exhausted)
    { usedPercent: 40, durationSeconds: 30 * 86_400, resetsAt: new Date(t + 30.5 * 86_400_000).toISOString() }, // elapsed <= 0
  ]) {
    assert.equal(quotaBurnForecast(suppressed, t), null, JSON.stringify(suppressed));
  }
});
