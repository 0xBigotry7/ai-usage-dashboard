import assert from "node:assert/strict";
import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { collectAntigravityUsage, normalizeAntigravityUsage } from "../collector/providers/antigravity.mjs";
import { usagePayloadFromRateLimits } from "../collector/codex-app-server.mjs";
import { collectCodexUsage, normalizeCodexUsage } from "../collector/providers/codex.mjs";
import { collectRemoteSnapshotProviders } from "../collector/providers/remote-snapshot.mjs";
import { collectDeepSeekBalance } from "../collector/providers/deepseek.mjs";
import { collectGitHubCopilotUsage } from "../collector/providers/github-copilot.mjs";
import { collectGrokUsage, normalizeGrokBilling } from "../collector/providers/grok.mjs";
import { collectKimiUsage } from "../collector/providers/kimi.mjs";
import { collectOpenAIAdminUsage } from "../collector/providers/openai-api.mjs";
import { collectOpenRouterUsage } from "../collector/providers/openrouter.mjs";

function mockFetch(handler) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    return handler(url, options);
  };
  return {
    calls,
    restore() {
      globalThis.fetch = original;
    },
  };
}

function jsonResponse(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("Grok reads a period with no usage yet as 0% used, not as a failed reading", () => {
  const currentPeriod = {
    type: "USAGE_PERIOD_TYPE_WEEKLY",
    start: "2030-01-01T00:00:00.000+00:00",
    end: "2030-01-08T00:00:00.000+00:00",
  };
  // The CLI omits a zero percentage right after a reset.
  const fresh = normalizeGrokBilling({ config: { currentPeriod, isUnifiedBillingUser: true }, subscription_tier: "Sample" });
  assert.equal(fresh.state, "ready");
  assert.deepEqual(fresh.windows.map((w) => [w.id, w.usedPercent, w.resetsAt]), [
    ["weekly", 0, "2030-01-08T00:00:00.000Z"],
  ]);
  assert.match(fresh.message, /No usage reported yet in this period/);

  const used = normalizeGrokBilling({ config: { currentPeriod, creditUsagePercent: 4 } });
  assert.equal(used.windows[0].usedPercent, 4);
  assert.doesNotMatch(used.message, /No usage reported/);

  // A percentage that is present but unusable, or a missing period, still fails.
  assert.throws(() => normalizeGrokBilling({ config: { currentPeriod, creditUsagePercent: "n/a" } }));
  assert.throws(() => normalizeGrokBilling({ config: { isUnifiedBillingUser: true } }));
});

test("Antigravity reads the tab-separated limits its own usage command prints", () => {
  const output = [
    "Gemini Models\tWeekly Limit Remaining\t88%\t2030-01-06T00:00:00Z",
    "Gemini Models\tFive Hour Limit Remaining\t99.5%\t2030-01-01T05:00:00Z",
    "Claude and GPT models\tWeekly Limit Remaining\t100%\t",
    "A New Group\tWeekly Limit Remaining\t40%\t2030-01-07T00:00:00Z",
    "Gemini Models\tDaily Limit Remaining\t10%\t",
    "a line that is not a limit",
  ].join("\n");
  const usage = normalizeAntigravityUsage(output, "2030-01-01T00:00:00.000Z");
  assert.equal(usage.state, "ready");
  assert.equal(usage.updatedAt, "2030-01-01T00:00:00.000Z");
  // 5-hour limits first, then weekly ones with the tightest last (the headline).
  assert.deepEqual(usage.windows.map(({ id, usedPercent, resetsAt }) => [id, usedPercent, resetsAt]), [
    ["gemini_5h", 0.5, "2030-01-01T05:00:00.000Z"],
    ["3p_weekly", 0, null],
    ["gemini_weekly", 12, "2030-01-06T00:00:00.000Z"],
    ["a_new_group_weekly", 60, "2030-01-07T00:00:00.000Z"],
  ]);
  assert.equal(usage.windows[1].label, "Claude and GPT models · Weekly");
  assert.match(usage.message, /no active reset/);
  assert.throws(() => normalizeAntigravityUsage("Sign in required\n"));
});

test("Codex prefers the CLI's own rate-limit answer and falls back to the stored sign-in", async () => {
  const dir = await mkdtemp(join(tmpdir(), "usage-hub-codex-cli-"));
  const fake = join(dir, "codex");
  // A stand-in for `codex app-server`: answers initialize, then the rate limits.
  await writeFile(fake, `#!${process.execPath}
const reply = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") reply({ id: m.id, result: { userAgent: "sample" } });
  if (m.method === "account/rateLimits/read") reply({ id: m.id, result: { rateLimits: {
    planType: "pro",
    primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1893460000 },
    secondary: { usedPercent: 82, windowDurationMins: 10080, resetsAt: 1893974400 },
    credits: { hasCredits: true, unlimited: false, balance: "120.5" },
  } } });
});
`);
  await chmod(fake, 0o755);
  const env = { CODEX_HOME: dir, USAGE_HUB_CODEX_LOG_ESTIMATE: "off", PATH: process.env.PATH };

  const viaCli = await collectCodexUsage({ ...env, USAGE_HUB_CODEX_BIN: fake });
  assert.equal(viaCli.state, "ready");
  assert.equal(viaCli.source, "Codex CLI");
  assert.equal(viaCli.plan, "Pro");
  assert.deepEqual(viaCli.windows.map(({ id, usedPercent, resetsAt }) => [id, usedPercent, resetsAt]), [
    ["five_hour", 12, new Date(1893460000 * 1000).toISOString()],
    ["weekly", 82, new Date(1893974400 * 1000).toISOString()],
  ]);
  assert.deepEqual(viaCli.balance, { label: "Available credits", value: 120.5, unit: "credits" });

  // An executable that cannot answer must not take the card down with it:
  // the stored sign-in route still reports its own, accurate state.
  const fallback = await collectCodexUsage({ ...env, USAGE_HUB_CODEX_BIN: join(dir, "missing") });
  assert.equal(fallback.source, "Local Codex OAuth");
  assert.equal(fallback.state, "auth_error");
});

test("Codex leaves out what the CLI did not report instead of showing zero", () => {
  const read = (rateLimits) => normalizeCodexUsage(usagePayloadFromRateLimits({ rateLimits }));
  const week = { windowDurationMins: 10080, resetsAt: 1893974400 };
  const silent = read({ planType: "plus", primary: { ...week, usedPercent: null } });
  assert.equal(silent.balance, null);
  assert.deepEqual(silent.windows.map(({ usedPercent }) => usedPercent), [null]);
  // A reported zero is a reading.
  const spent = read({ primary: { ...week, usedPercent: 0 }, credits: { balance: "0" } });
  assert.equal(spent.balance.value, 0);
  assert.equal(spent.windows[0].usedPercent, 0);
});

test("a hosted dashboard that stops halfway through its answer does not hold up the refresh", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "usage-hub-view-code-"));
  const viewCode = join(home, "view-code");
  await writeFile(viewCode, "synthetic-code");
  t.mock.method(console, "warn", () => {});
  // The limit itself, without waiting the full fifteen seconds for it.
  t.mock.method(AbortSignal, "timeout", () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("too slow")), 50);
    return controller.signal;
  });
  const mock = mockFetch((url, { signal }) => String(url).endsWith("/api/session")
    ? new Response("{}", { headers: { "Set-Cookie": "viewer=1; Path=/" } })
    : new Response(new ReadableStream({
      start(body) {
        body.enqueue(new TextEncoder().encode('{"providers":['));
        signal.addEventListener("abort", () => body.error(signal.reason));
      },
    })));
  let deadline;
  try {
    const answer = collectRemoteSnapshotProviders({ USAGE_HUB_CLOUD_URL: "https://dashboard.example/", USAGE_HUB_VIEW_CODE_FILE: viewCode });
    const late = new Promise((resolve) => { deadline = setTimeout(resolve, 2_000, "still waiting"); });
    assert.deepEqual(await Promise.race([answer, late]), []);
  } finally {
    clearTimeout(deadline);
    mock.restore();
  }
});

test("github copilot adapter sends a real published GitHub API version", async () => {
  const mock = mockFetch(() => jsonResponse(200, { usageItems: [] }));
  try {
    const result = await collectGitHubCopilotUsage({
      GITHUB_COPILOT_TOKEN: "synthetic-token",
      GITHUB_COPILOT_USERNAME: "octocat",
    });
    assert.equal(result.state, "ready");
    assert.equal(mock.calls.length, 1);
    const headers = mock.calls[0].options.headers;
    assert.equal(headers["X-GitHub-Api-Version"], "2022-11-28");
    assert.match(
      headers["User-Agent"],
      /^AI-Usage-Dashboard\/\d+\.\d+\.\d+$/,
    );
  } finally {
    mock.restore();
  }
});

test("openai usage totals do not double-count the audio token subsets", async () => {
  const payload = {
    data: [
      {
        results: [
          {
            model: "gpt-example",
            input_tokens: 1_000,
            output_tokens: 200,
            input_audio_tokens: 50,
            output_audio_tokens: 25,
            num_model_requests: 3,
          },
        ],
      },
    ],
  };
  const mock = mockFetch(() => jsonResponse(200, payload));
  try {
    const result = await collectOpenAIAdminUsage({
      OPENAI_ADMIN_KEY: "synthetic-admin-key",
    });
    assert.equal(result.state, "ready");
    assert.equal(result.tokenUsage.totalTokens, 1_200);
    assert.equal(result.tokenUsage.inputTokens, 1_000);
    assert.equal(result.tokenUsage.outputTokens, 200);
    assert.equal(result.tokenUsage.periodId, "rolling_7d");
    assert.equal(result.tokenUsage.scope, "account");
    assert.equal(result.tokenUsage.models[0].estimatedTokens, 1_200);
    assert.equal(result.tokenUsage.models[0].inputTokens, 1_000);
    assert.equal(result.tokenUsage.models[0].outputTokens, 200);
  } finally {
    mock.restore();
  }
});

test("kimi adapter skips unrecognized time units without failing the provider", async () => {
  const payload = {
    usage: { limit: "100", used: "10", remaining: "90" },
    limits: [
      {
        window: { duration: 5, timeUnit: "TIME_UNIT_FORTNIGHT" },
        detail: { limit: "100", used: "1", remaining: "99" },
      },
      {
        window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
        detail: { limit: "100", used: "2", remaining: "98" },
      },
    ],
  };
  const mock = mockFetch(() => jsonResponse(200, payload));
  try {
    const result = await collectKimiUsage({
      KIMI_CODE_API_KEY: "synthetic-key",
      KIMI_CODE_HOME: "/nonexistent-kimi-home",
    });
    assert.equal(result.state, "ready");
    assert.deepEqual(
      result.windows.map((window) => window.id),
      ["five_hour", "weekly"],
    );
  } finally {
    mock.restore();
  }
});

test("kimi adapter does not misread millisecond windows as seconds", async () => {
  const payload = {
    limits: [
      {
        // A substring match on "SECOND" used to read this as 18,000 seconds
        // (a 5-hour window) instead of 18 seconds.
        window: { duration: 18_000, timeUnit: "TIME_UNIT_MILLISECOND" },
        detail: { limit: "100", used: "1", remaining: "99" },
      },
      {
        window: { duration: 7, timeUnit: "TIME_UNIT_DAY" },
        detail: { limit: "100", used: "2", remaining: "98" },
      },
    ],
  };
  const mock = mockFetch(() => jsonResponse(200, payload));
  try {
    const result = await collectKimiUsage({
      KIMI_CODE_API_KEY: "synthetic-key",
      KIMI_CODE_HOME: "/nonexistent-kimi-home",
    });
    assert.equal(result.state, "ready");
    assert.deepEqual(
      result.windows.map((window) => window.id),
      ["weekly"],
    );
  } finally {
    mock.restore();
  }
});

test("openai adapter follows usage pagination and aggregates every bucket", async () => {
  const pages = [
    {
      data: [
        {
          results: [
            {
              model: "gpt-example",
              input_tokens: 1_000,
              output_tokens: 200,
              num_model_requests: 3,
            },
          ],
        },
      ],
      has_more: true,
      next_page: "cursor-page-2",
    },
    {
      data: [
        {
          results: [
            {
              model: "gpt-example",
              input_tokens: 400,
              output_tokens: 100,
              num_model_requests: 2,
            },
          ],
        },
      ],
      has_more: false,
    },
  ];
  let call = 0;
  const mock = mockFetch(() => jsonResponse(200, pages[call++]));
  try {
    const result = await collectOpenAIAdminUsage({
      OPENAI_ADMIN_KEY: "synthetic-admin-key",
    });
    assert.equal(result.state, "ready");
    assert.equal(mock.calls.length, 2);
    const firstUrl = new URL(mock.calls[0].url);
    assert.equal(firstUrl.searchParams.get("limit"), "31");
    assert.equal(firstUrl.searchParams.get("page"), null);
    const secondUrl = new URL(mock.calls[1].url);
    assert.equal(secondUrl.searchParams.get("page"), "cursor-page-2");
    assert.equal(result.tokenUsage.totalTokens, 1_700);
    assert.equal(result.tokenUsage.requestCount, 5);
  } finally {
    mock.restore();
  }
});

test("openai adapter stops following pagination after a hard page cap", async () => {
  const mock = mockFetch(() =>
    jsonResponse(200, {
      data: [
        {
          results: [
            {
              model: "gpt-example",
              input_tokens: 10,
              output_tokens: 5,
              num_model_requests: 1,
            },
          ],
        },
      ],
      has_more: true,
      next_page: "cursor-again",
    }),
  );
  try {
    const result = await collectOpenAIAdminUsage({
      OPENAI_ADMIN_KEY: "synthetic-admin-key",
    });
    assert.equal(result.state, "ready");
    assert.equal(mock.calls.length, 5);
    assert.equal(result.tokenUsage.totalTokens, 75);
  } finally {
    mock.restore();
  }
});

test("providers report needs_configuration when their keys are absent", async () => {
  const mock = mockFetch(() => {
    throw new Error("no network call expected for unconfigured providers");
  });
  try {
    const results = await Promise.all([
      collectDeepSeekBalance({}),
      collectOpenRouterUsage({}),
      collectOpenAIAdminUsage({}),
      collectGitHubCopilotUsage({}),
    ]);
    for (const result of results) {
      assert.equal(result.state, "needs_configuration");
      assert.equal(result.tokenUsage, null);
    }
    assert.equal(mock.calls.length, 0);
  } finally {
    mock.restore();
  }
});

test("CLI sources report needs_configuration until an executable is chosen", async () => {
  for (const [collect, key, message] of [
    [collectAntigravityUsage, "USAGE_HUB_AGY_BIN", "Antigravity is not configured."],
    [collectGrokUsage, "USAGE_HUB_GROK_BIN", "Grok Build is not configured."],
  ]) {
    for (const env of [{}, { [key]: "  " }]) {
      const result = await collect(env);
      assert.equal(result.state, "needs_configuration");
      assert.equal(result.message, message);
      assert.equal(result.retryable, false);
    }
  }
});

test("kimi adapter returns auth_error instead of throwing on HTTP 401", async () => {
  const mock = mockFetch(() => jsonResponse(401, { error: "unauthorized" }));
  try {
    const result = await collectKimiUsage({
      KIMI_CODE_API_KEY: "synthetic-key",
      KIMI_CODE_HOME: "/nonexistent-kimi-home",
    });
    assert.equal(result.state, "auth_error");
    assert.equal(result.tokenUsage, null);
  } finally {
    mock.restore();
  }
});

test("openai adapter returns auth_error instead of throwing on HTTP 401", async () => {
  const mock = mockFetch(() => jsonResponse(401, { error: "unauthorized" }));
  try {
    const result = await collectOpenAIAdminUsage({
      OPENAI_ADMIN_KEY: "synthetic-admin-key",
    });
    assert.equal(result.state, "auth_error");
    assert.deepEqual(result.tokenEstimates, []);
  } finally {
    mock.restore();
  }
});
