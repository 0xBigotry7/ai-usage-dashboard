import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { askVersion, describeSources, versionFromOutput } from "../collector/source-inventory.mjs";

test("source inventory names paths but never echoes a key, token or account name", async () => {
  const desktop = {
    sources: {
      deepseek: { mode: "on", values: { DEEPSEEK_API_KEY: "sk-from-app" } },
      grok: { mode: "off", values: {} },
    },
  };
  const env = {
    USAGE_HUB_CLAUDE_BIN: "/usr/bin/true",
    USAGE_HUB_CLAUDE_SIGNIN_DIR: "/tmp/claude-profile",
    USAGE_HUB_GROK_BIN: "/usr/bin/true",
    OPENROUTER_API_KEY: "sk-or-from-env",
    GITHUB_COPILOT_USERNAME: "someone",
  };
  const asked = [];
  const sources = await describeSources(desktop, env, {
    ask: async (path, given) => {
      asked.push(path);
      assert.equal(given.OPENROUTER_API_KEY, undefined);
      return "2.1.299 (Claude Code)\n";
    },
  });
  const byId = Object.fromEntries(sources.map(source => [source.id, source]));
  const serialized = JSON.stringify(sources);
  for (const secret of ["sk-from-app", "sk-or-from-env", "someone"]) {
    assert.ok(!serialized.includes(secret), `${secret} must not be reported`);
  }
  const field = (id, key) => byId[id].fields.find(f => f.key === key);
  assert.deepEqual(field("deepseek", "DEEPSEEK_API_KEY"), { key: "DEEPSEEK_API_KEY", set: true, from: "app" });
  assert.deepEqual(field("openrouter", "OPENROUTER_API_KEY"), { key: "OPENROUTER_API_KEY", set: true, from: "env" });
  assert.equal(field("github-copilot", "GITHUB_COPILOT_USERNAME").set, true);
  assert.equal(field("claude", "USAGE_HUB_CLAUDE_BIN").value, "/usr/bin/true");
  assert.equal(field("claude", "USAGE_HUB_CLAUDE_SIGNIN_DIR").value, "/tmp/claude-profile");
  assert.equal(byId.claude.version, "2.1.299");
  assert.equal(byId["claude-fable"].version, "2.1.299");
  // A source that is off is not asked anything.
  assert.equal(byId.grok.mode, "off");
  assert.equal(byId.grok.version, null);
  // Claude and Claude Fable share the binary, so it is asked once.
  assert.deepEqual(asked, ["/usr/bin/true"]);
});

test("a vendor's command line is asked for its version without the keys of other sources", async () => {
  const dir = await mkdtemp(join(tmpdir(), "usage-hub-version-"));
  const fake = join(dir, "grok");
  const seen = join(dir, "environment");
  await writeFile(fake, `#!/bin/sh\nenv > "${seen}"\necho "grok 1.0.116"\n`);
  await chmod(fake, 0o755);
  // macOS checks a new program the first time it runs, for longer than a version
  // question may take when the computer is busy.
  await promisify(execFile)(fake);
  // This is about what the program is given, not how soon it answers.
  const ask = (path, env) => askVersion(path, env, 60_000);
  process.env.DEEPSEEK_API_KEY = "synthetic-key";
  try {
    const sources = await describeSources({}, { ...process.env, USAGE_HUB_GROK_BIN: fake }, { ask });
    assert.equal(sources.find(({ id }) => id === "grok").version, "1.0.116");
    assert.doesNotMatch(await readFile(seen, "utf8"), /DEEPSEEK_API_KEY|synthetic-key/);
  } finally {
    delete process.env.DEEPSEEK_API_KEY;
    await rm(dir, { recursive: true });
  }
});

test("a version is read from what each command line prints", () => {
  assert.equal(versionFromOutput("2.1.299 (Claude Code)"), "2.1.299");
  assert.equal(versionFromOutput("codex-cli 0.179.0-alpha.5.1"), "0.179.0-alpha.5.1");
  assert.equal(versionFromOutput("grok 1.0.116"), "1.0.116");
  assert.equal(versionFromOutput("tool 1.2.3-beta-1."), "1.2.3-beta-1");
  assert.equal(versionFromOutput("no version here"), null);
});

test("transient version failures are not permanently cached and directories are not executed", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "usage-hub-inv-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bin = join(dir, "tool");
  await writeFile(bin, "#!/bin/sh\necho 1.2.3 >&2\n");
  await chmod(bin, 0o755);

  let attempts = 0;
  const flakyAsk = async () => {
    attempts += 1;
    if (attempts === 1) throw new Error("timeout");
    return "tool 3.4.5\n";
  };
  const first = await describeSources({}, { USAGE_HUB_CLAUDE_BIN: bin }, { ask: flakyAsk });
  assert.equal(first.find(s => s.id === "claude").version, null);
  assert.equal(attempts, 1);

  const second = await describeSources({}, { USAGE_HUB_CLAUDE_BIN: bin }, { ask: flakyAsk });
  assert.equal(second.find(s => s.id === "claude").version, "3.4.5");
  assert.equal(attempts, 2);

  // Directories must be skipped without invoking ask.
  let dirAsked = false;
  const dirResult = await describeSources({}, { USAGE_HUB_GROK_BIN: dir }, {
    ask: async () => { dirAsked = true; return "1.0.0"; },
  });
  assert.equal(dirResult.find(s => s.id === "grok").version, null);
  assert.equal(dirAsked, false);

  // askVersion reads stderr when stdout is empty.
  assert.equal(versionFromOutput(await askVersion(bin, process.env, 10_000)), "1.2.3");
});
