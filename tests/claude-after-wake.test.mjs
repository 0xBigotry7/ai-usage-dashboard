import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// In a file of its own: the collector's one sleep watch keeps the clock it was
// made with, so the collector has to be loaded after this test's clock is set.
test("the Claude cards send their request again once the collector's own watch has seen a wake", async (t) => {
  const start = Date.parse("2031-01-01T00:00:00.000Z");
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const { collectClaudeCodeUsage } = await import("../collector/providers/claude-code.mjs");
  const { sleepWatch } = await import("../collector/sleep-watch.mjs");
  sleepWatch.start(() => {});
  t.after(() => sleepWatch.stop());

  const dir = await mkdtemp(join(tmpdir(), "usage-hub-claude-after-wake-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "demo-token" } }));
  const env = { CLAUDE_CONFIG_DIR: dir, USAGE_HUB_CLAUDE_OAUTH_USAGE: "1" };
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  let online = false;
  let requests = 0;
  globalThis.fetch = async () => {
    requests += 1;
    if (!online) throw new TypeError("fetch failed");
    return Response.json({ seven_day: { utilization: 35 } });
  };

  // The adapter as the collector calls it, with nothing handed in.
  assert.equal((await collectClaudeCodeUsage(env)).state, "error");
  online = true;
  t.mock.timers.setTime(start + 10 * 60_000);
  assert.equal((await collectClaudeCodeUsage(env)).state, "ready");
  assert.equal(requests, 2);
});
