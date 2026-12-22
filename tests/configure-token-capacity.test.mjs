import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { withEnvValues } from "../bin/configure-lib.mjs";

const execFileAsync = promisify(execFile);
const scriptPath = fileURLToPath(
  new URL("../scripts/configure-token-capacity.mjs", import.meta.url),
);

test("capacity helper preserves comments and unrelated credentials", async () => {
  const directory = await mkdtemp(join(tmpdir(), "usage-capacity-test-"));
  const envPath = join(directory, "custom.env");
  try {
    const original = [
      "# private provider credentials",
      "KIMI_CODE_API_KEY=synthetic-secret",
      "USAGE_HUB_KIMI_WEEKLY_TOKEN_CAPACITY=5000000",
      "USAGE_HUB_CLOUD_URL=https://example.test/",
      "",
    ].join("\n");
    await writeFile(envPath, original, "utf8");

    await execFileAsync(
      process.execPath,
      [scriptPath, "kimi", "10000000"],
      {
        env: {
          ...process.env,
          USAGE_HUB_ENV_FILE: envPath,
        },
      },
    );
    const configured = await readFile(envPath, "utf8");
    assert.match(configured, /^# private provider credentials$/m);
    assert.match(configured, /^KIMI_CODE_API_KEY=synthetic-secret$/m);
    assert.match(configured, /^USAGE_HUB_CLOUD_URL=https:\/\/example\.test\/$/m);
    assert.equal(
      configured.match(/^USAGE_HUB_KIMI_WEEKLY_TOKEN_CAPACITY=/gm)?.length,
      1,
    );
    assert.match(
      configured,
      /^USAGE_HUB_KIMI_WEEKLY_TOKEN_CAPACITY=10000000$/m,
    );

    await execFileAsync(
      process.execPath,
      [scriptPath, "kimi", "clear"],
      {
        env: {
          ...process.env,
          USAGE_HUB_ENV_FILE: envPath,
        },
      },
    );
    const cleared = await readFile(envPath, "utf8");
    assert.doesNotMatch(
      cleared,
      /^USAGE_HUB_KIMI_WEEKLY_TOKEN_CAPACITY=/m,
    );
    assert.match(cleared, /^KIMI_CODE_API_KEY=synthetic-secret$/m);
  } finally {
    await rm(directory, { recursive: true });
  }
});

test("the CLI configure capacity subcommand runs the same flow", async () => {
  const directory = await mkdtemp(join(tmpdir(), "usage-capacity-cli-test-"));
  const envPath = join(directory, "custom.env");
  const cliPath = fileURLToPath(new URL("../bin/cli.mjs", import.meta.url));
  try {
    await execFileAsync(
      process.execPath,
      [cliPath, "configure", "capacity", "codex", "15000000"],
      {
        env: {
          ...process.env,
          USAGE_HUB_ENV_FILE: envPath,
        },
      },
    );
    const configured = await readFile(envPath, "utf8");
    assert.match(
      configured,
      /^USAGE_HUB_CODEX_WEEKLY_TOKEN_CAPACITY=15000000$/m,
    );

    // An unknown target exits non-zero with usage help.
    await assert.rejects(
      execFileAsync(process.execPath, [cliPath, "configure", "mystery"], {
        env: { ...process.env, USAGE_HUB_ENV_FILE: envPath },
      }),
      (error) => {
        assert.equal(error.code, 2);
        assert.match(error.stderr, /Usage: ai-usage-hub configure/);
        return true;
      },
    );
  } finally {
    await rm(directory, { recursive: true });
  }
});

test("saving a key replaces every earlier copy of it and leaves the rest of the file alone", () => {
  const before = [
    "# my keys",
    "export DEEPSEEK_API_KEY=old-one",
    "",
    'KIMI_CODE_API_KEY="kept"',
    "DEEPSEEK_API_KEY=old-two",
    "",
  ].join("\n");
  assert.equal(withEnvValues(before, { DEEPSEEK_API_KEY: "new" }), [
    "# my keys",
    "export DEEPSEEK_API_KEY=new",
    "",
    'KIMI_CODE_API_KEY="kept"',
    "",
  ].join("\n"));
  assert.equal(withEnvValues("", { OPENROUTER_API_KEY: "first" }), "OPENROUTER_API_KEY=first\n");
  assert.equal(withEnvValues("OPENROUTER_API_KEY=only\n", { OPENROUTER_API_KEY: null }), "");
});

test("cloud sync is set up in the files the collector reads, comments kept", async () => {
  const home = await mkdtemp(join(tmpdir(), "usage-cloud-test-"));
  const envPath = join(home, "custom.env");
  const viewCode = join(home, "codes", "view");
  const script = fileURLToPath(new URL("../scripts/configure-cloud-sync.mjs", import.meta.url));
  const env = { HOME: home, PATH: process.env.PATH, USAGE_HUB_ENV_FILE: envPath };
  try {
    await writeFile(envPath, `# laptop\nDEEPSEEK_API_KEY=synthetic\nUSAGE_HUB_VIEW_CODE_FILE=${viewCode}\n`);
    await assert.rejects(execFileAsync(process.execPath, [script, "https://dash.example/api/ingest"], { env }), /generate:cloud-secrets/);
    await execFileAsync(process.execPath, [script, "https://dash.example/api/ingest"], {
      env: { ...env, USAGE_HUB_PUSH_TOKEN: "synthetic-push", USAGE_HUB_VIEW_TOKEN: "synthetic-view" },
    });
    assert.equal(await readFile(envPath, "utf8"), [
      "# laptop",
      "DEEPSEEK_API_KEY=synthetic",
      `USAGE_HUB_VIEW_CODE_FILE=${viewCode}`,
      "USAGE_HUB_PUSH_URL=https://dash.example/api/ingest",
      "USAGE_HUB_PUSH_TOKEN=synthetic-push",
      "USAGE_HUB_CLOUD_URL=https://dash.example/",
      "",
    ].join("\n"));
    assert.equal(await readFile(viewCode, "utf8"), "synthetic-view\n");
    assert.equal((await stat(envPath)).mode & 0o777, 0o600);
    assert.equal((await stat(viewCode)).mode & 0o777, 0o600);
  } finally {
    await rm(home, { recursive: true });
  }
});
