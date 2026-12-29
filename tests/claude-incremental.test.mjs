import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gzipSync, gunzipSync } from "node:zlib";
import { _cacheStats, estimateClaudeSessionLogTokenEstimates } from "../collector/claude-session-log.mjs";
import { digest } from "../collector/log-cache.mjs";

const estimator = new URL("../collector/claude-session-log.mjs", import.meta.url).href;
const day = 86_400_000;
const now = Math.floor(Date.now() / day) * day + 15 * 60_000;
const bytes = Buffer.byteLength;
function turn(id, input, {
  sessionId = "private-session", model = "claude-sonnet-4-5-20250929",
  timestamp = new Date(now - 1000).toISOString(), usage = {},
} = {}) {
  return JSON.stringify({
    type: "assistant", sessionId, requestId: "private-request", timestamp,
    message: { id, model, content: "private-answer", usage: { input_tokens: input, ...usage } },
  }) + "\n";
}

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), "claude-restart-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const logs = join(home, ".claude", "projects", "private-project");
  await mkdir(logs, { recursive: true });
  const file = join(logs, "private-name.jsonl");
  const cache = join(home, ".usage-hub", "cache", "claude-v1");
  const profile = async () => join(cache, (await readdir(cache))[0]);
  const entry = async () => join(await profile(), (await readdir(await profile()))[0]);
  return { home, logs, file, cache, profile, entry };
}

// A fresh process rules out memory hits. Watch the actual JSONL stream
// offsets and compare to an independent, uncached scan of the same logs.
function scan(home, options = {}) {
  const script = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import { estimateClaudeSessionLogTokenEstimates } from ${JSON.stringify(estimator)};
    const streams = [], sessions = [];
    const original = fs.createReadStream;
    fs.createReadStream = (path, options) => {
      if (process.env.APPEND) fs.appendFileSync(path, process.env.APPEND);
      const stream = original(path, options);
      if (path.endsWith(".jsonl")) streams.push(stream);
      return stream;
    };
    syncBuiltinESMExports();
    const env = process.env.COLD ? { CLAUDE_CONFIG_DIR: process.env.HOME + "/.claude" } : process.env;
    const league = process.env.BOARD ? { since: 0, add(id, at, model, total) { sessions.push([id, total]); } } : null;
    const estimates = await estimateClaudeSessionLogTokenEstimates(env, Number(process.env.NOW), league);
    const reads = streams.map(s => [s.start ?? 0, s.bytesRead]);
    console.log(JSON.stringify({ estimates, reads, sessions }));
  `;
  return JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    env: { HOME: home, PATH: process.env.PATH, TZ: "UTC", NOW: String(now), ...options }, encoding: "utf8",
  }));
}

test("Claude reuses private checkpoints across restarts and resumes at a byte boundary", async t => {
  const { home, file, entry } = await fixture(t);
  const prefix = JSON.stringify({ type: "user", content: "private-prompt中文".repeat(2000) }) + "\r\n" +
    turn("private-message", 12) + turn(undefined, 7) + turn("bad", 1e10);
  await writeFile(file, prefix);
  const first = scan(home);
  assert.deepEqual(first.reads, [[0, bytes(prefix)]]);
  assert.deepEqual(scan(home), { ...first, reads: [] });
  const stored = await entry();
  const payload = gunzipSync(await readFile(stored)).toString();
  assert.doesNotMatch(payload, /private-|assistant|content|\.jsonl/);
  assert.equal(payload.includes(home), false);
  if (process.platform !== "win32") assert.equal((await stat(stored)).mode & 0o777, 0o600);
  const suffix = turn("private-message", 10, { usage: {
    cache_read_input_tokens: 4, cache_creation_input_tokens: 6, output_tokens: 1,
  } }) + turn(undefined, 2);
  await appendFile(file, suffix);
  const after = scan(home);
  assert.deepEqual(after.reads, [[bytes(prefix), bytes(suffix)]]);
  assert.deepEqual(after.estimates, scan(home, { COLD: "1" }).estimates);
  assert.equal(after.estimates[0].totalTokens, 30);
  assert.equal(after.estimates[0].estimated, true);
  assert.deepEqual(scan(home), { ...after, reads: [] });
});

test("a trailing fragment is never saved or counted twice, including a complete final line without LF", async t => {
  const { home, file, entry } = await fixture(t);
  const next = turn(undefined, 9).trimEnd();
  await writeFile(file, turn("first", 10) + next.slice(0, -3));
  assert.equal(scan(home).estimates[0].totalTokens, 10);
  assert.doesNotMatch(gunzipSync(await readFile(await entry())).toString(), /private-|input_tokens/);
  await appendFile(file, next.slice(-3));
  const completed = scan(home);
  assert.equal(completed.reads[0][0], 0);
  assert.equal(completed.estimates[0].totalTokens, 19);
  await appendFile(file, "\r\n" + turn(undefined, 3));
  assert.deepEqual(scan(home), scan(home, { COLD: "1" }));
  assert.equal(scan(home).estimates[0].totalTokens, 22);
});

test("replays across files keep the first session and latest usage, BurnBoard preserves original IDs", async t => {
  const { home, logs, file, cache, entry } = await fixture(t);
  await writeFile(file, turn("repeat", 10) + turn("other", 1));
  const earlier = new Date(now - 3_600_000);
  await utimes(file, earlier, earlier);
  const before = scan(home, { BOARD: "1" });
  assert.deepEqual(before.sessions, [["private-session", 10], ["private-session", 1]]);
  assert.deepEqual(scan(home, { USAGE_HUB_CLAUDE_LOG_ESTIMATE: "off" }).reads, []);
  await assert.rejects(stat(cache), { code: "ENOENT" });
  scan(home);
  const stored = await entry();
  const original = await readFile(stored);
  await writeFile(join(logs, "another.jsonl"), turn("repeat", 20, { sessionId: "resumed" }));
  const board = scan(home, { BOARD: "1" });
  assert.deepEqual(board.sessions, [["private-session", 20], ["private-session", 1]]);
  assert.deepEqual(await readFile(stored), original);
  const current = scan(home);
  assert.equal(current.reads.length, 1);
  assert.equal(current.estimates[0].sessionCount, 1);
  assert.equal(current.estimates[0].totalTokens, 21);
  assert.deepEqual(current.estimates, scan(home, { COLD: "1" }).estimates);
});

test("corrupt counters, rewritten prefixes, truncation, replacement and deletion fall back to current logs", async t => {
  const { home, file, entry, profile } = await fixture(t);
  await writeFile(file, turn("a", 10));
  const first = scan(home);
  const saved = await entry();
  const data = JSON.parse(gunzipSync(await readFile(saved)).toString().slice(65));
  data.entry.result.entries[0][1].inputTokens = -99;
  const text = JSON.stringify(data);
  await writeFile(saved, gzipSync(digest(text) + "\n" + text));
  assert.deepEqual(scan(home), first);
  await writeFile(file, turn("a", 50) + turn("b", 10));
  assert.deepEqual(scan(home), scan(home, { COLD: "1" }));
  await writeFile(file, "");
  assert.deepEqual(scan(home).estimates, []);
  await assert.rejects(stat(saved), { code: "ENOENT" });
  await appendFile(file, turn("a", 20));
  assert.equal(scan(home).estimates[0].totalTokens, 20);
  await writeFile(file + ".new", turn("a", 90));
  await rename(file + ".new", file);
  assert.equal(scan(home).estimates[0].totalTokens, 90);
  await rm(file);
  assert.deepEqual(scan(home).estimates, []);
  assert.deepEqual(await readdir(await profile()), []);
});

test("time windows follow local midnight after a restart and a time zone change", async t => {
  const { home, file } = await fixture(t);
  await writeFile(file, turn("yesterday", 50, { timestamp: new Date(now - 3_600_000).toISOString() }) + turn("today", 10));
  assert.equal(scan(home).estimates[0].totalTokens, 10);
  const west = scan(home, { TZ: "America/New_York" });
  assert.deepEqual(west.reads, []);
  assert.equal(west.estimates[0].totalTokens, 60);
  const tomorrow = scan(home, { NOW: String(now + day) });
  assert.deepEqual(tomorrow.estimates.map(r => r.totalTokens), [0, 60]);
  assert.deepEqual(scan(home, { NOW: String(now + 7 * day) }).estimates, []);
  await writeFile(file, turn("local", 10, { timestamp: new Date(now - 1000).toISOString().slice(0, -1) }));
  assert.equal(scan(home).estimates[0].totalTokens, 10);
  assert.deepEqual(scan(home, { TZ: "America/New_York" }).estimates, []);
});

test("a file growing during a read cannot replace its last stable checkpoint", async t => {
  const { home, file } = await fixture(t);
  const first = turn("first", 10);
  const second = turn("second", 20);
  const third = turn("third", 30);
  await writeFile(file, first);
  scan(home);
  await appendFile(file, second);
  const during = scan(home, { APPEND: third });
  assert.deepEqual(during.reads, [[bytes(first), bytes(second)]]);
  assert.equal(during.estimates[0].totalTokens, 30);
  const final = scan(home);
  assert.deepEqual(final.reads, [[bytes(first), bytes(second + third)]]);
  assert.equal(final.estimates[0].totalTokens, 60);
});

test("same-named logs remain separate across projects and accounts, and files without usage create no cache", async t => {
  const { home, logs, file, cache } = await fixture(t);
  await writeFile(file, '{"type":"user","content":"private-prompt"}\n');
  assert.deepEqual(scan(home).estimates, []);
  await assert.rejects(stat(cache), { code: "ENOENT" });
  const second = join(logs, "..", "other");
  const account = join(home, "different-profile");
  await mkdir(second);
  await mkdir(join(account, "projects"), { recursive: true });
  await appendFile(file, turn(undefined, 10));
  await writeFile(join(second, "private-name.jsonl"), turn(undefined, 20));
  await writeFile(join(account, "projects", "private-name.jsonl"), turn(undefined, 40));
  const first = scan(home);
  const other = scan(home, { CLAUDE_CONFIG_DIR: account });
  assert.equal(first.estimates[0].totalTokens, 30);
  assert.equal(other.estimates[0].totalTokens, 40);
  assert.equal((await readdir(cache)).length, 2);
  assert.deepEqual(scan(home), { ...first, reads: [] });
  assert.deepEqual(scan(home, { CLAUDE_CONFIG_DIR: account }), { ...other, reads: [] });
});

test("private model aliases remain in memory only and overlapping scans expire after ten idle minutes", async t => {
  const { home, file, cache } = await fixture(t);
  await writeFile(file, turn("secret", 33, { model: "private-alias" }));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const read = () => estimateClaudeSessionLogTokenEstimates({ HOME: home }, now);
  const [a, b] = await Promise.all([read(), read()]);
  assert.deepEqual(a, b);
  assert.equal(a[0].totalTokens, 33);
  assert.equal(_cacheStats().hits, 1);
  t.mock.timers.tick(10 * 60_000);
  assert.deepEqual(await read(), a);
  assert.equal(_cacheStats().misses, 1);
  await assert.rejects(stat(cache), { code: "ENOENT" });
});

test("a month scan leaves older BurnBoard files warm but excludes them and evicts deletions", async t => {
  const { home, logs, file, cache } = await fixture(t);
  const older = join(logs, "old.jsonl");
  const then = new Date(now - 40 * day);
  await writeFile(older, turn("old", 5, { sessionId: "old-session", timestamp: then.toISOString() }));
  await utimes(older, then, then);
  await writeFile(file, turn("new", 8));
  const read = async dashboardMonth => {
    const rows = [];
    await estimateClaudeSessionLogTokenEstimates({ HOME: home }, now, {
      dashboardMonth, since: dashboardMonth ? now - day : 0,
      add(id, at, model, count) { rows.push([id, count]); },
    });
    return rows;
  };
  const full = [["old-session", 5], ["private-session", 8]];
  assert.deepEqual(await read(false), full);
  assert.deepEqual(await read(true), full.slice(1));
  assert.deepEqual(await read(false), full);
  assert.equal(_cacheStats().hits, 2);
  await rm(older);
  assert.deepEqual(await read(true), full.slice(1));
  assert.equal(_cacheStats().files, 1);
  assert.deepEqual(await read(false), full.slice(1));
  await assert.rejects(stat(cache), { code: "ENOENT" });
});
