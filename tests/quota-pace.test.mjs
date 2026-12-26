import assert from "node:assert/strict";
import test from "node:test";
import { quotaPace } from "../lib/quota-pace.ts";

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
