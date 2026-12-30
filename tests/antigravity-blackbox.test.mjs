// The Antigravity source through a running collector: a shell script stands
// in for `agy`, in a home folder made for the test. No vendor is contacted.
// Runs against the collector in this repository, or against the program
// named by BURNRINGS_COLLECTOR_BIN (see collector-under-test.mjs).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { collectorCommand } from "./collector-under-test.mjs";

const TABLE = `printf 'Gemini Models\\tWeekly Limit Remaining\\t75%%\\t2099-01-02T21:46:48Z\\n'
printf 'Gemini Models\\tFive Hour Limit Remaining\\t89%%\\t2099-01-01T20:01:00Z\\n'
printf 'Claude and GPT Models\\tWeekly Limit Remaining\\t100%%\\t\\n'
printf 'Claude and GPT Models\\tFive Hour Limit Remaining\\t100%%\\t\\n'`;

async function freePort() {
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

// `script` is what the stand-in does after it has noted that it was run.
async function startCollector(t, { script, settings, env = {} } = {}) {
  const home = await mkdtemp(join(tmpdir(), "usage-hub-agy-"));
  await mkdir(join(home, ".usage-hub"), { recursive: true });
  const tool = join(home, "agy");
  const runs = join(home, "agy-runs");
  if (script) await writeFile(tool, `#!/bin/sh\necho "$@" >> "${runs}"\n${script}\n`, { mode: 0o755 });
  if (settings) await writeFile(join(home, ".usage-hub", "desktop-connections.json"), settings(tool));
  const port = await freePort();
  const child = spawn(...collectorCommand(), {
    env: {
      HOME: home, PATH: process.env.PATH, USAGE_HUB_PORT: String(port), USAGE_HUB_DISABLE_AUTO_CHECKPOINT: "1",
      USAGE_HUB_PROVIDERS: "antigravity", ...(script && !settings ? { USAGE_HUB_AGY_BIN: tool } : {}), ...env,
    },
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  t.after(async () => {
    child.kill("SIGKILL");
    await rm(home, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => {
    child.once("message", resolve);
    child.once("exit", (code) => reject(new Error(`collector exited with ${code}`)));
  });
  const ask = (path, { method = "GET" } = {}) => new Promise((resolve, reject) => {
    const outgoing = request({ host: "127.0.0.1", port, path, method }, (answer) => {
      let text = "";
      answer.setEncoding("utf8");
      answer.on("data", (chunk) => { text += chunk; });
      answer.on("end", () => resolve(JSON.parse(text)));
    });
    outgoing.on("error", reject);
    outgoing.end();
  });
  const card = async () => {
    for (const deadline = Date.now() + 15_000; ;) {
      const usage = await ask("/api/usage");
      const found = usage.generatedAt && usage.providers.find(({ id }) => id === "antigravity");
      if (found) return found;
      assert.ok(Date.now() < deadline, "no Antigravity card was published");
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };
  const runCount = async () => (await readFile(runs, "utf8").catch(() => "")).split("\n").filter(Boolean);
  return { ask, card, home, runCount, tool };
}

test("the Antigravity card, its rings, its history and the widget come from one run of the tool", async (t) => {
  const { ask, card, runCount } = await startCollector(t, {
    script: TABLE,
    env: { USAGE_HUB_ANTIGRAVITY_PLAN: "Google AI Ultra" },
  });
  const shown = await card();
  assert.deepEqual(
    [shown.state, shown.source, shown.sourceKind, shown.plan, shown.name, shown.shortName, shown.accent],
    ["ready", "Antigravity CLI quota", "cli", "Google AI Ultra", "Antigravity", "AG", "#94b9ff"],
  );
  assert.equal(shown.message, "Fully available windows can have no active reset yet.");
  assert.deepEqual(shown.windows.map((window) => [window.id, window.usedPercent, window.resetsAt, window.durationSeconds, window.group]), [
    ["3p_5h", 0, null, 18_000, "Claude"],
    ["gemini_5h", 11, "2099-01-01T20:01:00.000Z", 18_000, "Gemini"],
    ["3p_weekly", 0, null, 604_800, "Claude"],
    ["gemini_weekly", 25, "2099-01-02T21:46:48.000Z", 604_800, "Gemini"],
  ]);
  assert.deepEqual(shown.gauge.pools.map((pool) => [pool.id, pool.rings.map((ring) => [ring.id, ring.usedPercent])]), [
    ["gemini", [["gemini_weekly", 25], ["gemini_5h", 11]]],
    ["claude", [["3p_weekly", 0], ["3p_5h", 0]]],
  ]);
  assert.equal(shown.tokenUsage, null);
  assert.deepEqual(shown.tokenEstimates, []);

  // Pressing refresh adds no traffic at the vendor: the source keeps its clock.
  for (let i = 0; i < 3; i++) await ask("/api/refresh", { method: "POST" });
  assert.deepEqual(await runCount(), ["usage"]);

  const history = await ask("/api/history?provider=antigravity&hours=24");
  assert.deepEqual(history.points.map((point) => [point.windowId, point.usedPercent]).sort(), [
    ["3p_5h", 0], ["3p_weekly", 0], ["gemini_5h", 11], ["gemini_weekly", 25],
  ]);
  const widget = await ask("/api/widget");
  assert.deepEqual(
    widget.pools.map((pool) => [pool.id, pool.remaining, pool.reset, pool.stale]),
    [["antigravity", 75, "2099-01-02T21:46:48.000Z", false]],
  );
});

test("a missing sign-in, a failing tool and a wrong path each get their own card", async (t) => {
  const signIn = await startCollector(t, { script: "echo 'Please sign in to continue.'" });
  const asked = await signIn.card();
  assert.deepEqual([asked.state, asked.message, asked.windows], ["auth_error", "Open agy to finish signing in before the next refresh.", []]);
  assert.equal((await signIn.runCount()).length, 1);

  const failing = await startCollector(t, { script: "echo 'boom at /Users/someone/secret for someone@example.com' >&2; exit 3" });
  const failed = await failing.card();
  assert.deepEqual([failed.state, failed.retryable], ["error", true]);
  assert.match(failed.message, /^agy usage failed: boom at \[path\] for \[account\]/);
  // One more try after three seconds, then the source waits.
  assert.equal((await failing.runCount()).length, 2);

  const missing = await startCollector(t, { env: { USAGE_HUB_AGY_BIN: join(tmpdir(), "no-agy-here") } });
  const unset = await missing.card();
  assert.deepEqual(
    [unset.state, unset.message],
    ["needs_configuration", "USAGE_HUB_AGY_BIN does not point to a program that can be run."],
  );
});

test("a slow tool leaves the first round open, and a broken settings file stops the next", async (t) => {
  const settings = (tool) => JSON.stringify({ version: 1, sources: { antigravity: { mode: "on", values: { USAGE_HUB_AGY_BIN: tool } } } });
  const { ask, card, home, runCount, tool } = await startCollector(t, {
    settings,
    script: `while [ ! -f "$(dirname "$0")/go" ]; do sleep 0.1; done\n${TABLE}`,
  });
  // The settings are read just after the collector starts to listen.
  let early = await ask("/api/usage");
  for (const deadline = Date.now() + 5_000; !early.collector.initializing && Date.now() < deadline;) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    early = await ask("/api/usage");
  }
  assert.deepEqual([early.generatedAt, early.providers, early.collector.initializing], [null, [], true]);
  assert.deepEqual((await ask("/api/history?provider=antigravity")).points, []);
  await writeFile(join(home, "go"), "");
  assert.equal((await card()).state, "ready");
  for (const deadline = Date.now() + 5_000; (await ask("/api/usage")).collector.initializing && Date.now() < deadline;) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal((await ask("/api/usage")).collector.initializing, undefined);

  // Broken while running: the reading stays, and so does the reason.
  await writeFile(join(home, ".usage-hub", "desktop-connections.json"), settings(tool).slice(0, -1));
  const stopped = await ask("/api/refresh", { method: "POST" });
  assert.equal(stopped.collector.state, "error");
  assert.match(stopped.collector.message, /~\/\.usage-hub\/desktop-connections\.json.*not valid JSON/);
  assert.ok(!stopped.collector.message.includes(home));
  assert.deepEqual(stopped.providers.map(({ id }) => id), ["antigravity"]);
  const health = await ask("/healthz");
  assert.deepEqual([health.ok, health.state, health.message], [true, "error", stopped.collector.message]);

  await writeFile(join(home, ".usage-hub", "desktop-connections.json"), settings(tool));
  const mended = await ask("/api/refresh", { method: "POST" });
  assert.deepEqual([mended.collector.state, mended.collector.message], ["online", undefined]);
  assert.deepEqual(await runCount(), ["usage"]);
});
