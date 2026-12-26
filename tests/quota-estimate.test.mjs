import assert from "node:assert/strict";
import test from "node:test";
import { estimateWeeklyQuotaTokens } from "../collector/quota-estimate.mjs";

const subscription = { id: "demo", label: "Demo", capacityTokens: "1000000" };
const weekly = { id: "weekly", usedPercent: 25, durationSeconds: 604800 };
const estimate = (capacityTokens, window = weekly) =>
  estimateWeeklyQuotaTokens([window], { ...subscription, capacityTokens });

test("a calibrated week cannot price a monthly or short quota", () => {
  const windows = [{ id: "monthly", usedPercent: 50 }, { id: "five_hour", usedPercent: 25 }];
  assert.equal(estimateWeeklyQuotaTokens(windows, subscription), null);
  assert.equal(estimateWeeklyQuotaTokens([...windows, { ...weekly, durationSeconds: 2592000 }], subscription), null);
  const result = estimateWeeklyQuotaTokens([...windows, weekly], subscription);
  assert.equal(result.periodId, "weekly_quota");
  assert.equal(result.totalTokens, 250000);
  assert.deepEqual(result.models.map(m => m.windowId), ["weekly"]);
});

test("calibration requires positive safe whole tokens and decimal digits in an environment string", t => {
  t.mock.method(console, "warn", () => {});
  for (const capacity of [0, -100, 0.2, 1.5, true, ["100"], "0x100", "2e7", "1.5",
    "1_000", "10M", "9007199254740992", Number.MAX_SAFE_INTEGER + 1]) assert.equal(estimate(capacity), null);
  assert.equal(estimate(" 1000000 ").totalTokens, 250000);
  assert.equal(estimate(1000000).totalTokens, 250000);
});

test("invalid configuration is reported once without echoing arbitrary environment contents", t => {
  const warn = t.mock.method(console, "warn", () => {});
  const configured = capacityTokens => estimateWeeklyQuotaTokens([weekly], {
    ...subscription, label: "Warning demo", capacityTokens,
  });
  for (const capacity of [null, undefined, "", " "]) assert.equal(configured(capacity), null);
  assert.equal(warn.mock.callCount(), 0);
  for (let i = 0; i < 3; i++) assert.equal(configured("synthetic-private-value"), null);
  assert.equal(warn.mock.callCount(), 1);
  assert.doesNotMatch(warn.mock.calls[0].arguments[0], /synthetic-private-value/);
});

test("invalid or absent meter values are not converted into fabricated zero or full use", () => {
  for (const value of [null, undefined, NaN, Infinity, "20", -1, 101]) {
    assert.equal(estimate(1000, { ...weekly, usedPercent: value }), null);
  }
  for (const input of [null, {}, [null], []]) assert.equal(estimateWeeklyQuotaTokens(input, subscription), null);
  assert.equal(estimate(1000, { ...weekly, usedPercent: 0 }).totalTokens, 0);
});

test("decimal half-tokens round up and a full safe-integer calibration is exact", () => {
  assert.equal(estimate(250, { ...weekly, usedPercent: 64.6 }).totalTokens, 162);
  for (const capacity of [Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER - 6]) {
    assert.equal(estimate(capacity, { ...weekly, usedPercent: 100 }).totalTokens, capacity);
  }
});

test("model conversions stay separate from the combined allowance and exclude non-weekly data", () => {
  const result = estimateWeeklyQuotaTokens([weekly, { id: "weekly_extra", usedPercent: 60 },
    { id: "monthly", durationSeconds: 2592000, usedPercent: 10 }], { ...subscription, scopedModels: [
    { id: "extra", label: "Extra", windowId: "weekly_extra", capacityTokens: 1000 },
    { id: "other", label: "Other", windowId: "monthly", capacityTokens: 1000 },
  ] });
  assert.equal(result.totalTokens, 250000);
  assert.deepEqual(result.models.map(m => [m.id, m.countedInTotal, m.estimatedTokens]),
    [["demo", true, 250000], ["extra", false, 600]]);
});

test("handles missing config, normalizes -0, and preserves BigInt precision for multi-decimal percents", () => {
  assert.equal(estimateWeeklyQuotaTokens([weekly]), null);
  assert.equal(estimateWeeklyQuotaTokens([weekly], null), null);
  const zero = estimate(1000, { ...weekly, usedPercent: -0 });
  assert.equal(Object.is(zero.usedPercent, 0), true);
  assert.equal(zero.totalTokens, 0);
  assert.equal(
    estimate(Number.MAX_SAFE_INTEGER, { ...weekly, usedPercent: 99.99 }).totalTokens,
    Number((BigInt(Number.MAX_SAFE_INTEGER) * 9999n + 5000n) / 10000n),
  );
});
