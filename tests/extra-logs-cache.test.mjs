import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { appendFile, mkdir, mkdtemp, readdir, rename, rm, unlink, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  _clearCliLogParserCache,
  estimateCommandCodeTokenEstimates,
  estimateGeminiCliTokenEstimates,
  estimateOpenCodeTokenEstimates,
  estimateQwenCodeTokenEstimates,
} from "../collector/cli-log-parsers.mjs";
import { scan } from "../collector/league/route.mjs";

const now = new Date(2025, 4, 12, 23, 59, 59).getTime();
const line = (data) => JSON.stringify(data) + "\n";

async function fixture(t) {
  const HOME = await mkdtemp(join(tmpdir(), "extra-cache-"));
  t.after(async () => {
    _clearCliLogParserCache();
    await rm(HOME, { recursive: true, force: true });
  });
  return { HOME };
}

function watchReads(t) {
  const spy = t.mock.method(fs, "createReadStream");
  syncBuiltinESMExports();
  t.after(() => {
    spy.mock.restore();
    syncBuiltinESMExports();
  });
  return () => spy.mock.calls.map(({ arguments: [path] }) => path);
}

test("Qwen shares parses with BurnBoard and deduplicates the current files in order", async t => {
  const env = await fixture(t);
  const dir = join(env.HOME, ".qwen", "projects", "project", "chats");
  await mkdir(dir, { recursive: true });
  const a = join(dir, "a.jsonl");
  const b = join(dir, "b.jsonl");
  const record = count => line({
    type: "assistant", sessionId: "mirror", model: "qwen3-coder", timestamp: now,
    usageMetadata: { promptTokenCount: count, candidatesTokenCount: 0, totalTokenCount: count },
  });
  await writeFile(a, record(10));
  await writeFile(b, record(90));
  const reads = watchReads(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const today = async () => (await estimateQwenCodeTokenEstimates(env, now))[0].totalTokens;
  assert.equal(await today(), 10);
  assert.equal((await scan("qwen-code", env, now, true)).rows[0].total, 10);
  assert.deepEqual(reads(), [a, b]);

  await appendFile(b, record(20));
  const time = new Date(now);
  await utimes(b, time, time);
  assert.equal(await today(), 30);
  await unlink(a);
  assert.equal(await today(), 110, "previously shadowed turn must reappear");
  assert.deepEqual(reads(), [a, b, b]);

  const replacement = join(dir, "new");
  await writeFile(replacement, record(60) + record(20));
  await utimes(replacement, time, time);
  await rename(replacement, b);
  assert.equal(await today(), 80);
  t.mock.timers.tick(60_001);
  assert.equal(await today(), 80);
  assert.deepEqual(reads(), [a, b, b, b], "default refresh should hit the cache");
  t.mock.timers.tick(120_001);
  t.mock.timers.tick(120_001);
  assert.equal(await today(), 80);
  assert.deepEqual(reads(), [a, b, b, b, b]);
  assert.deepEqual(await readdir(env.HOME), [".qwen"]);
});

test("Gemini recalculates local days, UTC key and history bounds, including future turns", async t => {
  const env = await fixture(t);
  const dir = join(env.HOME, ".gemini", "tmp");
  await mkdir(dir, { recursive: true });
  const path = join(dir, "run.jsonl");
  const past = now - 20 * 86_400_000;
  const future = now + 2000;
  const message = (id, timestamp, input) => line({
    type: "gemini", id, timestamp, model: "gemini-2.5-pro", tokens: { input, output: 0 },
  });
  await writeFile(path, line({ type: "init", session_id: "fixture" }) +
    message("past", past, 40) + message("today", now, 10) + message("future", future, 20));
  const reads = watchReads(t);
  assert.equal((await estimateGeminiCliTokenEstimates(env, now))[0].totalTokens, 10);
  const report = await scan("gemini-cli", env, now, true);
  const day = new Date(past).toISOString().slice(0, 10);
  const key = createHash("sha256").update(`gemini-cli/${day}/fixture`).digest("hex").slice(0, 32);
  assert.equal(report.rows.find(row => row.key === key).total, 40);
  assert.equal(report.rows.length, 2);
  const [today, week] = await estimateGeminiCliTokenEstimates(env, future);
  assert.equal(today.totalTokens, 20);
  assert.equal(week.totalTokens, 30);
  assert.deepEqual(reads(), [path]);

  await appendFile(path, message("today", now, 15));
  assert.equal((await estimateGeminiCliTokenEstimates(env, now))[0].totalTokens, 15);
  assert.deepEqual(reads(), [path, path]);
});

test("Command Code rechecks default models and rewinds, preserving paid zero-token turns only in estimates", async t => {
  const env = await fixture(t);
  const root = join(env.HOME, ".commandcode");
  const dir = join(root, "projects", "project");
  await mkdir(dir, { recursive: true });
  const config = join(root, "config.json");
  const path = join(dir, "session.jsonl");
  const turn = (id, parentId, inputTokens, costUsd = 0) => line({
    id, parentId, timestamp: now, type: "message", message: { role: "assistant" },
    usage: { inputTokens, costUsd },
  });
  await writeFile(config, line({ model: "openai/gpt-5.4" }));
  await writeFile(path, turn("root", null, 10) + turn("old", "root", 90) + turn("paid", "old", 0, 0.2));
  const reads = watchReads(t);
  assert.equal((await scan("command-code", env, now, true)).rows[0].total, 100);
  const [first] = await estimateCommandCodeTokenEstimates(env, now);
  assert.equal(first.providerReportedCostUsd, 0.2);
  assert.equal(first.models[0].label, "gpt-5.4");
  assert.deepEqual(reads(), [path]);
  await writeFile(config, line({ model: "openai/gpt-5.5" }));
  assert.equal((await estimateCommandCodeTokenEstimates(env, now))[0].models[0].label, "gpt-5.5");
  await appendFile(path, turn("new", "root", 15));
  const [rewound] = await estimateCommandCodeTokenEstimates(env, now);
  assert.equal(rewound.totalTokens, 25);
  assert.equal(rewound.providerReportedCostUsd, 0);
  assert.deepEqual(reads(), [path, path, path]);
});

test("OpenCode invalidates on WAL-only changes, then falls back to shadowed JSON on DB deletion", async t => {
  const env = await fixture(t);
  const dir = join(env.HOME, ".local", "share", "opencode");
  const legacy = join(dir, "storage", "message", "session");
  await mkdir(legacy, { recursive: true });
  const path = join(dir, "opencode.db");
  const message = input => line({
    id: "shared", sessionID: "session", modelID: "gpt-5.4", role: "assistant",
    time: { created: now }, tokens: { input, output: 0, cache: { read: 0, write: 0 } },
  });
  await writeFile(join(legacy, "a.json"), message(90));
  await writeFile(join(legacy, "b.json"), message(-1));
  const db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
      CREATE TABLE message(id TEXT PRIMARY KEY, session_id TEXT, data TEXT)`);
    const update = db.prepare("INSERT OR REPLACE INTO message VALUES ('shared','session',?)");
    update.run(message(10));
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const queries = t.mock.method(DatabaseSync.prototype, "prepare");
    const [first] = await estimateOpenCodeTokenEstimates(env, now);
    assert.equal(first.totalTokens, 10);
    assert.equal(first.estimated, false);
    const count = queries.mock.callCount();
    assert.ok(count > 0);
    await scan("opencode", env, now, true);
    assert.equal(queries.mock.callCount(), count);
    update.run(message(20));
    await estimateOpenCodeTokenEstimates(env, now);
    assert.ok(queries.mock.callCount() > count);
    // The immutable reader may only see the write after the writer checkpoints.
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    assert.equal((await estimateOpenCodeTokenEstimates(env, now))[0].totalTokens, 20);
  } finally {
    db.close();
  }
  await unlink(path);
  assert.equal((await estimateOpenCodeTokenEstimates(env, now))[0].totalTokens, 90);
  await unlink(join(legacy, "a.json"));
  assert.equal((await scan("opencode", env, now, true)).partial, true);
  assert.deepEqual(await readdir(dir), ["storage"]);
});

test("Gemini bypasses memory reuse for malformed logs, unsafe labels and oversized result sets", async t => {
  const env = await fixture(t);
  const dir = join(env.HOME, ".gemini", "tmp");
  await mkdir(dir, { recursive: true });
  const path = join(dir, "large.jsonl");
  const record = model => line({ timestamp: now, model, tokens: { input: 1, output: 0 } });
  const reads = watchReads(t);
  const today = async () => (await estimateGeminiCliTokenEstimates(env, now))[0];
  await writeFile(path, record("gemini-2.5-pro") + "{broken");
  assert.equal((await today()).estimated, true);
  assert.equal((await today()).estimated, true);
  await writeFile(path, record("sk-synthetic"));
  assert.equal((await today()).totalTokens, 1);
  assert.equal((await today()).totalTokens, 1);
  await writeFile(path, record("gemini-2.5-pro").repeat(20_001));
  assert.equal((await today()).totalTokens, 20_001);
  assert.equal((await today()).totalTokens, 20_001);
  assert.equal(reads().length, 6);
});

test("nested Gemini profiles derive missing session IDs relative to the active root", async t => {
  const { HOME } = await fixture(t);
  const inner = join(HOME, "tmp", "group");
  const folder = join(inner, "tmp");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "sample.jsonl"), line({
    type: "gemini", timestamp: now, model: "gemini-2.5-pro", tokens: { input: 12, output: 0 },
  }));
  const key = async GEMINI_CLI_HOME =>
    (await scan("gemini-cli", { HOME, GEMINI_CLI_HOME }, now, true)).rows[0].key;
  const outerKey = await key(HOME);
  const innerKey = await key(inner);
  _clearCliLogParserCache();
  assert.equal(await key(inner), innerKey);
  assert.notEqual(outerKey, innerKey);
});
