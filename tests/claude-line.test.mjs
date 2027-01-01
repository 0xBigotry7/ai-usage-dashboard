import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { claudeCards, claudeLine, claudeLineIsOn, claudeLines, turnOff, turnOn, turnOnByItself } from "../collector/claude-line.mjs";
import { claudeLimitsFile, readClaudeQuota } from "../collector/claude-quota.mjs";
import { CLAUDE_HANDS_OVER, CLAUDE_NO_LIMITS, CLAUDE_OLD_LIMITS, collectByMethod } from "../collector/collection-method.mjs";
import { collectLocalProviders, providerAdapters } from "../collector/providers/index.mjs";
import { signed } from "./signed.mjs";

const skip = process.platform === "win32";
const root = fileURLToPath(new URL("..", import.meta.url));
const PATH = "/usr/bin:/bin";
// No rules of an organization, whatever this computer has.
const free = { system: { folder: "/nonexistent" } };
const HOUR = 3600;
const seconds = () => Math.floor(Date.now() / 1000);

// For a folder that a call of a moment ago may still be saving into.
const stillSaving = { recursive: true, force: true, maxRetries: 10, retryDelay: 50 };

async function home(t) {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "burnrings-line-")));
  t.after(() => rm(folder, stillSaving));
  const env = { HOME: folder, PATH };
  await mkdir(join(folder, ".claude/projects"), { recursive: true });
  return { env, settings: join(folder, ".claude/settings.json") };
}

const backupOf = settings => `${settings}.burnrings-backup`;
const command = async settings => JSON.parse(await readFile(settings, "utf8")).statusLine?.command;
const exists = path => lstat(path).then(() => true, () => false);

// Everything under a folder with its content, to show that nothing moved.
async function everything(folder) {
  const entries = await readdir(folder, { recursive: true, withFileTypes: true });
  return Object.fromEntries(await Promise.all(entries.map(async entry => {
    const path = join(entry.parentPath, entry.name);
    return [path.slice(folder.length), entry.isFile() ? await readFile(path, "latin1") : entry.isSymbolicLink() ? "link" : "folder"];
  })));
}

const session = (limits = {}, extra = {}) => JSON.stringify({
  cwd: "/private/fixture-folder", session_id: "fixture-session", session_name: "é 圆环 \"rate_limits\":{\"five_hour\":{\"used_percentage\":99,\"resets_at\":9}}",
  transcript_path: "/private/fixture-folder/log.jsonl", model: { id: "fixture-model" }, cost: { total_cost_usd: 12.34 },
  rate_limits: {
    five_hour: { used_percentage: 23.5, resets_at: seconds() + 2 * HOUR },
    seven_day: { used_percentage: 41.2, resets_at: seconds() + 90 * HOUR },
    spend_limit: { used_percentage: 62, resets_at: seconds() + HOUR, used_usd: 314.12 },
    ...limits,
  }, ...extra,
});

// As Claude Code runs it: a shell, the session on stdin.
function draw(line, env, input, shell = "/bin/sh") {
  const { stdout, stderr, status } = spawnSync(shell, ["-c", line], { env, input, maxBuffer: 32 * 1024 * 1024 });
  return { out: stdout.toString("latin1"), err: stderr.toString(), status };
}

function cli(env, ...words) {
  const { stdout, status } = spawnSync(process.execPath, [join(root, "bin/cli.mjs"), "claude-statusline", ...words], { env, encoding: "utf8" });
  return [status, stdout];
}

async function saved(env, done = () => true) {
  const path = await claudeLimitsFile(env);
  for (let tries = 0; tries < 200; tries += 1) {
    const text = await readFile(path, "utf8").catch(() => "");
    if (text && done(JSON.parse(text))) return JSON.parse(text);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  return null;
}
const settled = () => new Promise(resolve => setTimeout(resolve, 250));

test("looking writes nothing", { skip }, async t => {
  const { env, settings } = await home(t);
  await writeFile(settings, '{"model":"x"}');
  const before = await everything(env.HOME);
  assert.deepEqual(await claudeLine(env, free), { state: "off", own: false });
  assert.deepEqual(Object.keys(await claudeLines({}, env, free)), ["claude"]);
  await claudeLineIsOn(env);
  const claude = providerAdapters.find(({ id }) => id === "claude");
  await collectByMethod(claude, "default", env, () => assert.fail("Claude was asked"));
  cli(env);
  assert.deepEqual(await everything(env.HOME), before);
});

test("the line goes into the file's own layout, and Undo gives the same bytes back", { skip }, async t => {
  const { env, settings } = await home(t);
  const own = '"statusLine": {"type": "command", "command": "~/.claude/mine.sh \\u00e9\\/", "padding": 2}';
  for (const [name, text] of Object.entries({
    "two spaces": '{\n  "model": "opus",\n  "permissions": {\n    "allow": ["Bash(ls:*)", "}{\\"]["]\n  }\n}\n',
    "four spaces, no end": '{\n    "b": 1.50,\n    "a": [1,2 , 3]\n}',
    "tabs": '{\n\t"env": {"KEY": "\\u5706"},\n\n\t"z": null\n}\n',
    "one line": '{"model":"opus","n":1e3}',
    "one line with spaces": '{ "model" : "opus", "x": {} }\n',
    "Windows line ends": '{\r\n  "model": "opus"\r\n}\r\n',
    "empty object": "{}",
    "empty object over lines": "{\n}\n",
    "the same name twice": '{"model": "a", "model": "b"}',
    "own line": `{\n  "a": 1,\n  ${own},\n  "b": 2\n}\n`,
    "own line on one line": `{${own}}`,
    "own line twice": `{"statusLine": {"type":"command","command":"old"}, ${own}}`,
    "own line with its command twice": '{"statusLine":{"type":"command","command":"old","command":"new"}}',
  })) {
    await t.test(name, async () => {
      await writeFile(settings, text, { mode: 0o644 });
      await chmod(settings, 0o640);
      const was = JSON.parse(text);
      assert.equal((await turnOn(env, free)).state, "on");
      const changed = await readFile(settings, "utf8");
      const now = JSON.parse(changed);
      assert.match(now.statusLine.command, /claude-statusline\.sh/);
      assert.deepEqual({ ...now, statusLine: null }, { ...was, statusLine: null });
      if (was.statusLine) {
        assert.deepEqual({ ...now.statusLine, command: null }, { ...was.statusLine, command: null });
        assert.ok(now.statusLine.command.includes(was.statusLine.command));
      } else if (Object.keys(was).length) {
        // Everything that was there stands where it stood.
        const end = text.trimEnd().slice(0, -1).trimEnd();
        assert.ok(changed.startsWith(end), changed);
      }
      assert.equal(/\n/.test(changed.trim()), /\n/.test(text.trim()) || text === "{}", changed);
      if (text.includes("\r\n")) assert.doesNotMatch(changed, /[^\r]\n/);
      assert.equal(await readFile(backupOf(settings), "utf8"), text);
      assert.equal((await stat(backupOf(settings))).mode & 0o777, 0o600);
      assert.equal((await stat(settings)).mode & 0o777, 0o640);

      assert.deepEqual(await turnOff(env, free), { state: "off", own: Boolean(was.statusLine) });
      assert.equal(await readFile(settings, "utf8"), text);
      assert.equal((await stat(settings)).mode & 0o777, 0o640);
      assert.deepEqual(await readdir(dirname(settings)), ["projects", "settings.json"]);
      assert.deepEqual(await readdir(join(env.HOME, ".usage-hub")), ["claude-line-touched"]);
    });
  }
});

test("without a settings file one is made, and Undo takes it away", { skip }, async t => {
  const { env, settings } = await home(t);
  const before = await everything(env.HOME);
  assert.deepEqual(await turnOn(env, free), { state: "on", own: false, heard: false });
  assert.equal((await stat(settings)).mode & 0o777, 0o600);
  assert.equal(await exists(backupOf(settings)), false);
  await turnOff(env, free);
  await rm(join(env.HOME, ".usage-hub"), { recursive: true });
  assert.deepEqual(await everything(env.HOME), before);
  // Not even Claude Code's folder.
  await rm(join(env.HOME, ".claude"), { recursive: true });
  await writeFile(join(env.HOME, ".claude.json"), "{}");
  assert.equal((await turnOn(env, free)).state, "on");
  assert.equal((await stat(join(env.HOME, ".claude"))).mode & 0o777, 0o700);
});

test("what Claude Code saved in the meantime stays after Undo", { skip }, async t => {
  const { env, settings } = await home(t);
  for (const [text, later, expected] of [
    ['{\n  "a": 1\n}\n', now => ({ ...now, model: "new" }), { a: 1, model: "new" }],
    ["{}", now => now, {}],
    [null, now => ({ ...now, model: "new" }), { model: "new" }],
    ['{"statusLine":{"type":"command","command":"mine \\/ \\u00e9"}}', now => ({ first: 1, ...now }),
      { first: 1, statusLine: { type: "command", command: "mine / é" } }],
  ]) {
    await rm(settings, { force: true });
    if (text !== null) await writeFile(settings, text);
    await turnOn(env, free);
    // Claude Code writes the whole file again, in a layout of its own.
    await writeFile(settings, JSON.stringify(later(JSON.parse(await readFile(settings, "utf8"))), null, 2));
    assert.equal((await turnOff(env, free)).message, undefined);
    const after = await readFile(settings, "utf8");
    assert.deepEqual(JSON.parse(after), expected);
    if (text?.includes("mine")) assert.ok(after.includes('"mine \\/ \\u00e9"'), after);
  }
  // Without the backup, too.
  await writeFile(settings, '{"statusLine":{"type":"command","command":"mine"},"a":1}');
  await turnOn(env, free);
  await rm(backupOf(settings));
  await turnOff(env, free);
  assert.equal(await readFile(settings, "utf8"), '{"statusLine":{"type":"command","command":"mine"},"a":1}');
});

test("a line that was changed by hand is left alone, and the answer says so", { skip }, async t => {
  const { env, settings } = await home(t);
  await writeFile(settings, '{"a": 1}');
  await turnOn(env, free);
  const edited = (await readFile(settings, "utf8")).replace(">/dev/null", "| tee ~/log");
  await writeFile(settings, edited);
  const answer = await turnOff(env, free);
  assert.equal(answer.state, "changed");
  assert.match(answer.message, /changed since/);
  assert.equal(await readFile(settings, "utf8"), edited);
  assert.deepEqual(await turnOn(env, free), answer);
  assert.equal(await readFile(settings, "utf8"), edited);

  // Another line in its place: theirs. Said once, and then it is simply off.
  await writeFile(settings, '{"statusLine":{"type":"command","command":"theirs"}}');
  assert.match((await turnOff(env, free)).message, /changed since/);
  assert.deepEqual(await turnOff(env, free), { state: "off", own: true });
  assert.equal(await command(settings), "theirs");
});

test("a link is followed, and CLAUDE_CONFIG_DIR is where the settings are", { skip }, async t => {
  const { env, settings } = await home(t);
  const real = join(env.HOME, "dotfiles/claude.json");
  await mkdir(dirname(real));
  await writeFile(real, '{"a":1}');
  await symlink(real, settings);
  await turnOn(env, free);
  assert.ok((await lstat(settings)).isSymbolicLink());
  assert.match(await readFile(real, "utf8"), /claude-statusline/);
  assert.deepEqual(await readdir(dirname(real)), ["claude.json"], "the backup stays out of a folder that may be shared");
  assert.ok(await exists(backupOf(settings)));
  await turnOff(env, free);
  assert.equal(await readFile(real, "utf8"), '{"a":1}');
  assert.ok((await lstat(settings)).isSymbolicLink());

  await rm(real);
  assert.equal((await turnOn(env, free)).state, "blocked", "a link that leads nowhere");
  assert.equal(await exists(real), false);

  const work = { ...env, CLAUDE_CONFIG_DIR: join(env.HOME, "work é") };
  await mkdir(work.CLAUDE_CONFIG_DIR);
  await turnOn(work, free);
  assert.match(await command(join(work.CLAUDE_CONFIG_DIR, "settings.json")), /claude-statusline/);
  // In Claude Code the variable may be written otherwise; the folder is the same.
  for (const folder of [work.CLAUDE_CONFIG_DIR, `${work.CLAUDE_CONFIG_DIR}/`, join(env.HOME, ".claude/../work é")]) {
    await writeFile(await claudeLimitsFile(work), "");
    draw(await command(join(work.CLAUDE_CONFIG_DIR, "settings.json")), { ...work, CLAUDE_CONFIG_DIR: folder }, session());
    assert.ok(await saved(work), folder);
  }
  assert.equal(await exists(await claudeLimitsFile(env)), false, "the other account's limits");
});

test("nothing is changed where it must not be, and the reason is given", { skip: skip || process.getuid?.() === 0 }, async t => {
  const { env, settings } = await home(t);
  const managed = { folder: join(env.HOME, "company") };
  const folder = dirname(settings);
  const rules = async (text, name = "managed-settings.json") => {
    await mkdir(dirname(join(managed.folder, name)), { recursive: true });
    await writeFile(join(managed.folder, name), text);
  };
  for (const [name, text, reason, prepare, restore] of [
    ["a comment", '{\n  // mine\n  "a": 1\n}', /not valid JSON/],
    ["a comma too many", '{"a":1,}', /not valid JSON/],
    ["an empty file", "", /not valid JSON/],
    ["a list", "[]", /not valid JSON/],
    ["bytes that are no text", Buffer.from('{"a":"\xff"}', "latin1"), /not valid JSON/],
    ["a byte order mark", '\ufeff{"a":1}', /not valid JSON/],
    ["an unknown kind of line", '{"statusLine":{"type":"widget","command":"x"}}', /does not know/],
    ["a line without a command", '{"statusLine":null}', /does not know/],
    ["hooks switched off", '{"disableAllHooks":true}', /switch off hooks/],
    ["a read-only file", '{"a":1}', /cannot be changed/, () => chmod(settings, 0o444), () => chmod(settings, 0o644)],
    ["a read-only folder", '{"a":1}', /cannot be changed/, () => chmod(folder, 0o555), () => chmod(folder, 0o755)],
    ["an unreadable file", '{"a":1}', /cannot be changed/, () => chmod(settings, 0o200), () => chmod(settings, 0o644)],
    ["a company's line", "{}", /organization/, () => rules('{"statusLine":{"type":"command","command":"c"}}')],
    ["only a company's hooks", "{}", /organization/, () => rules('{"allowManagedHooksOnly":true}', "managed-settings.d/10-a.json")],
    ["a company's file that cannot be read", "{}", /organization/, () => rules("{")],
  ]) {
    await t.test(name, async () => {
      await rm(managed.folder, { recursive: true, force: true });
      await writeFile(settings, text);
      await prepare?.();
      try {
        for (const act of [claudeLine, turnOn]) {
          const answer = await act(env, { system: managed });
          assert.equal(answer.state, "blocked");
          assert.match(answer.message, reason);
        }
      } finally {
        await restore?.();
      }
      assert.deepEqual(await readFile(settings), Buffer.from(text));
      assert.equal(await exists(join(env.HOME, ".usage-hub")), false);
      assert.deepEqual(await readdir(folder), ["projects", "settings.json"]);
    });
  }
  // What it sends from Anthropic's servers, as Claude Code keeps it.
  await rm(managed.folder, { recursive: true, force: true });
  const sent = join(folder, "remote-settings.json");
  await writeFile(sent, '{"allowManagedHooksOnly":true}');
  assert.match((await turnOn(env, { system: managed })).message, /organization/);
  await rm(sent);
  // Other rules of a company are no obstacle.
  await rules('{"permissions":{"deny":["Read(.env)"]}}');
  await writeFile(settings, "{}");
  assert.equal((await turnOn(env, { system: managed })).state, "on");
});

test("macOS: a locked file and a configuration profile", { skip: process.platform !== "darwin" }, async t => {
  const { env, settings } = await home(t);
  await writeFile(settings, '{"a":1}');
  execFileSync("/usr/bin/chflags", ["uchg", settings]);
  try {
    const answer = await turnOn(env, free);
    assert.match(answer.message, /cannot be changed/);
  } finally {
    execFileSync("/usr/bin/chflags", ["nouchg", settings]);
  }
  assert.equal(await readFile(settings, "utf8"), '{"a":1}');
  assert.deepEqual(await readdir(dirname(settings)), ["projects", "settings.json"]);

  const profile = join(env.HOME, "com.anthropic.claudecode.plist");
  await writeFile(profile, '{"allowManagedHooksOnly":true}');
  execFileSync("/usr/bin/plutil", ["-convert", "binary1", profile]);
  assert.match((await claudeLine(env, { system: { folder: "/nonexistent", profiles: [profile] } })).message, /organization/);
});

test("a full disk, at whatever step, leaves everything as it was", { skip }, async t => {
  const { env, settings } = await home(t);
  await writeFile(settings, '{"a":1}', { mode: 0o644 });
  const before = { ...await everything(env.HOME), "/.usage-hub": "folder" };
  // One write fails after the other, halfway through its text.
  for (let step = 1; ; step += 1) {
    let writes = 0;
    const write = async (to, text, options) => {
      writes += 1;
      if (writes < step) return writeFile(to, text, options);
      await writeFile(to, text.slice(0, text.length / 2), options);
      throw Object.assign(new Error("no space"), { code: "ENOSPC" });
    };
    const answer = await turnOn(env, { ...free, write });
    if (answer.state === "on") {
      assert.equal(step, 6);
      break;
    }
    assert.equal(answer.state, "off");
    assert.match(answer.message, /disk is full/);
    assert.deepEqual(await everything(env.HOME), before);
  }
  const on = await everything(env.HOME);
  const full = async (to, text, options) => {
    await writeFile(to, text.slice(0, 1), options);
    throw Object.assign(new Error("no space"), { code: "ENOSPC" });
  };
  const answer = await turnOff(env, { ...free, write: full });
  assert.equal(answer.state, "on");
  assert.match(answer.message, /disk is full/);
  assert.deepEqual(await everything(env.HOME), on);
});

test("pressed twice, in two windows and two programs at once, it is done once", { skip }, async t => {
  const { env, settings } = await home(t);
  const text = '{"statusLine":{"type":"command","command":"mine"}}';
  await writeFile(settings, text);
  const source = new URL("../collector/claude-line.mjs", import.meta.url).href;
  const elsewhere = action => {
    const child = spawn(process.execPath, ["--input-type=module", "-e",
      `import { ${action} } from ${JSON.stringify(source)}; console.log(JSON.stringify(await ${action}(process.env, ${JSON.stringify(free)})))`],
    { env, stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", data => { out += data; });
    return once(child, "close").then(() => JSON.parse(out));
  };
  for (let round = 0; round < 3; round += 1) {
    const on = await Promise.all([...Array.from({ length: 8 }, () => turnOn(env, free)), ...Array.from({ length: 4 }, () => elsewhere("turnOn"))]);
    for (const answer of on) assert.deepEqual(answer, { state: "on", own: true, heard: false });
    assert.equal((await command(settings)).match(/claude-statusline\.sh ]/g).length, 1);
    assert.equal(await readFile(backupOf(settings), "utf8"), text);
    const off = await Promise.all([...Array.from({ length: 8 }, () => turnOff(env, free)), ...Array.from({ length: 4 }, () => elsewhere("turnOff"))]);
    for (const answer of off) assert.deepEqual(answer, { state: "off", own: true });
    assert.equal(await readFile(settings, "utf8"), text);
  }
  assert.deepEqual(await readdir(dirname(settings)), ["projects", "settings.json"]);
  // A lock left by a program that was cut off holds nobody up for long.
  const lock = join(env.HOME, ".usage-hub/claude-line.lock");
  await writeFile(lock, "");
  await utimes(lock, seconds() - 60, seconds() - 60);
  assert.equal((await turnOn(env, free)).state, "on");
});

test("a change Claude Code makes at the same moment is not overwritten", { skip }, async t => {
  const { env, settings } = await home(t);
  await writeFile(settings, '{"a":1}');
  const write = async (to, text, options) => {
    await writeFile(to, text, options);
    // After the settings were read, before the new ones take their place.
    if (typeof to !== "string") {
      await writeFile(`${settings}.claude`, '{"a":2}');
      await rename(`${settings}.claude`, settings);
    }
  };
  const answer = await turnOn(env, { ...free, write });
  assert.match(answer.message, /same moment/);
  assert.equal(await readFile(settings, "utf8"), '{"a":2}');
  // The same with no file before.
  await rm(settings);
  assert.match((await turnOn(env, { ...free, write })).message, /same moment/);
  assert.equal(await readFile(settings, "utf8"), '{"a":2}');
  assert.deepEqual(await readdir(dirname(settings)), ["projects", "settings.json"]);
});

const SHELLS = ["/bin/sh", "/bin/bash", "/bin/dash", "/bin/zsh"];

test("an own status line gets the same input and shows the same, with its exit code and colours", { skip }, async t => {
  const { env, settings } = await home(t);
  const shells = [];
  for (const shell of SHELLS) if (await exists(shell)) shells.push(shell);
  const big = session({}, { padding: "ü".repeat(300_000) });
  const seen = join(env.HOME, "seen");
  for (const [name, own] of Object.entries({
    "reads everything": `cat > "${seen}"; printf '\\033[32mgreen\\033[0m\\n\\033]8;;https://example.com\\alink\\033]8;;\\a\\n'`,
    "reads nothing": "echo hello",
    "fails": "cat; exit 3",
    "writes errors": "echo oops >&2; echo fine; false",
    "a comment at the end": "echo one; echo two # the end",
    "a pipe and quotes": `head -c 20 | tr '{' "'"; echo "$COLUMNS" '\\'`,
    "several lines": "if true; then\n  echo yes\nfi\n",
    "text after the command": "cat <<'END' | wc -l\na\nb\nEND",
    "a program that is missing": "no-such-program-here",
    "broken": "echo 'unfinished",
    "a text without its end": "cat <<END\nhello",
    "only a comment": "# later",
    "a backslash at the end": "echo a\\\\",
    "a word of its own": "alias burnrings-mine=\"printf ok\"\nburnrings-mine",
    "tidying up at the end": "t=x\ntrap 'echo \"$t\"' EXIT\necho hi; exit 4",
  })) {
    await writeFile(settings, JSON.stringify({ statusLine: { type: "command", command: own } }));
    assert.equal((await turnOn(env, free)).state, "on");
    const line = await command(settings);
    for (const shell of shells) {
      for (const input of [session(), `${session()}\n\n`, "", "not JSON", big]) {
        const inside = { ...env, COLUMNS: "76" };
        const alone = draw(own, inside, input, shell);
        const before = await readFile(seen, "utf8").catch(() => null);
        const through = draw(line, inside, input, shell);
        assert.equal(through.out, alone.out, `${name} in ${shell}`);
        // A shell names the line a fault is on, which has moved.
        assert.equal(Boolean(through.err), Boolean(alone.err), through.err);
        assert.equal(name === "broken" || through.status === alone.status, true, `${name} in ${shell}: ${through.status}`);
        assert.equal(await readFile(seen, "utf8").catch(() => null), before);
      }
    }
    await rm(seen, { force: true });
    await turnOff(env, free);
  }
});

test("an own status line that reads late gets all of a large input", { skip }, async t => {
  const { env, settings } = await home(t);
  await writeFile(settings, JSON.stringify({ statusLine: { type: "command", command: "sleep 0.5; wc -c" } }));
  await turnOn(env, free);
  const input = session({}, { padding: "x".repeat(600_000) });
  assert.equal(Number(draw(await command(settings), env, input).out), Buffer.byteLength(input));
});

test("Undo right after a reply leaves nothing behind", { skip }, async t => {
  const { env, settings } = await home(t);
  await writeFile(settings, "{}");
  for (let round = 0; round < 15; round += 1) {
    await turnOn(env, free);
    draw(await command(settings), env, session());
    await new Promise(resolve => setTimeout(resolve, round));
    assert.deepEqual(await turnOff(env, free), { state: "off", own: false });
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.deepEqual(await readdir(join(env.HOME, ".usage-hub")), ["claude-line-touched"], `round ${round}`);
  }
});

test("with BurnRings moved or gone and no Node, the own line goes on without a word", { skip }, async t => {
  const { env, settings } = await home(t);
  await writeFile(settings, JSON.stringify({ statusLine: { type: "command", command: "wc -c; exit 4" } }));
  await turnOn(env, free);
  const line = await command(settings);
  // Nothing in it, or in the file it runs, leads to BurnRings or Node.
  const helper = await readFile(join(env.HOME, ".usage-hub/claude-statusline.sh"), "utf8");
  for (const text of [line, helper.replace(/^ *#.*$/gm, "")]) assert.doesNotMatch(text, /node|\.app|npm|collector/i);
  const input = session();
  const expected = draw("wc -c; exit 4", env, input);
  assert.deepEqual(draw(line, env, input), expected);
  for (const change of [
    () => chmod(join(env.HOME, ".usage-hub/claude-statusline.sh"), 0o000),
    () => rm(join(env.HOME, ".usage-hub/claude-limits"), stillSaving),
    () => rm(join(env.HOME, ".usage-hub"), stillSaving),
  ]) {
    await change();
    assert.deepEqual(draw(line, env, input), expected);
  }
  assert.equal((await claudeLine(env, free)).state, "off", "nothing is handed over any more");
  assert.equal(await claudeLineIsOn(env), false);
  assert.equal(await exists(join(env.HOME, ".usage-hub")), false, "and nothing is made again");
  // Pressing again repairs it, and Undo still knows the line.
  assert.equal((await turnOn(env, free)).state, "on");
  assert.equal(await command(settings), line);
  await turnOff(env, free);
  assert.equal(await command(settings), "wc -c; exit 4");
  // Without an own line nothing is shown either way.
  await writeFile(settings, "{}");
  await turnOn(env, free);
  const alone = await command(settings);
  assert.deepEqual(draw(alone, env, input), { out: "", err: "", status: 0 });
  await rm(join(env.HOME, ".usage-hub"), stillSaving);
  assert.deepEqual(draw(alone, env, input), { out: "", err: "", status: 0 });
});

test("only the limits and the time are kept", { skip }, async t => {
  const { env, settings } = await home(t);
  await turnOn(env, free);
  const line = await command(settings);
  const from = seconds();
  draw(line, env, session());
  const reading = await saved(env);
  assert.deepEqual(Object.keys(reading), ["capturedAt", "rateLimits"]);
  assert.ok(reading.capturedAt >= from && reading.capturedAt <= seconds());
  assert.deepEqual(Object.entries(reading.rateLimits).map(([id, limit]) => [id, Object.keys(limit), limit.used_percentage]), [
    ["five_hour", ["used_percentage", "resets_at"], 23.5], ["seven_day", ["used_percentage", "resets_at"], 41.2],
  ]);
  const file = await claudeLimitsFile(env);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  await settled();
  assert.deepEqual(await readdir(dirname(file)), [file.split("/").at(-1)]);
  const all = JSON.stringify(await everything(env.HOME));
  for (const secret of ["fixture-folder", "fixture-session", "fixture-model", "12.34", "314.12"]) assert.ok(!all.includes(secret), secret);
  const quota = await readClaudeQuota(file);
  assert.deepEqual(quota.windows.map(window => [window.id, window.usedPercent]), [["five_hour", 23.5], ["weekly", 41.2]]);
  assert.equal((await claudeLine(env, free)).heard, true);

  // Any layout of the input, and input without limits.
  await writeFile(file, "");
  draw(line, env, JSON.stringify(JSON.parse(session({ five_hour: { resets_at: seconds() + HOUR, used_percentage: 0 } })), null, 2));
  assert.deepEqual(Object.values((await saved(env)).rateLimits).map(limit => limit.used_percentage), [0, 41.2]);
  await writeFile(file, "");
  for (const input of ["", "{}", "x", '{"rate_limits":null}', '{"rate_limits":{}}', '{"session_name":"rate_limits"}',
    session({ five_hour: null, seven_day: { used_percentage: null, resets_at: 5 } }), session().slice(0, 300)]) draw(line, env, input);
  await settled();
  assert.equal(await readFile(file, "utf8"), "");
});

test("the time is that of the reply, and an older session does not turn the ring back", { skip }, async t => {
  const { env, settings } = await home(t);
  await turnOn(env, free);
  const line = await command(settings);
  const file = await claudeLimitsFile(env);
  const five = used => ({ five_hour: { used_percentage: used, resets_at: 4_000_000_000 }, seven_day: undefined });
  const cache = (ago, ttl = "1h") => ({ prompt_cache: { warm: true, last_miss_cause: { causes: [] }, ttl, expires_at: seconds() - ago + (ttl === "1h" ? 3600 : 300) } });
  const used = reading => reading.rateLimits.five_hour.used_percentage;

  draw(line, env, session(five(50), cache(600)));
  const first = await saved(env);
  assert.ok(Math.abs(seconds() - 600 - first.capturedAt) <= 2, "ten minutes ago, as the cache says");
  draw(line, env, session(five(60), cache(120, "5m")));
  const second = await saved(env, reading => used(reading) === 60);
  assert.ok(Math.abs(seconds() - 120 - second.capturedAt) <= 2);
  // The first session is drawn again while it rests.
  draw(line, env, session(five(50), cache(600)));
  await settled();
  assert.deepEqual(await saved(env), second);

  // Nothing new within a minute is not written again; something new at once.
  await writeFile(file, JSON.stringify({ capturedAt: seconds() - 30, rateLimits: { five_hour: { used_percentage: 60, resets_at: 4_000_000_000 } } }));
  const { ino } = await stat(file);
  draw(line, env, session(five(60)));
  await settled();
  assert.equal((await stat(file)).ino, ino);
  draw(line, env, session(five(61)));
  assert.ok(await saved(env, reading => used(reading) === 61));
  await writeFile(file, JSON.stringify({ capturedAt: seconds() - 70, rateLimits: { five_hour: { used_percentage: 61, resets_at: 4_000_000_000 } } }));
  draw(line, env, session(five(61)));
  assert.ok(await saved(env, reading => reading.capturedAt >= seconds() - 5));
  // A time still to come, or a file that was cut off, does not stop it for good.
  for (const text of [JSON.stringify({ capturedAt: seconds() + 9999, rateLimits: {} }), '{"captu']) {
    await writeFile(file, text);
    draw(line, env, session(five(5)));
    for (let tries = 0; tries < 50 && await readFile(file, "utf8") === text; tries += 1) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(used(await saved(env)), 5);
  }
});

test("the ring follows what was handed over, and the card says what updates it", { skip }, async t => {
  const { env, settings } = await home(t);
  const claude = providerAdapters.find(({ id }) => id === "claude");
  const card = async (now = Date.now(), extra = false, own = env) =>
    (await collectByMethod(claude, "default", own, () => assert.fail("Claude was asked"), now, extra))[0];
  const weekly = reading => reading.windows.find(window => window.id === "weekly")?.usedPercent;
  await writeFile(join(env.HOME, ".claude/projects/a.jsonl"), `${JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(),
    requestId: "r", message: { id: "m", model: "claude-opus-5-5", usage: { input_tokens: 5, output_tokens: 5 } } })}\n`);
  assert.equal((await card()).message, CLAUDE_NO_LIMITS);
  await writeFile(join(env.HOME, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "a" }, cachedUsageUtilization: {
    fetchedAtMs: Date.now() - 50 * 60_000, accountUuid: "a",
    utilization: { seven_day: { utilization: 30, resets_at: new Date(Date.now() + 90 * 3600_000).toISOString() } },
  } }));
  assert.deepEqual([(await card()).message, weekly(await card())], [CLAUDE_OLD_LIMITS, 30]);
  await turnOn(env, free);
  assert.deepEqual([(await card()).message, weekly(await card())], [CLAUDE_HANDS_OVER, 30]);
  draw(await command(settings), env, session());
  await saved(env);
  const fresh = await card();
  assert.deepEqual([fresh.message, weekly(fresh), fresh.sourceKind], [null, 41.2, "status_line"]);
  const later = await card(Date.now() + 60 * 60_000);
  assert.deepEqual([later.message, weekly(later)], [CLAUDE_HANDS_OVER, 41.2]);
  // An account whose Claude folder is not known gets nothing of it.
  assert.deepEqual((await card(Date.now(), true)).windows, []);
  const work = { ...env, CLAUDE_CONFIG_DIR: join(env.HOME, "work") };
  await mkdir(work.CLAUDE_CONFIG_DIR);
  assert.deepEqual((await card(Date.now(), true, work)).windows, []);
});

test("each Claude account of this computer has a line of its own", { skip }, async t => {
  const { env } = await home(t);
  const work = join(env.HOME, "work");
  await mkdir(join(work, "projects"), { recursive: true });
  const desktop = { sources: { claude: { mode: "on", accounts: [
    { key: "w1", values: { CLAUDE_CONFIG_DIR: work } }, { key: "w2", values: { USAGE_HUB_CLAUDE_QUOTA_FILE: "/x.json" } },
  ] } } };
  assert.deepEqual(Object.keys(await claudeLines(desktop, env, free)), ["claude", "claude--w1"]);
  await turnOn(env, free);
  await turnOn(claudeCards(desktop, env).get("claude--w1").env, free);
  await turnOff(env, free);
  assert.ok(await exists(join(env.HOME, ".usage-hub/claude-statusline.sh")), "the other account still uses it");
  const lines = await claudeLines(desktop, env, { ...free, collected: true });
  assert.equal(lines["claude--w1"].byItself, undefined);
  assert.deepEqual(Object.values(lines).map(line => line.state), ["off", "on"]);
  await turnOff(claudeCards(desktop, env).get("claude--w1").env, free);
  assert.equal(await exists(join(env.HOME, ".usage-hub/claude-statusline.sh")), false);

  // Off, asked directly, set up by hand, or never used here: nothing to press.
  assert.deepEqual(await claudeLines({ sources: { claude: { mode: "off" } } }, env, free), {});
  assert.deepEqual(await claudeLines({}, { ...env, USAGE_HUB_CLAUDE_BIN: "/x/claude" }, free), {});
  assert.deepEqual(await claudeLines({}, { ...env, USAGE_HUB_CLAUDE_QUOTA_FILE: "/x.json" }, free), {});
  await rm(join(env.HOME, ".claude"), { recursive: true });
  assert.deepEqual(await claudeLines({}, env, free), {});
});

test("an account whose logs are linked to the first one's has the limits of its own sign-in, unasked", { skip }, async t => {
  const { env } = await home(t);
  const work = join(env.HOME, "work");
  await mkdir(work);
  await symlink(join(env.HOME, ".claude/projects"), join(work, "projects"));
  const now = Date.now();
  await writeFile(join(work, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "second" }, cachedUsageUtilization: {
    fetchedAtMs: now - 60_000, accountUuid: "second", utilization: { seven_day: { utilization: 61, resets_at: new Date(now + 90 * HOUR * 1000).toISOString() } } } }));
  // What the app writes for it.
  const desktop = { sources: { claude: { accounts: [
    { key: "w1", values: { USAGE_HUB_CLAUDE_SIGNIN_DIR: work, CLAUDE_CONFIG_DIR: join(env.HOME, ".usage-hub/accounts/claude-w1") } },
  ] } } };
  const cards = await collectLocalProviders({ ...env, USAGE_HUB_PROVIDERS: "claude" }, { desktop, force: true });
  const second = cards.find(({ id }) => id === "claude--w1");
  assert.deepEqual([second.sourceKind, second.windows.map(window => window.usedPercent)], ["local_cache", [61]]);
  assert.equal((await turnOn(claudeCards(desktop, env).get("claude--w1").env, free)).state, "on");
  assert.match(await command(join(work, "settings.json")), /claude-statusline/);
});

// What the app does: it asks, puts up its note and asks for the line.
const app = { ...free, collected: true };
const due = async (env, desktop = {}, options = app) => (await claudeLines(desktop, env, options)).claude?.byItself === true;

test("without a status line the line is added by itself once, and never again", { skip }, async t => {
  for (const [name, text, leave] of [
    ["undone", '{"a":1}', env => turnOff(env, free)],
    ["undone, without a file before", null, env => turnOff(env, free)],
    ["taken out by hand", '{"a":1}', (env, settings) => writeFile(settings, '{"a":1}')],
    ["the file deleted", '{"a":1}', (env, settings) => rm(settings)],
    ["replaced, and that one taken out later", '{"a":1}', async (env, settings) => {
      await writeFile(settings, '{"statusLine":{"type":"command","command":"theirs"}}');
      assert.equal(await due(env), false);
      assert.equal((await turnOnByItself({}, env, app)).state, "off");
      assert.equal(await command(settings), "theirs");
      await writeFile(settings, "{}");
    }],
    ["taken out by hand, with ~/.usage-hub", '{"a":1}', async (env, settings) => {
      await writeFile(settings, '{"a":1}');
      await rm(join(env.HOME, ".usage-hub"), stillSaving);
    }],
  ]) {
    await t.test(name, async t => {
      const { env, settings } = await home(t);
      if (text) await writeFile(settings, text);
      assert.equal(await due(env), true);
      assert.deepEqual(await turnOnByItself({}, env, app), { state: "on", own: false, heard: false });
      assert.match(await command(settings), /claude-statusline/);
      assert.equal(await due(env), false);
      await leave(env, settings);
      const left = await readFile(settings, "utf8").catch(() => null);
      assert.equal(await due(env), false);
      assert.equal((await turnOnByItself({}, env, app)).state, "off");
      assert.equal(await readFile(settings, "utf8").catch(() => null), left);
      // The button goes on working.
      assert.equal((await claudeLines({}, env, app)).claude.state, "off");
      assert.equal((await turnOn(env, free)).state, "on");
    });
  }
});

test("pressed and undone counts as well, for the usual folder and not for another account's", { skip }, async t => {
  const { env } = await home(t);
  const work = { ...env, CLAUDE_CONFIG_DIR: join(env.HOME, "work") };
  await turnOn(work, free);
  await turnOff(work, free);
  assert.equal(await due(env), true);
  await turnOn(env, free);
  await turnOff(env, free);
  assert.equal(await due(env), false);
});

test("the line is not added by itself where somebody may not want it", { skip }, async t => {
  const settingsOf = claude => ({ sources: { claude } });
  for (const [name, { text = "{}", env: more = {}, desktop = {}, options = {}, rules, remote, prepare }] of Object.entries({
    "a line of one's own": { text: '{"statusLine":{"type":"command","command":"mine"}}' },
    "a line of a kind not known": { text: '{"statusLine":null}' },
    "Claude off": { desktop: settingsOf({ mode: "off" }) },
    "Claude passive": { desktop: settingsOf({ mode: "on", method: "passive" }) },
    "Claude asked": { desktop: settingsOf({ mode: "on", method: "active" }) },
    "asked through its program": { env: { USAGE_HUB_CLAUDE_BIN: "/x/claude" } },
    "asked with its sign-in": { env: { USAGE_HUB_CLAUDE_OAUTH_USAGE: "1" } },
    "a status line set up by hand": { env: { USAGE_HUB_CLAUDE_QUOTA_FILE: "/x.json" } },
    "discovery off": { env: { USAGE_HUB_AUTO_DISCOVERY: "0" } },
    "not collected": { options: { collected: false } },
    "the command line, which says nothing": { options: { collected: undefined } },
    "another folder": { env: { CLAUDE_CONFIG_DIR: "work" } },
    "another folder chosen in the app": { desktop: folder => settingsOf({ mode: "on", values: { CLAUDE_CONFIG_DIR: folder } }) },
    "a company's rules": { rules: '{"permissions":{"deny":["Read(.env)"]}}' },
    "a company's rules that cannot be read": { rules: "{" },
    "a company's rules from Anthropic's servers": { remote: '{"permissions":{"deny":["Read(.env)"]}}' },
    "hooks off": { text: '{"disableAllHooks":true}' },
    "no JSON": { text: '{ "a": 1, }' },
    "Claude Code not in use": { prepare: env => rm(join(env.HOME, ".claude/projects"), { recursive: true }) },
  })) {
    await t.test(name, async t => {
      const { env: own, settings } = await home(t);
      const work = join(own.HOME, "work");
      await mkdir(join(work, "projects"), { recursive: true });
      const env = { ...own, ...more, ...(more.CLAUDE_CONFIG_DIR ? { CLAUDE_CONFIG_DIR: work } : {}) };
      await writeFile(settings, text);
      const system = { folder: join(own.HOME, "company") };
      await mkdir(system.folder);
      if (rules) await writeFile(join(system.folder, "managed-settings.json"), rules);
      if (remote) await writeFile(join(own.HOME, ".claude/remote-settings.json"), remote);
      await prepare?.(env);
      const chosen = typeof desktop === "function" ? desktop(work) : desktop;
      const before = await everything(own.HOME);
      const all = { ...app, system, ...options };
      assert.equal(await due(env, chosen, all), false);
      await turnOnByItself(chosen, env, all);
      assert.deepEqual(await everything(own.HOME), before);
    });
  }
  // The same home without any of these. An organization without rules leaves {}.
  const { env } = await home(t);
  await writeFile(join(env.HOME, ".claude/remote-settings.json"), "{}");
  assert.equal(await due(env, settingsOf({ mode: "on", values: {} })), true);
});

test("a status line that appears while the note is up is left alone", { skip }, async t => {
  const { env, settings } = await home(t);
  await writeFile(settings, "{}");
  const theirs = '{"statusLine":{"type":"command","command":"theirs"}}';
  // Between the look at the settings and the change.
  const late = { ...app, get write() { writeFileSync(settings, theirs); return writeFile; } };
  await turnOnByItself({}, env, late);
  assert.equal(await readFile(settings, "utf8"), theirs);
  assert.equal(await exists(join(env.HOME, ".usage-hub/claude-statusline.sh")), false);
});

test("an organization's rules that arrive while the line waits its turn are kept", { skip }, async t => {
  const { env, settings } = await home(t);
  await writeFile(settings, "{}");
  const lock = join(env.HOME, ".usage-hub/claude-line.lock"), system = { folder: join(env.HOME, "company") };
  for (const folder of [dirname(lock), system.folder]) await mkdir(folder);
  await writeFile(lock, "");
  const added = turnOnByItself({}, env, { ...app, system });
  await settled();
  await writeFile(join(system.folder, "managed-settings.json"), '{"permissions":{"deny":["Read(.env)"]}}');
  await rm(lock);
  assert.equal((await added).state, "off");
  assert.equal(await readFile(settings, "utf8"), "{}");
});

test("undone under another name of the same folder, it is not added by itself either", { skip }, async t => {
  const { env } = await home(t);
  const named = { ...env, CLAUDE_CONFIG_DIR: join(env.HOME, "claude") };
  await symlink(join(env.HOME, ".claude"), named.CLAUDE_CONFIG_DIR);
  await turnOn(named, free);
  await turnOff(named, free);
  assert.equal(await due(env), false);
});

test("accounts whose folders are named alike stay apart, and one folder is one however it is written", { skip }, async t => {
  const { env } = await home(t);
  const limit = used => session({ five_hour: { used_percentage: used, resets_at: 4_000_000_000 }, seven_day: undefined });
  const accounts = [".claude-工作", ".claude-个人", ".claude-a", ".claude_a"].map((name, at) =>
    ({ at, env: { ...env, CLAUDE_CONFIG_DIR: join(env.HOME, name) }, settings: join(env.HOME, name, "settings.json") }));
  for (const account of accounts) {
    await mkdir(account.env.CLAUDE_CONFIG_DIR);
    await turnOn(account.env, free);
    draw(await command(account.settings), account.env, limit(account.at));
    await saved(account.env);
  }
  for (const account of accounts) assert.equal((await saved(account.env)).rateLimits.five_hour.used_percentage, account.at);
  await turnOff(accounts[0].env, free);
  assert.equal((await claudeLine(accounts[1].env, free)).heard, true, "Undo for one is not Undo for another");

  // macOS finds the folder by either way to write the accent.
  const app = { ...env, CLAUDE_CONFIG_DIR: join(env.HOME, "Caf\u00e9") };
  const terminal = { ...env, CLAUDE_CONFIG_DIR: join(env.HOME, "Cafe\u0301") };
  await mkdir(app.CLAUDE_CONFIG_DIR);
  if (!(await exists(terminal.CLAUDE_CONFIG_DIR))) return;
  await turnOn(app, free);
  draw(await command(join(app.CLAUDE_CONFIG_DIR, "settings.json")), terminal, limit(7));
  assert.equal((await saved(app))?.rateLimits.five_hour.used_percentage, 7);
});

test("switched off here or asked directly, Claude can still be given its settings back", { skip }, async t => {
  const { env } = await home(t);
  const work = join(env.HOME, "work");
  await mkdir(join(work, "projects"), { recursive: true });
  const desktop = more => ({ sources: { claude: { mode: "on", values: { CLAUDE_CONFIG_DIR: work }, ...more } } });
  await turnOn(claudeCards(desktop(), env).get("claude").env, free);
  for (const more of [{ mode: "off" }, { method: "active" }]) {
    const { claude } = await claudeLines(desktop(more), env, free);
    assert.equal(claude?.state, "on", JSON.stringify(more));
    assert.match(claude.idle, /not used/);
    assert.equal(claudeCards(desktop(more), env).get("claude").used, false);
  }
  const { env: own } = claudeCards(desktop({ mode: "off" }), env).get("claude");
  assert.equal((await turnOff(own, free)).state, "off");
  assert.equal(await exists(join(work, "settings.json")), false);
  assert.deepEqual(await claudeLines(desktop({ mode: "off" }), env, free), {}, "and nothing is offered");
});

test("switched on, it says so when Claude Code no longer runs status lines", { skip }, async t => {
  const { env, settings } = await home(t);
  await turnOn(env, free);
  const on = await readFile(settings, "utf8");
  assert.equal((await claudeLine(env, free)).idle, undefined);
  await writeFile(settings, JSON.stringify({ ...JSON.parse(on), disableAllHooks: true }));
  const off = await claudeLine(env, free);
  assert.equal(off.state, "on");
  assert.match(off.idle, /nothing arrives/);
  assert.equal(await claudeLineIsOn(env, free), false, "the card does not promise it either");
  await writeFile(settings, on);
  const system = { folder: join(env.HOME, "company") };
  await mkdir(system.folder);
  await writeFile(join(system.folder, "managed-settings.json"), '{"allowManagedHooksOnly":true}');
  assert.match((await claudeLine(env, { system })).idle, /nothing arrives/);
  assert.deepEqual([(await turnOff(env, { system })).state, await exists(settings)], ["blocked", false], "Undo works all the same");
});

test("cut off in the middle, the settings are whole and the next press clears up", { skip }, async t => {
  const { env, settings } = await home(t);
  const text = '{"env":{"KEY":"x"},"statusLine":{"type":"command","command":"mine"}}';
  await writeFile(settings, text);
  const source = new URL("../collector/claude-line.mjs", import.meta.url).href;
  // It dies with the new settings written beside the old ones.
  const cut = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { writeFile } from "node:fs/promises";
    import { turnOn } from ${JSON.stringify(source)};
    await turnOn(process.env, { ...${JSON.stringify(free)}, write: async (to, ...rest) => {
      await writeFile(to, ...rest);
      if (typeof to !== "string") process.kill(process.pid, "SIGKILL");
    } });`], { env });
  assert.equal(cut.signal, "SIGKILL");
  assert.equal(await readFile(settings, "utf8"), text);
  assert.equal((await readdir(dirname(settings))).length, 4, "the copy it left");
  const lock = join(env.HOME, ".usage-hub/claude-line.lock");
  await utimes(lock, seconds() - 60, seconds() - 60);
  assert.equal((await turnOn(env, free)).state, "on");
  assert.deepEqual(await readdir(dirname(settings)), ["projects", "settings.json", "settings.json.burnrings-backup"]);
  await turnOff(env, free);
  assert.equal(await readFile(settings, "utf8"), text);
  assert.deepEqual(await readdir(dirname(settings)), ["projects", "settings.json"]);
});

test("settings are not made too large to be read again", { skip }, async t => {
  const { env, settings } = await home(t);
  const text = '{"a":1}'.padEnd(8 * 1024 * 1024);
  await writeFile(settings, text);
  const answer = await turnOn(env, free);
  assert.match(answer.message, /cannot be changed/);
  assert.ok(await readFile(settings, "utf8") === text);
});

test("the collector answers the app alone, and never writes on its own", { skip }, async t => {
  const { env, settings } = await home(t);
  await writeFile(settings, '{"a":1}');
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const { port } = listener.address();
  listener.close();
  await once(listener, "close");
  const child = spawn(process.execPath, [join(root, "collector/server.mjs")], {
    env: { ...env, USAGE_HUB_PORT: String(port), USAGE_HUB_PROVIDERS: "claude", USAGE_HUB_DESKTOP: "1" }, stdio: "ignore",
  });
  t.after(async () => {
    child.kill("SIGKILL");
    if (child.exitCode === null && !child.signalCode) await once(child, "exit");
  });
  const url = `http://127.0.0.1:${port}`;
  for (let tries = 0; !(await fetch(`${url}/healthz`).then(answer => answer.ok, () => false)); tries += 1) {
    assert.ok(tries < 200, "the collector did not start");
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  const post = async (body, headers = {}) => fetch(`${url}/api/claude-line`, { method: "POST",
    headers: { ...await signed(env.HOME, "/api/claude-line", JSON.stringify(body)), ...headers }, body: JSON.stringify(body) });
  await fetch(`${url}/api/refresh`, { method: "POST" });
  const { claudeLines: lines } = await (await fetch(`${url}/api/sources`)).json();
  assert.ok(lines.claude, JSON.stringify(lines));
  assert.deepEqual(await (await fetch(`${url}/api/claude-line`)).json(), lines);
  for (const headers of [{ Origin: "http://localhost:3000" }, { Origin: "https://example.com" }, { "Sec-Fetch-Site": "cross-site" }, { "Sec-Fetch-Site": "same-site" }]) {
    for (const body of [{ card: "claude", on: true }, { byItself: true }]) assert.equal((await post(body, headers)).status, 403);
    assert.equal((await fetch(`${url}/api/claude-line`, { headers })).status, 403);
  }
  for (const body of [{}, null, { card: "codex", on: true }, { card: "claude" }, { card: "claude", on: "yes" }]) {
    assert.equal((await post(body)).status, 400);
  }
  assert.equal(await readFile(settings, "utf8"), '{"a":1}');
  // This computer may have an organization's rules; then there is nothing to press.
  if (!lines.claude.byItself) return;
  const on = { state: "on", own: false, heard: false };
  assert.deepEqual(await (await post({ byItself: true })).json(), on);
  assert.deepEqual(await (await post({ card: "claude", on: false })).json(), { state: "off", own: false });
  assert.equal((await (await post({ byItself: true })).json()).state, "off");
  assert.equal(await readFile(settings, "utf8"), '{"a":1}');
  assert.deepEqual(await (await post({ card: "claude", on: true })).json(), on);
  assert.match(await readFile(settings, "utf8"), /claude-statusline/);
  // Claude switched off in the app: taken out, but not put in.
  await writeFile(join(env.HOME, ".usage-hub/desktop-connections.json"), JSON.stringify({ version: 1, sources: { claude: { mode: "off" } } }));
  assert.equal((await post({ card: "claude", on: true })).status, 400);
  assert.deepEqual(await (await post({ card: "claude", on: false })).json(), { state: "off", own: false });
  assert.equal(await readFile(settings, "utf8"), '{"a":1}');
});

test("the command line says what it does, does it and undoes it", { skip }, async t => {
  const { env, settings } = await home(t);
  const own = '{"statusLine":{"type":"command","command":"mine"}}';
  await writeFile(settings, own);
  const [code, text] = cli(env);
  // This computer may have an organization's rules; then there is nothing to do.
  if (/organization/.test(text)) return;
  assert.equal(code, 0);
  assert.match(text, /^Off\.[^]*adds one line[^]*No sign-in is read[^]*own status line shows the same/);
  assert.doesNotMatch(text, /shortcuts/, "only where there was no line before");
  const on = cli(env, "on");
  assert.equal(on[0], 0);
  assert.match(on[1], /^On\.[^]*Nothing has arrived yet/);
  assert.match(await command(settings), /claude-statusline[^]*mine/);
  const off = cli(env, "off");
  assert.deepEqual([off[0], off[1].split("\n")[0]], [0, "Off."]);
  assert.equal(await readFile(settings, "utf8"), own);
  await writeFile(settings, "{");
  const broken = cli(env, "on");
  assert.equal(broken[0], 1);
  assert.match(broken[1], /not valid JSON/);
  assert.equal(cli(env, "maybe")[0], 2);
});
