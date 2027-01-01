import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describeSources } from "../collector/source-inventory.mjs";
import { isCollected } from "../collector/providers/index.mjs";
import { createToolUpdates, findOpenCode, installation, isNewer } from "../collector/tool-updates.mjs";

// A Mac of its own: nothing here is looked up on the real one or the network.
async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "usage-hub-updates-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const put = async (path, text = "#!/bin/sh\n") => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text);
    await chmod(path, 0o755);
    return path;
  };
  const link = async (target, path) => {
    await mkdir(dirname(path), { recursive: true });
    await symlink(target, path);
    return path;
  };
  await mkdir(home, { recursive: true });
  return { root, home, env: { HOME: home, PATH: join(root, "brew", "bin") }, put, link };
}

function answering(answers, asked = []) {
  return async (url, options) => {
    asked.push(url);
    assert.equal(options.redirect, "error");
    const answer = answers[url];
    if (answer === undefined) throw new Error("offline");
    return new Response(typeof answer === "string" ? answer : JSON.stringify(answer));
  };
}

async function brewed(f, { kind = "Cellar", name, version, tap, bin }) {
  const folder = join(f.root, "brew", kind, name, version);
  const receipt = kind === "Cellar" ? join(folder, "INSTALL_RECEIPT.json") : join(folder, "..", ".metadata", "INSTALL_RECEIPT.json");
  await f.put(receipt, JSON.stringify({ source: { tap } }));
  return f.link(await f.put(join(folder, "bin", bin)), join(f.root, "brew", "bin", bin));
}

test("only a released version that is higher counts as newer", () => {
  assert.equal(isNewer("2.7.0", "2.5.1"), true);
  assert.equal(isNewer("2.10.0", "2.9.9"), true);
  assert.equal(isNewer("3.0", "2.9.9"), true);
  assert.equal(isNewer("2.5.1", "2.5.1"), false);
  assert.equal(isNewer("2.5.0", "2.5.1"), false);
  // Codex inside ChatGPT is a preview, and comes with that app's updates.
  assert.equal(isNewer("0.180.0", "0.180.0-alpha.5.1"), false);
  assert.equal(isNewer("0.181.0", "0.180.0-alpha.5.1"), false);
  assert.equal(isNewer("2.8.0-beta.1", "2.7.0"), false);
  assert.equal(isNewer(undefined, "2.7.0"), false);
  assert.equal(isNewer("<html>", "2.7.0"), false);
});

test("the command and the place to ask follow how a tool was installed", async (t) => {
  const f = await fixture(t);
  const native = await f.link(
    await f.put(join(f.home, ".local/share/claude/versions/2.1.299")), join(f.home, ".local/bin/claude"));
  const claude = await installation("claude", native, f.env);
  assert.equal(claude.command, "claude update");
  assert.equal(claude.url, "https://downloads.claude.ai/claude-code-releases/latest");
  assert.equal(claude.auto, true);
  assert.equal((await installation("claude-fable", native, f.env)).command, "claude update");

  const vendorTap = await brewed(f, { name: "opencode-v2", version: "2.5.1", tap: "anomalyco/tap", bin: "opencode" });
  const openCode = await installation("opencode-local", vendorTap, f.env);
  assert.equal(openCode.command, "brew upgrade opencode-v2");
  assert.equal(openCode.url, "https://raw.githubusercontent.com/anomalyco/homebrew-tap/HEAD/opencode-v2.rb");
  assert.equal(openCode.read('class OpencodeV2 < Formula\n  version "2.7.0"\n'), "2.7.0");

  const cask = await brewed(f, { kind: "Caskroom", name: "claude-code", version: "2.1.300", tap: "homebrew/cask", bin: "claude" });
  const brewedClaude = await installation("claude", cask, f.env);
  assert.equal(brewedClaude.command, "brew upgrade --cask claude-code");
  assert.equal(brewedClaude.url, "https://formulae.brew.sh/api/cask/claude-code.json");
  // Homebrew's copy doesn't update itself, whatever Claude's settings say.
  assert.notEqual(brewedClaude.auto, true);

  const agy = await brewed(f, { kind: "Caskroom", name: "antigravity-cli", version: "1.6.4,99", tap: "homebrew/cask", bin: "agy" });
  assert.equal((await installation("antigravity", agy, f.env)).read('{"version":"1.6.5,6320729260687360"}'), "1.6.5");

  const npm = await f.link(
    await f.put(join(f.root, "node/lib/node_modules/@openai/codex/bin/codex.js")), join(f.root, "node/bin/codex"));
  const codex = await installation("codex", npm, f.env);
  assert.equal(codex.command, "npm install -g @openai/codex@latest");
  assert.equal(codex.url, "https://registry.npmjs.org/@openai%2fcodex/latest");
});

test("nothing is said about a program installed some other way", async (t) => {
  const f = await fixture(t);
  assert.equal(await installation("codex", await f.put(join(f.home, ".codex-cli-b/bin/codex")), f.env), null);
  assert.equal(await installation("grok", join(f.root, "not-there"), f.env), null);
  assert.equal(await installation("deepseek", await f.put(join(f.root, "deepseek")), f.env), null);
  // A formula of the same name from a stranger's list, or another program's.
  assert.equal(await installation("opencode-local",
    await brewed(f, { name: "opencode", version: "1.0.0", tap: "someone/tap", bin: "opencode" }), f.env), null);
  assert.equal(await installation("grok",
    await brewed(f, { name: "grok", version: "0.9.2", tap: "homebrew/core", bin: "grok" }), f.env), null);
  const volta = await f.put(join(f.home, ".volta/tools/image/packages/@openai/codex/lib/node_modules/@openai/codex/bin/codex.js"));
  assert.equal(await installation("codex", volta, f.env), null);
});

test("Claude Code's own settings say whether and from where it updates", async (t) => {
  const f = await fixture(t);
  const path = await f.put(join(f.home, ".local/share/claude/versions/2.1.299"));
  const settings = join(f.home, ".claude/settings.json");
  const state = join(f.home, ".claude.json");
  const read = () => installation("claude", path, f.env);

  // Written by a native install itself, which goes on updating.
  await f.put(state, JSON.stringify({ installMethod: "native", autoUpdates: false, autoUpdatesProtectedForNative: true }));
  assert.equal((await read()).auto, true);
  await f.put(state, JSON.stringify({ installMethod: "native", autoUpdates: false }));
  assert.equal((await read()).auto, false);
  await f.put(state, "{}");
  for (const key of ["DISABLE_AUTOUPDATER", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"]) {
    await f.put(settings, JSON.stringify({ env: { [key]: "1" } }));
    assert.equal((await read()).auto, false, key);
  }
  await f.put(settings, JSON.stringify({ autoUpdatesChannel: "stable" }));
  assert.match((await read()).url, /\/stable$/);
  // From npm too: "latest" would take the user off the channel they chose.
  const npm = await f.put(join(f.root, "node/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe"));
  const packaged = await installation("claude", npm, f.env);
  assert.equal(packaged.url, "https://registry.npmjs.org/@anthropic-ai%2fclaude-code/stable");
  assert.equal(packaged.command, "npm install -g @anthropic-ai/claude-code@stable");
  await f.put(settings, JSON.stringify({ autoUpdatesChannel: "something-new" }));
  assert.equal(await read(), null);
  // `claude update` refuses then, so there is nothing to offer.
  await f.put(settings, JSON.stringify({ env: { DISABLE_UPDATES: "1" } }));
  assert.equal(await read(), null);
});

test("Claude Code's settings are those of the folder it is used with", async (t) => {
  const f = await fixture(t);
  const path = await f.put(join(f.home, ".local/share/claude/versions/2.1.299"));
  const off = JSON.stringify({ env: { DISABLE_AUTOUPDATER: "1" } });
  const auto = async (env) => (await installation("claude", path, { ...f.env, ...env })).auto;
  const work = join(f.home, "work-claude");
  await f.put(join(work, "settings.json"), off);
  assert.equal(await auto({}), true);
  assert.equal(await auto({ CLAUDE_CONFIG_DIR: work }), false);
  await f.put(join(work, "settings.json"), "{}");
  await f.put(join(work, ".claude.json"), JSON.stringify({ autoUpdates: false }));
  assert.equal(await auto({ CLAUDE_CONFIG_DIR: work }), false);

  // A folder that only holds the app's own sign-in says nothing about it.
  await f.put(join(f.home, ".claude/settings.json"), off);
  const signIn = join(f.home, ".usage-hub/claude-profile");
  assert.equal(await auto({ USAGE_HUB_CLAUDE_SIGNIN_DIR: signIn, CLAUDE_CONFIG_DIR: signIn }), false);
  assert.equal(await auto({ USAGE_HUB_CLAUDE_SIGNIN_DIR: signIn, CLAUDE_CONFIG_DIR: join(f.home, ".claude") }), false);
});

test("OpenCode updates itself only when its settings say so", async (t) => {
  const f = await fixture(t);
  const path = await f.put(join(f.home, ".opencode/bin/opencode"));
  const settings = join(f.home, ".config/opencode/opencode.jsonc");
  const auto = async (env = f.env) => (await installation("opencode-local", path, env)).auto;
  assert.equal(await auto(), false);
  for (const [text, expected] of [
    ['{\n  // told, not updated\n  "update": "notify"\n}', false],
    ['{\n  // "update": "auto"\n}', false],
    ['{\n  "model": "x",\n  "update": "auto"\n}', true],
    ['{"model":"x","update":"auto"}', true],
  ]) {
    await f.put(settings, text);
    assert.equal(await auto(), expected, text);
  }
  await f.put(join(f.root, "xdg/opencode/opencode.json"), '{"update":"disable"}');
  assert.equal(await auto({ ...f.env, XDG_CONFIG_HOME: join(f.root, "xdg") }), false);
});

test("a damaged record of the answers is replaced, not passed on", async (t) => {
  const f = await fixture(t);
  const path = await f.put(join(f.home, ".local/bin/agy"));
  const { url } = await installation("antigravity", path, f.env);
  const file = join(f.home, ".usage-hub/tool-updates.json");
  for (const bad of ["1", "true", '"text"', "[]", "null", "{", JSON.stringify({ [url]: "text" })]) {
    await f.put(file, bad);
    const updates = createToolUpdates({ env: f.env, allowed: () => true, fetchImpl: answering({ [url]: { version: "1.6.5" } }) });
    assert.equal((await updates("antigravity", path, "1.6.4"))?.latest, "1.6.5", bad);
    assert.equal(JSON.parse(await readFile(file, "utf8"))[url].latest, "1.6.5", bad);
  }
});

test("the newest version is asked once a day, across restarts, and only when allowed", async (t) => {
  const f = await fixture(t);
  const path = await brewed(f, { name: "opencode-v2", version: "2.5.1", tap: "anomalyco/tap", bin: "opencode" });
  const url = "https://raw.githubusercontent.com/anomalyco/homebrew-tap/HEAD/opencode-v2.rb";
  const asked = [];
  const answers = { [url]: '  version "2.7.0"\n' };
  let time = Date.parse("2026-12-29T09:00:00Z");
  let allowed = false;
  const start = () => createToolUpdates({ env: f.env, now: () => time, allowed: () => allowed, fetchImpl: answering(answers, asked) });
  let updates = start();

  assert.equal(await updates("opencode-local", path, "2.5.1"), null);
  assert.deepEqual(asked, []);

  allowed = true;
  const expected = { name: "OpenCode", installed: "2.5.1", latest: "2.7.0", command: "brew upgrade opencode-v2", auto: false };
  // Two at once wait for one answer.
  assert.deepEqual(await Promise.all([1, 2].map(() => updates("opencode-local", path, "2.5.1"))), [expected, expected]);
  assert.equal(asked.length, 1);

  // Updated: the mark goes without another question.
  assert.equal(await updates("opencode-local", path, "2.7.0"), null);
  updates = start();
  time += 23 * 3_600_000;
  assert.deepEqual(await updates("opencode-local", path, "2.5.1"), expected);
  assert.equal(asked.length, 1);

  time += 2 * 3_600_000;
  answers[url] = '  version "2.8.0"\n';
  assert.equal((await updates("opencode-local", path, "2.5.1")).latest, "2.8.0");
  assert.equal(asked.length, 2);
  const saved = await readFile(join(f.home, ".usage-hub/tool-updates.json"), "utf8");
  assert.ok(!saved.includes(f.home));
});

test("a question without an answer keeps what was known and waits an hour", async (t) => {
  const f = await fixture(t);
  const path = await f.put(join(f.home, ".local/bin/agy"));
  const { url } = await installation("antigravity", path, f.env);
  const asked = [];
  const answers = { [url]: { version: "1.6.5" } };
  let time = Date.parse("2026-12-29T09:00:00Z");
  const updates = createToolUpdates({ env: f.env, now: () => time, allowed: () => true, fetchImpl: answering(answers, asked) });
  assert.equal((await updates("antigravity", path, "1.6.4")).latest, "1.6.5");

  time += 25 * 3_600_000;
  for (const bad of [undefined, "<html>Sign in to this network</html>", { version: "2.0.0-rc.1" }]) {
    answers[url] = bad;
    assert.equal((await updates("antigravity", path, "1.6.4")).latest, "1.6.5");
    const before = asked.length;
    assert.equal((await updates("antigravity", path, "1.6.4")).latest, "1.6.5");
    assert.equal(asked.length, before);
    time += 61 * 60_000;
  }
  assert.equal(asked.length, 4);
});

test("Grok Build is asked itself, without the keys of other sources", async (t) => {
  const f = await fixture(t);
  const path = await f.link(await f.put(join(f.home, ".grok/downloads/grok-1.0.121")), join(f.home, ".local/bin/grok"));
  const calls = [];
  const updates = createToolUpdates({
    env: { ...f.env, DEEPSEEK_API_KEY: "synthetic-key" },
    allowed: () => true,
    fetchImpl: async () => assert.fail("no request of our own"),
    run: async (program, args, env) => {
      calls.push([program, args]);
      assert.equal(env.DEEPSEEK_API_KEY, undefined);
      return '{"currentVersion":"1.0.121","latestVersion":"1.0.122","autoUpdate":true}';
    },
  });
  assert.deepEqual(await updates("grok", path, "1.0.121"),
    { name: "Grok Build", installed: "1.0.121", latest: "1.0.122", command: "grok update", auto: true });
  assert.deepEqual(calls, [[path, ["update", "--check", "--json"]]]);
  assert.ok(!(await readFile(join(f.home, ".usage-hub/tool-updates.json"), "utf8")).includes(f.home));
});

test("OpenCode's program is found where it is installed, unless there are two", async (t) => {
  const f = await fixture(t);
  assert.equal(await findOpenCode(f.env), null);
  const path = await brewed(f, { name: "opencode-v2", version: "2.5.1", tap: "anomalyco/tap", bin: "opencode" });
  assert.equal(await findOpenCode(f.env), path);
  // The same program by another name is still one.
  await f.link(path, join(f.home, ".local/bin/opencode"));
  assert.notEqual(await findOpenCode(f.env), null);
  await f.put(join(f.home, ".opencode/bin/opencode"));
  assert.equal(await findOpenCode(f.env), null);
});

test("the sources report the update only for what is collected", async (t) => {
  const f = await fixture(t);
  const path = await brewed(f, { name: "opencode-v2", version: "2.5.1", tap: "anomalyco/tap", bin: "opencode" });
  const claude = await f.put(join(f.home, ".local/share/claude/versions/2.1.299"));
  const env = { ...f.env, USAGE_HUB_CLAUDE_BIN: claude };
  const asked = [];
  const report = async (options) => {
    asked.length = 0;
    const sources = await describeSources({}, env, {
      ask: async (program) => (program === path ? "opencode v2.5.1\n" : "2.1.299 (Claude Code)\n"),
      updates: async (id, program, version) => { asked.push([id, program, version]); return { latest: "9.0.0" }; },
      ...options,
    });
    return Object.fromEntries(sources.map((source) => [source.id, source]));
  };
  const all = await report({});
  assert.equal(all["opencode-local"].version, "2.5.1");
  assert.deepEqual(all["opencode-local"].update, { latest: "9.0.0" });
  assert.deepEqual(asked.toSorted(), [["claude", claude, "2.1.299"], ["claude-fable", claude, "2.1.299"], ["opencode-local", path, "2.5.1"]]);
  assert.equal(all["opencode-go"].update, undefined);

  // Without records of OpenCode's own, its Go plan's card can still show it.
  const go = await report({ inUse: (id) => id === "opencode-go" });
  assert.deepEqual(asked, [["opencode-local", path, "2.5.1"]]);
  assert.deepEqual(go["opencode-local"].update, { latest: "9.0.0" });

  const none = await report({ inUse: () => false });
  assert.deepEqual(asked, []);
  assert.equal(none["opencode-local"].version, null);
  assert.equal((await report({ updates: null }))["opencode-local"].version, null);

  // Switched off, or read from local files alone, no program is run for it,
  // not for the Go plan's card either.
  for (const [choice, more] of [[{ mode: "on", method: "passive" }, {}], [{ mode: "off" }, {}],
    [undefined, { USAGE_HUB_DISABLE_PROVIDERS: "opencode-local" }]]) {
    const run = [];
    await describeSources({ sources: { "opencode-local": choice } }, { ...env, ...more }, {
      ask: async (program) => { run.push(program); return "opencode v2.5.1\n"; },
      updates: async () => null,
    });
    assert.ok(!run.includes(path), JSON.stringify([choice, more]));
  }
});

test("each source is looked up with its own settings", async (t) => {
  const f = await fixture(t);
  const claude = await f.put(join(f.home, ".local/share/claude/versions/2.1.299"));
  const seen = {};
  await describeSources({ sources: { claude: { mode: "on", values: { USAGE_HUB_CLAUDE_BIN: claude, CLAUDE_CONFIG_DIR: "/tmp/work" } } } }, f.env, {
    ask: async () => "2.1.299 (Claude Code)\n",
    updates: async (id, program, version, env) => { seen[id] = env.CLAUDE_CONFIG_DIR; return null; },
  });
  assert.equal(seen.claude, "/tmp/work");
});

test("a source counts as collected by its switch, its set-up or an account of its own", () => {
  const env = { HOME: "/nonexistent", PATH: "/nonexistent" };
  const extra = { key: "w1", values: { CODEX_HOME: "/tmp/codex-work" } };
  const collected = (desktop, more = {}) => isCollected("codex", { sources: { codex: desktop } }, { ...env, ...more });
  assert.equal(collected({ mode: "on" }), true);
  assert.equal(collected({ mode: "auto", accounts: [extra] }), true);
  assert.equal(collected({ mode: "off", accounts: [extra] }), false);
  assert.equal(collected({ mode: "auto", accounts: [extra] }, { USAGE_HUB_DISABLE_PROVIDERS: "codex" }), false);
  // Go without a key is not in use, so OpenCode is not looked for on its account.
  assert.equal(isCollected("opencode-go", {}, env), false);
});
