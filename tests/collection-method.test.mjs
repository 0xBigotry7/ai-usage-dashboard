import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { collectByMethod, readGrokCache } from "../collector/collection-method.mjs";
import { sourceConfiguration } from "../collector/desktop-preferences.mjs";
import { collectLocalProviders, providerAdapters } from "../collector/providers/index.mjs";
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
  const [unanswered] = await read(() => [{ state: "error" }], now + 601000);
  assert.equal(unanswered.updatedAt, capturedAt);
  assert.equal(await collectByMethod(adapter, "active", env, () => active), active);
  const [onlyRead] = await collectByMethod(adapter, "passive", env, forbidden, now + 601000);
  assert.equal(onlyRead.updatedAt, capturedAt);
  // The same old reading. That nobody asked is no fault, that nobody answered is.
  assert.deepEqual([unanswered.sourceKind, unanswered.passive], ["local_cache", undefined]);
  assert.deepEqual([onlyRead.sourceKind, onlyRead.passive], ["local_cache", true]);
});

test("a weekly percentage read without a query is converted to tokens like any other", async t => {
  const dir = await folder(t);
  const now = Date.now();
  const converted = card => card.tokenEstimates.filter(e => e.basis === "quota_percentage").map(e => e.totalTokens);

  await mkdir(join(dir, "sessions"));
  await writeFile(join(dir, "sessions", "rollout-test.jsonl"), JSON.stringify({
    type: "event_msg", timestamp: new Date(now - 5000).toISOString(),
    payload: { type: "token_count", rate_limits: { limit_id: "codex",
      secondary: { used_percent: 25, window_minutes: 10080, resets_at: Math.floor(now / 1000) + 3600 } } },
  }) + "\n");
  const codex = capacity => collectByMethod({ id: "codex" }, "passive",
    { CODEX_HOME: dir, USAGE_HUB_CODEX_WEEKLY_TOKEN_CAPACITY: capacity }, forbidden, now);
  assert.deepEqual(converted((await codex("900000000"))[0]), [225_000_000]);
  assert.deepEqual(converted((await codex(""))[0]), []);

  const file = join(dir, "kimi.json");
  await writeFile(file, JSON.stringify({ capturedAt: new Date(now - 1000).toISOString(),
    report: { usage: { used: 20, limit: 100 } } }));
  const [kimi] = await collectByMethod({ id: "kimi" }, "passive",
    { USAGE_HUB_KIMI_QUOTA_FILE: file, USAGE_HUB_KIMI_WEEKLY_TOKEN_CAPACITY: "250000000" }, forbidden, now);
  assert.deepEqual(converted(kimi), [50_000_000]);
  assert.equal(kimi.tokenUsage, kimi.tokenEstimates[0]);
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

// Independent test vectors: unpadded lowercase base32 of the key (.blob)
// or of its UTF-8 SHA-256 digest (.kblob).
const legacyGrok = "onqw4zbomnwgszlooqxhg3djmnss4yldmnxxk3tufz2gk43ufz3wkzllnr4s25ltmftwkltdmfrwqzi.blob";
const grokKey = "sand.client.slice.account.test.weekly-usage.cache";
const grokFile = "zwie5jzhrsdanfynstacllggrd4bevi7zvvxxl5gkz7txq5inznq.kblob";
const otherKey = "sand.client.slice.account.other.weekly-usage.cache";
const otherFile = "hz25ribtw6c3h7sguzrfln5a7qfqd6huej63xhkm3zzv56kht3ha.kblob";

function grokData(now, { percentUsed = 35, isTeamSeat = false, readAtMs = now - 1000 } = {}) {
  return JSON.stringify({ value: { kind: "present", expiresAtMs: now + 2000, reading: {
    readAtMs, usage: { percentUsed, nextResetMs: now + 10000, isTeamSeat },
  } } });
}

const keyed = (key, data) => JSON.stringify(key) + "\n" + data;

for (const [id, method, bin] of [
  ["grok", "default", "USAGE_HUB_GROK_BIN"],
  ["antigravity", "hybrid", "USAGE_HUB_AGY_BIN"],
]) {
  test(`${id} refreshes before aging out and ignores a late local reading until reset`, async t => {
    const home = await folder(t);
    const minute = 60_000;
    const now = Date.now();
    const iso = at => new Date(at).toISOString();
    const dir = join(home, id === "grok" ? "Library/Application Support/Grok Bot/sand-client-persistence" : ".usage-hub");
    await mkdir(dir, { recursive: true });
    const save = at => id === "grok"
      ? writeFile(join(dir, grokFile), keyed(grokKey, grokData(now + 5 * minute, { readAtMs: at })))
      : writeFile(join(dir, "antigravity-quota.json"), JSON.stringify({
          version: 1, capturedAt: at, limits: { gemini_weekly: { remaining: 0.6, resetMs: now + 5 * minute } },
        }));
    const env = { HOME: home, [bin]: join(home, "mock"), USAGE_HUB_PROVIDERS: id };
    const adapter = providerAdapters.find(a => a.id === id);
    const active = t.mock.method(adapter, "collect", () => ({
      id, state: "ready", sourceKind: "cli", updatedAt: iso(now),
      windows: [{ id: "weekly", usedPercent: 50, resetsAt: iso(now + 2 * minute) }],
    }));
    const desktop = { sources: { [id]: { mode: "on", method } } };
    const read = async (at, opts = {}) => (await collectLocalProviders(env, {
      now: at, desktop, quiet: true, force: true, ...opts,
    }))[0];
    const original = now - 8 * minute;
    await save(original);
    assert.equal((await read(now - 1)).updatedAt, iso(original));
    assert.equal((await read(now, { passiveOnly: true })).updatedAt, iso(original));
    assert.equal(active.mock.callCount(), 0);
    assert.equal((await read(now)).updatedAt, iso(now));
    await save(now - minute);
    assert.equal((await read(now + minute)).updatedAt, iso(now));
    assert.equal((await read(now + 2 * minute)).updatedAt, iso(now - minute));
    await save(now + 3 * minute);
    assert.equal((await read(now + 3 * minute)).updatedAt, iso(now + 3 * minute));
    assert.equal(active.mock.callCount(), 1);
  });
}

test("an AGY five-hour reset leaves the newer weekly reading intact with or without a local file", async t => {
  const home = await folder(t);
  const now = Date.now();
  const minute = 60_000;
  const path = join(home, ".usage-hub/antigravity-quota.json");
  await mkdir(join(home, ".usage-hub"));
  await writeFile(path, JSON.stringify({ version: 1, capturedAt: now - 8 * minute, limits: {
    gemini_5h: { remaining: 0.8, resetMs: now + 10 * minute },
    gemini_weekly: { remaining: 0.9, resetMs: now + 10 * minute },
  } }));
  const fiveHour = { id: "gemini_5h", usedPercent: 50, resetsAt: new Date(now + minute).toISOString() };
  const weekly = { id: "gemini_weekly", usedPercent: 35, resetsAt: new Date(now + 2 * minute).toISOString() };
  const reply = { state: "ready", sourceKind: "cli", updatedAt: new Date(now).toISOString(), windows: [fiveHour, weekly] };
  const active = () => [reply];
  const adapter = providerAdapters.find(a => a.id === "antigravity");
  const env = { HOME: home, USAGE_HUB_AGY_BIN: "mock" };
  const read = (at, fn = active, cache = {}) => collectByMethod(adapter, "default", env, fn, at, false, cache);
  const cache = {};
  assert.deepEqual(await read(now, active, cache), [reply]);
  const live = [{ ...reply, windows: [weekly] }];
  assert.deepEqual(await read(now + minute, forbidden, cache), live);
  assert.deepEqual(await read(now + minute), live);
  await rm(path);
  assert.deepEqual(await read(now + minute), live);
  assert.deepEqual((await read(now + 2 * minute))[0].windows, []);
  assert.deepEqual(reply.windows, [fiveHour, weekly]);
});

test("early AGY fallback preserves native timestamps and excludes file-only and passive sources", async t => {
  const home = await folder(t);
  const now = Date.now();
  const capturedAt = now - 9 * 60_000;
  const path = join(home, ".usage-hub/antigravity-quota.json");
  await mkdir(join(home, ".usage-hub"));
  await writeFile(path, JSON.stringify({ version: 1, capturedAt,
    limits: { gemini_weekly: { remaining: 0.75, resetMs: now + 3600_000 } },
  }));
  const adapter = providerAdapters.find(a => a.id === "antigravity");
  const env = { HOME: home, USAGE_HUB_AGY_BIN: "mock" };
  const file = { ...env, USAGE_HUB_ANTIGRAVITY_QUOTA_FILE: path };
  const [{ passive, ...native }] = await collectByMethod(adapter, "passive", env, forbidden, now);
  assert.equal(passive, true);
  const failed = t.mock.fn(() => [{ state: "error" }]);
  assert.deepEqual(await collectByMethod(adapter, "default", env, failed, now), [native]);
  assert.equal(failed.mock.callCount(), 1);
  assert.equal(native.updatedAt, new Date(capturedAt).toISOString());
  assert.deepEqual(await collectByMethod(adapter, "hybrid", { HOME: home }, forbidden, now), [native]);
  assert.deepEqual(await collectByMethod(adapter, "default", file, forbidden, now), [native]);
  assert.deepEqual(await collectByMethod(adapter, "hybrid", file, forbidden, now, true), [native]);
});

test("switching Grok homes or configured executables drops the previous profile's official reply", async t => {
  const now = Date.now();
  const adapter = providerAdapters.find(a => a.id === "grok");
  const active = t.mock.method(adapter, "collect", () => ({
    id: "grok", state: "ready", updatedAt: new Date(now).toISOString(),
    windows: [{ id: "weekly", usedPercent: 50 }],
  }));
  const profile = async (home, age, binary = "/fake/grok") => {
    const dir = join(home, "Library/Application Support/Grok Bot/sand-client-persistence");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, grokFile), keyed(grokKey, grokData(now, { readAtMs: now - age })));
    const [card] = await collectLocalProviders({
      HOME: home, USAGE_HUB_GROK_BIN: binary, USAGE_HUB_PROVIDERS: "grok",
    }, { now, quiet: true });
    return card.windows[0].usedPercent;
  };
  const other = await folder(t);
  assert.equal(await profile(await folder(t), 8 * 60_000), 50);
  assert.equal(await profile(other, 60_000), 35);
  assert.equal(await profile(other, 8 * 60_000), 50);
  assert.equal(await profile(other, 60_000, "/fake/other/grok"), 35);
  assert.equal(active.mock.callCount(), 2);
});

test("Grok reads one unexpired personal cache and rejects ambiguous accounts", async t => {
  const dir = await folder(t);
  const now = Date.now();
  const data = grokData(now);
  await writeFile(join(dir, legacyGrok), data);
  assert.equal((await readGrokCache(dir, now)).windows[0].usedPercent, 35);
  assert.equal(await readGrokCache(dir, now + 3000), null);
  await writeFile(join(dir, "onqw4zbomnwgszlooqxhg3djmnss4yldmnxxk3tufzxxi2dfoixhozlfnnwhsllvonqwozjomnqwg2df.blob"), data);
  assert.equal(await readGrokCache(dir, now), null);
});

test("Grok .kblob keeps the original weekly reading and ignores unrelated keys", async t => {
  const dir = await folder(t);
  const now = Date.now();
  await writeFile(join(dir, "pao3i33kjtb6iozyqfb4ys7vaf7vhlfcpijdk2hlnvuf5q75i5za.kblob"),
    keyed("sand.client.slice.account.test.preferences", grokData(now)));
  await writeFile(join(dir, "qznn2an6kzlgij7djd2cipkl5crgw4nlud34wsbuwicf5uwxz7ia.kblob"),
    keyed("sand.client.slice.account..weekly-usage.cache", grokData(now)));
  assert.equal(await readGrokCache(dir, now), null);
  await writeFile(join(dir, grokFile), keyed(grokKey, grokData(now)));
  const card = await readGrokCache(dir, now);
  assert.equal(card.updatedAt, new Date(now - 1000).toISOString());
  assert.equal(card.windows[0].usedPercent, 35);
  assert.equal(card.windows[0].resetsAt, new Date(now + 10000).toISOString());
  await writeFile(join(dir, otherFile), keyed(otherKey, grokData(now)));
  assert.equal(await readGrokCache(dir, now), null);
});

test("Grok .kblob supersedes the same account's .blob even when expired or for a team", async t => {
  const dir = await folder(t);
  const now = Date.now();
  const save = options => writeFile(join(dir, grokFile), keyed(grokKey, grokData(now, options)));
  await save({ percentUsed: 0 });
  await writeFile(join(dir, legacyGrok), grokData(now + 500));
  assert.equal((await readGrokCache(dir, now)).windows[0].usedPercent, 0);
  assert.equal(await readGrokCache(dir, now + 2000), null);
  await save({ isTeamSeat: true });
  assert.equal(await readGrokCache(dir, now), null);
  await writeFile(join(dir, grokFile), keyed(grokKey, "{"));
  assert.equal(await readGrokCache(dir, now), null);
});

test("Grok rejects different accounts across formats, mismatched digests and symlinks", async t => {
  const now = Date.now();
  const data = grokData(now);
  const mixed = await folder(t);
  await writeFile(join(mixed, legacyGrok), data);
  await writeFile(join(mixed, otherFile), keyed(otherKey, data));
  assert.equal(await readGrokCache(mixed, now), null);
  const mismatch = await folder(t);
  await writeFile(join(mismatch, otherFile), keyed(grokKey, data));
  assert.equal(await readGrokCache(mismatch, now), null);
  const linked = await folder(t);
  await symlink(join(mixed, otherFile), join(linked, otherFile));
  assert.equal(await readGrokCache(linked, now), null);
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
  assert.equal(config(undefined).problem, null);
  assert.notEqual(config("passive").revision, config("active").revision);
  assert.equal(config("typo").mode, "off");
  assert.match(config("typo").problem, /"method"/);
});

test("a word the settings file may not hold turns that source off, never on", () => {
  // Written by hand, as the docs describe for a second account. Read as
  // "auto", any of these would keep asking an account the user switched off.
  for (const mode of ["Off", "disabled", "paused", "ON", null]) {
    const source = sourceConfiguration("claude", { sources: { claude: { mode } } }, {});
    assert.equal(source.mode, "off", String(mode));
    assert.match(source.problem, /"mode"/);
    // Fable is read with Claude's sign-in, so it stops with it.
    assert.equal(sourceConfiguration("claude-fable", { sources: { claude: { mode } } }, {}).mode, "off");
  }
});

test("one source with a bad entry says so on its card, and the others are still read", async t => {
  const dir = await folder(t);
  const file = join(dir, "muse.json");
  await writeFile(file, JSON.stringify({
    weeklyRemaining: 80, resetDate: "2031-06-01", bonusTokens: 0, updatedAt: "2031-05-30T08:00:00.000Z",
  }));
  const desktop = { sources: {
    grok: { method: "turbo" },
    deepseek: { accounts: [{ key: "b", method: "sometimes", values: { DEEPSEEK_API_KEY: "synthetic-key" } }] },
  } };
  const cards = await collectLocalProviders({ USAGE_HUB_PROVIDERS: "muse", USAGE_HUB_MUSE_FILE: file }, { desktop });
  assert.deepEqual(cards.map(({ id, state }) => [id, state]), [
    ["muse", "ready"],
    ["deepseek--b", "needs_configuration"],
    ["grok", "needs_configuration"],
  ]);
  for (const { message } of cards.slice(1)) assert.match(message, /"method".*desktop-connections\.json/);

  const listed = await describeSources(desktop, {}, { ask: forbidden });
  assert.match(listed.find(({ id }) => id === "grok").problem, /"method"/);
});

test("passive Claude honors custom clock, future snapshots fail freshness, and Grok cache rejects non-positive timestamps", async (t) => {
  const dir = await folder(t);
  const file = join(dir, "quota.json");
  const now = Date.parse("2031-06-01T12:00:00.000Z");
  const capturedAt = new Date(now - 5_000).toISOString();
  await writeFile(file, JSON.stringify({
    capturedAt,
    rateLimits: { five_hour: { used_percentage: 25, resets_at: Math.floor((now + 3600_000) / 1000) } },
  }));
  const [card] = await collectByMethod({ id: "claude", name: "Claude Code" }, "passive", { USAGE_HUB_CLAUDE_QUOTA_FILE: file }, forbidden, now);
  assert.equal(card.state, "ready");
  assert.equal(card.windows[0].usedPercent, 25);

  // A reading captured in the future relative to `now` is ignored.
  const [tooEarly] = await collectByMethod({ id: "claude", name: "Claude Code" }, "passive", { USAGE_HUB_CLAUDE_QUOTA_FILE: file }, forbidden, now - 60_000);
  assert.equal(tooEarly.state, "needs_configuration");

  // Grok cache with readAtMs <= 0 is rejected.
  const grokDir = await folder(t);
  await writeFile(join(grokDir, legacyGrok), grokData(now, { readAtMs: 0 }));
  assert.equal(await readGrokCache(grokDir, now), null);
});

test("auto-detection reads native Grok and AGY quotas without extra tools and respects off settings", async t => {
  const home = await folder(t);
  const cache = join(home, "Library/Application Support/Grok Bot/sand-client-persistence");
  const env = { HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude") };
  const now = Date.now();
  await mkdir(cache, { recursive: true });
  await writeFile(join(cache, grokFile), keyed(grokKey, grokData(now)));
  await mkdir(join(home, ".usage-hub"));
  await writeFile(join(home, ".usage-hub/antigravity-quota.json"), JSON.stringify({
    version: 1, capturedAt: now, limits: { gemini_weekly: { remaining: 0.4, resetMs: now + 100000 } },
  }));
  const cards = await collectLocalProviders(env, { now, quiet: true });
  assert.deepEqual(cards.map(c => [c.id, c.windows[0].usedPercent]), [["grok", 35], ["antigravity", 60]]);
  const desktop = { sources: { antigravity: { mode: "off" } } };
  assert.deepEqual(await collectLocalProviders({ ...env, USAGE_HUB_DISABLE_PROVIDERS: "grok" }, {
    desktop, passiveOnly: true, force: true, quiet: true,
  }), []);
});

test("Grok Bot passive collection needs no CLI and never lends its reading to another account", async t => {
  const home = await folder(t);
  const directory = join(home, "Library/Application Support/Grok Bot/sand-client-persistence");
  await mkdir(directory, { recursive: true });
  const at = Date.now();
  await writeFile(join(directory, grokFile), keyed(grokKey, grokData(at)));
  const [primary, other] = await collectLocalProviders({ HOME: home, USAGE_HUB_PROVIDERS: "grok" }, {
    force: true, quiet: true, desktop: { sources: { grok: {
      mode: "on", method: "passive", accounts: [{ key: "work", values: { GROK_HOME: join(home, "work") } }],
    } } },
  });
  assert.equal(primary.id, "grok");
  assert.equal(primary.updatedAt, new Date(at - 1000).toISOString());
  assert.equal(primary.windows[0].usedPercent, 35);
  assert.equal(other.id, "grok--work");
  assert.equal(other.state, "needs_configuration");
  assert.deepEqual(other.windows, []);
});

test("upgrading default sources prefers each native quota even on a forced refresh", async t => {
  const home = await folder(t);
  const now = Date.now();
  const capturedAt = new Date(now - 1000).toISOString();
  const reset = Math.floor(now / 1000) + 3600;
  const binary = join(home, "must-not-run");
  const marker = join(home, "unexpected-cli-run");
  await writeFile(binary, `#!/bin/sh\ntouch "${marker}"\nexit 1\n`, { mode: 0o700 });
  const fetch = t.mock.method(globalThis, "fetch", forbidden);
  const cache = join(home, "Library/Application Support/Grok Bot/sand-client-persistence");
  const codex = join(home, ".codex/sessions");
  const kimi = join(home, ".kimi-code/sessions/chat");
  for (const path of [cache, codex, kimi]) await mkdir(path, { recursive: true });

  await writeFile(join(cache, grokFile), keyed(grokKey, grokData(now)));
  await writeFile(join(codex, "rollout-usage.jsonl"), JSON.stringify({
    type: "event_msg", timestamp: capturedAt,
    payload: { type: "token_count", rate_limits: { limit_id: "codex",
      secondary: { used_percent: 25, window_minutes: 10080, resets_at: reset } } },
  }) + "\n");
  await writeFile(join(kimi, "wire.jsonl"), JSON.stringify({
    type: "usage.record", time: now - 1000, model: "kimi-k2.5", usage: { inputOther: 88, output: 12 },
  }) + "\n");
  const env = {
    HOME: home, PATH: process.env.PATH, CLAUDE_CONFIG_DIR: join(home, ".claude"),
    USAGE_HUB_CODEX_BIN: binary, USAGE_HUB_CLAUDE_BIN: binary,
    USAGE_HUB_GROK_BIN: binary, USAGE_HUB_AGY_BIN: binary, KIMI_CODE_API_KEY: "test-only",
    USAGE_HUB_CLAUDE_QUOTA_FILE: join(home, "claude.json"),
    USAGE_HUB_KIMI_QUOTA_FILE: join(home, "kimi.json"),
    USAGE_HUB_ANTIGRAVITY_QUOTA_FILE: join(home, "agy.json"),
  };
  await writeFile(env.USAGE_HUB_CLAUDE_QUOTA_FILE, JSON.stringify({ capturedAt,
    rateLimits: { seven_day: { used_percentage: 0, resets_at: reset } },
  }));
  await writeFile(env.USAGE_HUB_KIMI_QUOTA_FILE, JSON.stringify({ capturedAt,
    report: { usage: { used: 20, limit: 100 } },
  }));
  await writeFile(env.USAGE_HUB_ANTIGRAVITY_QUOTA_FILE, JSON.stringify({ capturedAt,
    report: "Gemini Models\tWeekly Limit Remaining\t94%\t",
  }));
  const cards = await collectLocalProviders(env, { now, force: true, quiet: true });
  assert.deepEqual(cards.map(c => [c.id, c.windows[0]?.usedPercent]), [
    ["codex", 25], ["claude", 0], ["kimi", 20], ["grok", 35], ["antigravity", 6],
  ]);
  assert.ok(cards.every(c => c.updatedAt === capturedAt));
  assert.equal(cards.find(c => c.id === "kimi").tokenEstimates.find(e => e.periodId === "rolling_7d").totalTokens, 100);
  assert.equal(fetch.mock.callCount(), 0);
  await assert.rejects(readFile(marker), { code: "ENOENT" });
});

test("extra Kimi keys never inherit the main profile, and local changes bypass query backoff", async t => {
  const home = await folder(t);
  const now = Date.now();
  const session = join(home, ".kimi-code/sessions/chat");
  await mkdir(session, { recursive: true });
  await writeFile(join(home, ".kimi-code/device_id"), "primary-device");
  await writeFile(join(session, "wire.jsonl"), JSON.stringify({
    type: "usage.record", time: now - 1000, model: "kimi-k2.5", usage: { inputOther: 88, output: 12 },
  }) + "\n");
  const env = { HOME: home, USAGE_HUB_PROVIDERS: "kimi", KIMI_CODE_API_KEY: "primary" };
  const file = join(home, "extra.json");
  const desktop = { sources: { kimi: { accounts: [
    { key: "work", values: { KIMI_CODE_API_KEY: "secondary", USAGE_HUB_KIMI_QUOTA_FILE: file } },
  ] } } };
  const save = (age, used) => writeFile(file, JSON.stringify({
    capturedAt: new Date(now - age).toISOString(), report: { usage: { used, limit: 100 } },
  }));
  await save(11 * 60_000, 20);
  const requests = [];
  t.mock.method(globalThis, "fetch", async (_, options) => {
    const headers = new Headers(options.headers);
    const key = headers.get("authorization");
    requests.push([key, headers.has("x-msh-device-id")]);
    return key === "Bearer secondary" ? new Response("{}", { status: 429 })
      : Response.json({ usage: { used: 10, limit: 100 } });
  });
  const collect = () => collectLocalProviders(env, { now, desktop, force: true, quiet: true });
  const [primary, stale] = await collect();
  assert.equal(primary.windows[0].usedPercent, 10);
  assert.ok(primary.tokenEstimates.length);
  assert.equal(stale.id, "kimi--work");
  assert.equal(stale.windows[0].usedPercent, 20);
  assert.deepEqual(stale.tokenEstimates, []);
  assert.match(stale.message, /last local snapshot/);
  await collect();
  await save(5000, 35);
  assert.equal((await collect())[1].windows[0].usedPercent, 35);
  // Neither key passes for the CLI on this computer.
  assert.deepEqual(requests.sort(), [["Bearer primary", false], ["Bearer secondary", false]]);
});

test("turning a source off during the local read cancels its pending fallback", async t => {
  const home = await folder(t);
  const env = { HOME: home, USAGE_HUB_PROVIDERS: "kimi", KIMI_CODE_API_KEY: "synthetic" };
  const active = t.mock.method(providerAdapters.find(a => a.id === "kimi"), "collect", forbidden);
  const pending = collectLocalProviders(env, { force: true, quiet: true });
  const disabled = collectLocalProviders(env, { desktop: { sources: { kimi: { mode: "off" } } }, quiet: true });
  assert.deepEqual(await Promise.all([pending, disabled]), [[], []]);
  assert.equal(active.mock.callCount(), 0);
});
