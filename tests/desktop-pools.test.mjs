import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { loadPrivateEnvironment } from "../collector/private-env.mjs";
import { readDesktopPreferences, sourceConfiguration, widgetSnapshot } from "../collector/desktop-preferences.mjs";
import { withGauges } from "../collector/gauge.mjs";
import { claudeSubscriptionLimits, readClaudeQuota } from "../collector/claude-quota.mjs";
import { normalizeMuseUsage } from "../collector/providers/muse.mjs";
import { orcaAntigravity } from "../collector/orca-antigravity.mjs";

test("desktop overrides are allowlisted and scoped to a selected source", () => {
  const settings = {sources: {deepseek: {mode:"on", values:{DEEPSEEK_API_KEY:"sample", PATH:"ignored"}}, claude:{mode:"off"}}};
  assert.deepEqual(sourceConfiguration("deepseek",settings,{PATH:"original"}).env,{DEEPSEEK_API_KEY:"sample",PATH:"original"});
  assert.equal(sourceConfiguration("claude",settings,{}).mode,"off");
  assert.deepEqual(sourceConfiguration("grok",settings,{}).env,{});
  assert.notEqual(sourceConfiguration("deepseek",settings,{}).revision,sourceConfiguration("deepseek",{},{}).revision);
});

test("widget exposes quota fields only and honors disabled, missing and expired windows", () => {
  const now=Date.parse("2030-01-01T00:00:00Z");
  const provider={id:"demo",name:"Demo",updatedAt:new Date(now).toISOString(),state:"ready",account:"private",windows:[{id:"weekly",usedPercent:17.22,resetsAt:"2030-01-02T00:00:00Z"}]};
  const snapshot={providers:[provider,{...provider,id:"empty",windows:[]},{...provider,id:"expired",windows:[{id:"weekly",usedPercent:100,resetsAt:"2029-12-31T00:00:00Z"}]}]};
  assert.deepEqual(widgetSnapshot(snapshot,false,now),{enabled:false,language:null,pools:[]});
  assert.deepEqual(widgetSnapshot(snapshot,true,now).pools,[{id:"demo",name:"Demo",remaining:83,reset:"2030-01-02T00:00:00Z",dayOnly:false,stale:false,staleAt:"2030-01-01T00:10:00.000Z",readAt:"2030-01-01T00:00:00.000Z",limits:[]}]);
});

test("widget leaves out the cards hidden in the app, plans and balances alike", async () => {
  const now = Date.parse("2030-01-01T00:00:00Z");
  const plan = (id) => ({ id, name: id, updatedAt: new Date(now).toISOString(), state: "ready", windows: [{ id: "weekly", usedPercent: 10, resetsAt: "2030-01-02T00:00:00Z" }] });
  const balance = { id: "deepseek--cloud1", name: "DeepSeek", updatedAt: new Date(now).toISOString(), state: "ready", billing: "prepaid", balance: { value: 5, currency: "USD" }, windows: [] };
  const snapshot = { providers: [plan("codex"), plan("codex--cloud1"), balance] };
  assert.match(JSON.stringify(widgetSnapshot(snapshot, true, now)), /codex--cloud1.*deepseek--cloud1/s);
  const answer = JSON.stringify(widgetSnapshot(snapshot, true, now, null, ["codex--cloud1", "deepseek--cloud1"]));
  assert.match(answer, /"codex"/);
  assert.doesNotMatch(answer, /cloud1/);
});

// WidgetFeedTests.swift reads an answer of this shape.
test("widget gets every limit of a card, and nothing private along with them", () => {
  const now = Date.parse("2030-01-01T00:00:00Z");
  const updatedAt = new Date(now).toISOString();
  const windows = [
    { id: "5h", label: "5-hour", usedPercent: 28.4, resetsAt: "2030-01-01T03:12:00Z", durationSeconds: 18_000 },
    { id: "weekly", label: "Weekly", usedPercent: 82, resetsAt: "2030-01-04T02:00:00Z", durationSeconds: 604_800 },
    { id: "spent", label: "Monthly", usedPercent: 100, resetsAt: "2029-12-31T00:00:00Z", durationSeconds: 2_592_000 },
  ];
  const [codex, fable] = withGauges([
    { id: "codex", name: "OpenAI Codex", plan: "Pro", accent: "#7095FE", state: "ready", updatedAt, windows,
      account: "someone@example.com", source: "/Users/someone/.codex", message: "private note" },
    { id: "fable", name: "Fable", state: "ready", updatedAt, windows: windows.slice(1, 2), mergedInto: "codex" },
  ]);
  const answer = widgetSnapshot({ providers: [codex, { ...fable, mergedInto: "codex" },
    { id: "deepseek", name: "DeepSeek", state: "ready", billing: "prepaid", balance: { value: 8.4, unit: "USD", label: "Balance" }, windows: [] },
    { id: "openrouter", name: "OpenRouter", state: "error", billing: "prepaid", balance: { value: 1, unit: "USD" }, windows: [] },
    { id: "kimi", name: "Kimi Code", state: "error", updatedAt, windows }] }, true, now);
  assert.equal(answer.plans, 1);
  assert.deepEqual(answer.balances, [{ id: "deepseek", name: "DeepSeek", value: 8.4, unit: "USD" }]);
  assert.equal(answer.pools.length, 1);
  const { limits, ...pool } = answer.pools[0];
  assert.deepEqual(pool, { id: "codex", name: "OpenAI Codex", remaining: 18, reset: "2030-01-04T02:00:00Z", dayOnly: false,
    stale: false, staleAt: "2030-01-01T00:10:00.000Z", readAt: updatedAt, plan: "Pro", accent: "#7095FE" });
  assert.deepEqual(limits, [
    { pool: 0, caption: "This week", tag: "Wk", remaining: 18, reset: "2030-01-04T02:00:00Z", dayOnly: false, seconds: 604_800 },
    { pool: 0, caption: "This session", tag: "5h", remaining: 72, reset: "2030-01-01T03:12:00Z", dayOnly: false, seconds: 18_000 },
  ]);
  assert.doesNotMatch(JSON.stringify(answer), /someone|private/);
});

test("widget is told which part of a plan a limit is about", () => {
  const now = Date.parse("2030-01-01T00:00:00Z");
  const updatedAt = new Date(now).toISOString();
  const weekly = { id: "weekly", label: "Weekly", usedPercent: 20, resetsAt: "2030-01-04T02:00:00Z", durationSeconds: 604_800 };
  const { pools } = widgetSnapshot({ providers: withGauges([
    { id: "claude", name: "Claude Code", state: "ready", updatedAt, windows: [weekly] },
    { id: "claude-fable", name: "Claude Fable", state: "ready", updatedAt, windows: [{ ...weekly, usedPercent: 100 }] },
    { id: "antigravity", name: "Antigravity", state: "ready", updatedAt,
      windows: ["Gemini", "Claude"].map((group) => ({ ...weekly, id: group, group })) },
  ]) }, true, now);
  const parts = Object.fromEntries(pools.map(({ id, limits }) => [id, limits.map(({ allowance, scope }) => [allowance, scope])]));
  assert.deepEqual(parts, {
    claude: [[undefined, undefined], [undefined, "Fable"]],
    antigravity: [["Gemini", undefined], ["Claude", undefined]],
  });
});

test("widget is told which limit is older than its plan", () => {
  const now = Date.parse("2030-01-01T00:00:00Z");
  const ago = (minutes) => new Date(now - minutes * 60_000).toISOString();
  const windows = [{ id: "weekly", label: "Weekly", usedPercent: 20, resetsAt: "2030-01-04T02:00:00Z", durationSeconds: 604_800 }];
  const claude = (account, card, fable) => [
    { id: `claude${account}`, name: "Claude Code", state: "ready", updatedAt: ago(card), windows },
    { id: `claude-fable${account}`, name: "Claude Fable", state: "ready", updatedAt: ago(fable), windows },
  ];
  const ages = (...providers) => Object.fromEntries(widgetSnapshot({ providers: withGauges(providers.flat()) }, true, now).pools
    .map(({ id, stale, limits }) => [id, [stale, ...limits.map((limit) => limit.stale ? limit.readAt : null)]]));
  // The status line brings no Fable limit, so that one may be hours older.
  assert.deepEqual(ages(claude("", 1, 180)), { claude: [false, null, ago(180)] });
  assert.deepEqual(ages(claude("", 1, 44)), { claude: [false, null, null] });
  // Of an old plan everything is old, and the plan says so.
  assert.deepEqual(ages(claude("", 180, 180)), { claude: [true, null, null] });
  assert.deepEqual(ages(claude("", 1, 1), claude("--work", 1, 300)), { claude: [false, null, null], "claude--work": [false, null, ago(300)] });
});

test("widget gets the language picked in the app, also while its readings are off", async () => {
  const file = join(await mkdtemp(join(tmpdir(), "usage-hub-desktop-")), "desktop-connections.json");
  const read = async (settings) => {
    await writeFile(file, JSON.stringify({ version: 1, ...settings }));
    const { widgetEnabled, language } = await readDesktopPreferences(file);
    return widgetSnapshot({ providers: [] }, widgetEnabled, Date.now(), language);
  };
  assert.deepEqual(await read({ language: "zh-Hans" }), { enabled: true, language: "zh-Hans", pools: [], plans: 0, balances: [] });
  assert.deepEqual(await read({ language: "ar", widgetEnabled: false }), { enabled: false, language: "ar", pools: [] });
  // Following the system, or a value that isn't a language at all.
  assert.equal((await read({})).language, null);
  assert.equal((await read({ language: 7 })).language, null);
  assert.equal((await readDesktopPreferences(join(tmpdir(), "no-such-directory", "none.json"))).language, null);
});

test("widget follows the shared staleness rule for old readings and manual snapshots", () => {
  const now = Date.parse("2030-01-03T12:00:00");
  const hoursAgo = (hours) => new Date(now - hours * 3_600_000).toISOString();
  const weekly = { id: "weekly", usedPercent: 40, resetsAt: "2030-01-08T00:00:00Z" };
  const pool = (id, updatedAt, extra = {}) => ({ id, name: id, state: "ready", updatedAt, windows: [weekly], ...extra });
  const dayOnly = (resetDate) => [{ id: "weekly", usedPercent: 40, resetsAt: null, resetDate }];
  const { pools } = widgetSnapshot({ providers: [
    pool("codex", hoursAgo(0.1)),
    pool("grok", hoursAgo(0.5)),
    pool("claude", hoursAgo(0.5)),
    pool("claude-fable", hoursAgo(2), { passive: true }),
    pool("manual-open", hoursAgo(30), { sourceKind: "manual", windows: dayOnly("2030-01-03") }),
    pool("manual-ended", hoursAgo(30), { sourceKind: "manual", windows: dayOnly("2030-01-02") }),
  ] }, true, now);
  assert.deepEqual(Object.fromEntries(pools.map(({ id, stale }) => [id, stale])), {
    codex: false, claude: false, "manual-open": false, grok: true, "claude-fable": true,
  });
  // Old as well, but nobody asks for it, and the widget is told so.
  assert.deepEqual(pools.filter((pool) => pool.passive).map((pool) => pool.id), ["claude-fable"]);
  const staleAt = Object.fromEntries(pools.map((pool) => [pool.id, pool.staleAt]));
  assert.equal(staleAt.claude, new Date(now + 15 * 60_000).toISOString());
  assert.equal(staleAt["manual-open"], new Date("2030-01-04T00:00:00").toISOString());
});

test("widget leaves out prepaid sources, which have no share left to show", () => {
  const now = Date.parse("2030-01-01T00:00:00Z");
  const card = { id: "openrouter", name: "OpenRouter", state: "ready", updatedAt: new Date(now).toISOString(),
    windows: [{ id: "weekly", usedPercent: 40, resetsAt: "2030-01-05T00:00:00Z" }] };
  assert.equal(widgetSnapshot({ providers: [card] }, true, now).pools.length, 1);
  assert.deepEqual(widgetSnapshot({ providers: [{ ...card, billing: "prepaid" }] }, true, now).pools, []);
});

test("Fable is not asked while Claude is off or is read without asking", () => {
  const fable = (claude) => sourceConfiguration("claude-fable", { sources: { claude, "claude-fable": { mode: "on" } } }, {}).mode;
  assert.equal(fable(undefined), "on");
  assert.equal(fable({ mode: "on", method: "active" }), "on");
  assert.equal(fable({ mode: "on", method: "passive" }), "off");
  assert.equal(fable({ mode: "off" }), "off");
});

test("the private env file sets only allowlisted keys, and a removed line stops applying", async () => {
  const dir = await mkdtemp(join(tmpdir(), "usage-hub-env-"));
  const file = join(dir, "env");
  const env = { USAGE_HUB_ENV_FILE: file, USAGE_HUB_GROK_BIN: "from-launch", PATH: "original" };
  await writeFile(file, 'USAGE_HUB_GROK_BIN="/opt/grok"\nUSAGE_HUB_CLAUDE_BIN=/opt/claude\nPATH=/tmp/evil\n');
  await loadPrivateEnvironment(env);
  assert.deepEqual(env, {
    USAGE_HUB_ENV_FILE: file, USAGE_HUB_GROK_BIN: "/opt/grok", USAGE_HUB_CLAUDE_BIN: "/opt/claude", PATH: "original",
  });
  await writeFile(file, "# both lines removed\n");
  await loadPrivateEnvironment(env);
  assert.deepEqual(env, { USAGE_HUB_ENV_FILE: file, USAGE_HUB_GROK_BIN: "from-launch", PATH: "original" });
});

// Nothing expands "~" on the way out of a file; .env.example writes paths with it.
test("a path under ~ or ~/ in the private env file is under the home folder", async () => {
  const file = join(await mkdtemp(join(tmpdir(), "usage-hub-env-")), "env");
  const env = { USAGE_HUB_ENV_FILE: file };
  await writeFile(file, "USAGE_HUB_DB=~/.usage-hub/usage.db\nKIMI_CODE_HOME=~\nKIMI_CODE_API_KEY=a~/b\n");
  await loadPrivateEnvironment(env);
  assert.equal(env.USAGE_HUB_DB, join(homedir(), ".usage-hub", "usage.db"));
  assert.equal(env.KIMI_CODE_HOME, homedir());
  assert.equal(env.KIMI_CODE_API_KEY, "a~/b");
});

test("cloud push never pairs a file setting with a launch setting on reload", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "usage-hub-push-"));
  const file = join(dir, "env");
  const env = {
    USAGE_HUB_ENV_FILE: file,
    USAGE_HUB_PUSH_URL: "https://launch.invalid",
    USAGE_HUB_PUSH_TOKEN: "launch-fixture",
  };
  const warn = t.mock.method(console, "warn", () => {});
  const url = "USAGE_HUB_PUSH_URL=https://file.invalid\n";
  const token = "USAGE_HUB_PUSH_TOKEN=file-fixture\n";
  await writeFile(file, url + token);
  assert.deepEqual(await loadPrivateEnvironment(env), { url: "https://file.invalid", token: "file-fixture" });

  for (const line of [token, url]) {
    await writeFile(file, line);
    assert.equal(await loadPrivateEnvironment(env), null);
    assert.equal(await loadPrivateEnvironment(env), null);
    assert.equal(warn.mock.callCount(), 1);
  }
  assert.match(warn.mock.calls[0].arguments[0], /must come from the same source/);

  await writeFile(file, "");
  assert.deepEqual(await loadPrivateEnvironment(env), { url: "https://launch.invalid", token: "launch-fixture" });
});

test("the Claude status line writes its snapshot where the collector is configured to read it", async () => {
  const home = await mkdtemp(join(tmpdir(), "usage-hub-statusline-"));
  const snapshot = join(home, "nested", "claude-quota.json");
  const envFile = join(home, "env");
  await writeFile(envFile, `USAGE_HUB_CLAUDE_QUOTA_FILE="${snapshot}"\n`);
  const script = fileURLToPath(new URL("../collector/claude-statusline.mjs", import.meta.url));
  const reset = Math.floor(Date.now() / 1000) + 86_400;
  const run = promisify(execFile)(process.execPath, [script], {
    env: { HOME: home, PATH: process.env.PATH, USAGE_HUB_ENV_FILE: envFile },
  });
  run.child.stdin.end(JSON.stringify({
    model: { display_name: "ignored" },
    rate_limits: { seven_day: { used_percentage: 18, resets_at: reset }, five_hour: { used_percentage: 250, resets_at: reset } },
  }));
  const { stdout } = await run;
  assert.equal(stdout.trim(), "week 82% left");
  const saved = JSON.parse(await readFile(snapshot, "utf8"));
  assert.deepEqual(saved.rateLimits, { seven_day: { used_percentage: 18, resets_at: reset } });
  assert.ok(Date.now() - Date.parse(saved.capturedAt) < 60_000);

  // Claude Code runs this after every reply: input it cannot use leaves the
  // line empty and one sentence behind, not a stack trace.
  for (const input of ["", "not json", "null"]) {
    const bad = promisify(execFile)(process.execPath, [script], {
      env: { HOME: home, PATH: process.env.PATH, USAGE_HUB_ENV_FILE: envFile },
    });
    bad.child.stdin.end(input);
    const said = await bad;
    assert.equal(said.stdout, "");
    assert.ok(said.stderr.trim().split("\n").length <= 1, said.stderr);
  }
});

test("malformed desktop-connections source entries fail closed, prototype keys are ignored, and extra env keys bust revisions", async (t) => {
  // Hand-edited string value like { "claude": "off" } must fail closed (mode: "off"), not stay auto/on!
  const handEdited = sourceConfiguration("claude", { sources: { claude: "off" } }, {});
  assert.equal(handEdited.mode, "off");
  assert.match(handEdited.problem, /must be an object/);
  assert.equal(sourceConfiguration("claude-fable", { sources: { claude: "off" } }, {}).mode, "off");

  // Prototype keys never match Object.prototype methods.
  const proto = sourceConfiguration("constructor", { sources: {} }, {});
  assert.equal(proto.problem, null);
  assert.equal(proto.mode, "auto");

  // Extra provider env vars bust the refresh clock revision.
  assert.notEqual(
    sourceConfiguration("kimi", {}, { KIMI_CODE_BASE_URL: "https://a.example" }).revision,
    sourceConfiguration("kimi", {}, { KIMI_CODE_BASE_URL: "https://b.example" }).revision,
  );
  assert.notEqual(
    sourceConfiguration("github-copilot", {}, { GITHUB_COPILOT_MONTHLY_CREDIT_LIMIT: "100" }).revision,
    sourceConfiguration("github-copilot", {}, { GITHUB_COPILOT_MONTHLY_CREDIT_LIMIT: "200" }).revision,
  );

  // Non-object "sources" and "shortcuts" in desktop-connections.json are rejected.
  const badDir = await mkdtemp(join(tmpdir(), "usage-hub-bad-prefs-"));
  t.after(() => rm(badDir, { recursive: true, force: true }));
  const file = join(badDir, "desktop-connections.json");
  await writeFile(file, JSON.stringify({ version: 1, sources: [] }));
  await assert.rejects(readDesktopPreferences(file), /"sources" must be an object/);
  await writeFile(file, JSON.stringify({ version: 1, shortcuts: [] }));
  await assert.rejects(readDesktopPreferences(file), /"shortcuts" must be an object/);
  await writeFile(file, JSON.stringify({ version: 1, shortcuts: "yes" }));
  await assert.rejects(readDesktopPreferences(file), /"shortcuts" must be an object/);

  // Malformed resetDate / resetsAt in widgetSnapshot must be rejected, never kept alive forever.
  const now = Date.parse("2030-01-03T12:00:00Z");
  const makeCard = (id, win) => ({
    id,
    name: id,
    state: "ready",
    sourceKind: "manual",
    updatedAt: new Date(now).toISOString(),
    windows: [{ id: "weekly", usedPercent: 40, ...win }],
  });
  const snap = widgetSnapshot({
    providers: [
      makeCard("bad-day", { resetsAt: null, resetDate: "2030-02-31" }),
      makeCard("bad-text", { resetsAt: null, resetDate: "not-a-date" }),
      makeCard("bad-num", { resetsAt: null, resetDate: 20300105 }),
      makeCard("bad-iso", { resetsAt: "not-a-timestamp" }),
      makeCard("good-day", { resetsAt: null, resetDate: "2030-01-05" }),
    ],
  }, true, now);
  assert.deepEqual(snap.pools.map((p) => p.id), ["good-day"]);
});

test("claude-quota millisecond resets, Muse calendar dates, and Orca malformed series are strictly validated", async (t) => {
  const now = Date.parse("2030-06-01T12:00:00.000Z");
  // Millisecond reset timestamp in the past must be rejected (not multiplied by 1000 into year 50000).
  assert.deepEqual(
    claudeSubscriptionLimits({ seven_day: { used_percentage: 20, resets_at: now - 60_000 } }, now),
    {},
  );
  assert.ok(
    claudeSubscriptionLimits({ seven_day: { used_percentage: 20, resets_at: now + 60_000 } }, now).seven_day,
  );
  // Oversized quota file is rejected safely.
  const dir = await mkdtemp(join(tmpdir(), "usage-hub-big-quota-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bigFile = join(dir, "quota.json");
  await writeFile(bigFile, "x".repeat(300 * 1024));
  assert.equal(await readClaudeQuota(bigFile, now), null);

  // Impossible calendar dates like Feb 31 must not silently roll over to March 3.
  assert.throws(
    () => normalizeMuseUsage({ weeklyRemaining: 50, resetDate: "2030-02-31", bonusTokens: 0 }, Date.parse("2030-02-28T00:00:00Z")),
    /weekly reset/i,
  );

  // Orca rejects array series and NaN clocks cleanly.
  assert.equal(orcaAntigravity({ version: 1, series: [] }, now), null);
  assert.equal(orcaAntigravity({ version: 1, series: {} }, Number.NaN), null);
});

test("widget keeps an hourly cloud reading for its declared lifetime, bounded by reset", () => {
  const now = Date.UTC(2030, 1, 1, 1);
  const provider = { id: "codex--cloud123456789abc", name: "Test", sourceKind: "remote_snapshot",
    attentionAfterSeconds: 7200, state: "ready", updatedAt: new Date(now - 3_600_000).toISOString(),
    windows: [{ id: "weekly", usedPercent: 22, resetsAt: new Date(now + 600_000).toISOString() }] };
  const at = ms => widgetSnapshot({ providers: [provider] }, true, ms).pools;
  assert.equal(at(now)[0].stale, false);
  assert.deepEqual(at(now + 600_000), []);
});
