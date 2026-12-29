import assert from "node:assert/strict";
import child from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import files from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import { join } from "node:path";
import test, { after, beforeEach } from "node:test";

// The history writer and policy reader capture HOME at import time.
const home = await files.mkdtemp(join(await files.realpath(os.tmpdir()), "codex-accounts-"));
const env = { HOME: home, USERPROFILE: home, USAGE_HUB_DESKTOP: "1",
  USAGE_HUB_CODEX_BIN: join(home, "no-cli") };
const original = process.env;
const previousHome = original.HOME;
process.env.HOME = home; // os.homedir() reads the native environment.
process.env = { ...env, NODE_TEST_CONTEXT: original.NODE_TEST_CONTEXT };
after(async () => {
  process.env = original;
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  await files.rm(home, { recursive: true, force: true });
});
assert.equal(os.homedir(), home);
const { collectLocalProviders, shownLocalProviders } = await import("../collector/providers/index.mjs");
const { canPublish } = await import("../collector/account-cards.mjs");
const { createMonthReader } = await import("../collector/league/month.mjs");
const { runLeagueHistoryCheckpoint, readPrimaryHistoryRows } = await import("../collector/league/history.mjs");
const { scan, serveLeague } = await import("../collector/league/route.mjs");

const main = join(home, ".codex");
const work = join(home, ".codex-work");
const second = join(main, "profiles", "second");
const now = Date.now();
const session = (root, name) => join(root, "sessions", "rollout-private-" + name + ".jsonl");

async function profile(root, marker, used) {
  await files.mkdir(join(root, "sessions"), { recursive: true });
  await files.writeFile(join(root, marker), marker === "auth.json"
    ? '{"tokens":{"access_token":"private-login"}}' : 'model = "private-model"');
  const usage = { input_tokens: used * 9, output_tokens: used, total_tokens: used * 10 };
  // Only the default profile has a fresh event. A hybrid query for either
  // extra login would fall through to the configured executable.
  const timestamp = new Date(now - (root === main ? 1000 : 1200000)).toISOString();
  await files.writeFile(session(root, used), JSON.stringify({
    timestamp, type: "event_msg", payload: {
      type: "token_count", info: { total_token_usage: usage, last_token_usage: usage },
      rate_limits: { limit_id: "codex", secondary: {
        window_minutes: 10080, used_percent: used, resets_at: Math.floor(now / 1000) + 86400,
      } },
    },
  }) + "\n");
}

beforeEach(async t => {
  for (const name of await files.readdir(home))
    await files.rm(join(home, name), { recursive: true, force: true });
  await profile(main, "auth.json", 11);
  await profile(work, "auth.json", 22);
  await profile(second, "config.toml", 33);

  const denied = [];
  function reject(action) {
    denied.push(action);
    throw Error("Unexpected " + action);
  }
  t.mock.method(globalThis, "fetch", () => reject("network"));
  t.mock.method(os, "hostname", () => "test-device");
  for (const method of ["spawn", "exec", "execFile", "spawnSync", "execSync", "execFileSync"])
    t.mock.method(child, method, () => reject(method));
  // File existence is evidence. Discovery and passive scans must never
  // open credential files or parse the contents of a CLI profile.
  for (const [module, methods] of [[fs, ["openSync", "readFileSync", "createReadStream"]], [files, ["readFile", "open"]]]) {
    for (const method of methods) {
      const real = module[method];
      t.mock.method(module, method, function (path, ...args) {
        if (/(?:auth\.json|config\.toml)$/.test(String(path))) return reject("profile read");
        if (String(path).endsWith("rollout-private-44.jsonl")) return reject("linked log read");
        return real.call(this, path, ...args);
      });
    }
  }
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    assert.deepEqual(denied, []);
  });
});

function cards(codex = {}, overrides = {}, limitProviders = ["codex"]) {
  return collectLocalProviders({ ...env, ...overrides }, {
    now, force: true, quiet: true, desktop: { sources: { codex } }, limitProviders,
  });
}

const usage = list => list.map(card => card.windows[0]?.usedPercent).sort((a, b) => a - b);
function privateFieldsExcluded(value) {
  const text = JSON.stringify(value);
  assert.ok(!text.includes(home));
  assert.doesNotMatch(text, /\.codex|\bwork\b|\bsecond\b|private-|auth\.json|config\.toml/i);
}

test("one device discovers three independent Codex quotas from local events without opening a login", async () => {
  const list = await cards();
  assert.deepEqual(usage(list), [11, 22, 33]);
  assert.equal(new Set(list.map(card => card.id)).size, 3);
  assert.equal(list.find(card => card.id === "codex").windows[0].usedPercent, 11);
  privateFieldsExcluded(list);
  for (const card of list) {
    assert.equal(card.state, "ready");
    assert.equal(card.sourceKind, "session_logs");
    const week = card.tokenEstimates.find(entry => ["weekly_cycle", "rolling_7d"].includes(entry.periodId));
    assert.equal(week.totalTokens, card.windows[0].usedPercent * 10);
    if (card.id !== "codex") assert.equal(canPublish(card), false);
  }
});

test("a configured profile owns its card and a removed folder retires only its discovered card", async () => {
  const codex = { accounts: [{ key: "p1", alias: "Configured", method: "passive",
    values: { CODEX_HOME: work } }] };
  const list = await cards(codex);
  assert.deepEqual(usage(list), [11, 22, 33]);
  assert.equal(list.find(card => card.id === "codex--p1").windows[0].usedPercent, 22);
  const id = list.find(card => card.windows[0].usedPercent === 33).id;
  await files.rename(second, join(home, "moved"));
  assert.deepEqual(usage(await cards(codex)), [11, 22]);
  assert.ok(!shownLocalProviders().some(card => card.id === id));
  await files.rename(join(home, "moved"), second);
  assert.equal((await cards(codex)).find(card => card.id === id)?.windows[0].usedPercent, 33);
});

test("a disabled or excluded Codex adapter cannot leave discovered profiles on screen", async () => {
  assert.equal((await cards()).length, 3);
  assert.deepEqual(usage(await cards({}, { USAGE_HUB_CODEX_DISCOVER_PROFILES: "off" })), [11]);
  assert.deepEqual(await cards({ mode: "off" }), []);
  assert.deepEqual(await cards({}, { USAGE_HUB_DISABLE_PROVIDERS: "codex" }), []);
  assert.deepEqual(await cards({}, {}, []), []);
  assert.deepEqual(shownLocalProviders(), []);
});

test("selecting a dedicated CODEX_HOME keeps collection inside that profile", async () => {
  const passive = { method: "passive" };
  assert.deepEqual(usage(await cards(passive, { CODEX_HOME: work })), [22]);
  assert.deepEqual(usage(await cards({ ...passive, mode: "on", values: { CODEX_HOME: second } })), [33]);
});

async function board(path) {
  const url = new URL("http://127.0.0.1:4317/league/" + path);
  const headers = { origin: url.origin, "x-league-local": "scan", "x-league-retain": "local",
    "x-league-sources": "codex", "x-league-history": "all" };
  if (path === "scan/codex") headers["x-league-batch"] = randomUUID();
  const req = { method: "POST", headers, socket: { remoteAddress: "127.0.0.1" } };
  const res = { setHeader() {}, writeHead(code) { this.code = code; }, end(body) { this.body = JSON.parse(body); } };
  await serveLeague(req, res, url);
  assert.equal(res.code, 200);
  privateFieldsExcluded(res.body);
  return res.body;
}
const totals = report => report.rows.map(row => row.total).sort((a, b) => a - b);

test("discovered profiles ignore nested directory and file links on both surfaces", async () => {
  const outside = join(home, "unrelated");
  await profile(outside, "auth.json", 44);
  await files.symlink(join(outside, "sessions"), join(second, "sessions", "linked"), "dir");
  await files.symlink(session(outside, 44), session(work, 44));
  assert.deepEqual(usage(await cards()), [11, 22, 33]);
  assert.deepEqual(totals(await board("scan/codex")), [110, 220, 330]);
});

test("BurnBoard retains all discovered profiles once, deduplicates mirrors and drops moved roots", async () => {
  await files.copyFile(session(main, 11), session(work, 11));
  const visible = await cards();
  assert.deepEqual(usage(visible), [11, 22, 33]);
  assert.deepEqual(visible.map(card => card.tokenEstimates.find(item =>
    ["weekly_cycle", "rolling_7d"].includes(item.periodId)).totalTokens).sort(), [110, 220, 330]);
  const report = await board("scan/codex");
  assert.deepEqual(totals(report), [110, 220, 330]);
  const preview = await board("preview");
  assert.ok(preview.savedAt);
  assert.ok(preview.rows.every(row => !("key" in row)));
  assert.deepEqual(totals(preview), totals(report));
  await files.rename(work, join(home, "moved"));
  const changed = await board("preview");
  assert.equal(changed.savedAt, undefined);
  assert.deepEqual(totals(changed), [110, 330]);
  assert.deepEqual(totals(await board("scan/codex")), [110, 330]);
});

test("a newer opt-out wins even if a previous discovery has not finished", async () => {
  assert.equal((await cards()).length, 3);
  const pending = cards();
  await cards({ mode: "off" });
  assert.deepEqual(await pending, []);
  assert.deepEqual(shownLocalProviders(), []);
});

test("a profile with no counters does not add a phantom sign-in error", async () => {
  await files.writeFile(session(work, 22), "");
  assert.deepEqual(usage(await cards()), [11, 33]);
});

test("the local month and daily checkpoints cover extra profiles, cloud history stays primary", async () => {
  const visited = [];
  const readMonth = createMonthReader((source, account, ...rest) => {
    visited.push(account.CODEX_HOME ?? main);
    return scan(source, account, ...rest);
  });
  const list = await cards();
  await readMonth(list, {}, env, now);
  await readMonth(list, {}, env, now);
  assert.deepEqual(visited.sort(), [main, work, second].sort());
  const local = { ...env, USAGE_HUB_PROVIDERS: "codex" };
  const checked = await runLeagueHistoryCheckpoint({ scan, env: local, now });
  assert.deepEqual(checked.errors, []);
  assert.equal(checked.checkpointed.length, 3);
  const primary = await readPrimaryHistoryRows(local);
  assert.deepEqual(primary.map(row => row.total), [110]);
  const disabled = { ...local, USAGE_HUB_CODEX_LOG_ESTIMATE: "off" };
  assert.deepEqual(await readPrimaryHistoryRows(disabled), []);
});

test("a profile with only copies of earlier rollouts cannot impersonate another account", async () => {
  await files.unlink(session(work, 22));
  await files.copyFile(session(main, 11), session(work, 11));
  assert.deepEqual(usage(await cards()), [11, 33]);
  assert.deepEqual(usage(await cards()), [11, 33]);
  await profile(work, "auth.json", 22);
  assert.deepEqual(usage(await cards()), [11, 22, 33]);
});
