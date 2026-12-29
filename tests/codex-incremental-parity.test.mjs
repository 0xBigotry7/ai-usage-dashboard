import assert from "node:assert/strict";
import { appendFile, cp, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { estimateCodexSessionLogTokenEstimates } from "../collector/session-log-estimate.mjs";

const now = Date.now();
const model = label => JSON.stringify({ type: "turn_context", payload: { model: label } }) + "\n";
const usage = total => ({ input_tokens: total, cached_input_tokens: 0, output_tokens: 0, total_tokens: total });
function event(turn, total, last) {
  return JSON.stringify({
    type: "event_msg", timestamp: new Date(now - (10 - turn) * 1000).toISOString(),
    payload: {
      type: "token_count",
      info: { total_token_usage: usage(total), last_token_usage: usage(last) },
      rate_limits: { secondary: { used_percent: turn, window_minutes: 10080, resets_at: Math.floor(now / 1000) + 3600 } },
    },
  });
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "codex-incremental-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const sessions = join(root, ".codex", "sessions");
  const archive = join(root, ".codex", "archived_sessions");
  await mkdir(sessions, { recursive: true });
  await mkdir(archive);
  async function scan(home) {
    const quota = {};
    const env = { HOME: home, CODEX_HOME: join(home, ".codex") };
    const estimates = await estimateCodexSessionLogTokenEstimates(env, now, quota);
    return { estimates, latest: quota.latest };
  }
  // Copy only the source logs. Every reference scan gets a fresh profile
  // and a fresh home, even if a cache is shared across collector restarts.
  async function check(total, turn) {
    const cold = await mkdtemp(join(root, "cold-"));
    for (const dir of ["sessions", "archived_sessions"]) {
      await cp(join(root, ".codex", dir), join(cold, ".codex", dir), { recursive: true });
    }
    const current = await scan(root);
    assert.deepEqual(current, await scan(cold));
    assert.equal(current.latest?.windows[0].usedPercent, turn);
    const week = current.estimates.at(-1);
    assert.equal(week?.totalTokens, total);
    return week;
  }
  return { sessions, archive, check };
}

test("appending across partial lines preserves model context, quotas and counter resets", async t => {
  const { sessions, check } = await fixture(t);
  const path = join(sessions, "rollout-main.jsonl");
  await writeFile(path, model("gpt-a") + event(1, 100, 100) + "\n" + model("gpt-b"));
  await check(100, 1);
  const next = event(2, 140, 40);
  await appendFile(path, next.slice(0, -2));
  await check(100, 1);
  await appendFile(path, next.slice(-2)); // A complete event can lack a final newline.
  await check(140, 2);
  await appendFile(path, "\r\n");
  await check(140, 2);
  await appendFile(path, event(3, 10, 10) + "\n");
  const week = await check(150, 3);
  assert.deepEqual(week.models.map(m => [m.label, m.estimatedTokens]), [["gpt-a", 100], ["gpt-b", 50]]);
});

test("an appended fork and its archived parent count each inherited turn once", async t => {
  const { sessions, archive, check } = await fixture(t);
  const parent = join(sessions, "parent.jsonl");
  const child = join(sessions, "child.jsonl");
  await writeFile(parent, event(1, 100, 100) + "\n" + event(2, 150, 50) + "\n");
  await check(150, 2);
  await writeFile(child, JSON.stringify({ type: "session_meta", payload: { id: "child", forked_from_id: "parent" } }) + "\n");
  await check(150, 2);
  await appendFile(child, event(3, 100, 100) + "\n" + event(4, 150, 50) + "\n" + event(5, 190, 40) + "\n");
  await check(190, 5);
  await rename(parent, join(archive, "parent.jsonl"));
  await appendFile(child, event(6, 210, 20) + "\n");
  await check(210, 6);
});

test("truncating, replacing and deleting a rollout removes its previous counters and quota", async t => {
  const { sessions, check } = await fixture(t);
  const path = join(sessions, "rollout-main.jsonl");
  await writeFile(path, model("gpt-a") + event(4, 100, 100) + "\n");
  await check(100, 4);
  await writeFile(path, "");
  await check(undefined, undefined);
  await appendFile(path, event(2, 80, 80) + "\n");
  await check(80, 2);
  await writeFile(path + ".new", model("gpt-b") + event(1, 60, 60) + "\n");
  await rename(path + ".new", path);
  await check(60, 1);
  await rm(path);
  await check(undefined, undefined);
});
