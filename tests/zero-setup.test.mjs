import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runDoctor } from "../bin/doctor.mjs";
import { readClaudeSavedUsage } from "../collector/claude-saved-usage.mjs";
import { collectLocalProviders } from "../collector/providers/index.mjs";
import { collectAntigravityUsage } from "../collector/providers/antigravity.mjs";
import { collectGrokUsage } from "../collector/providers/grok.mjs";
import { collectKimiUsage } from "../collector/providers/kimi.mjs";
import { findTools, wasDiscovered, withDiscovered } from "../collector/discovery.mjs";
import { describeSources } from "../collector/source-inventory.mjs";
import { signed } from "./signed.mjs";

const skip = process.platform === "win32";
const server = fileURLToPath(new URL("../collector/server.mjs", import.meta.url));
const vendors = new URL("./mock-vendors.mjs", import.meta.url).href;
const watcher = new URL("./watch-processes.mjs", import.meta.url).href;
const cli = fileURLToPath(new URL("../bin/cli.mjs", import.meta.url));
// None of this test may see a program that is really installed here.
const alone = { system: [] };
const PATH = "/usr/bin:/bin";
const SECRETS = {
  codex: "synthetic-codex-access", codexRefresh: "synthetic-codex-refresh",
  kimi: "synthetic-kimi-access", kimiRefresh: "synthetic-kimi-refresh",
  go: "synthetic-go-key", grok: "synthetic-grok-access", claude: "synthetic-claude-access",
};

async function home(t) {
  const folder = await mkdtemp(join(tmpdir(), "burnrings-first-run-"));
  // A collector may be saving there. If this failed, it would never be stopped.
  t.after(() => rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return folder;
}

async function put(path, content, mode = 0o600) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, typeof content === "string" ? content : JSON.stringify(content), { mode });
  return path;
}

const savedUsage = (now, extra = {}) => ({
  fetchedAtMs: now - 60_000, accountUuid: "synthetic-account",
  utilization: {
    five_hour: { utilization: 22, resets_at: new Date(now + 2 * 3600_000).toISOString() },
    seven_day: { utilization: 41, resets_at: new Date(now + 90 * 3600_000).toISOString() },
    limits: [{ kind: "weekly_scoped", percent: 63, resets_at: new Date(now + 90 * 3600_000).toISOString(),
      scope: { model: { display_name: "Fable" } } }],
  },
  ...extra,
});

// A Mac on which every tool was installed and signed in, before BurnRings.
// With a gate, agy answers only once that file is there. `openCode` is the shell
// script of an OpenCode program; without it there is only its saved key.
async function furnished(HOME, { gate = null, openCode = null } = {}) {
  const now = Date.now();
  const calls = join(HOME, "calls");
  await put(join(HOME, ".claude.json"), {
    oauthAccount: { accountUuid: "synthetic-account" }, cachedUsageUtilization: savedUsage(now),
  });
  await put(join(HOME, ".claude/.credentials.json"), { claudeAiOauth: { accessToken: SECRETS.claude, expiresAt: now + 3600_000 } });
  // Must stay untouched: asking it can renew the user's sign-in.
  await put(join(HOME, ".local/bin/claude"), `#!/bin/sh\necho "claude $*" >> "${calls}"\n`, 0o755);
  await put(join(HOME, ".codex/auth.json"), { tokens: { access_token: SECRETS.codex, refresh_token: SECRETS.codexRefresh, account_id: "synthetic" } });
  await put(join(HOME, ".kimi-code/credentials/kimi-code.json"),
    { access_token: SECRETS.kimi, refresh_token: SECRETS.kimiRefresh, expires_at: now / 1000 + 3600 });
  await put(join(HOME, ".local/share/opencode/auth.json"), { "opencode-go": { type: "api", key: SECRETS.go } });
  if (openCode) await put(join(HOME, ".opencode/bin/opencode"), `#!/bin/sh
echo "opencode $*" >> "${calls}"
env >> "${calls}.env"
[ "$1" = api ] || { echo "opencode v2.7.0"; exit; }
${openCode}
`, 0o755);
  await put(join(HOME, ".gemini/antigravity-cli/settings.json"), {});
  await put(join(HOME, ".local/bin/agy"), `#!/bin/sh
echo "agy $*" >> "${calls}"
env >> "${calls}.env"
${gate ? `while [ ! -e "${gate}" ]; do sleep 0.1; done` : ""}
printf 'Gemini Models\\tWeekly Limit Remaining\\t60%%\\t${new Date(now + 50 * 3600_000).toISOString()}\\n'
`, 0o755);
  await put(join(HOME, ".grok/auth.json"), { token: SECRETS.grok });
  await put(join(HOME, ".grok/bin/grok"), `#!/bin/sh
echo "grok $*" >> "${calls}"
env >> "${calls}.env"
read line; echo '{"id":1,"result":{}}'
read line; echo "$line" >> "${calls}"
echo '{"id":2,"result":{"config":{"creditUsagePercent":30,"currentPeriod":{"type":"USAGE_PERIOD_TYPE_WEEKLY","start":"${new Date(now - 86_400_000).toISOString()}","end":"${new Date(now + 6 * 86_400_000).toISOString()}"}}}}'
`, 0o755);
  return { calls };
}

async function freePort() {
  const probe = createServer();
  await new Promise(resolve => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  return port;
}

async function start(t, HOME, env = {}) {
  const port = await freePort();
  const requests = join(HOME, "requests");
  await writeFile(requests, "");
  const child = spawn(process.execPath, ["--import", vendors, server], {
    env: { HOME, PATH, USAGE_HUB_PORT: String(port), TEST_REQUESTS: requests, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", text => { log += text; });
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode) return;
    child.kill("SIGTERM");
    const hard = setTimeout(() => child.kill("SIGKILL"), 5_000);
    await once(child, "exit");
    clearTimeout(hard);
  };
  t.after(stop);
  const ask = async path => (await fetch(`http://127.0.0.1:${port}${path}`)).json();
  // Resolves once `done` holds for the cards; gives the time it took.
  const until = async done => {
    const started = Date.now();
    for (;;) {
      // A request that failed says nothing about the cards.
      const cards = await ask("/api/usage").then(({ providers }) => providers, () => null);
      if (cards && done(cards)) return { cards, ms: Date.now() - started };
      if (Date.now() - started > 20_000) {
        assert.fail(`still waiting: ${JSON.stringify(cards?.map(({ id, state, message }) => ({ id, state, message })))}\n${log}`);
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  };
  return { ask, until, stop, port, log: () => log,
    requests: async () => (await readFile(requests, "utf8")).trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) };
}

const ringed = card => card.state === "ready" && card.windows.some(window => Number.isFinite(window.usedPercent));
const EVERY_RING = ["antigravity", "claude", "claude-fable", "codex", "grok", "kimi", "opencode-go"];

test("the first start on a furnished Mac shows a ring for every signed-in tool, with nothing set up", { skip }, async t => {
  const HOME = await home(t);
  const { calls } = await furnished(HOME);
  const files = [".claude.json", ".claude/.credentials.json", ".codex/auth.json", ".kimi-code/credentials/kimi-code.json",
    ".local/share/opencode/auth.json", ".grok/auth.json"].map(path => join(HOME, path));
  const before = await Promise.all(files.map(async path => [await readFile(path, "utf8"), (await stat(path)).mtimeMs]));

  const run = await start(t, HOME);
  const first = await run.until(cards => cards.some(ringed));
  const all = await run.until(cards => EVERY_RING.every(id => cards.some(card => card.id === id && ringed(card))));
  t.diagnostic(`first ring after ${first.ms} ms, all ${EVERY_RING.length} after ${first.ms + all.ms} ms (fake tools and vendors)`);
  const used = id => all.cards.find(card => card.id === id).windows.find(window => window.id === "weekly")?.usedPercent;
  assert.deepEqual(["claude", "claude-fable", "codex", "grok", "kimi", "opencode-go"].map(used), [41, 63, 34, 30, 45, 21]);
  assert.equal(all.cards.find(card => card.id === "claude").sourceKind, "local_cache");
  // Nobody asks for these two. When they grow old, that is no fault.
  assert.deepEqual(all.cards.filter(card => card.passive).map(card => card.id).sort(), ["claude", "claude-fable"]);

  const sources = await run.ask("/api/sources");
  const snapshot = await run.ask("/api/usage");
  await run.stop();

  // Each token reached its own vendor, once per question, and nobody else.
  const requests = await run.requests();
  assert.deepEqual([...new Set(requests.map(({ to }) => to))].sort(), [
    "api.kimi.com/coding/v1/usages", "chatgpt.com/backend-api/wham/usage", "opencode.ai/inference/go/v1/usage",
  ]);
  const owner = { [SECRETS.codex]: "chatgpt.com", [SECRETS.kimi]: "api.kimi.com", [SECRETS.go]: "opencode.ai" };
  for (const { to, method, names, sent, body } of requests) {
    assert.equal(method, "GET");
    // No request passes for a vendor's own program.
    assert.ok(!names.some(name => name.startsWith("x-msh-")), `${names} at ${to}`);
    assert.equal(body, null);
    for (const secret of Object.values(SECRETS)) {
      assert.equal(sent.includes(secret), Boolean(owner[secret] && to.startsWith(owner[secret])), `${secret} at ${to}`);
    }
  }
  // Nothing was renewed or rewritten.
  const after = await Promise.all(files.map(async path => [await readFile(path, "utf8"), (await stat(path)).mtimeMs]));
  assert.deepEqual(after, before);
  // The tools got one fixed question each and no key. Claude was not started.
  const asked = await readFile(calls, "utf8");
  assert.match(asked, /^agy usage$/m);
  assert.match(asked, /^grok --no-auto-update agent stdio$/m);
  assert.doesNotMatch(asked, /claude|session\/|prompt|--version|update --check/);
  // Not in what tools inherit, the log, the answers, or anything BurnRings keeps.
  const kept = await Promise.all((await readdir(join(HOME, ".usage-hub"), { recursive: true, withFileTypes: true }))
    .filter(entry => entry.isFile()).map(entry => readFile(join(entry.parentPath, entry.name), "latin1")));
  assert.ok(kept.length);
  for (const text of [await readFile(`${calls}.env`, "utf8"), run.log(), JSON.stringify(sources), JSON.stringify(snapshot), ...kept]) {
    for (const secret of Object.values(SECRETS)) assert.ok(!text.includes(secret), "a token was kept or shown");
  }
});

// BurnRings only receives what Claude Code hands over. This holds for all a
// default installation does, by itself or in the app, and however old or absent
// the saved figures are.
test("a default installation never starts claude and sends nothing to Anthropic", { skip }, async t => {
  for (const [name, age] of [["current figures", 60_000], ["old figures", 5 * 3600_000], ["no figures", null]]) {
    await t.test(name, async t => {
      const HOME = await home(t);
      const now = Date.now();
      const { calls } = await furnished(HOME);
      const program = await readFile(join(HOME, ".local/bin/claude"), "utf8");
      for (const path of [".claude/local/claude", ".local/share/claude/versions/2.9.9"]) await put(join(HOME, path), program, 0o755);
      await put(join(HOME, ".claude/projects/app/one.jsonl"), { type: "assistant", timestamp: new Date(now).toISOString(),
        requestId: "r", message: { id: "m", model: "claude-opus-5-6", usage: { input_tokens: 10, output_tokens: 5 } } });
      await put(join(HOME, ".claude.json"), { oauthAccount: { accountUuid: "synthetic-account" },
        ...(age === null ? {} : { cachedUsageUtilization: savedUsage(now, { fetchedAtMs: now - age }) }) });
      // As the app has it after its first start, with a second account it added.
      await put(join(HOME, ".usage-hub/network-policy.json"), { version: 1, mode: "localAndFeeds", vendors: true });
      const second = join(HOME, ".usage-hub/accounts/claude-k3f9");
      await put(join(second, ".claude/.credentials.json"), { claudeAiOauth: { accessToken: SECRETS.claude } });
      await put(join(second, ".claude.json"), { oauthAccount: { accountUuid: "second-account" } });
      await put(join(HOME, ".usage-hub/desktop-connections.json"), { version: 1,
        sources: { claude: { accounts: [{ key: "k3f9", values: { USAGE_HUB_CLAUDE_SIGNIN_DIR: second } }] } } });
      const signIn = await readFile(join(HOME, ".claude/.credentials.json"), "utf8");

      const started = join(HOME, "started");
      await writeFile(started, "");
      const env = { PATH: `${join(HOME, ".local/bin")}:${join(HOME, ".claude/local")}:${PATH}`, TEST_STARTED: started,
        USAGE_HUB_DESKTOP: "1", NODE_OPTIONS: `--import=${watcher}` };
      const run = await start(t, HOME, env);
      await run.until(cards => cards.some(card => card.id === "codex" && ringed(card)) && !cards.some(card => card.state === "waiting"));
      const post = async (path, body) => fetch(`http://127.0.0.1:${run.port}${path}`, { method: "POST",
        headers: await signed(HOME, path, body && JSON.stringify(body)), body: body && JSON.stringify(body) });
      const { claudeLines } = await run.ask("/api/sources");
      await post("/api/refresh");
      // This computer may have an organization's rules; then no line is added.
      if (claudeLines.claude.byItself) {
        assert.equal((await (await post("/api/claude-line", { byItself: true })).json()).state, "on");
        // Claude Code draws it after a reply.
        const { statusLine } = JSON.parse(await readFile(join(HOME, ".claude/settings.json"), "utf8"));
        const hour = Math.floor(now / 1000) + 3600;
        execFileSync("/bin/sh", ["-c", statusLine.command], { env: { HOME, PATH: env.PATH }, input: JSON.stringify({
          rate_limits: { five_hour: { used_percentage: 7, resets_at: hour }, seven_day: { used_percentage: 52, resets_at: hour } } }) });
        await run.until(cards => {
          void post("/api/refresh");
          const card = cards.find(({ id }) => id === "claude");
          return card.sourceKind === "status_line" && card.windows.some(window => window.usedPercent === 52);
        });
      }
      for (const path of ["/api/sources", "/api/cost", "/api/history", "/api/widget", "/api/claude-line"]) await run.ask(path);
      for (const words of [["status"], ["doctor"], ["claude-statusline"]]) {
        spawnSync(process.execPath, ["--import", vendors, cli, ...words], { env: { HOME, ...env,
          USAGE_HUB_PORT: String(run.port), TEST_REQUESTS: join(HOME, "requests") } });
      }
      await run.stop();

      assert.doesNotMatch(await readFile(calls, "utf8"), /^claude/m);
      const begun = await readFile(started, "utf8");
      assert.match(begun, /^start .*agy/m, "the watcher sees what is started");
      // Nor the Keychain, where Claude Code keeps its sign-in.
      assert.doesNotMatch(begun, /^start (\S*\/)?(claude|security) /m);
      assert.doesNotMatch(begun, /^connect .*(anthropic|claude)/m);
      const requests = await run.requests();
      assert.ok(requests.length);
      for (const { to, sent, body } of requests) {
        assert.doesNotMatch(to, /anthropic|claude/);
        assert.ok(!`${sent}${body}`.includes(SECRETS.claude), to);
      }
      assert.equal(await readFile(join(HOME, ".claude/.credentials.json"), "utf8"), signIn);
    });
  }
});

const inDays = days => Date.now() + days * 86_400_000;
const reportsGoPlan = `echo '${JSON.stringify({ data: { go: {
  rolling: { percent: 3, limited: false, resetsAt: inDays(0.1) }, weekly: { percent: 17, limited: false, resetsAt: inDays(3) },
  monthly: { percent: 9, limited: false, resetsAt: inDays(20) } } } })}'`;
const ASKED_OPENCODE = "opencode api --standalone GET /api/experimental/usage/limits";
const openCodeCalls = async calls => (await readFile(calls, "utf8").catch(() => "")).match(/^opencode .*$/gm) ?? [];

test("where OpenCode reports its Go plan, the key it saved is not sent", { skip }, async t => {
  const HOME = await home(t);
  const { calls } = await furnished(HOME, { openCode: reportsGoPlan });
  const run = await start(t, HOME);
  const { cards } = await run.until(list => EVERY_RING.every(id => list.some(card => card.id === id && ringed(card))));
  const go = cards.find(card => card.id === "opencode-go");
  assert.deepEqual([go.source, go.windows.find(({ id }) => id === "weekly").usedPercent], ["OpenCode sign-in", 17]);
  await run.stop();
  assert.deepEqual(await openCodeCalls(calls), [ASKED_OPENCODE]);
  assert.ok(!(await run.requests()).some(({ to, sent }) => to.startsWith("opencode.ai") || sent.includes(SECRETS.go)));
  assert.ok(!(await readFile(`${calls}.env`, "utf8")).includes(SECRETS.go));
});

test("the saved key stays here when Local Only is chosen while OpenCode is still answering", { skip }, async t => {
  const HOME = await home(t);
  const gate = join(HOME, "opencode-may-answer");
  const { calls } = await furnished(HOME, { openCode: `while [ ! -e "${gate}" ]; do sleep 0.1; done\necho '{"data":null}'; echo done >> "${join(HOME, "answered")}"` });
  const choose = (mode, vendors) => put(join(HOME, ".usage-hub/network-policy.json"), { version: 1, mode, vendors });
  await choose("localAndFeeds", true);
  const run = await start(t, HOME);
  const others = EVERY_RING.filter(id => id !== "opencode-go");
  await run.until(list => others.every(id => list.some(card => card.id === id && ringed(card))) &&
    existsSync(calls) && readFileSync(calls, "utf8").includes(ASKED_OPENCODE));
  await choose("localOnly", false);
  await writeFile(gate, "");
  await run.until(() => existsSync(join(HOME, "answered")));
  await new Promise(resolve => setTimeout(resolve, 1_500));
  assert.ok(!(await run.requests()).some(({ to }) => to.startsWith("opencode.ai")));
});

test("with discovery off a running collector starts no OpenCode, also when Sources is opened", { skip }, async t => {
  for (const [off, started] of [["0", false], ["1", true]]) {
    const HOME = await home(t);
    const { calls } = await furnished(HOME, { openCode: reportsGoPlan });
    const db = new DatabaseSync(join(HOME, ".local/share/opencode/opencode.db"));
    db.exec("CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, data TEXT)");
    db.close();
    const run = await start(t, HOME, { USAGE_HUB_AUTO_DISCOVERY: off });
    await run.until(cards => cards.some(card => card.id === "codex" && ringed(card)) && !cards.some(card => card.state === "waiting"));
    await run.ask("/api/sources");
    await run.stop();
    assert.equal((await openCodeCalls(calls)).length > 0, started);
  }
});

test("a slow tool shows that its first reading is on its way, without holding the others back", { skip }, async t => {
  const HOME = await home(t);
  const gate = join(HOME, "agy-may-answer");
  await furnished(HOME, { gate });
  const run = await start(t, HOME);
  const others = EVERY_RING.filter(id => id !== "antigravity");
  const { cards } = await run.until(list => others.every(id => list.some(card => card.id === id && ringed(card))));
  const slow = cards.find(card => card.id === "antigravity");
  assert.equal(slow.state, "waiting");
  assert.equal(slow.message, "Taking the first reading…");
  await writeFile(gate, "");
  const done = await run.until(list => !list.some(card => card.state === "waiting"));
  assert.ok(ringed(done.cards.find(card => card.id === "antigravity")));
});

test("a tool's card is never gone while its first reading arrives", { skip }, async t => {
  const HOME = await home(t);
  await furnished(HOME);
  const run = await start(t, HOME);
  // Fable is a part of Claude's answer, so it is not announced.
  const tools = EVERY_RING.filter(id => id !== "claude-fable");
  await run.until(list => tools.every(id => list.some(card => card.id === id)));
  // Asked without a pause, some answers are put together just as a tool answers.
  const gone = new Set();
  let done = false;
  await Promise.all(Array.from({ length: 12 }, async () => {
    while (!done) {
      const { providers } = await run.ask("/api/usage");
      for (const id of tools) if (!providers.some(card => card.id === id)) gone.add(id);
      done ||= tools.every(id => providers.some(card => card.id === id && ringed(card)));
    }
  }));
  assert.deepEqual([...gone], []);
});

test("a slow tool switched on again shows that its reading is on its way", { skip }, async t => {
  const HOME = await home(t);
  const gate = join(HOME, "agy-may-answer");
  await furnished(HOME, { gate });
  const turn = mode => put(join(HOME, ".usage-hub/desktop-connections.json"), { version: 1, sources: { antigravity: { mode } } });
  await turn("off");
  const run = await start(t, HOME);
  const others = EVERY_RING.filter(id => id !== "antigravity");
  await run.until(list => others.every(id => list.some(card => card.id === id && ringed(card))));
  assert.ok(!(await run.ask("/api/usage")).providers.some(card => card.id === "antigravity"));
  await turn("auto");
  // What the app does after a switch.
  const refreshed = fetch(`http://127.0.0.1:${run.port}/api/refresh`, { method: "POST" });
  const { cards } = await run.until(list => list.some(card => card.id === "antigravity"));
  assert.equal(cards.find(card => card.id === "antigravity").state, "waiting");
  // The answer to the app's own question says so too.
  assert.equal((await (await refreshed).json()).providers.find(card => card.id === "antigravity")?.state, "waiting");
  await writeFile(gate, "");
  await run.until(list => list.some(card => card.id === "antigravity" && ringed(card)));
});

test("a source that was switched off stays off, and Local Only looks for nothing", { skip }, async t => {
  for (const [name, setUp, env] of [
    ["app switches", HOME => put(join(HOME, ".usage-hub/desktop-connections.json"), { version: 1,
      sources: Object.fromEntries(["antigravity", "grok", "kimi", "codex", "opencode-go"].map(id => [id, { mode: "off" }])) })],
    ["disabled list", () => {}, { USAGE_HUB_DISABLE_PROVIDERS: "antigravity,grok,kimi,codex,opencode-go" }],
    ["passive reading", HOME => put(join(HOME, ".usage-hub/desktop-connections.json"), { version: 1,
      sources: { ...Object.fromEntries(["antigravity", "grok", "kimi", "codex"].map(id => [id, { method: "passive" }])), "opencode-go": { mode: "off" } } })],
    ["Local Only", HOME => put(join(HOME, ".usage-hub/network-policy.json"), { version: 1, mode: "localOnly", vendors: false })],
    ["queries off", HOME => put(join(HOME, ".usage-hub/network-policy.json"), { version: 1, mode: "localAndFeeds", vendors: false })],
    ["app without a choice", () => {}, { USAGE_HUB_DESKTOP: "1" }],
  ]) {
    await t.test(name, async t => {
      const HOME = await home(t);
      const { calls } = await furnished(HOME, { openCode: reportsGoPlan });
      await setUp(HOME);
      const run = await start(t, HOME, env);
      // Claude's saved figures are on this disk, so its ring is there in every case.
      await run.until(cards => cards.some(card => card.id === "claude" && ringed(card)));
      await new Promise(resolve => setTimeout(resolve, 1_000));
      const { providers } = await run.ask("/api/usage");
      assert.deepEqual(providers.filter(ringed).map(card => card.id).filter(id => id !== "claude-fable"), ["claude"]);
      await run.stop();
      assert.deepEqual(await run.requests(), []);
      await assert.rejects(readFile(calls), { code: "ENOENT" });
    });
  }
});

test("Local Only silences a collector that is already running, until queries are allowed again", { skip }, async t => {
  const HOME = await home(t);
  const { calls } = await furnished(HOME);
  const choose = (mode, vendors) => put(join(HOME, ".usage-hub/network-policy.json"), { version: 1, mode, vendors });
  await choose("localAndFeeds", true);
  const run = await start(t, HOME);
  const everyRing = cards => EVERY_RING.every(id => cards.some(card => card.id === id && ringed(card)));
  const asked = async () => ({ vendors: (await run.requests()).length,
    tools: (await readFile(calls, "utf8")).match(/^(agy|grok) /gm).length });
  await run.until(everyRing);
  assert.deepEqual(await asked(), { vendors: 3, tools: 2 });

  await choose("localOnly", false);
  await run.until(cards => cards.filter(ringed).every(card => card.id.startsWith("claude")));
  await new Promise(resolve => setTimeout(resolve, 1_000));
  assert.deepEqual(await asked(), { vendors: 3, tools: 2 });

  await choose("localAndFeeds", true);
  await run.until(everyRing);
  assert.deepEqual(await asked(), { vendors: 6, tools: 4 });
});

test("switching discovery off leaves only what was set by hand", { skip }, async t => {
  const HOME = await home(t);
  await furnished(HOME);
  const env = { HOME, PATH, USAGE_HUB_AUTO_DISCOVERY: "0" };
  assert.equal(await withDiscovered(env, alone), env);
  const mine = await withDiscovered({ HOME, PATH, USAGE_HUB_GROK_BIN: "/mine/grok", OPENCODE_GO_API_KEY: "mine" }, alone);
  assert.equal(mine.USAGE_HUB_GROK_BIN, "/mine/grok");
  assert.equal(mine.OPENCODE_GO_API_KEY, "mine");
  assert.equal(wasDiscovered(mine, "USAGE_HUB_GROK_BIN"), false);
  assert.equal(mine.USAGE_HUB_AGY_BIN, join(HOME, ".local/bin/agy"));
});

test("only the vendor's own program counts, and only after it was signed in", { skip }, async t => {
  const HOME = await home(t);
  const env = { HOME, PATH: `${join(HOME, "bin")}:${PATH}` };
  const program = "#!/bin/sh\n";
  // Another project's "grok", and a wrapper of the user's own.
  await put(join(HOME, "lib/node_modules/some-grok-cli/grok"), program, 0o755);
  await mkdir(join(HOME, "bin"));
  await symlink(join(HOME, "lib/node_modules/some-grok-cli/grok"), join(HOME, "bin/grok"));
  await put(join(HOME, "bin/agy"), program, 0o755);
  await put(join(HOME, ".grok/auth.json"), {});
  assert.deepEqual(findTools(env, alone), []);

  const grok = await put(join(HOME, ".grok/downloads/grok-1"), program, 0o755);
  await mkdir(join(HOME, ".local/bin"), { recursive: true });
  await symlink(grok, join(HOME, ".local/bin/grok"));
  const agy = await put(join(HOME, ".local/bin/agy"), program, 0o755);
  assert.deepEqual(findTools(env, alone).map(({ id, used }) => [id, used]), [["antigravity", false], ["grok", true]]);
  const found = await withDiscovered(env, alone);
  assert.equal(found.USAGE_HUB_GROK_BIN, join(HOME, ".local/bin/grok"));
  assert.equal(found.USAGE_HUB_AGY_BIN, undefined, "agy was never signed in, so it is not started");
  await chmod(agy, 0o600);
  assert.deepEqual(findTools(env, alone).map(({ id }) => id), ["grok"]);

  // agy's installer can be told another folder. In a shared one, only a
  // compiled program is the vendor's; a script is somebody's wrapper.
  const shared = join(HOME, "shared/bin");
  await put(join(shared, "agy"), program, 0o755);
  const agyIn = () => findTools(env, { system: [shared] }).find(({ id }) => id === "antigravity")?.path;
  assert.equal(agyIn(), undefined);
  await writeFile(join(shared, "agy"), Buffer.from("cffaedfe0c000001", "hex"));
  assert.equal(agyIn(), join(shared, "agy"));

  // Even its version is not asked for: it is started for its quota alone.
  const started = [];
  const sources = await describeSources({}, found, { ask: async path => { started.push(path); return "1.0.0"; } });
  const field = sources.find(({ id }) => id === "grok").fields.find(({ key }) => key === "USAGE_HUB_GROK_BIN");
  assert.deepEqual([field.set, field.from], [true, "auto"]);
  assert.deepEqual(started, []);
});

test("the OpenCode Go key comes from OpenCode's own store, and an account sign-in is left alone", async t => {
  const HOME = await home(t);
  const folder = join(HOME, ".local/share/opencode");
  const key = async () => (await withDiscovered({ HOME, PATH }, alone)).OPENCODE_GO_API_KEY;
  await put(join(folder, "auth.json"), { "opencode-go": { type: "api", key: " old-key " }, openai: { type: "oauth", access: "no" } });
  assert.equal(await key(), "old-key");
  const db = new DatabaseSync(join(folder, "opencode.db"));
  t.after(() => db.close());
  assert.equal(await key(), "old-key", "a database from before the table");
  db.exec("CREATE TABLE credential (id TEXT, integration_id TEXT, label TEXT, value TEXT, active INTEGER, time_updated INTEGER)");
  assert.equal(await key(), undefined, "signed out since");
  const add = db.prepare("INSERT INTO credential VALUES (?, ?, '', ?, ?, ?)");
  add.run("a", "opencode-go", JSON.stringify({ type: "key", key: "unused" }), 0, 9);
  add.run("b", "opencode-go", JSON.stringify({ type: "key", key: "chosen" }), 1, 1);
  add.run("c", "openai", JSON.stringify({ type: "key", key: "another vendor's" }), 1, 1);
  assert.equal(await key(), "chosen");
  db.exec("UPDATE credential SET value = '{\"type\":\"oauth\",\"access\":\"no\"}'");
  assert.equal(await key(), undefined);
});

test("a pipe or a huge file in the place of a sign-in holds nobody up", { skip }, async t => {
  const HOME = await home(t);
  await furnished(HOME);
  const pipes = [".kimi-code/credentials/kimi-code.json", ".codex/auth.json", ".local/share/opencode/opencode.db"].map(path => join(HOME, path));
  for (const path of pipes) {
    await rm(path, { force: true });
    execFileSync("mkfifo", [path]);
  }
  await writeFile(join(HOME, ".kimi-code/credentials/kimi-code-env-0e4f99c69cc27850.json"), "");
  await truncate(join(HOME, ".kimi-code/credentials/kimi-code-env-0e4f99c69cc27850.json"), 64 * 1024 * 1024);
  const run = await start(t, HOME);
  const { cards } = await run.until(list => EVERY_RING.filter(id => !["codex", "kimi"].includes(id))
    .every(id => list.some(card => card.id === id && ringed(card))) && !list.some(card => card.state === "waiting"));
  assert.equal(cards.find(card => card.id === "kimi").state, "needs_configuration");
  assert.equal(cards.find(card => card.id === "codex").message, "Could not read the Codex sign-in file.");
});

test("what agy says about a failure never shows a key or a token", { skip }, async t => {
  const HOME = await home(t);
  await furnished(HOME);
  const agy = join(HOME, ".local/bin/agy");
  for (const secret of ["ya29.synthetic-access-token-0123456789", "1//0gSyntheticRefreshToken0123456789", "xai-synthetic-key-0123456789",
    "AIzaSyntheticKey0123456789012345678901", "ghs_syntheticSyntheticSynthetic"]) {
    await writeFile(agy, `#!/bin/sh\necho 'quota request failed: token=${secret} was refused' >&2\nexit 3\n`);
    const card = await collectAntigravityUsage({ HOME, PATH, USAGE_HUB_AGY_BIN: agy });
    assert.equal(card.message, "agy usage failed: quota request failed: token=[credential] was refused");
  }
});

test("a program chosen by hand stays chosen where it would also have been found", { skip }, async t => {
  const HOME = await home(t);
  await furnished(HOME);
  const agy = join(HOME, ".local/bin/agy");
  await writeFile(agy, "#!/bin/sh\necho 'Error: not signed in' >&2\nexit 1\n");
  const env = await withDiscovered({ HOME, PATH }, alone);
  const card = async desktop => (await collectLocalProviders(env, { quiet: true, limitProviders: ["antigravity"], desktop }))[0];
  // Found: nothing to repair, so without a token counted there is no card.
  assert.equal(await card({ sources: {} }), undefined);
  // Chosen: whoever did that is told that it does not work.
  const chosen = await card({ sources: { antigravity: { mode: "on", values: { USAGE_HUB_AGY_BIN: agy } } } });
  assert.deepEqual([chosen.state, chosen.message], ["auth_error", "Open agy to finish signing in before the next refresh."]);
});

test("a found key that is refused leaves no broken card behind, and no token uncounted", { skip }, async t => {
  const HOME = await home(t);
  await furnished(HOME);
  const db = new DatabaseSync(join(HOME, ".local/share/opencode/opencode.db"));
  t.after(() => db.close());
  db.exec("CREATE TABLE credential (id TEXT, integration_id TEXT, value TEXT, active INTEGER, time_updated INTEGER)");
  db.exec("CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, data TEXT)");
  db.prepare("INSERT INTO credential VALUES ('a', 'opencode-go', ?, 1, 1)").run(JSON.stringify({ type: "key", key: SECRETS.go }));
  const created = Date.now() - 60_000;
  for (const [providerID, input] of [["opencode-go", 4_800_000], ["openrouter", 200_000]]) {
    db.prepare("INSERT INTO session_message VALUES (?, 's', 'assistant', ?)").run(providerID, JSON.stringify({
      model: { id: "kimi-k3.1-pro", providerID }, tokens: { input, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created, completed: created + 1000 }, cost: 0,
    }));
  }
  const run = await start(t, HOME, { TEST_REFUSE: "opencode.ai" });
  const { cards } = await run.until(list => ["antigravity", "grok"].every(id => list.some(card => card.id === id && ringed(card))) &&
    !list.some(card => card.state === "waiting"));
  assert.equal(cards.some(card => card.id === "opencode-go"), false);
  assert.equal(cards.find(card => card.id === "opencode-local").tokenUsage.totalTokens, 5_000_000);
  assert.equal((await run.requests()).filter(({ to }) => to.startsWith("opencode.ai")).length, 1);
});

test("Claude's saved figures count only for the signed-in account and the running window", async t => {
  const HOME = await home(t);
  const now = Date.now();
  let turn = 0;
  const read = async (account, at = now) => {
    // A new size each time, as the file's date may not move between two writes.
    await put(join(HOME, ".claude.json"), { ...account, padding: "x".repeat(++turn) });
    return readClaudeSavedUsage({ HOME }, at);
  };
  const oauthAccount = { accountUuid: "synthetic-account" };
  const good = { oauthAccount, cachedUsageUtilization: savedUsage(now) };
  const reading = await read(good);
  assert.equal(reading.fetchedAt, new Date(now - 60_000).toISOString());
  assert.deepEqual(reading.windows.map(({ id, usedPercent }) => [id, usedPercent]), [["five_hour", 22], ["weekly", 41]]);
  assert.deepEqual((await read(good, now + 3 * 3600_000)).windows.map(({ id }) => id), ["weekly"]);
  assert.equal(await read(good, now + 91 * 3600_000), null);
  assert.equal(await read({ ...good, oauthAccount: { accountUuid: "someone-else" } }), null);
  assert.equal(await read({ cachedUsageUtilization: savedUsage(now) }), null, "signed out");
  for (const damaged of [null, 1, "x", [], {}, { fetchedAtMs: "soon" }, savedUsage(now, { fetchedAtMs: now + 60_000 }),
    savedUsage(now, { utilization: null }), savedUsage(now, { utilization: { five_hour: { utilization: "9" } } })]) {
    assert.doesNotThrow(() => JSON.stringify(damaged));
    const result = await read({ oauthAccount, cachedUsageUtilization: damaged });
    assert.ok(result === null || result.windows.every(({ usedPercent }) => Number.isFinite(usedPercent)));
  }
  assert.equal((await read({ oauthAccount, cachedUsageUtilization: savedUsage(now) })).windows.length, 2);
  await writeFile(join(HOME, ".claude.json"), '{"half":');
  assert.equal((await readClaudeSavedUsage({ HOME }, now)).windows.length, 2, "caught half-written");
});

test("Claude with logs but no saved figures says what brings the ring", async t => {
  const HOME = await home(t);
  await collectLocalProviders({ HOME }, { quiet: true, limitProviders: [] });
  await put(join(HOME, ".claude/projects/p/s.jsonl"), JSON.stringify({
    type: "assistant", uuid: "a", requestId: "r", timestamp: new Date(Date.now() - 1000).toISOString(),
    message: { role: "assistant", model: "claude-test", usage: { input_tokens: 5, output_tokens: 1 } },
  }) + "\n");
  const [card] = await collectLocalProviders({ HOME }, { quiet: true, limitProviders: ["claude"] });
  assert.equal(card.tokenUsage.totalTokens, 6);
  assert.match(card.message, /Open \/usage once in Claude Code/);
});

test("an old Claude reading keeps its ring and says what renews it", async t => {
  const HOME = await home(t);
  const now = Date.now();
  const read = async minutes => {
    await put(join(HOME, ".claude.json"), {
      oauthAccount: { accountUuid: "synthetic-account" },
      cachedUsageUtilization: savedUsage(now, { fetchedAtMs: now - minutes * 60_000 }),
      padding: "x".repeat(minutes),
    });
    const [card] = await collectLocalProviders({ HOME }, { quiet: true, limitProviders: ["claude"] });
    assert.equal(card.state, "ready");
    assert.equal(card.updatedAt, new Date(now - minutes * 60_000).toISOString());
    assert.deepEqual(card.windows.map(({ id }) => id), ["five_hour", "weekly"]);
    return card.message;
  };
  assert.equal(await read(40), null);
  assert.match(await read(50), /^Open \/usage in Claude Code to update/);
});

test("the Kimi sign-in goes to Kimi's own addresses only", async t => {
  const HOME = await home(t);
  await furnished(HOME);
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const asked = [];
  globalThis.fetch = async url => { asked.push(new URL(url).hostname); return Response.json({ usages: {} }); };
  for (const base of ["https://gateway.example", "https://kimi.com.example", "https://notkimi.com"]) {
    const card = await collectKimiUsage({ HOME, KIMI_CODE_BASE_URL: base });
    assert.equal(card.state, "needs_configuration");
    assert.match(card.message, /not a Kimi address/);
  }
  assert.deepEqual(asked, []);
  await collectKimiUsage({ HOME, KIMI_CODE_BASE_URL: "https://api.kimi.com/coding" });
  await collectKimiUsage({ HOME, KIMI_CODE_BASE_URL: "https://gateway.example", KIMI_CODE_API_KEY: "made-for-it" });
  assert.deepEqual(asked, ["api.kimi.com", "gateway.example"]);
});

test("a Kimi sign-in that has run out needs Kimi Code opened once, and the ring then outlives it", { skip }, async t => {
  const HOME = await home(t);
  await furnished(HOME);
  const signIn = minutes => put(join(HOME, ".kimi-code/credentials/kimi-code.json"),
    { access_token: SECRETS.kimi, refresh_token: SECRETS.kimiRefresh, expires_at: Date.now() / 1000 + minutes * 60 });
  await signIn(-600);
  const kimi = list => list.find(card => card.id === "kimi");
  const others = list => EVERY_RING.filter(id => id !== "kimi").every(id => list.some(card => card.id === id && ringed(card)));
  const run = await start(t, HOME);
  const { cards } = await run.until(list => others(list) && kimi(list)?.state !== "waiting");
  assert.deepEqual([kimi(cards).state, kimi(cards).message],
    ["needs_configuration", "Open Kimi Code once and the remaining quota appears here."]);
  const kimiAsked = async one => (await one.requests()).filter(({ to }) => to.startsWith("api.kimi")).length;
  assert.equal(await kimiAsked(run), 0);
  // What Kimi Code does when it is opened. The next round finds it.
  await signIn(15);
  await fetch(`http://127.0.0.1:${run.port}/api/refresh`, { method: "POST" });
  const ring = kimi((await run.until(list => ringed(kimi(list)))).cards);
  await run.stop();

  // Kimi Code closed, the Mac started again: the ring is there from the start.
  await signIn(-1);
  const again = await start(t, HOME);
  const last = kimi((await again.until(list => kimi(list) && ringed(kimi(list)))).cards);
  assert.deepEqual([last.updatedAt, last.windows.map(({ usedPercent }) => usedPercent)], [ring.updatedAt, ring.windows.map(({ usedPercent }) => usedPercent)]);
  assert.deepEqual([ring.passive, last.passive], [undefined, true]);
  assert.equal(await kimiAsked(again), 0);
});

test("a reading never lets agy replace itself, whatever the user's own setting", { skip }, async t => {
  const HOME = await home(t);
  const { calls } = await furnished(HOME);
  const agy = join(HOME, ".local/bin/agy");
  const inherited = async () => (await readFile(`${calls}.env`, "utf8")).match(/^AGY_CLI_DISABLE_AUTO_UPDATE=.*$/m)?.[0];
  for (const own of [{}, { AGY_CLI_DISABLE_AUTO_UPDATE: "true" }, { AGY_CLI_DISABLE_AUTO_UPDATE: "false" }]) {
    const env = { HOME, PATH, USAGE_HUB_AGY_BIN: agy, ...own };
    await rm(`${calls}.env`, { force: true });
    assert.equal((await collectAntigravityUsage(env)).state, "ready");
    assert.equal(await inherited(), "AGY_CLI_DISABLE_AUTO_UPDATE=true", JSON.stringify(own));
  }
  // Asked for its version, on the Sources page, it is started as well.
  await rm(`${calls}.env`);
  await describeSources({}, { HOME, PATH, USAGE_HUB_AGY_BIN: agy });
  assert.match(await readFile(calls, "utf8"), /^agy --version$/m);
  assert.equal(await inherited(), "AGY_CLI_DISABLE_AUTO_UPDATE=true");
});

test("a Grok version without the no-update option is asked the older way", { skip }, async t => {
  const HOME = await home(t);
  const { calls } = await furnished(HOME);
  const bin = join(HOME, ".grok/bin/grok");
  const now = await readFile(bin, "utf8");
  await writeFile(bin, now.replace("read line;", `case "$1" in --*) echo "error: unexpected argument '$1' found" >&2; exit 2;; esac\nread line;`));
  const card = await collectGrokUsage({ HOME, PATH, USAGE_HUB_GROK_BIN: bin });
  assert.equal(card.state, "ready", card.message);
  assert.deepEqual((await readFile(calls, "utf8")).match(/^grok .*$/gm), ["grok --no-auto-update agent stdio", "grok agent stdio"]);
});

test("doctor is only content once every tool it finds has a ring", { skip }, async t => {
  const HOME = await home(t);
  const doctor = async cards => (await runDoctor({
    env: { PATH }, homeDir: HOME, platform: "linux",
    fetchImpl: async url => {
      if (!cards) throw new Error("offline");
      return Response.json(String(url).endsWith("/healthz") ? { ok: true } : { providers: cards });
    },
    probePortImpl: async () => false,
  })).checks;
  const sources = checks => checks.find(({ id }) => id === "sources");
  await mkdir(join(HOME, ".claude"), { recursive: true });
  let checks = await doctor(null);
  assert.equal(sources(checks).status, "warn");
  assert.match(checks.find(({ id }) => id === "ring-claude").fix, /\/usage/);

  await furnished(HOME);
  assert.equal(sources(await doctor(null)).status, "info", "not running: nothing is known yet");
  const ready = id => ({ id, state: "ready", windows: [{ id: "weekly", usedPercent: 1 }] });
  const ids = ["codex", "claude", "antigravity", "grok", "kimi", "opencode-go"];
  assert.equal(sources(await doctor(ids.map(ready))).status, "ok");
  checks = await doctor([...ids.slice(0, 3).map(ready), { id: "grok", state: "auth_error", windows: [], message: "Grok Build is not signed in." }, ready("kimi"), ready("opencode-go")]);
  assert.equal(sources(checks).status, "warn");
  assert.deepEqual(checks.filter(({ id }) => id.startsWith("ring-")).map(({ id, summary, fix }) => [id, summary, fix]),
    [["ring-grok", "Grok Build is not signed in.", "grok login"]]);
  // Kimi Code only has to be opened, and the card and the fix agree on that.
  checks = await doctor([...ids.filter(id => id !== "kimi").map(ready), { id: "kimi", state: "needs_configuration", sourceKind: "local_cache",
    windows: [], message: "Open Kimi Code once and the remaining quota appears here." }]);
  assert.match(checks.find(({ id }) => id === "ring-kimi").fix, /^Open kimi once\./);
  // OpenCode keeps the key of a plan that has ended: said, but nothing to repair.
  checks = await doctor(ids.filter(id => id !== "opencode-go").map(ready));
  assert.equal(sources(checks).status, "ok");
  assert.match(sources(checks).summary, /plan may have ended: opencode-go/);
  assert.equal(checks.some(({ id }) => id === "ring-opencode-go"), false);
  // What stands in the way is named: a setting before a sign-in.
  const grokMissing = [...ids.filter(id => id !== "grok").map(ready),
    { id: "grok", state: "needs_configuration", windows: [], message: "Waiting for a local quota reading. Active queries are off." }];
  const fix = async () => (await doctor(grokMissing)).find(({ id }) => id === "ring-grok").fix;
  const policy = await put(join(HOME, ".usage-hub/network-policy.json"), { version: 1, mode: "localOnly", vendors: false });
  assert.match(await fix(), /Allow provider queries/);
  await rm(policy);
  await put(join(HOME, ".usage-hub/desktop-connections.json"), { version: 1, sources: { grok: { method: "passive" } } });
  assert.match(await fix(), /collection method/);
  // Switched off on purpose is not a fault.
  await rm(join(HOME, ".usage-hub/desktop-connections.json"));
  await put(join(HOME, ".usage-hub/env"), "USAGE_HUB_DISABLE_PROVIDERS=grok\n");
  assert.equal(sources(await doctor(grokMissing)).status, "ok");
  await rm(join(HOME, ".usage-hub/env"));
  await put(join(HOME, ".usage-hub/desktop-connections.json"), { version: 1, sources: { grok: { mode: "off" } } });
  assert.equal(sources(await doctor(ids.filter(id => id !== "grok").map(ready))).status, "ok");
  assert.ok(!JSON.stringify(checks).includes(SECRETS.go));
});
