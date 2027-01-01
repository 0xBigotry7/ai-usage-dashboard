import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { normalizeCodexUsage } from "../collector/providers/codex.mjs";
import {
  collectDeepSeekBalance,
  normalizeDeepSeekBalance,
} from "../collector/providers/deepseek.mjs";
import { normalizeGitHubCopilotUsage } from "../collector/providers/github-copilot.mjs";
import { normalizeKimiUsage } from "../collector/providers/kimi.mjs";
import { normalizeOpenAIAdminUsage } from "../collector/providers/openai-api.mjs";
import {
  collectOpenRouterUsage,
  normalizeOpenRouterUsage,
} from "../collector/providers/openrouter.mjs";
import { providerCatalog } from "../collector/providers/index.mjs";
import { createProviderRefreshCoordinator } from "../collector/provider-refresh.mjs";
import { estimateWeeklyQuotaTokens } from "../collector/quota-estimate.mjs";
import {
  mergeRemoteProviderRows,
  sanitizeRemoteSnapshot,
} from "../lib/remote-usage.ts";
import { estimateNextResetAt } from "../lib/reset-estimate.ts";
import { summarizeTokenCountRecords } from "../collector/session-log-estimate.mjs";
import {
  fetchJson,
  HUB_VERSION,
  keepLeagueCacheWhileUsed,
  killTool,
  numberOrNull,
  parseEnvAssignment,
  resolvePollIntervalMs,
  toIsoTime,
} from "../collector/shared.mjs";
import {
  createHistoryStore,
  estimateBalanceSpend,
  HistoryStore,
  withBalanceSpend,
} from "../collector/history.mjs";

test("estimates a missing reset from the latest observed quota drop", () => {
  const resetsAt = estimateNextResetAt({
    providerId: "example-ai",
    windowId: "five_hour",
    durationSeconds: 18_000,
    now: Date.parse("2026-07-24T07:30:00.000Z"),
    history: [
      {
        providerId: "example-ai",
        windowId: "five_hour",
        usedPercent: 7,
        capturedAt: "2026-07-24T01:57:00.000Z",
      },
      {
        providerId: "example-ai",
        windowId: "five_hour",
        usedPercent: 0,
        capturedAt: "2026-07-24T02:30:00.000Z",
      },
    ],
  });

  assert.equal(resetsAt, "2026-07-24T12:13:30.000Z");
});

test("does not invent a reset when history never shows a quota drop", () => {
  const resetsAt = estimateNextResetAt({
    providerId: "example-ai",
    windowId: "weekly",
    durationSeconds: 604_800,
    history: [
      {
        providerId: "example-ai",
        windowId: "weekly",
        usedPercent: 11,
        capturedAt: "2026-07-23T01:00:00.000Z",
      },
      {
        providerId: "example-ai",
        windowId: "weekly",
        usedPercent: 13,
        capturedAt: "2026-07-24T01:00:00.000Z",
      },
    ],
  });

  assert.equal(resetsAt, null);
});

test("normalizes a weekly-only Codex response without inventing a 5-hour window", () => {
  const result = normalizeCodexUsage({
    plan_type: "prolite",
    rate_limit: {
      primary_window: {
        used_percent: 12,
        limit_window_seconds: 604800,
        reset_at: 1785335055,
      },
      secondary_window: null,
    },
    credits: { balance: "2500" },
  });

  assert.equal(result.state, "ready");
  assert.equal(result.plan, "Pro Lite");
  assert.deepEqual(result.windows.map((window) => window.id), ["weekly"]);
  assert.equal(result.windows[0].usedPercent, 12);
  assert.equal(result.balance.value, 2500);
});

test("normalizes Kimi weekly and five-hour server windows", () => {
  const result = normalizeKimiUsage({
    usage: {
      limit: "100",
      used: "39",
      remaining: "61",
      resetTime: "2026-07-25T09:00:03.200931Z",
    },
    limits: [
      {
        window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
        detail: {
          limit: "100",
          used: "10",
          remaining: "90",
          resetTime: "2026-07-23T19:00:03.200931Z",
        },
      },
    ],
  });

  assert.deepEqual(
    result.windows.map((window) => window.id),
    ["five_hour", "weekly"],
  );
  assert.equal(result.windows[0].usedPercent, 10);
  assert.equal(result.windows[1].usedPercent, 39);
});

test("normalizes official OpenAI organization usage by model", () => {
  const result = normalizeOpenAIAdminUsage({
    data: [
      {
        results: [
          {
            model: "gpt-example",
            input_tokens: 1_200,
            output_tokens: 300,
            input_audio_tokens: 20,
            output_audio_tokens: 10,
            num_model_requests: 4,
          },
          {
            model: "gpt-example-mini",
            input_tokens: 500,
            output_tokens: 100,
            num_model_requests: 2,
          },
        ],
      },
    ],
  });

  assert.equal(result.state, "ready");
  assert.equal(result.tokenUsage.basis, "api_usage");
  assert.equal(result.tokenUsage.estimated, false);
  assert.equal(result.tokenUsage.totalTokens, 2_100);
  assert.equal(result.tokenUsage.requestCount, 6);
  assert.deepEqual(
    result.tokenUsage.models.map((model) => [
      model.id,
      model.estimatedTokens,
      model.requestCount,
    ]),
    [
      ["gpt-example", 1_500, 4],
      ["gpt-example-mini", 600, 2],
    ],
  );
});

test("a source still being asked is not asked a second time", async () => {
  let asked = 0;
  let answer;
  const adapter = {
    id: "slow",
    name: "Slow",
    collect: () => {
      asked += 1;
      return new Promise((resolve) => { answer = resolve; });
    },
  };
  const coordinator = createProviderRefreshCoordinator();
  // The collector stops waiting for a slow source after a few seconds, and
  // its next round begins while the first request is still out.
  const first = coordinator.collect([adapter], {});
  const second = coordinator.collect([adapter], {}, { force: true });
  await new Promise((resolve) => setImmediate(resolve));
  answer({ id: "slow", state: "ready", windows: [] });
  assert.deepEqual(await first, await second);
  assert.equal(asked, 1);
});

test("normalizes OpenRouter key limits for the platform reset period", () => {
  const result = normalizeOpenRouterUsage({
    data: {
      label: "dashboard",
      is_free_tier: false,
      limit: 50,
      limit_remaining: 37.5,
      limit_reset: "weekly",
      usage_weekly: 12.5,
    },
  });

  assert.equal(result.windows[0].id, "weekly");
  assert.equal(result.windows[0].usedPercent, 25);
  assert.equal(result.balance.value, 37.5);
  assert.equal(result.balance.unit, "USD");
});

test("measures an OpenRouter limit that never resets against all of the key's spend", () => {
  const { windows: [window], balance } = normalizeOpenRouterUsage({
    data: {
      limit: 100, limit_remaining: 10, limit_reset: null,
      usage: 90, usage_daily: 0, usage_weekly: 2, usage_monthly: 5,
    },
  });
  assert.equal(window.id, "lifetime");
  assert.equal(window.usedPercent, 90);
  assert.equal(window.used, 90);
  assert.equal(window.resetsAt, null);
  assert.equal(balance.value, 10);

  // No limit at all: this month's spend, with nothing to measure it against.
  const { windows: [spend] } = normalizeOpenRouterUsage({
    data: { limit: null, limit_reset: null, usage: 90, usage_monthly: 5 },
  });
  assert.equal(spend.id, "monthly");
  assert.equal(spend.used, 5);
  assert.equal(spend.usedPercent, null);
});

test("an OpenRouter key without a limit says what it spent this month", () => {
  // The key OpenRouter issues by default. It has no balance to draw, so the
  // figure has to be in the text.
  const unlimited = normalizeOpenRouterUsage({
    data: { limit: null, limit_remaining: null, limit_reset: null, usage: 412.6, usage_monthly: 38.019 },
  });
  assert.equal(unlimited.balance, null);
  assert.match(unlimited.message, /\$38\.02/);
  // Nothing resets for such a key, so there is no reset to count down to.
  assert.equal(unlimited.windows[0].resetsAt, null);
  assert.notEqual(normalizeOpenRouterUsage({ data: { limit: 50, limit_reset: "monthly", usage_monthly: 5 } }).windows[0].resetsAt, null);
  // A reset period that is no period of OpenRouter's is not looked up as one.
  assert.equal(normalizeOpenRouterUsage({ data: { limit: 50, limit_reset: "constructor", usage: 5 } }).windows[0].id, "lifetime");

  const unreported = normalizeOpenRouterUsage({ data: { limit: null } });
  assert.doesNotMatch(unreported.message, /\$|null|NaN/);
});

test("normalizes DeepSeek balance without inventing a quota window", () => {
  const result = normalizeDeepSeekBalance({
    is_available: true,
    balance_infos: [
      { currency: "CNY", total_balance: "110.00" },
      { currency: "USD", total_balance: "8.50" },
    ],
  });

  assert.equal(result.state, "ready");
  assert.deepEqual(result.windows, []);
  assert.equal(result.balance.value, 110);
  assert.equal(result.balance.unit, "CNY");
  assert.match(result.message, /8\.5 USD/);
});

test("DeepSeek shows the balance that holds the money", () => {
  // Topped up in dollars: the CNY line is still listed, at zero.
  const { balance, message } = normalizeDeepSeekBalance({
    is_available: true,
    balance_infos: [
      { currency: "CNY", total_balance: "0.00" },
      { currency: "USD", total_balance: "3.50" },
    ],
  });
  assert.deepEqual([balance.value, balance.unit], [3.5, "USD"]);
  // An empty balance is not worth a note.
  assert.doesNotMatch(message, /CNY/);

  // Nothing anywhere: still a balance, of zero.
  const empty = normalizeDeepSeekBalance({ balance_infos: [{ currency: "USD", total_balance: "0" }] });
  assert.deepEqual([empty.balance.value, empty.balance.unit], [0, "USD"]);
});

test("normalizes GitHub Copilot AI Credits with an optional monthly limit", () => {
  const result = normalizeGitHubCopilotUsage(
    {
      usageItems: [
        {
          product: "Copilot AI Credits",
          model: "GPT-5",
          grossQuantity: 80,
        },
        {
          product: "Copilot AI Credits",
          model: "GPT-5 mini",
          netQuantity: 20,
        },
      ],
    },
    { monthlyLimit: 200 },
  );

  assert.equal(result.windows[0].id, "monthly");
  assert.equal(result.windows[0].usedPercent, 50);
  assert.equal(result.balance.value, 100);
  assert.match(result.message, /GPT-5 80/);

  // Three models are named; the message says how many more there are.
  const many = normalizeGitHubCopilotUsage({
    usageItems: ["a", "b", "c", "d", "e"].map((model, index) => ({ product: "Copilot AI Credits", model, grossQuantity: 5 - index })),
  });
  assert.equal(many.message, "Credits by model: a 5 · b 4 · c 3 · +2 more");
});

test("enables optional providers only after their local configuration exists", () => {
  // Pin HOME and CLAUDE_CONFIG_DIR to an absent path so the catalog does not
  // depend on whether the machine running the tests has Claude Code or local CLI tools installed.
  const absentClaudeDir = join(tmpdir(), `usage-hub-absent-claude-${process.pid}`);
  const defaultCatalog = providerCatalog({ HOME: absentClaudeDir, CLAUDE_CONFIG_DIR: absentClaudeDir });
  assert.deepEqual(
    defaultCatalog.filter((provider) => provider.enabled).map(({ id }) => id),
    [],
  );

  const configuredCatalog = providerCatalog({
    HOME: absentClaudeDir,
    CLAUDE_CONFIG_DIR: absentClaudeDir,
    OPENROUTER_API_KEY: "synthetic-key",
    DEEPSEEK_API_KEY: "synthetic-key",
  });
  assert.deepEqual(
    configuredCatalog
      .filter((provider) => provider.enabled)
      .map(({ id }) => id),
    ["openrouter", "deepseek"],
  );

  const claudeConfigDir = mkdtempSync(join(tmpdir(), "usage-hub-claude-"));
  try {
    mkdirSync(join(claudeConfigDir, "projects"), { recursive: true });
    const claudeCatalog = providerCatalog({ HOME: absentClaudeDir, CLAUDE_CONFIG_DIR: claudeConfigDir });
    assert.deepEqual(
      claudeCatalog.filter((provider) => provider.enabled).map(({ id }) => id),
      ["claude"],
    );
  } finally {
    rmSync(claudeConfigDir, { recursive: true, force: true });
  }
});

function syntheticProvider({
  state = "ready",
  updatedAt = "2026-07-30T08:00:00.000Z",
  message = null,
} = {}) {
  return {
    id: "synthetic",
    name: "Synthetic AI",
    shortName: "SY",
    accent: "#7bf1a8",
    state,
    plan: "Test",
    source: "Synthetic API",
    updatedAt,
    windows:
      state === "ready"
        ? [
            {
              id: "weekly",
              label: "Weekly",
              durationSeconds: 604_800,
              usedPercent: 42,
              used: null,
              limit: null,
              remaining: null,
              resetsAt: null,
            },
          ]
        : [],
    balance: null,
    message,
    tokenUsage:
      state === "ready"
        ? {
            basis: "quota_percentage",
            estimated: true,
            totalTokens: 4_200_000,
            models: [],
          }
        : null,
  };
}

test("provider refresh coordinator reuses ready data until five minutes pass", async () => {
  let now = Date.parse("2026-07-30T08:00:00.000Z");
  let calls = 0;
  const coordinator = createProviderRefreshCoordinator({
    now: () => now,
    wait: async () => {},
  });
  const adapter = {
    id: "synthetic",
    name: "Synthetic AI",
    collect: async () => {
      calls += 1;
      return syntheticProvider();
    },
  };

  const first = await coordinator.collect([adapter], {});
  now += 60_000;
  const cached = await coordinator.collect([adapter], {});
  now += 4 * 60_000;
  const refreshed = await coordinator.collect([adapter], {});

  assert.equal(first[0].state, "ready");
  assert.equal(cached[0].state, "ready");
  assert.equal(refreshed[0].state, "ready");
  assert.equal(calls, 2);
});

test("provider refresh coordinator retries one transient failure before degrading", async () => {
  let now = Date.parse("2026-07-30T08:00:00.000Z");
  let calls = 0;
  const waits = [];
  const coordinator = createProviderRefreshCoordinator({
    now: () => now,
    wait: async (milliseconds) => {
      waits.push(milliseconds);
      now += milliseconds;
    },
  });
  const adapter = {
    id: "synthetic",
    name: "Synthetic AI",
    collect: async () => {
      calls += 1;
      if (calls === 2) {
        return syntheticProvider({
          state: "error",
          updatedAt: new Date(now).toISOString(),
          message: "Connection timed out (UND_ERR_CONNECT_TIMEOUT)",
        });
      }
      return syntheticProvider({
        updatedAt: new Date(now).toISOString(),
      });
    },
  };

  await coordinator.collect([adapter], {});
  now += 5 * 60_000;
  const recovered = await coordinator.collect([adapter], {});

  assert.equal(recovered[0].state, "ready");
  assert.equal(calls, 3);
  assert.deepEqual(waits, [3_000]);
});

test("a reading from before a sign-out does not come back when the next attempt times out", async () => {
  let now = Date.parse("2026-07-30T08:00:00.000Z");
  const answers = ["ready", "auth_error", "error", "error"];
  const coordinator = createProviderRefreshCoordinator({ now: () => now, wait: async () => {} });
  const adapter = {
    id: "synthetic",
    name: "Synthetic AI",
    collect: async () => syntheticProvider({ state: answers.shift(), message: "Connection timed out" }),
  };
  const states = [];
  for (let round = 0; round < 3; round += 1) {
    const [card] = await coordinator.collect([adapter], {});
    states.push(card.state);
    now += 5 * 60_000;
  }
  assert.deepEqual(states, ["ready", "auth_error", "error"]);
});

test("provider refresh coordinator keeps last-good data through two failed cycles", async () => {
  let now = Date.parse("2026-07-30T08:00:00.000Z");
  let calls = 0;
  const coordinator = createProviderRefreshCoordinator({
    now: () => now,
    wait: async (milliseconds) => {
      now += milliseconds;
    },
  });
  const adapter = {
    id: "synthetic",
    name: "Synthetic AI",
    collect: async () => {
      calls += 1;
      if (calls === 1) return { ...syntheticProvider(), passive: true };
      return syntheticProvider({
        state: "error",
        updatedAt: new Date(now).toISOString(),
        message: "fetch failed (ECONNRESET)",
      });
    },
  };

  const initial = await coordinator.collect([adapter], {});
  now += 5 * 60_000;
  const firstFailure = await coordinator.collect([adapter], {});
  now += 60_000;
  const duringBackoff = await coordinator.collect([adapter], {});
  now += 60_000;
  const secondFailure = await coordinator.collect([adapter], {});

  assert.equal(firstFailure[0].state, "ready");
  assert.equal(firstFailure[0].updatedAt, initial[0].updatedAt);
  assert.equal(firstFailure[0].windows[0].usedPercent, 42);
  assert.equal(firstFailure[0].tokenUsage.totalTokens, 4_200_000);
  assert.match(firstFailure[0].message, /Stale data · retrying/);
  // Nobody had to ask for the first one. Now somebody did, in vain.
  assert.deepEqual([initial[0].passive, firstFailure[0].passive], [true, undefined]);
  assert.equal(duringBackoff[0], firstFailure[0]);
  assert.equal(secondFailure[0].state, "ready");
  assert.equal(calls, 5);
});

test("provider refresh coordinator shows a transient error on the third failed cycle", async () => {
  let now = Date.parse("2026-07-30T08:00:00.000Z");
  let calls = 0;
  const coordinator = createProviderRefreshCoordinator({
    now: () => now,
    wait: async (milliseconds) => {
      now += milliseconds;
    },
  });
  const adapter = {
    id: "synthetic",
    name: "Synthetic AI",
    collect: async () => {
      calls += 1;
      if (calls === 1) return syntheticProvider();
      return syntheticProvider({
        state: "error",
        updatedAt: new Date(now).toISOString(),
        message: "HTTP 429",
      });
    },
  };

  await coordinator.collect([adapter], {});
  now += 5 * 60_000;
  await coordinator.collect([adapter], {});
  now += 2 * 60_000;
  await coordinator.collect([adapter], {});
  now += 5 * 60_000;
  const thirdFailure = await coordinator.collect([adapter], {});

  assert.equal(thirdFailure[0].state, "error");
  assert.equal(thirdFailure[0].message, "HTTP 429");
  assert.equal(calls, 7);
});

test("provider refresh coordinator exposes auth errors immediately without retry", async () => {
  let now = Date.parse("2026-07-30T08:00:00.000Z");
  let calls = 0;
  let waits = 0;
  const coordinator = createProviderRefreshCoordinator({
    now: () => now,
    wait: async () => {
      waits += 1;
    },
  });
  const adapter = {
    id: "synthetic",
    name: "Synthetic AI",
    collect: async () => {
      calls += 1;
      if (calls === 1) return syntheticProvider();
      return syntheticProvider({
        state: "auth_error",
        updatedAt: new Date(now).toISOString(),
        message: "Sign-in expired",
      });
    },
  };

  await coordinator.collect([adapter], {});
  now += 5 * 60_000;
  const authError = await coordinator.collect([adapter], {});

  assert.equal(authError[0].state, "auth_error");
  assert.equal(authError[0].message, "Sign-in expired");
  assert.equal(calls, 2);
  assert.equal(waits, 0);
});

test("provider refresh coordinator manual refresh respects the normal interval", async () => {
  let now = Date.parse("2026-07-30T08:00:00.000Z");
  let calls = 0;
  const coordinator = createProviderRefreshCoordinator({
    now: () => now,
    wait: async () => {},
  });
  const adapter = {
    id: "synthetic",
    name: "Synthetic AI",
    collect: async () => {
      calls += 1;
      return syntheticProvider({
        updatedAt: new Date(now).toISOString(),
      });
    },
  };

  await coordinator.collect([adapter], {});
  now += 60_000;
  await coordinator.collect([adapter], {}, { force: true });

  assert.equal(calls, 1);
});

test("provider refresh coordinator allows one immediate auth recovery attempt", async () => {
  let now = Date.now();
  let calls = 0;
  const coordinator = createProviderRefreshCoordinator({
    now: () => now,
    wait: async () => {},
  });
  const adapter = {
    id: "synthetic",
    name: "Synthetic AI",
    collect: async () => {
      calls += 1;
      if (calls === 1) {
        return syntheticProvider({
          state: "auth_error",
          updatedAt: new Date(now).toISOString(),
          message: "Sign-in expired",
        });
      }
      return syntheticProvider({
        updatedAt: new Date(now).toISOString(),
      });
    },
  };

  const authError = await coordinator.collect([adapter], {});
  now += 60_000;
  const recovered = await coordinator.collect([adapter], {}, { force: true });

  assert.equal(authError[0].state, "auth_error");
  assert.equal(recovered[0].state, "ready");
  assert.equal(calls, 2);
});

test("provider refresh coordinator limits repeated manual auth attempts", async () => {
  let now = Date.now();
  let calls = 0;
  const coordinator = createProviderRefreshCoordinator({
    now: () => now,
    wait: async () => {},
  });
  const adapter = {
    id: "synthetic",
    name: "Synthetic AI",
    collect: async () => {
      calls += 1;
      return syntheticProvider({
        state: "auth_error",
        updatedAt: new Date(now).toISOString(),
        message: "Sign-in expired",
      });
    },
  };

  await coordinator.collect([adapter], {});
  now += 60_000;
  await coordinator.collect([adapter], {}, { force: true });
  now += 60_000;
  const cooledDown = await coordinator.collect(
    [adapter],
    {},
    { force: true },
  );

  assert.equal(cooledDown[0].state, "auth_error");
  assert.equal(calls, 2);
});

test("fetchJson exposes the safe low-level connection error code", async () => {
  const originalFetch = globalThis.fetch;
  const cause = Object.assign(new Error("socket reset"), {
    code: "ECONNRESET",
  });
  globalThis.fetch = async () => {
    throw new TypeError("fetch failed", { cause });
  };

  try {
    await assert.rejects(
      fetchJson("https://example.invalid/usage"),
      /Connection reset \(ECONNRESET\)/,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("history records cached last-good data at its original observation time", () => {
  const directory = mkdtempSync(join(tmpdir(), "usage-history-test-"));
  const history = new HistoryStore(join(directory, "history.db"));
  const capturedAt = new Date();
  const observedAt = new Date(
    capturedAt.getTime() - 30 * 60_000,
  ).toISOString();
  const futureAt = new Date(
    capturedAt.getTime() + 30 * 60_000,
  ).toISOString();

  try {
    history.save(
      [syntheticProvider({ updatedAt: observedAt })],
      capturedAt,
    );
    history.save(
      [
        syntheticProvider({
          updatedAt: futureAt,
        }),
      ],
      capturedAt,
    );
    const rows = history.recent(24);

    assert.equal(rows.length, 2);
    assert.equal(rows[0].capturedAt, observedAt);
    assert.equal(rows[1].capturedAt, capturedAt.toISOString());

    // A client that holds the older point asks only for what came after it.
    assert.deepEqual(history.recent(24, capturedAt.toISOString()), [rows[1]]);
    // A time before the period, or no time at all, does not widen the period.
    assert.equal(history.recent(24, "2000-01-01T00:00:00.000Z").length, 2);
    assert.equal(history.recent(24, "yesterday").length, 2);
  } finally {
    history.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a reading that repeats what is stored is not written again, and a changed one is", () => {
  const directory = mkdtempSync(join(tmpdir(), "usage-history-test-"));
  const path = join(directory, "history.db");
  const history = new HistoryStore(path);
  const reader = new DatabaseSync(path, { readOnly: true });
  const stored = () => reader.prepare(
    "SELECT id, used_percent AS usedPercent, remaining_value AS remaining, captured_at AS capturedAt FROM usage_history ORDER BY window_id",
  ).all().map((row) => ({ ...row }));
  // The middle of a five-minute row, so every save below lands in the same one.
  const at = (seconds) => new Date(Math.floor(Date.now() / 300_000) * 300_000 - 150_000 + seconds * 1000);
  const reading = (usedPercent, balance, seconds) => [{
    ...syntheticProvider({ updatedAt: at(seconds).toISOString() }),
    windows: [{ id: "weekly", usedPercent, resetsAt: null }],
    billing: "prepaid",
    balance: { value: balance, unit: "USD" },
  }];
  try {
    history.save(reading(40, 12.5, 0), at(0));
    const first = stored();
    assert.equal(first.length, 2);
    history.save(reading(40, 12.5, 60), at(60));
    assert.deepEqual(stored(), first);

    // A balance has no percentage; a change of the amount alone must count.
    history.save(reading(40, 11, 120), at(120));
    const [balance, weekly] = stored();
    assert.deepEqual(weekly, first[1]);
    assert.deepEqual(balance, { ...first[0], remaining: 11, capturedAt: at(120).toISOString() });
  } finally {
    reader.close();
    history.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

function prepaidProvider(value, updatedAt, extra = {}) {
  return {
    id: "deepseek",
    name: "DeepSeek API",
    state: "ready",
    billing: "prepaid",
    updatedAt,
    windows: [],
    balance: { label: "Available balance (CNY)", value, unit: "CNY" },
    ...extra,
  };
}

function withBalanceHistory(run) {
  const directory = mkdtempSync(join(tmpdir(), "usage-balance-test-"));
  const history = new HistoryStore(join(directory, "history.db"));
  // Whole hours, so every reading lands in its own five-minute bucket.
  const now = new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000);
  const hoursAgo = (hours) =>
    new Date(now.getTime() - hours * 3_600_000).toISOString();
  const record = (value, hours, extra) =>
    history.save([prepaidProvider(value, hoursAgo(hours), extra)], now);
  try {
    run({ history, now, hoursAgo, record });
  } finally {
    history.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

test("only the prepaid adapters are marked, on good and failed readings alike", async () => {
  assert.equal(normalizeDeepSeekBalance({ balance_infos: [] }).billing, "prepaid");
  assert.equal(normalizeOpenRouterUsage({ data: {} }).billing, "prepaid");
  // No key means no request is made; the result must still be listed with
  // the balances, not among the plan cards.
  for (const collect of [collectDeepSeekBalance, collectOpenRouterUsage]) {
    const result = await collect({});
    assert.equal(result.state, "needs_configuration");
    assert.equal(result.billing, "prepaid");
  }
  assert.equal(normalizeCodexUsage({ plan_type: "plus" }).billing, undefined);
  assert.equal(syntheticProvider().billing, undefined);
});

test("history keeps a prepaid balance apart from the quota windows", () => {
  withBalanceHistory(({ history, now, hoursAgo, record }) => {
    record(110, 2);
    // Same five-minute bucket: the later reading replaces the earlier one.
    record(109.5, 1);
    history.save(
      [prepaidProvider(109.25, new Date(Date.parse(hoursAgo(1)) + 60_000).toISOString())],
      now,
    );
    // Not prepaid, not ready, or without a figure: nothing to record.
    history.save(
      [
        prepaidProvider(50, hoursAgo(1), { id: "kimi", billing: undefined }),
        prepaidProvider(60, hoursAgo(1), { id: "openrouter", state: "error" }),
        prepaidProvider(0, hoursAgo(1), { id: "other", balance: null }),
      ],
      now,
    );

    const rows = history.database
      .prepare(
        `SELECT provider_id AS id, window_id AS windowId, used_percent AS usedPercent,
                remaining_value AS remaining, captured_at AS capturedAt
         FROM usage_history ORDER BY captured_at ASC`,
      )
      .all()
      .map((row) => ({ ...row }));
    assert.deepEqual(rows, [
      { id: "deepseek", windowId: "balance", usedPercent: null, remaining: 110, capturedAt: hoursAgo(2) },
      {
        id: "deepseek", windowId: "balance", usedPercent: null, remaining: 109.25,
        capturedAt: new Date(Date.parse(hoursAgo(1)) + 60_000).toISOString(),
      },
    ]);
    // The trend feed carries quota percentages only.
    assert.deepEqual(history.recent(24), []);
  });
});

test("balance spend adds up the drops and leaves top-ups out", () => {
  withBalanceHistory(({ history, now, hoursAgo, record }) => {
    assert.equal(history.balanceSpend("deepseek", 7, now), null);
    record(100, 72);
    assert.equal(history.balanceSpend("deepseek", 7, now), null);
    record(99.87, 48); // spent 0.13
    record(199.87, 36); // topped up 100
    record(199.87, 24); // idle
    record(197.37, 0); // spent 2.5
    record(42, 1, { id: "openrouter" }); // another account's balance

    assert.deepEqual(history.balanceSpend("deepseek", 7, now), {
      amount: 2.63,
      since: hoursAgo(72),
      periodSeconds: 72 * 3_600,
    });
    // A shorter look-back starts at the first reading inside it.
    assert.deepEqual(history.balanceSpend("deepseek", 1, now), {
      amount: 2.5,
      since: hoursAgo(24),
      periodSeconds: 24 * 3_600,
    });
    // Readings after `now` are not part of the period.
    assert.deepEqual(history.balanceSpend("deepseek", 7, new Date(hoursAgo(30))), {
      amount: 0.13,
      since: hoursAgo(72),
      periodSeconds: 36 * 3_600,
    });
    assert.equal(history.balanceSpend("openrouter", 7, now), null);
    assert.equal(history.balanceSpend("unknown", 7, now), null);
  });
});

test("pace and runway stay empty until the readings span a full day", () => {
  const balance = { label: "Balance", value: 60, unit: "CNY" };
  const since = "2030-01-01T00:00:00.000Z";

  assert.deepEqual(
    estimateBalanceSpend(balance, { amount: 9, since, periodSeconds: 3 * 86_400 }),
    { amount: 9, unit: "CNY", since, periodSeconds: 3 * 86_400, perDay: 3, runwayDays: 20, estimated: true },
  );
  // Twenty-three hours of readings: the amount is reported, nothing is projected.
  assert.deepEqual(
    estimateBalanceSpend(balance, { amount: 9, since, periodSeconds: 23 * 3_600 }),
    { amount: 9, unit: "CNY", since, periodSeconds: 23 * 3_600, perDay: null, runwayDays: null, estimated: true },
  );
  // Nothing spent: a pace of zero, and no runway to divide by it.
  const idle = estimateBalanceSpend(balance, { amount: 0, since, periodSeconds: 86_400 });
  assert.equal(idle.perDay, 0);
  assert.equal(idle.runwayDays, null);
  assert.equal(estimateBalanceSpend(balance, null), null);
  assert.equal(estimateBalanceSpend(null, { amount: 9, since, periodSeconds: 86_400 }), null);
});

test("spend is attached to prepaid sources read on this machine only", () => {
  withBalanceHistory(({ history, now, hoursAgo, record }) => {
    record(100, 48);
    record(96, 0);
    const relayed = { amount: 1, unit: "CNY", since: hoursAgo(1), periodSeconds: 60, perDay: null, runwayDays: null, estimated: true };
    const plan = syntheticProvider();
    const [first, failed, remote, untouched] = withBalanceSpend(
      [
        prepaidProvider(96, hoursAgo(0)),
        prepaidProvider(96, hoursAgo(0), { state: "error", balance: null }),
        prepaidProvider(96, hoursAgo(0), { sourceKind: "remote_snapshot", spend: relayed }),
        plan,
      ],
      history,
      now,
    );
    assert.deepEqual(first.spend, {
      amount: 4, unit: "CNY", since: hoursAgo(48), periodSeconds: 48 * 3_600,
      perDay: 2, runwayDays: 48, estimated: true,
    });
    assert.equal(failed.spend, null);
    assert.equal(remote.spend, relayed);
    assert.equal(untouched, plan);
    assert.equal("spend" in untouched, false);

    // A history store that cannot answer must not take the reading with it.
    const broken = { balanceSpend() { throw new Error("database is locked"); } };
    const warn = console.warn;
    console.warn = () => {};
    try {
      assert.equal(withBalanceSpend([prepaidProvider(96, hoursAgo(0))], broken, now)[0].spend, null);
    } finally {
      console.warn = warn;
    }
  });
});

test("resolves the poll interval with a fallback for unparseable values", () => {
  assert.equal(resolvePollIntervalMs("120000"), 120_000);
  // "5m" is not a number; it must fall back instead of poisoning
  // setInterval with NaN (which Node treats as a 1ms hot loop).
  assert.equal(resolvePollIntervalMs("5m"), 60_000);
  assert.equal(resolvePollIntervalMs(undefined), 60_000);
  assert.equal(resolvePollIntervalMs(""), 60_000);
  assert.equal(resolvePollIntervalMs("1000"), 30_000);
  assert.equal(resolvePollIntervalMs("30000"), 30_000);
});

test("parses private env lines including export-prefixed assignments", () => {
  assert.deepEqual(parseEnvAssignment("KIMI_CODE_API_KEY=abc"), {
    key: "KIMI_CODE_API_KEY",
    value: "abc",
  });
  assert.deepEqual(parseEnvAssignment("export KIMI_CODE_API_KEY=abc"), {
    key: "KIMI_CODE_API_KEY",
    value: "abc",
  });
  assert.deepEqual(
    parseEnvAssignment('  export OPENROUTER_API_KEY="quoted value"  '),
    { key: "OPENROUTER_API_KEY", value: "quoted value" },
  );
  assert.deepEqual(parseEnvAssignment("DEEPSEEK_API_KEY='single'"), {
    key: "DEEPSEEK_API_KEY",
    value: "single",
  });
  assert.equal(parseEnvAssignment("# a comment"), null);
  assert.equal(parseEnvAssignment(""), null);
  assert.equal(parseEnvAssignment("=missing-key"), null);
  assert.equal(parseEnvAssignment("no assignment here"), null);
});

test("createHistoryStore returns a working store for a healthy database path", () => {
  const directory = mkdtempSync(join(tmpdir(), "usage-history-safe-test-"));
  const store = createHistoryStore(join(directory, "history.db"));
  try {
    assert.ok(store instanceof HistoryStore);
    store.save(
      [syntheticProvider({ updatedAt: new Date().toISOString() })],
      new Date(),
    );
    assert.equal(store.recent(24).length, 1);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("createHistoryStore falls back to a no-op store on a corrupt database", () => {
  const directory = mkdtempSync(join(tmpdir(), "usage-history-corrupt-test-"));
  const corruptPath = join(directory, "corrupt.db");
  writeFileSync(corruptPath, "this is definitely not a sqlite database");
  try {
    const store = createHistoryStore(corruptPath);
    assert.equal(store instanceof HistoryStore, false);
    // The stub must keep the collector alive: writes are dropped and
    // reads come back empty instead of throwing.
    store.save([syntheticProvider()], new Date());
    assert.deepEqual(store.recent(24), []);
    assert.equal(store.balanceSpend("deepseek"), null);
    store.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("estimates weekly token equivalents without double-counting scoped models", () => {
  const result = estimateWeeklyQuotaTokens(
    [
      { id: "five_hour", usedPercent: 80 },
      { id: "weekly", usedPercent: 25 },
      { id: "weekly_reasoning", usedPercent: 40 },
    ],
    {
      id: "example-subscription",
      label: "Example AI subscription (combined)",
      capacityTokens: 10_000_000,
      scopedModels: [
        {
          id: "example-reasoning-model",
          label: "Reasoning model separate quota",
          windowId: "weekly_reasoning",
          capacityTokens: 5_000_000,
        },
      ],
    },
  );

  assert.equal(result.totalTokens, 2_500_000);
  assert.equal(result.models[1].estimatedTokens, 2_000_000);
  assert.equal(result.models[1].countedInTotal, false);
});

test("a token capacity that is not a number gives no conversion and is reported once, with its source", (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const estimate = (capacityTokens) => estimateWeeklyQuotaTokens(
    [{ id: "weekly", usedPercent: 25 }],
    { id: "example-subscription", label: "Example AI subscription (combined)", capacityTokens },
  );
  assert.equal(estimate("10M"), null);
  assert.equal(estimate("10M"), null);
  assert.equal(warn.mock.callCount(), 1);
  assert.match(warn.mock.calls[0].arguments[0], /Example AI subscription \(combined\), "10M"/);
  // Not set is the usual case and is not worth a line.
  assert.equal(estimate(undefined), null);
  assert.equal(estimate(" "), null);
  assert.equal(warn.mock.callCount(), 1);
});

test("sums Codex token_count deltas without double-counting cumulative events", () => {
  const sinceMs = Date.parse("2026-07-20T00:00:00.000Z");
  const result = summarizeTokenCountRecords(
    [
      {
        sessionId: "session-a",
        timestamp: Date.parse("2026-07-19T23:00:00.000Z"),
        totalTokens: 100,
        model: "gpt-example",
      },
      {
        sessionId: "session-a",
        timestamp: Date.parse("2026-07-20T01:00:00.000Z"),
        totalTokens: 160,
        lastTokens: 60,
        model: "gpt-example",
      },
      {
        sessionId: "session-a",
        timestamp: Date.parse("2026-07-20T02:00:00.000Z"),
        totalTokens: 210,
        lastTokens: 50,
        model: "gpt-example",
      },
      {
        sessionId: "session-b",
        timestamp: Date.parse("2026-07-20T03:00:00.000Z"),
        totalTokens: 40,
        lastTokens: 40,
        model: "gpt-example-mini",
      },
    ],
    sinceMs,
  );

  assert.equal(result.totalTokens, 150);
  assert.equal(result.sessionCount, 2);
  assert.deepEqual(
    result.models.map((model) => [model.label, model.estimatedTokens]),
    [
      ["gpt-example", 110],
      ["gpt-example-mini", 40],
    ],
  );
});

test("remote snapshot whitelist strips credentials and local host details", () => {
  const snapshot = sanitizeRemoteSnapshot({
    generatedAt: "2026-07-24T01:00:00.000Z",
    collector: {
      version: "0.1.0",
      state: "online",
      host: "private-host.local",
      access_token: "must-not-leave-the-mac",
    },
    providers: [
      {
        id: "kimi",
        name: "Kimi Code",
        shortName: "KM",
        accent: "#b7c8ff",
        state: "ready",
        plan: "Kimi Code",
        source: "Kimi Code API Key",
        sourceKind: "api_key",
        host: "private-host.local",
        apiKey: "must-not-leave-the-mac",
        updatedAt: "2026-07-24T01:00:00.000Z",
        windows: [
          {
            id: "five_hour",
            label: "5-hour",
            durationSeconds: 18000,
            usedPercent: 21,
            used: 21,
            limit: 100,
            remaining: 79,
            resetsAt: "2026-07-24T03:00:00.000Z",
            token: "must-not-leave-the-mac",
          },
        ],
        tokenUsage: {
          basis: "quota_percentage",
          estimated: true,
          totalTokens: 2_100_000,
          capacityTokens: 10_000_000,
          usedPercent: 21,
          windowId: "weekly",
          models: [
            {
              id: "kimi-code-subscription",
              label: "Kimi Code subscription (combined)",
              windowId: "weekly",
              usedPercent: 21,
              capacityTokens: 10_000_000,
              estimatedTokens: 2_100_000,
              countedInTotal: true,
              secretPath: "/private/must-not-leave-the-mac",
            },
          ],
          rawLog: "must-not-leave-the-mac",
        },
        tokenEstimates: [
          {
            basis: "session_logs",
            periodId: "today",
            scope: "local_device",
            estimated: false,
            totalTokens: 345_000,
            inputTokens: 330_000,
            cachedInputTokens: 120_500,
            outputTokens: 15_000,
            reasoningOutputTokens: 4_500,
            periodSeconds: 604_800,
            periodStartAt: "2026-07-18T01:00:00.000Z",
            sessionCount: 8,
            models: [
              {
                id: "codex-log-gpt-example",
                label: "gpt-example",
                estimatedTokens: 345_000,
                inputTokens: 330_000,
                cachedInputTokens: 120_500,
                outputTokens: 15_000,
                reasoningOutputTokens: 4_500,
                countedInTotal: true,
                rawEvent: "must-not-leave-the-mac",
              },
            ],
            assumption: "Synthetic fixture",
            localPath: "/private/must-not-leave-the-mac",
          },
          {
            basis: "api_usage",
            periodId: "rolling_7d",
            scope: "account",
            estimated: false,
            totalTokens: 98_000,
            inputTokens: 90_000,
            outputTokens: 8_000,
            periodSeconds: 604_800,
            periodStartAt: "2026-07-18T01:00:00.000Z",
            cachedInputTokens: 30_000,
            requestCount: 17,
            models: [
              {
                id: "gpt-example",
                label: "gpt-example",
                estimatedTokens: 98_000,
                inputTokens: 90_000,
                outputTokens: 8_000,
                requestCount: 17,
                countedInTotal: true,
                rawRequestId: "must-not-leave-the-mac",
              },
            ],
            assumption: "Synthetic official usage fixture",
            adminKey: "must-not-leave-the-mac",
          },
        ],
      },
    ],
  });

  const serialized = JSON.stringify(snapshot);
  assert.doesNotMatch(serialized, /access_token|apiKey|private-host|must-not/);
  assert.equal(snapshot.providers[0].windows[0].usedPercent, 21);
  assert.equal(
    snapshot.providers[0].tokenUsage.models[0].estimatedTokens,
    2_100_000,
  );
  assert.equal(
    snapshot.providers[0].tokenEstimates[0].basis,
    "session_logs",
  );
  assert.equal(snapshot.providers[0].tokenEstimates[0].sessionCount, 8);
  assert.equal(snapshot.providers[0].tokenEstimates[0].periodId, "today");
  assert.equal(snapshot.providers[0].tokenEstimates[0].scope, "local_device");
  assert.equal(snapshot.providers[0].tokenEstimates[0].estimated, false);
  assert.equal(snapshot.providers[0].tokenEstimates[0].inputTokens, 330_000);
  assert.equal(snapshot.providers[0].tokenEstimates[0].outputTokens, 15_000);
  assert.equal(
    snapshot.providers[0].tokenEstimates[0].reasoningOutputTokens,
    4_500,
  );
  assert.equal(
    snapshot.providers[0].tokenEstimates[0].cachedInputTokens,
    120_500,
  );
  assert.equal(
    snapshot.providers[0].tokenEstimates[0].periodStartAt,
    "2026-07-18T01:00:00.000Z",
  );
  assert.equal(
    snapshot.providers[0].tokenEstimates[0].models[0].cachedInputTokens,
    120_500,
  );
  assert.equal(
    snapshot.providers[0].tokenEstimates[0].models[0].inputTokens,
    330_000,
  );
  assert.equal(
    snapshot.providers[0].tokenEstimates[0].models[0].outputTokens,
    15_000,
  );
  assert.equal(snapshot.providers[0].tokenEstimates[1].basis, "api_usage");
  assert.equal(snapshot.providers[0].tokenEstimates[1].periodId, "rolling_7d");
  assert.equal(snapshot.providers[0].tokenEstimates[1].scope, "account");
  assert.equal(snapshot.providers[0].tokenEstimates[1].estimated, false);
  assert.equal(snapshot.providers[0].tokenEstimates[1].inputTokens, 90_000);
  assert.equal(snapshot.providers[0].tokenEstimates[1].outputTokens, 8_000);
  assert.equal(snapshot.providers[0].tokenEstimates[1].requestCount, 17);
  // session_logs-only fields stay out of the api_usage branch entirely.
  assert.equal(
    snapshot.providers[0].tokenEstimates[1].cachedInputTokens,
    undefined,
  );
  assert.equal(
    snapshot.providers[0].tokenEstimates[1].periodStartAt,
    undefined,
  );
  assert.equal(snapshot.collector.syncMode, "sanitized-push");
});

test("remote snapshot bounds session_logs cached-token and period fields", () => {
  const snapshot = sanitizeRemoteSnapshot({
    providers: [
      {
        id: "codex",
        name: "OpenAI Codex",
        state: "ready",
        updatedAt: "2026-07-24T01:00:00.000Z",
        windows: [],
        tokenEstimates: [
          {
            basis: "session_logs",
            periodId: "not-a-period",
            scope: "not-a-scope",
            estimated: true,
            totalTokens: 100,
            cachedInputTokens: "not-a-number",
            periodSeconds: 604_800,
            periodStartAt: "not-a-date",
            sessionCount: 1,
            models: [
              {
                id: "codex-log-gpt-example",
                label: "gpt-example",
                estimatedTokens: 100,
                cachedInputTokens: -5,
                countedInTotal: true,
              },
            ],
          },
        ],
      },
    ],
  });

  const estimate = snapshot.providers[0].tokenEstimates[0];
  assert.equal(estimate.cachedInputTokens, undefined);
  assert.equal(estimate.periodStartAt, null);
  assert.equal(estimate.periodId, "weekly_cycle");
  assert.equal(estimate.scope, "local_device");
  assert.equal(estimate.models[0].cachedInputTokens, 0);
});

test("remote snapshot does not invent zero-valued token breakdowns", () => {
  const snapshot = sanitizeRemoteSnapshot({
    providers: [
      {
        id: "codex",
        name: "OpenAI Codex",
        state: "ready",
        updatedAt: "2026-07-26T12:00:00.000Z",
        windows: [],
        tokenEstimates: [
          {
            basis: "session_logs",
            periodId: "weekly_cycle",
            scope: "local_device",
            estimated: true,
            totalTokens: 123_456,
            models: [
              {
                id: "codex-log-gpt-example",
                label: "gpt-example",
                estimatedTokens: 123_456,
                countedInTotal: true,
              },
            ],
            assumption: "Legacy total-only record.",
          },
        ],
      },
    ],
  });

  const estimate = snapshot.providers[0].tokenEstimates[0];
  assert.equal(estimate.totalTokens, 123_456);
  assert.equal("inputTokens" in estimate, false);
  assert.equal("outputTokens" in estimate, false);
  assert.equal("cachedInputTokens" in estimate, false);
  assert.equal("inputTokens" in estimate.models[0], false);
  assert.equal("outputTokens" in estimate.models[0], false);
});

test("merges independently pushed provider rows without exposing legacy payloads", () => {
  const rows = [
    {
      id: "example-ai",
      payload: JSON.stringify({
        id: "example-ai",
        name: "Example AI",
        shortName: "EA",
        accent: "#d89574",
        state: "ready",
        plan: "Max",
        source: "Custom collector",
        sourceKind: "custom",
        updatedAt: "2026-07-24T02:00:00.000Z",
        windows: [
          {
            id: "five_hour",
            label: "5-hour",
            durationSeconds: 18000,
            usedPercent: 14,
            resetsAt: "2026-07-24T05:00:00.000Z",
          },
        ],
        accessToken: "must-not-appear",
      }),
      generatedAt: "2026-07-24T02:00:00.000Z",
      receivedAt: "2026-07-24T02:00:01.000Z",
    },
    {
      id: "codex",
      payload: JSON.stringify({
        id: "codex",
        name: "OpenAI Codex",
        state: "ready",
        updatedAt: "2026-07-24T01:59:00.000Z",
        windows: [],
      }),
      generatedAt: "2026-07-24T01:59:00.000Z",
      receivedAt: "2026-07-24T01:59:01.000Z",
    },
    {
      id: "latest",
      payload: JSON.stringify({ secret: "legacy-must-not-appear" }),
      generatedAt: "2026-07-23T01:00:00.000Z",
      receivedAt: "2026-07-23T01:00:01.000Z",
    },
  ];

  const merged = mergeRemoteProviderRows(rows);
  assert.deepEqual(
    merged.providers.map((provider) => provider.id),
    ["codex", "example-ai"],
  );
  assert.equal(merged.collector.version, HUB_VERSION);
  assert.equal(merged.collector.syncMode, "multi-host-sanitized-push");
  assert.doesNotMatch(JSON.stringify(merged), /must-not-appear|accessToken/);
});

test("drops malformed remote balances instead of emitting a null numeric value", () => {
  const snapshot = sanitizeRemoteSnapshot({
    collector: {
      host: "private-host.local",
      version: "0.7.0",
      state: "online",
    },
    providers: [
      {
        id: "example-ai",
        name: "Example AI",
        shortName: "EA",
        accent: "#d89574",
        state: "ready",
        source: "Custom collector",
        updatedAt: "2026-07-24T02:00:00.000Z",
        windows: [],
        balance: {
          label: "Balance",
          value: "not-a-number",
          unit: "USD",
        },
      },
    ],
  });

  assert.equal(snapshot.providers[0].balance, null);
});


test("USAGE_HUB_DISABLE_PROVIDERS pins providers off across modes", async () => {
  const { providerCatalog } = await import("../collector/providers/index.mjs");
  const base = { HOME: "/nonexistent-usage-hub-test", CLAUDE_CONFIG_DIR: "/nonexistent-usage-hub-test" };

  const auto = providerCatalog({ ...base, KIMI_CODE_API_KEY: "synthetic", USAGE_HUB_DISABLE_PROVIDERS: "codex" });
  assert.equal(auto.find((p) => p.id === "codex").enabled, false);
  assert.equal(auto.find((p) => p.id === "kimi").enabled, true);

  const explicit = providerCatalog({
    ...base,
    USAGE_HUB_PROVIDERS: "codex,kimi",
    USAGE_HUB_DISABLE_PROVIDERS: "codex",
  });
  assert.equal(explicit.find((p) => p.id === "codex").enabled, false);
  assert.equal(explicit.find((p) => p.id === "kimi").enabled, true);

  const spaced = providerCatalog({
    ...base,
    USAGE_HUB_DISABLE_PROVIDERS: " Codex , CLAUDE ",
  });
  assert.equal(spaced.find((p) => p.id === "codex").enabled, false);
  assert.equal(spaced.find((p) => p.id === "claude").enabled, false);

  // Fable is read through Claude Code, under an id no document names. With
  // Claude Code off it would still start the claude tool for a card of its own.
  const withTool = { ...base, USAGE_HUB_CLAUDE_BIN: "/nonexistent-usage-hub-test/claude" };
  assert.equal(providerCatalog(withTool).find((p) => p.id === "claude-fable").enabled, true);
  const claudeOff = providerCatalog({ ...withTool, USAGE_HUB_DISABLE_PROVIDERS: "claude" });
  assert.equal(claudeOff.find((p) => p.id === "claude-fable").enabled, false);
  const fableOff = providerCatalog({ ...withTool, USAGE_HUB_DISABLE_PROVIDERS: "claude-fable" });
  assert.equal(fableOff.find((p) => p.id === "claude").enabled, true);
});

test("a list of sources that names Claude brings its Fable limit along, and a misspelt name is reported once", async (t) => {
  const { providerCatalog } = await import("../collector/providers/index.mjs");
  const warn = t.mock.method(console, "warn", () => {});
  const enabled = (env) => providerCatalog({ HOME: "/nonexistent-usage-hub-test", CLAUDE_CONFIG_DIR: "/nonexistent-usage-hub-test", ...env })
    .filter((provider) => provider.enabled).map((provider) => provider.id);

  const withTool = { USAGE_HUB_CLAUDE_BIN: "/nonexistent-usage-hub-test/claude" };
  assert.deepEqual(enabled({ ...withTool, USAGE_HUB_PROVIDERS: "codex,claude" }), ["codex", "claude", "claude-fable"]);
  // Without an account to ask there is no Fable limit to read, and no card asking for one.
  assert.deepEqual(enabled({ USAGE_HUB_PROVIDERS: "codex,claude" }), ["codex", "claude"]);
  assert.deepEqual(enabled({ USAGE_HUB_PROVIDERS: "codex; kimi" }), ["codex", "kimi"]);
  assert.equal(warn.mock.callCount(), 0);

  const misspelt = { USAGE_HUB_PROVIDERS: "codex,deepseak", USAGE_HUB_DISABLE_PROVIDERS: "copilot" };
  assert.deepEqual(enabled(misspelt), ["codex"]);
  assert.deepEqual(enabled(misspelt), ["codex"]);
  const said = warn.mock.calls.map((call) => call.arguments[0]);
  assert.equal(said.length, 2);
  assert.match(said[0], /^USAGE_HUB_PROVIDERS names no source called "deepseak"\. The ids are: codex, .*github-copilot/);
  assert.match(said[1], /^USAGE_HUB_DISABLE_PROVIDERS names no source called "copilot"/);
});

test("shared helpers harden poll bounds, env quotes, numeric/date coercion, fetchJson limits, cache timers and killTool", async (t) => {
  t.mock.method(console, "warn", () => {});

  // Poll interval caps at signed 32-bit timer max to prevent Node 1ms hot loops.
  assert.equal(resolvePollIntervalMs("9999999999"), 2_147_483_647);
  assert.equal(resolvePollIntervalMs(Symbol("bad")), 60_000);

  // Single-character quote values and tab-separated exports are preserved.
  assert.deepEqual(parseEnvAssignment('FOO="'), { key: "FOO", value: '"' });
  assert.deepEqual(parseEnvAssignment("export\tFOO=bar"), { key: "FOO", value: "bar" });
  assert.equal(parseEnvAssignment(null), null);

  // Whitespace, booleans, arrays, epoch 0 and >9999 timestamps never coerce to 0 or bogus dates.
  for (const bad of ["   ", true, false, [], {}, NaN, Infinity]) assert.equal(numberOrNull(bad), null);
  assert.equal(numberOrNull(" 42.5 "), 42.5);
  for (const bad of [false, true, 0, -100, 1e15, "   ", {}]) assert.equal(toIsoTime(bad), null);
  assert.equal(toIsoTime(1785335055), "2026-07-29T14:24:15.000Z");

  // fetchJson unwraps Node Happy Eyeballs AggregateError codes and enforces max body size.
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const agg = new AggregateError([Object.assign(new Error("refused"), { code: "ECONNREFUSED" })], "dual stack");
  globalThis.fetch = async () => { throw new TypeError("fetch failed", { cause: agg }); };
  await assert.rejects(fetchJson("https://example.invalid/usage"), /Connection refused \(ECONNREFUSED\)/);

  globalThis.fetch = async () => new Response("{}", { headers: { "Content-Length": String(20 * 1024 * 1024) } });
  await assert.rejects(fetchJson("https://example.invalid/usage"), /too large/);

  // keepLeagueCacheWhileUsed ignores missing/primitive entries and guards against replaced caches.
  const caches = new Map();
  keepLeagueCacheWhileUsed(caches, "missing");
  caches.set("k", { v: 1 });
  keepLeagueCacheWhileUsed(caches, "k");

  // killTool handles null and non-positive pid without signalling pid 0.
  killTool(null);
  let killed = false;
  killTool({ pid: 0, kill(sig) { killed = sig; } });
  assert.equal(killed, "SIGKILL");
});
