import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { _clearCliLogParserCache } from "../collector/cli-log-parsers.mjs";
import { DISCOVERED } from "../collector/shared.mjs";
import { createMonthReader } from "../collector/league/month.mjs";
import { scan } from "../collector/league/route.mjs";
import { collectLocalProviders, isCollected, shownLocalProviders } from "../collector/providers/index.mjs";
import { collectDetectedOpenCodeGo, collectOpenCodeGoUsage, collectOpenCodeGoWithKey } from "../collector/providers/opencode-go.mjs";
import { describeSources } from "../collector/source-inventory.mjs";
import { computePaybackSummary, toLocalCalendarDate } from "../collector/subscriptions.mjs";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const KEY = { OPENCODE_GO_API_KEY: "synthetic-key" };
const LIMITS = {
  weekly: { status: "ok", percent: 35, resetsAt: new Date(Date.now() + 2 * DAY).toISOString() },
  monthly: { status: "ok", percent: 60, resetsAt: new Date(Date.now() + 20 * DAY).toISOString() },
};

// `replies` are [providerID, input tokens, age in ms, model].
async function fixture(t, replies, answer = () => Response.json({ usage: LIMITS })) {
  _clearCliLogParserCache();
  const HOME = await mkdtemp(join(tmpdir(), "burnrings-go-"));
  t.after(() => rm(HOME, { recursive: true, force: true }));
  const dir = join(HOME, ".local", "share", "opencode");
  await mkdir(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, "opencode.db"));
  t.after(() => db.close());
  db.exec("CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, data TEXT)");
  let count = 0;
  function reply(providerID, input, age = MINUTE, id = "kimi-k3.1-pro") {
    const created = Date.now() - age;
    db.prepare("INSERT INTO session_message VALUES (?, ?, 'assistant', ?)").run(`m${++count}`, "s1", JSON.stringify({
      model: { id, providerID }, tokens: { input, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created, completed: created + 1000 }, cost: 0,
    }));
  }
  for (const entry of replies) reply(...entry);
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  let asked = 0;
  globalThis.fetch = async () => { asked += 1; return answer(); };
  // A round with every source off forgets the previous test's readings.
  await collectLocalProviders({ PATH: process.env.PATH, USAGE_HUB_PROVIDERS: "relay" }, { quiet: true });
  const env = { HOME, PATH: process.env.PATH, USAGE_HUB_DISABLE_PROVIDERS: "codex,claude,kimi,antigravity,grok", ...KEY };
  const read = async (desktop = {}, options = {}) => {
    const cards = await collectLocalProviders(env, { quiet: true, desktop, ...options });
    return Object.assign(Object.fromEntries(cards.map((card) => [card.id, card])), { all: cards });
  };
  return { env, read, reply, asked: () => asked };
}

const total = (card, period = "rolling_7d") =>
  card?.tokenEstimates?.find(({ periodId }) => periodId === period)?.totalTokens ?? 0;
const setting = (id, value) => ({ sources: { [id]: value } });
const mixed = [["opencode-go", 800], ["zai-coding-plan", 150], ["openrouter", 50], ["opencode-go", 4000, 6 * DAY]];

test("tokens the Go plan paid for are on its card, beside its limits, and the rest on OpenCode's", async (t) => {
  const { env, read } = await fixture(t, mixed);
  const cards = await read();
  assert.deepEqual(cards["opencode-go"].windows.map(({ id }) => id), ["weekly", "monthly"]);
  assert.equal(total(cards["opencode-go"]), 4800);
  assert.equal(total(cards["opencode-local"]), 200);
  // The plan's week began five days ago; OpenCode has no week of its own.
  assert.equal(total(cards["opencode-go"], "weekly_cycle"), 800);
  assert.equal(cards["opencode-local"].tokenEstimates.some(({ periodId }) => periodId === "weekly_cycle"), false);
  assert.match(cards["opencode-go"].tokenEstimates[0].assumption, /Go plan paid for/);
  // BurnBoard compares tools, so OpenCode keeps all of it there.
  const board = await scan("opencode", env, Date.now(), true);
  assert.equal(board.rows.reduce((sum, row) => sum + row.total, 0), 5000);
});

test("an OpenCode card with nothing left on it is not shown until there is something", async (t) => {
  const { read, reply } = await fixture(t, [["opencode-go", 800]]);
  const cards = await read();
  assert.deepEqual(cards.all.map(({ id }) => id), ["opencode-go"]);
  assert.equal(total(cards["opencode-go"]), 800);
  reply("openrouter", 50);
  // Another setting reads it again before the refresh clock would.
  const later = await read(setting("opencode-local", { mode: "on" }));
  assert.equal(total(later["opencode-local"]), 50);
  assert.equal(total(later["opencode-go"]), 800);
});

test("no token is lost or counted twice when either source is switched", async (t) => {
  const { read, asked } = await fixture(t, mixed);
  const sum = (cards) => cards.all.reduce((tokens, card) => tokens + total(card), 0);
  assert.equal(sum(await read()), 5000);
  // Each change shows at once, not after the refresh interval.
  const goOff = await read(setting("opencode-go", { mode: "off" }));
  assert.deepEqual([goOff["opencode-go"], total(goOff["opencode-local"])], [undefined, 5000]);
  assert.equal(sum(await read()), 5000);
  // With account queries off, there is no Go card to put them on.
  const passive = await read({}, { passiveOnly: true });
  assert.deepEqual([passive["opencode-go"], total(passive["opencode-local"])], [undefined, 5000]);
  const unasked = await read(setting("opencode-go", { mode: "on", method: "passive" }));
  assert.equal(total(unasked["opencode-local"]), 5000);
  // A source that is off is not read for another card either.
  const openCodeOff = await read(setting("opencode-local", { mode: "off" }));
  assert.deepEqual([total(openCodeOff["opencode-go"]), openCodeOff["opencode-local"]], [0, undefined]);
  assert.equal(openCodeOff["opencode-go"].windows.length, 2);
  // Going back and forth costs no more than one query for each time the card returns.
  assert.ok(asked() <= 4, String(asked()));
});

test("a round still waiting for the limits can't bring back an older setting", async (t) => {
  for (const change of [
    setting("opencode-local", { mode: "off" }),
    { sources: { "opencode-go": { accounts: [{ key: "b2", values: { OPENCODE_GO_API_KEY: "another-key" } }] } } },
  ]) {
    let release;
    const limits = new Promise((resolve) => { release = resolve; });
    const { read } = await fixture(t, mixed, async () => { await limits; return Response.json({ usage: LIMITS }); });
    const rounds = [read(), read(change)];
    setTimeout(release, 50);
    await Promise.all(rounds);
    const tokens = (id) => total(shownLocalProviders().find((card) => card.id === id));
    assert.equal(tokens("opencode-go"), 0);
    assert.equal(tokens("opencode-local"), change.sources["opencode-local"] ? 0 : 5000);
  }
});

test("tokens leave the Go card at once, not when its limits have been read again", async (t) => {
  const twoKeys = { sources: { "opencode-go": { accounts: [{ key: "b2", values: { OPENCODE_GO_API_KEY: "another-key" } }] } } };
  for (const [change, all] of [[twoKeys, 5000], [setting("opencode-local", { mode: "off" }), 0]]) {
    let limits = null;
    const { read } = await fixture(t, mixed, async () => {
      if (!limits) return new Response(null, { status: 401 });
      await limits;
      return Response.json({ usage: LIMITS });
    });
    assert.equal(total((await read())["opencode-go"]), 4800);
    // A refresh asks a rejected key again.
    let release;
    limits = new Promise((resolve) => { release = resolve; });
    const seen = [];
    const look = () => seen.push(shownLocalProviders().reduce((tokens, card) => tokens + total(card), 0));
    const round = read(change, { force: true, onProgress: look });
    // Something else is published while the plan's query is still out.
    setTimeout(() => { look(); release(); }, 50);
    await round;
    assert.deepEqual([...new Set(seen)], [all]);
    assert.equal(shownLocalProviders().find(({ id }) => id === "opencode-go").windows.length, 2);
  }
});

test("with two Go keys the records don't say which one paid, so nothing is moved", async (t) => {
  const { read } = await fixture(t, mixed);
  const cards = await read(setting("opencode-go", { accounts: [{ key: "two", values: { OPENCODE_GO_API_KEY: "second-key" } }] }));
  assert.deepEqual(cards.all.map((card) => [card.id, total(card)]),
    [["opencode-go", 0], ["opencode-go--two", 0], ["opencode-local", 5000]]);
});

test("a rejected Go key takes away the limits, not the tokens", async (t) => {
  const { read } = await fixture(t, mixed, () => new Response(null, { status: 401 }));
  const cards = await read();
  assert.equal(cards["opencode-go"].state, "auth_error");
  assert.equal(total(cards["opencode-go"]), 4800);
  assert.equal(total(cards["opencode-local"]), 200);
});

test("a Go key that was only found and is refused takes no token away from OpenCode", async (t) => {
  for (const refuse of [
    () => new Response(null, { status: 401 }),
    // What OpenCode answers once the plan has ended.
    () => Response.json({ error: { type: "EntitlementError", message: "OpenCode Go subscription required." } }, { status: 403 }),
  ]) {
    for (const [replies, all] of [[mixed, 5000], [[["opencode-go", 800]], 800]]) {
      const { env } = await fixture(t, replies, refuse);
      const cards = await collectLocalProviders({ ...env, [DISCOVERED]: KEY }, { quiet: true, desktop: {} });
      assert.deepEqual(cards.map((card) => [card.id, card.state, total(card)]), [["opencode-local", "ready", all]]);
      assert.equal(cards[0].message, null);
    }
  }
});

test("OpenCode counts everything until the Go plan's card is there to take its part", async (t) => {
  for (const replies of [mixed, [["opencode-go", 5000]]]) {
    let release;
    const limits = new Promise((resolve) => { release = resolve; });
    const { read } = await fixture(t, replies, async () => { await limits; return Response.json({ usage: LIMITS }); });
    const seen = [];
    const look = () => seen.push(shownLocalProviders().reduce((tokens, card) => tokens + total(card), 0));
    const round = read({}, { onProgress: look });
    setTimeout(() => { look(); release(); }, 100);
    const cards = await round;
    assert.deepEqual([...new Set(seen)], [5000]);
    assert.ok(seen.length >= 3, "looked before and after the limits came");
    assert.equal(total(cards["opencode-go"]), replies === mixed ? 4800 : 5000);
  }
});

test("what the Go plan paid for counts towards the plan's price", async (t) => {
  const million = 1_000_000;
  const { env, read } = await fixture(t, [["opencode-go", 2 * million, MINUTE]]);
  const now = Date.now();
  const cards = (await read()).all;
  assert.deepEqual(cards.map(({ id }) => id), ["opencode-go"]);
  const calls = [];
  const readMonth = createMonthReader(async (source, sourceEnv, at, history, options) => {
    calls.push(source);
    return scan(source, sourceEnv, at, history, options);
  });
  const month = await readMonth(cards, {}, env, now);
  assert.deepEqual(Object.keys(month.usageByProviderUsd), ["opencode-go"]);
  assert.deepEqual(month.historyPoints.map(({ providerId, tokens }) => [providerId, tokens]), [["opencode-go", 2 * million]]);
  assert.deepEqual(calls, ["opencode", "opencode"]);
  await readMonth(cards, {}, env, now + 1000);
  assert.equal(calls.length, 2);
  const { byProvider } = computePaybackSummary({
    now, usageByProviderUsd: month.usageByProviderUsd,
    subscriptions: { version: 1, entries: [{
      id: "go", provider: "opencode-go", kind: "subscription", currency: "USD",
      periods: [{ startDate: toLocalCalendarDate(now).slice(0, 8) + "01", endDate: null, amountMinor: 1000, interval: "month", intervalCount: 1 }],
    }] },
  });
  assert.equal(byProvider["opencode-go"].paidUsd, 10);
  assert.ok(byProvider["opencode-go"].valueMultiple > 0);
});

test("other OpenCode use earlier in the month keeps its value while its card is away", async () => {
  const now = new Date(2026, 10, 18, 12).getTime();
  const row = (key, total) => ({ source: "opencode", date: "2026-11-02", key: key.repeat(32), model: "kimi-k3.1-pro", total, cache: 0, output: 0, write: 0 });
  const readMonth = createMonthReader(async (source, env, at, history, { only }) => ({
    version: 1, partial: false,
    rows: [["opencode-go", row("a", 1_000_000)], ["openrouter", row("b", 3_000_000)]]
      .filter(([providerHint]) => !only || only({ providerHint })).map(([, entry]) => entry),
  }));
  const { OPENCODE_GO_TOKENS } = await import("../collector/shared.mjs");
  const go = { id: "opencode-go", [OPENCODE_GO_TOKENS]: true, tokenEstimates: [] };
  const apart = (await readMonth([go], {}, {}, now)).usageByProviderUsd;
  assert.equal(apart.opencode, 3 * apart["opencode-go"]);
  // Without the Go card's share, all of it is OpenCode's, as before.
  const together = (await readMonth([{ id: "opencode-go" }, { id: "opencode-local" }], {}, {}, now)).usageByProviderUsd;
  assert.deepEqual(together, { opencode: apart.opencode + apart["opencode-go"] });
  assert.deepEqual((await readMonth([go], setting("opencode-local", { mode: "off" }), {}, now)).usageByProviderUsd, {});
});

// A stand-in for OpenCode 2, which answers with `reply` or runs `script`.
async function signedIn(t, replies = mixed) {
  const made = await fixture(t, replies);
  const { env } = made;
  delete env.OPENCODE_GO_API_KEY;
  const bin = join(env.HOME, ".opencode", "bin"), calls = join(env.HOME, "calls");
  await mkdir(bin, { recursive: true });
  await writeFile(calls, "");
  env.PATH = "/usr/bin:/bin";
  const answer = (reply, script = `console.log(${JSON.stringify(JSON.stringify(reply))});`) =>
    writeFile(join(bin, "opencode"), `#!${process.execPath}
require("node:fs").appendFileSync(${JSON.stringify(calls)}, process.argv.slice(2).join(" ") + " " + (process.env.OPENCODE_GO_API_KEY ?? "") + "\\n");
${script}
`, { mode: 0o755 });
  return { ...made, answer, asked: async () => (await readFile(calls, "utf8")).split("\n").filter(Boolean) };
}
const meter = (percent, days, limited = false) => ({ percent, limited, resetsAt: Date.now() + days * DAY });
const go = { rolling: meter(0, 0.1), weekly: meter(11, 2), monthly: meter(100, 20, true) };
const plan = { location: {}, data: { workspace: { id: "synthetic" }, go, budgets: [] } };

test("OpenCode's own sign-in is enough for the Go card, and its tokens follow", async (t) => {
  const { env, read, answer, asked } = await signedIn(t);
  await answer(plan);
  const first = await read();
  const card = first["opencode-go"];
  assert.deepEqual(card.windows.map(({ id, usedPercent }) => [id, usedPercent]), [["five_hour", 0], ["weekly", 11], ["monthly", 100]]);
  assert.equal(card.windows[1].resetsAt, new Date(go.weekly.resetsAt).toISOString());
  assert.match(card.message, /Limit reached: Monthly/);
  assert.equal(JSON.stringify(card).includes("synthetic"), false);
  // Nothing is counted twice in either round.
  assert.deepEqual([total(card), total(first["opencode-local"])], [0, 5000]);
  const second = await read();
  assert.deepEqual([total(second["opencode-go"]), total(second["opencode-local"])], [4800, 200]);
  assert.deepEqual(await asked(), ["api --standalone GET /api/experimental/usage/limits "]);
  assert.equal(isCollected("opencode-go", {}, env), true);
});

test("an OpenCode user without a Go plan gets no card and loses no tokens", async (t) => {
  for (const [name, reply, script, message] of [
    ["no plan", { data: { budgets: [] } }, undefined, /not signed in to an account with a Go plan/],
    ["signed out", { data: null }, undefined, /not signed in to an account with a Go plan/],
    ["an older version", null, 'console.error("HTTP 404 Not Found"); process.exitCode = 1;', /version cannot report/],
  ]) {
    const { env, read, answer, asked } = await signedIn(t);
    await answer(reply, script);
    for (const round of [1, 2]) {
      const cards = await read();
      assert.deepEqual([cards["opencode-go"], total(cards["opencode-local"])], [undefined, 5000], `${name}, round ${round}`);
    }
    // Not asked again for a while, unless the user switches the source on.
    await collectDetectedOpenCodeGo(env);
    assert.equal((await asked()).length, 1, name);
    const chosen = (await read(setting("opencode-go", { mode: "on" })))["opencode-go"];
    assert.equal(chosen.state, "needs_configuration", name);
    assert.match(chosen.message, message);
    await answer(plan);
    assert.equal((await collectDetectedOpenCodeGo(env, { now: Date.now() + 16 * MINUTE })).state, "ready", name);
  }
});

test("an outage is only reported for a Go plan that was seen before", async (t) => {
  const { env, answer } = await signedIn(t);
  const outage = [null, 'console.error("HTTP 503 Service Unavailable"); process.exitCode = 1;'];
  const hidden = (card) => Object.getOwnPropertySymbols(card).some(({ description }) => description === "emptyLocalReading");
  await answer(...outage);
  const unknown = await collectDetectedOpenCodeGo(env);
  assert.deepEqual([unknown.state, unknown.retryable, hidden(unknown)], ["error", true, true]);
  await answer(plan);
  assert.equal(hidden(await collectDetectedOpenCodeGo(env)), false);
  await answer(...outage);
  const known = await collectDetectedOpenCodeGo(env);
  assert.deepEqual([known.state, hidden(known)], ["error", false]);
});

test("OpenCode is not run when it is off, read from files alone, or a key was entered", async (t) => {
  const { env, read, answer, asked } = await signedIn(t);
  await answer(plan);
  for (const desktop of [setting("opencode-local", { mode: "off" }), setting("opencode-local", { mode: "on", method: "passive" }),
    setting("opencode-go", { mode: "off" })]) {
    assert.equal((await read(desktop))["opencode-go"], undefined);
    assert.equal(isCollected("opencode-go", desktop, env), false);
  }
  assert.equal((await read({}, { passiveOnly: true }))["opencode-go"], undefined);
  assert.equal((await collectOpenCodeGoUsage({ ...env, ...KEY })).source, "OpenCode Go usage endpoint");
  // A second account has no OpenCode sign-in of its own.
  const second = await read(setting("opencode-go", { mode: "off", accounts: [{ key: "b2", values: {} }] }));
  assert.notEqual(second["opencode-go--b2"]?.state, "ready");
  assert.deepEqual(await asked(), []);
});

const OLDER = [null, 'console.error("HTTP 404 Not Found"); process.exitCode = 1;'];
const OUTAGE = [null, 'console.error("HTTP 503 Service Unavailable"); process.exitCode = 1;'];
// The key OpenCode saved, as the collector's search hands it over.
const SAVED = { ...KEY, [DISCOVERED]: KEY };
const ENDPOINT = "OpenCode Go usage endpoint";

test("OpenCode is asked before the key it saved is sent anywhere", async (t) => {
  const made = await signedIn(t);
  const { env, answer, asked } = made;
  let sent = 0;
  globalThis.fetch = async () => { sent += 1; return Response.json({ usage: LIMITS }); };
  await answer(plan);
  for (const collect of [collectDetectedOpenCodeGo, collectOpenCodeGoUsage]) {
    assert.equal((await collect({ ...env, ...SAVED })).source, "OpenCode sign-in");
  }
  assert.deepEqual([sent, (await asked()).length], [0, 2]);
  // OpenCode is not given the key either.
  assert.ok((await asked()).every((line) => !line.includes(KEY.OPENCODE_GO_API_KEY)));
  // A key that was entered names the account, also where OpenCode saved the same one.
  assert.equal((await collectDetectedOpenCodeGo({ ...env, ...KEY })).source, ENDPOINT);
  assert.equal((await collectOpenCodeGoUsage({ ...env, ...KEY, [DISCOVERED]: {} })).source, ENDPOINT);
  assert.deepEqual([sent, (await asked()).length], [2, 2]);
});

test("the saved key is used where OpenCode can't report, which is not started for it on every round", async (t) => {
  for (const [name, ...reply] of [["an older version", ...OLDER], ["no plan", { data: { budgets: [] } }],
    ["signed out", { data: null }], ["an outage at the start", ...OUTAGE]]) {
    for (const collect of [collectDetectedOpenCodeGo, collectOpenCodeGoUsage]) {
      const { env, answer, asked } = await signedIn(t);
      const saved = { ...env, ...SAVED }, now = Date.now();
      await answer(...reply);
      for (const minute of [0, 5, 10]) {
        const card = await collect(saved, { now: now + minute * MINUTE });
        assert.deepEqual([card.state, card.source], ["ready", ENDPOINT], name);
      }
      assert.equal((await asked()).length, 1, name);
      await answer(plan);
      assert.equal((await collect(saved, { now: now + 16 * MINUTE })).source, "OpenCode sign-in", name);
    }
  }
});

test("a start without a network does not put the saved key before OpenCode", async (t) => {
  // That key can belong to another account.
  for (const collect of [collectDetectedOpenCodeGo, collectOpenCodeGoUsage]) {
    const { env, answer } = await signedIn(t);
    const saved = { ...env, ...SAVED }, now = Date.now();
    await answer(...OUTAGE);
    globalThis.fetch = async () => { throw new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } }); };
    assert.equal((await collect(saved, { now })).state, "error");
    let sent = 0;
    globalThis.fetch = async () => { sent += 1; return Response.json({ usage: LIMITS }); };
    await answer(plan);
    assert.equal((await collect(saved, { now: now + MINUTE })).source, "OpenCode sign-in");
    assert.equal(sent, 0);
  }
});

test("an outage of a plan OpenCode reported is not filled in from the saved key", async (t) => {
  // That key can belong to another account.
  const { env, answer } = await signedIn(t);
  const saved = { ...env, ...SAVED };
  await answer(plan);
  await collectDetectedOpenCodeGo(saved);
  await answer(...OUTAGE);
  const card = await collectDetectedOpenCodeGo(saved);
  assert.deepEqual([card.state, card.source], ["error", "OpenCode sign-in"]);
  await answer({ data: null });
  assert.equal((await collectDetectedOpenCodeGo(saved)).source, ENDPOINT);
});

test("a source switched on without a plan doesn't start OpenCode on every round, only on a refresh", async (t) => {
  const { env, answer, asked } = await signedIn(t);
  await answer(...OLDER);
  for (const minute of [0, 5, 10]) {
    const card = await collectOpenCodeGoUsage(env, { now: Date.now() + minute * MINUTE });
    assert.match(card.message, /version cannot report/);
  }
  assert.equal((await asked()).length, 1);
  await answer(plan);
  assert.equal((await collectOpenCodeGoUsage(env, { again: true })).state, "ready");

  // The same through a round of the collector, as the Refresh button makes it.
  const other = await signedIn(t);
  const on = setting("opencode-go", { mode: "on" });
  await other.answer({ data: null });
  assert.equal((await other.read(on))["opencode-go"].state, "needs_configuration");
  await other.answer(plan);
  assert.equal((await other.read(on, { force: true }))["opencode-go"].state, "ready");
});

test("a saved key that is refused is hidden with OpenCode installed too, and its tokens stay", async (t) => {
  const { env, answer, asked } = await signedIn(t);
  await answer({ data: { budgets: [] } });
  globalThis.fetch = async () => new Response(null, { status: 401 });
  const read = (desktop) => collectLocalProviders({ ...env, ...SAVED }, { quiet: true, desktop });
  assert.deepEqual((await read({})).map((card) => [card.id, card.state, total(card)]), [["opencode-local", "ready", 5000]]);
  assert.equal((await asked()).length, 1);
  // Whoever switched the source on is told, and not about a setting they never made.
  const chosen = (await read(setting("opencode-go", { mode: "on" }))).find(({ id }) => id === "opencode-go");
  assert.equal(chosen.state, "auth_error");
  assert.match(chosen.message, /key saved in OpenCode/);
  assert.doesNotMatch(chosen.message, /OPENCODE_GO_API_KEY/);
});

test("in the Mac app, where the key goes is a page and not a command", async () => {
  assert.match((await collectOpenCodeGoWithKey({})).message, /with: npx burnrings configure opencode-go$/);
  process.env.USAGE_HUB_DESKTOP = "1";
  try {
    assert.match((await collectOpenCodeGoWithKey({})).message, /under Sources in the Mac app\.$/);
  } finally {
    delete process.env.USAGE_HUB_DESKTOP;
  }
});

test("with OpenCode off or read from files alone, only the saved key is left to ask with", async (t) => {
  for (const change of [{ mode: "off" }, { mode: "on", method: "passive" }]) {
    const { env, answer, asked } = await signedIn(t);
    await answer(plan);
    globalThis.fetch = async () => Response.json({ usage: LIMITS });
    const read = async (from, go) => (await collectLocalProviders(from, { quiet: true,
      desktop: { sources: { "opencode-local": change, ...(go ? { "opencode-go": go } : {}) } } })).find(({ id }) => id === "opencode-go");
    assert.equal((await read({ ...env, ...SAVED })).source, ENDPOINT);
    // Switching the Go card on doesn't start a program that was switched off.
    assert.match((await read(env, { mode: "on" })).message, /Add your OpenCode Go key/);
    assert.deepEqual(await asked(), []);
  }
});

test("switching OpenCode off takes away at once what it reported", async (t) => {
  const { env, answer } = await signedIn(t);
  await answer(plan);
  globalThis.fetch = async () => Response.json({ usage: LIMITS });
  const go = async (desktop) => (await collectLocalProviders({ ...env, ...SAVED }, { quiet: true, desktop })).find(({ id }) => id === "opencode-go");
  assert.equal((await go({})).source, "OpenCode sign-in");
  assert.equal((await go(setting("opencode-local", { mode: "off" }))).source, ENDPOINT);
  assert.equal((await go({})).source, "OpenCode sign-in");
});

test("the saved key stays here when the source is switched off while OpenCode is still answering", async (t) => {
  const { env, answer, asked } = await signedIn(t);
  await answer(null, 'setTimeout(() => console.log(JSON.stringify({ data: null })), 400);');
  let sent = 0;
  globalThis.fetch = async () => { sent += 1; return Response.json({ usage: LIMITS }); };
  const read = (desktop) => collectLocalProviders({ ...env, ...SAVED }, { quiet: true, desktop });
  const round = read({});
  while (!(await asked()).length) await new Promise((resolve) => setTimeout(resolve, 20));
  await read(setting("opencode-go", { mode: "off" }));
  await round;
  assert.equal(sent, 0);
});

test("a retry that is due after the source was switched off sends nothing", async (t) => {
  const { env, answer } = await signedIn(t);
  await answer(null, 'console.log(JSON.stringify({ data: null }));');
  let sent = 0;
  let failed;
  const first = new Promise((resolve) => { failed = resolve; });
  globalThis.fetch = async () => { sent += 1; failed(); return new Response("", { status: 503 }); };
  const read = (desktop) => collectLocalProviders({ ...env, ...SAVED }, { quiet: true, desktop });
  const round = read({});
  await first;
  await read(setting("opencode-go", { mode: "off" }));
  await round;
  assert.equal(sent, 1);
});

test("without automatic discovery OpenCode is neither looked for nor started", async (t) => {
  const { env, read, answer, asked } = await signedIn(t);
  await answer(plan);
  env.USAGE_HUB_AUTO_DISCOVERY = "0";
  const cards = await read();
  assert.deepEqual([cards["opencode-go"], total(cards["opencode-local"])], [undefined, 5000]);
  assert.equal(isCollected("opencode-go", {}, env), false);
  assert.match((await read(setting("opencode-go", { mode: "on" })))["opencode-go"].message, /Add your OpenCode Go key/);
  const program = [];
  await describeSources({}, env, { ask: async (path) => { program.push(path); return "2.7.0"; }, updates: async () => null });
  assert.deepEqual([await asked(), program], [[], []]);
  // What was set by hand still counts.
  assert.equal((await collectOpenCodeGoUsage({ ...env, ...KEY })).source, ENDPOINT);
});

test("a reading gives OpenCode nothing to update, install or start", async (t) => {
  const { env, answer } = await signedIn(t);
  const seen = join(env.HOME, "seen");
  await answer(null, `
const fs = require("node:fs"), folder = process.env.OPENCODE_CONFIG_DIR;
fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ folder, files: fs.readdirSync(folder),
  set: Object.entries(process.env).filter(([name]) => name.startsWith("OPENCODE_DISABLE_")) }));
fs.writeFileSync(folder + "/left-behind", "");
console.log(${JSON.stringify(JSON.stringify(plan))});`);
  // The user's own choices on this are not handed on.
  const card = await collectOpenCodeGoUsage({ ...env, OPENCODE_DISABLE_AUTOUPDATE: "0", OPENCODE_CONFIG_DIR: "/mine" });
  assert.equal(card.state, "ready");
  const { folder, files, set } = JSON.parse(await readFile(seen, "utf8"));
  assert.deepEqual(Object.fromEntries(set), {
    OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_DISABLE_PROJECT_CONFIG: "1",
  });
  // An empty folder in place of the settings that name plugins and MCP servers.
  assert.deepEqual(files, []);
  await assert.rejects(stat(folder), { code: "ENOENT" });
});
