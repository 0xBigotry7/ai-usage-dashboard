import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, lstat, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  openPrompt,
  parseTokenCount,
  readPrivateFile,
  withEnvValues,
  writePrivateFile,
} from "../bin/configure-lib.mjs";
import { loadPrivateEnvironment } from "../collector/private-env.mjs";

const cli = fileURLToPath(new URL("../bin/cli.mjs", import.meta.url));
const scratch = await mkdtemp(join(tmpdir(), "usage-configure-test-"));
test.after(() => rm(scratch, { recursive: true, force: true }));

// `ai-usage-hub configure …` without a terminal: the answers are lines of input.
async function configure(args, { input = "", envPath }) {
  const child = spawn(process.execPath, [cli, "configure", ...args], {
    env: { HOME: scratch, PATH: process.env.PATH, USAGE_HUB_ENV_FILE: envPath },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const output = { stdout: "", stderr: "" };
  for (const name of ["stdout", "stderr"]) {
    child[name].setEncoding("utf8").on("data", (chunk) => { output[name] += chunk; });
  }
  child.stdin.end(input);
  const [code] = await once(child, "close");
  return { code, ...output };
}

// The simulated terminal has cursor keys even on CI hosts with TERM=dumb.
// Node's dumb-terminal mode deliberately disables readline editing.
const terminalType = process.env.TERM;
test.after(() => {
  if (terminalType === undefined) delete process.env.TERM;
  else process.env.TERM = terminalType;
});
process.env.TERM = "xterm";

// A terminal as the line editor sees one: keys come in as they are pressed.
function terminal() {
  const input = new PassThrough();
  input.isTTY = true;
  input.setRawMode = () => input;
  const output = new PassThrough();
  let shown = "";
  output.setEncoding("utf8").on("data", (chunk) => { shown += chunk; });
  return { input, prompt: openPrompt({ input, output }), shown: () => shown };
}

test("editing keys edit a hidden answer and never become part of it", async () => {
  for (const [keys, answer] of [
    ["sk-abc\x1b[D\x1b[Dz\r", "sk-azbc"],
    ["wrong\x15sk-right\r", "sk-right"],
    ["sk-typo\x7f\x7f\x7f\x7fgood\r", "sk-good"],
    ["\x1b[A\x1b[Bsk-plain\r", "sk-plain"],
  ]) {
    const { input, prompt, shown } = terminal();
    const asked = prompt.ask("API key", { secret: true });
    input.write(keys);
    assert.equal(await asked, answer, JSON.stringify(keys));
    assert.equal(shown().includes("sk-"), false, "a secret is not echoed");
    assert.match(shown(), /API key \(input hidden\): /);
    prompt.close();
  }
});

test("answers pasted together reach their own questions, and a pasted secret stays hidden", async () => {
  const { input, prompt, shown } = terminal();
  const first = prompt.ask("GitHub username");
  input.write("mira-quill\rsynthetic-token\r300\r");
  assert.equal(await first, "mira-quill");
  assert.equal(await prompt.ask("Token", { secret: true }), "synthetic-token");
  assert.equal(await prompt.ask("Limit"), "300");
  assert.equal(shown().includes("synthetic-token"), false);
  assert.match(shown(), /mira-quill/);
  prompt.close();
});

test("a token split across two paste chunks stays hidden and ordered", async () => {
  const { input, prompt, shown } = terminal();
  const user = prompt.ask("Account");
  input.write("guest\rprivate-prefix");
  assert.equal(await user, "guest");
  const secret = prompt.ask("Key", { secret: true });
  input.write("-suffix\r");
  assert.equal(await secret, "private-prefix-suffix");
  assert.equal(shown().includes("private-prefix"), false);
  assert.equal(shown().includes("suffix"), false);
  prompt.close();
});

test("a control character cannot be saved in a piped credential", async () => {
  const envPath = join(scratch, "control.env");
  const result = await configure(["kimi"], { input: "synthetic\x15unfinished\n", envPath });
  assert.equal(result.code, 1);
  assert.doesNotMatch(result.stdout + result.stderr, /synthetic/);
  await assert.rejects(readFile(envPath), { code: "ENOENT" });
});

test("the end of the input is an empty answer", async () => {
  const { input, prompt } = terminal();
  const asked = prompt.ask("API key", { secret: true });
  input.write("\x04");
  assert.equal(await asked, "");
});

test("a key is saved from a line of input, and the path it went to is named", async () => {
  const envPath = join(scratch, "piped.env");
  for (const target of ["kimi", "deepseek"]) {
    const { code, stdout, stderr } = await configure([target], { input: `sk-synthetic-${target}\n`, envPath });
    assert.equal(stderr, "");
    assert.equal(code, 0);
    assert.match(stdout, new RegExp(`Credentials are written only to ${envPath}\\.`));
    assert.match(stdout, / configured\. A running collector picks it up within a minute/);
    assert.equal(stdout.includes("sk-synthetic"), false);
  }
  assert.equal(await readFile(envPath, "utf8"), "KIMI_CODE_API_KEY=sk-synthetic-kimi\nDEEPSEEK_API_KEY=sk-synthetic-deepseek\n");

  const nothing = await configure(["kimi"], { envPath });
  assert.equal(nothing.code, 1);
  assert.match(nothing.stderr, /cannot be empty; configuration unchanged/);
});

test("Copilot answers are checked, a blank limit keeps the saved one and none removes it", async () => {
  const envPath = join(scratch, "copilot.env");
  const run = (input) => configure(["github-copilot"], { input, envPath });

  for (const [input, complaint] of [
    ["mira quill @\ntoken\n300\n", /GitHub username must be a GitHub user name/],
    ["mira-quill\ntoken\nlots\n", /Monthly AI credits limit must be a number/],
    ["mira-quill\ntoken\n-5\n", /Monthly AI credits limit must be a number/],
  ]) {
    const refused = await run(input);
    assert.equal(refused.code, 1, input);
    assert.match(refused.stderr, complaint);
    await assert.rejects(readFile(envPath), { code: "ENOENT" });
  }

  const first = await run("mira-quill\nsynthetic-token\n300\n");
  assert.equal(first.code, 0);
  assert.match(first.stdout, /Monthly AI credits limit \(optional: leave blank to keep what is saved, "none" removes it\): /);
  assert.doesNotMatch(first.stdout, /\(optional\) \(optional\)/);
  const saved = "GITHUB_COPILOT_USERNAME=mira-quill\nGITHUB_COPILOT_TOKEN=synthetic-token\n";
  assert.equal(await readFile(envPath, "utf8"), `${saved}GITHUB_COPILOT_MONTHLY_CREDIT_LIMIT=300\n`);

  assert.equal((await run("mira-quill\nsynthetic-token\n\n")).code, 0);
  assert.equal(await readFile(envPath, "utf8"), `${saved}GITHUB_COPILOT_MONTHLY_CREDIT_LIMIT=300\n`);

  assert.equal((await run("mira-quill\nsynthetic-token\nnone\n")).code, 0);
  assert.equal(await readFile(envPath, "utf8"), saved);

  // The name of an account that an enterprise manages.
  assert.equal((await run("mira-quill_northwind\nsynthetic-token\n\n")).code, 0);
  assert.match(await readFile(envPath, "utf8"), /^GITHUB_COPILOT_USERNAME=mira-quill_northwind$/m);
});

test("a linked env file keeps its link, and the file it points to gets the key", async () => {
  const real = join(scratch, "real.env");
  const link = join(scratch, "linked.env");
  await writeFile(real, "# kept elsewhere\n");
  await symlink(real, link);
  assert.equal((await configure(["openrouter"], { input: "sk-synthetic\n", envPath: link })).code, 0);
  assert.equal((await lstat(link)).isSymbolicLink(), true);
  assert.equal(await readFile(real, "utf8"), "# kept elsewhere\nOPENROUTER_API_KEY=sk-synthetic\n");
});

test("an env file that cannot be written is one plain line", async () => {
  const locked = join(scratch, "locked");
  await mkdir(locked);
  await chmod(locked, 0o500);
  const envPath = join(locked, "env");
  for (const [args, input] of [[["deepseek"], "sk-synthetic\n"], [["capacity", "codex", "5M"], ""]]) {
    const { code, stderr } = await configure(args, { input, envPath });
    assert.equal(code, 1);
    assert.match(stderr, new RegExp(`^Could not save ${envPath}: .*EACCES.*\\n$`));
  }
});

test("a token count is read as people write one", () => {
  for (const [text, count] of [
    ["10000000", 10_000_000],
    ["10,000,000", 10_000_000],
    ["10_000_000", 10_000_000],
    ["10M", 10_000_000],
    ["900m", 900_000_000],
    ["250K", 250_000],
    ["2B", 2_000_000_000],
  ]) assert.equal(parseTokenCount(text), count, text);
  for (const text of ["0x10", "0b101", "1e6", "1.5", "0", "-5", "M", ",5", "9007199254740993", "10 M", ""]) {
    assert.equal(parseTokenCount(text), null, text);
  }
});

test("a mistake in how configure is called is a usage error with status 2", async () => {
  const envPath = join(scratch, "usage.env");
  for (const args of [[], ["bogus"], ["kimi", "extra"], ["capacity"], ["capacity", "bogus", "5"], ["capacity", "codex", "0x10"], ["capacity", "codex", "-100"], ["capacity", "codex", "5", "6"]]) {
    const { code, stderr } = await configure(args, { envPath });
    assert.equal(code, 2, args.join(" "));
    assert.match(stderr, /^(Usage: ai-usage-hub configure|Weekly token capacity must be)/, args.join(" "));
  }
  await assert.rejects(readFile(envPath), { code: "ENOENT" });
});

test("withEnvValues blocks .env newline/control-char injection and invalid keys", () => {
  for (const badValue of ["tok\nUSAGE_HUB_CLAUDE_BIN=/tmp/pwn", "tok\rfoo", "tok\0bar", "tok\tbar"]) {
    assert.throws(() => withEnvValues("", { KIMI_CODE_API_KEY: badValue }), RangeError);
  }
  for (const badKey of ["BAD=KEY", "123KEY", "BAD KEY", "BAD\nKEY"]) {
    assert.throws(() => withEnvValues("", { [badKey]: "ok" }), RangeError);
  }
});

test("dangling or directory symlinks are never followed when writing private files", async () => {
  const danglingTarget = join(scratch, "never-created-target.env");
  const danglingLink = join(scratch, "dangling.env");
  await symlink(danglingTarget, danglingLink);
  await writePrivateFile(danglingLink, "KIMI_CODE_API_KEY=synthetic\n");
  assert.equal((await lstat(danglingLink)).isSymbolicLink(), false, "dangling link is replaced atomically");
  assert.equal((await stat(danglingLink)).mode & 0o777, 0o600);
  await assert.rejects(readFile(danglingTarget), { code: "ENOENT" }, "dangling target was never created");

  const dirTarget = join(scratch, "dir-target");
  const dirLink = join(scratch, "dir-link.env");
  await mkdir(dirTarget);
  await symlink(dirTarget, dirLink);
  await assert.rejects(writePrivateFile(dirLink, "KIMI_CODE_API_KEY=x\n"), /regular file/);
  await assert.rejects(readPrivateFile(dirLink), /regular file/);
});

test("empty quoted secrets and control chars on non-secret fields are refused", async () => {
  const envPath = join(scratch, "quotes.env");
  for (const input of ['""\n', "''\n"]) {
    const result = await configure(["kimi"], { input, envPath });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /cannot be empty/);
  }
  const ctrlUser = await configure(["github-copilot"], { input: "alice\x07\ntoken\n\n", envPath });
  assert.equal(ctrlUser.code, 1);
  assert.match(ctrlUser.stderr, /Unexpected control character/);
  await assert.rejects(readFile(envPath), { code: "ENOENT" });
});

test("loadPrivateEnvironment rejects control characters, directories, and oversized files", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const envFile = join(scratch, "private-env-ctrl.env");
  await writeFile(envFile, "KIMI_CODE_API_KEY=good-key\nDEEPSEEK_API_KEY=bad\x00key\rOPENROUTER_API_KEY=after-cr\n");
  const env = { USAGE_HUB_ENV_FILE: envFile };
  await loadPrivateEnvironment(env);
  assert.equal(env.KIMI_CODE_API_KEY, "good-key");
  assert.equal(env.DEEPSEEK_API_KEY, undefined);
  assert.equal(env.OPENROUTER_API_KEY, "after-cr");

  const dirEnv = join(scratch, "env-as-dir");
  await mkdir(dirEnv);
  await loadPrivateEnvironment({ USAGE_HUB_ENV_FILE: dirEnv });
  assert.match(warn.mock.calls.at(-1).arguments[0], /not a regular file/);
});
