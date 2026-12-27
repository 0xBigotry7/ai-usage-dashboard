import assert from "node:assert/strict";
import test from "node:test";
import { buildForecasts } from "./forecast.mjs";

const now = Date.parse("2026-04-15T15:00:00Z");
const hour = 3_600_000;
const ago = (hours) => new Date(now - hours * hour).toISOString();
const codex = { provider: "codex", asOf: ago(2), p24: 0.14, p48: 0.26, sampleSize: 25 };
const forecast = { forecasts: [codex] };
const joint = {
  scope: "global_or_new_banked", updated_at: ago(1), pace: { sample: 4 },
  probabilities: { raw_24h: 0.176, raw_48h: 0.322, commitment_floor_percent: 93 },
  display_signal: { score: { value: 93 } },
};

test("Codex uses the newest cadence estimate and never the announcement signal", () => {
  const odds = { reset_outlook: joint, probabilities: { raw_24h: 0.1, raw_48h: 0.19 } };
  assert.deepEqual(buildForecasts({ forecast, odds }, now), [{
    provider: "codex", asOf: ago(1), p24: 18, p48: 32,
    scope: "full_or_banked", source: "codex", lowConfidence: true, samples: 4,
  }]);
  for (const change of [
    { updated_at: ago(3) },
    { scope: "unknown" },
    { probabilities: { commitment_floor_percent: 93, rounded_24h: 93, rounded_48h: 99 } },
  ]) {
    odds.reset_outlook = { ...joint, ...change };
    assert.deepEqual(buildForecasts({ forecast, odds }, now), [{
      provider: "codex", asOf: ago(2), p24: 14, p48: 26,
      scope: "full", source: "ai", lowConfidence: true, samples: 25,
    }]);
  }
});

test("AI Resets reports distinct scopes and sample counts, including zero probability", () => {
  const forecasts = [
    { ...codex, provider: "claude", confidence: "Medium", backtest: { edge: -0.01 } },
    { ...codex, provider: "grok", sampleSize: undefined, p24: 0, p48: 1 },
    { ...codex, provider: "unknown" },
    { ...codex, provider: "claude", asOf: ago(3), p24: 0.25 },
  ];
  assert.deepEqual(buildForecasts({ forecast: { forecasts } }, now), [
    { provider: "claude", asOf: ago(2), p24: 14, p48: 26,
      scope: "full_or_banked", source: "ai", lowConfidence: true, samples: 25 },
    { provider: "grok", asOf: ago(2), p24: 0, p48: 100,
      scope: "full", source: "ai", lowConfidence: true, samples: null },
  ]);
});

test("missing, stale, future and malformed models do not create synthetic odds", () => {
  const forecasts = [
    null, {}, ...[
      { asOf: ago(13) }, { asOf: ago(-1) }, { asOf: "2026-04-15" },
      { p24: -0.05 }, { p48: 1.2 }, { p48: 0.1 }, { p24: "0.07" },
      { p24: null }, { p48: NaN }, { sampleSize: 0 },
    ].map((patch) => ({ ...codex, ...patch })),
  ];
  const odds = { reset_outlook: { ...joint, updated_at: ago(15) } };
  assert.deepEqual(buildForecasts({ forecast: { forecasts }, odds }, now), []);
  assert.deepEqual(buildForecasts({ ai: {}, si: {}, timeline: {} }, now), []);
  assert.deepEqual(buildForecasts(null, now), []);
});

const event = (days) => ({
  provider: "gemini", headline: "Antigravity", kind: "hard-reset", evidence: "verified", publishedAt: ago(days * 24),
});

test("Antigravity counts verified UTC days and adjacent pairs only once", () => {
  const ai = {
    checkedAt: ago(1),
    items: [
      ...[100, 90, 31, 30, 29, 1, 1, 0, -2].map(event),
      null, { ...event(13), headline: "Gemini App" }, { ...event(9), provider: "codex" }, { ...event(10), evidence: "reported" },
      { ...event(11), kind: "banked-reset" }, { ...event(12), publishedAt: null },
    ],
  };
  // Five reset days, six adjacent pairs. The boundary days each touch one pair.
  assert.deepEqual(buildForecasts({ ai }, now), [{
    provider: "gemini", asOf: ago(1), p24: 6, p48: 7,
    scope: "full", source: "history", lowConfidence: true, samples: 5,
  }]);
});

test("omit the historical estimate for short, sparse or outdated ledgers", () => {
  for (const [age, days] of [[1, [3, 4, 5]], [1, [92, 1, 2]], [20, [99, 2, 3, 4]]]) {
    const ai = { checkedAt: ago(age), items: days.map(event) };
    assert.deepEqual(buildForecasts({ ai }, now), []);
  }
});

test("non-finite or string backtest edges keep lowConfidence and zero probabilities stay unsigned", () => {
  const forecasts = [
    { ...codex, provider: "claude", confidence: "High", sampleSize: 20, backtest: { edge: "1" }, p24: -0, p48: 0 },
    { ...codex, provider: "grok", confidence: "High", sampleSize: 20, backtest: { edge: Infinity }, p24: 0.1, p48: 0.2 },
  ];
  const result = buildForecasts({ forecast: { forecasts } }, now);
  assert.equal(result.length, 2);
  assert.equal(result[0].lowConfidence, true);
  assert.equal(Object.is(result[0].p24, 0), true);
  assert.equal(result[1].lowConfidence, true);
  // Boundary-packed Antigravity reset days still maintain 0 <= p24 <= p48 <= 100.
  const packed = { checkedAt: ago(1), items: [95, 1, 2, 3, 88, 89, 90].map(event) };
  const [ag] = buildForecasts({ ai: packed }, now);
  assert.ok(ag.p24 >= 0 && ag.p24 <= ag.p48 && ag.p48 <= 100);
});

test("active verified official announcements take precedence over historical cadence baselines", () => {
  const realNow = Date.parse("2026-12-27T09:08:00.000Z");
  const odds = {
    updated_at: "2026-12-27T09:06:48.501Z",
    reset_outlook: {
      scope: "global_or_new_banked",
      updated_at: "2026-12-27T09:06:48.501Z",
      mode: "announced",
      pace: { sample: 4 },
      probabilities: { raw_24h: 0.1795, raw_48h: 0.3268, commitment_floor_percent: 83 },
    },
  };
  const events = [{
    id: "codex:x:2136995950824673692",
    provider: "codex",
    kind: "full",
    announcedAt: "2026-12-27T01:21:52.000Z",
    scheduledAt: "2026-12-28T00:00:00.000Z",
    observedAt: null,
    provisional: true,
    sources: ["si", "ai", "codex"],
    conflict: false,
    signalScore: 83,
  }];
  const [within24h] = buildForecasts({ odds }, realNow, events);
  assert.equal(within24h.p24, 83);
  assert.equal(within24h.p48, 83);
  assert.equal(within24h.lowConfidence, false);
  assert.equal(within24h.basis, "official_announcement");
  assert.equal(within24h.historicalP24, 18);
  assert.equal(within24h.historicalP48, 33);

  // When deadline is 30 hours away, only p48 lifts while p24 keeps historical baseline.
  const laterEvent = [{ ...events[0], scheduledAt: "2026-12-28T15:08:00.000Z" }];
  const [within48h] = buildForecasts({ odds }, realNow, laterEvent);
  assert.equal(within48h.p24, 18);
  assert.equal(within48h.p48, 83);
  assert.equal(within48h.basis, "official_announcement");

  // Once observed or conflicted, forecast falls back cleanly to pure historical cadence.
  const observedEvent = [{ ...events[0], observedAt: "2026-12-27T09:05:00.000Z" }];
  const [afterReset] = buildForecasts({ odds }, realNow, observedEvent);
  assert.equal(afterReset.p24, 18);
  assert.equal(afterReset.p48, 33);
  assert.equal(afterReset.basis, undefined);
});
