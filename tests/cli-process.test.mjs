import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getClaudeCliUsage, normalizeClaudeCliUsage } from "../collector/claude-cli-usage.mjs";
import { readCodexRateLimits } from "../collector/codex-app-server.mjs";

// The fake vendor deliberately finishes its work *after* the reply, on EOF.
// The log records only events and synthetic percentages. No sign-in is needed.
const tool = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const codex = process.argv.includes("app-server");
const profile = codex ? process.env.CODEX_HOME : process.env.CLAUDE_CONFIG_DIR;
const directory = profile || path.join(process.env.HOME, codex ? ".codex" : ".claude");
const value = Number(fs.readFileSync(path.join(directory, "percent"), "utf8"));
const note = event => fs.appendFileSync(path.join(directory,"events"), event + "\n");
const reply = data => process.stdout.write(JSON.stringify(data) + "\n");
note("started");
require("node:readline").createInterface({input:process.stdin}).on("line", line => {
  const request = JSON.parse(line);
  if (request.method === "initialize") reply({id:request.id, result:{}});
  if (request.method === "account/rateLimits/read") {
    reply({id:request.id, result:{rateLimits:{primary:{usedPercent:value}}}});
  }
  if (request.request?.subtype === "get_usage") {
    reply({type:"control_response", response:{request_id:"usage", subtype:"success",
      response:{rate_limits:{seven_day:{utilization:value}}}}});
  }
});
process.stdin.on("end", () => setTimeout(() => note("finished"), 60));
`;

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), "usage-hub-tool-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const binary = join(home, "fixture.cjs");
  await writeFile(binary, "#!" + process.execPath + "\n" + tool, { mode: 0o700 });
  async function profile(name, value) {
    const folder = join(home, name);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "percent"), String(value));
    return folder;
  }
  return { home, binary, profile };
}

const events = folder => readFile(join(folder, "events"), "utf8");

test("Codex callers sharing a profile join one read and let it finish after the reply", async t => {
  const { home, binary, profile } = await fixture(t);
  const main = await profile(".codex", 24);
  const other = await profile("other", 80);
  const read = path => readCodexRateLimits(binary, { HOME: home, CODEX_HOME: path });
  const results = await Promise.all([read(), read(), read(other)]);
  assert.deepEqual(results.map(r => r.rateLimits.primary.usedPercent), [24, 24, 80]);
  assert.equal(await events(main), "started\nfinished\n");
  assert.equal(await events(other), "started\nfinished\n");
});

test("two spellings of one login folder cannot overlap, even through a symlink", async t => {
  const { home, binary, profile } = await fixture(t);
  const main = await profile("account", 41);
  const alias = join(home, "alias");
  await symlink(main, alias, "dir");
  await Promise.all([main, alias].map(CODEX_HOME => readCodexRateLimits(binary, { HOME: home, CODEX_HOME })));
  assert.equal(await events(main), "started\nfinished\nstarted\nfinished\n");
});

test("Claude uses the selected account unless a dedicated sign-in overrides it, with separate caches", async t => {
  const { home, binary, profile } = await fixture(t);
  const main = await profile(".claude", 19);
  const work = await profile("work", 39);
  const usage = await profile("usage", 58);
  const other = await profile("second-home/.claude", 73);
  const read = (dir, explicit, root = home) => getClaudeCliUsage({
    HOME: root, USAGE_HUB_CLAUDE_BIN: binary, CLAUDE_CONFIG_DIR: dir, USAGE_HUB_CLAUDE_SIGNIN_DIR: explicit,
  });
  const results = await Promise.all([read(), read(work), read(work, usage), read(undefined, undefined, join(home, "second-home"))]);
  assert.deepEqual(results.map(r => r.windows[0].usedPercent), [19, 39, 58, 73]);
  for (const path of [main, work, usage, other]) assert.equal(await events(path), "started\nfinished\n");
});

test("Claude's sign-in hint keeps a custom profile path literal in the shell", () => {
  const signedOut = { subscription_type: null, rate_limits_available: false, rate_limits: null };
  const result = normalizeClaudeCliUsage(signedOut, { CLAUDE_CONFIG_DIR: '/profiles/team "A" $(project)!' });
  assert.ok(result.message.includes(String.raw`CLAUDE_CONFIG_DIR="/profiles/team \"A\" \$(project)"'!'"" claude`));
});

test("stopping the collector drains an in-flight CLI and never starts a queued replacement", async t => {
  const { home, profile } = await fixture(t);
  const main = await profile("main", 45);
  // Keep the permanent shutdown state separate from other test cases.
  const { runJsonRpcLineProcess, stopProviderTools } = await import("../collector/cli-process.mjs?shutdown");
  const started = Promise.withResolvers();
  const options = {
    provider: "codex", env: { HOME: home, CODEX_HOME: main }, timeoutMs: 5000,
    onLine: () => started.resolve(), onExit: () => new Error("CLI stopped before responding"),
  };
  const call = runJsonRpcLineProcess(process.execPath, ["-e", String.raw`
    process.stdin.on("end", () => setTimeout(() => {
      require("node:fs").writeFileSync(process.env.CODEX_HOME + "/events", "finished");
    }, 60));
    process.stdin.resume();
    console.log("ready");
  `], options);
  const aborted = assert.rejects(call, { name: "AbortError" });
  await Promise.race([started.promise, call]);
  const replacement = assert.rejects(
    runJsonRpcLineProcess(process.execPath, ["-e", "process.exit(1)"], options),
    { name: "AbortError" },
  );
  await stopProviderTools();
  assert.equal(await events(main), "finished");
  await Promise.all([aborted, replacement]);
  await assert.rejects(runJsonRpcLineProcess(process.execPath, ["-e", ""], options), { name: "AbortError" });
});
