import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { CLI_COMMANDS, CONFIGURE_TARGETS, parseCliArgs } from "../bin/cli-args.mjs";
import { PROVIDER_CONFIGS } from "../bin/configure-lib.mjs";
import { sourceConfiguration } from "../collector/desktop-preferences.mjs";
import { scan } from "../collector/league/route.mjs";
import { modelBucket, sources as leagueSources } from "../collector/league/stats.mjs";
import { outboundSnapshot } from "../collector/outbound-snapshot.mjs";
import { loadPrivateEnvironment } from "../collector/private-env.mjs";
import { providerAdapters, providerCatalog } from "../collector/providers/index.mjs";
import { describeSources } from "../collector/source-inventory.mjs";
import { signed } from "./signed.mjs";

const cliPath = fileURLToPath(new URL("../bin/cli.mjs", import.meta.url));
const serverPath = fileURLToPath(new URL("../collector/server.mjs", import.meta.url));

async function freePort() {
  const probe = createNetServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function runCli(args, { input = "", env = {} } = {}) {
  const child = spawn(process.execPath, [cliPath, ...args], {
    env: { PATH: process.env.PATH, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    stderr += chunk;
  });
  child.stdin.end(input);
  const [code] = await once(child, "close");
  return { code, stdout, stderr };
}

async function startCollector(t, { env = {}, setupHome = null } = {}) {
  const home = await mkdtemp(join(tmpdir(), "burnrings-wave2-server-"));
  await mkdir(join(home, ".usage-hub"), { recursive: true });
  if (setupHome) await setupHome(home);
  const port = await freePort();
  const child = spawn(process.execPath, [serverPath], {
    env: {
      HOME: home,
      PATH: process.env.PATH,
      USAGE_HUB_PORT: String(port),
      USAGE_HUB_DISABLE_AUTO_CHECKPOINT: "1",
      ...env,
    },
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    stderr += chunk;
  });
  t.after(async () => {
    child.kill("SIGKILL");
    await rm(home, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => {
    child.once("message", resolve);
    child.once("exit", (code) => reject(new Error(`collector exited (${code}): ${stderr}`)));
  });

  const ask = (path, { method = "GET", headers = {}, body } = {}) =>
    new Promise((resolve, reject) => {
      const req = request(
        {
          host: "127.0.0.1",
          port,
          path,
          method,
          headers: { Host: `127.0.0.1:${port}`, ...headers },
        },
        (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => {
            text += chunk;
          });
          res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text }));
        },
      );
      req.on("error", reject);
      req.end(body);
    });

  // As the app asks. What only reads does not look at the signature.
  const askSigned = async (path, init = {}) => ask(path, { ...init, headers: { ...await signed(home, path, init.body), ...init.headers } });
  return { ask: askSigned, child, home, port };
}

test("provider catalog enables only sources with local evidence or configuration", async (t) => {
  const emptyHome = await mkdtemp(join(tmpdir(), "burnrings-wave2-cat-"));
  t.after(() => rm(emptyHome, { recursive: true, force: true }));

  const ids = providerAdapters.map((a) => a.id);
  for (const expected of [
    "codex",
    "muse",
    "claude",
    "claude-fable",
    "kimi",
    "openai-api",
    "openrouter",
    "deepseek",
    "opencode-go",
    "github-copilot",
    "grok",
    "antigravity",
    "zai",
    "minimax",
    "volcengine",
    "alibaba",
    "relay",
    "opencode-local",
    "gemini-cli",
    "qwen-code",
    "command-code",
  ]) {
    assert.ok(ids.includes(expected), `providerAdapters missing ${expected}`);
  }

  const baseEnv = { HOME: emptyHome, CLAUDE_CONFIG_DIR: join(emptyHome, ".claude") };
  const defaults = providerCatalog(baseEnv);
  assert.deepEqual(
    defaults.filter((p) => p.enabled).map((p) => p.id),
    [],
  );

  // Domestic & relay providers activate strictly when configured via env.
  const domesticEnv = {
    ...baseEnv,
    ZAI_API_KEY: "synthetic-zai-key",
    MINIMAX_CODING_API_KEY: "synthetic-mm-key",
    VOLCENGINE_ACCESS_KEY_ID: "AKLTsynthetic1234",
    VOLCENGINE_SECRET_ACCESS_KEY: "synthetic-volc-secret",
    USAGE_HUB_BL_BIN: "/usr/bin/true",
    RELAY_ADAPTER: "newapi-account",
    RELAY_BASE_URL: "https://relay.example.com",
    RELAY_API_KEY: "sk-relay-synthetic",
  };
  const enabledDomestic = providerCatalog(domesticEnv)
    .filter((p) => p.enabled)
    .map((p) => p.id);
  assert.deepEqual(enabledDomestic, [
    "zai",
    "minimax",
    "volcengine",
    "alibaba",
    "relay",
  ]);

  // Local CLI passive cards activate when their log folders exist on disk.
  await mkdir(join(emptyHome, ".gemini", "tmp"), { recursive: true });
  await writeFile(join(emptyHome, ".gemini", "tmp", "session-1.json"), "{}");
  await mkdir(join(emptyHome, ".qwen", "projects", "p"), { recursive: true });
  await mkdir(join(emptyHome, ".commandcode", "projects", "p"), { recursive: true });
  const enabledLocal = providerCatalog(baseEnv)
    .filter((p) => p.enabled)
    .map((p) => p.id);
  assert.deepEqual(enabledLocal, ["gemini-cli", "qwen-code", "command-code"]);
});

test("desktop-sources.json, revision hashes, and source inventory cover all Wave 2 providers safely", async () => {
  const desktopSources = JSON.parse(
    await readFile(new URL("../collector/desktop-sources.json", import.meta.url), "utf8"),
  );
  const byId = Object.fromEntries(desktopSources.map((s) => [s.id, s]));
  for (const id of [
    "zai",
    "minimax",
    "volcengine",
    "alibaba",
    "relay",
    "opencode-local",
    "gemini-cli",
    "qwen-code",
    "command-code",
  ]) {
    assert.ok(byId[id], `desktop-sources.json missing ${id}`);
  }

  // Extra revision keys change the provider revision hash immediately.
  const zaiA = sourceConfiguration("zai", {}, { Z_AI_API_REGION: "global" });
  const zaiB = sourceConfiguration("zai", {}, { Z_AI_API_REGION: "bigmodel-cn" });
  assert.notEqual(zaiA.revision, zaiB.revision);

  const relayA = sourceConfiguration("relay", {}, { RELAY_CUSTOM_PATH: "/a" });
  const relayB = sourceConfiguration("relay", {}, { RELAY_CUSTOM_PATH: "/b" });
  assert.notEqual(relayA.revision, relayB.revision);

  // Source inventory never leaks Wave 2 secrets.
  const described = await describeSources(
    {},
    {
      ZAI_API_KEY: "secret-zai-value",
      MINIMAX_CODING_API_KEY: "secret-minimax-value",
      VOLCENGINE_SECRET_ACCESS_KEY: "secret-volc-value",
      RELAY_API_KEY: "secret-relay-value",
      GEMINI_CLI_HOME: "/tmp/custom-gemini",
    },
    { ask: async () => "1.0.0" },
  );
  const serialized = JSON.stringify(described);
  for (const secret of [
    "secret-zai-value",
    "secret-minimax-value",
    "secret-volc-value",
    "secret-relay-value",
  ]) {
    assert.equal(serialized.includes(secret), false, `must not leak ${secret}`);
  }
  const geminiEntry = described.find((s) => s.id === "gemini-cli");
  assert.equal(
    geminiEntry.fields.find((f) => f.key === "GEMINI_CLI_HOME").value,
    "/tmp/custom-gemini",
  );
});

test("BurnBoard League stats & scanner support Wave 2 CLI sources and domestic model names", async (t) => {
  for (const id of ["opencode", "gemini-cli", "qwen-code", "command-code"]) {
    assert.ok(Object.hasOwn(leagueSources, id), `league sources missing ${id}`);
  }

  for (const validModel of [
    "glm-4.5",
    "glm-4.7",
    "glm-5",
    "minimax-m2.5",
    "minimax-m3",
    "qwen3-coder",
    "qwen3-coder-plus",
    "qwen3-235b-a22b",
    "qwq-32b",
    "doubao-seed-code",
    "doubao-seed-1.6",
    "deepseek-chat",
    "deepseek-reasoner",
    "deepseek-v3.2",
    "deepseek-r1",
  ]) {
    assert.equal(modelBucket(validModel), validModel, validModel);
  }
  for (const privateAlias of ["my-glm-5", "glm-5-acme", "router/deepseek-chat", "custom-qwen"]) {
    assert.equal(modelBucket(privateAlias), "other", privateAlias);
  }

  const home = await mkdtemp(join(tmpdir(), "burnrings-wave2-league-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const now = Date.now();
  const iso = new Date(now - 60_000).toISOString();

  await mkdir(join(home, ".qwen", "projects", "demo", "chats"), { recursive: true });
  await writeFile(
    join(home, ".qwen", "projects", "demo", "chats", "s1.jsonl"),
    `${JSON.stringify({
      type: "assistant",
      sessionId: "secret-qwen-session",
      model: "qwen3-coder-plus",
      timestamp: iso,
      usageMetadata: {
        promptTokenCount: 1000,
        cachedContentTokenCount: 400,
        candidatesTokenCount: 200,
        totalTokenCount: 1200,
      },
    })}\n`,
  );

  const report = await scan("qwen-code", { HOME: home }, now);
  assert.equal(report.rows.length, 1);
  assert.equal(report.rows[0].source, "qwen-code");
  assert.equal(report.rows[0].model, "qwen3-coder-plus");
  assert.equal(report.rows[0].total, 1200);
  assert.equal(JSON.stringify(report).includes("secret-qwen-session"), false);
});

test("CLI args pass through burnrings agent commands and configure supports all 5 Wave 2 providers", async (t) => {
  assert.ok(CLI_COMMANDS.includes("agent"));
  assert.deepEqual(parseCliArgs(["agent", "preview", "--passive-only"]), {
    command: "agent",
    commandArgs: ["preview", "--passive-only"],
    help: false,
    version: false,
    open: true,
    json: false,
    port: null,
    error: null,
  });
  assert.deepEqual(parseCliArgs(["agent", "--help"]), {
    command: "agent",
    commandArgs: ["--help"],
    help: false,
    version: false,
    open: true,
    json: false,
    port: null,
    error: null,
  });

  for (const target of ["zai", "minimax", "volcengine", "alibaba", "relay"]) {
    assert.ok(CONFIGURE_TARGETS.includes(target), `CONFIGURE_TARGETS missing ${target}`);
    assert.ok(PROVIDER_CONFIGS[target], `PROVIDER_CONFIGS missing ${target}`);
  }

  const scratch = await mkdtemp(join(tmpdir(), "burnrings-wave2-cli-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));

  // End-to-end `burnrings agent preview --passive-only` returns valid JSON on stdout.
  const preview = await runCli(["agent", "preview", "--passive-only"], {
    env: { HOME: scratch, CODEX_HOME: join(scratch, ".codex"), CLAUDE_CONFIG_DIR: join(scratch, ".claude") },
  });
  assert.equal(preview.code, 0, preview.stderr);
  const snapshot = JSON.parse(preview.stdout);
  assert.equal(snapshot.passiveOnly, true);
  assert.equal(snapshot.schemaVersion, 1);

  // End-to-end `burnrings configure <provider>` for all 5 Wave 2 providers.
  const envPath = join(scratch, "wave2.env");
  const cases = [
    ["zai", "sk-zai-synthetic\nglobal\n"],
    ["minimax", "sk-mm-synthetic\nen\nplan\n"],
    ["volcengine", "AKLTsynthetic1234\nvolc-secret-synthetic\n"],
    ["alibaba", "/usr/local/bin/bl\ncn-personal\n"],
    ["relay", "newapi-account\nhttps://relay.example.com\nsk-relay-synthetic\n42\nMy Relay\n"],
  ];
  for (const [target, input] of cases) {
    const res = await runCli(["configure", target], {
      input,
      env: { HOME: scratch, USAGE_HUB_ENV_FILE: envPath },
    });
    assert.equal(res.code, 0, `${target}: ${res.stderr}`);
  }
  const savedEnv = await readFile(envPath, "utf8");
  assert.match(savedEnv, /^ZAI_API_KEY=sk-zai-synthetic$/m);
  assert.match(savedEnv, /^ZAI_API_REGION=global$/m);
  assert.match(savedEnv, /^MINIMAX_CODING_API_KEY=sk-mm-synthetic$/m);
  assert.match(savedEnv, /^VOLCENGINE_ACCESS_KEY_ID=AKLTsynthetic1234$/m);
  assert.match(savedEnv, /^VOLCENGINE_SECRET_ACCESS_KEY=volc-secret-synthetic$/m);
  assert.match(savedEnv, /^USAGE_HUB_BL_BIN=\/usr\/local\/bin\/bl$/m);
  assert.match(savedEnv, /^ALIBABA_BAILIAN_MODE=cn-personal$/m);
  assert.match(savedEnv, /^RELAY_ADAPTER=newapi-account$/m);
  assert.match(savedEnv, /^RELAY_BASE_URL=https:\/\/relay\.example\.com$/m);
  assert.match(savedEnv, /^RELAY_API_KEY=sk-relay-synthetic$/m);
  assert.match(savedEnv, /^RELAY_USER_ID=42$/m);
  assert.match(savedEnv, /^RELAY_NAME=My Relay$/m);

  // Exercise the collector's real allowlist, not just the configure writer.
  const env = { HOME: scratch, CLAUDE_CONFIG_DIR: join(scratch, ".claude"), USAGE_HUB_ENV_FILE: envPath };
  await loadPrivateEnvironment(env);
  const catalog = providerCatalog(env);
  for (const [target, input] of cases) {
    assert.ok(catalog.find((item) => item.id === target)?.enabled, target);
    const answers = input.trimEnd().split("\n");
    PROVIDER_CONFIGS[target].fields.forEach(({ key }, index) => assert.equal(env[key], answers[index], key));
    const off = { sources: { [target]: { mode: "off" } } };
    assert.equal(sourceConfiguration(target, off, env).mode, "off");
  }
  if (process.platform !== "win32") {
    assert.equal((await stat(envPath)).mode & 0o777, 0o600);
  }
});

test("private provider settings keep command and relay credentials scoped across reloads", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "burnrings-provider-env-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = join(home, "env");
  const launch = {
    HOME: home, USAGE_HUB_ENV_FILE: file, RELAY_BASE_URL: "https://launch.invalid",
    RELAY_API_KEY: "launch", RELAY_REFRESH_TOKEN: "refresh", RELAY_USER_ID: "21",
  };
  const env = { ...launch };
  const bad = await runCli(["configure", "alibaba"], {
    input: "/bin/other\ncn-personal\n", env: launch,
  });
  assert.equal(bad.code, 1);
  for (const bin of ["./bl", "/bin/other"]) {
    await writeFile(file, [
      "PATH=/elsewhere", "NODE_OPTIONS=ignored", "USAGE_HUB_ARKCLI_BIN=/bin/other",
      "USAGE_HUB_BL_BIN=" + bin, "ALIBABA_BAILIAN_MODE=cn-personal",
    ].join("\n"));
    await loadPrivateEnvironment(env);
    assert.deepEqual(env, launch);
  }
  const url = "RELAY_BASE_URL=https://file.invalid\n";
  const key = "RELAY_API_KEY=file\n";
  for (const lines of [url, key, url + key]) {
    await writeFile(file, lines);
    await loadPrivateEnvironment(env);
    assert.equal(env.RELAY_BASE_URL, lines.includes(url) ? "https://file.invalid" : "");
    assert.equal(env.RELAY_API_KEY, lines.includes(key) ? "file" : "");
    assert.equal(env.RELAY_REFRESH_TOKEN, "");
    assert.equal(env.RELAY_USER_ID, "");
  }
  const values = { RELAY_BASE_URL: "https://app.invalid" };
  const desktop = { sources: { relay: { mode: "on", values } } };
  assert.equal(sourceConfiguration("relay", desktop, env).env.RELAY_API_KEY, "");
  await writeFile(file, "");
  await loadPrivateEnvironment(env);
  assert.deepEqual(env, launch);
});

test("a day whose models have no known price shows no amount instead of zero", async (t) => {
  const model = "claude-imaginary-99";
  const { ask } = await startCollector(t, {
    env: { USAGE_HUB_PROVIDERS: "claude" },
    setupHome: async (home) => {
      const folder = join(home, ".claude", "projects", "unpriced-demo");
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, "session.jsonl"), `${JSON.stringify({
        type: "assistant",
        timestamp: new Date().toISOString(),
        sessionId: "unpriced-session",
        requestId: "req-1",
        message: {
          id: "msg-1",
          model,
          usage: { input_tokens: 1_000, cache_read_input_tokens: 9_000, output_tokens: 500 },
        },
      })}\n`);
    },
  });
  assert.equal((await ask("/api/refresh", { method: "POST" })).status, 200);
  const cost = JSON.parse((await ask("/api/cost")).text);
  assert.equal(cost.today.totalTokens, 10_500);
  for (const period of [cost.today, cost.weekly, cost.providers[0].today]) {
    assert.equal(period.apiEquivalentDisplay, "—");
    assert.equal(period.netCacheSavingsDisplay, "—");
    assert.equal(period.apiEquivalentUsd, 0);
  }
  assert.deepEqual(cost.providers[0].unpricedModels, [model]);
});

test("collector HTTP API serves /api/cost, /api/subscriptions, /api/export, and /api/fleet/*", async (t) => {
  const fleetSecret = "synthetic-fleet-bearer-token-wave2";
  const nowIso = new Date().toISOString();
  const { ask, home } = await startCollector(t, {
    env: {
      USAGE_HUB_PROVIDERS: "claude",
      USAGE_HUB_FLEET_SECRET: fleetSecret,
    },
    setupHome: async (h) => {
      const projDir = join(h, ".claude", "projects", "wave2-demo");
      await mkdir(projDir, { recursive: true });
      await writeFile(
        join(projDir, "session.jsonl"),
        `${JSON.stringify({
          type: "assistant",
          timestamp: nowIso,
          sessionId: "wave2-session-1",
          requestId: "req-1",
          message: {
            id: "msg-1",
            model: "claude-sonnet-4-6",
            usage: {
              input_tokens: 1_000_000,
              cache_read_input_tokens: 2_000_000,
              cache_creation_input_tokens: 100_000,
              output_tokens: 200_000,
            },
          },
        })}\n`,
      );
    },
  });

  // Trigger a forced refresh so Claude local logs are loaded cleanly.
  const refreshed = await ask("/api/refresh", { method: "POST" });
  assert.equal(refreshed.status, 200);
  const usage = JSON.parse(refreshed.text);
  assert.ok(usage.costSummary, "additive costSummary present on /api/usage");
  assert.ok(usage.burnRate, "additive burnRate present on /api/usage");
  assert.ok(usage.costSummary.todayUsd > 0);
  // outboundSnapshot strips local-only additive top-level fields.
  const outbound = outboundSnapshot(usage);
  assert.equal(outbound.costSummary, undefined);
  assert.equal(outbound.burnRate, undefined);

  // 1. GET /api/cost (default USD & CNY)
  const costUsdRes = await ask("/api/cost");
  assert.equal(costUsdRes.status, 200);
  const costUsd = JSON.parse(costUsdRes.text);
  assert.equal(costUsd.currency, "USD");
  assert.equal(costUsd.currencySymbol, "$");
  assert.equal(costUsd.rate, 1);
  assert.equal(costUsd.ratesSource, "floor");
  assert.equal(costUsd.supportedCurrencies.length, 15);
  assert.deepEqual(costUsd.supportedCurrencies.slice(0, 4), ["USD", "CNY", "JPY", "SGD"]);
  assert.ok(costUsd.today.apiEquivalentUsd > 0);
  assert.match(costUsd.today.apiEquivalentDisplay, /^\$/);
  assert.ok(costUsd.today.grossCacheSavingsUsd > 0);
  assert.ok(costUsd.today.netCacheSavingsUsd > 0);
  assert.match(costUsd.today.netCacheSavingsDisplay, /^\$/);
  assert.ok(costUsd.today.cacheHitRate > 0);
  assert.equal(costUsd.today.totalTokens, 3_300_000);
  assert.ok(Array.isArray(costUsd.providers));
  assert.ok(costUsd.providers.some((p) => p.id === "claude" && p.todayUsd > 0 && p.todayCacheSavingsUsd > 0));
  assert.equal(costUsd.payback.monthlyPaidUsd, 0);
  assert.ok(Array.isArray(costUsd.payback.byProvider));
  assert.equal(typeof costUsd.burnRate.idle, "boolean");
  assert.ok(["none", "native_timed", "wall_clock"].includes(costUsd.burnRate.basis));

  const costSgdRes = await ask("/api/cost?currency=SGD&live=0");
  assert.equal(costSgdRes.status, 200);
  const costSgd = JSON.parse(costSgdRes.text);
  assert.equal(costSgd.currency, "SGD");
  assert.equal(costSgd.currencySymbol, "S$");
  assert.match(costSgd.today.apiEquivalentDisplay, /^S\$/);

  const costCnyRes = await ask("/api/cost?currency=CNY&live=0");
  assert.equal(costCnyRes.status, 200);
  const costCny = JSON.parse(costCnyRes.text);
  assert.equal(costCny.currency, "CNY");
  assert.equal(costCny.currencySymbol, "¥");
  assert.ok(costCny.rate > 1);
  assert.match(costCny.today.apiEquivalentDisplay, /^¥/);
  assert.equal((await ask("/api/cost", { headers: { Origin: "https://evil.example" } })).status, 403);
  assert.equal((await ask("/api/cost", { method: "DELETE" })).status, 405);

  // 2. GET & POST /api/subscriptions
  const subsBefore = await ask("/api/subscriptions");
  assert.equal(subsBefore.status, 200);
  assert.deepEqual(JSON.parse(subsBefore.text).entries, []);

  const todayDate = new Date().toISOString().slice(0, 10);
  const subPayload = {
    version: 1,
    entries: [
      {
        id: "claude-pro",
        provider: "claude",
        kind: "subscription",
        label: "Claude Pro",
        currency: "USD",
        periods: [
          {
            startDate: `${todayDate.slice(0, 7)}-01`,
            endDate: null,
            amountMinor: 2000,
            currency: "USD",
            interval: "month",
            intervalCount: 1,
          },
        ],
      },
    ],
  };
  const subsPost = await ask("/api/subscriptions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "http://localhost:3000" },
    body: JSON.stringify(subPayload),
  });
  assert.equal(subsPost.status, 200);
  const savedSubs = JSON.parse(subsPost.text);
  assert.equal(savedSubs.ok, true);
  assert.equal(savedSubs.entries.length, 1);
  assert.equal(savedSubs.payback.monthlyPaidUsd, 20);
  assert.ok(savedSubs.payback.monthlyUsageUsd > 0);
  assert.ok(savedSubs.payback.valueMultiple > 0);

  // Re-checking /api/cost reflects persisted subscription payback.
  const costAfterSub = JSON.parse((await ask("/api/cost")).text);
  assert.equal(costAfterSub.payback.monthlyPaidUsd, 20);
  assert.ok(costAfterSub.payback.byProvider.some((p) => p.provider === "claude"));

  // Validation & security checks on /api/subscriptions.
  assert.equal(
    (await ask("/api/subscriptions", { method: "POST", body: "{not-json" })).status,
    400,
  );
  assert.equal(
    (await ask("/api/subscriptions", { method: "POST", body: JSON.stringify({ entries: [{ bad: true }] }) })).status,
    400,
  );
  assert.equal(
    (await ask("/api/subscriptions", { method: "POST", headers: { "Content-Length": "999999" } })).status,
    413,
  );
  assert.equal(
    (await ask("/api/subscriptions", { method: "POST", headers: { Origin: "https://evil.example" }, body: "{}" })).status,
    403,
  );

  // 3. GET /api/export across all 5 formats
  const expJson = await ask("/api/export?format=json");
  assert.equal(expJson.status, 200);
  assert.match(expJson.headers["content-type"], /application\/json/);
  assert.match(expJson.headers["content-disposition"], /burnrings-export\.json/);
  assert.equal(expJson.text.includes(home), false);
  const parsedExport = JSON.parse(expJson.text);
  assert.equal(parsedExport.app.name, "burnrings");
  assert.equal(parsedExport.snapshot.today.tokens, 3_300_000);

  for (const [format, filename] of [
    ["snapshot-csv", "burnrings-snapshot.csv"],
    ["daily-csv", "burnrings-daily.csv"],
    ["daily-models-csv", "burnrings-daily-models.csv"],
  ]) {
    const res = await ask(`/api/export?format=${format}`);
    assert.equal(res.status, 200, format);
    assert.match(res.headers["content-type"], /text\/csv; charset=utf-8/);
    assert.match(res.headers["content-disposition"], new RegExp(filename.replace(".", "\\.")));
    assert.equal(res.text.startsWith("\uFEFF"), true, `${format} must start with UTF-8 BOM`);
  }

  const expBundle = await ask("/api/export?format=bundle");
  assert.equal(expBundle.status, 200);
  const bundleJson = JSON.parse(expBundle.text);
  assert.ok(bundleJson.signature);
  assert.ok(bundleJson.files["burnrings-export.json"]);
  assert.ok(bundleJson.files["burnrings-snapshot.csv"]);

  assert.equal((await ask("/api/export?format=bogus")).status, 400);
  assert.equal((await ask("/api/export?format=json", { headers: { Origin: "https://evil.example" } })).status, 403);

  // 4. /api/fleet/ingest & /api/fleet/summary via handleFleetHubRequest
  const fleetBody = JSON.stringify({
    deviceId: "mac-mini-01",
    hostname: "mac-mini",
    platform: "darwin",
    timezone: "UTC",
    generatedAt: nowIso,
    periods: {
      today: { totalTokens: 500_000, costUsd: 1.25, periodDate: todayDate },
      month: { totalTokens: 2_000_000, costUsd: 5.0, periodMonth: todayDate.slice(0, 7) },
      allTime: { totalTokens: 10_000_000, costUsd: 25.0 },
    },
    limits: [],
    dailyTotals: [{ date: todayDate, totalTokens: 500_000, costUsd: 1.25 }],
  });

  // Secret required for ingest.
  assert.equal(
    (await ask("/api/fleet/ingest", { method: "POST", body: fleetBody })).status,
    401,
  );
  const ingestOk = await ask("/api/fleet/ingest", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${fleetSecret}`,
      "Content-Type": "application/json",
    },
    body: fleetBody,
  });
  assert.equal(ingestOk.status, 200);
  assert.equal(JSON.parse(ingestOk.text).fleetDevices, 1);

  const summaryRes = await ask("/api/fleet/summary", {
    headers: { Authorization: `Bearer ${fleetSecret}` },
  });
  assert.equal(summaryRes.status, 200);
  const summary = JSON.parse(summaryRes.text);
  assert.ok(summary.generatedAt);
  assert.equal(summary.fleet.today.totalTokens, 500_000);
  assert.equal(summary.devices.length, 1);
  assert.equal(summary.devices[0].deviceId, "mac-mini-01");
  assert.equal(summary.devices[0].todayTokens, 500_000);
  assert.ok(Array.isArray(summary.limits));
});

test("two isolated homes relay passive quotas to a real collector without a private adapter or cloud login", async t => {
  const secret = "synthetic-fleet-token";
  const capturedAt = Date.now() - 1000;
  const quota = remaining => JSON.stringify({
    version: 1, capturedAt,
    limits: {
      gemini_weekly: { remaining, resetMs: capturedAt + 5 * 86400000 },
      gemini_5h: { remaining: 0.42, resetMs: capturedAt + 3600000 },
    },
  });
  const { home, port, ask } = await startCollector(t, {
    setupHome: async root => {
      await writeFile(join(root, ".usage-hub", "env"), `USAGE_HUB_FLEET_SECRET=${secret}\n`, { mode: 0o600 });
      await writeFile(join(root, ".usage-hub", "antigravity-quota.json"), quota(0.85));
    },
  });
  const other = await mkdtemp(join(tmpdir(), "burnrings-secondary-"));
  t.after(() => rm(other, { recursive: true, force: true }));
  await mkdir(join(other, ".usage-hub"));
  await writeFile(join(other, ".usage-hub", "antigravity-quota.json"), quota(0.25));
  const run = (root, command, token = secret) => runCli([
    "agent", command, "--device", "studio", "--clients=", "--limit-providers", "antigravity",
  ], { env: { HOME: root, BURNRINGS_AGENT_SECRET: token, BURNRINGS_AGENT_HUB: `http://127.0.0.1:${port}` } });

  const busy = await run(home, "once");
  assert.equal(busy.code, 1);
  assert.match(busy.stderr, /COLLECTOR_BUSY.*desktop/i);
  const unauth = await run(other, "doctor", "invalid");
  assert.equal(unauth.code, 1);
  assert.equal(JSON.parse(unauth.stdout).hub.status, 401);
  const synced = await run(other, "once");
  assert.equal(synced.code, 0, synced.stderr);
  const summary = JSON.parse((await ask("/api/fleet/summary")).text);
  assert.equal(summary.devices[0].hostname, "studio");
  assert.equal(summary.devices[0].agentRuntime.passiveOnly, true);
  assert.equal(summary.limits[0].updatedAt, new Date(capturedAt).toISOString());
  assert.doesNotMatch(JSON.stringify(summary), /synthetic-fleet-token/);

  const { providers } = JSON.parse((await ask("/api/usage")).text);
  const remote = providers.find(p => p.sourceKind === "remote_snapshot");
  assert.match(remote.id, /^antigravity--agent[0-9a-f]{12}$/);
  assert.match(remote.name, /studio/);
  assert.deepEqual(remote.gauge.pools[0].rings.map(ring => ring.usedPercent), [75, 58]);
  assert.equal(remote.updatedAt, new Date(capturedAt).toISOString());
  const local = providers.find(p => p.id === "antigravity");
  assert.deepEqual(local.gauge.pools[0].rings.map(ring => ring.usedPercent), [15, 58]);
  assert.deepEqual(outboundSnapshot({ providers }).providers.map(p => p.id), ["antigravity"]);
  const widget = JSON.parse((await ask("/api/widget")).text);
  assert.ok(widget.pools.some(pool => pool.id === remote.id && pool.remaining === 25));
  const refreshed = JSON.parse((await ask("/api/refresh", { method: "POST" })).text);
  assert.ok(refreshed.providers.some(p => p.id === remote.id));
  assert.doesNotMatch((await ask("/api/export?format=json")).text, /--agent|studio/);
});

test("collector /api/cost and /api/subscriptions auto-infer payback with zero manual entries and honor manual overrides", async (t) => {
  const nowIso = new Date().toISOString();
  const { ask } = await startCollector(t, {
    env: {
      USAGE_HUB_PROVIDERS: "claude",
    },
    setupHome: async (h) => {
      // Claude account plan metadata (Max -> $100/mo via Rule B) with ZERO subscriptions.json!
      await writeFile(
        join(h, ".claude.json"),
        JSON.stringify({ oauthAccount: { planDisplayName: "Max" } }),
      );
      const projDir = join(h, ".claude", "projects", "auto-payback-demo");
      await mkdir(projDir, { recursive: true });
      await writeFile(
        join(projDir, "session.jsonl"),
        `${JSON.stringify({
          type: "assistant",
          timestamp: nowIso,
          sessionId: "auto-payback-session",
          requestId: "req-auto-1",
          message: {
            id: "msg-auto-1",
            model: "claude-sonnet-4-6",
            usage: {
              input_tokens: 1_000_000,
              cache_read_input_tokens: 2_000_000,
              cache_creation_input_tokens: 100_000,
              output_tokens: 200_000,
            },
          },
        })}\n`,
      );
    },
  });

  const refreshed = await ask("/api/refresh", { method: "POST" });
  assert.equal(refreshed.status, 200);

  // Zero manual entries -> /api/cost automatically computes non-null payback.valueMultiple!
  const costRes = await ask("/api/cost");
  assert.equal(costRes.status, 200);
  const cost = JSON.parse(costRes.text);
  assert.deepEqual(cost.supportedCurrencies.slice(0, 4), ["USD", "CNY", "JPY", "SGD"]);
  assert.equal(cost.payback.monthlyPaidUsd, 100);
  // The monthly and daily reports price these same four token buckets once.
  assert.equal(cost.today.apiEquivalentUsd, 6.975);
  assert.equal(cost.today.netCacheSavingsUsd, 5.325);
  assert.equal(cost.payback.monthlyUsageUsd, cost.today.apiEquivalentUsd);
  assert.ok(cost.payback.monthlyUsageUsd > 0);
  assert.ok(typeof cost.payback.valueMultiple === "number" && cost.payback.valueMultiple > 0);
  assert.equal(cost.payback.autoDetectedCount, 1);
  assert.equal(cost.payback.inferredEntries.length, 1);
  assert.equal(cost.payback.inferredEntries[0].id, "auto:claude");
  assert.equal(cost.payback.inferredEntries[0].provider, "claude");
  assert.equal(cost.payback.inferredEntries[0].amountMinor, 10_000);
  assert.equal(cost.payback.inferredEntries[0].source, "auto");

  // GET /api/subscriptions keeps manual entries empty while exposing inferredEntries & effectiveEntries.
  const subsGet = JSON.parse((await ask("/api/subscriptions")).text);
  assert.deepEqual(subsGet.entries, []);
  assert.equal(subsGet.inferredEntries.length, 1);
  assert.equal(subsGet.effectiveEntries.length, 1);
  assert.equal(subsGet.payback.autoDetectedCount, 1);
  assert.equal(subsGet.payback.monthlyPaidUsd, 100);

  // POST /api/subscriptions strips entries with source === "auto" and persists only manual entries.
  const todayDate = new Date().toISOString().slice(0, 10);
  const postAutoOnly = await ask("/api/subscriptions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "http://localhost:3000" },
    body: JSON.stringify({ version: 1, entries: subsGet.effectiveEntries }),
  });
  assert.equal(postAutoOnly.status, 200);
  const afterAutoPost = JSON.parse(postAutoOnly.text);
  assert.deepEqual(afterAutoPost.entries, []);
  assert.equal(afterAutoPost.payback.autoDetectedCount, 1);

  // Saving an explicit manual entry for claude suppresses auto-inference cleanly.
  const postManual = await ask("/api/subscriptions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "http://localhost:3000" },
    body: JSON.stringify({
      version: 1,
      entries: [
        ...subsGet.inferredEntries,
        {
          id: "manual-claude-200",
          provider: "claude",
          kind: "subscription",
          label: "Claude Max 20x",
          currency: "USD",
          periods: [
            {
              startDate: `${todayDate.slice(0, 7)}-01`,
              endDate: null,
              amountMinor: 20_000,
              currency: "USD",
              interval: "month",
              intervalCount: 1,
            },
          ],
        },
      ],
    }),
  });
  assert.equal(postManual.status, 200);
  const afterManual = JSON.parse(postManual.text);
  assert.equal(afterManual.entries.length, 1);
  assert.equal(afterManual.entries[0].id, "manual-claude-200");
  assert.equal(afterManual.inferredEntries.length, 0);
  assert.equal(afterManual.payback.autoDetectedCount, 0);
  assert.equal(afterManual.payback.monthlyPaidUsd, 200);

  // A paid provider with no local usage remains in the ledger. The displayed
  // amounts must match the exact provider set used to compute the multiple.
  const unpaired = { ...afterManual.entries[0], id: "manual-codex", provider: "codex" };
  const pairedPost = await ask("/api/subscriptions", {
    method: "POST", headers: { "Content-Type": "application/json", Origin: "http://localhost:3000" },
    body: JSON.stringify({ version: 1, entries: [...afterManual.entries, unpaired] }),
  });
  assert.equal(pairedPost.status, 200);
  for (const reply of [pairedPost, await ask("/api/cost"), await ask("/api/subscriptions")]) {
    const { payback } = JSON.parse(reply.text);
    assert.equal(payback.scope, "local_rolling_30d");
    assert.equal(payback.windowDays, 30);
    assert.equal(payback.includesCloudDevices, false);
    assert.equal(payback.monthlyPaidUsd, 200);
    assert.deepEqual(payback.excludedProviders, ["codex"]);
    assert.equal(payback.valueMultiple, payback.monthlyUsageUsd / payback.monthlyPaidUsd);
  }
});

// The palette's first color is drawn on dark cards, the second on white ones.
test("no brand color fades into the card it is drawn on", async () => {
  const palette = JSON.parse(
    await readFile(new URL("../public/brands/palette.json", import.meta.url), "utf8"),
  );
  const light = (hex) => [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255)
    .map((part) => (part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4))
    .reduce((sum, part, index) => sum + part * [0.2126, 0.7152, 0.0722][index], 0);
  const contrast = (one, other) => {
    const [lighter, darker] = [light(one), light(other)].sort((a, b) => b - a);
    return (lighter + 0.05) / (darker + 0.05);
  };
  // Its adapter's own color is made for dark cards only.
  assert.ok(palette["github-copilot"]);
  for (const [id, [onDark, onWhite]] of Object.entries(palette)) {
    assert.ok(contrast(onDark, "#1E1E1E") > 2.5, `${id} on a dark card`);
    assert.ok(contrast(onWhite, "#FFFFFF") > 2.5, `${id} on a white card`);
  }
});

test("palette.json and MIT third-party notices cover all Wave 2 providers and upstream projects", async () => {
  const palette = JSON.parse(
    await readFile(new URL("../public/brands/palette.json", import.meta.url), "utf8"),
  );
  for (const id of [
    "zai",
    "minimax",
    "volcengine",
    "alibaba",
    "relay",
    "opencode",
    "opencode-local",
    "gemini-cli",
    "qwen-code",
    "command-code",
  ]) {
    assert.ok(Array.isArray(palette[id]) && palette[id].length === 2, `palette missing ${id}`);
    for (const color of palette[id]) {
      assert.match(color, /^#[0-9A-Fa-f]{6}$/, `${id}: ${color}`);
    }
  }

  const notices = await readFile(new URL("../THIRD_PARTY_NOTICES.md", import.meta.url), "utf8");
  assert.ok(notices.includes("Javis603/token-monitor"));
  assert.ok(notices.includes("Copyright (c) 2026 Javis"));
  assert.ok(notices.includes("junhoyeo/tokscale"));
  assert.ok(notices.includes("Javis603/tokscale"));
  assert.ok(notices.includes("Copyright (c) 2025 Junho Yeo"));
  assert.ok(notices.includes("Permission is hereby granted, free of charge"));
  assert.ok(notices.includes("@fawazahmed0/currency-api"));
  assert.ok(notices.includes("BerriAI/litellm"));
  assert.ok(notices.includes("models.dev"));

  const attribution = await readFile(new URL("../docs/attribution.md", import.meta.url), "utf8");
  assert.ok(attribution.includes("Javis603/token-monitor"));
  assert.ok(attribution.includes("junhoyeo/tokscale"));
  assert.ok(attribution.includes("@fawazahmed0/currency-api"));
});
