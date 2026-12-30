import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { discoveredCodex } from "../collector/accounts.mjs";
import { estimateClaudeSessionLogTokenEstimates } from "../collector/claude-session-log.mjs";
import { claimCodexRollouts } from "../collector/codex-profiles.mjs";
import { estimateLocalCliTokenEstimates } from "../collector/local-token-logs.mjs";
import {
  SCAN_ENV_KEYS, createScanHost, runScansOutside, scansRunOutside, stopScans,
} from "../collector/scan-child.mjs";
import { estimateCodexSessionLogTokenEstimates } from "../collector/session-log-estimate.mjs";
import { stopProcessesNaming } from "./stray-processes.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const run = promisify(execFile);
const now = Math.floor(Date.now() / 1000) * 1000;
const scratch = await realpath(await mkdtemp(join(tmpdir(), "scan-child-")));
test.after(async () => {
  stopScans();
  try {
    assert.deepEqual(await stopProcessesNaming(scratch, { graceMs: 3_000 }), [], "left running, and killed now");
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function gone(pid, withinMs = 5_000) {
  for (const end = Date.now() + withinMs; Date.now() < end;) {
    if (!alive(pid)) return true;
    await delay(25);
  }
  return false;
}

// Synthetic logs for the four sources whose weekly scan leaves the collector.
const varint = (n) => (n < 128 ? [n] : [128 + (n % 128), ...varint(Math.floor(n / 128))]);
const message = (fields) => Buffer.concat(Object.entries(fields).map(([key, value]) => {
  if (typeof value === "number") return Buffer.from([...varint(key * 8), ...varint(value)]);
  const bytes = Buffer.from(value);
  return Buffer.concat([Buffer.from([...varint(key * 8 + 2), ...varint(bytes.length)]), bytes]);
}));
const codexUsage = (total) => ({ input_tokens: total, cached_input_tokens: 0, output_tokens: 0, total_tokens: total });
const codexEvent = (turn, total, last) => JSON.stringify({
  type: "event_msg", timestamp: new Date(now - (10 - turn) * 1000).toISOString(),
  payload: {
    type: "token_count",
    info: { total_token_usage: codexUsage(total), last_token_usage: codexUsage(last) },
    rate_limits: { secondary: { used_percent: turn, window_minutes: 10080, resets_at: Math.floor(now / 1000) + 3600 } },
  },
}) + "\n";
const claudeTurn = (id, input, model = "claude-sonnet-4-5-20250929") => JSON.stringify({
  type: "assistant", sessionId: "private-session", requestId: "private-request",
  timestamp: new Date(now - 1000).toISOString(),
  message: { id, model, content: "private-answer", usage: { input_tokens: input, output_tokens: 7, cache_read_input_tokens: 3 } },
}) + "\n";
const kimiTurn = (output) => JSON.stringify({
  type: "usage.record", model: "kimi-code/k3.1-pro", time: now - 2000, usage: { output, inputOther: 11 }, prompt: "private-prompt",
}) + "\n";

async function home(name) {
  const HOME = join(scratch, name);
  const claude = join(HOME, ".claude", "projects", "private-project");
  const codex = join(HOME, ".codex", "sessions");
  const kimi = join(HOME, ".kimi-code", "sessions", "private-session");
  const antigravity = join(HOME, ".gemini", "antigravity-cli", "conversations");
  for (const dir of [claude, codex, kimi, antigravity]) await mkdir(dir, { recursive: true });
  await writeFile(join(claude, "one.jsonl"), claudeTurn("a", 100) + claudeTurn("b", 40) + "not json\n");
  // A model name the disk cache refuses: this file is parsed again by every process.
  await writeFile(join(claude, "two.jsonl"), claudeTurn("c", 5, "private-alias") + claudeTurn("a", 100));
  await writeFile(join(codex, "rollout-main.jsonl"),
    JSON.stringify({ type: "turn_context", payload: { model: "gpt-a" } }) + "\n" + codexEvent(1, 100, 100) + codexEvent(2, 140, 40));
  await writeFile(join(codex, "rollout-other.jsonl"), codexEvent(3, 30, 30));
  await writeFile(join(kimi, "wire.jsonl"), kimiTurn(10) + kimiTurn(25));
  const db = new DatabaseSync(join(antigravity, "one.db"));
  db.exec("CREATE TABLE steps(step_type INTEGER, metadata BLOB); CREATE TABLE gen_metadata(idx INTEGER, data BLOB)");
  for (const [idx, id, output] of [[1, "r1", 50], [2, "r2", 75]]) {
    db.prepare("INSERT INTO gen_metadata VALUES(?,?)").run(idx, message({ 1: message({
      4: message({ 2: 20, 3: output, 9: 2, 11: id }),
      9: message({ 4: message({ 1: now / 1000 - 5 }) }),
      19: "Gemini 3.1 Pro (High)",
    }) }));
  }
  db.close();
  return { HOME, claude, codex, kimi };
}

// Everything the collector takes from the four weekly scans, in one value.
async function readAll(HOME, data, extra = {}) {
  const env = { HOME, USAGE_HUB_DATA_DIR: join(HOME, data), ZAI_API_KEY: "private-key", ...extra };
  const windows = [{ id: "weekly", durationSeconds: 604800, resetsAt: new Date(now + 3_600_000).toISOString() }];
  const quota = { previews: [] };
  quota.onReading = (reading) => quota.previews.push(reading);
  const claimed = [];
  const codexEnv = { ...env };
  codexEnv[claimCodexRollouts] = async (paths) => {
    claimed.push([...paths.keys()].sort());
    paths.delete("rollout-other");
  };
  const [claude, codex, kimi, antigravity] = await Promise.all([
    estimateClaudeSessionLogTokenEstimates(env, now),
    estimateCodexSessionLogTokenEstimates(codexEnv, now, quota),
    estimateLocalCliTokenEstimates("kimi", env, { now, windows }),
    estimateLocalCliTokenEstimates("antigravity", env, { now, windows: [] }),
  ]);
  const plain = await estimateCodexSessionLogTokenEstimates(env, now);
  return { claude, codex, plain, kimi, antigravity, latest: quota.latest, previews: quota.previews, claimed };
}

test("the scan process and the collector read the same logs to the same result", async () => {
  const { HOME, claude, codex, kimi } = await home("parity");
  assert.equal(scansRunOutside(), false);
  const inside = await readAll(HOME, "data-inside");
  // Not an empty comparison: every source counted, with a quota and a claim.
  assert.equal(inside.claude.at(-1).totalTokens, 100 + 40 + 5 + 3 * 10);
  assert.equal(inside.codex.at(-1).totalTokens, 140);
  assert.equal(inside.plain.at(-1).totalTokens, 170);
  assert.equal(inside.kimi.find((row) => row.periodId === "weekly_cycle").totalTokens, 57);
  assert.equal(inside.antigravity.at(-1).totalTokens, 165);
  assert.equal(inside.latest.windows[0].usedPercent, 2);
  assert.equal(inside.previews.length > 0, true);
  assert.deepEqual(inside.claimed, [["rollout-main", "rollout-other"]]);

  const host = runScansOutside();
  assert.equal(scansRunOutside(), true);
  const seen = new Set();
  const watch = setInterval(() => host.processes().forEach((pid) => seen.add(pid)), 5);
  const cold = await readAll(HOME, "data-outside");
  const warm = await readAll(HOME, "data-outside");
  // A cache the collector wrote is the one the scan process resumes from.
  const shared = await readAll(HOME, "data-inside");
  clearInterval(watch);
  assert.equal(seen.size > 0, true, "no scan process was started");
  for (const outside of [cold, warm, shared]) {
    assert.deepEqual(outside, inside);
    assert.equal(JSON.stringify(outside), JSON.stringify(inside));
  }
  // Only where the logs are crosses over, never another source's key.
  assert.equal(SCAN_ENV_KEYS.includes("ZAI_API_KEY"), false);

  // The logs grow: both readers resume from their caches and still agree.
  await appendFile(join(claude, "one.jsonl"), claudeTurn("d", 9));
  await appendFile(join(codex, "rollout-main.jsonl"), codexEvent(4, 200, 60));
  await appendFile(join(kimi, "wire.jsonl"), kimiTurn(4));
  const grownOutside = await readAll(HOME, "data-outside");
  process.env.USAGE_HUB_SCAN_IN_PROCESS = "1";
  try {
    assert.equal(scansRunOutside(), false);
    const before = host.processes().length;
    const grownInside = await readAll(HOME, "data-inside");
    assert.equal(host.processes().length <= before, true);
    assert.deepEqual(grownOutside, grownInside);
    assert.equal(JSON.stringify(grownOutside), JSON.stringify(grownInside));
    assert.equal(grownInside.codex.at(-1).totalTokens, 200);
  } finally {
    delete process.env.USAGE_HUB_SCAN_IN_PROCESS;
  }
  // The process ends by itself once it has answered.
  for (const pid of seen) assert.equal(await gone(pid), true, "a scan process stayed");
  assert.deepEqual(host.processes(), []);
});

test("a discovered Codex profile is read under the same rules in the scan process", async () => {
  const { HOME } = await home("discovered");
  const env = { HOME, CODEX_HOME: join(HOME, ".codex"), USAGE_HUB_DATA_DIR: join(HOME, "data") };
  env[discoveredCodex] = true;
  runScansOutside();
  const outside = await estimateCodexSessionLogTokenEstimates(env, now);
  process.env.USAGE_HUB_SCAN_IN_PROCESS = "on";
  try {
    assert.deepEqual(outside, await estimateCodexSessionLogTokenEstimates(env, now));
  } finally {
    delete process.env.USAGE_HUB_SCAN_IN_PROCESS;
  }
  assert.equal(outside.at(-1).totalTokens, 170);
  // Without the mark the same folder name is read; with it, a name that is
  // not the folder's own is refused, in the scan process as in the collector.
  const renamed = { HOME, CODEX_HOME: env.CODEX_HOME + "/", USAGE_HUB_DATA_DIR: env.USAGE_HUB_DATA_DIR };
  assert.equal((await estimateCodexSessionLogTokenEstimates(renamed, now)).at(-1).totalTokens, 170);
  renamed[discoveredCodex] = true;
  assert.deepEqual(await estimateCodexSessionLogTokenEstimates(renamed, now), []);
});

test("every environment name a log reader uses reaches the scan process", async () => {
  const names = new Set();
  for (const file of ["claude-session-log.mjs", "session-log-estimate.mjs", "local-token-logs.mjs",
    "league/local-logs.mjs", "log-cache.mjs", "codex-log-cache.mjs"]) {
    const source = await readFile(join(root, "collector", file), "utf8");
    for (const [, name] of source.matchAll(/\b(?:env|clean|source)\??\.([A-Z][A-Z0-9_]+)\b/g)) names.add(name);
    for (const [, name] of source.matchAll(/disableEnv: "([A-Z0-9_]+)"/g)) names.add(name);
  }
  assert.equal(names.size >= 8, true);
  assert.deepEqual([...names].filter((name) => !SCAN_ENV_KEYS.includes(name)), []);
});

// Stand-ins for the scan process: each misbehaves in one way.
async function worker(name, body) {
  const path = join(scratch, name + ".mjs");
  await writeFile(path, `
    process.on("disconnect", () => process.exit(0));
    const answer = (id, estimates) => process.send({ id, result: { estimates } });
    const estimate = (n) => [{ periodId: "today", totalTokens: n, estimated: false, assumption: "Counted." }];
    ${body}
    process.send({ ready: true });
  `);
  return path;
}

test("a scan that never finishes is stopped, and the last counts stand in for it", async (t) => {
  const path = await worker("hangs", `
    process.on("message", ({ id, payload }) => { if (!payload.hang) answer(id, estimate(41)); });
  `);
  const host = createScanHost({ worker: path, timeoutMs: 300, lingerMs: 20 });
  t.after(() => host.close());
  const env = { HOME: scratch };
  assert.deepEqual((await host.scan("claude", env, {})).estimates, [
    { periodId: "today", totalTokens: 41, estimated: false, assumption: "Counted." },
  ]);
  const started = Date.now();
  const pending = host.scan("claude", env, { hang: true });
  await delay(100);
  const [pid] = host.processes();
  assert.equal(alive(pid), true);
  const { estimates } = await pending;
  assert.equal(Date.now() - started < 3_000, true);
  assert.equal(estimates[0].totalTokens, 41);
  assert.equal(estimates[0].estimated, true);
  assert.match(estimates[0].coverageNote, /log reader stopped before it finished/);
  assert.match(estimates[0].assumption, /^Counted\. The log reader stopped/);
  assert.equal(await gone(pid), true, "the stuck scan process was left running");
  // With nothing read before, the failure is the caller's to show.
  await assert.rejects(host.scan("codex", env, { hang: true }), /did not finish within/);
  for (const left of host.processes()) assert.equal(await gone(left), true);
});

test("a scan process that dies fails only its own round, and old counts expire", async (t) => {
  const path = await worker("dies", `
    process.on("message", ({ id, payload }) => { if (payload.die) process.exit(3); else answer(id, estimate(7)); });
  `);
  let clock = 1_000_000;
  const host = createScanHost({ worker: path, lingerMs: 60_000, keepLastMs: 600_000, now: () => clock });
  t.after(() => host.close());
  const env = { HOME: scratch };
  assert.equal((await host.scan("kimi", env, {})).estimates[0].totalTokens, 7);
  const [first] = host.processes();
  const kept = await host.scan("kimi", env, { die: true });
  assert.equal(kept.estimates[0].totalTokens, 7);
  assert.equal(kept.estimates[0].estimated, true);
  assert.match(kept.estimates[0].coverageNote, /1970-01-01T00:16:40\.000Z/);
  // Another source had nothing to fall back on.
  await assert.rejects(host.scan("antigravity", env, { die: true }), /ended before it answered \(exit 3\)/);
  // The next round starts a new process and is whole again.
  const next = await host.scan("kimi", env, {});
  assert.equal(next.estimates[0].estimated, false);
  assert.notEqual(host.processes()[0], first);
  // Ten minutes on, the old counts are no longer shown as current.
  clock += 600_001;
  await assert.rejects(host.scan("kimi", env, { die: true }), /ended before it answered/);
});

test("where no scan process can start, the logs are read in the collector", async () => {
  const host = createScanHost({ worker: join(scratch, "missing.mjs") });
  let inside = 0;
  const here = async () => ({ estimates: [{ totalTokens: ++inside }] });
  assert.deepEqual(await host.scan("claude", { HOME: scratch }, {}, { here }), { estimates: [{ totalTokens: 1 }] });
  // Not tried again on every round.
  assert.deepEqual(await host.scan("claude", { HOME: scratch }, {}, { here }), { estimates: [{ totalTokens: 2 }] });
  assert.deepEqual(host.processes(), []);
});

test("one profile is scanned by one process at a time, and a round shares a process", async (t) => {
  const path = await worker("counts", `
    const running = new Map();
    process.on("message", async ({ id, kind, env }) => {
      const key = kind + env.HOME;
      const overlapped = running.get(key) > 0;
      running.set(key, (running.get(key) ?? 0) + 1);
      await new Promise((resolve) => setTimeout(resolve, 80));
      running.set(key, running.get(key) - 1);
      process.send({ id, result: { estimates: [], overlapped, pid: process.pid } });
    });
  `);
  const host = createScanHost({ worker: path, lingerMs: 20 });
  t.after(() => host.close());
  const results = await Promise.all([
    host.scan("claude", { HOME: "/a" }, {}),
    host.scan("claude", { HOME: "/a" }, {}),
    host.scan("claude", { HOME: "/a", ZAI_API_KEY: "ignored" }, {}),
    host.scan("claude", { HOME: "/b" }, {}),
    host.scan("codex", { HOME: "/a" }, {}),
  ]);
  assert.deepEqual(results.map((result) => result.overlapped), [false, false, false, false, false]);
  // The first of each profile asked at once, and one process answered them.
  assert.equal(new Set([results[0].pid, results[3].pid, results[4].pid]).size, 1);
  for (const pid of new Set(results.map((result) => result.pid))) assert.equal(await gone(pid), true);
});

test("stopping the collector, or killing it outright, leaves no scan process", async (t) => {
  const path = await worker("waits", `process.on("message", () => {});`);
  const host = createScanHost({ worker: path });
  t.after(() => host.close());
  const pending = host.scan("claude", { HOME: scratch }, {});
  await delay(150);
  const [pid] = host.processes();
  assert.equal(alive(pid), true);
  host.close();
  await assert.rejects(pending, /ended before it answered/);
  assert.equal(await gone(pid), true);
  await assert.rejects(host.scan("claude", { HOME: scratch }, {}), /stopping/);

  // A collector that gets no chance to stop anything: the scan notices that
  // nobody is left to answer.
  const owner = join(scratch, "owner.mjs");
  await writeFile(owner, `
    import { createScanHost } from ${JSON.stringify(new URL("../collector/scan-child.mjs", import.meta.url).href)};
    const host = createScanHost({ worker: ${JSON.stringify(path)} });
    host.scan("claude", { HOME: "/" }, {}).catch(() => {});
    setTimeout(() => console.log(host.processes()[0]), 150);
    setInterval(() => {}, 1000);
  `);
  const parent = spawn(process.execPath, [owner], { stdio: ["ignore", "pipe", "inherit"] });
  const [line] = await once(parent.stdout, "data");
  const orphan = Number(String(line).trim());
  assert.equal(alive(orphan), true);
  parent.kill("SIGKILL");
  await once(parent, "exit");
  assert.equal(await gone(orphan), true, "the scan process outlived its collector");
});

async function childrenOf(parent) {
  const { stdout } = await run("ps", ["-A", "-o", "pid=,ppid="]);
  return stdout.split("\n").map((line) => line.trim().split(/\s+/).map(Number))
    .filter(([, ppid]) => ppid === parent).map(([pid]) => pid);
}

async function freePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  server.close();
  await once(server, "close");
  return port;
}

async function collector(HOME, extra = {}) {
  const port = await freePort();
  const child = spawn(process.execPath, [join(root, "collector", "server.mjs")], {
    env: {
      HOME, PATH: process.env.PATH, TZ: "UTC", USAGE_HUB_PORT: String(port),
      USAGE_HUB_PROVIDERS: "claude,codex,kimi,antigravity", ...extra,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (chunk) => { log += chunk; });
  child.stderr.on("data", (chunk) => { log += chunk; });
  const tokens = async () => {
    const { providers } = await (await fetch(`http://127.0.0.1:${port}/api/usage`)).json();
    return Object.fromEntries(providers.map((card) => [card.id, (card.tokenEstimates ?? [])
      .filter((estimate) => estimate.basis === "session_logs")
      .map((estimate) => [estimate.periodId, estimate.totalTokens, estimate.models.map((model) => model.id)])]));
  };
  for (let attempt = 0; ; attempt++) {
    const read = await tokens().catch(() => ({}));
    if (["claude", "codex", "kimi", "antigravity"].every((id) => read[id]?.length)) break;
    assert.equal(attempt < 200 && child.exitCode === null, true, "the collector showed no token counts: " + log);
    await delay(50);
  }
  return { child, port, tokens, log: () => log };
}

test("a collector shows the same counts either way and leaves nothing running", async () => {
  // Offline, as the Mac app's Local Only: no price list or vendor is asked.
  const start = async (name, extra) => {
    const { HOME } = await home(name);
    await mkdir(join(HOME, ".usage-hub"), { mode: 0o700 });
    await writeFile(join(HOME, ".usage-hub", "network-policy.json"), JSON.stringify({ version: 1, mode: "localOnly" }));
    return collector(HOME, extra);
  };
  const outside = await start("collector-outside");
  const inside = await start("collector-inside", { USAGE_HUB_SCAN_IN_PROCESS: "1" });
  try {
    const counts = await outside.tokens();
    assert.deepEqual(counts, await inside.tokens());
    assert.equal(counts.claude.at(-1)[1], 175);
    // A second round starts a new scan process, which also goes.
    await fetch(`http://127.0.0.1:${outside.port}/api/refresh`, { method: "POST" });
    assert.deepEqual(await outside.tokens(), counts);
    let left = await childrenOf(outside.child.pid);
    for (const end = Date.now() + 5_000; left.length && Date.now() < end; left = await childrenOf(outside.child.pid)) {
      await delay(50);
    }
    assert.deepEqual(left, [], "a scan process stayed after its round");
  } finally {
    for (const { child } of [outside, inside]) {
      child.kill("SIGTERM");
      if (child.exitCode === null) await once(child, "exit");
    }
  }
  assert.doesNotMatch(outside.log() + inside.log(), /log reader|could not/i);
});
