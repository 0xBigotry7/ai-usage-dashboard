import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  ARCHIVED_MODEL_PRICING,
  BASELINE_MODEL_PRICING,
  MODEL_ALIASES,
  ROUTING_LABEL_BLOCKLIST,
  _resetPricingCatalogState,
  computeCacheSavings,
  computeTokenCost,
  loadCustomPricing,
  loadPricingCatalogs,
  mergeManagedCustomPricing,
  parseLitellmCatalog,
  parseModelsDevCatalog,
  parseOpenRouterCatalog,
  resolveModelPricing,
  summarizeProvidersCost,
} from "../collector/pricing.mjs";
import {
  CURRENCY_META,
  FLOOR_RATES,
  SUPPORTED_CURRENCIES,
  convertCurrency,
  convertUsd,
  formatCurrency,
  getExchangeRates,
  parseLiveRatePayload,
  toUsd,
  validateCompleteRateTable,
} from "../collector/exchange-rates.mjs";
import {
  LIMIT_PROVIDER_BY_CLIENT,
  addMonthsAnchored,
  computePaybackSummary,
  daysBetweenCalendarDates,
  inferSubscriptionsFromProviders,
  isValidCalendarDate,
  normalizeLimitProvider,
  parseExplicitPlanPrice,
  readSubscriptions,
  saveSubscriptions,
} from "../collector/subscriptions.mjs";
import {
  LIMITS_ADAPTIVE_BASE_MS,
  LIMITS_URGENCY_FLOOR_MS,
  TOKEN_RATE_MAX_DISPLAY_RATE,
  computeRollingWallClockBurnRate,
  computeTimedTokenRates,
  createLiveTokenRateGroupTracker,
  createLiveTokenRateHistory,
  createLiveTokenRateTracker,
  createQuotaUrgencyTracker,
} from "../collector/burn-rate.mjs";
import {
  CSV_CRLF,
  EXPORT_FILES,
  UTF8_BOM,
  buildExportBundle,
  buildExportFromCollector,
  computeExportSignature,
  escapeCsvCell,
  resolveModelComponentColumns,
  stableStringify,
  stripSessionTextFromPeriod,
  writeExportBundle,
} from "../collector/exporter.mjs";
import { auditOutboundPayload } from "../collector/outbound-inspector.mjs";

function assertNear(actual, expected, epsilon = 1e-9, message = "") {
  assert.ok(
    typeof actual === "number" && Math.abs(actual - expected) <= epsilon,
    `${message ? `${message}: ` : ""}expected ${actual} to be within ${epsilon} of ${expected}`,
  );
}

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), "burnrings-wave2-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function makeCompleteCurrencyPayload(date = "2026-12-27", overrides = {}) {
  const usd = {};
  for (const code of SUPPORTED_CURRENCIES) {
    usd[code.toLowerCase()] = FLOOR_RATES[code] * (code === "USD" ? 1 : 1.02);
  }
  for (const [k, v] of Object.entries(overrides)) {
    usd[k.toLowerCase()] = v;
  }
  return { date, usd };
}

// ============================================================================
// Module 3.1 & 3.2: Pricing Resolution, Cost Formula & Cache Savings
// ============================================================================

describe("collector/pricing.mjs", () => {
  it("covers all required baseline model families offline", () => {
    const requiredModels = [
      "claude-opus-4",
      "claude-opus-4-5",
      "claude-opus-4-6",
      "claude-sonnet-4",
      "claude-sonnet-4-5",
      "claude-sonnet-4-6",
      "claude-haiku-4-5",
      "gpt-4.1",
      "gpt-4o",
      "gpt-5",
      "gpt-5.2",
      "gpt-5.4",
      "gpt-5.5",
      "gpt-6",
      "o3",
      "o4-mini",
      "gpt-5.4-codex",
      "gemini-2.5-pro",
      "gemini-2.5-flash",
      "gemini-2.5-flash-lite",
      "gemini-3-pro",
      "gemini-3-flash",
      "gemini-4-pro",
      "kimi-k2",
      "kimi-k2.5",
      "kimi-k2.7-code",
      "kimi-k3.1-pro",
      "deepseek-v3",
      "deepseek-r1",
      "glm-4.5",
      "glm-4.7",
      "glm-5",
      "minimax-m2",
      "minimax-m2.5",
      "minimax-m3",
      "qwen3-coder",
      "qwq-32b",
      "doubao-seed-code",
    ];

    for (const model of requiredModels) {
      const res = resolveModelPricing(model);
      assert.equal(res.resolved, true, `expected ${model} to resolve offline`);
      assert.ok(res.pricing.input >= 0 && res.pricing.output >= 0, `valid rates for ${model}`);
    }
    assert.ok(Object.keys(BASELINE_MODEL_PRICING).length >= 50);
    assert.ok(Object.keys(ARCHIVED_MODEL_PRICING).length >= 5);
    assert.ok(Object.keys(MODEL_ALIASES).length >= 15);
  });

  it("enforces routing-label blocklist and rejects unrecognized parenthesized suffixes", () => {
    for (const label of ["auto", "mini", "chat", "base", "claude", "anthropic", "gemini", "model", "router", "default"]) {
      assert.ok(ROUTING_LABEL_BLOCKLIST.has(label));
      const res = resolveModelPricing(label);
      assert.equal(res.resolved, false);
      assert.equal(res.reason, "routing_label_blocklist");
    }

    // Router prefix + blocklisted label must still be blocked!
    const routedAuto = resolveModelPricing("cx/auto");
    assert.equal(routedAuto.resolved, false);
    assert.equal(routedAuto.reason, "routing_label_blocklist");

    // Unrecognized parenthesized suffix blocked, recognized CLIProxyAPI tiers accepted.
    const badParen = resolveModelPricing("claude-sonnet-4-6 (weird-tier)");
    assert.equal(badParen.resolved, false);
    assert.equal(badParen.reason, "routing_label_blocklist");

    for (const tier of ["low", "medium", "high", "xhigh"]) {
      const ok = resolveModelPricing(`claude-sonnet-4-6 (${tier})`);
      assert.equal(ok.resolved, true, `should accept (${tier})`);
      assert.equal(ok.canonicalId, "claude-sonnet-4-6");
    }
  });

  it("resolves explicit aliases, dated snapshots, router prefixes, Claude version reorder, and preserves minor version & -free", () => {
    assert.equal(resolveModelPricing("kimi-for-coding").canonicalId, "kimi-k2.7-code");
    assert.equal(resolveModelPricing("claude-opus-4.6-thinking").canonicalId, "claude-opus-4-6");
    assert.equal(resolveModelPricing("claude-sonnet-4-6-high").canonicalId, "claude-sonnet-4-6");
    assert.equal(resolveModelPricing("big-pickle").canonicalId, "glm-4.7");
    assert.equal(resolveModelPricing("k3.1-pro").canonicalId, "kimi-k3.1-pro");
    assert.equal(resolveModelPricing("claude-opus-4-0").canonicalId, "claude-opus-4");
    assert.equal(resolveModelPricing("cx/gpt-5.5").canonicalId, "gpt-5.5");
    assert.equal(resolveModelPricing("gpt-5.4-2026-03-01").canonicalId, "gpt-5.4");
    assert.equal(resolveModelPricing("claude-sonnet-4-5-20250929").canonicalId, "claude-sonnet-4-5");
    assert.equal(resolveModelPricing("claude-4-6-sonnet").canonicalId, "claude-sonnet-4-6");
    assert.equal(resolveModelPricing("claude-4.6-opus").canonicalId, "claude-opus-4-6");

    // Refuses to strip numeric minor version on Claude (claude-sonnet-4-9 must NOT fall back to claude-sonnet-4).
    const unknownMinor = resolveModelPricing("claude-sonnet-4-9");
    assert.equal(unknownMinor.resolved, false);

    // Progressive suffix strip up to 4 segments works on live/baseline, NOT on archived models.
    const suffixed = resolveModelPricing("gpt-5.4-codex-alpha-beta-gamma");
    assert.equal(suffixed.resolved, true);
    assert.equal(suffixed.canonicalId, "gpt-5.4-codex");

    const archivedDirect = resolveModelPricing("claude-3-opus");
    assert.equal(archivedDirect.resolved, true);
    assert.equal(archivedDirect.source, "archived");

    const archivedSuffixed = resolveModelPricing("claude-3-opus-custom-preview");
    assert.equal(archivedSuffixed.resolved, false);

    // Do NOT strip `-free` suffix to match a paid model.
    const catalogs = {
      openrouter: {
        "laguna/laguna-s-2.1": { provider: "laguna", input: 2, output: 8, cacheRead: null, cacheWrite: null },
      },
    };
    const freeRes = resolveModelPricing("laguna/laguna-s-2.1-free", { catalogs });
    assert.equal(freeRes.resolved, false);

    // When laguna-s-2.1-free IS in catalog, resolves directly.
    catalogs.openrouter["laguna/laguna-s-2.1-free"] = {
      provider: "laguna",
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    };
    const freeExact = resolveModelPricing("laguna/laguna-s-2.1-free", { catalogs });
    assert.equal(freeExact.resolved, true);
    assert.equal(freeExact.pricing.input, 0);
  });

  it("knows the current Claude prices without a network", () => {
    // platform.claude.com/docs/en/about-claude/pricing on 2027-01-01:
    // input, output, cache read, 5-minute and 1-hour cache write per million tokens.
    const listed = {
      "claude-fable-5-2": [8, 40, 0.2, 10, 16],
      "claude-fable-5-1": [10, 50, 0.25, 12.5, 20],
      "claude-fable-5": [10, 50, 1, 12.5, 20],
      "claude-mythos-5-2": [8, 40, 0.2, 10, 16],
      "claude-opus-5-6": [4, 20, 0.2, 5, 8],
      "claude-opus-5-5": [4, 20, 0.2, 5, 8],
      "claude-opus-5": [5, 25, 0.5, 6.25, 10],
      "claude-opus-4-8": [5, 25, 0.5, 6.25, 10],
      "claude-opus-4-7": [5, 25, 0.5, 6.25, 10],
      "claude-opus-4-6": [5, 25, 0.5, 6.25, 10],
      "claude-sonnet-5-6": [2, 10, 0.1, 2.5, 4],
      "claude-sonnet-5-5": [2, 10, 0.1, 2.5, 4],
      "claude-sonnet-5": [2, 10, 0.2, 2.5, 4],
      "claude-sonnet-4-6": [3, 15, 0.3, 3.75, 6],
      "claude-haiku-5-5": [0.1, 0.5, 0.01, 0.125, 0.2],
      "claude-haiku-4-5": [1, 5, 0.1, 1.25, 2],
    };
    for (const [model, prices] of Object.entries(listed)) {
      const { source, canonicalId, pricing } = resolveModelPricing(model);
      assert.deepEqual([source, canonicalId], ["baseline", model]);
      assert.deepEqual([pricing.input, pricing.output, pricing.cacheRead, pricing.cacheWrite, pricing.cacheWrite1h], prices, model);
    }
    for (const name of ["claude-opus-5.6", "anthropic/claude-opus-5-6", "claude-5.6-opus", "claude-opus-5-6[1m]"])
      assert.equal(resolveModelPricing(name).canonicalId, "claude-opus-5-6", name);
    assert.equal(resolveModelPricing("claude-fable-5.2").canonicalId, "claude-fable-5-2");
    // A version the list does not know has no price, rather than its predecessor's.
    for (const name of ["claude-opus-5-7", "claude-fable-5-3", "claude-opus-5-7[1m]"])
      assert.equal(resolveModelPricing(name).resolved, false, name);
    // From 4.6 on a long prompt costs the same per token. Haiku 5.5 is the exception.
    for (const model of ["claude-opus-5-6", "claude-opus-4-6", "claude-sonnet-4-6"]) {
      const long = computeTokenCost({ model, input: 900_000, output: 0 });
      assertNear(long.costUsd, 0.9 * listed[model][0], 1e-9);
      assert.equal(long.tierApplied ?? null, null);
    }
  });

  it("knows the current prices of the other vendors without a network", () => {
    // The vendors' own pages on 2027-01-01, standard tier, outside China, per million tokens:
    // input, output, cache read, cache write. Where a vendor lists no price for writing to the
    // cache, those tokens cost what input does. OpenAI takes nothing for it before GPT-5.6.
    const listed = {
      // developers.openai.com/api/docs/pricing
      "gpt-6.3-astra": [8, 40, 0.4, 10],
      "gpt-6.2-astra": [8, 40, 0.4, 10],
      "gpt-6.2-sol": [2, 10, 0.1, 2.5],
      "gpt-6.1-sol": [2, 10, 0.1, 2.5],
      "gpt-6.1-terra": [1, 5, 0.05, 1.25],
      "gpt-6-luna": [0.1, 0.5, 0.01, 0.125],
      "gpt-5.6-sol": [5, 30, 0.5, 6.25],
      "gpt-5.5": [5, 30, 0.5, 0],
      "gpt-5.4": [2.5, 15, 0.25, 0],
      "gpt-5.4-mini": [0.75, 4.5, 0.075, 0],
      "gpt-5.3-codex": [1.75, 14, 0.175, 0],
      // ai.google.dev/gemini-api/docs/pricing
      "gemini-4-carbon": [4, 20, 0.2, 4],
      "gemini-4-neon": [3, 15, 0.15, 3],
      "gemini-4-hydrogen": [1.5, 7.5, 0.075, 1.5],
      "gemini-helium": [1.5, 7.5, 0.075, 1.5],
      "gemini-3.8-flash": [1.5, 7.5, 0.15, 1.5],
      "gemini-3.5-flash-lite": [0.3, 2.5, 0.03, 0.3],
      "gemini-3.1-pro-preview": [2, 12, 0.2, 2],
      "gemini-3-flash-preview": [0.5, 3, 0.05, 0.5],
      // platform.kimi.ai/docs/pricing/chat
      "kimi-k3.1-pro": [2, 10, 0.2, 2],
      "kimi-k3.1-pro-highspeed": [4, 20, 0.2, 4],
      "kimi-k3.2-flash": [0.3, 1.2, 0.006, 0.3],
      "kimi-k3": [3, 15, 0.3, 3],
      "kimi-k2.7-code": [0.95, 4, 0.19, 0.95],
      // api-docs.deepseek.com/quick_start/pricing, the off-peak price
      "deepseek-v4-pro": [0.66, 1.98, 0.022, 0.66],
      "deepseek-flash": [0.15, 0.6, 0.003, 0.15],
      // docs.z.ai/guides/overview/pricing
      "glm-5.4": [1.4, 4.4, 0.26, 1.4],
      "glm-5.3-flash": [0.15, 0.5, 0.03, 0.15],
      "glm-5": [1, 3.2, 0.2, 1],
      "glm-4.7": [0.6, 2.2, 0.11, 0.6],
      "glm-4.7-flash": [0, 0, 0, 0],
      // platform.minimax.io/docs/pricing/overview
      "minimax-m4": [0.8, 3.1, 0.05, 0.8],
      "minimax-m4-highspeed": [1.6, 6.2, 0.1, 1.6],
      "minimax-m3.1-flash": [0.15, 0.6, 0.015, 0.15],
      // alibabacloud.com/help/en/model-studio/model-pricing, Singapore
      "qwen4-max": [1.5, 4.5, 0.075, 1.875],
      "qwen3.8-max": [2, 6, 0.17, 2.5],
      "qwen3.8-flash": [0.15, 0.47, 0.016, 0.2],
      "qwen3-coder-flash": [0.3, 1.5, 0.03, 0.375],
      // docs.byteplus.com/en/docs/ModelArk/1544106
      "seed-2-0-code-preview": [0.5, 3, 0.1, 0.5],
      "dola-seed-2-1-turbo": [0.5, 2.5, 0.1, 0.5],
      // docs.x.ai/developers/models
      "grok-4.7": [2, 6, 0.5, 2],
      "grok-4.5": [2, 6, 0.3, 2],
      "grok-4.3": [1.25, 2.5, 0.2, 1.25],
    };
    for (const [model, prices] of Object.entries(listed)) {
      const { source, canonicalId, pricing } = resolveModelPricing(model);
      assert.deepEqual([source, canonicalId], ["baseline", model]);
      assert.deepEqual([pricing.input, pricing.output, pricing.cacheRead, pricing.cacheWrite], prices, model);
    }
    // Names as the tools write them: with a provider, a date, an effort or a short form.
    for (const [name, model] of Object.entries({
      "openai/gpt-6.3-astra": "gpt-6.3-astra",
      "gpt-6.2-sol-2026-11-10": "gpt-6.2-sol",
      "gpt-5.6": "gpt-5.6-sol",
      "gemini-4-neon-xhigh": "gemini-4-neon",
      "gemini-4-hydrogen-tiered-high": "gemini-4-hydrogen",
      "kimi-code/k3": "kimi-k3",
      "k3.1-pro": "kimi-k3.1-pro",
      "deepseek/deepseek-v4-pro": "deepseek-v4-pro",
      "zai-coding-plan/glm-5.4": "glm-5.4",
      "glm-5.4[1m]": "glm-5.4",
      "MiniMax-M4": "minimax-m4",
      "qwen3.8-max-0902": "qwen3.8-max",
      "dola-seed-2.0-code": "seed-2-0-code-preview",
      "grok-4.7-build": "grok-4.7",
    })) assert.equal(resolveModelPricing(name).canonicalId, model, name);
    // Above the threshold the whole request costs more.
    for (const [model, threshold, input] of [
      ["gpt-6.3-astra", 272_000, 16],
      ["gemini-3.1-pro-preview", 200_000, 4],
      ["minimax-m3", 512_000, 0.6],
      ["qwen3-coder-flash", 32_000, 0.5],
      ["qwen3-coder-flash", 256_000, 1.6],
      ["seed-2-0-code-preview", 128_000, 1],
      ["grok-4.7", 200_000, 4],
    ]) {
      const long = computeTokenCost({ model, input: threshold + 1_000, output: 0 });
      assertNear(long.costUsd, ((threshold + 1_000) / 1e6) * input, 1e-9);
    }
    // These have no such step.
    for (const model of ["gpt-5.3-codex", "gemini-4-neon", "kimi-k3.1-pro", "deepseek-v4-pro", "glm-5.4", "minimax-m4", "qwen4-max"]) {
      const long = computeTokenCost({ model, input: 900_000, output: 0 });
      assertNear(long.costUsd, 0.9 * listed[model][0], 1e-9);
    }
  });

  it("prefers LiteLLM over OpenRouter when OpenRouter lacks long-context tiers, and filters github_copilot/* $0 rows", () => {
    const litellm = parseLitellmCatalog({
      "github_copilot/claude-sonnet-4-6": {
        input_cost_per_token: 0,
        output_cost_per_token: 0,
      },
      "claude-sonnet-4-6": {
        litellm_provider: "anthropic",
        input_cost_per_token: 3e-6,
        output_cost_per_token: 15e-6,
        cache_read_input_token_cost: 0.3e-6,
        cache_creation_input_token_cost: 3.75e-6,
        cache_creation_input_token_cost_above_1hr: 6e-6,
        input_cost_per_token_above_200k_tokens: 6e-6,
        output_cost_per_token_above_200k_tokens: 22.5e-6,
      },
      "invalid-no-rates": { max_tokens: 4096 },
    });

    assert.equal(Object.hasOwn(litellm, "github_copilot/claude-sonnet-4-6"), false);
    assert.equal(Object.hasOwn(litellm, "invalid-no-rates"), false);
    assert.equal(litellm["claude-sonnet-4-6"].input, 3);
    assert.equal(litellm["claude-sonnet-4-6"].cacheWrite1h, 6);
    assert.equal(litellm["claude-sonnet-4-6"].progressiveTiers[0].threshold, 200_000);

    const openrouter = parseOpenRouterCatalog({
      data: [
        {
          id: "anthropic/claude-sonnet-4-6",
          pricing: { prompt: "0.000003", completion: "0.000015", input_cache_read: "0.0000003" },
        },
        {
          id: "variable/unknown",
          pricing: { prompt: "-1", completion: "-1" },
        },
      ],
    });
    assert.equal(Object.hasOwn(openrouter, "variable/unknown"), false);
    assertNear(openrouter["anthropic/claude-sonnet-4-6"].input, 3);

    const modelsDev = parseModelsDevCatalog({
      deepseek: {
        models: {
          "deepseek-v3.2": { cost: { input: 0.28, output: 0.42, cache_read: 0.028 } },
        },
      },
      "github-copilot": {
        models: { "gpt-5": { cost: { input: 0, output: 0 } } },
      },
    });
    assert.equal(modelsDev["deepseek/deepseek-v3.2"].input, 0.28);
    assert.equal(Object.hasOwn(modelsDev, "github-copilot/gpt-5"), false);

    const resolved = resolveModelPricing("anthropic/claude-sonnet-4-6", {
      catalogs: { litellm, openrouter, modelsDev },
    });
    assert.equal(resolved.source, "litellm");
    assert.equal(resolved.pricing.progressiveTiers[0].input, 6);
  });

  it("loads custom pricing, preserves hand-edited entries via managed sidecar merge, and honors provider-reported 0.0 cost", async () => {
    await withTempDir(async (dir) => {
      const customPath = join(dir, "custom-pricing.json");
      await writeFile(
        customPath,
        JSON.stringify({
          "My-Private-Model": {
            input_cost_per_million_tokens: 4.5,
            output_cost_per_million_tokens: 18,
            cache_read_input_token_cost_per_million_tokens: 0.45,
          },
          "explicit-free-model": {
            input_cost_per_million_tokens: 0,
            output_cost_per_million_tokens: 0,
          },
          "broken-entry": { cacheReadPerM: 1 },
        }),
      );

      const customPricing = await loadCustomPricing({ customPricingPath: customPath });
      assert.equal(customPricing["my-private-model"].input, 4.5);
      assert.equal(customPricing["explicit-free-model"].input, 0);
      assert.equal(Object.hasOwn(customPricing, "broken-entry"), false);

      // Custom pricing overrides baseline even for known models.
      const res = resolveModelPricing("My-Private-Model", { customPricing });
      assert.equal(res.resolved, true);
      assert.equal(res.source, "custom");

      // Hand-edited entries survive managed merge.
      const { merged, managedIds } = mergeManagedCustomPricing(
        {
          "my-private-model": { input: 99, output: 99 },
          "old-managed": { input: 1, output: 2 },
        },
        {
          "my-private-model": { input: 1, output: 1 },
          "new-managed": { input: 2, output: 6 },
        },
        ["old-managed"],
      );
      assert.equal(merged["my-private-model"].input, 99);
      assert.equal(Object.hasOwn(merged, "old-managed"), false);
      assert.equal(merged["new-managed"].input, 2);
      assert.deepEqual(managedIds, ["new-managed"]);
    });

    // Step 1: explicit provider cost 0.0 is authoritative when costSource === 'provider'.
    const zeroProvider = computeTokenCost({
      model: "claude-opus-4-6",
      input: 1_000_000,
      output: 500_000,
      costUsd: 0,
      costSource: "provider",
    });
    assert.equal(zeroProvider.costUsd, 0);
    assert.equal(zeroProvider.costSource, "provider");

    // Without costSource === 'provider', costUsd: 0 falls back to pricing calculation
    // (claude-opus-4-6 costs $5 per million, in a long prompt too).
    const fallbackCalc = computeTokenCost({
      model: "claude-opus-4-6",
      input: 100_000,
      output: 0,
      costUsd: 0,
    });
    assertNear(fallbackCalc.costUsd, 0.5, 1e-9);
    const fallbackLongCtx = computeTokenCost({
      model: "claude-opus-4-6",
      input: 1_000_000,
      output: 0,
      costUsd: 0,
    });
    assertNear(fallbackLongCtx.costUsd, 5, 1e-9);
  });

  it("computes exact token cost: output+reasoning, 5m+1h cache writes, progressive & request-wide long-context tiers", () => {
    // Base formula: claude-sonnet-4-6 ($3 in, $15 out, $0.3 read, $3.75 5m write, $6 1h write)
    const flat = computeTokenCost({
      model: "claude-sonnet-4-6",
      input: 100_000,
      output: 20_000,
      reasoning: 10_000,
      cacheRead: 100_000,
      cacheWrite: 100_000,
      cacheWrite1h: 40_000, // 60k at 5m ($3.75) + 40k at 1h ($6.00)
    });
    // Expected: (100k*3 + 30k*15 + 100k*0.3 + 60k*3.75 + 40k*6) / 1M
    // = (0.3 + 0.45 + 0.03 + 0.225 + 0.24) = 1.245
    assertNear(flat.costUsd, 1.245, 1e-9, "flat cost with reasoning and 5m/1h cache writes");

    // Progressive long-context walk (>200k on claude-sonnet-4-5: 200k @ $3 + 100k @ $6 = $1.20)
    const prog = computeTokenCost({
      model: "claude-sonnet-4-5",
      input: 300_000,
      output: 0,
    });
    assertNear(prog.costUsd, 1.2, 1e-9, "progressive >200k walk");

    // Request-wide tier promotion (>272k on gpt-5.4: prompt = input + cacheRead = 280k > 272k)
    // Entire request billed at $5 in / $22.5 out / $0.5 cacheRead.
    const reqTier = computeTokenCost({
      model: "gpt-5.4",
      input: 100_000,
      cacheRead: 180_000,
      output: 10_000,
    });
    // (100k*5 + 180k*0.5 + 10k*22.5) / 1M = 0.5 + 0.09 + 0.225 = 0.815
    assertNear(reqTier.costUsd, 0.815, 1e-9, "request-wide >272k tier promotion");
    assert.equal(reqTier.tierApplied, 272_000);

    // Invalid (NaN / negative / Infinity) tier rates safely fall back to base rate.
    const badTier = computeTokenCost(
      { model: "custom-tier", input: 300_000, output: 10_000 },
      {
        pricing: {
          input: 2,
          output: 10,
          cacheRead: 0.2,
          cacheWrite: 0,
          progressiveTiers: [{ threshold: 100_000, input: -5, output: Number.NaN }],
        },
      },
    );
    assertNear(badTier.costUsd, (300_000 * 2 + 10_000 * 10) / 1_000_000, 1e-9);
  });

  it("computes gross and net cache savings with strict null guards", () => {
    // Claude Sonnet 4.6: input=3, cacheRead=0.3, cacheWrite5m=3.75 (+0.75 surcharge), cacheWrite1h=6 (+3 surcharge)
    const savings = computeCacheSavings(
      {
        model: "claude-sonnet-4-6",
        input: 100_000,
        cacheRead: 800_000,
        cacheWrite: 100_000,
        cacheWrite1h: 20_000, // 80k @ 5m (+0.75), 20k @ 1h (+3.00)
      },
      "claude-sonnet-4-6",
    );
    // Hit rate: 800k / (800k + 100k + 100k) = 0.8
    assertNear(savings.cacheHitRate, 0.8, 1e-9);
    // Gross: 800k * (3 - 0.3) / 1M = 2.16
    assertNear(savings.grossCacheSavingsUsd, 2.16, 1e-9);
    // Net: 2.16 - (80k * 0.75 + 20k * 3) / 1M = 2.16 - (0.06 + 0.06) = 2.04
    assertNear(savings.netCacheSavingsUsd, 2.04, 1e-9);

    // Client that does not report cache -> strict nulls (never misleading 0%).
    const unreported = computeCacheSavings(
      { model: "claude-sonnet-4-6", input: 50_000 },
      "claude-sonnet-4-6",
    );
    assert.equal(unreported.cacheHitRate, null);
    assert.equal(unreported.grossCacheSavingsUsd, null);
    assert.equal(unreported.netCacheSavingsUsd, null);

    // Unpriced model -> null savings (does not treat missing rate as $0).
    const unpriced = computeCacheSavings(
      { model: "mystery-model-99", input: 50_000, cacheRead: 50_000 },
      "mystery-model-99",
    );
    assertNear(unpriced.cacheHitRate, 0.5, 1e-9);
    assert.equal(unpriced.grossCacheSavingsUsd, null);
    assert.equal(unpriced.netCacheSavingsUsd, null);
  });

  it("summarizes BurnRings latest.providers accurately without double-charging inclusive cached input", () => {
    const providers = [
      {
        id: "claude",
        name: "Claude Code",
        tokenEstimates: [
          {
            periodId: "today",
            totalTokens: 1_100_000,
            inputTokens: 1_000_000, // BurnRings convention: includes cachedInputTokens!
            cachedInputTokens: 800_000,
            outputTokens: 100_000,
            models: [
              {
                label: "claude-sonnet-4-6",
                estimatedTokens: 1_100_000,
                inputTokens: 1_000_000,
                cachedInputTokens: 800_000,
                outputTokens: 100_000,
              },
            ],
          },
          {
            periodId: "rolling_7d",
            totalTokens: 2_200_000,
            inputTokens: 2_000_000,
            cachedInputTokens: 1_600_000,
            outputTokens: 200_000,
            models: [
              {
                label: "claude-sonnet-4-6",
                estimatedTokens: 2_200_000,
                inputTokens: 2_000_000,
                cachedInputTokens: 1_600_000,
                outputTokens: 200_000,
              },
              {
                label: "some-unpriced-experimental",
                estimatedTokens: 10_000,
                inputTokens: 8_000,
                outputTokens: 2_000,
              },
            ],
          },
        ],
      },
    ];

    const summary = summarizeProvidersCost(providers);
    // Today claude-sonnet-4-6 (aggregated multi-turn period -> flat base rates, no false long-context promotion):
    // uncachedInput = 200k ($0.60), cacheRead = 800k ($0.24), output = 100k ($1.50) -> total = $2.34
    assertNear(summary.totals.today.costUsd, 2.34, 1e-6);
    assertNear(summary.totals.today.cacheHitRate, 0.8, 1e-9);
    assertNear(summary.totals.today.grossCacheSavingsUsd, 2.16, 1e-9);
    assert.deepEqual(summary.unpricedModels, ["some-unpriced-experimental"]);
    assert.equal(summary.byProvider.claude.today.models[0].canonicalId, "claude-sonnet-4-6");
  });

  it("refreshes live pricing catalogs when opted in, respects offline mode, and backs off on failures", async () => {
    await withTempDir(async (dir) => {
      _resetPricingCatalogState();
      let calls = 0;
      const mockFetch = async () => {
        calls += 1;
        throw new Error("offline simulated");
      };

      // Offline mode: zero network calls, never throws.
      const offlineRes = await loadPricingCatalogs({
        configDir: dir,
        allowNetwork: true,
        offline: true,
        fetchImpl: mockFetch,
      });
      assert.equal(calls, 0);
      assert.deepEqual(offlineRes.litellm, {});

      // Network failure triggers retry backoff (5m+): second call immediately skips fetch.
      const t0 = Date.UTC(2026, 11, 27, 12, 0, 0);
      await loadPricingCatalogs({
        configDir: dir,
        allowNetwork: true,
        now: t0,
        fetchImpl: mockFetch,
        randomFn: () => 0,
      });
      assert.equal(calls, 3);

      await loadPricingCatalogs({
        configDir: dir,
        allowNetwork: true,
        now: t0 + 60_000, // 1 min < 5 min backoff
        fetchImpl: mockFetch,
      });
      assert.equal(calls, 3, "should stay in retry backoff window");

      // Successful live catalog fetch caches 0600 files and serves fresh within 60m TTL.
      _resetPricingCatalogState();
      let liveCalls = 0;
      const okFetch = async (url) => {
        liveCalls += 1;
        if (url.includes("litellm")) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            text: async () =>
              JSON.stringify({
                "gpt-5.5": { litellm_provider: "openai", input_cost_per_token: 2.5e-6, output_cost_per_token: 15e-6 },
              }),
          };
        }
        if (url.includes("openrouter")) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            text: async () => JSON.stringify({ data: [] }),
          };
        }
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          text: async () => JSON.stringify({}),
        };
      };
      const t1 = Date.now();
      const loaded = await loadPricingCatalogs({
        configDir: dir,
        allowNetwork: true,
        now: t1,
        fetchImpl: okFetch,
      });
      assert.equal(loaded.litellm["gpt-5.5"].input, 2.5);
      assert.equal(liveCalls, 3);
      if (process.platform !== "win32") {
        const st = await stat(join(dir, "cache", "pricing-litellm.json"));
        assert.equal(st.mode & 0o777, 0o600);
      }
      // Second call within 60m TTL reuses fresh disk cache for litellm without re-fetching it.
      const beforeCalls = liveCalls;
      const loadedAgain = await loadPricingCatalogs({
        configDir: dir,
        allowNetwork: true,
        now: t1 + 5 * 60_000,
        fetchImpl: okFetch,
      });
      assert.equal(loadedAgain.litellm["gpt-5.5"].input, 2.5);
      // Only the two empty catalogs weren't persisted; litellm was NOT re-fetched.
      assert.equal(liveCalls - beforeCalls, 2);
    });
  });

  it("handles prefix stripping, fuzzy reseller penalty, 100k/128k/200k tiers, and negative net cache savings", () => {
    // Prefix strip (2 dash segments): my-proxy-gpt-5.4 -> gpt-5.4
    const prefixed = resolveModelPricing("my-proxy-gpt-5.4");
    assert.equal(prefixed.resolved, true);
    assert.equal(prefixed.canonicalId, "gpt-5.4");

    // Fuzzy match prefers first-party prefix over reseller (`bedrock/`, `vertex_ai/`, `openrouter/`).
    const catalogs = {
      litellm: {
        "bedrock/nova-titan-ultra-v2": { provider: "bedrock", input: 9, output: 18, cacheRead: null, cacheWrite: null },
        "amazon/nova-titan-ultra-v2": { provider: "amazon", input: 4, output: 12, cacheRead: null, cacheWrite: null },
      },
    };
    const fuzzyRes = resolveModelPricing("nova-titan-ultra-v2-fast", { catalogs });
    assert.equal(fuzzyRes.resolved, true);
    assert.equal(fuzzyRes.canonicalId, "amazon/nova-titan-ultra-v2");

    // Haiku 5.5 >100k request tier, Gemini 3 Pro >200k request tier, Qwen3-Coder >128k progressive tier.
    const haikuLong = computeTokenCost({ model: "claude-haiku-5-5", input: 110_000, output: 10_000 });
    assert.equal(haikuLong.tierApplied, 100_000);
    assertNear(haikuLong.costUsd, (110_000 * 0.5 + 10_000 * 2.5) / 1_000_000, 1e-9);

    const geminiLong = computeTokenCost({ model: "gemini-3-pro", input: 210_000, output: 10_000 });
    assert.equal(geminiLong.tierApplied, 200_000);
    assertNear(geminiLong.costUsd, (210_000 * 4 + 10_000 * 18) / 1_000_000, 1e-9);

    const qwenProg = computeTokenCost({ model: "qwen3-coder", input: 228_000, output: 0 });
    // 128k * 0.3 + 100k * 0.6 = 0.0384 + 0.06 = 0.0984
    assertNear(qwenProg.costUsd, 0.0984, 1e-9);

    // Negative net cache savings when heavy 1h cache write has zero cache reads.
    const negativeNet = computeCacheSavings(
      { model: "claude-sonnet-4-6", input: 10_000, cacheRead: 0, cacheWrite: 100_000, cacheWrite1h: 100_000 },
      "claude-sonnet-4-6",
    );
    assert.equal(negativeNet.grossCacheSavingsUsd, 0);
    assertNear(negativeNet.netCacheSavingsUsd, -0.3, 1e-9);
  });
});

// ============================================================================
// Module 3.3: Exchange Rates & Currency Conversion
// ============================================================================

describe("collector/exchange-rates.mjs", () => {
  it("supports all 15 currencies with USD · CNY · JPY · SGD priority, exact decimals, and offline floor rates", () => {
    assert.equal(SUPPORTED_CURRENCIES.length, 15);
    assert.deepEqual(SUPPORTED_CURRENCIES.slice(0, 4), ["USD", "CNY", "JPY", "SGD"]);
    for (const code of SUPPORTED_CURRENCIES) {
      assert.ok(Object.hasOwn(CURRENCY_META, code), `CURRENCY_META missing ${code}`);
      assert.ok(Object.hasOwn(FLOOR_RATES, code), `FLOOR_RATES missing ${code}`);
    }
    assert.equal(CURRENCY_META.JPY.decimals, 0);
    assert.equal(CURRENCY_META.KRW.decimals, 0);
    assert.equal(CURRENCY_META.USD.decimals, 2);
    assert.equal(CURRENCY_META.CNY.decimals, 2);
    assert.equal(CURRENCY_META.SGD.symbol, "S$");
    assert.equal(FLOOR_RATES.CNY, 6.8);
    assert.equal(FLOOR_RATES.JPY, 158);
    assert.equal(FLOOR_RATES.SGD, 1.28);
    assert.equal(FLOOR_RATES.KRW, 1380);

    assert.equal(convertUsd(10, "CNY", FLOOR_RATES), 68);
    assertNear(toUsd(68, "CNY", FLOOR_RATES), 10, 1e-9);
    assertNear(convertCurrency(68, "CNY", "JPY", FLOOR_RATES), 1580, 1e-6);

    assert.equal(formatCurrency(10, "USD", FLOOR_RATES), "$10.00");
    assert.equal(formatCurrency(10, "CNY", FLOOR_RATES), "¥68.00");
    assert.equal(formatCurrency(10, "JPY", FLOOR_RATES), "JP¥1,580");
    assert.equal(formatCurrency(10, "SGD", FLOOR_RATES), "S$12.80");
    assert.equal(formatCurrency(-12.5, "EUR", FLOOR_RATES), "-€11.13");
    assert.equal(formatCurrency(null, "USD", FLOOR_RATES), "—");
  });

  it("enforces all-or-nothing FX validation, fallback URL, freshness TTL, and override precedence", async () => {
    // Reject partial table missing TWD or containing zero/NaN.
    const partial = makeCompleteCurrencyPayload("2026-12-27");
    delete partial.usd.twd;
    assert.equal(parseLiveRatePayload(partial), null);

    const zeroRate = makeCompleteCurrencyPayload("2026-12-27", { jpy: 0 });
    assert.equal(parseLiveRatePayload(zeroRate), null);
    assert.equal(validateCompleteRateTable({ USD: 1, CNY: 7 }), null);

    await withTempDir(async (dir) => {
      const seenUrls = [];
      const seenRedirects = [];
      const livePayload = makeCompleteCurrencyPayload("2026-12-27", { cny: 7.05, jpy: 157.2 });

      const mockFetch = async (url, init) => {
        seenUrls.push(url);
        seenRedirects.push(init?.redirect);
        if (url.includes("jsdelivr")) {
          // Primary returns partial payload -> must reject and fall back to pages.dev!
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            text: async () => JSON.stringify(partial),
          };
        }
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          text: async () => JSON.stringify(livePayload),
        };
      };

      const t0 = Date.UTC(2026, 11, 27, 10, 0, 0);
      const res1 = await getExchangeRates({
        configDir: dir,
        allowNetwork: true,
        now: t0,
        fetchImpl: mockFetch,
        userOverrides: { CNY: 7.25 },
      });
      assert.equal(res1.source, "live");
      assert.equal(seenUrls.length, 2);
      assert.deepEqual(seenRedirects, ["error", "error"]);
      // Precedence: userOverride (7.25) > live (7.05) > floor (6.8)
      assert.equal(res1.rates.CNY, 7.25);
      assert.equal(res1.rates.JPY, 157.2);
      assert.deepEqual(res1.overridesApplied, ["CNY"]);

      // Verify cache file permissions are 0600 on POSIX.
      const cacheFile = join(dir, "cache", "exchange-rates.json");
      if (process.platform !== "win32") {
        const st = await stat(cacheFile);
        assert.equal(st.mode & 0o777, 0o600);
      }

      // Second call within 24h reads from cache with zero network calls.
      let secondCalls = 0;
      const res2 = await getExchangeRates({
        configDir: dir,
        allowNetwork: true,
        now: t0 + 12 * 3600 * 1000,
        fetchImpl: async () => {
          secondCalls += 1;
          throw new Error("should not fetch");
        },
      });
      assert.equal(secondCalls, 0);
      assert.equal(res2.source, "cache");
      assert.equal(res2.rates.CNY, 7.05);

      // Expired (>24h and different UTC date) with offline fallback -> returns floor rates cleanly.
      const res3 = await getExchangeRates({
        configDir: dir,
        allowNetwork: false,
        now: t0 + 36 * 3600 * 1000,
      });
      assert.equal(res3.source, "floor");
      assert.equal(res3.rates.CNY, FLOOR_RATES.CNY);

      // USAGE_HUB_OFFLINE=1 blocks live network calls even when allowNetwork: true.
      let offlineCalls = 0;
      const res4 = await getExchangeRates({
        configDir: dir,
        allowNetwork: true,
        forceRefresh: true,
        env: { USAGE_HUB_OFFLINE: "1" },
        fetchImpl: async () => {
          offlineCalls += 1;
          throw new Error("should not call");
        },
      });
      assert.equal(offlineCalls, 0);
      assert.equal(res4.source, "floor");
    });
  });
});

// ============================================================================
// Module 3.4: Subscriptions & Provider-Level Payback Engine
// ============================================================================

describe("collector/subscriptions.mjs", () => {
  it("anchors calendar billing dates without timezone drift and validates leap years", () => {
    assert.equal(isValidCalendarDate("2026-02-28"), true);
    assert.equal(isValidCalendarDate("2026-02-29"), false);
    assert.equal(isValidCalendarDate("2024-02-29"), true);
    assert.equal(isValidCalendarDate("2026-01-31T00:00:00Z"), false);

    assert.equal(addMonthsAnchored("2026-01-31", 1), "2026-02-28");
    assert.equal(addMonthsAnchored("2026-01-31", 2), "2026-03-31");
    assert.equal(addMonthsAnchored("2026-01-31", 3), "2026-04-30");
    assert.equal(addMonthsAnchored("2024-01-31", 1), "2024-02-29");
    assert.equal(addMonthsAnchored("2026-03-31", -1), "2026-02-28");
    assert.equal(daysBetweenCalendarDates("2026-12-01", "2026-12-27"), 26);
  });

  it("maps client aliases and multi-account IDs strictly to provider granularity", () => {
    assert.equal(LIMIT_PROVIDER_BY_CLIENT.droid, "factory");
    assert.equal(normalizeLimitProvider("droid"), "factory");
    assert.equal(normalizeLimitProvider("zcode"), "zai");
    assert.equal(normalizeLimitProvider("mcode"), "minimax");
    assert.equal(normalizeLimitProvider("qodercn"), "qoder");
    assert.equal(normalizeLimitProvider("dsh"), "deepseek");
    assert.equal(normalizeLimitProvider("antigravity--local"), "antigravity");
    assert.equal(normalizeLimitProvider("claude--work"), "claude");
    assert.equal(normalizeLimitProvider("claude--personal"), "claude");
  });

  it("reads/writes ~/.usage-hub/subscriptions.json atomically with 0600 perms and strict validation", async () => {
    await withTempDir(async (dir) => {
      const filePath = join(dir, "subscriptions.json");
      const empty = await readSubscriptions(filePath);
      assert.deepEqual(empty, { version: 1, entries: [] });

      const sample = {
        entries: [
          {
            id: "sub-claude",
            provider: "claude--work",
            kind: "subscription",
            label: "Claude Max",
            currency: "USD",
            periods: [
              { startDate: "2026-06-01", endDate: null, amountMinor: 20_000, interval: "month", intervalCount: 1 },
              { startDate: "2026-01-01", endDate: "2026-05-31", amountMinor: 10_000, interval: "month", intervalCount: 1 },
            ],
          },
          {
            id: "topup-relay",
            provider: "openrouter",
            kind: "topup",
            currency: "CNY",
            topUps: [
              { date: "2026-11-01", amountMinor: 10_000, currency: "CNY", creditAmountMinor: 5_000, creditCurrency: "USD" },
              { date: "2026-12-10", amountMinor: 20_000, currency: "CNY", creditAmountMinor: 10_000, creditCurrency: "USD" },
            ],
          },
        ],
      };

      const saved = await saveSubscriptions(sample, filePath);
      assert.equal(saved.entries[0].provider, "claude");
      assert.equal(saved.entries[0].periods[0].startDate, "2026-01-01");
      assert.equal(saved.entries[1].topUps[0].date, "2026-12-10"); // newest-first!

      if (process.platform !== "win32") {
        const st = await stat(filePath);
        assert.equal(st.mode & 0o777, 0o600);
      }

      const reloaded = await readSubscriptions(filePath);
      assert.deepEqual(reloaded, saved);

      // Rejects float amountMinor or invalid date.
      await assert.rejects(
        saveSubscriptions(
          {
            entries: [
              {
                id: "bad",
                provider: "claude",
                kind: "subscription",
                currency: "USD",
                periods: [{ startDate: "2026-02-30", amountMinor: 199.5, interval: "month" }],
              },
            ],
          },
          filePath,
        ),
      );
    });
  });

  it("computes monthly & YTD payback multiples, rolls up accounts, excludes unpaired rows, and forecasts top-up burn", () => {
    const ledger = {
      version: 1,
      entries: [
        // Two Claude subscriptions rolled up together at provider level (never per-account!)
        {
          id: "claude-personal",
          provider: "claude--personal",
          kind: "subscription",
          currency: "USD",
          periods: [
            { startDate: "2026-01-01", endDate: null, amountMinor: 20_000, interval: "month", intervalCount: 1 },
          ],
        },
        {
          id: "claude-annual",
          provider: "claude--work",
          kind: "subscription",
          currency: "USD",
          periods: [
            // $1200/yr = $100/mo
            { startDate: "2026-01-01", endDate: null, amountMinor: 120_000, interval: "year", intervalCount: 1 },
          ],
        },
        // Ended subscription contributes $0 in current month
        {
          id: "ended-codex",
          provider: "codex",
          kind: "subscription",
          currency: "USD",
          periods: [
            { startDate: "2026-01-01", endDate: "2026-10-31", amountMinor: 20_000, interval: "month", intervalCount: 1 },
          ],
        },
        // Paid provider with zero tracked usage -> excluded from aggregate fleet multiple!
        {
          id: "untracked-paid",
          provider: "cursor",
          kind: "subscription",
          currency: "USD",
          periods: [
            { startDate: "2026-01-01", endDate: null, amountMinor: 4_000, interval: "month", intervalCount: 1 },
          ],
        },
        // Relay top-up ledger: paid ¥100 CNY for $50 USD credit on Dec 1, then ¥100 CNY for $50 USD credit on Dec 15
        {
          id: "relay-topup",
          provider: "openrouter",
          kind: "topup",
          currency: "CNY",
          topUps: [
            { date: "2026-12-01", amountMinor: 10_000, currency: "CNY", creditAmountMinor: 5_000, creditCurrency: "USD" },
            { date: "2026-12-15", amountMinor: 10_000, currency: "CNY", creditAmountMinor: 5_000, creditCurrency: "USD" },
          ],
        },
      ],
    };

    const rates = { ...FLOOR_RATES, CNY: 7.0 };
    const monthly = computePaybackSummary({
      subscriptions: ledger,
      // Usage comes from multiple accounts -> must roll up into single `claude` row!
      usageByProviderUsd: {
        "claude--personal": 400,
        "claude--work": 500,
        "codex--main": 150, // usage with $0 current paid -> excluded from fleet multiple
        openrouter: 60,
      },
      balancesByProvider: {
        openrouter: { remaining: 40, currency: "USD" },
      },
      rates,
      now: "2026-12-21",
      scope: "month",
    });

    // Claude monthly paid = $200 + $100 = $300; usage = $900 -> 3.0x positive ROI!
    const claude = monthly.byProvider.claude;
    assertNear(claude.monthlyPaidUsd, 300, 1e-6);
    assertNear(claude.usageCostUsd, 900, 1e-6);
    assertNear(claude.valueMultiple, 3.0, 1e-6);
    assert.equal(claude.formattedMultiple, "3.0×");
    assert.equal(claude.positiveRoi, true);

    // Codex ended plan -> $0 monthly paid -> null multiple
    assert.equal(monthly.byProvider.codex.monthlyPaidUsd, 0);
    assert.equal(monthly.byProvider.codex.valueMultiple, null);

    // Top-up burn forecast across ENTIRE ledger (Dec 1 + Dec 15 = $100 credit poured, $40 remaining -> $60 spent over 20 days = $3/day -> 13 days left)
    const proj = monthly.byProvider.openrouter.topUpProjection;
    assertNear(proj.poured, 100, 1e-6);
    assertNear(proj.spent, 60, 1e-6);
    assert.equal(proj.daysElapsed, 20);
    assertNear(proj.dailyBurn, 3, 1e-6);
    assert.equal(proj.daysRemaining, 13);

    // Aggregate fleet multiple excludes unpaired `cursor` (0 usage) and `codex` (0 paid).
    assert.deepEqual(monthly.totals.excludedProviders, ["codex", "cursor"]);
    const openrouterPaidUsd = 200 / 7.0;
    assertNear(monthly.totals.pairedPaidUsd, 300 + openrouterPaidUsd, 1e-6);
    assertNear(monthly.totals.pairedUsageCostUsd, 960, 1e-6);
    assertNear(monthly.totals.valueMultiple, 960 / (300 + openrouterPaidUsd), 1e-6);

    // Year scope with mid-month signup (2026-03-15): subtracts pre-signup March usage!
    const ytd = computePaybackSummary({
      subscriptions: {
        entries: [
          {
            id: "mid-month",
            provider: "kimi",
            kind: "subscription",
            currency: "USD",
            periods: [
              { startDate: "2026-03-15", endDate: null, amountMinor: 2_000, interval: "month", intervalCount: 1 },
            ],
          },
        ],
      },
      monthlyUsageByProviderUsd: {
        kimi: { "2026-03": 50, "2026-04": 40, "2026-05": 30 },
      },
      dailyUsageByProviderUsd: {
        kimi: [
          { date: "2026-03-05", costUsd: 20 }, // before signup -> must be subtracted!
          { date: "2026-03-16", costUsd: 30 },
        ],
      },
      now: "2026-05-20",
      scope: "year",
    });
    // Charges on Mar 15, Apr 15, May 15 = 3 * $20 = $60. Usage = (50 - 20) + 40 + 30 = $100.
    assert.equal(ytd.byProvider.kimi.windowFrom, "2026-03-15");
    assertNear(ytd.byProvider.kimi.paidUsd, 60, 1e-6);
    assertNear(ytd.byProvider.kimi.usageCostUsd, 100, 1e-6);
    assertNear(ytd.byProvider.kimi.valueMultiple, 100 / 60, 1e-6);

    // Future-scheduled plan contributes $0; anchored Jan 31 plan bills Jan 31, Feb 28, Mar 31, Apr 30!
    const anchoredLedger = {
      entries: [
        {
          id: "future-plan",
          provider: "zai",
          kind: "subscription",
          currency: "USD",
          periods: [{ startDate: "2027-01-01", endDate: null, amountMinor: 5_000, interval: "month", intervalCount: 1 }],
        },
        {
          id: "jan31-plan",
          provider: "deepseek",
          kind: "subscription",
          currency: "USD",
          periods: [{ startDate: "2026-01-31", endDate: null, amountMinor: 1_000, interval: "month", intervalCount: 1 }],
        },
      ],
    };
    const apr29 = computePaybackSummary({ subscriptions: anchoredLedger, now: "2026-04-29", scope: "year" });
    const apr30 = computePaybackSummary({ subscriptions: anchoredLedger, now: "2026-04-30", scope: "year" });
    assert.equal(apr29.byProvider.zai.monthlyPaidUsd, 0);
    assertNear(apr29.byProvider.deepseek.paidUsd, 30, 1e-6); // Jan 31, Feb 28, Mar 31
    assertNear(apr30.byProvider.deepseek.paidUsd, 40, 1e-6); // + Apr 30!
  });

  it("parses explicit recurring prices across currencies and intervals via parseExplicitPlanPrice", () => {
    const cases = [
      ["$20/月", { currency: "USD", amountMinor: 2_000, interval: "month", intervalCount: 1 }],
      ["$100/月", { currency: "USD", amountMinor: 10_000, interval: "month", intervalCount: 1 }],
      ["$20/mo", { currency: "USD", amountMinor: 2_000, interval: "month", intervalCount: 1 }],
      ["$200/month", { currency: "USD", amountMinor: 20_000, interval: "month", intervalCount: 1 }],
      ["US$20/mo", { currency: "USD", amountMinor: 2_000, interval: "month", intervalCount: 1 }],
      ["¥99/月", { currency: "CNY", amountMinor: 9_900, interval: "month", intervalCount: 1 }],
      ["¥199/mo", { currency: "CNY", amountMinor: 19_900, interval: "month", intervalCount: 1 }],
      ["CNY 99/月", { currency: "CNY", amountMinor: 9_900, interval: "month", intervalCount: 1 }],
      ["JP¥3000/mo", { currency: "JPY", amountMinor: 300_000, interval: "month", intervalCount: 1 }],
      ["S$30/mo", { currency: "SGD", amountMinor: 3_000, interval: "month", intervalCount: 1 }],
      ["HK$150/mo", { currency: "HKD", amountMinor: 15_000, interval: "month", intervalCount: 1 }],
      ["€20/mo", { currency: "EUR", amountMinor: 2_000, interval: "month", intervalCount: 1 }],
      ["£18/mo", { currency: "GBP", amountMinor: 1_800, interval: "month", intervalCount: 1 }],
      ["$200/yr", { currency: "USD", amountMinor: 20_000, interval: "year", intervalCount: 1 }],
      ["$200/year", { currency: "USD", amountMinor: 20_000, interval: "year", intervalCount: 1 }],
      ["$200/年", { currency: "USD", amountMinor: 20_000, interval: "year", intervalCount: 1 }],
      ["AGY Ultra ($100/月)", { currency: "USD", amountMinor: 10_000, interval: "month", intervalCount: 1 }],
    ];
    for (const [planText, expected] of cases) {
      assert.deepEqual(parseExplicitPlanPrice(planText), expected, `planText="${planText}"`);
    }

    for (const nonPrice of [null, "", "Free", "API Account", "$0/mo", "$20/M tokens", "Pro"]) {
      assert.equal(parseExplicitPlanPrice(nonPrice), null, `should return null for ${String(nonPrice)}`);
    }
  });

  it("auto-infers multi-account & catalog subscription prices and respects manual overrides", () => {
    const now = "2026-12-27";
    const providers = [
      // Dual-account Antigravity with explicit Rule A prices ($20 + $100 = $120/mo; Ultra + $100/月 must use Rule A!)
      { id: "antigravity--local", name: "Antigravity", state: "ready", plan: "$20/月" },
      { id: "antigravity--remote", name: "Antigravity", state: "ready", plan: "Ultra · $100/月" },
      // Duplicate provider.id must be deduped
      { id: "antigravity--local", name: "Antigravity", state: "ready", plan: "$20/月" },
      // Well-known vendor catalog (Rule B)
      { id: "codex", name: "OpenAI Codex", state: "ready", plan: "Plus" },
      { id: "claude", name: "Claude Code", state: "ready", plan: "Max" },
      // Companion sub-card inside Claude must NOT double-charge Claude
      { id: "claude-fable", name: "Claude Fable", state: "ready", plan: "Max" },
      { id: "kimi", name: "Kimi Code", state: "ready", plan: "Moderato" },
      { id: "github-copilot", name: "GitHub Copilot", state: "ready", plan: "Pro+" },
      { id: "opencode-go", name: "OpenCode Go", state: "ready", plan: "Go" },
      { id: "grok", name: "Grok Build", state: "ready", plan: "SuperGrok" },
      { id: "zai--cn", name: "Z.AI / GLM", state: "ready", plan: "Pro", source: "BigModel Coding Plan API" },
      { id: "zai--global", name: "Z.AI / GLM", state: "ready", plan: "Max", source: "api.z.ai" },
      { id: "minimax", name: "MiniMax", state: "ready", plan: "Plus" },
      // Generic MiniMax plan name containing "MiniMax" must NOT falsely match "max"
      { id: "minimax--generic", name: "MiniMax", state: "ready", plan: "MiniMax Token Plan (CN)" },
      // Prepaid and error providers must be excluded
      { id: "openrouter", name: "OpenRouter", state: "ready", billing: "prepaid", plan: "$50/mo" },
      { id: "grok--broken", name: "Grok", state: "error", plan: "Heavy" },
    ];

    const inferred = inferSubscriptionsFromProviders(providers, { manualEntries: [], now });
    const byId = Object.fromEntries(inferred.map((entry) => [entry.id, entry]));

    assert.equal(byId["auto:antigravity--local"].amountMinor, 2_000);
    assert.equal(byId["auto:antigravity--local"].provider, "antigravity");
    assert.equal(byId["auto:antigravity--local"].label, "Antigravity · $20/月");
    assert.equal(byId["auto:antigravity--local"].startDate, "2026-12-01");
    assert.equal(byId["auto:antigravity--local"].active, true);
    assert.equal(byId["auto:antigravity--local"].source, "auto");

    assert.equal(byId["auto:antigravity--remote"].amountMinor, 10_000);
    assert.equal(byId["auto:codex"].amountMinor, 2_000);
    assert.equal(byId["auto:claude"].amountMinor, 10_000);
    assert.equal(byId["auto:claude-fable"], undefined);
    assert.equal(byId["auto:kimi"].currency, "CNY");
    assert.equal(byId["auto:kimi"].amountMinor, 9_900);
    assert.equal(byId["auto:github-copilot"].amountMinor, 3_900);
    assert.equal(byId["auto:opencode-go"].amountMinor, 1_000);
    assert.equal(byId["auto:grok"].amountMinor, 3_000);
    assert.equal(byId["auto:zai--cn"].currency, "CNY");
    assert.equal(byId["auto:zai--cn"].amountMinor, 10_000);
    assert.equal(byId["auto:zai--global"].currency, "USD");
    assert.equal(byId["auto:zai--global"].amountMinor, 3_000);
    assert.equal(byId["auto:minimax"].currency, "CNY");
    assert.equal(byId["auto:minimax"].amountMinor, 6_900);
    assert.equal(byId["auto:minimax--generic"], undefined);
    assert.equal(byId["auto:openrouter"], undefined);
    assert.equal(byId["auto:grok--broken"], undefined);

    // Dual-account Antigravity sums cleanly to $120/mo in computePaybackSummary without double-counting tokens!
    const payback = computePaybackSummary({
      subscriptions: { version: 1, entries: inferred },
      usageByProviderUsd: {
        "antigravity--local": 180,
        "antigravity--remote": 180,
        codex: 60,
        claude: 250,
      },
      now,
      scope: "month",
    });
    assertNear(payback.byProvider.antigravity.monthlyPaidUsd, 120, 1e-6);
    assertNear(payback.byProvider.antigravity.usageCostUsd, 360, 1e-6);
    assertNear(payback.byProvider.antigravity.valueMultiple, 3.0, 1e-6);
    assert.equal(payback.byProvider.antigravity.entryCount, 2);
    assertNear(payback.byProvider.codex.monthlyPaidUsd, 20, 1e-6);
    assertNear(payback.byProvider.claude.monthlyPaidUsd, 100, 1e-6);

    // Manual entry (even ended/paused) ALWAYS suppresses auto-inference for that normalized provider.
    const withManualOverride = inferSubscriptionsFromProviders(providers, {
      manualEntries: [
        {
          id: "manual-agy",
          provider: "antigravity--local",
          kind: "subscription",
          currency: "USD",
          periods: [{ startDate: "2026-01-01", endDate: "2026-06-30", amountMinor: 5_000, interval: "month", intervalCount: 1 }],
        },
        {
          id: "manual-claude",
          provider: "claude",
          kind: "subscription",
          currency: "USD",
          periods: [{ startDate: "2026-12-01", endDate: null, amountMinor: 20_000, interval: "month", intervalCount: 1 }],
        },
      ],
      now,
    });
    assert.equal(withManualOverride.some((e) => e.provider === "antigravity"), false);
    assert.equal(withManualOverride.some((e) => e.provider === "claude"), false);
    assert.equal(withManualOverride.some((e) => e.provider === "codex"), true);
  });
});

// ============================================================================
// Module 4.1: Live Burn Rate (Engine A) & Quota Urgency Polling (Engine B)
// ============================================================================

describe("collector/burn-rate.mjs", () => {
  it("computes native timed tok/s & tok/min with active window, dim-hold, clear, reset, and per-model attribution", () => {
    const raw = computeTimedTokenRates({
      timedTokens: 6_000,
      timedOutputTokens: 200,
      timedDurationMs: 2_000,
    });
    assert.equal(raw.speed, 100); // 200 * 1000 / 2000 = 100 tok/s
    assert.equal(raw.burn, 180_000); // 6000 * 60000 / 2000 = 180,000 tok/min

    // Cap extreme spikes at TOKEN_RATE_MAX_DISPLAY_RATE.
    const capped = computeTimedTokenRates({
      timedTokens: 1e15,
      timedOutputTokens: 1e15,
      timedDurationMs: 1,
    });
    assert.equal(capped.speed, TOKEN_RATE_MAX_DISPLAY_RATE);
    assert.equal(capped.burn, TOKEN_RATE_MAX_DISPLAY_RATE);

    const tracker = createLiveTokenRateTracker({ activeMs: 8_000, clearMs: 180_000 });
    // Baseline at t=0
    const r0 = tracker.update(
      {
        timedTokens: 1_000,
        timedOutputTokens: 100,
        timedDurationMs: 1_000,
        modelThroughput: {
          "claude-sonnet-4-6": { timedTokens: 1_000, timedOutputTokens: 100, timedDurationMs: 1_000 },
        },
      },
      0,
    );
    assert.equal(r0.speed, null);
    assert.equal(r0.active, false);

    // Burst at t=1000: Sonnet +1200 tok / 200 out in 2000ms -> 100 tok/s, 36000 tok/min
    // Plus residual unattributed: +600 tok / 50 out in 1000ms -> 50 tok/s, 36000 tok/min
    const r1 = tracker.update(
      {
        timedTokens: 2_800,
        timedOutputTokens: 350,
        timedDurationMs: 4_000,
        modelThroughput: {
          "claude-sonnet-4-6": { timedTokens: 2_200, timedOutputTokens: 300, timedDurationMs: 3_000 },
        },
      },
      1_000,
    );
    assert.equal(r1.active, true);
    assert.equal(r1.idle, false);
    assert.equal(r1.revision, 1);
    assertNear(r1.models["claude-sonnet-4-6"].speed, 100, 1e-6);
    assertNear(r1.speed, 150, 1e-6); // 100 (sonnet) + 50 (unattributed residual)
    assertNear(r1.burn, 72_000, 1e-6);

    // At t=5000 (within 8s active window) with 0 duration delta -> retains active reading
    const r2 = tracker.update(
      {
        timedTokens: 2_800,
        timedOutputTokens: 350,
        timedDurationMs: 4_000,
        modelThroughput: {
          "claude-sonnet-4-6": { timedTokens: 2_200, timedOutputTokens: 300, timedDurationMs: 3_000 },
        },
      },
      5_000,
    );
    assert.equal(r2.active, true);
    assert.equal(r2.idle, false);
    assertNear(r2.speed, 150, 1e-6);

    // At t=10_000 (9s > 8s activeMs, < 180s clearMs) -> dim-hold (`idle: true`)
    const r3 = tracker.read(10_000);
    assert.equal(r3.active, false);
    assert.equal(r3.idle, true);
    assertNear(r3.speed, 150, 1e-6);

    // At t=181_000 (>= 180s after last sample) -> cleared to null
    const r4 = tracker.read(181_000);
    assert.equal(r4.active, false);
    assert.equal(r4.idle, false);
    assert.equal(r4.speed, null);
    assert.equal(r4.burn, null);

    // Negative delta (midnight reset) clears samples and re-baselines cleanly.
    tracker.update({ timedTokens: 5_000, timedOutputTokens: 500, timedDurationMs: 5_000 }, 200_000);
    const resetRead = tracker.update(
      { timedTokens: 100, timedOutputTokens: 10, timedDurationMs: 100 },
      201_000,
    );
    assert.equal(resetRead.speed, null);
    assert.equal(resetRead.active, false);
  });

  it("SUMS multi-device fleet rates (never averages), records sparkline only on fresh non-idle revisions, and isolates wall-clock TPM", () => {
    const group = createLiveTokenRateGroupTracker({ activeMs: 8_000, clearMs: 180_000 });
    const history = createLiveTokenRateHistory({ windowMs: 300_000, maxPoints: 3 });

    // Baseline both devices at t=0
    group.update(
      {
        "mac-studio": { timedTokens: 0, timedOutputTokens: 0, timedDurationMs: 0 },
        "linux-box": { timedTokens: 0, timedOutputTokens: 0, timedDurationMs: 0 },
      },
      0,
    );

    // Device A: 50 out in 1s = 50 tok/s, 1000 tok in 1s = 60,000 TPM
    // Device B: 300 out in 10s = 30 tok/s, 10000 tok in 10s = 60,000 TPM
    // Fleet MUST SUM rates: 50 + 30 = 80 tok/s (NOT 350/11 = 31.8 tok/s!), 120,000 TPM!
    const fleet1 = group.update(
      {
        "mac-studio": { timedTokens: 1_000, timedOutputTokens: 50, timedDurationMs: 1_000 },
        "linux-box": { timedTokens: 10_000, timedOutputTokens: 300, timedDurationMs: 10_000 },
      },
      1_000,
    );
    assert.equal(fleet1.active, true);
    assert.equal(fleet1.activeDevices, 2);
    assertNear(fleet1.speed, 80, 1e-6);
    assertNear(fleet1.burn, 120_000, 1e-6);

    assert.equal(history.push(fleet1, 1_000), true);
    // Same revision must not push duplicate point.
    assert.equal(history.push(fleet1, 2_000), false);
    // Idle reading must not push sparkline point.
    const idleFleet = group.read(10_000);
    assert.equal(idleFleet.idle, true);
    assert.equal(history.push(idleFleet, 10_000), false);
    assert.equal(history.getPoints(10_000).length, 1);

    // Wall-clock rolling burn rate for timestamp-only logs (strictly separate `wallClockTpm`).
    const now = 600_000;
    const wc = computeRollingWallClockBurnRate(
      [
        { timestamp: now - 400_000, tokens: 99_999 }, // outside 5-min window
        { timestamp: now - 120_000, tokens: 10_000 },
        { timestamp: now - 30_000, tokens: 15_000 },
      ],
      now,
      300_000,
    );
    assert.equal(wc.wallClockTpm, 5_000); // 25,000 / 5.0 min
    assert.equal(wc.totalTokens, 25_000);
    assert.equal(wc.recordCount, 2);
    assert.equal("speed" in wc, false);

    // Concurrent multi-model active window retention + staggered expiration + stale device exclusion.
    const multi = createLiveTokenRateTracker({ activeMs: 8_000, clearMs: 180_000 });
    multi.update(
      {
        timedTokens: 0,
        timedOutputTokens: 0,
        timedDurationMs: 0,
        modelThroughput: {
          "model-a": { timedTokens: 0, timedOutputTokens: 0, timedDurationMs: 0 },
          "model-b": { timedTokens: 0, timedOutputTokens: 0, timedDurationMs: 0 },
        },
      },
      0,
    );
    // Model A bursts at t=1000 (40 tok/s)
    multi.update(
      {
        timedTokens: 400,
        timedOutputTokens: 40,
        timedDurationMs: 1_000,
        modelThroughput: {
          "model-a": { timedTokens: 400, timedOutputTokens: 40, timedDurationMs: 1_000 },
          "model-b": { timedTokens: 0, timedOutputTokens: 0, timedDurationMs: 0 },
        },
      },
      1_000,
    );
    // Model B bursts at t=5000 (60 tok/s); Model A is still within 8s window -> combined = 100 tok/s!
    const both = multi.update(
      {
        timedTokens: 1_000,
        timedOutputTokens: 100,
        timedDurationMs: 2_000,
        modelThroughput: {
          "model-a": { timedTokens: 400, timedOutputTokens: 40, timedDurationMs: 1_000 },
          "model-b": { timedTokens: 600, timedOutputTokens: 60, timedDurationMs: 1_000 },
        },
      },
      5_000,
    );
    assertNear(both.speed, 100, 1e-6);
    // At t=9500, Model A expired (8.5s >= 8s), Model B still active (4.5s < 8s) -> 60 tok/s!
    const onlyB = multi.read(9_500);
    assertNear(onlyB.speed, 60, 1e-6);

    // Stale device is excluded from group tracker fleet sum.
    const groupWithStale = createLiveTokenRateGroupTracker({ activeMs: 8_000, clearMs: 180_000, staleMs: 10_000 });
    groupWithStale.updateDevice("dev-1", { timedTokens: 0, timedOutputTokens: 0, timedDurationMs: 0 }, 0);
    groupWithStale.updateDevice("dev-2", { timedTokens: 0, timedOutputTokens: 0, timedDurationMs: 0 }, 0);
    groupWithStale.updateDevice("dev-1", { timedTokens: 1_000, timedOutputTokens: 50, timedDurationMs: 1_000 }, 1_000);
    const withStale = groupWithStale.updateDevice(
      "dev-2",
      { timedTokens: 1_000, timedOutputTokens: 75, timedDurationMs: 1_000 },
      1_000,
      { stale: true },
    );
    assert.equal(withStale.activeDevices, 1);
    assertNear(withStale.speed, 50, 1e-6);
  });

  it("tracks quota urgency with asymmetric EWMA, live-probe gating, reset carryover, and clamped adaptive poll delay", () => {
    const tracker = createQuotaUrgencyTracker();

    // Seeded snapshot (isLiveProbe: false) MUST be ignored!
    const seeded = tracker.observe({
      providerIdentity: "claude",
      label: "five_hour",
      usedPercent: 85,
      observedAt: 0,
      isLiveProbe: false,
    });
    assert.equal(seeded.ignored, true);
    assert.equal(seeded.reason, "not_live_probe");

    // Credit window MUST be ignored!
    const credit = tracker.observe({
      providerIdentity: "openrouter",
      kind: "credit",
      usedPercent: 50,
      observedAt: 0,
      isLiveProbe: true,
      isCredit: true,
    });
    assert.equal(credit.ignored, true);
    assert.equal(credit.reason, "credit_window");

    // Live probe t=0: 70%
    const p0 = tracker.observe({
      providerIdentity: "claude",
      label: "five_hour",
      usedPercent: 70,
      resetsAt: "2026-12-27T20:00:00.000Z",
      observedAt: 0,
      isLiveProbe: true,
    });
    assert.equal(p0.ignored, false);
    assert.equal(p0.nextPollDelayMs, LIMITS_ADAPTIVE_BASE_MS);

    // Live probe t=10m (600_000ms): 80% (+10% / 10m = 1%/min = 1/60_000 %/ms)
    // Remaining = 20%, TTL = 20m, TTL/4 = 5m = 300_000ms
    const p1 = tracker.observe({
      providerIdentity: "claude",
      label: "five_hour",
      usedPercent: 80,
      resetsAt: "2026-12-27T20:00:00.000Z",
      observedAt: 600_000,
      isLiveProbe: true,
    });
    assertNear(p1.ratePerMs, 10 / 600_000, 1e-12);
    assert.equal(p1.nextPollDelayMs, 300_000);

    // Accelerating burst: t=11m (660_000ms): 92% (+12% in 1m -> 0.0002 %/ms)
    // Adopts immediately; remaining = 8%, TTL = 40s, TTL/4 = 10s -> clamped to 60_000ms floor!
    const p2 = tracker.observe({
      providerIdentity: "claude",
      label: "five_hour",
      usedPercent: 92,
      resetsAt: "2026-12-27T20:00:00.000Z",
      observedAt: 660_000,
      isLiveProbe: true,
    });
    assertNear(p2.ratePerMs, 12 / 60_000, 1e-12);
    assert.equal(p2.nextPollDelayMs, LIMITS_URGENCY_FLOOR_MS);

    // Quick pause: t=12m (720_000ms): still 92% (instant = 0 < prev)
    // Asymmetric EWMA decay: 0.3 * 0 + 0.7 * 0.0002 = 0.00014 %/ms; stays urgent at 60_000ms!
    const p3 = tracker.observe({
      providerIdentity: "claude",
      label: "five_hour",
      usedPercent: 92,
      resetsAt: "2026-12-27T20:00:00.000Z",
      observedAt: 720_000,
      isLiveProbe: true,
    });
    assertNear(p3.ratePerMs, 0.7 * (12 / 60_000), 1e-12);
    assert.equal(p3.nextPollDelayMs, LIMITS_URGENCY_FLOOR_MS);
    assert.equal(tracker.getNextPollDelayMs("claude"), LIMITS_URGENCY_FLOOR_MS);

    // Window reset: usedPercent drops to 5% and resetsAt advances -> carries prior rate!
    const p4 = tracker.observe({
      providerIdentity: "claude",
      label: "five_hour",
      usedPercent: 5,
      resetsAt: "2026-12-28T01:00:00.000Z",
      observedAt: 780_000,
      isLiveProbe: true,
    });
    assert.equal(p4.resetDetected, true);
    assertNear(p4.ratePerMs, p3.ratePerMs, 1e-12);
    // Remaining = 95%, TTL = 95 / 0.00014 ≈ 678_571ms, / 4 ≈ 169_643ms (shortened between 60s and 300s).
    assert.ok(p4.nextPollDelayMs > LIMITS_URGENCY_FLOOR_MS && p4.nextPollDelayMs < LIMITS_ADAPTIVE_BASE_MS);
  });
});

// ============================================================================
// Module 4.2: Privacy-Safe 4-File CSV / JSON Exporter
// ============================================================================

describe("collector/exporter.mjs", () => {
  it("escapes RFC 4180 CSV cells, preserves UTF-8 BOM + CRLF, and guards malformed component columns", () => {
    assert.equal(escapeCsvCell("plain"), "plain");
    assert.equal(escapeCsvCell('a,b'), '"a,b"');
    assert.equal(escapeCsvCell('say "hi"'), '"say ""hi"""');
    assert.equal(escapeCsvCell("line1\nline2"), '"line1\nline2"');

    // Legacy shape (no explicit input): derives input = total - (output + cacheRead + cacheWrite)
    const normal = resolveModelComponentColumns({
      tokens: 1_000,
      output: 200,
      cacheRead: 500,
      cacheWrite: 100,
    });
    assert.deepEqual(normal, {
      inputTokens: 200,
      outputTokens: 200,
      cacheReadTokens: 500,
      cacheWriteTokens: 100,
      unclassifiedTokens: 0,
      totalTokens: 1_000,
    });

    // Malformed guard: output + cacheRead + cacheWrite > total -> 0 components, total in unclassified!
    const malformed = resolveModelComponentColumns({
      tokens: 500,
      output: 300,
      cacheRead: 250,
      cacheWrite: 100,
    });
    assert.deepEqual(malformed, {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      unclassifiedTokens: 500,
      totalTokens: 500,
    });

    // Explicit input + other components > total also guards against overflow.
    const explicitOverflow = resolveModelComponentColumns({
      tokens: 100,
      input: 80,
      output: 30,
      cacheRead: 0,
      cacheWrite: 0,
    });
    assert.equal(explicitOverflow.inputTokens, 0);
    assert.equal(explicitOverflow.unclassifiedTokens, 100);

    // Rolling 370-day retention prunes ancient daily rows cleanly.
    const pruned = buildExportBundle({
      snapshot: {},
      daily: [
        { date: "2024-01-01", tokens: 999, cost: 1, perClient: { claude: { tokens: 999, cost: 1 } }, perModel: {} },
        { date: "2026-12-27", tokens: 100, cost: 0.1, perClient: { claude: { tokens: 100, cost: 0.1 } }, perModel: {} },
      ],
      generatedAt: "2026-12-27T18:00:00.000Z",
    });
    assert.equal(pruned.payload.daily.length, 1);
    assert.equal(pruned.payload.daily[0].date, "2026-12-27");
  });

  it("strips devices, limits, hostnames, account keys, and session.title while passing outbound privacy audit", () => {
    const cleanPeriod = stripSessionTextFromPeriod({
      tokens: 1200,
      cost: 0.42,
      hostname: "gary-macbook.local",
      accountKey: "sk-ant-secret123456",
      perClient: { claude: { tokens: 1200, cost: 0.42 } },
      perModel: { "claude-sonnet-4-6": { tokens: 1200, cost: 0.42 } },
      sessions: [
        {
          client: "claude",
          model: "claude-sonnet-4-6",
          title: "Super confidential M&A pitch deck",
          cwd: "/Users/gary/secret-repo",
          tokens: 1200,
          cost: 0.42,
        },
      ],
    });
    assert.equal("hostname" in cleanPeriod, false);
    assert.equal("accountKey" in cleanPeriod, false);
    assert.equal("title" in cleanPeriod.sessions[0], false);
    assert.equal("cwd" in cleanPeriod.sessions[0], false);

    const bundle = buildExportBundle({
      snapshot: {
        today: cleanPeriod,
        month: cleanPeriod,
        allTime: cleanPeriod,
        devices: [{ host: "gary-macbook.local" }],
        limits: [{ accountId: "acct-secret" }],
      },
      devices: [{ hostname: "gary-macbook.local" }],
      limits: [{ usedPercent: 50 }],
      daily: [
        {
          date: "2026-12-27",
          tokens: 1_200,
          cost: 0.42,
          perClient: { claude: { tokens: 1_200, cost: 0.42 } },
          perModel: {
            'claude-sonnet-4-6,"beta"': {
              tokens: 500,
              output: 400,
              cacheRead: 300, // malformed (> 500) -> unclassified_tokens = 500!
              cost: 0.15,
            },
          },
        },
      ],
      monthly: [
        {
          month: "2026-12",
          tokens: 1_200,
          cost: 0.42,
          perClient: { claude: { tokens: 1_200, cost: 0.42 } },
          perModel: { "claude-sonnet-4-6": { tokens: 1_200, cost: 0.42 } },
        },
      ],
      version: "1.2.3",
      generatedAt: "2026-12-27T18:00:00.000Z",
    });

    const audit = auditOutboundPayload(bundle.payload, { localHostname: "gary-macbook.local" });
    assert.equal(audit.passed, true);
    assert.equal("devices" in bundle.payload.snapshot, false);
    assert.equal("limits" in bundle.payload.snapshot, false);
    assert.equal(bundle.payload.app.name, "burnrings");
    assert.equal(bundle.payload.app.version, "1.2.3");

    // Check BOM, CRLF, RFC 4180 escaping, and malformed component column output.
    const snapshotCsv = bundle.files[EXPORT_FILES.SNAPSHOT_CSV];
    assert.ok(snapshotCsv.startsWith(UTF8_BOM));
    assert.ok(snapshotCsv.includes(`period,dimension,name,tokens,cost_usd${CSV_CRLF}`));

    const dailyModelsCsv = bundle.files[EXPORT_FILES.DAILY_MODELS_CSV];
    assert.ok(dailyModelsCsv.startsWith(UTF8_BOM));
    assert.ok(
      dailyModelsCsv.includes(
        `2026-12-27,"claude-sonnet-4-6,""beta""",0,0,0,0,500,500,0.15${CSV_CRLF}`,
      ),
    );
  });

  it("deduplicates disk writes via deterministic exportSignature and cleans stale daily CSVs when empty", async () => {
    assert.equal(stableStringify({ b: 1, a: 2 }), stableStringify({ a: 2, b: 1 }));

    const baseInput = {
      snapshot: {
        today: { tokens: 100, cost: 0.1, perClient: { claude: { tokens: 100, cost: 0.1 } }, perModel: {} },
      },
      daily: [
        {
          date: "2026-12-27",
          tokens: 100,
          cost: 0.1,
          perClient: { claude: { tokens: 100, cost: 0.1 } },
          perModel: { "claude-sonnet-4-6": { tokens: 100, input: 80, output: 20, cost: 0.1 } },
        },
      ],
      monthly: [],
    };

    const b1 = buildExportBundle({ ...baseInput, version: "1.0.0", generatedAt: "2026-12-27T10:00:00.000Z" });
    const b2 = buildExportBundle({ ...baseInput, version: "1.0.1", generatedAt: "2026-12-27T11:00:00.000Z" });
    assert.equal(b1.signature, b2.signature);
    assert.equal(b1.signature, computeExportSignature(b1.payload));

    await withTempDir(async (dir) => {
      const w1 = await writeExportBundle(dir, b1);
      assert.equal(w1.written, true);
      assert.equal(w1.skipped, false);
      assert.equal(w1.filesWritten.length, 4);
      assert.equal(existsSync(join(dir, EXPORT_FILES.DAILY_CSV)), true);
      assert.equal(existsSync(join(dir, EXPORT_FILES.DAILY_MODELS_CSV)), true);

      // Identical signature -> skips disk write cleanly (zero Obsidian/iCloud sync churn).
      const w2 = await writeExportBundle(dir, b2, { previousSignature: w1.signature });
      assert.equal(w2.written, false);
      assert.equal(w2.skipped, true);
      assert.equal(w2.filesWritten.length, 0);

      // Empty daily -> removes stale burnrings-daily.csv & burnrings-daily-models.csv!
      const bEmpty = buildExportBundle({
        snapshot: baseInput.snapshot,
        daily: [],
        monthly: [],
        generatedAt: "2026-12-27T12:00:00.000Z",
      });
      assert.equal(bEmpty.files[EXPORT_FILES.DAILY_CSV], null);
      assert.equal(bEmpty.files[EXPORT_FILES.DAILY_MODELS_CSV], null);

      const w3 = await writeExportBundle(dir, bEmpty, { previousSignature: w1.signature });
      assert.equal(w3.written, true);
      assert.deepEqual(w3.filesRemoved.sort(), [
        EXPORT_FILES.DAILY_MODELS_CSV,
        EXPORT_FILES.DAILY_CSV,
      ]);
      assert.equal(existsSync(join(dir, EXPORT_FILES.DAILY_CSV)), false);
      assert.equal(existsSync(join(dir, EXPORT_FILES.DAILY_MODELS_CSV)), false);
      const writtenJson = JSON.parse(await readFile(join(dir, EXPORT_FILES.JSON), "utf8"));
      assert.equal(writtenJson.app.name, "burnrings");
    });
  });

  it("builds instant privacy-safe exports directly from live collector state via buildExportFromCollector", () => {
    const bundle = buildExportFromCollector({
      providers: [
        {
          id: "claude--work",
          name: "Claude Code",
          host: "secret-work-laptop.local",
          windows: [{ id: "five_hour", usedPercent: 42 }],
          tokenEstimates: [
            {
              periodId: "today",
              totalTokens: 500_000,
              inputTokens: 450_000,
              cachedInputTokens: 350_000,
              outputTokens: 50_000,
              models: [
                {
                  label: "claude-sonnet-4-6",
                  estimatedTokens: 500_000,
                  inputTokens: 450_000,
                  cachedInputTokens: 350_000,
                  outputTokens: 50_000,
                },
              ],
            },
          ],
        },
      ],
      historyPoints: [
        {
          date: "2026-12-27",
          providerId: "claude--work",
          tokens: 500_000,
          costUsd: 1.25,
          model: "claude-sonnet-4-6",
          inputTokens: 100_000,
          outputTokens: 50_000,
          cacheReadTokens: 350_000,
          cacheWriteTokens: 0,
        },
      ],
      version: "2.0.0",
      now: Date.UTC(2026, 11, 27, 18, 0, 0),
    });

    // Account suffix stripped to provider level (`claude`, never `claude--work`) and hostname excluded!
    assert.ok(Object.hasOwn(bundle.payload.snapshot.today.perClient, "claude"));
    assert.equal(Object.hasOwn(bundle.payload.snapshot.today.perClient, "claude--work"), false);
    assert.equal(bundle.files[EXPORT_FILES.JSON].includes("secret-work-laptop.local"), false);
    assert.ok(bundle.files[EXPORT_FILES.DAILY_CSV].includes("2026-12-27,claude,500000,1.25"));
    assert.ok(
      bundle.files[EXPORT_FILES.DAILY_MODELS_CSV].includes(
        "2026-12-27,claude-sonnet-4-6,100000,50000,350000,0,0,500000,1.25",
      ),
    );
    const audit = auditOutboundPayload(bundle.payload, {
      localHostname: "secret-work-laptop.local",
    });
    assert.equal(audit.passed, true);
  });
});

describe("frontier 2026 baseline pricing", () => {
  it("resolves gpt-6.3-astra, gpt-6.2-sol, gpt-6.1-sol, codex-auto-review, kimi-code/k3.2-flash, and gemini-4-neon", () => {
    for (const model of ["gpt-6.3-astra", "gpt-6.1-sol", "gpt-6.2-sol", "codex-auto-review", "kimi-code/k3.2-flash", "gemini-4-neon"]) {
      const resolved = resolveModelPricing(model);
      assert.equal(resolved.resolved, true, `Expected baseline pricing for ${model}`);
      assert.ok(resolved.pricing.input > 0 && resolved.pricing.output > 0, `Expected positive rates for ${model}`);
    }
  });
});
