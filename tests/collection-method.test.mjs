import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { collectByMethod, readGrokCache } from "../collector/collection-method.mjs";
import { sourceConfiguration } from "../collector/desktop-preferences.mjs";
import { collectLocalProviders } from "../collector/providers/index.mjs";
import { describeSources } from "../collector/source-inventory.mjs";

async function folder(t) {
  const dir = await mkdtemp(join(tmpdir(), "quota-method-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const forbidden = () => assert.fail("active query was not allowed");

test("forced reads and inventory cannot bypass passive Claude through Fable or a CLI version check", async t => {
  const dir = await folder(t);
  const file = join(dir, "quota.json");
  const desktop = { sources: {
    claude: { mode: "on", method: "passive" },
    "claude-fable": { mode: "on" },
  } };
  const env = {
    USAGE_HUB_PROVIDERS: "claude,claude-fable", USAGE_HUB_CLAUDE_BIN: process.execPath,
    CLAUDE_CONFIG_DIR: dir, USAGE_HUB_CLAUDE_QUOTA_FILE: file,
  };
  const statuses = await describeSources(desktop, env, { ask: forbidden });
  assert.equal(statuses.find(s => s.id === "claude-fable").mode, "off");
  const read = () => collectLocalProviders(env, { force: true, desktop });
  assert.deepEqual((await read()).map(p => p.state), ["needs_configuration"]);
  const now = Date.now();
  const capturedAt = new Date(now - 5000).toISOString();
  await writeFile(file, JSON.stringify({ capturedAt, rateLimits: {
    five_hour: { used_percentage: 0, resets_at: Math.floor(now / 1000) + 60 },
  } }));
  const [actual] = await read();
  assert.equal(actual.updatedAt, capturedAt);
  assert.equal(actual.windows[0].usedPercent, 0);
  assert.equal(actual.sourceKind, "status_line");
  await writeFile(file, "{");
  assert.equal((await read())[0].state, "needs_configuration");
});

test("hybrid checks local freshness first and keeps a stale reading if a query fails", async t => {
  const file = join(await folder(t), "limits.json");
  const env = { USAGE_HUB_KIMI_QUOTA_FILE: file };
  const adapter = { id: "kimi" };
  const now = Date.now();
  const capturedAt = new Date(now - 1000).toISOString();
  const active = [{ state: "ready", updatedAt: new Date(now + 601000).toISOString(), windows: [{}] }];
  const read = (fn, time = now) => collectByMethod(adapter, "hybrid", env, fn, time);
  assert.equal(await read(() => active), active);
  await writeFile(file, JSON.stringify({ capturedAt, report: { usage: { used: 20, limit: 100 } } }));
  assert.equal((await read(forbidden))[0].windows[0].usedPercent, 20);
  assert.equal(await read(() => active, now + 601000), active);
  assert.equal((await read(() => [{ state: "error" }], now + 601000))[0].updatedAt, capturedAt);
  assert.equal(await collectByMethod(adapter, "active", env, () => active), active);
  assert.equal((await collectByMethod(adapter, "passive", env, forbidden, now + 601000))[0].updatedAt, capturedAt);
});

test("Codex reads quota-only events, skips unrelated limits and drops expired windows", async t => {
  const dir = await folder(t);
  await mkdir(join(dir, "sessions"));
  const file = join(dir, "sessions", "rollout-test.jsonl");
  const now = Date.now();
  const event = (limit_id, timestamp) => JSON.stringify({
    type: "event_msg", timestamp: new Date(timestamp).toISOString(),
    payload: { type: "token_count", rate_limits: { limit_id, plan_type: "prolite",
      credits: { has_credits: true, unlimited: false, balance: "61079.1389530000" },
      secondary: { used_percent: 27, window_minutes: 10080, resets_at: Math.floor(now / 1000) + 60 },
    } },
  }) + "\n";
  await writeFile(file, event("codex", now - 5000));
  const read = time => collectByMethod({ id: "codex" }, "passive", { CODEX_HOME: dir }, forbidden, time);
  const first = (await read(now))[0];
  assert.equal(first.windows[0].id, "weekly");
  assert.equal(first.plan, "Pro Lite");
  assert.deepEqual(first.balance, { label: "Available credits", value: 61079.138953, unit: "credits" });
  await appendFile(file, event("other", now - 1000) + "{");
  assert.equal((await read(now))[0].updatedAt, new Date(now - 5000).toISOString());
  assert.equal((await read(now + 61000))[0].windows.length, 0);
});

test("Grok reads one unexpired personal cache and rejects ambiguous accounts", async t => {
  const dir = await folder(t);
  const now = Date.now();
  const name = "onqw4zbomnwgszlooqxhg3djmnss4yldmnxxk3tufz2gk43ufz3wkzllnr4s25ltmftwkltdmfrwqzi.blob";
  const data = JSON.stringify({ value: { kind: "present", expiresAtMs: now + 2000, reading: {
    readAtMs: now - 1000, usage: { percentUsed: 35, nextResetMs: now + 10000, isTeamSeat: false },
  } } });
  await writeFile(join(dir, name), data);
  assert.equal((await readGrokCache(dir, now)).windows[0].usedPercent, 35);
  assert.equal(await readGrokCache(dir, now + 3000), null);
  await writeFile(join(dir, "onqw4zbomnwgszlooqxhg3djmnss4yldmnxxk3tufzxxi2dfoixhozlfnnwhsllvonqwozjomnqwg2df.blob"), data);
  assert.equal(await readGrokCache(dir, now), null);
});

test("Antigravity accepts a saved report without starting agy", async t => {
  const path = join(await folder(t), "report.json");
  await writeFile(path, JSON.stringify({
    capturedAt: new Date().toISOString(),
    report: "Gemini Models\tWeekly Limit Remaining\t94%\t",
  }));
  const [card] = await collectByMethod({ id: "antigravity" }, "passive",
    { USAGE_HUB_ANTIGRAVITY_QUOTA_FILE: path }, forbidden);
  assert.equal(card.windows[0].usedPercent, 6);
});

test("old preferences keep their behavior, policy changes reset caches and invalid policies fail closed", () => {
  const config = method => sourceConfiguration("codex", { sources: { codex: { method } } }, {});
  assert.equal(config(undefined).method, "default");
  assert.notEqual(config("passive").revision, config("active").revision);
  assert.throws(() => config("typo"));
});
