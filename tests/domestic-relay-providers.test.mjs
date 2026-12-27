import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  collectZaiUsage,
  isZaiConfigured,
  normalizeZaiUsage,
  parseZcodeStartPlanBalances,
} from "../collector/providers/zai.mjs";
import {
  collectMiniMaxUsage,
  isMiniMaxConfigured,
  normalizeMiniMaxUsage,
} from "../collector/providers/minimax.mjs";
import {
  collectVolcengineUsage,
  isVolcengineConfigured,
  normalizeArkCliUsage,
  normalizeVolcengineAgentUsage,
  normalizeVolcengineCodingUsage,
  signVolcengineRequest,
} from "../collector/providers/volcengine.mjs";
import {
  collectAlibabaUsage,
  isAlibabaConfigured,
  parseAlibabaPersonalUsage,
  parseAlibabaTeamSeats,
} from "../collector/providers/alibaba.mjs";
import {
  collectRelayUsage,
  isRelayConfigured,
  normalizeRelayBaseUrl,
  readDotPath,
} from "../collector/providers/relay.mjs";
import { RETRY_AFTER_MS } from "../collector/provider-refresh.mjs";
import { buildGauge } from "../collector/gauge.mjs";

function jsonResponse(status, payload, headers = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

// ============================================================================
// 1. Z.AI / GLM
// ============================================================================

test("Z.AI: detects configured env variants and rejects missing/unsafe keys without network", async () => {
  assert.equal(isZaiConfigured({}), false);
  assert.equal(isZaiConfigured({ ZAI_API_KEY: "k1" }), true);
  assert.equal(isZaiConfigured({ Z_AI_API_KEY: "k2" }), true);
  assert.equal(isZaiConfigured({ GLM_API_KEY: "k3" }), true);
  assert.equal(isZaiConfigured({ ZHIPU_API_KEY: "k4" }), true);
  assert.equal(isZaiConfigured({ ZAI_TEAM_API_KEY: "tk" }), true);
  assert.equal(isZaiConfigured({ ZAI_ZCODE_TOKEN: "zt" }), true);

  const missing = await collectZaiUsage({});
  assert.equal(missing.state, "needs_configuration");
  assert.equal(missing.retryable, false);

  let called = false;
  const badKey = await collectZaiUsage(
    { ZAI_API_KEY: "bad\nkey" },
    {
      fetchImpl: async () => {
        called = true;
        throw new Error("should not call network");
      },
    },
  );
  assert.equal(badKey.state, "needs_configuration");
  assert.equal(called, false);
});

test("Z.AI: normalizes Global coding quota (TOKENS_LIMIT + CREDIT_LIMIT + TIME_LIMIT MCP quirk) with subscription and cash balance", async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url: String(url), opts });
    if (String(url).endsWith("/api/monitor/usage/quota/limit")) {
      return jsonResponse(200, {
        code: 200,
        success: true,
        data: {
          limits: [
            // 5 hours: unit=3, number=5 => 300 min
            {
              type: "TOKENS_LIMIT",
              unit: 3,
              number: 5,
              usage: 1000,
              remaining: 650,
              currentValue: 300, // max(usage-remaining=350, currentValue=300) => 350 => 35%
              nextResetTime: 1893456000000,
            },
            // Weekly: unit=6, number=1 => 10080 min
            {
              limit_type: "CREDIT_LIMIT",
              unit: 6,
              number: 1,
              percentage: 42.5,
              next_reset_time: 1894060800, // epoch seconds
            },
            // MCP monthly bucket with misleading unit=5, number=1 (1 minute!)
            {
              type: "TIME_LIMIT",
              unit: 5,
              number: 1,
              usage: 100,
              remaining: 80,
              nextResetTime: null,
            },
          ],
        },
      });
    }
    if (String(url).endsWith("/api/biz/subscription/list")) {
      return jsonResponse(200, {
        code: 200,
        data: [
          { status: "EXPIRED", productName: "Old Plan" },
          {
            inCurrentPeriod: true,
            status: "VALID",
            product_name: "GLM Coding Pro",
            next_renew_time: "2030-02-01T00:00:00.000Z",
          },
        ],
      });
    }
    if (String(url).endsWith("/api/biz/account/query-customer-account-report")) {
      return jsonResponse(200, {
        code: 200,
        data: {
          availableBalance: "0E-9",
          totalSpendAmount: "12.50",
        },
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const card = await collectZaiUsage(
    { GLM_API_KEY: "glm-test-key-global" },
    { fetchImpl, previousTotalSpend: 10.0 },
  );

  assert.equal(card.state, "ready");
  assert.equal(card.id, "zai");
  assert.equal(card.plan, "GLM Coding Pro");
  assert.equal(card.billing, undefined);
  assert.deepEqual(
    card.windows.map((w) => [w.id, w.label, w.durationSeconds, w.usedPercent]),
    [
      ["five_hour", "5-hour", 18_000, 35],
      ["weekly", "Weekly", 604_800, 42.5],
      ["mcp", "MCP", null, 20],
    ],
  );
  assert.equal(card.windows[1].resetsAt, "2030-01-08T00:00:00.000Z");
  assert.equal(card.windows[2].kind, "billing");
  assert.equal(card.windows[2].resetDescription, "Monthly");
  assert.equal(card.windows[2].remaining, 80);
  assert.equal(card.windows[2].resetsAt, "2030-02-01T00:00:00.000Z");

  assert.deepEqual(card.balance, {
    label: "Cash balance (USD)",
    value: 0,
    unit: "USD",
    totalSpend: 12.5,
    spendDelta: 2.5,
  });
  assert.equal(calls.length, 3);
  assert.ok(calls.every((c) => c.url.startsWith("https://api.z.ai/")));
});

test("Z.AI: handles HTTP 200 business code 500 (no subscription) while preserving CN cash balance, and code 401 as auth_error", async () => {
  const seenUrls = [];
  const noSubCard = await collectZaiUsage(
    { ZAI_API_KEY: "cn-cash-only-key", ZAI_API_REGION: "cn" },
    {
      fetchImpl: async (url) => {
        seenUrls.push(String(url));
        if (String(url).includes("/quota/limit")) {
          return jsonResponse(200, { code: 500, success: false, msg: "no subscription" });
        }
        if (String(url).includes("/query-customer-account-report")) {
          return jsonResponse(200, {
            code: 200,
            data: { availableBalance: "88.5", totalSpendAmount: null },
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    },
  );
  assert.equal(noSubCard.state, "ready");
  assert.equal(noSubCard.billing, "prepaid");
  assert.deepEqual(noSubCard.windows, []);
  assert.equal(noSubCard.balance.unit, "CNY");
  assert.equal(noSubCard.balance.value, 88.5);
  // null totalSpendAmount must NOT turn into 0 via Number(null).
  assert.equal(noSubCard.balance.totalSpend, undefined);
  // Subscription list must NOT be called when quota returned no windows.
  assert.ok(seenUrls.every((u) => !u.includes("/subscription/list")));
  assert.ok(seenUrls.every((u) => u.startsWith("https://open.bigmodel.cn/")));

  const authErrCard = await collectZaiUsage(
    { ZAI_API_KEY: "expired.secret.token" },
    {
      fetchImpl: async () =>
        jsonResponse(200, {
          code: 401,
          success: false,
          msg: "invalid token expired.secret.token",
        }),
    },
  );
  assert.equal(authErrCard.state, "auth_error");
  assert.equal(authErrCard.retryable, false);
  assert.doesNotMatch(authErrCard.message, /expired\.secret\.token/);
});

test("Z.AI: supports Team Coding Plan (?type=2 with org & project headers) and ZCode billing (X-Device-Mid + summed grouping)", async () => {
  const teamCalls = [];
  const teamCard = await collectZaiUsage(
    {
      ZAI_TEAM_API_KEY: "team-key-1",
      ZAI_TEAM_ORGANIZATION_ID: "org-42",
      ZAI_TEAM_PROJECT_ID: "proj-7",
    },
    {
      fetchImpl: async (url, opts) => {
        teamCalls.push({ url: String(url), headers: opts.headers });
        return jsonResponse(200, {
          code: 200,
          data: {
            plan_name: "Team Max",
            limits: [
              { type: "TOKENS_LIMIT", unit: 5, number: 300, percentage: 18 },
            ],
          },
        });
      },
    },
  );
  assert.equal(teamCard.state, "ready");
  assert.equal(teamCard.plan, "Team Max");
  assert.equal(teamCalls[0].url, "https://open.bigmodel.cn/api/monitor/usage/quota/limit?type=2");
  assert.equal(teamCalls[0].headers["bigmodel-organization"], "org-42");
  assert.equal(teamCalls[0].headers["bigmodel-project"], "proj-7");
  assert.equal(teamCard.windows[0].id, "five_hour");
  assert.equal(teamCard.windows[0].usedPercent, 18);

  // ZCode billing with X-Device-Mid loaded from telemetry-state.json
  const dir = await mkdtemp(join(tmpdir(), "burnrings-zcode-"));
  const telemetryFile = join(dir, "telemetry-state.json");
  await writeFile(telemetryFile, JSON.stringify({ deviceMid: "mid-device-999" }));
  try {
    let seenMid = null;
    const zcodeCard = await collectZaiUsage(
      { ZAI_ZCODE_TOKEN: "zcode-jwt-token" },
      {
        zcodeTelemetryPath: telemetryFile,
        fetchImpl: async (url, opts) => {
          assert.equal(String(url), "https://zcode.z.ai/api/v1/zcode-plan/billing/balance");
          seenMid = opts.headers["X-Device-Mid"];
          return jsonResponse(200, {
            code: 200,
            data: {
              plans: [
                {
                  plan_id: "p1",
                  entitlements: [
                    { entitlement_id: "e1", period: "daily" },
                    { entitlement_id: "e2", period: "one_time" },
                  ],
                },
              ],
              balances: [
                // 10/100 (10%) + 90/900 (10%) vs unbalanced: 10/100 + 400/900 = 410/1000 = 41% (NOT avg(10%, 44.4%) = 27.2%!)
                {
                  show_name: "Start Pack",
                  plan_id: "p1",
                  entitlement_id: "e1",
                  total_units: 100,
                  used_units: 10,
                  remaining_units: 90,
                  period_end: "2030-05-02T00:00:00.000Z",
                },
                {
                  show_name: "  start pack ",
                  plan_id: "p1",
                  entitlement_id: "e2",
                  total_units: 900,
                  used_units: 400,
                  remaining_units: 500,
                  expires_at: "2030-05-01T12:00:00.000Z",
                },
              ],
            },
          });
        },
      },
    );
    assert.equal(seenMid, "mid-device-999");
    assert.equal(zcodeCard.state, "ready");
    assert.equal(zcodeCard.windows.length, 1);
    assert.equal(zcodeCard.windows[0].usedPercent, 41);
    assert.equal(zcodeCard.windows[0].used, 410);
    assert.equal(zcodeCard.windows[0].limit, 1000);
    assert.equal(zcodeCard.windows[0].resetsAt, "2030-05-01T12:00:00.000Z");
    assert.equal(zcodeCard.windows[0].boundaryKind, "mixed");

    const parsedDirect = parseZcodeStartPlanBalances({ data: { balances: [] } });
    assert.deepEqual(parsedDirect, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  // Missing deviceMid with ZCode-only config asks for configuration instead of getting 400/3001
  const missingMid = await collectZaiUsage(
    { ZAI_ZCODE_TOKEN: "zcode-jwt-token" },
    { zcodeTelemetryPath: join(dir, "does-not-exist.json") },
  );
  assert.equal(missingMid.state, "needs_configuration");

  // Rejects unexpected empty object payload in normalizer
  assert.throws(() => normalizeZaiUsage({}));
});

test("Z.AI: refuses HTTP 302 redirects without forwarding credentials", async () => {
  const card = await collectZaiUsage(
    { ZAI_API_KEY: "zai-redirect-test" },
    {
      fetchImpl: async () =>
        new Response(null, {
          status: 302,
          headers: { Location: "https://attacker.example/steal" },
        }),
    },
  );
  assert.equal(card.state, "error");
  assert.equal(card.retryable, false);
  assert.match(card.message, /redirect.*302/i);
  assert.doesNotMatch(card.message, /attacker\.example/);
});

// ============================================================================
// 2. MiniMax
// ============================================================================

test("MiniMax: inverts remaining% -> used%, selects only general row, applies placeholder guard, and handles s vs ms timestamps", () => {
  assert.equal(isMiniMaxConfigured({}), false);
  assert.equal(isMiniMaxConfigured({ MINIMAX_CODING_API_KEY: "mm-key" }), true);
  assert.equal(isMiniMaxConfigured({ MINIMAX_API_KEY: "mm-key" }), true);

  const card = normalizeMiniMaxUsage({
    base_resp: { status_code: 0, status_msg: "success" },
    data: {
      model_remains: [
        {
          model_name: "video-01",
          current_interval_remaining_percent: 5,
          current_interval_status: 1,
        },
        {
          model_name: "general",
          current_interval_remaining_percent: 35,
          current_interval_status: 1,
          end_time: 1893456000, // seconds -> * 1000
          current_weekly_remaining_percent: 100,
          current_weekly_status: 3, // placeholder guard -> MUST skip!
          weekly_end_time: 1894060800000,
        },
      ],
    },
  });

  assert.equal(card.state, "ready");
  assert.equal(card.windows.length, 1);
  assert.equal(card.windows[0].id, "five_hour");
  assert.equal(card.windows[0].usedPercent, 65);
  assert.equal(card.windows[0].remaining, 35);
  assert.equal(card.windows[0].resetsAt, "2030-01-01T00:00:00.000Z");

  // Weekly with status=1 and remaining=80 IS included (20% used)
  const both = normalizeMiniMaxUsage({
    model_remains: [
      {
        model_name: "general",
        current_interval_remaining_percent: 100,
        current_interval_status: 1,
        end_time: 1893456000000,
        current_weekly_remaining_percent: 80,
        current_weekly_status: 1,
        weekly_end_time: 1894060800000,
      },
    ],
  });
  assert.deepEqual(
    both.windows.map((w) => [w.id, w.usedPercent]),
    [
      ["five_hour", 0],
      ["weekly", 20],
    ],
  );
});

test("MiniMax: auto-region fallback handles both HTTP 400 + 1004 and HTTP 200 + 1004, and legacy endpoint fallback", async () => {
  // Case A: HTTP 400 + status_code 1004 on en -> falls back to cn
  const urlsA = [];
  const cardA = await collectMiniMaxUsage(
    { MINIMAX_CODING_API_KEY: "mm-cn-key-a" },
    {
      resetRegionCache: true,
      fetchImpl: async (url) => {
        urlsA.push(String(url));
        if (String(url).includes("api.minimax.io")) {
          return jsonResponse(400, { base_resp: { status_code: 1004, status_msg: "login fail" } });
        }
        return jsonResponse(200, {
          base_resp: { status_code: 0 },
          data: {
            model_remains: [
              {
                model_name: "general",
                current_interval_remaining_percent: 60,
                current_interval_status: 1,
                end_time: 1893456000000,
              },
            ],
          },
        });
      },
    },
  );
  assert.equal(cardA.state, "ready");
  assert.equal(cardA.windows[0].usedPercent, 40);
  assert.match(cardA.plan, /CN/);
  assert.ok(urlsA.some((u) => u.startsWith("https://api.minimax.io/")));
  assert.ok(urlsA.some((u) => u.startsWith("https://api.minimaxi.com/v1/token_plan/remains")));

  // Case B: HTTP 200 + status_code 1004 on en -> falls back to cn legacy when cn primary returns 404
  const cardB = await collectMiniMaxUsage(
    { MINIMAX_CODING_API_KEY: "mm-cn-key-b" },
    {
      resetRegionCache: true,
      fetchImpl: async (url) => {
        if (String(url).includes("api.minimax.io")) {
          return jsonResponse(200, { base_resp: { status_code: 1004, status_msg: "invalid key" } });
        }
        if (String(url).endsWith("/v1/token_plan/remains")) {
          return jsonResponse(404, { error: "not found" });
        }
        if (String(url).endsWith("/v1/api/openplatform/coding_plan/remains")) {
          return jsonResponse(200, {
            base_resp: { status_code: 0 },
            model_remains: [
              {
                model_name: "general",
                current_interval_remaining_percent: 25,
                current_interval_status: 1,
                end_time: 1893456000000,
              },
            ],
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    },
  );
  assert.equal(cardB.state, "ready");
  assert.equal(cardB.windows[0].usedPercent, 75);
  assert.match(cardB.source, /Coding Plan API \(CN\)/);
});

test("MiniMax: transport failure on primary region is NOT masked by foreign-region 1004 on alternate region", async () => {
  const seenUrls = [];
  const card = await collectMiniMaxUsage(
    { MINIMAX_CODING_API_KEY: "mm-en-key-offline" },
    {
      resetRegionCache: true,
      fetchImpl: async (url) => {
        seenUrls.push(String(url));
        if (String(url).includes("api.minimax.io")) {
          const err = new Error("fetch failed");
          err.cause = { code: "ECONNRESET" };
          throw err;
        }
        return jsonResponse(400, { base_resp: { status_code: 1004, status_msg: "login fail" } });
      },
    },
  );
  // Skipped legacy URL on en after transport failure
  assert.equal(
    seenUrls.filter((u) => u.includes("api.minimax.io")).length,
    1,
  );
  // Must remain retryable error, NEVER flipped to auth_error!
  assert.equal(card.state, "error");
  assert.equal(card.retryable, true);
  assert.match(card.message, /Connection reset/);
});

test("MiniMax: API wallet billingMode=api supports zero/negative balances and optional spend sum", async () => {
  const card = await collectMiniMaxUsage(
    {
      MINIMAX_API_KEY: "mm-wallet-key",
      MINIMAX_BILLING_MODE: "api",
      MINIMAX_API_REGION: "cn",
    },
    {
      fetchImpl: async (url) => {
        if (String(url).includes("/account/query_balance")) {
          return jsonResponse(200, {
            base_resp: { status_code: 0 },
            available_amount: -1.25,
          });
        }
        if (String(url).includes("/account/amount")) {
          return jsonResponse(200, {
            base_resp: { status_code: 0 },
            consume_cash_sum: 42.5,
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    },
  );
  assert.equal(card.state, "ready");
  assert.equal(card.billing, "prepaid");
  assert.deepEqual(card.windows, []);
  assert.deepEqual(card.balance, {
    label: "Available balance (CNY)",
    value: -1.25,
    unit: "CNY",
    totalSpend: 42.5,
  });

  // Missing/non-numeric available_amount throws
  assert.throws(() =>
    normalizeMiniMaxUsage({ base_resp: { status_code: 0 }, available_amount: "n/a" }, { billingMode: "api" }),
  );
});

// ============================================================================
// 3. Volcengine Ark
// ============================================================================

test("Volcengine: signVolcengineRequest matches exact HMAC-SHA256 spec (NO AWS4 prefix, RFC 3986, no wire Host header)", () => {
  const now = new Date("2026-12-27T19:08:02.000Z");
  const signed = signVolcengineRequest({
    accessKeyId: "AKLTtestAccessKey",
    secretAccessKey: "testSecretKey123",
    action: "GetCodingPlanUsage",
    region: "cn-beijing",
    now,
  });

  assert.equal(
    signed.url,
    "https://open.volcengineapi.com/?Action=GetCodingPlanUsage&Version=2024-01-01",
  );
  assert.equal(signed.headers.Host, undefined);
  assert.equal(signed.headers.host, undefined);
  assert.equal(signed.headers["X-Date"], "20261227T190802Z");
  assert.equal(
    signed.headers["X-Content-Sha256"],
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  );

  // Independent cryptographic derivation WITHOUT "AWS4" prefix
  const emptyHash = createHash("sha256").update("").digest("hex");
  const expectedCanonical =
    "POST\n/\nAction=GetCodingPlanUsage&Version=2024-01-01\n" +
    "content-type:application/x-www-form-urlencoded; charset=utf-8\n" +
    "host:open.volcengineapi.com\n" +
    `x-content-sha256:${emptyHash}\n` +
    "x-date:20261227T190802Z\n\n" +
    "content-type;host;x-content-sha256;x-date\n" +
    emptyHash;
  const expectedScope = "20261227/cn-beijing/ark/request";
  const expectedSts =
    `HMAC-SHA256\n20261227T190802Z\n${expectedScope}\n` +
    createHash("sha256").update(expectedCanonical).digest("hex");
  const kDate = createHmac("sha256", Buffer.from("testSecretKey123", "utf8"))
    .update("20261227")
    .digest();
  const kRegion = createHmac("sha256", kDate).update("cn-beijing").digest();
  const kService = createHmac("sha256", kRegion).update("ark").digest();
  const kSigning = createHmac("sha256", kService).update("request").digest();
  const expectedSig = createHmac("sha256", kSigning).update(expectedSts).digest("hex");

  assert.equal(signed.canonicalRequest, expectedCanonical);
  assert.equal(signed.signature, expectedSig);
  assert.equal(
    signed.headers.Authorization,
    `HMAC-SHA256 Credential=AKLTtestAccessKey/${expectedScope}, SignedHeaders=content-type;host;x-content-sha256;x-date, Signature=${expectedSig}`,
  );

  // Confirm AWS4 prefix would have produced a different signature
  const wrongKDate = createHmac("sha256", Buffer.from("AWS4testSecretKey123", "utf8"))
    .update("20261227")
    .digest();
  assert.notDeepEqual(kDate, wrongKDate);

  // Verify RFC 3986 encoding for !'()* in query parameters
  const special = signVolcengineRequest({
    accessKeyId: "AKLTtest",
    secretAccessKey: "sk",
    query: { Z: "a!b'c(d)e*f", A: "1" },
    now,
  });
  assert.ok(special.url.includes("A=1&Z=a%21b%27c%28d%29e%2Af"));
});

test("Volcengine: Lane A merges Coding Plan + Agent Plan, silently omits inherited 403/404, and preserves inherited 429/5xx", async () => {
  assert.equal(isVolcengineConfigured({}), false);
  assert.equal(
    isVolcengineConfigured({ VOLCENGINE_ACCESS_KEY_ID: "AKLT123", VOLCENGINE_SECRET_ACCESS_KEY: "sk" }),
    true,
  );
  assert.equal(
    isVolcengineConfigured({ VOLCENGINE_ACCESS_KEY_ID: "not-aklt", VOLCENGINE_SECRET_ACCESS_KEY: "sk" }),
    false,
  );

  const codingPayload = {
    Result: {
      PlanTier: "PLAN_TIER_PRO",
      UpdateTimestamp: 1893456000,
      QuotaUsage: [
        { Level: "5-hour", Percent: 15, ResetTimestamp: 1893474000 },
        { Level: "weekly", Percent: 40, ResetTimestamp: 1894060800 },
      ],
    },
  };
  const agentPayload = {
    Result: {
      PlanType: "Agent Pro",
      AFPFiveHour: { Quota: 1000, Used: 250, ResetTime: 1893474000 },
      AFPDaily: { Quota: 0, Used: 0, ResetTime: 0 }, // excluded by Quota <= 0
      AFPWeekly: { Quota: 5000, Used: 1000, ResetTime: 1894060800 },
    },
  };

  // Both succeed -> merged with distinct groups
  const merged = await collectVolcengineUsage(
    { VOLCENGINE_ACCESS_KEY_ID: "AKLTkey", VOLCENGINE_SECRET_ACCESS_KEY: "sk-val" },
    {
      fetchImpl: async (url) => {
        if (String(url).includes("Action=GetCodingPlanUsage")) {
          return jsonResponse(200, codingPayload);
        }
        if (String(url).includes("Action=GetAFPUsage")) {
          return jsonResponse(200, agentPayload);
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    },
  );
  assert.equal(merged.state, "ready");
  assert.equal(merged.plan, "PRO + Agent Pro");
  assert.deepEqual(
    merged.windows.map((w) => [w.id, w.group, w.usedPercent]),
    [
      ["coding_five_hour", "Coding Plan", 15],
      ["coding_weekly", "Coding Plan", 40],
      ["agent_five_hour", "Agent Plan", 25],
      ["agent_weekly", "Agent Plan", 20],
    ],
  );

  // Inherited 403/404 on Agent Plan -> silently omitted (clean Coding-only card)
  const codingOnly = await collectVolcengineUsage(
    { VOLCENGINE_ACCESS_KEY_ID: "AKLTkey", VOLCENGINE_SECRET_ACCESS_KEY: "sk-val" },
    {
      fetchImpl: async (url) => {
        if (String(url).includes("Action=GetCodingPlanUsage")) {
          return jsonResponse(200, codingPayload);
        }
        return jsonResponse(404, { ResponseMetadata: { Error: { Code: "NotFound" } } });
      },
    },
  );
  assert.equal(codingOnly.state, "ready");
  assert.equal(codingOnly.plan, "PRO");
  assert.equal(codingOnly.message, null);
  assert.deepEqual(codingOnly.windows.map((w) => w.id), ["five_hour", "weekly"]);

  // Inherited 429 on Agent Plan -> NOT silently erased; preserves warning + Retry-After
  const withAgent429 = await collectVolcengineUsage(
    { VOLCENGINE_ACCESS_KEY_ID: "AKLTkey", VOLCENGINE_SECRET_ACCESS_KEY: "sk-val" },
    {
      fetchImpl: async (url) => {
        if (String(url).includes("Action=GetCodingPlanUsage")) {
          return jsonResponse(200, codingPayload);
        }
        return jsonResponse(429, { error: "rate limited" }, { "Retry-After": "30" });
      },
    },
  );
  assert.equal(withAgent429.state, "ready");
  assert.match(withAgent429.message, /Agent Plan quota check failed/i);
  assert.equal(withAgent429[RETRY_AFTER_MS], 30_000);

  // Non-AKLT key must NEVER invoke billable chat-completion probes
  let networkCalls = 0;
  const nonAklt = await collectVolcengineUsage(
    { VOLCENGINE_ACCESS_KEY_ID: "ark-bearer-key-123" },
    {
      fetchImpl: async () => {
        networkCalls += 1;
        throw new Error("must not probe");
      },
    },
  );
  assert.equal(nonAklt.state, "needs_configuration");
  assert.equal(networkCalls, 0);

  // Standalone normalizers
  const normCoding = normalizeVolcengineCodingUsage(codingPayload);
  assert.equal(normCoding.plan, "PRO");
  const normAgent = normalizeVolcengineAgentUsage(agentPayload);
  assert.equal(normAgent.windows.length, 2);
});

test("Volcengine: Lane B arkcli never passes --product, handles auth_method=none, and handles omitted used after reset", async () => {
  const seenCalls = [];
  const card = await collectVolcengineUsage(
    { USAGE_HUB_ARKCLI_BIN: "/usr/local/bin/arkcli" },
    {
      execFileImpl: async (bin, args, opts) => {
        seenCalls.push({ bin, args, opts });
        return {
          stdout: JSON.stringify({
            viewer: { account_id: "acct1", auth_method: "oauth" },
            items: [
              {
                product: "coding-plan",
                subscribed: true,
                tier: "Pro",
                periods: [
                  // Omitted `used` when percent === 0 -> used=0, remaining=1000
                  { label: "5h", percent: 0, total: 1000, reset_at: "2030-01-01T05:00:00Z" },
                  // Omitted `used` when percent > 0 -> keep used=null (do NOT invent 0!)
                  { label: "weekly", percent: 25, total: 5000, reset_at: "2030-01-07T00:00:00Z" },
                  // Percentage-only (both total & used absent)
                  { label: "monthly", percent: 55.5, reset_at: "2030-02-01T00:00:00Z" },
                ],
              },
              {
                product: "agent-plan",
                subscribed: false,
                periods: [{ label: "5h", percent: 0 }],
              },
            ],
          }),
          stderr: "",
        };
      },
    },
  );

  assert.equal(seenCalls.length, 1);
  assert.deepEqual(seenCalls[0].args, ["usage", "plan", "--format", "json"]);
  assert.ok(!seenCalls[0].args.includes("--product"));
  assert.equal(seenCalls[0].opts.shell, false);
  assert.equal(seenCalls[0].opts.env.ARKCLI_NO_UPDATE_NOTIFIER, "1");

  assert.equal(card.state, "ready");
  assert.equal(card.plan, "Coding Plan Pro");
  assert.equal(card.windows.length, 3);
  assert.deepEqual(
    card.windows.map((w) => [w.id, w.usedPercent, w.used, w.limit, w.remaining]),
    [
      ["five_hour", 0, 0, 1000, 1000],
      ["weekly", 25, null, 5000, null],
      ["monthly", 55.5, null, null, null],
    ],
  );

  const unauth = normalizeArkCliUsage({
    viewer: { auth_method: "none" },
    items: [],
  });
  assert.equal(unauth.state, "needs_configuration");
  assert.equal(unauth.retryable, false);
});

// ============================================================================
// 4. Alibaba Cloud Bailian (`bl` CLI ONLY)
// ============================================================================

test("Alibaba: Personal CLI expands double-stringified JSON, pins bare timestamps to +08:00, validates [0,1] ratios, and never synthesizes missing windows", async () => {
  assert.equal(isAlibabaConfigured({}), false);
  assert.equal(isAlibabaConfigured({ ALIBABA_BAILIAN_MODE: "cn-personal" }), true);
  assert.equal(isAlibabaConfigured({ USAGE_HUB_BL_BIN: "/opt/homebrew/bin/bl" }), true);

  const seenCalls = [];
  const card = await collectAlibabaUsage(
    {
      USAGE_HUB_BL_BIN: "/opt/homebrew/bin/bl",
      ALIBABA_BAILIAN_MODE: "intl-personal",
      DEEPSEEK_API_KEY: "must-never-leak-to-bl",
      OPENAI_ADMIN_KEY: "also-must-never-leak",
    },
    {
      execFileImpl: async (bin, args, opts) => {
        seenCalls.push({ bin, args, opts });
        return {
          stdout: JSON.stringify({
            success: true,
            // Double-stringified JSON inside `data`!
            data: JSON.stringify({
              payload: JSON.stringify({
                // Only monthly present (5h and weekly retired on newer plans)
                PER1MONTHPERCENTAGE: 0.375,
                per1MonthResetTime: "2030-06-01 00:00:00",
              }),
            }),
          }),
          stderr: "",
        };
      },
    },
  );

  assert.equal(seenCalls.length, 1);
  assert.deepEqual(seenCalls[0].args, [
    "console",
    "call",
    "--api",
    "zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/usage",
    "--data",
    "{}",
    "--console-region",
    "ap-southeast-1",
    "--console-site",
    "international",
    "--output",
    "json",
  ]);
  assert.equal(seenCalls[0].opts.shell, false);
  assert.equal(seenCalls[0].opts.env.NO_UPDATE_NOTIFIER, "1");
  assert.equal(seenCalls[0].opts.env.DEEPSEEK_API_KEY, undefined);
  assert.equal(seenCalls[0].opts.env.OPENAI_ADMIN_KEY, undefined);

  assert.equal(card.state, "ready");
  assert.equal(card.windows.length, 1);
  assert.equal(card.windows[0].id, "monthly");
  assert.equal(card.windows[0].usedPercent, 37.5);
  // 2030-06-01 00:00:00+08:00 === 2030-05-31T16:00:00.000Z
  assert.equal(card.windows[0].resetsAt, "2030-05-31T16:00:00.000Z");

  // Bare yyyy-MM-dd HH:mm (without seconds) also pins to +08:00
  const parsed = parseAlibabaPersonalUsage({
    per5HourPercentage: 0.2,
    per5HourResetTime: "2030-06-01 13:30",
  });
  assert.equal(parsed.windows.length, 1);
  assert.equal(parsed.windows[0].id, "five_hour");
  assert.equal(parsed.windows[0].usedPercent, 20);
  assert.equal(parsed.windows[0].resetsAt, "2030-06-01T05:30:00.000Z");

  // Invalid out-of-range ratios fail closed
  assert.throws(() => parseAlibabaPersonalUsage({ per1MonthPercentage: 1.5 }));
  assert.throws(() => parseAlibabaPersonalUsage({ per1MonthPercentage: -0.1 }));
  assert.throws(() => parseAlibabaPersonalUsage({ per1MonthPercentage: "0.5" }));
});

test("Alibaba: Team CLI paginates list-seats, deduplicates SeatId, filters active CREDITS, and publishes resetsAt only when ends.size === 1", async () => {
  const nowMs = Date.parse("2030-01-15T00:00:00.000Z");
  const start = Date.parse("2030-01-01T00:00:00.000Z");
  const endA = Date.parse("2030-02-01T00:00:00.000Z");
  const endB = Date.parse("2030-02-05T00:00:00.000Z");

  const seenCalls = [];
  const makeSeat = (id, total, left, end = endA, status = "NORMAL") => ({
    SeatId: id,
    Status: status,
    StartTime: start,
    EndTime: Date.parse("2031-01-01T00:00:00.000Z"),
    EquityList: [
      {
        EquityType: "CREDITS",
        CycleStartTime: start,
        CycleEndTime: end,
        CycleTotalValue: total,
        CycleSurplusValue: left,
      },
    ],
  });

  const teamCard = await collectAlibabaUsage(
    { USAGE_HUB_BL_BIN: "/usr/local/bin/bl", ALIBABA_BAILIAN_MODE: "cn" },
    {
      nowMs,
      execFileImpl: async (_bin, args, opts) => {
        seenCalls.push({ args, env: opts.env });
        const pageNo = Number(args[args.indexOf("--page-no") + 1]);
        if (pageNo === 1) {
          // 10 items on page 1 (exact page size) so paginator fetches page 2
          return {
            stdout: JSON.stringify({
              Success: true,
              Data: {
                Total: 12,
                PageNo: 1,
                PageSize: 10,
                Items: [
                  makeSeat("seat-1", 1000, 400),
                  makeSeat("seat-2", 2000, 1500),
                  makeSeat("seat-expired", 1000, 500, endA, "EXPIRED"),
                  ...Array.from({ length: 7 }, (_, i) =>
                    makeSeat(`seat-inactive-${i}`, 1000, 1000, endA, "SUSPENDED"),
                  ),
                ],
              },
            }),
            stderr: "",
          };
        }
        return {
          stdout: JSON.stringify({
            Success: true,
            Data: {
              Total: 12,
              PageNo: 2,
              PageSize: 10,
              Items: [
                // Duplicate seat-1 MUST be deduplicated!
                makeSeat("seat-1", 1000, 400),
                makeSeat("seat-3", 1000, 100),
              ],
            },
          }),
          stderr: "",
        };
      },
    },
  );

  assert.equal(seenCalls.length, 2);
  assert.equal(seenCalls[0].env.BAILIAN_BASE_URL, "https://dashscope.aliyuncs.com");
  assert.equal(seenCalls[0].env.DASHSCOPE_BASE_URL, "https://dashscope.aliyuncs.com");
  assert.equal(teamCard.state, "ready");
  // Active seats: seat-1 (1000/400) + seat-2 (2000/1500) + seat-3 (1000/100) => total 4000, remaining 2000, used 2000 => 50%
  assert.equal(teamCard.windows.length, 1);
  assert.equal(teamCard.windows[0].limit, 4000);
  assert.equal(teamCard.windows[0].remaining, 2000);
  assert.equal(teamCard.windows[0].used, 2000);
  assert.equal(teamCard.windows[0].usedPercent, 50);
  assert.equal(teamCard.windows[0].resetsAt, "2030-02-01T00:00:00.000Z");

  // Staggered CycleEndTime -> ends.size === 2 -> resetsAt MUST be null!
  const staggered = parseAlibabaTeamSeats(
    [makeSeat("s1", 100, 50, endA), makeSeat("s2", 100, 50, endB)],
    { nowMs },
  );
  assert.equal(staggered.windows[0].resetsAt, null);

  // Zero active seats with valid empty list -> healthy empty windows
  const emptyTeam = parseAlibabaTeamSeats(
    { Success: true, Data: { Total: 0, PageNo: 1, PageSize: 10, Items: [] } },
    { nowMs },
  );
  assert.equal(emptyTeam.state, "ready");
  assert.deepEqual(emptyTeam.windows, []);

  // Exit code 3 => needs_configuration
  const authExit = await collectAlibabaUsage(
    { USAGE_HUB_BL_BIN: "/usr/local/bin/bl", ALIBABA_BAILIAN_MODE: "cn-personal" },
    {
      execFileImpl: async () => {
        const err = new Error("not logged in");
        err.code = 3;
        throw err;
      },
    },
  );
  assert.equal(authExit.state, "needs_configuration");
  assert.equal(authExit.retryable, false);

  // Intl team sets dashscope-intl URLs
  let intlEnv = null;
  await collectAlibabaUsage(
    { USAGE_HUB_BL_BIN: "/usr/local/bin/bl", ALIBABA_BAILIAN_MODE: "intl" },
    {
      nowMs,
      execFileImpl: async (_bin, _args, opts) => {
        intlEnv = opts.env;
        return {
          stdout: JSON.stringify({ Success: true, Data: { Total: 0, Items: [] } }),
          stderr: "",
        };
      },
    },
  );
  assert.equal(intlEnv.BAILIAN_BASE_URL, "https://dashscope-intl.aliyuncs.com");
  assert.equal(intlEnv.DASHSCOPE_BASE_URL, "https://dashscope-intl.aliyuncs.com");
});

// ============================================================================
// 5. Generic Relay Adapters
// ============================================================================

test("Relay: URL normalization, dot-path prototype guard, and adapter allowlist", async () => {
  assert.equal(isRelayConfigured({}), false);
  assert.equal(
    isRelayConfigured({
      RELAY_ADAPTER: "newapi-token",
      RELAY_BASE_URL: "https://relay.example.com",
      RELAY_API_KEY: "sk-123",
    }),
    true,
  );

  assert.equal(
    normalizeRelayBaseUrl("https://relay.example.com/v1/"),
    "https://relay.example.com",
  );
  assert.equal(
    normalizeRelayBaseUrl("https://relay.example.com/v1/", { stripV1: false }),
    "https://relay.example.com/v1",
  );
  assert.equal(
    normalizeRelayBaseUrl("http://127.0.0.1:8080/v1"),
    "http://127.0.0.1:8080",
  );
  assert.throws(() => normalizeRelayBaseUrl("http://relay.example.com"));
  assert.throws(() => normalizeRelayBaseUrl("https://user:pass@relay.example.com"));
  assert.throws(() => normalizeRelayBaseUrl("https://relay.example.com?foo=1"));
  assert.throws(() => normalizeRelayBaseUrl("https://relay.example.com#frag"));

  assert.equal(readDotPath({ a: { b: { c: 42 } } }, "a.b.c"), 42);
  assert.equal(readDotPath({ a: {} }, "a.missing"), undefined);
  assert.throws(() => readDotPath({}, "__proto__.polluted"));
  assert.throws(() => readDotPath({}, "a.constructor.prototype"));
  assert.throws(() => readDotPath({}, "a.prototype.b"));
  assert.throws(() => readDotPath({}, "a.b.c.d.e.f.g.h.i.j.k.l.m")); // 13 segments > 12

  const unknownAdapter = await collectRelayUsage({
    RELAY_ADAPTER: "mystery-guess",
    RELAY_BASE_URL: "https://relay.example.com",
    RELAY_API_KEY: "sk-123",
  });
  assert.equal(unknownAdapter.state, "needs_configuration");
  assert.equal(unknownAdapter.retryable, false);
});

test("Relay: newapi-account scales quota_per_unit, handles optional New-Api-User, enforces UTC-hour guard, and surfaces legacy token retirement", async () => {
  const seenRequests = [];
  const now = new Date("2030-03-15T10:00:00.000Z");

  // UTC timezone (offset 0 -> local midnight aligned to UTC hour -> fetches /api/data/self)
  const card = await collectRelayUsage(
    {
      RELAY_ADAPTER: "newapi-account",
      RELAY_BASE_URL: "https://relay.example.com/v1/",
      RELAY_API_KEY: "nap_scoped_token",
      RELAY_USER_ID: "42",
      RELAY_NAME: "My NewAPI",
    },
    {
      now,
      tzOffsetMinutes: 0,
      fetchImpl: async (url, opts) => {
        seenRequests.push({ url: String(url), headers: opts.headers });
        if (String(url).endsWith("/api/status")) {
          return jsonResponse(200, {
            success: true,
            data: { quota_per_unit: 500_000, enable_data_export: true },
          });
        }
        if (String(url).endsWith("/api/user/self")) {
          return jsonResponse(200, {
            success: true,
            data: {
              quota: 2_500_000, // $5.00
              used_quota: 7_500_000, // $15.00
              unlimited_quota: false,
              request_count: 123,
              group: "vip",
            },
          });
        }
        if (String(url).includes("/api/data/self")) {
          return jsonResponse(200, {
            success: true,
            data: [{ quota: 250_000 }, { quota: 250_000 }], // $1.00
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    },
  );

  assert.equal(card.state, "ready");
  assert.equal(card.name, "My NewAPI");
  assert.equal(card.plan, "vip");
  assert.equal(card.balance.value, 5);
  assert.equal(card.spend.allTime, 15);
  assert.equal(card.spend.today, 1);
  assert.equal(card.spend.week, 1);
  assert.equal(card.spend.month, 1);
  assert.equal(card.requestCount, 123);
  const selfReq = seenRequests.find((r) => r.url.endsWith("/api/user/self"));
  assert.equal(selfReq.headers["New-Api-User"], "42");

  // IST half-hour timezone (UTC+5:30 => tzOffsetMinutes = -330): MUST skip /api/data/self!
  // Also omit New-Api-User when RELAY_USER_ID is blank.
  const istRequests = [];
  const istCard = await collectRelayUsage(
    {
      RELAY_ADAPTER: "newapi-account",
      RELAY_BASE_URL: "https://relay.example.com",
      RELAY_API_KEY: "nap_scoped_token",
    },
    {
      now,
      tzOffsetMinutes: -330,
      fetchImpl: async (url, opts) => {
        istRequests.push({ url: String(url), headers: opts.headers });
        if (String(url).endsWith("/api/status")) {
          return jsonResponse(200, { success: true, data: { quota_per_unit: 500_000 } });
        }
        return jsonResponse(200, {
          success: true,
          data: { quota: -1, used_quota: 500_000, unlimited_quota: false },
        });
      },
    },
  );
  assert.equal(istCard.state, "ready");
  assert.equal(istCard.unlimited, true);
  assert.equal(istCard.balance, null);
  assert.equal(istCard.spend.today, null);
  assert.ok(istRequests.every((r) => !r.url.includes("/api/data/self")));
  const selfNoUser = istRequests.find((r) => r.url.endsWith("/api/user/self"));
  assert.equal(selfNoUser.headers["New-Api-User"], undefined);

  // Legacy token retirement message on HTTP 401
  const retired = await collectRelayUsage(
    {
      RELAY_ADAPTER: "newapi-account",
      RELAY_BASE_URL: "https://relay.example.com",
      RELAY_API_KEY: "legacy-token",
    },
    {
      fetchImpl: async (url) => {
        if (String(url).endsWith("/api/status")) return jsonResponse(200, { data: {} });
        return jsonResponse(401, { code: "ACCESS_TOKEN_LEGACY_RETIRED", message: "retired" });
      },
    },
  );
  assert.equal(retired.state, "auth_error");
  assert.equal(retired.retryable, false);
});

test("Relay: newapi-token and oneapi-billing (cents / 100)", async () => {
  const tokenCard = await collectRelayUsage(
    {
      RELAY_ADAPTER: "newapi-token",
      RELAY_BASE_URL: "https://relay.example.com/v1",
      RELAY_API_KEY: "sk-token-only",
    },
    {
      fetchImpl: async (url) => {
        if (String(url).endsWith("/api/status")) {
          return jsonResponse(200, { data: { quota_per_unit: 100_000 } });
        }
        if (String(url).endsWith("/api/usage/token/")) {
          return jsonResponse(200, {
            success: true,
            data: {
              total_available: 400_000, // $4
              total_used: 600_000, // $6
              unlimited_quota: false,
              expires_at: 1893456000,
            },
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    },
  );
  assert.equal(tokenCard.state, "ready");
  assert.equal(tokenCard.balance.value, 4);
  assert.equal(tokenCard.windows[0].usedPercent, 60);
  assert.equal(tokenCard.windows[0].resetsAt, "2030-01-01T00:00:00.000Z");

  const oneApiCard = await collectRelayUsage(
    {
      RELAY_ADAPTER: "oneapi-billing",
      RELAY_BASE_URL: "https://oneapi.example.com/v1",
      RELAY_API_KEY: "sk-oneapi-key",
    },
    {
      now: new Date("2030-04-10T12:00:00.000Z"),
      fetchImpl: async (url) => {
        if (String(url).endsWith("/v1/dashboard/billing/subscription")) {
          return jsonResponse(200, {
            hard_limit_usd: 50,
            access_until: 1903824000,
          });
        }
        if (String(url).includes("/v1/dashboard/billing/usage?")) {
          return jsonResponse(200, { total_usage: 1250 }); // 1250 cents = $12.50
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    },
  );
  assert.equal(oneApiCard.state, "ready");
  assert.equal(oneApiCard.balance.value, 37.5);
  assert.equal(oneApiCard.windows[0].used, 12.5);
  assert.equal(oneApiCard.windows[0].limit, 50);
  assert.equal(oneApiCard.windows[0].usedPercent, 25);
});

test("Relay: sub2api enforces strict code===0, single-use refresh rotation with CAS ordering, and enriches spend stats", async () => {
  const order = [];
  let rotatedPayload = null;
  let meAttempts = 0;

  const card = await collectRelayUsage(
    {
      RELAY_ADAPTER: "sub2api",
      RELAY_BASE_URL: "https://sub2.example.com",
      RELAY_API_KEY: "old-access-token",
      RELAY_REFRESH_TOKEN: "old-refresh-token",
    },
    {
      timezone: "UTC",
      onTokenRotate: async (tokens) => {
        order.push("persist_cas");
        rotatedPayload = tokens;
        return true;
      },
      fetchImpl: async (url, opts) => {
        const u = String(url);
        if (u.endsWith("/api/v1/auth/me")) {
          meAttempts += 1;
          order.push(`me_${meAttempts}`);
          if (meAttempts === 1) {
            return jsonResponse(401, { code: 401, message: "expired" });
          }
          assert.equal(opts.headers.Authorization, "Bearer new-access-token");
          return jsonResponse(200, {
            code: 0,
            data: { id: 77, balance: 19.75 },
          });
        }
        if (u.endsWith("/api/v1/auth/refresh")) {
          order.push("refresh");
          return jsonResponse(200, {
            code: 0,
            data: {
              access_token: "new-access-token",
              refresh_token: "new-refresh-token",
            },
          });
        }
        if (u.includes("/api/v1/usage/stats?")) {
          return jsonResponse(200, {
            code: 0,
            data: { total_actual_cost: 4.25, total_requests: 50, total_tokens: 90000 },
          });
        }
        if (u.endsWith("/api/v1/usage/dashboard/stats")) {
          return jsonResponse(200, {
            code: 0,
            data: { total_actual_cost: 28.5 },
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    },
  );

  // Verify CAS persistence happened STRICTLY BEFORE retrying /me!
  assert.deepEqual(order, ["me_1", "refresh", "persist_cas", "me_2"]);
  assert.equal(rotatedPayload.accessToken, "new-access-token");
  assert.equal(rotatedPayload.refreshToken, "new-refresh-token");
  assert.equal(card.state, "ready");
  assert.equal(card.balance.value, 19.75);
  assert.equal(card.spend.month, 4.25);
  assert.equal(card.spend.allTime, 28.5);
  assert.equal(card.usageStats.totalRequests, 50);

  // HTTP 200 with non-zero code MUST fail closed!
  const nonZero = await collectRelayUsage(
    {
      RELAY_ADAPTER: "sub2api",
      RELAY_BASE_URL: "https://sub2.example.com",
      RELAY_API_KEY: "valid-token",
    },
    {
      fetchImpl: async () => jsonResponse(200, { code: 1001, message: "bad envelope" }),
    },
  );
  assert.equal(nonZero.state, "error");

  // CAS rejection must abort BEFORE retrying /me
  let retriedAfterCasFail = false;
  let attemptsCas = 0;
  const casFailed = await collectRelayUsage(
    {
      RELAY_ADAPTER: "sub2api",
      RELAY_BASE_URL: "https://sub2.example.com",
      RELAY_API_KEY: "old-a",
      RELAY_REFRESH_TOKEN: "old-r",
    },
    {
      onTokenRotate: async () => false,
      fetchImpl: async (url) => {
        if (String(url).endsWith("/api/v1/auth/me")) {
          attemptsCas += 1;
          if (attemptsCas > 1) retriedAfterCasFail = true;
          return jsonResponse(401, { code: 401 });
        }
        return jsonResponse(200, {
          code: 0,
          data: { access_token: "new-a", refresh_token: "new-r" },
        });
      },
    },
  );
  assert.equal(retriedAfterCasFail, false);
  assert.equal(casFailed.state, "error");
});

test("Relay: custom adapter preserves /v1, validates paths/auth/divisor, and blocks traversal & prototype pollution", async () => {
  let seen = null;
  const card = await collectRelayUsage(
    {
      RELAY_ADAPTER: "custom",
      RELAY_BASE_URL: "https://custom.example.com/v1",
      RELAY_API_KEY: "custom-secret-key",
      RELAY_CUSTOM_PATH: "/billing/balance",
      RELAY_CUSTOM_AUTH: "x-api-key",
      RELAY_CUSTOM_REMAINING_PATH: "wallet.credit.remaining",
      RELAY_CUSTOM_USED_PATH: "wallet.credit.used",
      RELAY_CUSTOM_CURRENCY: "CNY",
      RELAY_CUSTOM_DIVISOR: "100",
    },
    {
      fetchImpl: async (url, opts) => {
        seen = { url: String(url), headers: opts.headers };
        return jsonResponse(200, {
          wallet: { credit: { remaining: 7500, used: 2500 } },
        });
      },
    },
  );

  assert.equal(seen.url, "https://custom.example.com/v1/billing/balance");
  assert.equal(seen.headers["x-api-key"], "custom-secret-key");
  assert.equal(seen.headers.Authorization, undefined);
  assert.equal(card.state, "ready");
  assert.equal(card.balance.value, 75);
  assert.equal(card.balance.unit, "CNY");
  assert.equal(card.windows[0].usedPercent, 25);

  // Path traversal & prototype pollution blocked BEFORE touching network
  for (const badEnv of [
    { RELAY_CUSTOM_PATH: "/../admin", RELAY_CUSTOM_REMAINING_PATH: "balance" },
    { RELAY_CUSTOM_PATH: "/a\\b", RELAY_CUSTOM_REMAINING_PATH: "balance" },
    { RELAY_CUSTOM_PATH: "//evil", RELAY_CUSTOM_REMAINING_PATH: "balance" },
    { RELAY_CUSTOM_PATH: "/ok", RELAY_CUSTOM_REMAINING_PATH: "__proto__.polluted" },
    { RELAY_CUSTOM_PATH: "/ok", RELAY_CUSTOM_REMAINING_PATH: "data.constructor" },
  ]) {
    let called = false;
    const res = await collectRelayUsage(
      {
        RELAY_ADAPTER: "custom",
        RELAY_BASE_URL: "https://custom.example.com/v1",
        RELAY_API_KEY: "k",
        ...badEnv,
      },
      {
        fetchImpl: async () => {
          called = true;
          throw new Error("must not call network");
        },
      },
    );
    assert.equal(res.state, "needs_configuration");
    assert.equal(called, false);
  }
});

test("Z.AI: unit=1 (days) and single-window <=360 vs >360 slot assignment + buildGauge compatibility", () => {
  const shortOnly = normalizeZaiUsage({
    code: 200,
    data: {
      limits: [{ type: "TOKENS_LIMIT", unit: 5, number: 360, percentage: 50 }],
    },
  });
  assert.equal(shortOnly.windows.length, 1);
  assert.equal(shortOnly.windows[0].id, "five_hour");
  assert.equal(shortOnly.windows[0].durationSeconds, 360 * 60);

  const dayOnly = normalizeZaiUsage({
    code: 200,
    data: {
      limits: [{ type: "CREDIT_LIMIT", unit: 1, number: 7, percentage: 22 }],
    },
  });
  assert.equal(dayOnly.windows.length, 1);
  assert.equal(dayOnly.windows[0].id, "weekly");
  assert.equal(dayOnly.windows[0].durationSeconds, 7 * 86_400);
  const gauge = buildGauge(dayOnly);
  assert.ok(gauge);
  assert.equal(gauge.pools[0].rings[0].tag, "Wk");
});

test("MiniMax & Volcengine & Relay: refuse HTTP 302 redirects and preserve 429 Retry-After", async () => {
  const redirect302 = async () =>
    new Response(null, { status: 302, headers: { Location: "https://evil.example/leak" } });

  const mmRedirect = await collectMiniMaxUsage(
    { MINIMAX_CODING_API_KEY: "mm-redir-key" },
    { resetRegionCache: true, fetchImpl: redirect302 },
  );
  assert.equal(mmRedirect.state, "error");
  assert.equal(mmRedirect.retryable, false);
  assert.match(mmRedirect.message, /redirect.*302/i);

  const mm429 = await collectMiniMaxUsage(
    { MINIMAX_CODING_API_KEY: "mm-429-key" },
    {
      resetRegionCache: true,
      fetchImpl: async () => jsonResponse(429, { error: "slow down" }, { "Retry-After": "45" }),
    },
  );
  assert.equal(mm429.state, "error");
  assert.equal(mm429[RETRY_AFTER_MS], 45_000);

  const volcRedirect = await collectVolcengineUsage(
    { VOLCENGINE_ACCESS_KEY_ID: "AKLTredir", VOLCENGINE_SECRET_ACCESS_KEY: "sk-redir" },
    { fetchImpl: redirect302 },
  );
  assert.equal(volcRedirect.state, "error");
  assert.equal(volcRedirect.retryable, false);
  assert.match(volcRedirect.message, /redirect.*302/i);

  const relayRedirect = await collectRelayUsage(
    {
      RELAY_ADAPTER: "sub2api",
      RELAY_BASE_URL: "https://sub2.example.com",
      RELAY_API_KEY: "tok-redir",
    },
    { fetchImpl: redirect302 },
  );
  assert.equal(relayRedirect.state, "error");
  assert.equal(relayRedirect.retryable, false);
  assert.match(relayRedirect.message, /redirect.*302/i);
  assert.equal(buildGauge(relayRedirect), null);
});

test("Relay: newapi-account handles enable_data_export=false, empty data=[], and malformed fork sumQuota rows", async () => {
  const now = new Date("2030-03-15T10:00:00.000Z");

  // enable_data_export: false skips /api/data/self entirely
  let dataSelfCalls = 0;
  const noExport = await collectRelayUsage(
    {
      RELAY_ADAPTER: "newapi-account",
      RELAY_BASE_URL: "https://relay.example.com",
      RELAY_API_KEY: "nap_tok",
    },
    {
      now,
      tzOffsetMinutes: 0,
      fetchImpl: async (url) => {
        if (String(url).endsWith("/api/status")) {
          return jsonResponse(200, { data: { enable_data_export: false } });
        }
        if (String(url).includes("/api/data/self")) {
          dataSelfCalls += 1;
        }
        return jsonResponse(200, {
          success: true,
          data: { quota: 500_000, used_quota: 1_000_000 },
        });
      },
    },
  );
  assert.equal(dataSelfCalls, 0);
  assert.equal(noExport.balance.value, 1);
  assert.equal(noExport.spend.allTime, 2);

  // Empty data[] => 0; malformed sumQuota => null (preserving allTime)
  let callIndex = 0;
  const mixed = await collectRelayUsage(
    {
      RELAY_ADAPTER: "newapi-account",
      RELAY_BASE_URL: "https://relay.example.com",
      RELAY_API_KEY: "nap_tok",
    },
    {
      now,
      tzOffsetMinutes: 0,
      fetchImpl: async (url) => {
        if (String(url).endsWith("/api/status")) return jsonResponse(200, { data: {} });
        if (String(url).endsWith("/api/user/self")) {
          return jsonResponse(200, { success: true, data: { quota: 500_000, used_quota: 1_500_000 } });
        }
        callIndex += 1;
        if (callIndex === 1) return jsonResponse(200, { success: true, data: [] });
        return jsonResponse(200, { success: true, data: [{ sumQuota: 500_000 }] });
      },
    },
  );
  assert.equal(mixed.spend.today, 0);
  assert.equal(mixed.spend.week, null);
  assert.equal(mixed.spend.month, null);
  assert.equal(mixed.spend.allTime, 3);
});

test("Alibaba & Volcengine: real child-process spawn enforces exit code 3, 64 KiB cap, and Team equity validation", { skip: process.platform === "win32" }, async () => {
  const nowMs = Date.parse("2030-01-15T00:00:00.000Z");
  const start = Date.parse("2030-01-01T00:00:00.000Z");
  const end = Date.parse("2030-02-01T00:00:00.000Z");

  // Team equity validation: skip 2-credit ambiguous seat, surplus > total, and non-CREDITS equity
  const filtered = parseAlibabaTeamSeats(
    [
      {
        SeatId: "ambiguous",
        Status: "NORMAL",
        StartTime: start,
        EndTime: Date.parse("2031-01-01T00:00:00.000Z"),
        EquityList: [
          { EquityType: "CREDITS", CycleStartTime: start, CycleEndTime: end, CycleTotalValue: 100, CycleSurplusValue: 50 },
          { EquityType: "CREDITS", CycleStartTime: start, CycleEndTime: end, CycleTotalValue: 100, CycleSurplusValue: 50 },
        ],
      },
      {
        SeatId: "oversurplus",
        Status: "NORMAL",
        StartTime: start,
        EndTime: Date.parse("2031-01-01T00:00:00.000Z"),
        EquityList: [
          { EquityType: "CREDITS", CycleStartTime: start, CycleEndTime: end, CycleTotalValue: 100, CycleSurplusValue: 120 },
        ],
      },
      {
        SeatId: "bonus-only",
        Status: "NORMAL",
        StartTime: start,
        EndTime: Date.parse("2031-01-01T00:00:00.000Z"),
        EquityList: [
          { EquityType: "BONUS", CycleStartTime: start, CycleEndTime: end, CycleTotalValue: 100, CycleSurplusValue: 50 },
        ],
      },
    ],
    { nowMs },
  );
  assert.equal(filtered.state, "ready");
  assert.deepEqual(filtered.windows, []);

  // Real spawned script testing bl exit code 3 & >64 KiB cap
  const dir = await mkdtemp(join(tmpdir(), "burnrings-cli-spawn-"));
  const fakeBl = join(dir, "bl");
  try {
    await writeFile(fakeBl, "#!/bin/sh\nexit 3\n", { mode: 0o755 });
    const authRes = await collectAlibabaUsage({
      USAGE_HUB_BL_BIN: fakeBl,
      ALIBABA_BAILIAN_MODE: "cn-personal",
      PATH: process.env.PATH,
    });
    assert.equal(authRes.state, "needs_configuration");
    assert.equal(authRes.retryable, false);

    // > 64 KiB output cap
    await writeFile(
      fakeBl,
      "#!/bin/sh\nhead -c 70000 /dev/zero | tr '\\0' 'a'\n",
      { mode: 0o755 },
    );
    const hugeRes = await collectAlibabaUsage({
      USAGE_HUB_BL_BIN: fakeBl,
      ALIBABA_BAILIAN_MODE: "cn-personal",
      PATH: process.env.PATH,
    });
    assert.equal(hugeRes.state, "error");
    assert.match(hugeRes.message, /64 KiB/i);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 6. Brand SVG Hygiene
// ============================================================================

test("Brand SVGs for zai, minimax, volcengine, alibaba, and relay are valid, monochrome, and script-free", async () => {
  const brands = ["zai", "minimax", "volcengine", "alibaba", "relay"];
  for (const name of brands) {
    const svg = await readFile(
      new URL(`../public/brands/${name}.svg`, import.meta.url),
      "utf8",
    );
    assert.match(svg, /^<svg\b[^>]*viewBox="0 0 24 24"/, name);
    assert.match(svg, /fill="currentColor"/, name);
    assert.match(svg, /<title>[^<]+<\/title>/, name);
    assert.match(svg, /<path\b/, name);
    assert.doesNotMatch(svg, /<script|javascript:|onerror=|onload=/i, name);
    assert.doesNotMatch(svg, /href="https?:/i, name);
  }
});
