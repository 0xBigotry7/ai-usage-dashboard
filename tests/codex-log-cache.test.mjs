import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFile, chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as zlib from "node:zlib";

const estimator = new URL("../collector/session-log-estimate.mjs", import.meta.url).href;
const now = Date.now();
const event = (total, time = now - 1000) => JSON.stringify({
  type: "event_msg", timestamp: new Date(time).toISOString(),
  payload: { type: "token_count", info: {
    total_token_usage: { input_tokens: total, output_tokens: 0, total_tokens: total },
    last_token_usage: { input_tokens: 10, output_tokens: 0, total_tokens: 10 },
  }, rate_limits: { limit_id: "codex", secondary: {
    window_minutes: 10080, used_percent: total, resets_at: Math.floor(now / 1000) + 3600,
  } } },
}) + "\n";

// A separate process for every scan. Observe actual source stream ranges,
// independently of the implementation's own memory and disk hit counters.
function scan(home, options = {}) {
  const script = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import { estimateCodexSessionLogTokenEstimates } from ${JSON.stringify(estimator)};
    const original = fs.createReadStream;
    const reads = [];
    fs.createReadStream = (path, options) => {
      const file = original(path, options);
      if (/\\.jsonl(?:\\.zst)?$/.test(path)) reads.push(file);
      return file;
    };
    syncBuiltinESMExports();
    const quota = {};
    const board = process.env.BOARD ? { since: ${now} - 86400000, add() {} } : null;
    const estimates = await estimateCodexSessionLogTokenEstimates(process.env, ${now}, board ? null : quota, board);
    console.log(JSON.stringify({ quota: quota.latest, estimates,
      reads: reads.map(file => [file.start ?? 0, file.bytesRead]) }));
  `;
  return JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    env: { HOME: home, CODEX_HOME: join(home, "profile"), ...options },
    encoding: "utf8",
  }));
}

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), "codex-restart-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const logs = join(home, "profile", "sessions");
  await mkdir(logs, { recursive: true });
  const cache = join(home, ".usage-hub", "cache", "codex-v1");
  const file = join(logs, "rollout-private-name.jsonl");
  const profile = async () => join(cache, (await readdir(cache))[0]);
  const entry = async () => {
    const dir = await profile();
    return join(dir, (await readdir(dir))[0]);
  };
  return { home, logs, cache, file, profile, entry };
}

test("a new collector skips unchanged files, then parses only an appended suffix", async t => {
  const { home, file, profile, entry } = await fixture(t);
  const original = JSON.stringify({ type: "response_item", payload: { text: "never-cache-me".repeat(9000) } }) +
    "\n" + event(10) + JSON.stringify({ type: "turn_context", payload: { model: "gpt-test" } }) + "\r\n";
  await writeFile(file, original);
  const cold = scan(home);
  const stored = await entry();
  assert.deepEqual(cold.reads, [[0, Buffer.byteLength(original)]]);
  const unchanged = await stat(stored);
  if (process.platform !== "win32") {
    assert.equal((await stat(await profile())).mode & 0o777, 0o700);
    assert.equal(unchanged.mode & 0o777, 0o600);
  }
  const payload = zlib.gunzipSync(await readFile(stored)).toString();
  assert.doesNotMatch(payload, /never-cache-me|private-name|response_item|turn_context|token_count|sessionId|rolloutId/);
  assert.equal(payload.includes(home), false);
  assert.deepEqual(scan(home), { ...cold, reads: [] });
  assert.equal((await stat(stored)).mtimeMs, unchanged.mtimeMs);
  const delta = event(20, now - 500);
  await appendFile(file, delta);
  const after = scan(home);
  assert.deepEqual(after.reads, [[Buffer.byteLength(original), Buffer.byteLength(delta)]]);
  assert.equal(after.estimates.at(-1).totalTokens, 20);
  assert.equal(after.quota.windows[0].usedPercent, 20);
  assert.deepEqual(scan(home), { ...after, reads: [] });
  await rm(file);
  assert.deepEqual(scan(home).estimates, []);
  assert.deepEqual(await readdir(await profile()), []);
});

test("rewritten prefixes, damaged checkpoints and unsafe cache links fall back to source", async t => {
  const { home, file, cache, entry } = await fixture(t);
  await writeFile(file, event(10));
  scan(home);
  await writeFile(file, event(30) + event(40, now - 500));
  const replaced = scan(home);
  assert.equal(replaced.reads[0][0], 0);
  assert.equal(replaced.quota.windows[0].usedPercent, 40);
  const stored = await entry();
  await writeFile(stored, "damaged");
  assert.deepEqual(scan(home), replaced);
  assert.deepEqual(scan(home).reads, []);
  if (process.platform === "win32") return;
  await chmod(stored, 0o644);
  assert.deepEqual(scan(home), replaced);
  await rm(cache, { recursive: true });
  const target = join(home, "unrelated");
  await mkdir(target);
  await symlink(target, cache);
  assert.deepEqual(scan(home), replaced);
  assert.deepEqual(await readdir(target), []);
});

test("account roots are isolated, and BurnBoard and disabled estimates never populate the cache", async t => {
  const { home, file, cache } = await fixture(t);
  await writeFile(file, event(10));
  scan(home, { BOARD: "1" });
  scan(home, { USAGE_HUB_CODEX_LOG_ESTIMATE: "off" });
  await assert.rejects(stat(cache), { code: "ENOENT" });
  const alt = join(home, "second");
  await mkdir(join(alt, "sessions"), { recursive: true });
  await writeFile(join(alt, "sessions", "rollout-private-name.jsonl"), event(70));
  const first = scan(home);
  const second = scan(home, { CODEX_HOME: alt });
  assert.equal(second.quota.windows[0].usedPercent, 70);
  assert.deepEqual(scan(home), { ...first, reads: [] });
  assert.deepEqual(scan(home, { CODEX_HOME: alt }), { ...second, reads: [] });
  assert.equal((await readdir(cache)).length, 2);
  assert.deepEqual(scan(home, { BOARD: "1" }).reads, []);
});

test("compressed logs can hit the disk cache but a changed stream is decompressed from its start",
  { skip: !zlib.zstdCompressSync }, async t => {
    const { home, file } = await fixture(t);
    await writeFile(file + ".zst", zlib.zstdCompressSync(event(10)));
    const first = scan(home);
    assert.deepEqual(scan(home), { ...first, reads: [] });
    await writeFile(file + ".zst", zlib.zstdCompressSync(event(20) + event(30, now - 400)));
    const changed = scan(home);
    assert.equal(changed.reads[0][0], 0);
    assert.equal(changed.quota.windows[0].usedPercent, 30);
  });

test("disk checkpoints retain fork lineage and model state but no raw parent identifier", async t => {
  const { home, logs, profile } = await fixture(t);
  const parent = join(logs, "private-parent.jsonl");
  const child = join(logs, "private-child.jsonl");
  const replay = event(10, now - 6000) + event(20, now - 5000);
  await writeFile(parent, replay);
  await writeFile(child, JSON.stringify({
    type: "session_meta", payload: { id: "private-child", forked_from_id: "private-parent" },
  }) + "\n" + replay + '{"type":"turn_context","payload":{"model":"gpt-fork"}}\n');
  scan(home);
  const dir = await profile();
  for (const file of await readdir(dir)) {
    assert.doesNotMatch(zlib.gunzipSync(await readFile(join(dir, file))).toString(), /private-child|private-parent/);
  }
  const next = event(30);
  await appendFile(child, next);
  const after = scan(home);
  assert.equal(after.reads.length, 1);
  assert.equal(after.reads[0][1], Buffer.byteLength(next));
  assert.equal(after.estimates.at(-1).totalTokens, 30);
  assert.equal(after.estimates.at(-1).models.find(m => m.label === "gpt-fork").estimatedTokens, 10);
  assert.deepEqual(scan(home), { ...after, reads: [] });
});

test("a trailing fragment is never persisted as text or counted twice across a restart", async t => {
  const { home, file, entry } = await fixture(t);
  const delta = event(20, now - 100);
  await writeFile(file, event(10) + delta.slice(0, -4));
  const first = scan(home);
  assert.equal(first.estimates.at(-1).totalTokens, 10);
  assert.doesNotMatch(zlib.gunzipSync(await readFile(await entry())).toString(), /total_token_usage|token_count/);
  await appendFile(file, delta.slice(-4));
  const next = scan(home);
  assert.equal(next.estimates.at(-1).totalTokens, 20);
  assert.deepEqual(scan(home), { ...next, reads: [] });
});
