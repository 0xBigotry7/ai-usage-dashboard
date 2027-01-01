import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { register } from "node:module";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

// The hosted routes run on the real query builder against the real schema, in
// an in-memory SQLite that speaks the part of D1 the driver uses. A statement
// D1 would refuse for its number of bound values is refused here too.
const sqlite = new DatabaseSync(":memory:");
sqlite.exec((await readFile(new URL("../drizzle/0000_blushing_ravenous.sql", import.meta.url), "utf8"))
  .replaceAll("--> statement-breakpoint", ""));
const d1Statement = (sql, values = []) => ({
  bind: (...bound) => d1Statement(sql, bound),
  prepared() {
    assert.ok(values.length <= 100, `D1 binds at most 100 values, got ${values.length}`);
    if (d1.failing) throw new Error("D1_ERROR: synthetic outage");
    return sqlite.prepare(sql);
  },
  async run() {
    return { meta: this.prepared().run(...values) };
  },
  async all() {
    return { results: this.prepared().all(...values) };
  },
  async raw() {
    return (await this.all()).results.map(Object.values);
  },
});
const d1 = {
  failing: false,
  roundTrips: 0,
  prepare: (sql) => d1Statement(sql),
  // All of it or none, as on D1.
  async batch(statements) {
    d1.roundTrips += 1;
    sqlite.exec("BEGIN");
    try {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      sqlite.exec("COMMIT");
      return results;
    } catch (error) {
      sqlite.exec("ROLLBACK");
      throw error;
    }
  },
};
globalThis.hostedTestDatabase = d1;

// The web modules import each other without file extensions (the bundler
// resolves them). Teach Node the same rule so they can be tested directly.
register(`data:text/javascript,${encodeURIComponent(`
  export async function resolve(specifier, context, next) {
    if (specifier === "cloudflare:workers") {
      return {
        url: "data:text/javascript,export const env = { DB: globalThis.hostedTestDatabase };",
        shortCircuit: true,
      };
    }
    try {
      return await next(specifier, context);
    } catch (error) {
      if (!specifier.startsWith(".")) throw error;
      if (error.code === "ERR_UNSUPPORTED_DIR_IMPORT") return next(specifier + "/index.ts", context);
      if (error.code !== "ERR_MODULE_NOT_FOUND") throw error;
      return next(specifier + ".ts", context);
    }
  }
`)}`);

const { buildCopySummary } = await import("../lib/copy-summary.ts");
const {
  clamp, exactTokens, formatAge, formatBalance, formatClock, formatCountdown, formatNumber, formatPaceRate, formatPercent, formatProviderBalance, formatQuotaReset, formatRunway,
  formatShortDuration, formatSpend, formatTokens, formatUpdated,
} = await import("../lib/format.ts");
const {
  buildResetLookup,
  buildTrendBars,
  describeTrend,
  filterDisplayProviders,
  getConfigureCommand,
  getPeakWindow,
  getPrimaryWindow,
  getTightestWindows,
  healthSummary,
  isProviderStale,
  isWindowExpired,
  pickNextReset,
  providerHealth,
  providerRisk,
  providerStateLabel,
  riskLabel,
  sourceOf,
  staleLabel,
  tokenBasisLabel,
  tokenPeriodLabel,
  tokenScopeLabel,
  windowRisk,
} = await import("../lib/provider-selectors.ts");
const { devicesExplanation, devicesMonthName, devicesPeriodText, parseAllDevices } = await import("../lib/all-devices.ts");
const { estimateNextResetAt } = await import("../lib/reset-estimate.ts");
const { mergeRemoteProviderRows, sanitizeRemoteSnapshot } = await import("../lib/remote-usage.ts");
const {
  describeLoadFailure, isSignedOut, mergeHistory, nextPollDelay, readUsagePayload, requestHistory, requestUsage, stoppedCollector,
  stopLeagueDownloads,
} = await import("../lib/usage-load.ts");
const { buildGauge } = await import("../collector/gauge.mjs");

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

test("tokens that came through sync are never called this computer's logs", () => {
  const synced = { basis: "synced_logs", scope: "synced_device", periodId: "today" };
  assert.equal(tokenBasisLabel(synced.basis), "Cloud Sync, UTC days");
  assert.equal(tokenScopeLabel(synced), "your other computers");
  assert.equal(tokenScopeLabel(synced, true), "your other computers");
  assert.equal(tokenScopeLabel({ basis: "session_logs" }), "this device only");
});

test("the total of all computers is left out until there is one, and says when it is a lower bound", () => {
  for (const nothing of [undefined, null, {}, { today: {} }, { today: { totalTokens: -1 }, month: { totalTokens: 1 } }]) {
    assert.equal(parseAllDevices(nothing), null);
  }
  const period = (totalTokens, apiEquivalentUsd, extra) => ({ totalTokens, apiEquivalentUsd, apiEquivalentDisplay: "$5.25", ...extra });
  const totals = parseAllDevices({ today: period(2_100_000, 5.25), month: period(45_000_000, 5.25, { unpriced: true }) });
  assert.equal(devicesPeriodText(totals.today, totals.partial), "2.1M tokens · ≈ $5.25");
  assert.equal(devicesPeriodText(totals.month, totals.partial), "45M tokens · ≥ $5.25");
  assert.equal(devicesPeriodText(totals.today, true), "≥ 2.1M tokens · ≥ $5.25");
  const unpriced = parseAllDevices({ today: period(900, 0), month: period(900, 0, { unpriced: true }), paused: true });
  assert.equal(devicesPeriodText(unpriced.month, false), "900 tokens");
  assert.equal(unpriced.paused, true);
  assert.doesNotMatch(devicesExplanation(unpriced), /Not included/);
  assert.match(devicesExplanation({ ...unpriced, notSynced: ["Grok Build", "ZCode"] }), /Not included from the other computers: Grok Build, ZCode\.$/);
});

test("the synced month goes by its name while this computer is in another one", () => {
  assert.equal(devicesMonthName("2027-01-01", new Date(2027, 0, 1, 12)), "This month");
  assert.equal(devicesMonthName("2026-12-31", new Date(2027, 0, 1, 4)), "December");
  assert.equal(devicesMonthName("2027-01-01", new Date(2026, 11, 31, 20)), "January");
  assert.equal(devicesMonthName(parseAllDevices({ today: { totalTokens: 1 }, month: { totalTokens: 1 } }).utcDate), "This month");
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

test("a limit past its reset says so, and its old figure neither warns nor leads", () => {
  const spent = weekly({ id: "five_hour", usedPercent: 97, resetsAt: minutesAgo(5) });
  const read = provider("codex", { windows: [spent, weekly()] });
  // The weekly limit leads the card and is current: only the spent one is out.
  assert.equal(getPeakWindow(read, now).id, "weekly");
  assert.equal(windowRisk(spent, 80, now), "normal");
  assert.equal(providerRisk(read, 80, now), "normal");
  assert.equal(providerRisk(provider("codex", { windows: [weekly({ usedPercent: 97 })] }), 80, now), "critical");

  // Read a minute ago, reset since: not "Stale · just now".
  assert.equal(staleLabel(provider("codex", { windows: [weekly({ resetsAt: minutesAgo(5) })] }), now), "Reset passed");
  assert.equal(staleLabel(provider("codex", { updatedAt: minutesAgo(90) }), now), "Stale · 1h ago");
});

test("a limit with nothing left is called used up, not low", () => {
  assert.equal(riskLabel(weekly({ usedPercent: 94 })), "low quota");
  assert.equal(riskLabel(weekly({ usedPercent: 100 })), "used up");
});

test("remote readings keep their own freshness and never claim to be live", () => {
  const remote = provider("codex", { sourceKind: "remote_snapshot", attentionAfterSeconds: 7200, updatedAt: minutesAgo(50) });
  assert.equal(providerStateLabel(remote, now), "Remote snapshot");
  assert.equal(healthSummary([provider("codex"), remote], now).text, "1 live · 1 remote");
  assert.equal(healthSummary([remote], now + 7200000).text, "1 stale");
});

test("waiting for passive data is not a request to sign in or reconfigure", () => {
  const card = provider("codex", { state: "needs_configuration", sourceKind: "local_cache", windows: [] });
  assert.equal(providerStateLabel(card, now), "No reading yet");
  // The status line counts it as neither working nor broken.
  assert.equal(healthSummary([provider("claude"), card], now).text, "1 live");
  assert.equal(healthSummary([{ ...card, sourceKind: "cli" }], now).text, "1 unavailable");
  // Nor may the headline say "live" while a slow tool is still being read.
  assert.equal(healthSummary([provider("claude"), card], now).reading, false);
  assert.equal(healthSummary([provider("claude"), { ...card, state: "waiting" }], now).reading, true);
  assert.equal(providerStateLabel({ ...card, sourceKind: "cli" }, now), "Needs setup");
});

test("an old reading that only its own tool can renew is nothing to act on", () => {
  const claude = provider("claude", { passive: true, updatedAt: minutesAgo(3 * 60) });
  const summary = healthSummary([provider("codex"), claude], now);
  assert.deepEqual([summary.text, summary.attention], ["1 live · 1 stale", 0]);
  // It is where somebody asks, or asked in vain, and where something is broken.
  for (const change of [{ passive: undefined }, { passive: false }, { state: "auth_error" }, { state: "error" }]) {
    assert.equal(healthSummary([provider("codex"), { ...claude, ...change }], now).attention, 1, JSON.stringify(change));
  }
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
  // The summary goes by the real clock, so the reset has to lie ahead of it.
  const windows = [weekly({ resetsAt: new Date(Date.now() + 5 * 24 * 3_600_000).toISOString() })];
  const text = buildCopySummary({
    generatedAt: minutesAgo(0),
    resets,
    providers: [
      provider("Codex", { windows, updatedAt: new Date(Date.now() - 60_000).toISOString() }),
      provider("Claude", { windows, updatedAt: new Date(Date.now() - 2 * 24 * 3_600_000).toISOString() }),
    ],
  });
  assert.match(text, /Codex: Weekly 80% remaining$/m);
  assert.match(text, /Claude: Weekly 80% remaining · stale, read 2d ago$/m);
});

test("the copied summary says a reset has passed instead of counting down to the past", () => {
  const text = buildCopySummary({
    generatedAt: minutesAgo(0),
    resets: new Map(),
    providers: [
      provider("Codex", {
        updatedAt: new Date(Date.now() - 60_000).toISOString(),
        windows: [weekly({ resetsAt: new Date(Date.now() - 300_000).toISOString() })],
      }),
    ],
  });
  assert.match(text, /Codex: Weekly 80% remaining · reset passed, awaiting refresh$/m);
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
  assert.equal(formatProviderBalance({ label: "", value: 12.346, unit: "USD", approximate: true }), "≈$12.35");
  assert.equal(formatProviderBalance({ label: "", value: 40_000, unit: "tokens" }), "40K tokens");
});

test("money keeps its cents; credits and bare counts keep the short form", () => {
  for (const [value, unit, expected] of [
    [12.5, "USD", "$12.50"],
    [1.52, "USD", "$1.52"],
    [77.17, "CNY", "¥77.17"],
    [0.04, "CNY", "¥0.04"],
    [0, "USD", "$0.00"],
    [1_234_567.9, "usd", "$1,234,567.90"],
    [37.5, "credits", "37.5"],
    [629.7, "", "629.7"],
    [1_000, "credits", "1,000"],
    [12.34, "EUR", "€12.34"],
    [42.8, "EUR", "€42.80"],
    [-42.8, "eur", "-€42.80"],
    [15, "GBP", "£15.00"],
    [1_200, "JPY", "¥1,200"],
    [12.34, "PTS", "12.3 PTS"],
  ]) {
    assert.equal(formatProviderBalance({ label: "", value, unit }), expected);
  }
});

test("a sliver is not rounded to nothing, a debt keeps its sign, and a round countdown drops its zero", () => {
  assert.deepEqual([0, 0.4, 0.6, 99.4, 99.6, 100].map((value) => formatPercent(value)), [
    "0%", "<1%", "1%", "99%", ">99%", "100%",
  ]);
  assert.equal(formatBalance(-3.2, "USD"), "-$3.20");
  assert.equal(formatBalance(-50, "CNY"), "-¥50.00");
  const at = (minutes) => new Date(now + minutes * 60_000).toISOString();
  assert.deepEqual([59, 60, 61, 24 * 60, 25 * 60].map((minutes) => formatCountdown(at(minutes), now)), [
    "in 59m", "in 1h", "in 1h 1m", "in 1d", "in 1d 1h",
  ]);
  // A 12-hour clock has no leading zero.
  assert.equal(formatClock(new Date(2026, 0, 1, 21, 58)), "9:58 PM");
});

test("figures and dates are written in English whatever the system language", () => {
  const script = `
    const { formatTokens, exactTokens, formatProviderBalance, formatQuotaReset, formatResetDate, formatSpend } =
      await import(${JSON.stringify(new URL("../lib/format.ts", import.meta.url).href)});
    console.log(JSON.stringify([
      formatTokens(1_250_000), formatTokens(536_802), exactTokens(201_243),
      formatProviderBalance({ label: "", value: 1234.5, unit: "USD" }),
      formatResetDate("2026-12-27"), formatQuotaReset("2026-12-25T14:30:00"),
      formatSpend({ amount: 4.2, unit: "CNY", since: "2026-12-20T00:00:00", periodSeconds: 86_400, perDay: null, runwayDays: null, estimated: true }),
    ]));`;
  for (const locale of ["de_DE.UTF-8", "ar_SA.UTF-8", "zh_CN.UTF-8", "en_GB.UTF-8"]) {
    const { stdout, stderr } = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", script],
      { env: { ...process.env, LC_ALL: locale, LANG: locale }, encoding: "utf8" },
    );
    const [millions, thousands, exact, money, day, moment, spend] = JSON.parse(stdout || "null") ?? [stderr];
    assert.deepEqual(
      [millions, thousands, exact, money, day, spend],
      ["1.25M", "536.8K", "201,243 tokens", "$1,234.50", "Dec 27", "Spent ¥4.20 since Dec 20"],
      locale,
    );
    // The hour may follow the reader's 12- or 24-hour habit; the words may not.
    assert.match(moment, /^Dec 25, (?:2:30 PM|14:30)$/, locale);
  }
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
  // The reason a count is approximate travels with it, and is not made up.
  assert.equal("coverageNote" in estimates([logs])[0], false);
  assert.equal(
    estimates([{ ...logs, coverageNote: "Some session log files could not be read." }])[0].coverageNote,
    "Some session log files could not be read.",
  );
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

test("the hosted page keeps an overdrawn balance, fits a short name to its tile, and lists accounts beside their source", () => {
  assert.equal(sanitizedPrepaid({ balance: { label: "Balance", value: -50, unit: "CNY" } }).balance.value, -50);
  // The short name fits the logo tile, and an emoji is not cut in half.
  assert.equal(sanitizedPrepaid({ shortName: "WWWWWWWW" }).shortName, "WWW");
  assert.equal(sanitizedPrepaid({ shortName: "🚀🔥✨👩" }).shortName, "🚀🔥✨");

  const row = (id) => ({ id, payload: JSON.stringify(provider(id)), receivedAt: minutesAgo(0) });
  const { providers } = mergeRemoteProviderRows(
    ["zeta", "claude--b", "kimi", "codex--w", "claude", "alpha", "codex"].map(row),
  );
  assert.deepEqual(providers.map(({ id }) => id), [
    "codex", "codex--w", "claude", "claude--b", "kimi", "alpha", "zeta",
  ]);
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
  assert.match(formatSpend(spendFixture()), /^7-day spend ¥4\.20$/);
  // Three days of readings must not be passed off as a week.
  const short = formatSpend(spendFixture({ periodSeconds: 3 * 86_400, amount: 1.25, unit: "USD" }));
  assert.match(short, /^Spent \$1\.25 since \S/);
  assert.doesNotMatch(short, /7-day/);
  assert.match(formatSpend(spendFixture({ periodSeconds: 3_600, since: "garbage" })), /^Spent ¥4\.20$/);
  assert.match(formatSpend(spendFixture({ amount: 0.004 })), /^7-day spend <¥0\.01$/);
  assert.match(formatSpend(spendFixture({ amount: 0 })), /^7-day spend ¥0\.00$/);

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

test("the copied summary reports the limit that is running out beside the headline one", () => {
  const spent = weekly({ id: "five_hour", label: "5-hour", usedPercent: 100 });
  const line = (card) => buildCopySummary({ generatedAt: minutesAgo(0), resets: new Map(), providers: [card] }).split("\n")[1];
  const fresh = { updatedAt: new Date().toISOString() };
  assert.equal(
    line(provider("Codex", { ...fresh, windows: [spent, weekly({ usedPercent: 0, resetsAt: null })] })),
    "Codex: Weekly 100% remaining; 5-hour 0% remaining",
  );
  assert.equal(line(provider("Codex", fresh)), "Codex: Weekly 80% remaining");
  // A prepaid source is its balance, to the cent; the spend window beside it is not a limit.
  assert.equal(
    line(provider("DeepSeek", { ...fresh, billing: "prepaid", balance: { label: "Balance", value: 12.5, unit: "USD" } })),
    "DeepSeek: Balance $12.50",
  );
});

test("a source is as low as its tightest limit, whichever one the card leads with", () => {
  const card = provider("codex", { windows: [weekly({ id: "five_hour", usedPercent: 96 }), weekly({ usedPercent: 10 })] });
  assert.equal(providerRisk(card, 75), "critical");
  assert.equal(providerRisk(provider("codex", { windows: [weekly({ usedPercent: 80 })] }), 75), "warning");
  assert.equal(providerRisk(provider("codex"), 75), "normal");
});

test("an answer that is not a usage snapshot is refused, and a card the page cannot draw is left out", () => {
  for (const answer of [null, [], "text", {}, { error: "x" }, { providers: [] }, { collector: {}, providers: null }]) {
    assert.equal(readUsagePayload(answer), null, JSON.stringify(answer));
  }
  const collector = { version: "1", state: "online", startedAt: null };
  assert.deepEqual(readUsagePayload({ collector, providers: [] }).providers, []);
  const good = provider("codex");
  const bad = [
    "a card that is text",
    { ...good, windows: null },
    { ...good, name: null },
    { ...good, windows: [weekly(), { id: "five_hour" }] },
    { ...good, tokenUsage: { totalTokens: 1, models: "none" } },
    { ...good, tokenEstimates: [{ totalTokens: 1 }] },
    { ...good, balance: { label: null, value: "12.5", unit: null } },
    { ...good, spend: { amount: "lots", unit: 5 } },
  ];
  assert.deepEqual(readUsagePayload({ collector, providers: [...bad, good] }).providers, [good]);
  // Cards, and not one of them readable: something else is answering.
  assert.equal(readUsagePayload({ collector, providers: bad }), null);
});

test("a failed load is told apart by its cause, and the hosted copy never blames a collector", async (t) => {
  const snapshot = { collector: { version: "1", state: "online", startedAt: null }, providers: [] };
  const answers = (handler) => t.mock.method(globalThis, "fetch", async (url, init) => handler(String(url), init));
  const ask = (apiBase, refresh = false) => requestUsage({ apiBase, refresh, signal: new AbortController().signal });
  const local = "http://127.0.0.1:4317";

  answers(() => Response.json(snapshot));
  assert.deepEqual(await ask(local), { payload: snapshot });
  answers((url, init) => Response.json(url.endsWith("/api/refresh") && init.method === "POST" ? snapshot : {}));
  assert.deepEqual(await ask(local, true), { payload: snapshot });
  // The hosted copy has nothing to refresh.
  answers((url) => Response.json(url === "/api/usage" ? snapshot : {}));
  assert.deepEqual(await ask("", true), { payload: snapshot });

  answers(() => { throw new TypeError("Failed to fetch"); });
  assert.deepEqual(await ask(local), { failure: { kind: "unreachable" } });
  // A collector that refuses this page's origin still answers an opaque request.
  answers((url, init) => {
    if (init.mode === "no-cors") return new Response(null);
    throw new TypeError("Failed to fetch");
  });
  assert.deepEqual(await ask(local), { failure: { kind: "origin" } });
  answers(() => { throw new DOMException("timed out", "TimeoutError"); });
  assert.deepEqual(await ask(local), { failure: { kind: "timeout" } });
  answers(() => new Response("<html>", { headers: { "content-type": "text/html" } }));
  assert.deepEqual(await ask(local), { failure: { kind: "format" } });
  answers(() => Response.json({ error: "database_unavailable" }, { status: 503 }));
  assert.deepEqual(await ask(""), { failure: { kind: "status", status: 503, code: "database_unavailable" } });
  answers(() => Response.json({ error: "authentication_required" }, { status: 401 }));
  assert.deepEqual(await ask(""), { locked: true });

  const kinds = [
    { kind: "unreachable" }, { kind: "origin" }, { kind: "timeout" }, { kind: "format" },
    { kind: "status", status: 500 },
    { kind: "status", status: 503, code: "waiting_for_first_snapshot" },
    { kind: "status", status: 503, code: "database_unavailable" },
  ];
  const localTitles = kinds.map((failure) => describeLoadFailure(failure, false).title);
  assert.equal(new Set(localTitles.slice(0, 5)).size, 5);
  for (const failure of kinds) {
    const { title, detail } = describeLoadFailure(failure, true);
    assert.doesNotMatch(`${title} ${detail}`, /4317|npx|Collector (?:not|error|refuses)/);
  }
  assert.equal(describeLoadFailure(kinds[5], true).title, "Waiting for the first upload");
  assert.notEqual(describeLoadFailure(kinds[6], true).title, describeLoadFailure(kinds[4], true).title);
});

test("switching the League off asks the collector to stop its downloads, and says when it did not", async (t) => {
  const asked = [];
  const answers = (handler) => t.mock.method(globalThis, "fetch", async (url, init) => {
    asked.push([init.method, String(url), init.headers["X-League-Local"]]);
    return handler();
  });
  answers(() => Response.json({ enabled: false }));
  assert.equal(await stopLeagueDownloads(), true);
  // The request the League's own pause button sends, which the collector checks.
  assert.deepEqual(asked, [["POST", "http://127.0.0.1:4317/league/tokscale/off", "scan"]]);
  answers(() => new Response(null, { status: 403 }));
  assert.equal(await stopLeagueDownloads(), false);
  answers(() => { throw new TypeError("Failed to fetch"); });
  assert.equal(await stopLeagueDownloads(), false);
});

test("history is asked for once in full, then only from its newest point on", async (t) => {
  const point = (minutes, usedPercent = 10) => ({
    providerId: "codex", windowId: "weekly", usedPercent, capturedAt: new Date(now - minutes * 60_000).toISOString(),
  });
  const asked = [];
  let answer = { points: [point(20), point(15), null, { providerId: 7 }], truncated: true };
  t.mock.method(globalThis, "fetch", async (url) => {
    asked.push(new URL(String(url), "http://x").searchParams);
    return Response.json(answer);
  });
  const signal = new AbortController().signal;
  const first = await requestHistory({ apiBase: "", known: [], signal });
  assert.equal(asked[0].get("since"), null);
  assert.equal(asked[0].get("hours"), "168");
  // Points the page could not read are left out rather than crashing it.
  assert.deepEqual(first, { points: [point(20), point(15)], truncated: true });

  answer = { points: [point(15, 11), point(10)] };
  const second = await requestHistory({ apiBase: "", known: first.points, signal });
  assert.ok(Date.parse(asked[1].get("since")) < Date.parse(point(15).capturedAt));
  assert.deepEqual(second.points, [point(20), point(15, 11), point(10)]);

  // A collector that ignores `since` sends the whole period again: no doubles.
  assert.deepEqual(mergeHistory(second.points, [point(20), point(15, 11), point(10), point(5)], now).length, 4);
  // What has left the period is dropped as newer points arrive.
  assert.deepEqual(mergeHistory([point(8 * 24 * 60), point(20)], [point(5)], now), [point(20), point(5)]);
  assert.deepEqual(mergeHistory(first.points, [], now), first.points);
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
  assert.equal(await requestHistory({ apiBase: "", known: first.points, signal }), null);
});

test("the hosted gate keeps a card's pools of limits, so every machine draws the same rings", () => {
  const pool = (id, group, groupBrand, groupRank) => weekly({
    id, label: `${group} · ${id}`, group, groupBrand, groupRank, resetsAt: "2030-01-08T00:00:00.000Z",
  });
  const card = provider("antigravity", {
    windows: [
      pool("gemini_weekly", "Gemini", null, 0), pool("gemini_5h", "Gemini", null, 0),
      pool("3p_weekly", "Claude", "claude", 1), pool("3p_5h", "Claude", "claude", 1),
    ],
  });
  const [stored] = sanitizeRemoteSnapshot({ providers: [card] }).providers;
  assert.deepEqual(buildGauge(stored), buildGauge(card));
  assert.equal(buildGauge(stored).pools.length, 2);
  const [bent] = sanitizeRemoteSnapshot({
    providers: [provider("x", { windows: [weekly({ group: 7, groupBrand: "<b>", groupRank: "first" })] })],
  }).providers;
  assert.deepEqual(Object.keys(bent.windows[0]).filter((key) => key.startsWith("group")), []);
});

test("the hosted gate takes credentials, paths, addresses and host names out of free text", () => {
  const stored = (extra) => sanitizeRemoteSnapshot({ providers: [provider("x", extra)] }).providers[0];
  const secret = stored({
    message: "401 for sk-ant-FAKE1234567890abcd at /Users/alice/.codex/auth.json (alice@corp.example)",
    source: "host build-box-17.corp.internal 10.0.4.17",
    plan: "Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2ln",
    usageDetails: [{ label: "Key", value: "ghp_abcdefghijklmnopqrstuvwxyz0123456789" }],
    name: "safe\u202Eevil\u0007",
  });
  assert.equal(secret.message, "401 for [credential] at [path] ([account])");
  assert.equal(secret.source, "host [host] [host]");
  assert.equal(secret.plan, "[credential]");
  assert.deepEqual(secret.usageDetails, [{ label: "Key", value: "[credential]" }]);
  assert.equal(secret.name, "safeevil");
  // What a script or an emoji is spelled with stays; a line break becomes a space.
  const spelled = stored({ name: "می\u200cخواهم 👩\u200d💻", message: "agy: not signed in\n  run agy login" });
  assert.equal(spelled.name, "می\u200cخواهم 👩\u200d💻");
  assert.equal(spelled.message, "agy: not signed in run agy login");
  // Ordinary wording, and the names of long models, pass untouched.
  const plain = {
    message: "HTTP 401 from /api/v1/key · 147,223 model requests in the past 7 days",
    source: "Claude Code CLI and local logs", plan: "Max 20x", name: "OpenAI Codex · Personal",
  };
  const kept = stored({
    ...plain,
    tokenUsage: {
      basis: "session_logs", totalTokens: 5,
      models: [{ id: "accounts/fireworks/models/llama-v3p1-405b-instruct-long-name", label: "llama-v3p1-405b-instruct-long-name-for-a-model", estimatedTokens: 5 }],
    },
  });
  for (const [field, text] of Object.entries(plain)) assert.equal(kept[field], text);
  assert.equal(kept.tokenUsage.models[0].label, "llama-v3p1-405b-instruct-long-name-for-a-model");
});

const hosted = async (t) => {
  const saved = { INGEST_TOKEN: process.env.INGEST_TOKEN, VIEW_TOKEN: process.env.VIEW_TOKEN };
  Object.assign(process.env, { INGEST_TOKEN: "ingest-fixture", VIEW_TOKEN: "view-fixture" });
  sqlite.exec("DELETE FROM remote_snapshots; DELETE FROM remote_usage_history");
  d1.failing = false;
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const [ingest, usage, history, session] = await Promise.all(
    ["ingest", "usage", "history", "session"].map((route) => import(`../app/api/${route}/route.ts`)),
  );
  const origin = "https://dashboard.invalid";
  const signIn = await session.POST(new Request(`${origin}/api/session`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: "view-fixture" }),
  }));
  const cookie = signIn.headers.get("set-cookie").split(";")[0];
  return {
    session,
    push: (body) => ingest.POST(new Request(`${origin}/api/ingest`, {
      method: "POST", headers: { authorization: "Bearer ingest-fixture" }, body: JSON.stringify(body),
    })),
    usage: () => usage.GET(new Request(`${origin}/api/usage`, { headers: { cookie } })),
    history: (query = "") => history.GET(new Request(`${origin}/api/history${query}`, { headers: { cookie } })),
  };
};
const recent = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();

test("ingest stores dated readings and leaves undated uploads stale and out of history", async (t) => {
  const site = await hosted(t);
  const capturedAt = recent(30);
  for (const updatedAt of [capturedAt, undefined]) {
    const response = await site.push({ generatedAt: recent(25), providers: [provider("codex", { updatedAt })] });
    assert.equal(response.status, 202);
    const [reading] = (await (await site.usage()).json()).providers;
    assert.equal(reading.updatedAt, updatedAt ?? "");
    assert.equal(isProviderStale(reading, Date.parse(capturedAt)), updatedAt === undefined);
    const { points } = await (await site.history()).json();
    assert.deepEqual(points.map((point) => point.capturedAt), [capturedAt]);
  }
});

test("a late or replayed push does not put an older reading over a newer one", async (t) => {
  const site = await hosted(t);
  const reading = (minutes, usedPercent) => ({
    generatedAt: recent(minutes),
    providers: [provider("codex", { updatedAt: recent(minutes), windows: [weekly({ usedPercent })] })],
  });
  const shown = async () => (await (await site.usage()).json()).providers[0].windows[0].usedPercent;
  await site.push(reading(5, 60));
  assert.equal((await site.push(reading(50, 10))).status, 202);
  assert.equal(await shown(), 60);
  await site.push(reading(1, 61));
  assert.equal(await shown(), 61);
});

test("a full push is one round trip to the database, within D1's limit on bound values", async (t) => {
  const site = await hosted(t);
  const windows = Array.from({ length: 8 }, (_, index) => weekly({ id: `w${index}` }));
  const providers = Array.from({ length: 32 }, (_, index) => provider(`source-${index}`, { updatedAt: recent(1), windows }));
  const before = d1.roundTrips;
  assert.equal((await site.push({ generatedAt: recent(0), providers })).status, 202);
  assert.equal(d1.roundTrips - before, 1);
  assert.equal((await (await site.usage()).json()).providers.length, 32);
  assert.equal((await (await site.history()).json()).points.length, 32 * 8);
});

test("a source nobody has pushed for a week leaves the hosted page", async (t) => {
  const site = await hosted(t);
  const days = (count) => new Date(Date.now() - count * 86_400_000).toISOString();
  const row = sqlite.prepare("INSERT INTO remote_snapshots VALUES (?, ?, ?, ?)");
  row.run("retired", JSON.stringify(provider("retired")), days(8), days(8));
  row.run("resting", JSON.stringify(provider("resting")), days(6), days(6));
  await site.push({ generatedAt: recent(0), providers: [provider("codex", { updatedAt: recent(0) })] });
  const { providers } = await (await site.usage()).json();
  assert.deepEqual(providers.map((card) => card.id).sort(), ["codex", "resting"]);
});

test("history can be asked for from a given moment on", async (t) => {
  const site = await hosted(t);
  for (const minutes of [50, 30, 10]) {
    await site.push({ generatedAt: recent(minutes), providers: [provider("codex", { updatedAt: recent(minutes) })] });
  }
  const points = async (query) => (await (await site.history(query)).json()).points.length;
  assert.equal(await points("?hours=168"), 3);
  assert.equal(await points(`?hours=168&since=${encodeURIComponent(recent(20))}`), 1);
  // No way to reach behind the period, and nonsense is the whole period.
  assert.equal(await points(`?hours=1&since=${encodeURIComponent("2000-01-01T00:00:00Z")}`), 3);
  assert.equal(await points("?hours=168&since=yesterday"), 3);
  // Unasked, it is the week the collector's own route answers with.
  await site.push({ generatedAt: recent(5), providers: [provider("kimi", { updatedAt: recent(30 * 60) })] });
  assert.equal(await points(""), 4);
  assert.equal(await points("?hours=24"), 3);
});

test("a database that cannot answer is reported as such, never as a missing collector", async (t) => {
  const site = await hosted(t);
  d1.failing = true;
  t.mock.method(console, "error", () => {});
  for (const response of [
    await site.usage(), await site.history(),
    await site.push({ providers: [provider("codex")] }),
  ]) {
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: "database_unavailable" });
  }
  d1.failing = false;
  assert.deepEqual(await (await site.usage()).json(), { error: "waiting_for_first_snapshot" });
});

test("the sign-in says why it cannot work, apart from a wrong code", async (t) => {
  const { session } = await hosted(t);
  const signIn = async (url, code = "view-fixture") => {
    const response = await session.POST(new Request(url, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code }),
    }));
    return [response.status, (await response.json()).error];
  };
  assert.deepEqual(await signIn("https://dashboard.invalid/api/session", "wrong"), [401, "invalid_view_code"]);
  // A Secure cookie set over plain http is thrown away by the browser.
  assert.deepEqual(await signIn("http://dashboard.invalid/api/session"), [400, "https_required"]);
  assert.deepEqual(await signIn("http://dash.localhost:3000/api/session"), [200, undefined]);
  delete process.env.VIEW_TOKEN;
  assert.deepEqual(await signIn("https://dashboard.invalid/api/session"), [503, "view_code_not_configured"]);
});

test("the sign-in takes only the page's own small JSON request", async (t) => {
  const { session } = await hosted(t);
  const signIn = async (body, headers = { "content-type": "application/json" }) => {
    const response = await session.POST(new Request("https://dashboard.invalid/api/session", {
      method: "POST", headers, body,
    }));
    return [response.status, (await response.json()).error];
  };
  const right = JSON.stringify({ code: "view-fixture" });
  assert.deepEqual(await signIn(right), [200, undefined]);
  // What a form on another site can send without asking first.
  assert.deepEqual(await signIn(right, { "content-type": "text/plain" }), [415, "json_required"]);
  assert.deepEqual(await signIn(right, {}), [415, "json_required"]);
  assert.deepEqual(await signIn(JSON.stringify({ code: "x".repeat(2_000) })), [413, "payload_too_large"]);
});

test("the next automatic load comes sooner while there is nothing to show or the collector is gone", () => {
  const settled = { waiting: false, emptyLoads: 0, failed: false, local: true };
  assert.equal(nextPollDelay(settled), 60_000);
  // A collector still on its first round, or not up yet: look again soon, but not for ever.
  assert.equal(nextPollDelay({ ...settled, waiting: true, emptyLoads: 1 }), 2_000);
  assert.equal(nextPollDelay({ ...settled, waiting: true, emptyLoads: 31 }), 60_000);
  // A collector that went away is back within seconds of its restart.
  assert.equal(nextPollDelay({ ...settled, failed: true, emptyLoads: 1 }), 10_000);
  assert.equal(nextPollDelay({ ...settled, waiting: true, failed: true, emptyLoads: 31 }), 10_000);
  // The hosted copy is not asked faster for failing.
  assert.equal(nextPollDelay({ ...settled, failed: true, emptyLoads: 40, local: false }), 60_000);
});

test("a hosted page learns that it is signed out from the session route, not from a refused read", async (t) => {
  const asked = [];
  let answer = () => Response.json({ authenticated: false });
  t.mock.method(globalThis, "fetch", async (url) => {
    asked.push(String(url));
    return answer();
  });
  assert.equal(await isSignedOut(), true);
  assert.deepEqual(asked, ["/api/session"]);
  answer = () => Response.json({ authenticated: true });
  assert.equal(await isSignedOut(), false);
  // No answer, or one that says nothing: the data routes report what is wrong.
  answer = () => new Response("<html>", { status: 502 });
  assert.equal(await isSignedOut(), false);
  answer = () => { throw new TypeError("fetch failed"); };
  assert.equal(await isSignedOut(), false);
});

test("the 24-hour trend is one bar per hour, ends at the newest reading and leaves a gap where nothing was read", () => {
  const point = (minutes, usedPercent, extra = {}) => ({
    providerId: "codex", windowId: "weekly", usedPercent, capturedAt: minutesAgo(minutes), ...extra,
  });
  const history = [
    point(25 * 60, 1),
    point(23 * 60 + 30, 5),
    // Asleep from then until three hours ago.
    point(170, 20), point(125, 22),
    point(70, 30, { windowId: "five_hour" }),
    point(62, null),
    point(55, 40), point(5, 44),
    point(5, 90, { providerId: "claude" }),
    point(0, 45),
  ];
  const trends = buildTrendBars([provider("codex"), provider("openai-api", { windows: [] })], history);
  const bars = trends.get("codex");
  assert.equal(bars.length, 24);
  // The last reading of each hour, and the newest one last.
  assert.deepEqual(bars.slice(-3), [22, null, 45]);
  assert.equal(bars[0], 5);
  assert.ok(bars.slice(1, 21).every((value) => value === null));
  assert.equal(describeTrend(bars), "Share used over the past 24 hours, one bar per hour: from 5% to 45%");
  // One more reading moves nothing but the last bar.
  assert.deepEqual(buildTrendBars([provider("codex")], [...history, point(-1, 46)]).get("codex").slice(-3), [22, null, 46]);
  // No headline limit, or no reading in the period: no trend to draw.
  assert.equal(trends.has("openai-api"), false);
  assert.equal(buildTrendBars([provider("codex")], [point(30 * 60, 9), point(0, 50, { providerId: "claude" })]).size, 0);
  assert.equal(buildTrendBars([provider("codex")], []).size, 0);
});

test("a collector that reads no source says why, over the cards it still has", () => {
  const stopped = { collector: { version: "1", state: "error", message: "Cannot read the settings." }, providers: [] };
  assert.deepEqual(describeLoadFailure(stoppedCollector(stopped), false), {
    title: "Collector reads no source",
    detail: "Cannot read the settings.",
  });
  for (const state of ["online", "attention", "starting"]) {
    assert.equal(stoppedCollector({ collector: { version: "1", state }, providers: [] }), null);
  }
});

test("session route enforces cookie attributes, CSRF checks, IPv6 loopback, streaming size caps, and rate limiting", async (t) => {
  const { session } = await hosted(t);
  const origin = "https://dashboard.invalid";

  // Verify HttpOnly, Secure, SameSite=Strict, Path=/, and Max-Age on login & logout cookies.
  const ok = await session.POST(new Request(`${origin}/api/session`, {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify({ code: "view-fixture" }),
  }));
  assert.equal(ok.status, 200);
  const setCookie = ok.headers.get("set-cookie");
  assert.match(setCookie, /\bHttpOnly\b/);
  assert.match(setCookie, /\bSecure\b/);
  assert.match(setCookie, /\bSameSite=Strict\b/);
  assert.match(setCookie, /\bPath=\//);
  assert.match(setCookie, /\bMax-Age=2592000\b/);

  // IPv6 loopback is treated as local like localhost and 127.0.0.1.
  const ipv6 = await session.POST(new Request("http://[::1]:3000/api/session", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: "view-fixture" }),
  }));
  assert.equal(ipv6.status, 200);

  // Cross-origin Origin or Sec-Fetch-Site: cross-site refused on both POST and DELETE.
  for (const headers of [
    { "content-type": "application/json", origin: "https://evil.invalid" },
    { "content-type": "application/json", "sec-fetch-site": "cross-site" },
  ]) {
    const postBlocked = await session.POST(new Request(`${origin}/api/session`, {
      method: "POST", headers, body: JSON.stringify({ code: "view-fixture" }),
    }));
    assert.equal(postBlocked.status, 403);
    assert.equal((await postBlocked.json()).error, "origin_not_allowed");

    const delBlocked = await session.DELETE(new Request(`${origin}/api/session`, {
      method: "DELETE", headers,
    }));
    assert.equal(delBlocked.status, 403);
    assert.equal((await delBlocked.json()).error, "origin_not_allowed");
  }

  const signOut = await session.DELETE(new Request(`${origin}/api/session`, {
    method: "DELETE", headers: { origin },
  }));
  assert.equal(signOut.status, 200);
  const expiredCookie = signOut.headers.get("set-cookie");
  assert.match(expiredCookie, /\bMax-Age=0\b/);
  assert.match(expiredCookie, /\bExpires=Thu, 01 Jan 1970 00:00:00 GMT\b/);

  // Streaming chunked body without Content-Length stops before buffering oversized bodies.
  let chunksPulled = 0;
  const hugeStream = new ReadableStream({
    pull(controller) {
      chunksPulled += 1;
      controller.enqueue(new Uint8Array(600).fill(97));
      if (chunksPulled >= 20) controller.close();
    },
  });
  const streamedTooLarge = await session.POST(new Request(`${origin}/api/session`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: hugeStream,
    duplex: "half",
  }));
  assert.equal(streamedTooLarge.status, 413);
  assert.equal((await streamedTooLarge.json()).error, "payload_too_large");
  assert.ok(chunksPulled <= 3, `expected early stream abort, pulled ${chunksPulled} chunks`);

  // Non-object JSON payloads return 401 cleanly without crashing.
  for (const body of ["null", "[]", "\"view-fixture\"", "123"]) {
    const res = await session.POST(new Request(`${origin}/api/session`, {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.10" },
      body,
    }));
    assert.equal(res.status, 401);
  }

  // Sliding-window brute-force throttle: 10 bad guesses -> 429 on 11th even with right code.
  let fakeNow = Date.parse("2035-01-01T00:00:00Z");
  t.mock.method(Date, "now", () => fakeNow);
  const attackerIp = "203.0.113.42";
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const res = await session.POST(new Request(`${origin}/api/session`, {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": attackerIp },
      body: JSON.stringify({ code: `guess-${attempt}` }),
    }));
    assert.equal(res.status, 401);
  }
  const throttled = await session.POST(new Request(`${origin}/api/session`, {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": attackerIp },
    body: JSON.stringify({ code: "view-fixture" }),
  }));
  assert.equal(throttled.status, 429);
  assert.equal((await throttled.json()).error, "too_many_attempts");
  assert.ok(Number(throttled.headers.get("retry-after")) >= 1);

  // Another client IP is unaffected; original IP recovers once the window passes.
  const bystander = await session.POST(new Request(`${origin}/api/session`, {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.99" },
    body: JSON.stringify({ code: "view-fixture" }),
  }));
  assert.equal(bystander.status, 200);
  fakeNow += 61_000;
  const recovered = await session.POST(new Request(`${origin}/api/session`, {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": attackerIp },
    body: JSON.stringify({ code: "view-fixture" }),
  }));
  assert.equal(recovered.status, 200);
});

test("auth trims secret newlines, rejects whitespace-only secrets, and accepts case-insensitive Bearer", async (t) => {
  const site = await hosted(t);
  const ingest = await import("../app/api/ingest/route.ts");
  process.env.VIEW_TOKEN = "   \n  ";
  process.env.INGEST_TOKEN = "   ";
  const unconfigured = await site.session.POST(new Request("https://dashboard.invalid/api/session", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: "   " }),
  }));
  assert.equal(unconfigured.status, 503);
  const denied = await ingest.POST(new Request("https://dashboard.invalid/api/ingest", {
    method: "POST",
    headers: { authorization: "Bearer anything" },
    body: JSON.stringify({ providers: [provider("codex")] }),
  }));
  assert.equal(denied.status, 401);
  assert.match(denied.headers.get("cache-control"), /no-store/);

  process.env.VIEW_TOKEN = "secret-view\n";
  process.env.INGEST_TOKEN = " secret-ingest \n";
  const loginOk = await site.session.POST(new Request("https://dashboard.invalid/api/session", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: "secret-view" }),
  }));
  assert.equal(loginOk.status, 200);
  const ingestOk = await ingest.POST(new Request("https://dashboard.invalid/api/ingest", {
    method: "POST",
    headers: { authorization: "bearer secret-ingest" },
    body: JSON.stringify({ generatedAt: recent(0), providers: [provider("codex", { updatedAt: recent(0) })] }),
  }));
  assert.equal(ingestOk.status, 202);
  assert.match(ingestOk.headers.get("cache-control"), /no-store/);
});

test("ingest caps streamed bodies, bounds repeated 429 fallback labels, skips expired history, and history blocks +010000 since bypass", async (t) => {
  const site = await hosted(t);
  const ingest = await import("../app/api/ingest/route.ts");

  // Chunked body over 64KB without Content-Length is refused with 413.
  let pulls = 0;
  const largeStream = new ReadableStream({
    pull(controller) {
      pulls += 1;
      controller.enqueue(new Uint8Array(20_000).fill(32));
      if (pulls >= 10) controller.close();
    },
  });
  const tooBig = await ingest.POST(new Request("https://dashboard.invalid/api/ingest", {
    method: "POST",
    headers: { authorization: "Bearer ingest-fixture" },
    body: largeStream,
    duplex: "half",
  }));
  assert.equal(tooBig.status, 413);
  assert.ok(pulls <= 5);

  // Repeated 429 fallbacks on a max-length source stay <= 80 chars and do not corrupt the label.
  const longSource = "A".repeat(80);
  await site.push({
    generatedAt: recent(5),
    providers: [provider("codex", { updatedAt: recent(5), source: longSource })],
  });
  for (let round = 0; round < 3; round += 1) {
    await site.push({
      generatedAt: recent(4 - round),
      providers: [provider("codex", { state: "error", message: "HTTP 429 rate limit", updatedAt: recent(4 - round) })],
    });
  }
  const [codex] = (await (await site.usage()).json()).providers;
  assert.ok(codex.source.length <= 80);
  assert.ok(codex.source.endsWith(" · last good snapshot"));
  assert.equal(codex.source.match(/last good snapshot/g).length, 1);

  // Readings older than 31 days are not inserted into remote_usage_history.
  const fortyDaysAgo = new Date(Date.now() - 40 * 86_400_000).toISOString();
  await site.push({
    generatedAt: recent(0),
    providers: [provider("kimi", { updatedAt: fortyDaysAgo })],
  });
  const histAfterOld = await (await site.history("?hours=744")).json();
  assert.equal(histAfterOld.points.some((p) => p.providerId === "kimi"), false);

  // A 5-digit ISO year (`+010000-...`) must never sort ahead of `2026-...` and bypass `periodStart`.
  await site.push({
    generatedAt: recent(0),
    providers: [provider("claude", { updatedAt: recent(180) })],
  });
  const oneHour = await (await site.history("?hours=1")).json();
  const bypassAttempt = await (await site.history(`?hours=1&since=${encodeURIComponent("+010000-01-01T00:00:00Z")}`)).json();
  assert.deepEqual(bypassAttempt.points, oneHour.points);
  assert.equal(bypassAttempt.points.some((p) => p.providerId === "claude"), false);
});

test("sanitizer deduplicates ids, rejects impossible calendar dates and out-of-range years, and strips unseen chars", () => {
  assert.throws(() => sanitizeRemoteSnapshot([]), /object/);
  const snapshot = sanitizeRemoteSnapshot({
    generatedAt: "+010000-01-01T00:00:00Z",
    collector: { version: "1.0\u202E\n", state: "corrupted-state" },
    providers: [
      provider("codex", {
        shortName: "   ",
        sourceKind: "cli\u202E\u0007",
        balance: { label: "Bal", value: 10, unit: "USD\u202E" },
        usageDetails: [{ label: "Tier", value: "Pro" }, { label: "Tier", value: "Dup" }],
        windows: [
          weekly({ id: "weekly", usedPercent: 30, resetDate: "2026-02-31" }),
          weekly({ id: "weekly", usedPercent: 99 }), // duplicate window id dropped
          weekly({ id: "five_hour", usedPercent: 10, resetDate: "2028-02-29" }), // valid leap day kept
        ],
        tokenUsage: {
          basis: "quota_percentage",
          totalTokens: 500,
          capacityTokens: 1000,
          usedPercent: 50,
          windowId: "bad window!",
          models: [
            { id: "m1", label: "Model 1", windowId: "weekly", usedPercent: 50, capacityTokens: 1000, estimatedTokens: 500 },
            { id: "m1", label: "Model 1 Dup", windowId: "weekly", usedPercent: 10, capacityTokens: 1000, estimatedTokens: 100 },
            { id: "m2", label: "Evil\u202E", windowId: "weekly", usedPercent: 10, capacityTokens: 1000, estimatedTokens: 100 },
          ],
        },
      }),
      provider("codex", { name: "Duplicate Codex" }),
    ],
  });
  assert.equal(snapshot.collector.state, "online");
  assert.equal(snapshot.collector.version, "1.0 ");
  assert.equal(snapshot.providers.length, 1);
  const [card] = snapshot.providers;
  assert.equal(card.shortName, "CO");
  assert.equal(card.sourceKind, "cli");
  assert.equal(card.balance.unit, "USD");
  assert.deepEqual(card.usageDetails, [{ label: "Tier", value: "Pro" }]);
  assert.deepEqual(card.windows.map((w) => [w.id, w.usedPercent, w.resetDate]), [
    ["weekly", 30, undefined],
    ["five_hour", 10, "2028-02-29"],
  ]);
  assert.equal(card.tokenUsage.windowId, "weekly");
  assert.deepEqual(card.tokenUsage.models.map((m) => m.id), ["m1"]);

  // mergeRemoteProviderRows ignores corrupted row generatedAt.
  const merged = mergeRemoteProviderRows([
    { id: "codex", payload: JSON.stringify(provider("codex")), generatedAt: "2030-01-01T00:00:00.000Z", receivedAt: "2030-01-01T00:00:01.000Z" },
    { id: "claude", payload: "{not-json", generatedAt: "2035-01-01T00:00:00.000Z", receivedAt: "2035-01-01T00:00:01.000Z" },
  ]);
  assert.equal(merged.generatedAt, "2030-01-01T00:00:00.000Z");
  assert.deepEqual(merged.providers.map((p) => p.id), ["codex"]);
});

test("selectors, formatters, reset-estimate, copy-summary, and payload guards survive NaN, Infinity, and bad dates", () => {
  assert.equal(clamp(Number.NaN), 0);
  assert.equal(clamp(Number.POSITIVE_INFINITY), 100);
  assert.equal(clamp(Number.NEGATIVE_INFINITY), 0);
  assert.equal(formatPercent(Number.NaN), "—");
  assert.equal(formatPercent(Number.POSITIVE_INFINITY), "—");
  assert.equal(formatPercent(-0), "0%");
  assert.equal(formatNumber(Number.NaN), "—");
  assert.equal(formatTokens(Number.POSITIVE_INFINITY), "—");
  assert.equal(exactTokens(Number.NaN), "—");
  assert.equal(formatBalance(Number.NaN, "USD"), "—");
  assert.equal(formatBalance(-0, "USD"), "$0.00");
  assert.equal(formatClock(new Date("not-a-date")), "--:--");

  // Impossible calendar resetDate must not silently roll over to March and falsely expire.
  assert.equal(isWindowExpired(weekly({ resetsAt: null, resetDate: "2026-02-31" }), Date.parse("2030-01-01T00:00:00Z")), false);
  assert.equal(isWindowExpired(weekly(), Number.NaN), false);

  // NaN / Infinity usedPercent and count <= 0 never corrupt peak/tightest/risk.
  const messy = provider("codex", {
    windows: [
      weekly({ id: "bad", usedPercent: Number.NaN }),
      weekly({ id: "inf", usedPercent: Number.POSITIVE_INFINITY }),
      weekly({ id: "good", usedPercent: 40 }),
    ],
  });
  assert.equal(getPeakWindow(messy, now).id, "good");
  assert.deepEqual(getTightestWindows(messy, 0), []);
  assert.deepEqual(getTightestWindows(messy, -2), []);
  assert.deepEqual(getTightestWindows(messy, 2).map((w) => w.id), ["good"]);
  assert.equal(windowRisk(weekly({ usedPercent: Number.POSITIVE_INFINITY }), 70, now), "normal");
  assert.equal(windowRisk(weekly({ usedPercent: 90 }), Number.NaN, now), "normal");

  // buildTrendBars ignores unsorted future points instead of writing bars[24+], and handles bad newest.
  const skewedHistory = [
    { providerId: "codex", windowId: "weekly", usedPercent: 99, capturedAt: minutesAgo(-120) },
    { providerId: "codex", windowId: "weekly", usedPercent: Number.NaN, capturedAt: minutesAgo(10) },
    { providerId: "codex", windowId: "weekly", usedPercent: 42, capturedAt: minutesAgo(0) },
  ];
  const skewedBars = buildTrendBars([provider("codex")], skewedHistory).get("codex");
  assert.equal(skewedBars.length, 24);
  assert.equal(skewedBars[23], 42);
  assert.equal(buildTrendBars([provider("codex")], [{ providerId: "codex", windowId: "weekly", usedPercent: 10, capturedAt: "invalid" }]).size, 0);
  assert.equal(describeTrend([null, null]), "Share used over the past 24 hours, no readings yet");

  // estimateNextResetAt survives NaN now, overflowing durations, and clock-skewed future drops.
  const dropHistory = [
    { providerId: "codex", windowId: "five_hour", usedPercent: 50, capturedAt: "2030-01-03T10:00:00.000Z" },
    { providerId: "codex", windowId: "five_hour", usedPercent: 0, capturedAt: "2030-01-03T10:10:00.000Z" },
  ];
  assert.equal(estimateNextResetAt({ providerId: "codex", windowId: "five_hour", durationSeconds: 18_000, history: dropHistory, now: Number.NaN }), null);
  assert.equal(estimateNextResetAt({ providerId: "codex", windowId: "five_hour", durationSeconds: 1e306, history: dropHistory, now }), null);
  // Even if local clock lags behind the observed drop midpoint (10:05), next reset is 1 cycle later (15:05), never 10:05.
  assert.equal(
    estimateNextResetAt({ providerId: "codex", windowId: "five_hour", durationSeconds: 18_000, history: dropHistory, now: Date.parse("2030-01-03T10:00:00.000Z") }),
    "2030-01-03T15:05:00.000Z",
  );
  // buildResetLookup pre-indexes history once across multiple windows.
  const resets = buildResetLookup([provider("codex", { windows: [weekly({ id: "five_hour", resetsAt: null, durationSeconds: 18_000 })] })], dropHistory);
  assert.equal(resets.get("codex:five_hour").estimated, true);

  // buildCopySummary marks an expired estimated reset cleanly instead of "resets ≈ awaiting refresh".
  const summary = buildCopySummary({
    generatedAt: minutesAgo(0),
    now,
    resets: new Map([["Codex:weekly", { resetsAt: minutesAgo(5), estimated: true }]]),
    providers: [provider("Codex", { updatedAt: minutesAgo(1), windows: [weekly({ resetsAt: null })] })],
  });
  assert.match(summary, /Codex: Weekly 80% remaining · reset passed, awaiting refresh$/m);

  // readUsagePayload rejects null entries inside usageDetails, reading.details, and models, plus non-finite amounts.
  const collector = { version: "1", state: "online", startedAt: null };
  for (const broken of [
    provider("bad", { usageDetails: [null] }),
    provider("bad", { readings: [{ id: "r", name: "R", scope: "s", windows: [], details: [null], updatedAt: null, message: null }] }),
    provider("bad", { tokenUsage: { basis: "session_logs", totalTokens: 1, models: [null], estimated: false, assumption: "" } }),
    provider("bad", { balance: { label: "B", value: Number.NaN, unit: "USD" } }),
    provider("bad", { windows: [weekly({ usedPercent: Number.NaN })] }),
  ]) {
    assert.equal(readUsagePayload({ collector, providers: [broken] }), null);
  }

  // Burn-rate duration & rate helpers, CLI setup commands, 7-day period labels, and /display kiosk URL filters.
  assert.equal(formatShortDuration(Number.NaN), "—");
  assert.equal(formatShortDuration(0), "—");
  assert.equal(formatShortDuration(42 * 3_600_000), "1d 18h");
  assert.equal(formatShortDuration(48 * 3_600_000), "2d");
  assert.equal(formatShortDuration(45 * 60_000), "45m");
  assert.equal(formatPaceRate(4.64), "4.6%");
  assert.equal(formatPaceRate(14.2), "14%");
  assert.equal(formatPaceRate(0.04), "<0.1%");
  assert.equal(formatPaceRate(0), "0%");
  assert.equal(formatPaceRate(-1), "—");

  for (const id of ["kimi", "openai-api", "openrouter", "deepseek", "opencode-go", "github-copilot"]) {
    assert.equal(getConfigureCommand(id), `npx burnrings configure ${id}`);
  }
  assert.equal(getConfigureCommand("kimi--work"), "npx burnrings configure kimi");
  for (const nonCli of ["codex", "claude", "muse", "antigravity", "grok", ""]) {
    assert.equal(getConfigureCommand(nonCli), null);
  }

  assert.equal(tokenPeriodLabel({ basis: "session_logs", periodId: "rolling_7d", estimated: false, totalTokens: 1, models: [], assumption: "" }), "Past 7 days");
  assert.equal(tokenPeriodLabel({ basis: "session_logs", periodId: "last_7_days", estimated: false, totalTokens: 1, models: [], assumption: "" }), "Past 7 days");

  const roster = [provider("codex"), provider("claude--work"), provider("kimi"), provider("muse")];
  assert.equal(filterDisplayProviders(roster, ""), roster);
  assert.deepEqual(
    filterDisplayProviders(roster, "?hide=KIMI,muse").map((p) => p.id),
    ["codex", "claude--work"],
  );
  assert.deepEqual(
    filterDisplayProviders(roster.slice(0, 1), "?only=Codex,CLAUDE", roster).map((p) => p.id),
    ["codex", "claude--work"],
  );
  assert.deepEqual(
    filterDisplayProviders(roster, "?only=codex,claude,kimi&hide=kimi").map((p) => p.id),
    ["codex", "claude--work"],
  );
});
