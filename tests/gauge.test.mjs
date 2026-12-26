import assert from "node:assert/strict";
import test from "node:test";
import { branding, buildGauge, withGauges } from "../collector/gauge.mjs";
import { normalizeAntigravityUsage } from "../collector/providers/antigravity.mjs";
import { normalizeOpenCodeGoUsage } from "../collector/providers/opencode-go.mjs";

const window = (id, durationSeconds, usedPercent, extra = {}) =>
  ({ id, label: id, durationSeconds, usedPercent, resetsAt: null, ...extra });
const plan = (id, windows, extra = {}) => ({ id, name: id, state: "ready", windows, ...extra });

test("limits on one allowance become rings, longest window outermost", () => {
  const provider = normalizeOpenCodeGoUsage({ usage: {
    rolling: { status: "ok", percent: 0 }, weekly: { status: "ok", percent: 1 }, monthly: { status: "ok", percent: 82 },
  } });
  const gauge = buildGauge(provider);
  assert.equal(gauge.pools.length, 1);
  assert.deepEqual(gauge.pools[0].rings.map((ring) => ring.tag), ["Mo", "Wk", "5h"]);
  assert.deepEqual(gauge.pools[0].rings.map((ring) => ring.caption), ["This month", "This week", "This session"]);
  assert.equal(gauge.pools[0].rings[0].usedPercent, 82);
  assert.deepEqual(gauge.views, ["concentric", "inside"]);
  assert.equal(gauge.defaultView, "inside");
});

test("a limit read by a second source joins the plan's card and leaves no card of its own", () => {
  const [claude, fable, codex] = withGauges([
    plan("claude", [window("weekly", 604_800, 36.3)]),
    plan("claude-fable", [window("weekly", 604_800, 12)]),
    plan("codex", [window("weekly", 604_800, 91)]),
  ]);
  assert.deepEqual(claude.gauge.pools[0].rings.map((ring) => [ring.tag, ring.source, ring.usedPercent]),
    [["Wk", "claude", 36.3], ["Fable", "claude-fable", 12]]);
  assert.equal(claude.gauge.pools[0].rings[1].caption, "Fable this week");
  assert.equal(claude.gauge.defaultView, "concentric");
  assert.equal(fable.mergedInto, "claude");
  assert.equal(fable.gauge, undefined);
  assert.deepEqual(codex.gauge.views, ["concentric"]);
  assert.equal(codex.mergedInto, undefined);
});

test("a scoped limit stays a card when the plan has no reading to sit beside", () => {
  for (const claude of [plan("claude", [], { state: "auth_error" }), plan("claude", [window("weekly", 604_800, null)])]) {
    const [, fable] = withGauges([claude, plan("claude-fable", [window("weekly", 604_800, 12)])]);
    assert.equal(fable.mergedInto, undefined);
    assert.equal(fable.gauge.pools[0].rings.length, 1);
  }
  const [claude, fable] = withGauges([
    plan("claude", [window("weekly", 604_800, 40)]),
    plan("claude-fable", [], { state: "needs_configuration" }),
  ]);
  assert.equal(claude.gauge.pools[0].rings.length, 1);
  assert.equal(fable.mergedInto, undefined);
});

test("separate allowances in one plan are separate pools, the plan's own first", () => {
  const provider = normalizeAntigravityUsage([
    "Claude and GPT models\tWeekly Limit Remaining\t100%\t",
    "Claude and GPT models\tFive Hour Limit Remaining\t100%\t",
    "Gemini Models\tWeekly Limit Remaining\t100%\t2026-12-23T04:40:00Z",
    "Gemini Models\tFive Hour Limit Remaining\t99%\t2026-12-16T09:40:00Z",
  ].join("\n"));
  const gauge = buildGauge(provider);
  assert.deepEqual(gauge.pools.map((pool) => [pool.name, pool.brand]), [["Gemini", null], ["Claude", "claude"]]);
  assert.deepEqual(gauge.pools.map((pool) => pool.rings.map((ring) => ring.tag)), [["Wk", "5h"], ["Wk", "5h"]]);
  assert.equal(gauge.pools[0].rings[1].usedPercent, 1);
  assert.deepEqual(gauge.views, ["inside", "beside"]);
  assert.equal(gauge.defaultView, "beside");
});

test("a plan with a session limit gets a third ring; a plan without one does not", () => {
  const session = { id: "five_hour", label: "5-hour", durationSeconds: 18_000, usedPercent: 40, resetsAt: null };
  const [withSession] = withGauges([
    plan("claude", [session, window("weekly", 604_800, 20)]),
    plan("claude-fable", [window("weekly", 604_800, 5)]),
  ]);
  assert.deepEqual(withSession.gauge.pools[0].rings.map((ring) => ring.caption), ["This week", "Fable this week", "This session"]);
  assert.deepEqual(withSession.gauge.views, ["concentric", "inside"]);
  const [weekOnly] = withGauges([plan("claude", [window("weekly", 604_800, 20)])]);
  assert.deepEqual(weekOnly.gauge.pools[0].rings.map((ring) => ring.tag), ["Wk"]);
});

test("no gauge without a limit to draw", () => {
  assert.equal(buildGauge(plan("deepseek", [], { billing: "prepaid" })), null);
  assert.equal(buildGauge(plan("openai-api", [])), null);
  assert.equal(buildGauge(plan("kimi", [window("weekly", 604_800, null)])), null);
});

test("at most three rings per pool, and an unknown window keeps its own label", () => {
  const gauge = buildGauge(plan("x", [
    window("daily", 86_400, 5, { label: "Daily" }), window("five_hour", 18_000, 1),
    window("weekly", 604_800, 2), window("monthly", 2_592_000, 3),
  ]));
  assert.deepEqual(gauge.pools[0].rings.map((ring) => ring.tag), ["Mo", "Wk", "Daily"]);
});

test("the installation's name and mark come from the environment, trimmed and bounded", () => {
  assert.deepEqual(branding({}), { name: "AI Usage Dashboard", mark: null });
  assert.deepEqual(branding({ USAGE_HUB_BRAND_NAME: "  Quota Board ", USAGE_HUB_BRAND_MARK: "[QB]" }),
    { name: "Quota Board", mark: "[QB]" });
  assert.equal(branding({ USAGE_HUB_BRAND_MARK: "x".repeat(40) }).mark.length, 16);
});

test("a scoped card stays visible when merging would hide or displace a limit", () => {
  const thin = plan("claude", [window("weekly", 604800, 14)]);
  const full = plan("claude", [...thin.windows, window("monthly", 2592000, 20), window("five_hour", 18000, 44)]);
  const fable = plan("claude-fable", [window("weekly", 604800, 48)]);
  const two = { ...fable, windows: [...fable.windows, window("five_hour", 18000, 72)] };
  for (const [host, scoped] of [[full, fable], [{ ...thin, billing: "prepaid" }, fable],
    [{ ...thin, historyOnly: true }, fable], [thin, two]]) {
    const [target, source] = withGauges([host, scoped]);
    assert.equal(source.mergedInto, undefined);
    assert.deepEqual(source.gauge, buildGauge(scoped));
    assert.deepEqual(target.gauge ?? null, buildGauge(host));
  }
});

test("recomputing a previous gauge removes obsolete merged and standalone state", () => {
  const host = plan("claude--one", [window("weekly", 604800, 10)]);
  const [standalone] = withGauges([plan("claude-fable--one", [window("weekly", 604800, 46)])]);
  const [first, merged] = withGauges([host, standalone]);
  assert.equal(merged.mergedInto, host.id);
  assert.equal(merged.gauge, undefined);
  const [empty, visible] = withGauges([{ ...first, windows: [] }, merged]);
  assert.equal(empty.gauge, undefined);
  assert.deepEqual(visible, standalone);
  assert.equal(first.gauge.pools[0].rings.length, 2);
});

test("bad and duplicate readings cannot masquerade as full quota or produce duplicate ring keys", () => {
  assert.equal(buildGauge(plan("demo", {})), null);
  const gauge = buildGauge(plan("demo", [
    null, window("monthly", 2592000, -1), window("session", 18000, 101), window("", 900, 1),
    window("balance", 10, 45), window("weekly", 604800, 80), window("weekly", 604800, 90),
    window("five_hour", 18000, 0),
  ]));
  assert.deepEqual(gauge.pools[0].rings.map(r => [r.id, r.usedPercent]), [["weekly", 90], ["five_hour", 0]]);
});

test("different groups mapping to one slug get independent stable IDs", () => {
  const provider = plan("demo", [
    window("weekly", 604800, 35, { group: "Plan A", groupRank: 1 }),
    window("weekly", 604800, 55, { group: "Plan-A", groupRank: 0 }),
  ]);
  const gauge = buildGauge(provider);
  assert.equal(new Set(gauge.pools.map(p => p.id)).size, 2);
  assert.deepEqual(gauge.pools.map(p => p.rings[0].usedPercent), [55, 35]);
  assert.deepEqual(buildGauge({ ...provider, windows: [...provider.windows].reverse() }), gauge);
});

test("custom long windows retain their labels and malformed dates stay off the gauge", () => {
  const gauge = buildGauge(plan("demo", [
    window("fortnight", 14 * 86400, 30, { label: "14 days", resetsAt: {} }),
    window("annual", 365 * 86400, 20, { label: "Year", resetDate: 42 }),
    window("monthly", 30 * 86400, 42, { cycleStartAt: "invalid", cycleSource: "history" }),
  ]));
  const [year, month, twoWeeks] = gauge.pools[0].rings;
  assert.deepEqual([year.tag, month.tag, twoWeeks.tag], ["Year", "Mo", "14 days"]);
  assert.equal(year.resetDate, null);
  assert.equal(twoWeeks.resetsAt, null);
  assert.equal(month.cycleSource, undefined);
});

test("duplicate scoped cards, blank labels, null entries, and BiDi/surrogate branding stay clean", () => {
  assert.deepEqual(withGauges(null), []);
  const cards = withGauges([
    null,
    plan("claude", [window("weekly", 604_800, 20)]),
    plan("claude-fable", [window("weekly", 604_800, 15)]),
    plan("claude-fable", [window("weekly", 604_800, 30)]),
  ]);
  const claude = cards.find(c => c?.id === "claude");
  assert.equal(claude.gauge.pools[0].rings.length, 2);

  const blankLabel = buildGauge(plan("demo", [
    window("custom", 14 * 86_400, -0, { label: "   ", resetDate: "2026-05-01T00:00:00Z" }),
  ]));
  const [ring] = blankLabel.pools[0].rings;
  assert.equal(ring.tag, "custom");
  assert.equal(Object.is(ring.usedPercent, 0), true);
  assert.equal(ring.resetDate, null);

  assert.deepEqual(branding(null), { name: "AI Usage Dashboard", mark: null });
  const emojiMark = branding({ USAGE_HUB_BRAND_MARK: "a" + "🔥".repeat(10), USAGE_HUB_BRAND_NAME: "Quota\u202e\nBoard" });
  assert.equal(emojiMark.name, "QuotaBoard");
  assert.equal(emojiMark.mark.length, 15);
  assert.equal(emojiMark.mark.isWellFormed(), true);
});
