import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFile, chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";
import { clearBoardCodexCache } from "../collector/codex-log-cache.mjs";
import { digest } from "../collector/log-cache.mjs";

const estimator = new URL("../collector/session-log-estimate.mjs", import.meta.url).href;
const now = Date.now();
const old = now - 70 * 86400000;
const event = (total, time = old) => JSON.stringify({
  type: "event_msg", timestamp: new Date(time).toISOString(),
  payload: { type: "token_count", info: {
    total_token_usage: { input_tokens: total, output_tokens: 0, total_tokens: total },
    last_token_usage: { input_tokens: 10, output_tokens: 0, total_tokens: 10 },
  }, rate_limits: { limit_id: "codex", secondary: {
    window_minutes: 10080, used_percent: total, resets_at: Math.floor(now / 1000) + 3600,
  } } },
}) + "\n";

// Each scan starts with empty memory. Observe the actual JSONL offsets
// alongside the report, rather than relying on cache hit counters.
function scan(home, { retain = true, since = 0, profile, weekly = false, names = false } = {}) {
  const script = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import { estimateCodexSessionLogTokenEstimates as estimate } from ${JSON.stringify(estimator)};
    const original = fs.createReadStream, reads = [], deltas = [], models = [], quota = {};
    fs.createReadStream = (path, options) => {
      const file = original(path, options);
      if (path.endsWith(".jsonl")) reads.push(file);
      return file;
    };
    syncBuiltinESMExports();
    const board = { retainedBoard: ${retain}, since: ${since},
      add(_id, ms, model, total) { deltas.push([ms, total]); models.push(model); } };
    await estimate(process.env, ${now}, ${weekly} ? quota : null, ${weekly} ? null : board);
    console.log(JSON.stringify({ deltas, ...(${names} ? { models } : {}), used: quota.latest?.windows[0].usedPercent,
      reads: reads.map(file => [file.start ?? 0, file.bytesRead]) }));
  `;
  return JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    env: { HOME: home, USAGE_HUB_DATA_DIR: join(home, "dashboard"), ...(profile && { CODEX_HOME: profile }) },
    encoding: "utf8",
  }));
}

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), "codex-board-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const root = join(home, ".usage-hub", "league-history", "cache", "codex-board-v1");
  const logs = join(home, ".codex", "archived_sessions");
  await mkdir(logs, { recursive: true });
  const file = join(logs, "private-session.jsonl");
  const prefix = '{"type":"turn_context","payload":{"model":"private-route"}}\n' + event(10);
  await writeFile(file, prefix);
  await utimes(file, new Date(old), new Date(old));
  return { home, root, file, prefix };
}

test("retained BurnBoard reuses only old Codex counts across restarts and resumes appends", async t => {
  const { home, root, file, prefix } = await fixture(t);
  const cold = scan(home, { retain: false });
  assert.deepEqual(cold.deltas, [[old, 10]]);
  await assert.rejects(stat(root), { code: "ENOENT" });
  assert.deepEqual(scan(home), cold);
  assert.deepEqual(scan(home), { ...cold, reads: [] });
  assert.deepEqual(scan(home, { retain: false }), cold);
  await assert.rejects(stat(join(home, "dashboard")), { code: "ENOENT" });
  const folder = join(root, (await readdir(root))[0]);
  const entry = join(folder, (await readdir(folder))[0]);
  const payload = gunzipSync(await readFile(entry)).toString();
  assert.doesNotMatch(payload, /private-session|private-route|resetsAtMs|rateLimitWindow|usedPercent|sessionId|rolloutId/);
  assert.equal(payload.includes(home), false);
  if (process.platform !== "win32") {
    assert.equal((await stat(folder)).mode & 0o777, 0o700);
    assert.equal((await stat(entry)).mode & 0o777, 0o600);
  }
  assert.deepEqual(scan(home, { since: old + 500 }).deltas, []);
  assert.deepEqual(scan(home).reads, []);
  const suffix = event(20, old + 1000);
  await appendFile(file, suffix);
  await utimes(file, new Date(old + 1000), new Date(old + 1000));
  const after = scan(home);
  assert.deepEqual(after.reads, [[Buffer.byteLength(prefix), Buffer.byteLength(suffix)]]);
  assert.deepEqual(after.deltas, [[old, 10], [old + 1000, 10]]);
  assert.deepEqual(scan(home, { retain: false }).deltas, after.deltas);
  assert.deepEqual(scan(home).reads, []);
  await appendFile(file, event(30, now - 500));
  assert.equal(scan(home).reads[0][0], 0);
  await assert.rejects(stat(entry), { code: "ENOENT" });
  assert.equal(scan(home, { weekly: true }).used, 30);
});

test("counts saved before an app knew a model's name are read once more, other counts are not", async t => {
  const { home, root, file } = await fixture(t);
  const context = model => JSON.stringify({ type: "turn_context", payload: { model } }) + "\n";
  const write = async text => {
    await writeFile(file, text);
    await utimes(file, new Date(old), new Date(old));
  };
  const entry = async () => {
    const folder = join(root, (await readdir(root))[0]);
    return join(folder, (await readdir(folder))[0]);
  };
  const saved = async () => gunzipSync(await readFile(await entry())).toString().slice(65);
  // As an app up to 1.5.1 saved it: the model as it counts there, and no mark of its rules.
  const age = async () => {
    const data = JSON.parse((await saved()).replaceAll(/"other:[^"]+"/g, '"other"'));
    delete data.names;
    const text = JSON.stringify(data);
    await writeFile(await entry(), gzipSync(digest(text) + "\n" + text));
  };
  await write(context("gpt-6-luna") + event(10) + context("acme-private") + event(20));
  const models = ["other:gpt-6-luna", "other"];
  const cold = scan(home, { names: true });
  assert.deepEqual([cold.models, cold.reads.length], [["gpt-6-luna", "acme-private"], 1]);
  assert.match(await saved(), /"other:gpt-6-luna"/);
  assert.doesNotMatch(await saved(), /acme/);
  for (let i = 0; i < 2; i++) assert.deepEqual(scan(home, { names: true }), { ...cold, models, reads: [] });
  await age();
  assert.deepEqual(scan(home, { names: true }), cold);
  assert.deepEqual(scan(home, { names: true }), { ...cold, models, reads: [] });
  // Whatever older apps had a name for needs no second look.
  await write(context("gpt-5.5") + event(10));
  assert.equal(scan(home).reads.length, 1);
  await age();
  assert.deepEqual(scan(home, { names: true }), { deltas: [[old, 10]], models: ["gpt-5.5"], reads: [] });
});

test("history removal and file deletion prune only the intended Codex profile", async t => {
  const { home, root, file } = await fixture(t);
  const profile = join(home, "alternate");
  const second = join(profile, "sessions", "private-session.jsonl");
  await mkdir(join(profile, "sessions"), { recursive: true });
  await writeFile(second, event(20));
  await utimes(second, new Date(old), new Date(old));
  const first = scan(home);
  assert.deepEqual(scan(home, { profile }).deltas, [[old, 20]]);
  assert.equal((await readdir(root)).length, 2);
  await clearBoardCodexCache({ HOME: home, CODEX_HOME: profile });
  assert.deepEqual(scan(home).reads, []);
  assert.equal(scan(home, { profile }).reads.length, 1);
  await clearBoardCodexCache({ HOME: home });
  assert.deepEqual(scan(home), first);
  await rm(file);
  assert.deepEqual(scan(home).deltas, []);
  const counts = await Promise.all((await readdir(root)).map(async dir => (await readdir(join(root, dir))).length));
  assert.deepEqual(counts.sort(), [0, 1]);
});

test("unsafe parent directories never receive retained Codex caches", { skip: process.platform === "win32" }, async t => {
  const { home } = await fixture(t);
  const target = join(home, "elsewhere");
  const hub = join(home, ".usage-hub");
  await mkdir(target);
  await symlink(target, hub);
  assert.deepEqual(scan(home).deltas, [[old, 10]]);
  assert.deepEqual(await readdir(target), []);
  await rm(hub);
  await mkdir(hub);
  await chmod(hub, 0o777);
  assert.deepEqual(scan(home).deltas, [[old, 10]]);
  assert.deepEqual(await readdir(hub), []);
});

test("a broken checkpoint falls back to the file and clearing history resets warm writes", async t => {
  const { home, root } = await fixture(t);
  const { clearHistory } = await import("../collector/league/history.mjs");
  const { estimateCodexSessionLogTokenEstimates } = await import(estimator);
  const env = { HOME: home };
  const retained = { retainedBoard: true, since: 0, add() {} };
  const cold = scan(home);
  const folder = join(root, (await readdir(root))[0]);
  const entry = join(folder, (await readdir(folder))[0]);
  await writeFile(entry, "damaged");
  assert.deepEqual(scan(home), cold);
  await estimateCodexSessionLogTokenEstimates(env, now, null, retained);
  await clearHistory("codex", env, join(home, ".usage-hub", "league-history"));
  assert.deepEqual(await readdir(folder), []);
  await estimateCodexSessionLogTokenEstimates(env, now, null, { ...retained, retainedBoard: false });
  assert.deepEqual(await readdir(folder), []);
  await estimateCodexSessionLogTokenEstimates(env, now, null, retained);
  assert.deepEqual(scan(home), { ...cold, reads: [] });
});
