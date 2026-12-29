import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  accountEnvironment, accountOwner, accountSettings, asAccountCard, defaultAlias, extraAccounts, splitAccountId, withAccount,
} from "../collector/accounts.mjs";
import { canPublish, publishedName } from "../collector/account-cards.mjs";
import { sourceConfiguration } from "../collector/desktop-preferences.mjs";
import { collectByMethod } from "../collector/collection-method.mjs";
import { withGauges } from "../collector/gauge.mjs";
import { collectLocalProviders } from "../collector/providers/index.mjs";

const desktop = {
  sources: {
    grok: {
      mode: "auto",
      alias: "Home",
      accounts: [
        { key: "k3f9", alias: "Work", values: { GROK_HOME: "/Users/me/.grok-work" } },
        { key: "k3f9", alias: "Repeated key", values: { GROK_HOME: "/Users/me/.grok-2" } },
        { key: "TooLong1", alias: "Bad key", values: { GROK_HOME: "/Users/me/.grok-3" } },
        { key: "local", alias: "Reserved", values: { GROK_HOME: "/Users/me/.grok-4" } },
        { key: "r1", alias: "Laptop", from: "remote", values: { GROK_HOME: "/Users/me/.grok-laptop" } },
        { key: "n0", alias: "No folder of its own", values: { USAGE_HUB_GROK_BIN: "/usr/local/bin/grok" } },
      ],
    },
    claude: {
      values: { USAGE_HUB_CLAUDE_BIN: "/usr/local/bin/claude", CLAUDE_CONFIG_DIR: "/Users/me/.claude-main" },
      accounts: [
        { key: "c2", alias: "Work", values: { USAGE_HUB_CLAUDE_SIGNIN_DIR: "/Users/me/.claude-work" } },
        { key: "c3", alias: "Side", values: { CLAUDE_CONFIG_DIR: "/Users/me/.claude-side" } },
      ],
    },
  },
};

test("only well-formed local accounts with a fresh short key are read", () => {
  assert.deepEqual(extraAccounts("grok", desktop).map(a => [a.key, a.alias]), [["k3f9", "Work"]]);
  assert.deepEqual(extraAccounts("codex", desktop), []);
  assert.equal(defaultAlias("grok", desktop), "Home");
});

test("Fable follows Claude's accounts", () => {
  assert.deepEqual(extraAccounts("claude-fable", desktop).map(a => [a.key, a.number]), [["c2", 2], ["c3", 3]]);
});

test("an extra account never borrows the default account's sign-in, files or key", () => {
  const [account] = extraAccounts("claude", desktop);
  const base = { PATH: "/usr/bin", USAGE_HUB_CLAUDE_BIN: "/opt/claude", USAGE_HUB_CLAUDE_SIGNIN_DIR: "/Users/me/.claude-profile",
    USAGE_HUB_CLAUDE_QUOTA_FILE: "/Users/me/status.json", CLAUDE_CONFIG_DIR: "/Users/me/.claude-main" };
  const { mode, env } = sourceConfiguration("claude", accountSettings("claude", account, desktop), accountEnvironment("claude", base, account));
  assert.equal(mode, "on");
  assert.equal(env.USAGE_HUB_CLAUDE_SIGNIN_DIR, "/Users/me/.claude-work");
  // The executable is shared; the default account's files are not.
  assert.equal(env.USAGE_HUB_CLAUDE_BIN, "/usr/local/bin/claude");
  assert.equal(env.USAGE_HUB_CLAUDE_QUOTA_FILE, undefined);
});

test("one Claude folder stands for the account's sign-in and its logs alike", () => {
  const base = { CLAUDE_CONFIG_DIR: "/Users/me/.claude-main", USAGE_HUB_CLAUDE_SIGNIN_DIR: "/Users/me/.claude-profile" };
  const folders = ["/Users/me/.claude-work", "/Users/me/.claude-side"];
  for (const id of ["claude", "claude-fable"]) {
    extraAccounts(id, desktop).forEach((account, index) => {
      const { env } = sourceConfiguration(id, accountSettings(id, account, desktop), accountEnvironment(id, base, account));
      assert.equal(env.CLAUDE_CONFIG_DIR, folders[index]);
      assert.equal(env.USAGE_HUB_CLAUDE_SIGNIN_DIR, folders[index]);
    });
  }
});

test("account cards get stable ids that fit the hosted dashboard", () => {
  const card = asAccountCard({ id: "github-copilot", name: "GitHub Copilot" }, { key: "abcd", number: 2, alias: "Work" });
  assert.equal(card.id, "github-copilot--abcd");
  assert.ok(card.id.length <= 20);
  assert.deepEqual(splitAccountId(card.id), { base: "github-copilot", key: "abcd" });
  assert.deepEqual(splitAccountId("grok"), { base: "grok", key: null });
});

test("an account without an alias is told apart by its number", () => {
  const named = asAccountCard({ id: "grok", name: "Grok Build" }, { key: "k3f9", number: 2, alias: "Work" });
  assert.equal(named.name, "Grok Build · Work");
  assert.equal(named.accountAlias, "Work");
  const unnamed = asAccountCard({ id: "grok", name: "Grok Build" }, { key: "k3f9", number: 2, alias: "" });
  assert.equal(unnamed.name, "Grok Build #2");
  assert.equal(unnamed.accountAlias, undefined);
  for (const card of [named, unnamed]) {
    assert.equal(card.sourceName, "Grok Build");
    assert.equal(card.accountNumber, 2);
  }
});

test("the default account is published under the source's plain name", () => {
  const grok = { id: "grok", name: "Grok Build", sourceKind: "cli" };
  assert.equal(publishedName(grok), "Grok Build");
  assert.equal(publishedName(withAccount(grok, 1, "Home")), "Grok Build");
  assert.equal(publishedName(asAccountCard(grok, { key: "k3f9", number: 2, publish: true })), "Grok Build #2");
});

test("extra accounts stay on this Mac unless set to publish", () => {
  const ready = { id: "grok", sourceKind: "cli" };
  assert.equal(canPublish(ready), true);
  assert.equal(canPublish(asAccountCard(ready, { key: "k3f9" })), false);
  assert.equal(canPublish(asAccountCard(ready, { key: "k3f9", publish: true })), true);
});

test("each account's Fable ring joins the card of the same account", () => {
  const resetsAt = new Date(Date.now() + 86_400_000).toISOString();
  const week = (usedPercent) => ({ id: "weekly", label: "Weekly", durationSeconds: 604_800, usedPercent, resetsAt });
  const cards = withGauges([
    { id: "claude", state: "ready", windows: [week(10)] },
    { id: "claude-fable", state: "ready", windows: [week(20)] },
    { id: "claude--c2", state: "ready", windows: [week(30)] },
    { id: "claude-fable--c2", state: "ready", windows: [week(40)] },
  ]);
  const byId = Object.fromEntries(cards.map(card => [card.id, card]));
  assert.equal(byId["claude-fable"].mergedInto, "claude");
  assert.equal(byId["claude-fable--c2"].mergedInto, "claude--c2");
  const rings = (id) => byId[id].gauge.pools.flatMap(pool => pool.rings.map(ring => ring.usedPercent));
  assert.deepEqual(rings("claude").sort(), [10, 20]);
  assert.deepEqual(rings("claude--c2").sort(), [30, 40]);
});

// The tests below run the whole way through, with stand-ins for the vendors'
// command lines, to see whose numbers end up on which card.
async function folder(t) {
  const dir = await mkdtemp(join(tmpdir(), "accounts-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function commandLine(dir, name, script) {
  const path = join(dir, name);
  await writeFile(path, `#!/bin/sh\n${script}\n`);
  await chmod(path, 0o755);
  return path;
}

test("every Claude account shows its own usage, whichever folder setting names it", async (t) => {
  const dir = await folder(t);
  for (const name of ["main", "work", "side"]) await mkdir(join(dir, name));
  const binary = await commandLine(dir, "claude", `read -r request
case "$CLAUDE_CONFIG_DIR" in */work) used=40;; */side) used=60;; *) used=10;; esac
echo '{"type":"control_response","response":{"request_id":"usage","subtype":"success","response":{"subscription_type":"max","rate_limits":{"seven_day":{"utilization":'$used'},"model_scoped":[{"display_name":"Fable","utilization":'$used'}]}}}}'`);
  const cards = await collectLocalProviders({ PATH: process.env.PATH, USAGE_HUB_PROVIDERS: "claude,claude-fable" }, {
    force: true,
    desktop: { sources: {
      claude: {
        mode: "on",
        values: { USAGE_HUB_CLAUDE_BIN: binary, CLAUDE_CONFIG_DIR: join(dir, "main") },
        accounts: [
          { key: "c2", values: { USAGE_HUB_CLAUDE_SIGNIN_DIR: join(dir, "work") } },
          { key: "c3", values: { CLAUDE_CONFIG_DIR: join(dir, "side") } },
        ],
      },
      "claude-fable": { mode: "on", values: { USAGE_HUB_CLAUDE_BIN: binary } },
    } },
  });
  assert.deepEqual(cards.map(card => [card.id, card.windows[0]?.usedPercent]), [
    ["claude", 10], ["claude--c2", 40], ["claude--c3", 60],
    ["claude-fable", 10], ["claude-fable--c2", 40], ["claude-fable--c3", 60],
  ]);
});

test("a Claude account without a Fable limit of its own has no Fable card", async (t) => {
  const dir = await folder(t);
  for (const name of ["main", "work"]) await mkdir(join(dir, name));
  const binary = await commandLine(dir, "claude", `read -r request
case "$CLAUDE_CONFIG_DIR" in */work) scoped='{"display_name":"Fable","utilization":40}';; *) scoped='';; esac
echo '{"type":"control_response","response":{"request_id":"usage","subtype":"success","response":{"subscription_type":"pro","rate_limits":{"seven_day":{"utilization":10},"model_scoped":['$scoped']}}}}'`);
  const cards = await collectLocalProviders({ PATH: process.env.PATH, USAGE_HUB_PROVIDERS: "claude,claude-fable" }, {
    force: true,
    desktop: { sources: {
      claude: {
        mode: "on",
        values: { USAGE_HUB_CLAUDE_BIN: binary, CLAUDE_CONFIG_DIR: join(dir, "main") },
        accounts: [{ key: "c2", values: { CLAUDE_CONFIG_DIR: join(dir, "work") } }],
      },
      "claude-fable": { mode: "on", values: { USAGE_HUB_CLAUDE_BIN: binary } },
    } },
  });
  // Nothing is wrong with the first account and nothing can be set up: a
  // "Needs setup" card for it would only be counted among the unavailable.
  assert.deepEqual(cards.map(card => [card.id, card.state]), [
    ["claude", "ready"], ["claude--c2", "ready"], ["claude-fable--c2", "ready"],
  ]);
});

test("an account known only by a file of readings is never queried", async (t) => {
  const dir = await folder(t);
  const reading = join(dir, "reading.json");
  await writeFile(reading, JSON.stringify({
    capturedAt: new Date().toISOString(),
    report: "Gemini Models\tWeekly Limit Remaining\t94%\t",
  }));
  const binary = await commandLine(dir, "agy", `printf 'Gemini Models\\tWeekly Limit Remaining\\t50%%\\t\\n'`);
  const cards = await collectLocalProviders({ PATH: process.env.PATH, USAGE_HUB_PROVIDERS: "antigravity" }, {
    force: true,
    desktop: { sources: { antigravity: {
      mode: "on",
      values: { USAGE_HUB_AGY_BIN: binary },
      accounts: [
        { key: "a2", values: { USAGE_HUB_ANTIGRAVITY_QUOTA_FILE: reading } },
        { key: "a3", method: "active", values: { USAGE_HUB_ANTIGRAVITY_QUOTA_FILE: join(dir, "missing.json") } },
      ],
    } } },
  });
  assert.deepEqual(cards.map(card => [card.id, card.state, card.windows[0]?.usedPercent]), [
    ["antigravity", "ready", 50], ["antigravity--a2", "ready", 6], ["antigravity--a3", "needs_configuration", undefined],
  ]);
});

test("Fable is left out for a Claude account that is not to be queried", async (t) => {
  const dir = await folder(t);
  const binary = await commandLine(dir, "claude", "exit 1");
  const cards = await collectLocalProviders({ PATH: process.env.PATH, USAGE_HUB_PROVIDERS: "none" }, {
    force: true,
    desktop: { sources: { claude: {
      values: { USAGE_HUB_CLAUDE_BIN: binary },
      accounts: [{ key: "c2", values: { USAGE_HUB_CLAUDE_QUOTA_FILE: join(dir, "status.json") } }],
    } } },
  });
  assert.deepEqual(cards.map(card => [card.id, card.state]), [["claude--c2", "needs_configuration"]]);
});

test("the Grok Bot cache is the default account's alone", async (t) => {
  const home = await folder(t);
  const cache = join(home, "Library/Application Support/Grok Bot/sand-client-persistence");
  await mkdir(cache, { recursive: true });
  const now = Date.now();
  await writeFile(join(cache, "onqw4zbomnwgszlooqxhg3djmnss4yldmnxxk3tufz2gk43ufz3wkzllnr4s25ltmftwkltdmfrwqzi.blob"),
    JSON.stringify({ value: { kind: "present", expiresAtMs: now + 60_000, reading: {
      readAtMs: now - 1000, usage: { percentUsed: 35, nextResetMs: now + 60_000, isTeamSeat: false },
    } } }));
  const previous = process.env.HOME;
  process.env.HOME = home;
  t.after(() => { process.env.HOME = previous; });
  const forbidden = () => assert.fail("active query was not allowed");
  const read = (extraAccount) => collectByMethod({ id: "grok", name: "Grok Build" }, "passive", {}, forbidden, now, extraAccount);
  assert.equal((await read(false))[0].windows[0].usedPercent, 35);
  assert.equal((await read(true))[0].state, "needs_configuration");
  const queried = [{ id: "grok", state: "ready" }];
  assert.equal(await collectByMethod({ id: "grok" }, "hybrid", {}, () => queried, now, true), queried);
});

test("a new token capacity shows on the next round, not when the source is next due", async (t) => {
  const fetched = t.mock.method(globalThis, "fetch", async () => new Response(
    JSON.stringify({ usage: { limit: 100, used: 25 } }),
    { headers: { "Content-Type": "application/json" } },
  ));
  const round = async (capacity) => {
    const [kimi] = await collectLocalProviders({
      USAGE_HUB_PROVIDERS: "kimi",
      KIMI_CODE_API_KEY: "synthetic-key",
      KIMI_CODE_HOME: "/nonexistent-kimi-home",
      USAGE_HUB_KIMI_WEEKLY_TOKEN_CAPACITY: capacity,
    }, { desktop: {} });
    return kimi.tokenUsage.totalTokens;
  };
  assert.equal(await round("1000"), 250);
  // The same settings a moment later: the vendor is not asked again.
  assert.equal(await round("1000"), 250);
  assert.equal(fetched.mock.callCount(), 1);
  assert.equal(await round("2000"), 500);
});

test("account helpers reject prototype keys, malformed split ids, and missing account values", () => {
  assert.equal(accountOwner("claude-fable"), "claude");
  assert.equal(accountOwner("constructor"), "constructor");
  assert.equal(accountOwner("toString"), "toString");
  assert.deepEqual(accountOwner({ toString: null }), { toString: null });
  assert.deepEqual(splitAccountId("claude--"), { base: "claude--", key: null });
  assert.deepEqual(splitAccountId("--c2"), { base: "--c2", key: null });
  assert.deepEqual(splitAccountId(null), { base: null, key: null });
  assert.equal(accountSettings("grok", {}, desktop).sources.grok.method, "passive");
  assert.equal(accountSettings(null, {}, desktop), desktop);
});

test("a dedicated Claude profile isolates inherited paths and keeps explicitly paired paths", () => {
  const base = {
    CLAUDE_CONFIG_DIR: "/main", USAGE_HUB_CLAUDE_SIGNIN_DIR: "/main-login",
    USAGE_HUB_CLAUDE_QUOTA_FILE: "/main-status.json",
  };
  const resolve = values => sourceConfiguration("claude", { sources: { claude: { mode: "on", values } } }, base).env;
  const work = resolve({ USAGE_HUB_CLAUDE_SIGNIN_DIR: "/work" });
  assert.equal(work.CLAUDE_CONFIG_DIR, "/work");
  assert.equal(work.USAGE_HUB_CLAUDE_QUOTA_FILE, undefined);
  const side = resolve({ CLAUDE_CONFIG_DIR: "/side" });
  assert.equal(side.USAGE_HUB_CLAUDE_SIGNIN_DIR, undefined);
  assert.equal(side.USAGE_HUB_CLAUDE_QUOTA_FILE, undefined);
  const paired = resolve({
    USAGE_HUB_CLAUDE_SIGNIN_DIR: "/work", CLAUDE_CONFIG_DIR: "/work-logs",
    USAGE_HUB_CLAUDE_QUOTA_FILE: "/work-status.json",
  });
  assert.equal(paired.CLAUDE_CONFIG_DIR, "/work-logs");
  assert.equal(paired.USAGE_HUB_CLAUDE_QUOTA_FILE, "/work-status.json");
  assert.equal(sourceConfiguration("claude", {}, { USAGE_HUB_CLAUDE_SIGNIN_DIR: "/work" }).env.CLAUDE_CONFIG_DIR, "/work");
  const fable = sourceConfiguration("claude-fable", { sources: { "claude-fable": { mode: "on" } } }, {});
  assert.equal(fable.env.USAGE_HUB_CLAUDE_OAUTH_USAGE, undefined);
  assert.equal(accountEnvironment("kimi", { KIMI_CODE_HOME: "/main" }, {}).KIMI_CODE_HOME, undefined);
});

test("a local Claude reading suppresses only that login's query, including Fable", async t => {
  const home = await folder(t);
  const work = join(home, "work");
  await mkdir(work);
  const marker = join(home, "profiles");
  const binary = await commandLine(home, "claude", `read -r request
echo "$CLAUDE_CONFIG_DIR" >> "${marker}"
echo '{"type":"control_response","response":{"request_id":"usage","subtype":"success","response":{"rate_limits":{"seven_day":{"utilization":40},"model_scoped":[{"display_name":"Other","utilization":99},{"display_name":"Fable","utilization":55}]}}}}'`);
  const now = Date.now();
  const quota = join(home, "personal.json");
  await writeFile(quota, JSON.stringify({
    capturedAt: new Date(now - 1000).toISOString(),
    rateLimits: { seven_day: { used_percentage: 17, resets_at: Math.floor(now / 1000) + 600 } },
  }));
  const env = {
    HOME: home, PATH: process.env.PATH, USAGE_HUB_CLAUDE_QUOTA_FILE: quota,
    CLAUDE_CONFIG_DIR: join(home, "personal"),
  };
  const desktop = { sources: {
    claude: {
      mode: "on", values: { USAGE_HUB_CLAUDE_BIN: binary },
      accounts: [{ key: "work", method: "hybrid", values: { USAGE_HUB_CLAUDE_SIGNIN_DIR: work } }],
    },
  } };
  const read = () => collectLocalProviders(env, { now, desktop, force: true, quiet: true });
  const cards = await read();
  assert.deepEqual(cards.map(card => [card.id, card.windows[0].usedPercent]), [
    ["claude", 17], ["claude--work", 40], ["claude-fable--work", 55],
  ]);
  assert.doesNotMatch(JSON.stringify(cards[1]), /Fable|Other/);
  desktop.sources["claude-fable"] = { mode: "off" };
  assert.deepEqual((await read()).map(card => card.id), ["claude", "claude--work"]);
  assert.equal(await readFile(marker, "utf8"), work + "\n");
});

test("log discovery honors a usage-only sign-in folder before inspecting the default profile", async t => {
  const home = await folder(t);
  const folderFor = name => join(home, name, "projects", "test");
  const now = Date.now();
  async function record(profile, count) {
    const path = folderFor(profile);
    await mkdir(path, { recursive: true });
    await writeFile(join(path, "chat.jsonl"), JSON.stringify({
      type: "assistant", sessionId: "chat", uuid: "test", timestamp: new Date(now - 500).toISOString(),
      message: { id: "msg", model: "claude-test-model", usage: { input_tokens: count, output_tokens: 1 } },
    }) + "\n");
  }
  await record(".claude", 99);
  const env = { HOME: home, USAGE_HUB_CLAUDE_SIGNIN_DIR: join(home, "work") };
  const read = () => collectLocalProviders(env, { now, quiet: true });
  assert.deepEqual(await read(), []);
  await record("work", 49);
  await writeFile(join(home, ".claude.json"), JSON.stringify({ oauthAccount: { planDisplayName: "Personal" } }));
  await writeFile(join(home, "work", ".claude.json"), JSON.stringify({ oauthAccount: { planDisplayName: "Team" } }));
  const [card] = await read();
  assert.equal(card.id, "claude");
  assert.equal(card.plan, "Team");
  const [passive] = await collectLocalProviders(env, { now, quiet: true, passiveOnly: true });
  assert.equal(passive.plan, null);
  assert.equal(card.tokenEstimates.find(e => e.periodId === "rolling_7d").totalTokens, 50);
});
