import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFile, chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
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
    const deltas = [];
    const board = process.env.BOARD ? {
      since: Number(process.env.SINCE ?? ${now} - 86400000),
      dashboardMonth: !!process.env.MONTH,
      add(_id, ms, _model, total) { deltas.push([ms, total]); },
    } : null;
    const estimates = await estimateCodexSessionLogTokenEstimates(process.env, ${now}, board ? null : quota, board);
    console.log(JSON.stringify({ quota: quota.latest, estimates, deltas,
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

test("local month reuses older counts across restarts without expanding BurnBoard retention", async t => {
  const { home, file } = await fixture(t);
  const cache = join(home, ".usage-hub", "cache");
  const date = now - 12 * 86400000;
  const old = new Date(date);
  const board = { BOARD: "1", SINCE: String(date - 10000) };
  const month = { ...board, MONTH: "1" };
  await writeFile(file, '{"type":"turn_context","payload":{"model":"my private route"}}\n' + event(10, date));
  await utimes(file, old, old);
  const cold = scan(home, board);
  assert.deepEqual(cold.deltas, [[date, 10]]);
  await assert.rejects(stat(cache), { code: "ENOENT" });
  assert.deepEqual(scan(home, month).deltas, cold.deltas);
  const root = join(cache, "codex-month-v1");
  const profile = join(root, (await readdir(root))[0]);
  const checkpoint = join(profile, (await readdir(profile))[0]);
  const saved = zlib.gunzipSync(await readFile(checkpoint)).toString();
  assert.doesNotMatch(saved, /my private route|private-name|resetsAtMs|rateLimitWindow|usedPercent/);
  for (const mode of [board, month]) {
    const hit = scan(home, mode);
    assert.deepEqual(hit.reads, []);
    assert.deepEqual(hit.deltas, cold.deltas);
  }
  assert.deepEqual(scan(home).estimates, []);
  const prefix = (await stat(file)).size;
  const extra = event(20, date + 1000);
  await appendFile(file, extra);
  await utimes(file, new Date(date + 1000), new Date(date + 1000));
  const appended = scan(home, month);
  assert.deepEqual(appended.reads, [[prefix, Buffer.byteLength(extra)]]);
  assert.deepEqual(appended.deltas, [[date, 10], [date + 1000, 10]]);
  await appendFile(file, event(30));
  assert.equal(scan(home).quota.windows[0].usedPercent, 30);
  assert.equal(scan(home, month).deltas.length, 3);
  await assert.rejects(stat(checkpoint), { code: "ENOENT" });
});

test("a resumed BurnBoard count checkpoint cannot replace the active Codex model in weekly scans", async t => {
  const { estimateCodexSessionLogTokenEstimates: estimate } = await import(estimator);
  const day = 86_400_000;
  const old = now - 10 * day;
  // The serial case checks the report parser itself even if the weekly
  // scan happens to win the race in the concurrent case.
  for (const concurrent of [false, true]) {
    const { home, file } = await fixture(t);
    const env = { HOME: home, CODEX_HOME: join(home, "profile") };
    await writeFile(file, '{"type":"turn_context","payload":{"model":"project-test"}}\n' + event(10, old));
    await utimes(file, new Date(old), new Date(old));
    scan(home, { BOARD: "1", MONTH: "1", SINCE: "0" });

    const models = [];
    const board = () => estimate(env, now, null, {
      since: 0, add(_id, _ms, model) { models.push(model); },
    });
    const later = new Date(old + 2 * day);
    await appendFile(file, event(20, later.getTime()));
    await utimes(file, later, later);
    await board();
    assert.deepEqual(models, ["other", "other"]);

    // There is no new turn_context. The active read must recover the
    // original model from the source before sharing the parse.
    await appendFile(file, event(30));
    const quota = {};
    const report = board();
    if (!concurrent) await report;
    const [, estimates] = await Promise.all([report, estimate(env, now, quota)]);
    assert.equal(models.at(-1), "project-test");
    assert.equal(estimates.at(-1).models[0].label, "project-test");
    assert.equal(estimates.at(-1).totalTokens, 10);
    assert.equal(quota.latest.windows[0].usedPercent, 30);
    const restart = scan(home);
    assert.deepEqual(restart.reads, []);
    assert.equal(restart.estimates.at(-1).models[0].label, "project-test");
  }
});
