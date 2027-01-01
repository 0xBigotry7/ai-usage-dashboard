import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { isSupportedCurrency } from "../collector/exchange-rates.mjs";
import { normalizeCodexUsage, readCodexSessionQuota } from "../collector/providers/codex.mjs";
import {
  OFFICIAL_PLAN_PRESETS,
  inferSubscriptionsFromProviders,
} from "../collector/subscriptions.mjs";
import { signed } from "./signed.mjs";

const serverPath = fileURLToPath(new URL("../collector/server.mjs", import.meta.url));

async function freePort() {
  const probe = createNetServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function startCollector(t, { env = {}, setupHome = null } = {}) {
  const home = await mkdtemp(join(tmpdir(), "burnrings-subs-server-"));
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

describe("OFFICIAL_PLAN_PRESETS & catalog plan inference", () => {
  it("exports frozen single-source-of-truth OFFICIAL_PLAN_PRESETS for every supported provider", () => {
    const expectedProviders = [
      "codex",
      "claude",
      "antigravity",
      "kimi",
      "github-copilot",
      "grok",
      "zai",
      "minimax",
      "opencode-go",
      "volcengine",
      "alibaba",
    ];
    assert.deepEqual(Object.keys(OFFICIAL_PLAN_PRESETS), expectedProviders);
    assert.equal(Object.isFrozen(OFFICIAL_PLAN_PRESETS), true);

    const seenIds = new Set();
    for (const [provider, presets] of Object.entries(OFFICIAL_PLAN_PRESETS)) {
      assert.equal(Array.isArray(presets) && presets.length > 0, true, `${provider} presets`);
      assert.equal(Object.isFrozen(presets), true, `${provider} presets frozen`);
      for (const preset of presets) {
        assert.equal(Object.isFrozen(preset), true, `${preset.id} frozen`);
        assert.deepEqual(
          Object.keys(preset).sort(),
          ["amountMinor", "currency", "id", "interval", "label"],
          `${preset.id} schema`,
        );
        assert.equal(typeof preset.id, "string");
        assert.equal(seenIds.has(preset.id), false, `duplicate preset id ${preset.id}`);
        seenIds.add(preset.id);
        assert.equal(typeof preset.label, "string");
        assert.ok(preset.label.length > 0);
        assert.equal(isSupportedCurrency(preset.currency), true, `${preset.id} currency`);
        assert.equal(Number.isSafeInteger(preset.amountMinor) && preset.amountMinor > 0, true);
        assert.equal(preset.interval, "month");
      }
    }

    assert.deepEqual(
      OFFICIAL_PLAN_PRESETS.codex.map((p) => [p.label, p.currency, p.amountMinor]),
      [
        ["Go", "USD", 800],
        ["Plus", "USD", 2_000],
        ["Team", "USD", 3_000],
        ["Pro Lite", "USD", 10_000],
        ["Pro", "USD", 20_000],
      ],
    );
    assert.deepEqual(
      OFFICIAL_PLAN_PRESETS.claude.map((p) => [p.label, p.currency, p.amountMinor]),
      [
        ["Pro", "USD", 2_000],
        ["Team", "USD", 3_000],
        ["Max 5x", "USD", 10_000],
        ["Max 20x", "USD", 20_000],
      ],
    );
    assert.deepEqual(
      OFFICIAL_PLAN_PRESETS.antigravity.map((p) => [p.label, p.currency, p.amountMinor]),
      [
        ["AI Pro", "USD", 2_000],
        ["AI Ultra", "USD", 10_000],
        ["AI Ultra Full", "USD", 25_000],
      ],
    );
    assert.deepEqual(
      OFFICIAL_PLAN_PRESETS.kimi.map((p) => [p.label, p.currency, p.amountMinor]),
      [
        ["Andante", "CNY", 4_900],
        ["Moderato", "CNY", 9_900],
        ["Allegretto", "CNY", 19_900],
        ["Adagio", "CNY", 39_900],
        ["Max", "CNY", 69_900],
      ],
    );
    assert.deepEqual(
      OFFICIAL_PLAN_PRESETS["github-copilot"].map((p) => [p.label, p.currency, p.amountMinor]),
      [
        ["Pro", "USD", 1_000],
        ["Business", "USD", 1_900],
        ["Pro+", "USD", 3_900],
        ["Enterprise", "USD", 3_900],
      ],
    );
    assert.deepEqual(
      OFFICIAL_PLAN_PRESETS.grok.map((p) => [p.label, p.currency, p.amountMinor]),
      [
        ["SuperGrok", "USD", 3_000],
        ["SuperGrok Heavy", "USD", 30_000],
      ],
    );
    assert.deepEqual(
      OFFICIAL_PLAN_PRESETS.zai.map((p) => [p.label, p.currency, p.amountMinor]),
      [
        ["Lite CN", "CNY", 2_000],
        ["Pro CN", "CNY", 10_000],
        ["Max CN", "CNY", 20_000],
        ["Lite Global", "USD", 300],
        ["Pro Global", "USD", 1_500],
        ["Max Global", "USD", 3_000],
      ],
    );
    assert.deepEqual(
      OFFICIAL_PLAN_PRESETS.minimax.map((p) => [p.label, p.currency, p.amountMinor]),
      [
        ["Starter", "CNY", 2_900],
        ["Plus", "CNY", 6_900],
        ["Max", "CNY", 16_900],
      ],
    );
    assert.deepEqual(
      OFFICIAL_PLAN_PRESETS["opencode-go"].map((p) => [p.label, p.currency, p.amountMinor]),
      [["Go", "USD", 1_000]],
    );
    assert.deepEqual(
      OFFICIAL_PLAN_PRESETS.volcengine.map((p) => [p.label, p.currency, p.amountMinor]),
      [
        ["Ark Coding Lite", "CNY", 4_000],
        ["Ark Coding Pro", "CNY", 20_000],
      ],
    );
    assert.deepEqual(
      OFFICIAL_PLAN_PRESETS.alibaba.map((p) => [p.label, p.currency, p.amountMinor]),
      [
        ["Bailian Coding Lite", "CNY", 4_000],
        ["Bailian Coding Pro", "CNY", 20_000],
      ],
    );
  });

  it("prices Codex Pro Lite ($100/mo) before Codex Pro ($200/mo) across all spellings", () => {
    const cases = [
      ["Pro Lite", 10_000],
      ["prolite", 10_000],
      ["ProLite", 10_000],
      ["pro_lite", 10_000],
      ["pro-lite", 10_000],
      ["ChatGPT Pro Lite", 10_000],
      ["Pro", 20_000],
      ["ChatGPT Pro", 20_000],
      ["Plus", 2_000],
      ["Team", 3_000],
      ["Go", 800],
    ];

    for (const [plan, expectedMinor] of cases) {
      const inferred = inferSubscriptionsFromProviders(
        [{ id: "codex", name: "OpenAI Codex", state: "ready", plan }],
        { manualEntries: [], now: "2026-12-28" },
      );
      assert.equal(inferred.length, 1, `expected inferred entry for "${plan}"`);
      assert.equal(inferred[0].currency, "USD", `currency for "${plan}"`);
      assert.equal(inferred[0].amountMinor, expectedMinor, `amountMinor for "${plan}"`);
      assert.equal(inferred[0].interval, "month");
    }
  });

  it("formats Codex prolite variants to 'Pro Lite' and preserves planType from session logs", async (t) => {
    for (const rawPlan of ["prolite", "ProLite", "pro_lite", "pro-lite", "pro lite"]) {
      const card = normalizeCodexUsage({ plan_type: rawPlan, rate_limit: null });
      assert.equal(card.plan, "Pro Lite", `formatPlan("${rawPlan}")`);
      const inferred = inferSubscriptionsFromProviders([card], { now: "2026-12-28" });
      assert.equal(inferred[0]?.amountMinor, 10_000, `inferred price for "${rawPlan}"`);
    }

    const proCard = normalizeCodexUsage({ plan_type: "pro", rate_limit: null });
    assert.equal(proCard.plan, "Pro");
    assert.equal(inferSubscriptionsFromProviders([proCard], { now: "2026-12-28" })[0]?.amountMinor, 20_000);

    const dir = await mkdtemp(join(tmpdir(), "burnrings-codex-prolite-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await mkdir(join(dir, "sessions"), { recursive: true });
    const now = Date.now();
    await writeFile(
      join(dir, "sessions", "rollout-prolite.jsonl"),
      `${JSON.stringify({
        type: "event_msg",
        timestamp: new Date(now - 5_000).toISOString(),
        payload: {
          type: "token_count",
          rate_limits: {
            limit_id: "codex",
            plan_type: "prolite",
            secondary: {
              used_percent: 14,
              window_minutes: 10080,
              resets_at: Math.floor(now / 1000) + 3600,
            },
          },
        },
      })}\n`,
    );

    const sessionCard = await readCodexSessionQuota({ CODEX_HOME: dir }, now);
    assert.equal(sessionCard?.plan, "Pro Lite");
    const inferred = inferSubscriptionsFromProviders([sessionCard], { now });
    assert.equal(inferred.length, 1);
    assert.equal(inferred[0].currency, "USD");
    assert.equal(inferred[0].amountMinor, 10_000);
  });

  it("prices Kimi Max at CNY 699/mo alongside Andante, Moderato, Allegretto, and Adagio", () => {
    const cases = [
      ["Andante", 4_900],
      ["Moderato", 9_900],
      ["Allegretto", 19_900],
      ["Adagio", 39_900],
      ["Max", 69_900],
      ["Kimi Max", 69_900],
    ];

    for (const [plan, expectedMinor] of cases) {
      const inferred = inferSubscriptionsFromProviders(
        [{ id: "kimi", name: "Kimi Code", state: "ready", plan }],
        { manualEntries: [], now: "2026-12-28" },
      );
      assert.equal(inferred.length, 1, `expected inferred entry for Kimi "${plan}"`);
      assert.equal(inferred[0].currency, "CNY");
      assert.equal(inferred[0].amountMinor, expectedMinor, `amountMinor for Kimi "${plan}"`);
      assert.equal(inferred[0].interval, "month");
    }
  });

  it("serves catalogPresets on both GET and POST /api/subscriptions and auto-prices Codex Pro Lite", async (t) => {
    const now = Date.now();
    const { ask } = await startCollector(t, {
      env: {
        USAGE_HUB_PROVIDERS: "codex",
      },
      setupHome: async (home) => {
        await writeFile(
          join(home, ".usage-hub", "desktop-preferences.json"),
          JSON.stringify({ sources: { codex: { mode: "on", method: "passive" } } }),
        );
        const sessionsDir = join(home, ".codex", "sessions");
        await mkdir(sessionsDir, { recursive: true });
        await writeFile(
          join(sessionsDir, "rollout-prolite.jsonl"),
          `${JSON.stringify({
            type: "event_msg",
            timestamp: new Date(now - 5_000).toISOString(),
            payload: {
              type: "token_count",
              rate_limits: {
                limit_id: "codex",
                plan_type: "prolite",
                secondary: {
                  used_percent: 20,
                  window_minutes: 10080,
                  resets_at: Math.floor(now / 1000) + 3600,
                },
              },
            },
          })}\n`,
        );
      },
    });

    const refreshed = await ask("/api/refresh", { method: "POST" });
    assert.equal(refreshed.status, 200);

    const getRes = await ask("/api/subscriptions");
    assert.equal(getRes.status, 200);
    const getBody = JSON.parse(getRes.text);
    assert.deepEqual(getBody.catalogPresets, OFFICIAL_PLAN_PRESETS);
    assert.equal(getBody.inferredEntries.length, 1);
    assert.equal(getBody.inferredEntries[0].provider, "codex");
    assert.equal(getBody.inferredEntries[0].currency, "USD");
    assert.equal(getBody.inferredEntries[0].amountMinor, 10_000);

    const todayDate = new Date().toISOString().slice(0, 10);
    const postRes = await ask("/api/subscriptions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://localhost:3000" },
      body: JSON.stringify({
        version: 1,
        entries: [
          {
            id: "kimi-max-manual",
            provider: "kimi",
            kind: "subscription",
            label: "Kimi Max",
            currency: "CNY",
            periods: [
              {
                startDate: `${todayDate.slice(0, 7)}-01`,
                endDate: null,
                amountMinor: 69_900,
                currency: "CNY",
                interval: "month",
                intervalCount: 1,
              },
            ],
          },
        ],
      }),
    });
    assert.equal(postRes.status, 200);
    const postBody = JSON.parse(postRes.text);
    assert.equal(postBody.ok, true);
    assert.deepEqual(postBody.catalogPresets, OFFICIAL_PLAN_PRESETS);
    assert.equal(postBody.entries.length, 1);
    assert.equal(postBody.entries[0].currency, "CNY");
    assert.equal(postBody.entries[0].periods[0].amountMinor, 69_900);
  });
});
