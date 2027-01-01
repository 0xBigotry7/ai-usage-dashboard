import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { collectAntigravityUsage, normalizeAntigravityUsage } from "../collector/providers/antigravity.mjs";
import { cloudChannel } from "../collector/cloud-channel.mjs";
import { readCodexRateLimits, usagePayloadFromRateLimits } from "../collector/codex-app-server.mjs";
import { collectCodexUsage, normalizeCodexUsage } from "../collector/providers/codex.mjs";
import { createRemoteSnapshotReader } from "../collector/providers/remote-snapshot.mjs";
import { collectDeepSeekBalance, normalizeDeepSeekBalance } from "../collector/providers/deepseek.mjs";
import { collectGitHubCopilotUsage, normalizeGitHubCopilotUsage } from "../collector/providers/github-copilot.mjs";
import { collectGrokUsage, normalizeGrokBilling } from "../collector/providers/grok.mjs";
import { collectKimiUsage } from "../collector/providers/kimi.mjs";
import { collectOpenAIAdminUsage, normalizeOpenAIAdminUsage } from "../collector/providers/openai-api.mjs";
import { collectOpenCodeGoUsage } from "../collector/providers/opencode-go.mjs";
import { collectOpenRouterUsage, normalizeOpenRouterUsage } from "../collector/providers/openrouter.mjs";
import { createProviderRefreshCoordinator, parseRetryAfterMs } from "../collector/provider-refresh.mjs";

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

test("a tool that does not answer is stopped for good, with what it started", { skip: process.platform === "win32" }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "usage-hub-stuck-tool-"));
  const tool = join(dir, "codex");
  // A wrapper script, as installers leave them: it ignores the polite signal,
  // and the program that does the work is a process of its own.
  await writeFile(tool, `#!/bin/sh
[ "$1" = "--version" ] && exit 0
trap '' TERM
sleep 30 &
echo "$$ $!" > "${dir}/pids"
wait
`, { mode: 0o755 });
  // macOS checks a script it has not seen before, which can take longer than
  // the time limit below. Run it once so that this is over.
  execFileSync(tool, ["--version"]);
  await assert.rejects(readCodexRateLimits(tool, { PATH: process.env.PATH }, 1_500), /timed out/);

  const pids = (await readFile(join(dir, "pids"), "utf8")).trim().split(" ").map(Number);
  assert.equal(pids.length, 2);
  const running = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  // The kill is sent at the time limit; the processes are gone a moment later.
  for (let waited = 0; pids.some(running) && waited < 2_000; waited += 50) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.deepEqual(pids.filter(running), []);
});

test("Antigravity asks for a sign-in only when its tool does", async () => {
  const dir = await mkdtemp(join(tmpdir(), "usage-hub-agy-"));
  const tool = join(dir, "agy");
  const reading = async (script) => {
    await writeFile(tool, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    return collectAntigravityUsage({ USAGE_HUB_AGY_BIN: tool, PATH: process.env.PATH, HOME: dir });
  };
  for (const script of [
    "echo 'Error: not signed in' >&2; exit 1",
    "echo 'Please sign in to continue: run agy to finish onboarding.' >&2; exit 1",
    // The prompt can come with exit code 0, in place of the limits.
    "echo 'Login required. Open agy to continue.'",
  ]) {
    const result = await reading(script);
    assert.equal(result.state, "auth_error", script);
    assert.equal(result.retryable, false);
  }
  // These hold "auth", "signed" and "login" too, and are no sign-in matter.
  for (const [script, said] of [
    ["echo 'tls: failed to verify certificate: x509: certificate signed by unknown authority' >&2; exit 1", /agy usage failed: tls: .*unknown authority/],
    ["echo 'failed to load author metadata' >&2; exit 1", /^agy usage failed: failed to load author metadata$/],
    ["echo 'open oauth_creds.json: permission denied' >&2; exit 1", /permission denied/],
    ["echo 'No limits to show'", /^agy usage did not report any quota limits\.$/],
  ]) {
    const result = await reading(script);
    assert.equal(result.state, "error", script);
    assert.match(result.message, said);
  }
});

test("Grok Build signed out asks for a sign-in instead of retrying as a connection error", async () => {
  const dir = await mkdtemp(join(tmpdir(), "usage-hub-grok-"));
  const tool = join(dir, "grok");
  const signedOut = async (script) => {
    await writeFile(tool, script, { mode: 0o755 });
    return collectGrokUsage({ USAGE_HUB_GROK_BIN: tool, PATH: process.env.PATH });
  };
  // The two ways the tool has of saying it: in its reply, and on its way out.
  for (const script of [
    `#!${process.execPath}
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id } = JSON.parse(line);
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: "Not logged in. Run grok login" } }) + "\\n");
});
`,
    "#!/bin/sh\necho 'Error: Not logged in. Run grok login' >&2\nexit 1\n",
  ]) {
    const result = await signedOut(script);
    assert.equal(result.state, "auth_error");
    assert.equal(result.retryable, false);
    assert.match(result.message, /grok login/);
  }
  // Any other way of failing is still a fault that may pass.
  const crashed = await signedOut("#!/bin/sh\necho 'panic: out of memory' >&2\nexit 1\n");
  assert.equal(crashed.state, "error");
  assert.equal(crashed.retryable, true);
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

  // A missing executable and no auth.json do not prove a keychain logout.
  const fallback = await collectCodexUsage({ ...env, USAGE_HUB_CODEX_BIN: join(dir, "missing") });
  assert.equal(fallback.source, "Local Codex OAuth");
  assert.equal(fallback.state, "needs_configuration");
  assert.doesNotMatch(fallback.message, /sign in again|codex login/i);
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

test("a hosted dashboard that keeps failing is asked less often, said once, and tried at once on a manual refresh", async () => {
  let clock = Date.parse("2031-05-30T08:00:00.000Z");
  let attempts = 0;
  let failure = Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
  const warnings = [];
  const channel = cloudChannel("Cloud sync", async () => {
    attempts += 1;
    if (failure) throw failure;
  }, { now: () => clock, warn: (line) => warnings.push(line) });
  const minutes = (count) => { clock += count * 60_000; };

  await channel.run();
  assert.equal(channel.status.error, "no answer within 15 seconds");
  assert.equal(channel.status.okAt, null);
  // The rounds go on every minute; the hosted dashboard is left alone.
  minutes(1);
  await channel.run();
  assert.equal(attempts, 1);
  minutes(1);
  await channel.run();
  assert.equal(attempts, 2);
  // The same reason again is not a second line in the log.
  assert.deepEqual(warnings, ["Cloud sync failed: no answer within 15 seconds"]);

  // The wait has grown to four minutes. The user corrects the token and
  // presses Refresh: that is not made to sit the wait out.
  failure = new Error("Cloud sync returned HTTP 401");
  minutes(1);
  await channel.run({ force: true });
  assert.equal(attempts, 3);
  assert.equal(warnings.length, 2);
  failure = null;
  await channel.run({ force: true });
  assert.deepEqual(channel.status, { okAt: new Date(clock).toISOString(), error: null });
  // Mended: the next round uploads as usual.
  minutes(1);
  await channel.run();
  assert.equal(attempts, 5);
});

test("an upload still under way is not started a second time", async () => {
  let attempts = 0;
  let finish;
  const channel = cloudChannel("Cloud sync", (snapshot) => {
    attempts += 1;
    return new Promise((resolve) => { finish = () => resolve(snapshot); });
  });
  const first = channel.run({}, "snapshot");
  await channel.run({ force: true }, "snapshot");
  finish();
  await first;
  assert.equal(attempts, 1);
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
    const answer = createRemoteSnapshotReader().run({ USAGE_HUB_CLOUD_URL: "https://dashboard.example/", USAGE_HUB_VIEW_CODE_FILE: viewCode });
    const late = new Promise((resolve) => { deadline = setTimeout(resolve, 2_000, "still waiting"); });
    const { providers, error } = await Promise.race([answer, late]);
    assert.deepEqual(providers, []);
    // The caller is told, so that it can say the hosted copy was not read.
    assert.match(error.message, /too slow/);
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

test("an answer that is not the usage document is an error, not a healthy source with nothing in it", async () => {
  const sources = [
    [collectKimiUsage, { KIMI_CODE_API_KEY: "synthetic-key" }],
    [collectDeepSeekBalance, { DEEPSEEK_API_KEY: "synthetic-key" }],
    [collectOpenRouterUsage, { OPENROUTER_API_KEY: "synthetic-key" }],
    [collectOpenAIAdminUsage, { OPENAI_ADMIN_KEY: "synthetic-key" }],
    [collectGitHubCopilotUsage, { GITHUB_COPILOT_TOKEN: "synthetic-token", GITHUB_COPILOT_USERNAME: "octocat" }],
    [collectOpenCodeGoUsage, { OPENCODE_GO_API_KEY: "synthetic-key" }],
  ];
  // All sent with HTTP 200: nothing, a list, a word, and an error in an
  // envelope, which is how some vendors turn a bad key down.
  for (const answer of [{}, [], "ok", { code: 401, message: "invalid api key", data: null }]) {
    const mock = mockFetch(() => jsonResponse(200, answer));
    try {
      for (const [collect, env] of sources) {
        const result = await collect(env);
        assert.equal(result.state, "error", `${result.id} given ${JSON.stringify(answer)}`);
        assert.match(result.message, /unexpected answer/);
      }
    } finally {
      mock.restore();
    }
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

test("a path that is no program is a setting to correct, named by its variable", { skip: process.platform === "win32" }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "usage-hub-no-tool-"));
  const plainFile = join(dir, "not-executable");
  await writeFile(plainFile, "#!/bin/sh\n", { mode: 0o644 });
  for (const [collect, variable] of [
    [collectGrokUsage, "USAGE_HUB_GROK_BIN"],
    [collectAntigravityUsage, "USAGE_HUB_AGY_BIN"],
  ]) {
    for (const path of [join(dir, "missing"), dir, plainFile]) {
      const result = await collect({ [variable]: path, PATH: process.env.PATH });
      assert.equal(result.state, "needs_configuration", path);
      assert.equal(result.message, `${variable} does not point to a program that can be run.`);
      assert.equal(result.retryable, false);
    }
  }
});

test("a 403 that is not the vendor's own answer is a block to wait out, not a rejected key", async () => {
  const env = { DEEPSEEK_API_KEY: "synthetic-key" };
  let mock = mockFetch(() => new Response("<html><title>Just a moment...</title></html>", { status: 403 }));
  try {
    const blocked = await collectDeepSeekBalance(env);
    assert.equal(blocked.state, "error");
    assert.equal(blocked.retryable, true);
    assert.equal(blocked.message, "Access blocked (HTTP 403)");
  } finally {
    mock.restore();
  }
  mock = mockFetch(() => jsonResponse(403, { error: { message: "key disabled" } }));
  try {
    const refused = await collectDeepSeekBalance(env);
    assert.equal(refused.state, "auth_error");
    assert.equal(refused.retryable, false);
  } finally {
    mock.restore();
  }
});

test("Kimi asks the usage endpoint whichever part of its address is configured, and refuses one it cannot use", async () => {
  const mock = mockFetch(() => jsonResponse(200, { usage: { limit: 100, used: 10 } }));
  const env = { KIMI_CODE_API_KEY: "synthetic-key", KIMI_CODE_HOME: "/nonexistent-kimi-home" };
  try {
    for (const base of [
      "https://proxy.example/kimi",
      "https://proxy.example/kimi/",
      "https://proxy.example/kimi/coding",
      "https://proxy.example/kimi/coding/v1/",
      "https://proxy.example/kimi/coding/v1/usages",
    ]) {
      assert.equal((await collectKimiUsage({ ...env, KIMI_CODE_BASE_URL: base })).state, "ready", base);
      assert.equal(mock.calls.at(-1).url, "https://proxy.example/kimi/coding/v1/usages", base);
    }
    const asked = mock.calls.length;
    for (const base of ["https://proxy.example/kimi?x=1", "http://proxy.example", "proxy.example", "https://user:secret@proxy.example"]) {
      const result = await collectKimiUsage({ ...env, KIMI_CODE_BASE_URL: base });
      assert.equal(result.state, "needs_configuration", base);
      assert.match(result.message, /^KIMI_CODE_BASE_URL must be an HTTPS address/);
      assert.equal(result.retryable, false);
    }
    assert.equal(mock.calls.length, asked);
  } finally {
    mock.restore();
  }
});

test("a list that arrives as something else is an unexpected answer, not a JavaScript error on the card", async () => {
  for (const [collect, env, answer] of [
    [collectKimiUsage, { KIMI_CODE_API_KEY: "synthetic-key" }, { usage: { limit: 100, used: 10 }, limits: { window: {} } }],
    [collectOpenAIAdminUsage, { OPENAI_ADMIN_KEY: "synthetic-key" }, { data: [{ results: { model: "gpt" } }] }],
  ]) {
    const mock = mockFetch(() => jsonResponse(200, answer));
    try {
      const result = await collect(env);
      assert.equal(result.state, "error", result.id);
      assert.match(result.message, /unexpected answer/);
    } finally {
      mock.restore();
    }
  }
  // An entry that is nothing is passed over; the rest of the answer stands.
  const mock = mockFetch(() => jsonResponse(200, { usage: { limit: 100, used: 10 }, limits: [null] }));
  try {
    assert.equal((await collectKimiUsage({ KIMI_CODE_API_KEY: "synthetic-key" })).state, "ready");
  } finally {
    mock.restore();
  }
});

test("Antigravity reads a coloured table, and reports a line it cannot read once", (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const table = [
    "\x1b[1mGemini Models\x1b[0m\tWeekly Limit Remaining\t\x1b[32m60%\x1b[0m\t2026-12-23T04:40:00Z",
    "Gemini Models\tFive Hour Limit Remaining\t100%\t",
    "Gemini Models\tDaily Allowance\t73 %\t",
  ].join("\n");
  const { windows, message } = normalizeAntigravityUsage(table);
  assert.deepEqual(windows.map(({ id, usedPercent }) => [id, usedPercent]), [["gemini_5h", 0], ["gemini_weekly", 40]]);
  assert.equal(message, "Fully available windows can have no active reset yet.");
  normalizeAntigravityUsage(table);
  assert.equal(warn.mock.callCount(), 1);
  assert.match(warn.mock.calls[0].arguments[0], /not understood: Gemini Models\tDaily Allowance/);

  // A used window whose reset could not be read is not "fully available".
  assert.equal(normalizeAntigravityUsage("Gemini Models\tWeekly Limit Remaining\t5%\tsoon").message, null);
});

test("a hosted dashboard's session is not sent to another address, nor its cards shown for it", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "usage-hub-view-code-"));
  const viewCode = join(home, "view-code");
  await writeFile(viewCode, "synthetic-code");
  t.mock.method(console, "warn", () => {});
  const down = new Set();
  const mock = mockFetch((url) => {
    const { origin, pathname } = new URL(url);
    if (down.has(origin)) throw new Error("unreachable");
    return pathname === "/api/session"
      ? new Response("{}", { headers: { "Set-Cookie": `viewer=${origin}; Path=/` } })
      : jsonResponse(200, { providers: [{ id: "codex", name: "Codex", state: "ready" }] });
  });
  const reader = createRemoteSnapshotReader();
  const read = (origin) => reader.run({ USAGE_HUB_CLOUD_URL: origin, USAGE_HUB_VIEW_CODE_FILE: viewCode }, { force: true });
  try {
    assert.equal((await read("https://first.example")).providers.length, 1);
    down.add("https://second.example");
    // Nothing is known of the second dashboard: the first one's cards are not its last good data.
    assert.deepEqual((await read("https://second.example")).providers, []);
    down.clear();
    await read("https://second.example");
    const sent = mock.calls.filter(({ url }) => url === "https://second.example/api/usage").map(({ options }) => options.headers.Cookie);
    assert.deepEqual(sent, ["viewer=https://second.example"]);
  } finally {
    mock.restore();
  }
});

test("HTTP providers never follow redirects with auth headers and enforce response size limits", async () => {
  const providers = [
    [collectKimiUsage, { KIMI_CODE_API_KEY: "synthetic-key", KIMI_CODE_HOME: "/nonexistent-kimi-home" }],
    [collectDeepSeekBalance, { DEEPSEEK_API_KEY: "synthetic-key" }],
    [collectOpenRouterUsage, { OPENROUTER_API_KEY: "synthetic-key" }],
    [collectOpenAIAdminUsage, { OPENAI_ADMIN_KEY: "synthetic-key" }],
    [collectGitHubCopilotUsage, { GITHUB_COPILOT_TOKEN: "synthetic-token", GITHUB_COPILOT_USERNAME: "octocat" }],
    [collectOpenCodeGoUsage, { OPENCODE_GO_API_KEY: "synthetic-key" }],
  ];
  const redirectMock = mockFetch(() =>
    new Response("moved", { status: 302, headers: { Location: "https://attacker.example/leak" } }),
  );
  try {
    for (const [collect, env] of providers) {
      const result = await collect(env);
      assert.equal(result.state, "error", result.id);
      assert.equal(result.retryable, false, result.id);
      assert.match(result.message, /redirect.*302/i, result.id);
      assert.doesNotMatch(result.message, /attacker\.example/, result.id);
    }
    for (const call of redirectMock.calls) {
      assert.equal(call.options.redirect, "manual", call.url);
    }
  } finally {
    redirectMock.restore();
  }

  // Declared Content-Length and streamed responses above the byte cap are rejected cleanly.
  for (const responseFactory of [
    () => new Response("{}", { status: 200, headers: { "Content-Length": String(5 * 1024 * 1024) } }),
    () => new Response(new ReadableStream({
      start(controller) {
        const chunk = new Uint8Array(256 * 1024).fill(0x61);
        for (let i = 0; i < 6; i += 1) controller.enqueue(chunk);
        controller.close();
      },
    }), { status: 200 }),
  ]) {
    const sizeMock = mockFetch(responseFactory);
    try {
      const result = await collectDeepSeekBalance({ DEEPSEEK_API_KEY: "synthetic-key" });
      assert.equal(result.state, "error");
      assert.match(result.message, /size limit/);
    } finally {
      sizeMock.restore();
    }
  }
});

test("API providers reject keys with invalid header characters and invalid GitHub usernames before calling the network", async () => {
  const mock = mockFetch(() => {
    throw new Error("network must not be called for malformed settings");
  });
  try {
    for (const [collect, env] of [
      [collectDeepSeekBalance, { DEEPSEEK_API_KEY: "sk-bad\nkey" }],
      [collectOpenRouterUsage, { OPENROUTER_API_KEY: "sk-bad key" }],
      [collectOpenAIAdminUsage, { OPENAI_ADMIN_KEY: "sk-bad\u200bkey" }],
      [collectKimiUsage, { KIMI_CODE_API_KEY: "sk-bad\rkey" }],
      [collectGitHubCopilotUsage, { GITHUB_COPILOT_TOKEN: "ghp_bad\nkey", GITHUB_COPILOT_USERNAME: "octocat" }],
      [collectGitHubCopilotUsage, { GITHUB_COPILOT_TOKEN: "synthetic-token", GITHUB_COPILOT_USERNAME: ".." }],
      [collectGitHubCopilotUsage, { GITHUB_COPILOT_TOKEN: "synthetic-token", GITHUB_COPILOT_USERNAME: "@octocat" }],
      [collectGitHubCopilotUsage, { GITHUB_COPILOT_TOKEN: "synthetic-token", GITHUB_COPILOT_USERNAME: "alice@example.com" }],
    ]) {
      const result = await collect(env);
      assert.equal(result.state, "needs_configuration", result.id);
      assert.equal(result.retryable, false, result.id);
      assert.doesNotMatch(result.message, /sk-bad|ghp_bad/);
    }
    assert.equal(mock.calls.length, 0);
  } finally {
    mock.restore();
  }
});

test("429 Retry-After extends backoff without shortening it and stays out of snapshot JSON", async () => {
  const now = Date.parse("2031-06-01T00:00:00.000Z");
  assert.equal(parseRetryAfterMs("300", now), 300_000);
  assert.equal(parseRetryAfterMs("999999", now), 60 * 60_000);
  assert.equal(parseRetryAfterMs(new Date(now + 180_000).toUTCString(), now), 180_000);
  assert.equal(parseRetryAfterMs("not-a-date", now), null);

  let clock = now;
  const mock = mockFetch(() => new Response("{}", { status: 429, headers: { "Retry-After": "600" } }));
  try {
    const coordinator = createProviderRefreshCoordinator({ now: () => clock });
    const adapter = { id: "deepseek", name: "DeepSeek API", collect: collectDeepSeekBalance };
    const [first] = await coordinator.collect([adapter], { DEEPSEEK_API_KEY: "synthetic-key" });
    assert.equal(first.state, "error");
    assert.equal(mock.calls.length, 1);
    assert.ok(!JSON.stringify(first).includes("retryAfter"));
    // Standard first backoff is 2 minutes; Retry-After: 600 holds it until 10 minutes.
    clock += 5 * 60_000;
    await coordinator.collect([adapter], { DEEPSEEK_API_KEY: "synthetic-key" });
    assert.equal(mock.calls.length, 1);
    clock += 6 * 60_000;
    await coordinator.collect([adapter], { DEEPSEEK_API_KEY: "synthetic-key" });
    assert.equal(mock.calls.length, 2);
  } finally {
    mock.restore();
  }
});

test("normalizer edge guards: Copilot float rounding & reset date, OpenRouter boundary, DeepSeek currency, OpenAI data guard, Grok card shape", () => {
  const copilot = normalizeGitHubCopilotUsage(
    {
      usageItems: [
        { product: "Copilot AI Credits", model: "gpt", grossQuantity: 0.1 },
        { product: "Copilot AI Credits", model: "gpt", grossQuantity: 0.2 },
        { product: "Copilot AI Credits", model: "gpt", grossQuantity: -5 },
      ],
    },
    { updatedAt: "2030-01-31T23:59:59.000Z", monthlyLimit: -10 },
  );
  assert.equal(copilot.balance.value, 0.3);
  assert.equal(copilot.windows[0].used, 0.3);
  assert.equal(copilot.windows[0].limit, null);
  assert.equal(copilot.windows[0].resetsAt, "2030-02-01T00:00:00.000Z");

  const router = normalizeOpenRouterUsage(
    { data: { limit: 100, limit_reset: "monthly", usage_monthly: 10 } },
    "2030-01-31T23:59:59.000Z",
  );
  assert.equal(router.windows[0].resetsAt, "2030-02-01T00:00:00.000Z");
  assert.equal(normalizeOpenRouterUsage({ data: { limit: -5, usage_monthly: 2 } }).windows[0].limit, null);

  const ds = normalizeDeepSeekBalance({
    balance_infos: [
      { currency: "bad 123", total_balance: "99" },
      { currency: " usd ", total_balance: "4.5" },
    ],
  });
  assert.deepEqual([ds.balance.unit, ds.balance.value], ["USD", 4.5]);

  assert.throws(() => normalizeOpenAIAdminUsage({}));

  // Grok ready card never leaks authMessage and parses string prepaid cents.
  const grok = normalizeGrokBilling({
    subscription_tier: "  ",
    config: {
      creditUsagePercent: 15,
      prepaidBalance: { val: "-1250" },
      currentPeriod: {
        type: "USAGE_PERIOD_TYPE_WEEKLY",
        start: "2030-01-01T00:00:00Z",
        end: "2030-01-08T00:00:00Z",
      },
    },
  });
  assert.equal("authMessage" in grok, false);
  assert.equal(grok.plan, null);
  assert.deepEqual(grok.balance, { label: "Prepaid credits", value: 12.5, unit: "USD" });
});

test("CLI adapters strip OSC/CSI ANSI escapes, redact credentials/paths in errors, and stop runaway stdout", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "usage-hub-cli-torture-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // Antigravity: OSC hyperlink + CSI cursor hide + colored NOT_SIGNED_IN + secret redaction.
  const agyTable = "\x1b[?25l\x1b]8;;https://example.com\x07Gemini Models\x1b]8;;\x07\tWeekly Limit Remaining\t80%\t2030-01-06T00:00:00Z\nGemini Models\tWeekly Limit Remaining\t70%\t2030-01-06T00:00:00Z\n";
  const agyParsed = normalizeAntigravityUsage(agyTable);
  assert.equal(agyParsed.windows.length, 1);
  assert.equal(agyParsed.windows[0].usedPercent, 30);

  const agy = join(dir, "agy");
  await writeFile(agy, "#!/bin/sh\nprintf '\\033[31mNot\\033[0m signed in as bob@example.com\\n' >&2\nexit 1\n", { mode: 0o755 });
  const agySignedOut = await collectAntigravityUsage({ USAGE_HUB_AGY_BIN: agy, PATH: process.env.PATH, HOME: dir });
  assert.equal(agySignedOut.state, "auth_error");

  await writeFile(agy, "#!/bin/sh\nprintf '\\033[31mfatal: Bearer secretToken123456789 at /Users/bob/file\\033[0m\\n' >&2\nexit 1\n", { mode: 0o755 });
  const agyErr = await collectAntigravityUsage({ USAGE_HUB_AGY_BIN: agy, PATH: process.env.PATH, HOME: dir });
  assert.equal(agyErr.state, "error");
  assert.ok(!agyErr.message.includes("\x1b"));
  assert.doesNotMatch(agyErr.message, /secretToken123456789|\/Users\/bob/);

  // Grok: runaway stdout is killed and rejected cleanly.
  const grokFlood = join(dir, "grok-flood");
  await writeFile(grokFlood, `#!${process.execPath}\nprocess.stdout.write("X".repeat(2 * 1024 * 1024));\n`, { mode: 0o755 });
  const grokRes = await collectGrokUsage({ USAGE_HUB_GROK_BIN: grokFlood, PATH: process.env.PATH });
  assert.equal(grokRes.state, "error");
  assert.match(grokRes.message, /more output than expected/);

  // Codex app-server: runaway stdout is killed and stderr secrets are redacted.
  const codexErr = join(dir, "codex-err");
  await writeFile(codexErr, "#!/bin/sh\nprintf '\\033[31mfailed with sk-proj-SECRET123456789 for alice@example.com\\033[0m\\n' >&2\nexit 1\n", { mode: 0o755 });
  await assert.rejects(
    readCodexRateLimits(codexErr, { PATH: process.env.PATH }),
    (error) => {
      assert.ok(!error.message.includes("\x1b"));
      assert.doesNotMatch(error.message, /SECRET123456789|alice@example\.com/);
      assert.match(error.message, /\[credential\]/);
      return true;
    },
  );
});

test("remote snapshot refuses redirects, preserves multiple Set-Cookie headers, guards malformed/oversized payloads, and hides view-code paths", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "usage-hub-remote-torture-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const viewCode = join(home, "view-code");
  await writeFile(viewCode, "synthetic-code");
  t.mock.method(console, "warn", () => {});

  const reader = createRemoteSnapshotReader();
  const collectRemoteSnapshotProviders = (env) => reader.run(env, { force: true });
  // Missing view code file never leaks local path in error.
  const missingRes = await collectRemoteSnapshotProviders({
    USAGE_HUB_CLOUD_URL: "https://missing-vc.example",
    USAGE_HUB_VIEW_CODE_FILE: join(home, "does-not-exist"),
  });
  assert.ok(!missingRes.error.message.includes(home));

  // Query string in cloud URL is rejected.
  const queryRes = await collectRemoteSnapshotProviders({
    USAGE_HUB_CLOUD_URL: "https://query.example/?bad=1",
    USAGE_HUB_VIEW_CODE_FILE: viewCode,
  });
  assert.match(queryRes.error.message, /HTTPS origin/);

  let mode = "ok";
  const mock = mockFetch((url, options) => {
    assert.equal(options.redirect, "manual");
    const { pathname } = new URL(url);
    if (pathname === "/api/session") {
      const headers = new Headers();
      headers.append("Set-Cookie", "__cf_bm=edge123; Path=/; HttpOnly");
      headers.append("Set-Cookie", "viewer=real-session; Path=/; HttpOnly");
      return new Response("{}", { status: 200, headers });
    }
    if (mode === "redirect") {
      return new Response(null, { status: 302, headers: { Location: "https://evil.example" } });
    }
    if (mode === "empty_obj") {
      return jsonResponse(200, { error: "maintenance" });
    }
    if (mode === "html") {
      return new Response("<html>login</html>", { status: 200 });
    }
    if (mode === "oversized") {
      return new Response("{}", { status: 200, headers: { "Content-Length": String(10 * 1024 * 1024) } });
    }
    return jsonResponse(200, {
      providers: [
        { id: "__proto__", name: "Evil", state: "ready" },
        { id: "constructor", name: "Evil2", state: "ready" },
        { id: "codex", name: "Codex", state: "ready" },
      ],
    });
  });
  const env = { USAGE_HUB_CLOUD_URL: "https://multi-cookie.example", USAGE_HUB_VIEW_CODE_FILE: viewCode };
  try {
    const good = await collectRemoteSnapshotProviders(env);
    assert.equal(good.error, null);
    assert.deepEqual(good.providers.map((p) => p.id), ["codex"]);
    const usageCall = mock.calls.find(({ url }) => url.endsWith("/api/usage"));
    assert.equal(usageCall.options.headers.Cookie, "__cf_bm=edge123; viewer=real-session");

    // Redirect, malformed 200 {}, HTML 200, and oversized responses all report errors AND preserve last good cards!
    for (const nextMode of ["redirect", "empty_obj", "html", "oversized"]) {
      mode = nextMode;
      const degraded = await collectRemoteSnapshotProviders(env);
      assert.ok(degraded.error, nextMode);
      assert.deepEqual(degraded.providers.map((p) => p.id), ["codex"], nextMode);
      assert.doesNotMatch(degraded.error.message, /Unexpected token|evil\.example/);
    }
  } finally {
    mock.restore();
  }
});
