import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { estimateMcodeTokenEstimates } from "../collector/cli-log-parsers.mjs";
import { discoverLogSources } from "../collector/league/discover.mjs";
import { retainHistory } from "../collector/league/history.mjs";
import { createMonthReader } from "../collector/league/month.mjs";
import { scan } from "../collector/league/route.mjs";
import { day, merge, modelBucket, priceRow } from "../collector/league/stats.mjs";
import { collectMcodeUsage, hasLocalCliLogs } from "../collector/providers/local-cli-tools.mjs";
import { providerCatalog } from "../collector/providers/index.mjs";
import { computePaybackSummary } from "../collector/subscriptions.mjs";

const now = new Date(2026, 10, 18, 12).getTime();
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

// The table as MiniMax Code 0.9.4 creates it.
const TABLE = `CREATE TABLE IF NOT EXISTS local_runtime_token_usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, agent_name TEXT NOT NULL,
  framework_type TEXT NOT NULL, turn_id TEXT, model TEXT, ts INTEGER NOT NULL,
  input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, reasoning_tokens INTEGER NOT NULL,
  cache_read_tokens INTEGER NOT NULL, cache_write_tokens INTEGER NOT NULL, cost_usd REAL, raw TEXT);`;

async function fixture(t) {
  const HOME = await mkdtemp(join(tmpdir(), "burnrings-mcode-"));
  t.after(() => rm(HOME, { recursive: true, force: true }));
  const file = join(HOME, ".minimax", "v2", "sqlite", "runtime-state.sqlite");
  async function add(rows, { path = file, table = TABLE } = {}) {
    await mkdir(dirname(path), { recursive: true });
    const db = new DatabaseSync(path);
    try {
      db.exec(table);
      const insert = db.prepare(`INSERT INTO local_runtime_token_usage (session_id, agent_name, framework_type, turn_id,
        model, ts, input_tokens, output_tokens, reasoning_tokens, cache_read_tokens, cache_write_tokens, cost_usd, raw)
        VALUES (?, 'main', 'pi-agent', 'turn', ?, ?, ?, ?, ?, ?, ?, ?, 'TOP_SECRET')`);
      for (const [session, model, ts, input, output, reasoning = 0, read = 0, write = 0, cost = null] of rows)
        insert.run(session, model, ts, input, output, reasoning, read, write, cost);
    } finally {
      db.close();
    }
  }
  return { HOME, env: { HOME }, file, add };
}

test("MiniMax Code adds the cache to the input and keeps reasoning inside the output", async (t) => {
  const { HOME, env, add } = await fixture(t);
  assert.equal(hasLocalCliLogs("mcode", env), false);
  assert.equal((await collectMcodeUsage(env, { now })).state, "needs_configuration");
  assert.deepEqual(await readdir(HOME), []);
  await add([
    ["a", "MiniMax-M3", now - 9 * DAY, 7, 7],
    ["a", "MiniMax-M3", now - 3 * DAY, 100, 50, 20, 800, 10, 0.5],
    // Two replies of one turn, and one of a subagent.
    ["a", "MiniMax-M3", now - HOUR, 100, 50, 20, 800, 10, 0],
    ["a", "MiniMax-M3", now - HOUR, 100, 50, 20, 800, 10, null],
    ["child", "MiniMax-M4", now - HOUR, 5, 5],
    ["a", null, now - HOUR, 1, 1],
    ["a", "MiniMax-M3", now + HOUR, 9, 9],
  ]);
  const [today, week] = await estimateMcodeTokenEstimates(env, { now });
  assert.equal(today.totalTokens, 960 * 2 + 10 + 2);
  assert.equal(today.uncachedInputTokens, 206);
  assert.equal(today.cachedInputTokens, 1600);
  assert.equal(today.cacheWriteTokens, 20);
  assert.equal(today.outputTokens, 106);
  assert.equal(today.reasoningOutputTokens, 40);
  // Neither a zero nor a missing price is a cost.
  assert.equal(today.providerReportedCostUsd, null);
  assert.equal(today.sessionCount, 2);
  assert.equal(today.estimated, false);
  assert.deepEqual(today.models.map(({ label }) => label), ["MiniMax-M3", "MiniMax-M4", "MiniMax Code"]);
  assert.equal(week.periodId, "rolling_7d");
  assert.equal(week.totalTokens, today.totalTokens + 960);
  assert.equal(week.providerReportedCostUsd, 0.5);
  const card = await collectMcodeUsage(env, { now });
  assert.deepEqual([card.id, card.name, card.state, card.tokenUsage.totalTokens], ["mcode", "MiniMax Code", "ready", today.totalTokens]);
  assert.doesNotMatch(JSON.stringify(card), /TOP_SECRET|child/);
  assert.ok(providerCatalog(env).find(({ id }) => id === "mcode").enabled);
  assert.equal(hasLocalCliLogs("mcode", { ...env, USAGE_HUB_MCODE_LOG_ESTIMATE: "off" }), false);
  assert.deepEqual(await readdir(join(HOME, ".minimax", "v2", "sqlite")), ["runtime-state.sqlite"]);
});

test("MiniMax Code skips damaged counters, unknown tables and unfinished writes without failing", async (t) => {
  const damaged = await fixture(t);
  await damaged.add([["a", "MiniMax-M3", now - HOUR, 10, 1]]);
  await damaged.add([["a", "MiniMax-M3", now - HOUR, -1, 1], ["a", "MiniMax-M3", now - HOUR, 1.5, 1],
    ["a", "MiniMax-M3", now - HOUR, "many", 1], ["a", "MiniMax-M3", now - HOUR, 1, 9_000_000_000_000_000_000n]]);
  const [today] = await estimateMcodeTokenEstimates(damaged.env, { now });
  assert.equal(today.totalTokens, 11);
  assert.match(today.coverageNote, /could not be read/);

  for (const row of [["a", "MiniMax-M3", "2026-11-18T11:00:00Z", 5, 1], ["a", "MiniMax-M3", now - HOUR + 0.5, 5, 1],
    ["a", "MiniMax-M3", now - HOUR, 0, 0, 1]]) {
    const { env, add } = await fixture(t);
    await add([["a", "MiniMax-M3", now - HOUR, 10, 1], row]);
    const [reading] = await estimateMcodeTokenEstimates(env, { now });
    assert.deepEqual([reading.totalTokens, reading.estimated], [11, true], String(row));
  }

  // Unreadable is not the same as unused.
  const other = await fixture(t);
  await other.add([]);
  assert.match((await collectMcodeUsage(other.env, { now })).message, /^No MiniMax Code token usage/);
  const db = new DatabaseSync(other.file);
  db.exec("ALTER TABLE local_runtime_token_usage RENAME TO renamed");
  db.close();
  for (const damage of [null, "not a database"]) {
    if (damage) await writeFile(other.file, damage);
    assert.deepEqual(await estimateMcodeTokenEstimates(other.env, { now }), []);
    assert.equal((await scan("mcode", other.env, now)).partial, true);
    assert.match((await collectMcodeUsage(other.env, { now })).message, /^Could not read the MiniMax Code/);
  }

  const busy = await fixture(t);
  await busy.add([["a", "MiniMax-M3", now - HOUR, 10, 1]]);
  const writer = new DatabaseSync(busy.file);
  t.after(() => writer.close());
  writer.exec(`PRAGMA journal_mode=WAL; INSERT INTO local_runtime_token_usage VALUES
    (NULL,'a','main','pi-agent',NULL,'MiniMax-M3',${now - HOUR},500,0,0,0,0,NULL,NULL)`);
  const files = await readdir(dirname(busy.file));
  const [pending] = await estimateMcodeTokenEstimates(busy.env, { now });
  assert.equal(pending.estimated, true);
  assert.deepEqual(await readdir(dirname(busy.file)), files);
  writer.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const [written] = await estimateMcodeTokenEstimates(busy.env, { now });
  assert.equal(written.totalTokens, 511);
  assert.equal(written.estimated, false);
});

test("MiniMax Code reads its own data folder and never follows a link", async (t) => {
  const { HOME, env, add } = await fixture(t);
  const custom = join(HOME, "custom");
  const path = join(custom, "v2", "sqlite", "runtime-state.sqlite");
  await add([["a", "MiniMax-M3", now - HOUR, 20, 2]], { path });
  const [today] = await estimateMcodeTokenEstimates({ ...env, MINIMAX_DATA_DIR: ` ${custom} ` }, { now });
  assert.equal(today.totalTokens, 22);
  await symlink(custom, join(HOME, ".minimax"));
  assert.equal(hasLocalCliLogs("mcode", env), false);
  assert.deepEqual(await estimateMcodeTokenEstimates(env, { now }), []);
  const slash = { ...env, MINIMAX_DATA_DIR: join(HOME, ".minimax") + "/" };
  assert.equal(hasLocalCliLogs("mcode", slash), false);
  assert.deepEqual(await estimateMcodeTokenEstimates(slash, { now }), []);
  await rename(path, path + ".moved");
  await symlink(path + ".moved", path);
  assert.deepEqual(await estimateMcodeTokenEstimates({ ...env, MINIMAX_DATA_DIR: custom }, { now }), []);
});

test("BurnBoard and the MiniMax plan value read MiniMax Code at list prices", async (t) => {
  const { HOME, env, add } = await fixture(t);
  await mkdir(join(HOME, ".minimax", "v2", "sqlite"), { recursive: true });
  assert.deepEqual(await discoverLogSources(env, {}), []);
  await add([]);
  assert.deepEqual(await discoverLogSources(env, {}), []);
  await add([["a", "MiniMax-M3", now - HOUR, 1_000_000, 1_000_000, 0, 1_000_000], ["a", "MiniMax-M3.1-Flash", now - HOUR, 1_000_000, 0]]);
  assert.deepEqual(await discoverLogSources(env, {}), ["mcode"]);
  const { rows, partial } = await scan("mcode", env, now);
  assert.equal(partial, false);
  assert.deepEqual(rows.map(({ model, total }) => [model, total]).sort(), [["minimax-m3", 3_000_000], ["minimax-m3.1-flash", 1_000_000]]);
  assert.deepEqual(rows.map((row) => priceRow(row).costUsd.toFixed(2)).sort(), ["0.15", "1.56"]);
  for (const name of ["minimax-m2.7", "minimax-m4", "minimax-m4-highspeed"]) assert.equal(modelBucket(name), name);
  const month = await createMonthReader(scan)([{ id: "mcode" }], {}, env, now);
  const { byProvider } = computePaybackSummary({ now, usageByProviderUsd: month.usageByProviderUsd });
  assert.equal(byProvider.minimax.usageCostUsd.toFixed(2), "1.71");
  // A second data folder is a second account.
  const work = join(HOME, "work");
  await add([["b", "MiniMax-M4", now - HOUR, 1_000_000, 0, 0, 0, 1_000_000]], { path: join(work, "v2", "sqlite", "runtime-state.sqlite") });
  const desktop = { sources: { mcode: { accounts: [{ key: "k3f9", values: { MINIMAX_DATA_DIR: work } }] } } };
  const both = await createMonthReader(scan)([{ id: "mcode" }, { id: "mcode--k3f9" }], desktop, env, now);
  assert.equal(both.usageByProviderUsd.mcode.toFixed(2), "3.31");
  assert.deepEqual(both.incompleteProviders, []);
});

test("Counters saved before MiniMax's Flash models had names are not counted beside the named ones", async (t) => {
  const { HOME } = await fixture(t);
  const row = (model, total) => ({ date: day(now), source: "opencode", key: "a".repeat(32), model, total, cache: 0, output: 0, write: 0 });
  const hash = (value) => createHash("sha256").update(value).digest("hex");
  const scanned = [row("minimax-m3.1-flash", 500), row("grok-4.7", 200)];
  for (const [names, saved] of [[2, [row("other", 700)]], [3, [row("other", 500), row("grok-4.7", 200)]]]) {
    const report = merge([{ version: 1, rows: saved }], now);
    const file = join(HOME, `opencode-${hash("home").slice(0, 24)}.json`);
    const body = JSON.stringify({ report, checksum: hash(JSON.stringify(report)), names });
    for (const path of [file, file + ".bak"]) await writeFile(path, body);
    const { rows } = await retainHistory("opencode", { HOME: "home" }, { version: 1, rows: scanned }, now, true, HOME);
    assert.deepEqual(rows.map(({ model, total }) => [model, total]).sort(), [["grok-4.7", 200], ["minimax-m3.1-flash", 500]], String(names));
  }
});
