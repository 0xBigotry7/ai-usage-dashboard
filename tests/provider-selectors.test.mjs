import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { register } from "node:module";
import test from "node:test";

const ingestDb = `data:text/javascript,${encodeURIComponent(`
  export const remoteSnapshots = { id: "id" };
  export const remoteUsageHistory = { capturedAt: "capturedAt" };
  export const snapshots = new Map();
  export const history = [];
  export const eq = () => {};
  export const lt = () => {};
  export const getDb = () => ({
    insert: () => ({
      values: (row) => ({
        onConflictDoUpdate: () => snapshots.set(row.id, row),
        onConflictDoNothing: () => history.push(row),
      }),
    }),
    delete: () => ({ where: () => {} }),
  });
`)}`;

// The web modules import each other without file extensions (the bundler
// resolves them). Teach Node the same rule so they can be tested directly.
register(`data:text/javascript,${encodeURIComponent(`
  export async function resolve(specifier, context, next) {
    if (context.parentURL?.endsWith("/api/ingest/route.ts") &&
        ["drizzle-orm", "../../../db", "../../../db/schema"].includes(specifier)) {
      return { url: ${JSON.stringify(ingestDb)}, shortCircuit: true };
    }
    try {
      return await next(specifier, context);
    } catch (error) {
      if (error.code !== "ERR_MODULE_NOT_FOUND" || !specifier.startsWith(".")) throw error;
      return next(specifier + ".ts", context);
    }
  }
`)}`);

const { buildCopySummary } = await import("../lib/copy-summary.ts");
const {
  formatAge, formatProviderBalance, formatQuotaReset, formatRunway, formatSpend, formatUpdated,
} = await import("../lib/format.ts");
const {
  getPrimaryWindow,
  getTightestWindows,
  healthSummary,
  isProviderStale,
  isWindowExpired,
  pickNextReset,
  providerHealth,
  providerStateLabel,
  sourceOf,
} = await import("../lib/provider-selectors.ts");
const { sanitizeRemoteSnapshot } = await import("../lib/remote-usage.ts");

const now = Date.parse("2030-01-03T12:00:00Z");
const minutesAgo = (minutes) => new Date(now - minutes * 60_000).toISOString();
const weekly = (extra = {}) => ({
  id: "weekly", label: "Weekly", durationSeconds: 604_800, usedPercent: 20,
  used: null, limit: null, remaining: null, resetsAt: "2030-01-08T00:00:00Z", ...extra,
});
const provider = (id, extra = {}) => ({
  id, name: id, shortName: "XX", accent: "#fff", state: "ready", plan: null, source: "test",
  updatedAt: minutesAgo(1), windows: [weekly()], balance: null, message: null, tokenUsage: null, ...extra,
});

test("an account's card is looked up under its source", () => {
  assert.equal(sourceOf("grok--k3f9"), "grok");
  assert.equal(sourceOf("claude-fable"), "claude-fable");
});

test("next reset advances as the overview clock ticks with the same readings", async (t) => {
  t.mock.method(Date, "now", () => now + 120_000);
  const resets = [
    weekly({ id: "later", resetsAt: "2030-01-03T12:02:00Z" }),
    weekly({ id: "first", resetsAt: "2030-01-03T12:01:00Z" }),
  ];
  assert.equal(pickNextReset(resets, now)?.id, "first");
  assert.equal(pickNextReset(resets, now + 60_000)?.id, "later");
  assert.equal(pickNextReset(resets, now + 120_000), undefined);

  const overview = await readFile(new URL("../app/components/OverviewStrip.tsx", import.meta.url), "utf8");
  assert.match(overview, /pickNextReset\(upcoming, now\);\s*\}, \[[^\]]*\bnow\b/);
});

test("a reading goes stale with age, with the longer allowance for both Claude cards", () => {
  assert.equal(isProviderStale(provider("codex", { updatedAt: minutesAgo(9) }), now), false);
  assert.equal(isProviderStale(provider("codex", { updatedAt: minutesAgo(11) }), now), true);
  assert.equal(isProviderStale(provider("claude", { updatedAt: minutesAgo(30) }), now), false);
  assert.equal(isProviderStale(provider("claude-fable", { updatedAt: minutesAgo(30) }), now), false);
  assert.equal(isProviderStale(provider("claude", { updatedAt: minutesAgo(2 * 24 * 60) }), now), true);
  assert.equal(isProviderStale(provider("codex", { updatedAt: "" }), now), true);
});

test("a window past its reset makes the reading stale; a manual snapshot lasts until its window ends", () => {
  assert.equal(isWindowExpired(weekly({ resetsAt: "2030-01-03T11:59:00Z" }), now), true);
  assert.equal(isWindowExpired(weekly({ resetsAt: null }), now), false);
  const passed = provider("codex", { windows: [weekly({ resetsAt: "2030-01-03T11:59:00Z" })] });
  assert.equal(isProviderStale(passed, now), true);
  const manual = provider("muse", { sourceKind: "manual", updatedAt: minutesAgo(3 * 24 * 60) });
  assert.equal(isProviderStale(manual, now), false);
  const ended = { ...manual, windows: [weekly({ resetsAt: "2030-01-02T00:00:00Z" })] };
  assert.equal(isProviderStale(ended, now), true);
});

test("a source that is not ready is never counted or labelled as live", () => {
  const broken = provider("cursor", { state: "error", windows: [], updatedAt: minutesAgo(1) });
  const waiting = provider("claude-fable", { state: "auth_error", windows: [], updatedAt: minutesAgo(40 * 60) });
  assert.equal(providerHealth(broken, now), "unavailable");
  // The reason it failed is shown, not hidden behind "Data stale".
  assert.equal(providerStateLabel(waiting, now), "Sign-in required");
  const summary = healthSummary([
    provider("codex"), provider("grok"), provider("claude", { updatedAt: minutesAgo(90) }), broken, waiting,
  ], now);
  assert.equal(summary.text, "2 live · 1 stale · 2 unavailable");
  assert.equal(healthSummary([provider("codex")], now).text, "1 live");
});

test("the primary window is the weekly reading, or the last window that has a reading", () => {
  const fiveHour = weekly({ id: "five_hour", label: "5-hour", usedPercent: 40 });
  assert.equal(getPrimaryWindow(provider("a", { windows: [fiveHour, weekly()] })).id, "weekly");
  assert.equal(getPrimaryWindow(provider("a", { windows: [fiveHour, weekly({ usedPercent: null })] })).id, "five_hour");
  assert.equal(getPrimaryWindow(provider("a", { windows: [weekly({ usedPercent: null })] })), null);
});

test("the copied summary reports what is left and flags readings that are not current", () => {
  const resets = new Map();
  const text = buildCopySummary({
    generatedAt: minutesAgo(0),
    resets,
    providers: [
      provider("Codex", { updatedAt: new Date(Date.now() - 60_000).toISOString() }),
      provider("Claude", { updatedAt: new Date(Date.now() - 2 * 24 * 3_600_000).toISOString() }),
    ],
  });
  assert.match(text, /Codex: Weekly 80% remaining$/m);
  assert.match(text, /Claude: Weekly 80% remaining · stale, read 2d ago$/m);
});

test("the copied summary keeps the marks that say a figure is an estimate", () => {
  const at = new Date(Date.now() + 3 * 3_600_000).toISOString();
  const text = buildCopySummary({
    generatedAt: minutesAgo(0),
    resets: new Map([["Codex:weekly", { resetsAt: at, estimated: true }]]),
    providers: [
      provider("Codex", { updatedAt: new Date().toISOString() }),
      provider("Kimi", {
        windows: [], updatedAt: new Date().toISOString(),
        balance: { label: "Left", value: 1_250_000, unit: "tokens", approximate: true },
      }),
    ],
  });
  assert.match(text, /Codex: .* · resets ≈ /);
  assert.match(text, /Kimi: Left ≈1\.25M tokens/);
});

test("a balance reads the same in every view", () => {
  assert.equal(formatProviderBalance({ label: "", value: 12.5, unit: "USD" }), "$12.5");
  assert.equal(formatProviderBalance({ label: "", value: 12.346, unit: "USD", approximate: true }, 2), "≈$12.35");
  assert.equal(formatProviderBalance({ label: "", value: 40_000, unit: "tokens" }), "40K tokens");
});

test("a small tile keeps the limits closest to running out, in the source's order", () => {
  const windows = [
    weekly({ id: "a", usedPercent: 5 }),
    weekly({ id: "b", usedPercent: null }),
    weekly({ id: "c", usedPercent: 40 }),
    weekly({ id: "d", usedPercent: 10 }),
    weekly({ id: "e", usedPercent: 96 }),
  ];
  assert.deepEqual(getTightestWindows(provider("x", { windows }), 3).map((window) => window.id), ["c", "d", "e"]);
  assert.deepEqual(getTightestWindows(provider("x", { windows: [] }), 3), []);
});

test("formatters survive a timestamp they cannot parse", () => {
  assert.equal(formatUpdated("garbage"), "—");
  assert.equal(formatQuotaReset("garbage"), "—");
  assert.equal(formatAge("garbage", now), "unknown");
  assert.equal(formatAge(minutesAgo(125), now), "2h ago");
});

test("the cloud validator never turns a missing reading or time into a real-looking one", () => {
  const { providers } = sanitizeRemoteSnapshot({
    generatedAt: minutesAgo(0),
    providers: [{
      id: "codex", name: "Codex", state: "ready", updatedAt: null,
      windows: [
        { id: "weekly", label: "Weekly", usedPercent: "", resetsAt: null },
        { id: "five_hour", label: "5-hour", usedPercent: 37.5, resetsAt: null },
      ],
    }],
  });
  assert.equal(providers[0].updatedAt, "");
  assert.deepEqual(providers[0].windows.map((w) => [w.id, w.usedPercent]), [["weekly", null], ["five_hour", 37.5]]);
  assert.equal(isProviderStale(providers[0]), true);
});

test("the cloud validator drops a token estimate that lacks the numbers it is made of", () => {
  const model = { id: "m", label: "M", windowId: "weekly", usedPercent: 25, capacityTokens: 1000, estimatedTokens: 250 };
  const quota = { basis: "quota_percentage", totalTokens: 250, capacityTokens: 1000, usedPercent: 25, models: [model] };
  const logs = { basis: "session_logs", totalTokens: 90, models: [{ id: "m", label: "M", estimatedTokens: 90 }] };
  const estimates = (tokenEstimates) => sanitizeRemoteSnapshot({
    providers: [provider("codex", { tokenEstimates })],
  }).providers[0].tokenEstimates;

  assert.equal(estimates([quota])[0].usedPercent, 25);
  for (const missing of ["usedPercent", "capacityTokens", "totalTokens"]) {
    assert.deepEqual(estimates([{ ...quota, [missing]: null }]), [], missing);
  }
  assert.deepEqual(estimates([{ ...logs, models: [{ id: "m", label: "M" }] }]), []);
  // Counts nobody sent are left out rather than shown as "0 sessions".
  assert.equal("sessionCount" in estimates([logs])[0], false);
  assert.equal(estimates([{ ...logs, sessionCount: 4 }])[0].sessionCount, 4);
});

test("a refused entry does not push a good one off the end of an upload", () => {
  const many = Array.from({ length: 20 }, (_, index) => provider(`source-${index}`));
  const { providers } = sanitizeRemoteSnapshot({ providers: [{ id: "Not An Id" }, ...many] });
  assert.equal(providers.length, 20);
  assert.equal(providers.at(-1).id, "source-19");
});

const spendFixture = (extra = {}) => ({
  amount: 4.2, unit: "CNY", since: "2029-12-27T12:00:00.000Z", periodSeconds: 604_800,
  perDay: 0.6, runwayDays: 175, estimated: true, ...extra,
});
const sanitizedPrepaid = (extra) => sanitizeRemoteSnapshot({
  generatedAt: minutesAgo(0),
  providers: [provider("deepseek", { windows: [], billing: "prepaid", ...extra })],
}).providers[0];

test("the cloud validator lets a prepaid source and its spend through unchanged", () => {
  const result = sanitizedPrepaid({ spend: spendFixture() });
  assert.equal(result.billing, "prepaid");
  assert.deepEqual(result.spend, spendFixture());
  // A source still collecting its first two readings: marked, with no figure.
  assert.equal(sanitizedPrepaid({ spend: null }).spend, null);
  assert.equal(sanitizedPrepaid({}).spend, null);
  // Fields the collector does not send are not carried along.
  assert.deepEqual(
    Object.keys(sanitizedPrepaid({ spend: spendFixture({ note: "x" }) }).spend).sort(),
    Object.keys(spendFixture()).sort(),
  );
});

test("the cloud validator refuses a billing mark or spend figure it cannot vouch for", () => {
  for (const billing of ["postpaid", "PREPAID", true, 1, null]) {
    const result = sanitizeRemoteSnapshot({
      generatedAt: minutesAgo(0),
      providers: [provider("deepseek", { billing, spend: spendFixture() })],
    }).providers[0];
    assert.equal("billing" in result, false, `billing ${billing}`);
    // Spend means nothing on a source that is not prepaid.
    assert.equal("spend" in result, false, `billing ${billing}`);
  }
  for (const bad of [
    { amount: "4.2" }, { amount: -1 }, { amount: Number.NaN }, { amount: null },
    { periodSeconds: "604800" }, { periodSeconds: -5 }, { periodSeconds: 1e12 },
    { since: "last week" }, { since: 1_893_000_000 }, { since: null },
    { unit: 7 }, { unit: null },
  ]) {
    assert.equal(sanitizedPrepaid({ spend: spendFixture(bad) }).spend, null, JSON.stringify(bad));
  }
  assert.equal(sanitizedPrepaid({ spend: "4.2 CNY" }).spend, null);
  assert.equal(sanitizedPrepaid({ spend: [spendFixture()] }).spend, null);

  // A projection that is not a number is dropped; the observed amount stays.
  const partial = sanitizedPrepaid({ spend: spendFixture({ perDay: "0.6", runwayDays: -3 }) }).spend;
  assert.deepEqual([partial.amount, partial.perDay, partial.runwayDays], [4.2, null, null]);
  // Less than a day of readings never carries a pace, whatever was sent.
  const hasty = sanitizedPrepaid({ spend: spendFixture({ periodSeconds: 600 }) }).spend;
  assert.deepEqual([hasty.amount, hasty.perDay, hasty.runwayDays], [4.2, null, null]);
  assert.equal(sanitizedPrepaid({ spend: spendFixture({ unit: "x".repeat(40) }) }).spend.unit.length, 20);
  assert.equal(sanitizedPrepaid({ spend: spendFixture({ estimated: false }) }).spend.estimated, true);
});

test("spend is worded by the span it covers, and a runway is always marked as an estimate", () => {
  assert.equal(formatSpend(null), "Tracking spend from now");
  assert.equal(formatSpend(undefined), "Tracking spend from now");
  assert.match(formatSpend(spendFixture()), /^7-day spend ¥4[.,]2$/);
  // Three days of readings must not be passed off as a week.
  const short = formatSpend(spendFixture({ periodSeconds: 3 * 86_400, amount: 1.25, unit: "USD" }));
  assert.match(short, /^Spent \$1[.,]25 since \S/);
  assert.doesNotMatch(short, /7-day/);
  assert.match(formatSpend(spendFixture({ periodSeconds: 3_600, since: "garbage" })), /^Spent ¥4[.,]2$/);
  assert.match(formatSpend(spendFixture({ amount: 0.004 })), /^7-day spend <¥0[.,]01$/);
  assert.match(formatSpend(spendFixture({ amount: 0 })), /^7-day spend ¥0$/);

  assert.equal(formatRunway(null), null);
  assert.equal(formatRunway(undefined), null);
  assert.equal(formatRunway(Number.NaN), null);
  assert.equal(formatRunway(12.4), "≈ 12 days left at this pace");
  assert.equal(formatRunway(1.2), "≈ 1 day left at this pace");
  assert.equal(formatRunway(0.3), "≈ under 1 day left at this pace");
  assert.equal(formatRunway(9_000), "≈ 365+ days left at this pace");
});

test("the dashboard lists prepaid sources in the balance strip, not the card grid", async () => {
  const [model, dashboard, strip] = await Promise.all(
    ["app/hooks/use-dashboard-model.ts", "app/usage-dashboard.tsx", "app/components/BalanceStrip.tsx"]
      .map((file) => readFile(new URL(`../${file}`, import.meta.url), "utf8")),
  );
  assert.match(model, /planProviders: visibleProviders\.filter\(\s*\(provider\) => provider\.billing !== "prepaid"/);
  assert.match(model, /prepaidProviders: visibleProviders\.filter\(\s*\(provider\) => provider\.billing === "prepaid"/);
  assert.match(dashboard, /<ProviderGrid\s+providers=\{planProviders\}/);
  assert.match(dashboard, /<BalanceStrip providers=\{prepaidProviders\} now=\{now\} \/>/);
  assert.match(strip, /if \(!providers\.length\) return null;/);
  assert.match(strip, /Pay-as-you-go/);
  // No ring: a balance has no whole to take a share of.
  assert.doesNotMatch(strip, /usage-ring|conic-gradient/);
});

test("ingest stores dated readings and leaves undated uploads stale and out of history", async (t) => {
  const { POST } = await import("../app/api/ingest/route.ts");
  const { snapshots, history } = await import(ingestDb);
  const token = "ingest-fixture";
  const previousToken = process.env.INGEST_TOKEN;
  process.env.INGEST_TOKEN = token;
  t.after(() => {
    if (previousToken === undefined) delete process.env.INGEST_TOKEN;
    else process.env.INGEST_TOKEN = previousToken;
  });
  const capturedAt = "2024-01-01T00:00:00.000Z";
  for (const updatedAt of [capturedAt, undefined]) {
    const response = await POST(new Request("https://dashboard.invalid/api/ingest", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({
        generatedAt: "2024-01-01T00:05:00.000Z",
        providers: [provider("codex", { updatedAt })],
      }),
    }));
    assert.equal(response.status, 202);
    const reading = JSON.parse(snapshots.get("codex").payload);
    assert.equal(reading.updatedAt, updatedAt ?? "");
    assert.equal(isProviderStale(reading, Date.parse(capturedAt)), updatedAt === undefined);
    assert.deepEqual(history.map((row) => row.capturedAt), [capturedAt]);
  }
});
