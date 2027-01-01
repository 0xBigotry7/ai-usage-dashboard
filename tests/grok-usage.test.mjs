import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { _clearCliLogParserCache, estimateGrokTokenEstimates, grokSessionsDir, hasLocalCliSourceLogs } from "../collector/cli-log-parsers.mjs";
import { collectByMethod } from "../collector/collection-method.mjs";
import { discoverLogSources } from "../collector/league/discover.mjs";
import { retainHistory } from "../collector/league/history.mjs";
import { createMonthReader } from "../collector/league/month.mjs";
import { scan } from "../collector/league/route.mjs";
import { day, merge, modelBucket, priceRow } from "../collector/league/stats.mjs";
import { providerAdapters } from "../collector/providers/index.mjs";
import { collectGrokUsage } from "../collector/providers/grok.mjs";

const now = new Date(2026, 10, 18, 12).getTime();
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MODEL = "grok-4.7-build";
const adapter = providerAdapters.find(({ id }) => id === "grok");

function counters(input, output, { cached = 0, written = 0, reasoning = 0, ticks, ...rest } = {}) {
  return {
    inputTokens: input, outputTokens: output, cachedReadTokens: cached, cacheCreationTokens: written,
    reasoningTokens: reasoning, totalTokens: input + output, modelCalls: 1,
    ...(ticks === undefined ? {} : { costUsdTicks: ticks }), ...rest,
  };
}

function turn(number, at, usage, models = { [MODEL]: usage }) {
  return {
    turnNumber: number, endedAt: new Date(at).toISOString(), ...usage, turnCount: 1,
    primaryModelId: Object.keys(models)[0], modelUsage: models,
  };
}

async function fixture(t) {
  _clearCliLogParserCache();
  const HOME = await mkdtemp(join(tmpdir(), "burnrings-grok-"));
  t.after(() => rm(HOME, { recursive: true, force: true }));
  async function session(id, turns, { root = join(HOME, ".grok"), project = "%2Fwork%2Fdemo", summary = {}, usage } = {}) {
    const dir = join(root, "sessions", ...(project === null ? [] : [project]), id);
    await mkdir(dir, { recursive: true });
    if (summary) await writeFile(join(dir, "summary.json"), JSON.stringify({ session_summary: "TOP_SECRET", ...summary }));
    await writeFile(join(dir, "usage.json"), usage ?? JSON.stringify({ sessionId: id, turns }));
    return dir;
  }
  return { HOME, env: { HOME }, session };
}

test("Grok Build counts finished turns by model, with the cache in the input and reasoning in the output", async (t) => {
  const { env, session } = await fixture(t);
  const first = counters(1000, 100, { cached: 600, written: 50, reasoning: 40, ticks: 25_000_000 });
  const second = counters(300, 30, { ticks: 5_000_000 });
  await session("a", [
    turn(0, now - 9 * DAY, counters(7, 7)),
    turn(1, now - 3 * DAY, first),
    turn(2, now - HOUR, counters(1300, 130, { cached: 600, written: 50, reasoning: 40, ticks: 30_000_000 }),
      { [MODEL]: first, "grok-4.3": second }),
    turn(3, now + HOUR, counters(9, 9)),
  ]);
  const [today, week] = await estimateGrokTokenEstimates(env, { now });
  assert.deepEqual([today.periodId, week.periodId], ["today", "rolling_7d"]);
  assert.equal(today.totalTokens, 1430);
  assert.equal(today.inputTokens, 1300);
  assert.equal(today.uncachedInputTokens, 650);
  assert.equal(today.cachedInputTokens, 600);
  assert.equal(today.cacheWriteTokens, 50);
  assert.equal(today.outputTokens, 130);
  assert.equal(today.reasoningOutputTokens, 40);
  assert.equal(today.providerReportedCostUsd, 0.003);
  assert.deepEqual(today.models.map((m) => [m.label, m.estimatedTokens]), [[MODEL, 1100], ["grok-4.3", 330]]);
  assert.equal(week.totalTokens, 1430 + 1100);
  assert.equal(week.sessionCount, 1);
  assert.equal(week.estimated, false);
  assert.doesNotMatch(JSON.stringify([today, week]), /TOP_SECRET|demo/);
});

test("Grok Build counts subagents and copied turns once", async (t) => {
  const { env, session } = await fixture(t);
  const shared = turn(1, now - 2 * HOUR, counters(500, 50));
  await session("parent", [shared, turn(2, now - HOUR, counters(100, 10))]);
  // A fork keeps the copied turn and adds its own.
  await session("fork", [shared, turn(2, now - HOUR + 1000, counters(200, 20))],
    { project: "%2Fwork%2Fother", summary: { session_kind: "fork", parent_session_id: "parent" } });
  // The parent's turns already hold this usage.
  for (const kind of ["subagent", "subagent_fork"])
    await session(kind, [turn(1, now - HOUR, counters(90, 9))], { summary: { session_kind: kind } });
  await session("no-summary", [turn(1, now - HOUR, counters(1, 1))], { summary: null });
  for (const read of ["first", "cached"]) {
    const [today] = await estimateGrokTokenEstimates(env, { now });
    assert.equal(today.totalTokens, 550 + 110 + 220 + 2, read);
    assert.equal(today.estimated, false, read);
  }
});

test("A saved session keeps its turns when a fork of it is found in another folder", async (t) => {
  const { HOME, env, session } = await fixture(t);
  const history = join(HOME, "history");
  const shared = turn(1, now - HOUR, counters(500, 50));
  await session("01a2-parent", [shared], { project: "%2Fwork%2Fz" });
  const save = async () => retainHistory("grok", env, await scan("grok", env, now), now, true, history);
  await save();
  _clearCliLogParserCache();
  await session("01a3-fork", [shared], { project: "%2Fwork%2Fa", summary: { session_kind: "fork" } });
  assert.equal((await save()).rows.reduce((sum, { total }) => sum + total, 0), 550);
});

test("Grok Build reads the sessions of its agent host, beside or without the older ones", async (t) => {
  const { HOME, env, session } = await fixture(t);
  const host = { root: join(HOME, ".grok", "agent-host"), project: null, summary: null };
  const shared = turn(1, now - 2 * HOUR, counters(500, 50));
  assert.equal(hasLocalCliSourceLogs("grok", env), false);
  await mkdir(join(host.root, "sessions", "no-turns"), { recursive: true });
  assert.deepEqual(await discoverLogSources(env, {}), []);
  await session("hosted", [shared, turn(2, now - HOUR, counters(100, 10))], host);
  // There is no sessions folder yet: a new installation has only the host's.
  assert.equal(hasLocalCliSourceLogs("grok", env), true);
  assert.deepEqual(await discoverLogSources(env, {}), ["grok"]);
  const total = async () => {
    const [today] = await estimateGrokTokenEstimates(env, { now });
    assert.equal(today.estimated, false);
    return today.totalTokens;
  };
  assert.equal(await total(), 550 + 110);
  // The same turn in both places counts once.
  await session("older", [shared, turn(2, now - HOUR + 1000, counters(200, 20))]);
  for (const read of ["first", "cached"]) assert.equal(await total(), 550 + 110 + 220, read);
  assert.equal((await scan("grok", env, now)).rows.reduce((sum, row) => sum + row.total, 0), 880);
});

test("Grok Build never follows a link to its agent host", async (t) => {
  const { HOME, env, session } = await fixture(t);
  await session("a", [turn(1, now - HOUR, counters(10, 1))]);
  await session("b", [turn(1, now - HOUR, counters(500, 1))], { root: join(HOME, "elsewhere"), project: null });
  await symlink(join(HOME, "elsewhere"), join(HOME, ".grok", "agent-host"));
  const [today] = await estimateGrokTokenEstimates(env, { now });
  assert.equal(today.totalTokens, 11);
  assert.equal(today.estimated, true);
});

test("Grok Build marks damaged records approximate and keeps the valid ones", async (t) => {
  const valid = turn(1, now - HOUR, counters(10, 1));
  for (const [name, turns, total = 11] of [
    ["a negative counter", [valid, turn(2, now, counters(-1, 1))]],
    ["a cache larger than the input", [valid, turn(2, now, counters(5, 1, { cached: 6 }))]],
    ["reasoning larger than the output", [valid, turn(2, now, counters(5, 1, { reasoning: 2 }))]],
    ["a turn without a time", [valid, { ...valid, endedAt: "soon" }]],
    ["usage that Grok calls incomplete", [turn(1, now - HOUR, counters(10, 1, { usageIsIncomplete: true }))]],
    ["incomplete usage of one model", [turn(1, now - HOUR, counters(10, 1), { [MODEL]: counters(10, 1, { usageIsIncomplete: true }) })]],
    ["no usage for a model", [turn(1, now - HOUR, counters(5, 1), { [MODEL]: null }), turn(2, now - HOUR, counters(10, 1))]],
    ["text as usage", [turn(1, now - HOUR, counters(5, 1), { [MODEL]: "many" }), turn(2, now - HOUR, counters(10, 1))]],
  ]) {
    const { env, session } = await fixture(t);
    await session("a", turns);
    const [today] = await estimateGrokTokenEstimates(env, { now });
    assert.equal(today.totalTokens, total, name);
    assert.equal(today.estimated, true, name);
    assert.match(today.coverageNote, /could not be read/, name);
  }
  for (const usage of ["{", "[]", JSON.stringify({ session: { totalTokens: 5 }, turns: [] })]) {
    const { env, session } = await fixture(t);
    await session("a", [], { usage });
    await session("b", [valid]);
    const [today] = await estimateGrokTokenEstimates(env, { now });
    assert.equal(today.totalTokens, 11, usage);
    assert.equal(today.estimated, true, usage);
  }
});

test("Grok Build leaves out the cost of a partial bill but keeps its tokens", async (t) => {
  const { env, session } = await fixture(t);
  await session("a", [
    turn(1, now - HOUR, counters(10, 1, { ticks: 2_000_000_000_000 })),
    turn(2, now - HOUR, counters(20, 2, { ticks: 90_000_000_000, costIsPartial: true })),
  ]);
  const [today] = await estimateGrokTokenEstimates(env, { now });
  assert.equal(today.totalTokens, 33);
  assert.equal(today.providerReportedCostUsd, 200);
  assert.equal(today.providerReportedCostComplete, false);
  assert.equal(today.estimated, false);
});

test("Grok Build never follows a link, and an empty or disabled source has no reading", async (t) => {
  const { HOME, env, session } = await fixture(t);
  assert.equal(hasLocalCliSourceLogs("grok", env), false);
  assert.deepEqual(await estimateGrokTokenEstimates(env, { now }), []);
  const dir = await session("a", [turn(1, now - HOUR, counters(10, 1))]);
  const elsewhere = await session("b", [turn(1, now - HOUR, counters(500, 1))], { root: join(HOME, "elsewhere") });
  const project = join(dir, "..");
  await symlink(elsewhere, join(project, "linked"));
  await mkdir(join(project, "file"));
  await symlink(join(elsewhere, "usage.json"), join(project, "file", "usage.json"));
  const [today] = await estimateGrokTokenEstimates(env, { now });
  assert.equal(today.totalTokens, 11);
  assert.equal(today.estimated, true);
  assert.equal(hasLocalCliSourceLogs("grok", env), true);
  const off = { ...env, USAGE_HUB_GROK_LOG_ESTIMATE: "off" };
  assert.equal(hasLocalCliSourceLogs("grok", off), false);
  assert.deepEqual(await estimateGrokTokenEstimates(off, { now }), []);
  await rename(join(HOME, ".grok"), join(HOME, "moved"));
  await symlink(join(HOME, "moved"), join(HOME, ".grok"));
  assert.equal(hasLocalCliSourceLogs("grok", env), false);
  assert.deepEqual(await estimateGrokTokenEstimates(env, { now }), []);
});

test("The Grok Build card keeps each account's tokens apart, with or without a limit", async (t) => {
  const { HOME, env, session } = await fixture(t);
  await session("a", [turn(1, now - HOUR, counters(10, 1))]);
  const work = join(HOME, ".grok-work");
  await session("b", [turn(1, now - HOUR, counters(200, 20))], { root: work });
  const read = async (source, extra) =>
    (await collectByMethod(adapter, "passive", source, () => assert.fail("no query"), now, extra))[0];
  assert.equal(adapter.configured(env), true);
  assert.equal((await read(env, false)).tokenUsage.totalTokens, 11);
  assert.equal((await read({ ...env, GROK_HOME: work }, true)).tokenUsage.totalTokens, 220);
  // Without a folder of its own, an account must not show the default one's tokens.
  assert.equal((await read(env, true)).tokenUsage, undefined);
  assert.equal(grokSessionsDir({ HOME, GROK_HOME: ` ${work} ` }), join(work, "sessions"));
});

test("A Grok query adds local tokens to the limit and keeps them when it fails", async (t) => {
  const { HOME, env, session } = await fixture(t);
  const at = Date.now();
  await session("a", [turn(1, at - 6 * DAY, counters(1000, 0)), turn(2, at - 1000, counters(10, 1))]);
  const binary = join(HOME, "grok");
  const reply = { config: { creditUsagePercent: 12, currentPeriod: {
    type: "USAGE_PERIOD_TYPE_WEEKLY",
    start: new Date(at - DAY).toISOString(), end: new Date(at + 6 * DAY).toISOString(),
  } } };
  await writeFile(binary, `#!/usr/bin/env node
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id } = JSON.parse(line);
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result: id === 1 ? {} : ${JSON.stringify(reply)} }));
});
`, { mode: 0o755 });
  const card = await collectGrokUsage({ ...env, PATH: process.env.PATH, USAGE_HUB_GROK_BIN: binary });
  assert.equal(card.state, "ready");
  assert.equal(card.windows[0].usedPercent, 12);
  const layer = (id) => card.tokenEstimates.find(({ periodId }) => periodId === id)?.totalTokens;
  // The plan's week began yesterday. The 7-day layer still holds the turn before it.
  assert.equal(layer("weekly_cycle"), 11);
  assert.equal(layer("rolling_7d"), 1011);
  for (const [program, state] of [["/usr/bin/false", "error"], [join(HOME, "gone"), "needs_configuration"]]) {
    const failed = await collectGrokUsage({ ...env, PATH: process.env.PATH, USAGE_HUB_GROK_BIN: program });
    assert.equal(failed.state, state);
    assert.equal(failed.tokenEstimates.find(({ periodId }) => periodId === "rolling_7d").totalTokens, 1011, program);
  }
});

test("BurnBoard and the monthly value read Grok Build under its published names and list prices", async (t) => {
  const { env, session } = await fixture(t);
  await mkdir(join(env.HOME, ".grok", "sessions", "%2Fempty", "no-turns"), { recursive: true });
  assert.deepEqual(await discoverLogSources(env, {}), []);
  await session("a", [turn(1, now - HOUR, counters(1_000_000, 100_000, { cached: 800_000 }))]);
  assert.deepEqual(await discoverLogSources(env, {}), ["grok"]);
  assert.deepEqual(await discoverLogSources({ ...env, USAGE_HUB_DISABLE_PROVIDERS: "grok" }, {}), []);
  const { rows, partial } = await scan("grok", env, now);
  assert.equal(partial, false);
  assert.deepEqual(rows.map(({ source, model, total, cache, output }) => [source, model, total, cache, output]),
    [["grok", MODEL, 1_100_000, 800_000, 100_000]]);
  // 0.2M input at $2, 0.8M cached at $0.50 and 0.1M output at $6 per million.
  assert.equal(priceRow(rows[0]).costUsd.toFixed(6), "1.400000");
  const month = await createMonthReader(scan)([{ id: "grok" }], {}, env, now);
  assert.equal(month.usageByProviderUsd.grok.toFixed(6), "1.400000");
  assert.deepEqual(month.incompleteProviders, []);
  // Written cache tokens have no price of their own, so they cost what input does.
  assert.equal(priceRow({ ...rows[0], write: 200_000 }).costUsd.toFixed(6), "1.400000");
  for (const name of ["grok-4", "grok-4.7", MODEL, "grok-4.1-fast", "grok-3-mini", "grok-code-fast-1"])
    assert.equal(modelBucket(name), name);
  for (const name of ["grok", "grok-acme", "grok-4.7-acme", "my-grok-4", "grok-code-acme"])
    assert.equal(modelBucket(name), "other");
});

test("Counters saved before Grok models had names are not counted beside the named ones", async (t) => {
  const { HOME } = await fixture(t);
  const today = day(now);
  const row = (key, model, total) => ({ date: today, source: "opencode", key: key.repeat(32), model, total, cache: 0, output: 0, write: 0 });
  const hash = (value) => createHash("sha256").update(value).digest("hex");
  const save = async (rows, names) => {
    const report = merge([{ version: 1, rows }], now);
    const file = join(HOME, `opencode-${hash("home").slice(0, 24)}.json`);
    const body = JSON.stringify({ report, checksum: hash(JSON.stringify(report)), names });
    for (const path of [file, file + ".bak"]) await writeFile(path, body);
  };
  const totals = async (rows) => Object.fromEntries((await retainHistory("opencode", { HOME: "home" }, { version: 1, rows }, now, true, HOME))
    .rows.map((x) => [`${x.key[0]} ${x.model}`, x.total]).sort());
  // a: read again in full. b: its log has shrunk, beside a model that had a name already.
  await save([row("a", "other", 500), row("b", "other", 900), row("b", "glm-5", 1000)], 2);
  assert.deepEqual(await totals([row("a", "grok-4.7", 500), row("b", "grok-4.7", 100), row("b", "glm-5", 1000)]),
    { "a grok-4.7": 500, "b glm-5": 1000, "b other": 900 });
});

test("Grok Build 2.0 is asked through its usage command, per account", async (t) => {
  const { HOME, env } = await fixture(t);
  const binary = join(HOME, "grok"), asked = join(HOME, "asked");
  // Initialize still works there, but the billing extension is gone.
  const tool = (usage, { code = -32601, exit = 0 } = {}) => writeFile(binary, `#!/usr/bin/env node
const args = process.argv.slice(2).join(" ");
require("node:fs").appendFileSync(${JSON.stringify(asked)}, args + "\\n");
if (args === "--no-auto-update usage --json") {
  ${usage}
  process.exitCode = ${exit};
} else require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id } = JSON.parse(line);
  console.log(JSON.stringify(id === 1 ? { jsonrpc: "2.0", id, result: {} }
    : { jsonrpc: "2.0", id, error: { code: ${code}, message: "Method not found" } }));
});
`, { mode: 0o755 });
  const read = (home) => collectGrokUsage({
    ...env, PATH: process.env.PATH, USAGE_HUB_GROK_BIN: binary, ...(home && { GROK_HOME: home }),
  });
  const print = (reply) => `console.log(JSON.stringify(${reply}, null, 2));`;
  const reply = (fields = "") => `{ status: "ok", plan: "Sample", period: "weekly", usedPercent: 0,
    resetsAt: "2099-01-07T00:00:00Z", partialFailure: null, ${fields} }`;

  await tool(print(reply('usedPercent: process.env.GROK_HOME ? 41.96 : 0')));
  const first = await read();
  assert.equal(first.state, "ready");
  assert.equal(first.plan, "Sample");
  assert.deepEqual(
    first.windows.map(({ id, usedPercent, durationSeconds, resetsAt }) => [id, usedPercent, durationSeconds, resetsAt]),
    [["weekly", 0, 604_800, "2099-01-07T00:00:00.000Z"]],
  );
  assert.equal((await read(join(HOME, ".grok-work"))).windows[0].usedPercent, 42);
  await tool(print(reply('period: "monthly"')));
  assert.equal((await read()).windows[0].id, "monthly");

  for (const [name, usage, options, state] of [
    ["signed out", 'console.error("Error: Not signed in. Run grok login --device-code");', { exit: 1 }, "auth_error"],
    ["another status", print(reply('status: "unavailable"')), {}, "error"],
    ["no percentage", print(reply("usedPercent: undefined")), {}, "error"],
    ["an unknown period", print(reply('period: "daily"')), {}, "error"],
    ["no JSON", 'console.log("Usage: 4%");', {}, "error"],
  ]) {
    await tool(usage, options);
    assert.equal((await read()).state, state, name);
  }

  // Any other refusal is the answer. An older version is not handed a command
  // that it may not have.
  await writeFile(asked, "");
  await tool(print(reply()), { code: -32000 });
  assert.equal((await read()).state, "error");
  assert.equal(await readFile(asked, "utf8"), "--no-auto-update agent stdio\n");
});
