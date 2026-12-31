import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  _clearLocalTokenLogCache,
  estimateAntigravitySessionLogTokenEstimates,
  estimateKimiSessionLogTokenEstimates,
} from "../collector/local-token-logs.mjs";
import {
  collectAntigravityUsage,
  normalizeAntigravityUsage,
  withAntigravityLocalTokens,
} from "../collector/providers/antigravity.mjs";
import {
  collectKimiUsage,
  withQuotaEstimate,
} from "../collector/providers/kimi.mjs";
import { DISCOVERED } from "../collector/discovery.mjs";
import { collectLocalProviders } from "../collector/providers/index.mjs";
import { sanitizeRemoteSnapshot } from "../lib/remote-usage.ts";
import { outboundSnapshot } from "../collector/outbound-snapshot.mjs";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const WEEK_SECONDS = 604_800;

function fixedNoon() {
  const date = new Date();
  date.setHours(12, 0, 0, 0);
  return date.getTime();
}

// Minimal protobuf wire encoder matching collector/league/local-logs.mjs tests.
function encodeVarint(value) {
  let n = value;
  const bytes = [];
  while (n >= 128) {
    bytes.push((n % 128) | 128);
    n = Math.floor(n / 128);
  }
  bytes.push(n);
  return bytes;
}

function encodeProto(fields) {
  const parts = [];
  for (const [rawKey, value] of Object.entries(fields)) {
    if (value === undefined || value === null) continue;
    const key = Number(rawKey);
    if (typeof value === "number") {
      parts.push(Buffer.from([...encodeVarint(key * 8), ...encodeVarint(value)]));
    } else {
      const buf = Buffer.isBuffer(value) ? value : Buffer.from(value, "utf8");
      parts.push(Buffer.from([...encodeVarint(key * 8 + 2), ...encodeVarint(buf.length)]), buf);
    }
  }
  return Buffer.concat(parts);
}

function createAntigravityDb(dbPath, rows) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(
      "CREATE TABLE steps(step_type INTEGER, metadata BLOB); " +
      "CREATE TABLE gen_metadata(idx INTEGER, data BLOB);",
    );
    const insertStep = db.prepare("INSERT INTO steps VALUES(15, ?)");
    const insertGen = db.prepare("INSERT INTO gen_metadata VALUES(?, ?)");
    for (const row of rows) {
      if (row.stepTimeSec != null) {
        insertStep.run(
          encodeProto({
            1: encodeProto({ 1: row.stepTimeSec }),
            ...(row.responseId ? { 9: encodeProto({ 11: row.responseId }) } : {}),
            ...(row.stepIdx != null ? { 20: encodeProto({ 3: row.stepIdx }) } : {}),
          }),
        );
      }
      const usage = encodeProto({
        2: row.inputOther,
        3: row.output,
        4: row.cacheWrite,
        5: row.cacheRead,
        9: row.reasoning,
        10: row.nonReasoningOutput,
        11: row.responseId,
      });
      const chat = encodeProto({
        4: usage,
        ...(row.chatTimeSec != null ? { 9: encodeProto({ 4: encodeProto({ 1: row.chatTimeSec }) }) } : {}),
        ...(row.model != null ? { 19: row.model } : {}),
      });
      insertGen.run(row.idx, encodeProto({ 1: chat }));
    }
  } finally {
    db.close();
  }
}

async function makeTempDir(t, prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function mockFetch(handler) {
  const original = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => handler(String(url), options);
  return {
    restore() {
      globalThis.fetch = original;
    },
  };
}

test("Kimi local logs produce today, rolling_7d, and weekly_cycle layers without double-counting or leaking prompts", async (t) => {
  _clearLocalTokenLogCache();
  const home = await makeTempDir(t, "kimi-tokens-");
  const now = fixedNoon();
  const todayStart = new Date(now);
  todayStart.setHours(0, 0, 0, 0);

  const sessionA = join(home, ".kimi-code", "sessions", "secret-session-alpha");
  const sessionB = join(home, ".kimi-code", "sessions", "secret-session-beta");
  await mkdir(sessionA, { recursive: true });
  await mkdir(sessionB, { recursive: true });

  await writeFile(
    join(sessionA, "wire.jsonl"),
    [
      // Non-usage event carrying private prompt text: must never be read or leaked.
      JSON.stringify({ type: "context", prompt: "TOP_SECRET_PROMPT_ALPHA", time: now - HOUR_MS }),
      // Today, model 1: inputOther=100, cacheRead=500, cacheWrite=50, output=150 -> input=650, total=800
      JSON.stringify({
        type: "usage.record",
        time: now - 2 * HOUR_MS,
        model: "kimi-code/k3.1-pro",
        usage: { inputOther: 100, inputCacheRead: 500, inputCacheCreation: 50, output: 150 },
      }),
      // Today, model 2: inputOther=40, cacheRead=60, cacheWrite=0, output=20 -> input=100, total=120
      JSON.stringify({
        type: "usage.record",
        time: now - HOUR_MS,
        model: "kimi-k2.5",
        usage: { inputOther: 40, inputCacheRead: 60, inputCacheCreation: 0, output: 20 },
      }),
      // 15 days ago: must be ignored completely.
      JSON.stringify({
        type: "usage.record",
        time: now - 15 * DAY_MS,
        model: "kimi-code/k3.1-pro",
        usage: { inputOther: 99_999, inputCacheRead: 99_999, inputCacheCreation: 0, output: 99_999 },
      }),
    ].join("\n") + "\n",
  );

  await writeFile(
    join(sessionB, "wire.jsonl"),
    [
      // 3 days ago: included in rolling_7d, excluded from today and from a 2-day-old weekly cycle.
      JSON.stringify({
        type: "usage.record",
        time: now - 3 * DAY_MS,
        model: "kimi-code/k3.1-pro",
        usage: { inputOther: 200, inputCacheRead: 700, inputCacheCreation: 100, output: 300 },
      }),
    ].join("\n") + "\n",
  );

  // 1) Rolling 7-day fallback when no weekly window is provided.
  const rollingEstimates = await estimateKimiSessionLogTokenEstimates({ HOME: home }, { now });
  assert.deepEqual(
    rollingEstimates.map((entry) => entry.periodId),
    ["today", "rolling_7d"],
  );

  const [today, rolling7d] = rollingEstimates;
  assert.equal(today.basis, "session_logs");
  assert.equal(today.scope, "local_device");
  assert.equal(today.estimated, false);
  assert.equal(today.coverageNote, undefined);
  assert.equal(today.periodStartAt, todayStart.toISOString());
  assert.equal(today.inputTokens, 750);
  assert.equal(today.cachedInputTokens, 560);
  assert.equal(today.outputTokens, 170);
  assert.equal(today.totalTokens, 920);
  assert.equal(today.inputTokens + today.outputTokens, today.totalTokens);
  assert.ok(today.cachedInputTokens <= today.inputTokens);
  assert.equal(today.reasoningOutputTokens, undefined);
  assert.equal(today.sessionCount, 1);
  assert.deepEqual(
    today.models.map((m) => [m.label, m.estimatedTokens, m.inputTokens, m.cachedInputTokens, m.outputTokens, m.countedInTotal]),
    [
      ["kimi-code/k3.1-pro", 800, 650, 500, 150, true],
      ["kimi-k2.5", 120, 100, 60, 20, true],
    ],
  );

  assert.equal(rolling7d.basis, "session_logs");
  assert.equal(rolling7d.scope, "local_device");
  assert.equal(rolling7d.estimated, false);
  assert.equal(rolling7d.inputTokens, 1_750);
  assert.equal(rolling7d.cachedInputTokens, 1_260);
  assert.equal(rolling7d.outputTokens, 470);
  assert.equal(rolling7d.totalTokens, 2_220);
  assert.equal(rolling7d.inputTokens + rolling7d.outputTokens, rolling7d.totalTokens);
  assert.equal(rolling7d.sessionCount, 2);
  assert.deepEqual(
    rolling7d.models.map((m) => [m.label, m.estimatedTokens]),
    [
      ["kimi-code/k3.1-pro", 2_100],
      ["kimi-k2.5", 120],
    ],
  );

  // Zero leakage of prompt text, session folder names, or filesystem paths.
  const serialized = JSON.stringify(rollingEstimates);
  assert.doesNotMatch(serialized, /TOP_SECRET_PROMPT_ALPHA|secret-session|\.kimi-code/);
  assert.ok(!serialized.includes(home));

  // 2) Weekly cycle alignment when a weekly window with resetsAt is provided.
  // Cycle resets in 5 days -> cycle started 2 days ago (excludes the 3-day-old record).
  const resetsAt = new Date(now + 5 * DAY_MS).toISOString();
  const cycleEstimates = await estimateKimiSessionLogTokenEstimates(
    { HOME: home },
    {
      now,
      windows: [{ id: "weekly", durationSeconds: WEEK_SECONDS, resetsAt }],
    },
  );
  assert.deepEqual(
    cycleEstimates.map((entry) => entry.periodId),
    ["today", "weekly_cycle", "rolling_7d"],
  );
  assert.equal(cycleEstimates[1].periodStartAt, new Date(now - 2 * DAY_MS).toISOString());
  assert.equal(cycleEstimates[1].totalTokens, 920);
  assert.equal(cycleEstimates[1].sessionCount, 1);
  assert.equal(cycleEstimates[2].periodId, "rolling_7d");
  assert.ok(cycleEstimates[2].totalTokens >= cycleEstimates[1].totalTokens);

  // 3) Opt-out env flag disables log scanning completely.
  for (const flag of ["off", "0", "false", "NO"]) {
    const disabled = await estimateKimiSessionLogTokenEstimates(
      { HOME: home, USAGE_HUB_KIMI_LOG_ESTIMATE: flag },
      { now },
    );
    assert.deepEqual(disabled, [], `expected empty for flag=${flag}`);
  }

  // 4) Symlinked child folder marks estimates as approximate with coverageNote.
  const external = await makeTempDir(t, "kimi-linked-");
  await symlink(external, join(home, ".kimi-code", "sessions", "linked-child"));
  const partialEstimates = await estimateKimiSessionLogTokenEstimates({ HOME: home }, { now });
  assert.equal(partialEstimates.length, 2);
  assert.equal(partialEstimates[0].estimated, true);
  assert.ok(partialEstimates[0].coverageNote);
  assert.equal(partialEstimates[1].estimated, true);
});

test("Kimi provider attaches local logs alongside calibrated quota estimate and preserves behavior when logs are absent", async (t) => {
  _clearLocalTokenLogCache();
  const home = await makeTempDir(t, "kimi-provider-");
  const now = Date.now();
  const resetsAt = new Date(now + 4 * DAY_MS).toISOString();
  const sessionDir = join(home, "sessions", "s1");
  await mkdir(sessionDir, { recursive: true });
  await writeFile(
    join(sessionDir, "wire.jsonl"),
    JSON.stringify({
      type: "usage.record",
      time: now - 60_000,
      model: "kimi-k3.1-pro",
      usage: { inputOther: 300, inputCacheRead: 700, inputCacheCreation: 0, output: 200 },
    }) + "\n",
  );

  const mock = mockFetch(() =>
    new Response(
      JSON.stringify({
        usage: { limit: "100", used: "25", remaining: "75", resetTime: resetsAt },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    ),
  );
  try {
    // With local logs + calibrated weekly capacity: all three layers coexist cleanly.
    const withBoth = await collectKimiUsage({
      KIMI_CODE_API_KEY: "synthetic-key",
      KIMI_CODE_HOME: home,
      USAGE_HUB_KIMI_WEEKLY_TOKEN_CAPACITY: "10000000",
    });
    assert.equal(withBoth.state, "ready");
    assert.equal(withBoth.tokenUsage.basis, "session_logs");
    assert.equal(withBoth.tokenUsage.periodId, "today");
    assert.equal(withBoth.tokenUsage.totalTokens, 1_200);
    assert.deepEqual(
      withBoth.tokenEstimates.map((e) => `${e.basis}:${e.periodId}`),
      ["session_logs:today", "session_logs:weekly_cycle", "session_logs:rolling_7d", "quota_percentage:weekly_quota"],
    );
    assert.equal(withBoth.tokenEstimates[3].totalTokens, 2_500_000);

    // Passes the hosted remote snapshot sanitizer with full breakdown intact.
    const sanitized = sanitizeRemoteSnapshot({
      generatedAt: new Date(now).toISOString(),
      collector: { version: "1.0.0", state: "online" },
      providers: [withBoth],
    });
    assert.equal(sanitized.providers[0].tokenUsage.totalTokens, 1_200);
    assert.equal(sanitized.providers[0].tokenUsage.cachedInputTokens, 700);
    assert.equal(sanitized.providers[0].tokenEstimates.length, 4);

    // Without local logs (missing directory): 100% identical to legacy behavior.
    const missingLogs = await collectKimiUsage({
      KIMI_CODE_API_KEY: "synthetic-key",
      KIMI_CODE_HOME: join(home, "does-not-exist"),
    });
    assert.equal(missingLogs.state, "ready");
    assert.equal(missingLogs.tokenUsage, null);
    assert.deepEqual(missingLogs.tokenEstimates, []);

    // Without local logs but with calibrated capacity: falls back to quota_percentage.
    const calibratedOnly = await collectKimiUsage({
      KIMI_CODE_API_KEY: "synthetic-key",
      KIMI_CODE_HOME: join(home, "does-not-exist"),
      USAGE_HUB_KIMI_WEEKLY_TOKEN_CAPACITY: "10000000",
    });
    assert.equal(calibratedOnly.tokenUsage.basis, "quota_percentage");
    assert.equal(calibratedOnly.tokenUsage.totalTokens, 2_500_000);
    assert.equal(calibratedOnly.tokenEstimates.length, 1);

    // Synchronous withQuotaEstimate with no log estimates keeps exact legacy contract.
    const syncCard = withQuotaEstimate(
      { id: "kimi", windows: [{ id: "weekly", durationSeconds: WEEK_SECONDS, usedPercent: 20 }] },
      { USAGE_HUB_KIMI_WEEKLY_TOKEN_CAPACITY: "5000000" },
    );
    assert.equal(syncCard.tokenUsage.basis, "quota_percentage");
    assert.equal(syncCard.tokenUsage.totalTokens, 1_000_000);
  } finally {
    mock.restore();
  }
});

test("Antigravity SQLite logs aggregate counters, reasoning subset, deduplicate response IDs, and honor opt-out", async (t) => {
  _clearLocalTokenLogCache();
  const home = await makeTempDir(t, "agy-tokens-");
  const convDir = join(home, ".gemini", "antigravity-cli", "conversations");
  await mkdir(convDir, { recursive: true });

  const now = fixedNoon();
  const todaySec = Math.floor((now - HOUR_MS) / 1000);
  const threeDaysAgoSec = Math.floor((now - 3 * DAY_MS) / 1000);
  const fifteenDaysAgoSec = Math.floor((now - 15 * DAY_MS) / 1000);

  // DB 1: thinking model with duplicate response ID + non-thinking model + old 15d record.
  createAntigravityDb(join(convDir, "secret-conv-one.db"), [
    {
      idx: 1,
      stepTimeSec: todaySec,
      responseId: "resp-dup-secret-1",
      model: "gemini-3.5-flash",
      inputOther: 400,
      cacheWrite: 40,
      cacheRead: 900,
      output: 120,
      reasoning: 100,
      nonReasoningOutput: 20,
    },
    // Exact duplicate response ID in same DB -> must be deduplicated!
    {
      idx: 2,
      stepTimeSec: todaySec,
      responseId: "resp-dup-secret-1",
      model: "gemini-3.5-flash",
      inputOther: 400,
      cacheWrite: 40,
      cacheRead: 900,
      output: 120,
      reasoning: 100,
      nonReasoningOutput: 20,
    },
    // Non-thinking model using chat[9][4][1] timestamp directly.
    {
      idx: 3,
      chatTimeSec: todaySec + 60,
      responseId: "resp-claude-secret-2",
      model: "claude-sonnet-4-6",
      inputOther: 200,
      cacheWrite: 0,
      cacheRead: 300,
      output: 80,
    },
    // 15 days ago -> must be ignored.
    {
      idx: 4,
      chatTimeSec: fifteenDaysAgoSec,
      responseId: "resp-ancient-3",
      model: "gemini-3.5-flash",
      inputOther: 50_000,
      cacheRead: 50_000,
      output: 10_000,
    },
  ]);

  // DB 2: cross-DB duplicate of resp-dup-secret-1 (must be ignored!) + 3-day-old record.
  createAntigravityDb(join(convDir, "secret-conv-two.db"), [
    {
      idx: 1,
      stepTimeSec: todaySec,
      responseId: "resp-dup-secret-1",
      model: "gemini-3.5-flash",
      inputOther: 400,
      cacheWrite: 40,
      cacheRead: 900,
      output: 120,
      reasoning: 100,
      nonReasoningOutput: 20,
    },
    {
      idx: 2,
      stepTimeSec: threeDaysAgoSec,
      stepIdx: 2,
      responseId: "resp-older-4",
      model: "gemini-3.5-pro",
      inputOther: 500,
      cacheWrite: 100,
      cacheRead: 1_000,
      output: 250,
      reasoning: 150,
      nonReasoningOutput: 100,
    },
  ]);

  const estimates = await estimateAntigravitySessionLogTokenEstimates({ HOME: home }, { now });
  assert.deepEqual(
    estimates.map((e) => e.periodId),
    ["today", "rolling_7d"],
  );

  const [today, rolling7d] = estimates;
  // Today: gemini-3.5-flash (input=1340, cached=900, output=120, reasoning=100, total=1460)
  //      + claude-sonnet-4-6 (input=500, cached=300, output=80, total=580)
  assert.equal(today.basis, "session_logs");
  assert.equal(today.scope, "local_device");
  assert.equal(today.estimated, false);
  assert.equal(today.inputTokens, 1_840);
  assert.equal(today.cachedInputTokens, 1_200);
  assert.equal(today.outputTokens, 200);
  assert.equal(today.reasoningOutputTokens, 100);
  assert.equal(today.totalTokens, 2_040);
  assert.equal(today.inputTokens + today.outputTokens, today.totalTokens);
  assert.ok(today.cachedInputTokens <= today.inputTokens);
  assert.ok(today.reasoningOutputTokens <= today.outputTokens);
  assert.equal(today.sessionCount, 2);
  assert.deepEqual(
    today.models.map((m) => [m.label, m.estimatedTokens, m.reasoningOutputTokens, m.countedInTotal]),
    [
      ["gemini-3.5-flash", 1_460, 100, true],
      ["claude-sonnet-4-6", 580, undefined, true],
    ],
  );

  // Rolling 7d adds gemini-3.5-pro (input=1600, cached=1000, output=250, reasoning=150, total=1850).
  assert.equal(rolling7d.inputTokens, 3_440);
  assert.equal(rolling7d.cachedInputTokens, 2_200);
  assert.equal(rolling7d.outputTokens, 450);
  assert.equal(rolling7d.reasoningOutputTokens, 250);
  assert.equal(rolling7d.totalTokens, 3_890);
  assert.equal(rolling7d.inputTokens + rolling7d.outputTokens, rolling7d.totalTokens);
  assert.deepEqual(
    rolling7d.models.map((m) => [m.label, m.estimatedTokens]),
    [
      ["gemini-3.5-pro", 1_850],
      ["gemini-3.5-flash", 1_460],
      ["claude-sonnet-4-6", 580],
    ],
  );

  // Zero leakage of DB filenames, response IDs, or home paths.
  const serialized = JSON.stringify(estimates);
  assert.doesNotMatch(serialized, /secret-conv|resp-dup-secret|resp-claude-secret|antigravity-cli/);
  assert.ok(!serialized.includes(home));

  // Opt-out env flag disables log scanning completely.
  for (const flag of ["off", "0", "false", "no"]) {
    assert.deepEqual(
      await estimateAntigravitySessionLogTokenEstimates(
        { HOME: home, USAGE_HUB_ANTIGRAVITY_LOG_ESTIMATE: flag },
        { now },
      ),
      [],
    );
  }

  // Corrupt DB beside valid DBs sets estimated: true and coverageNote without throwing.
  await writeFile(join(convDir, "corrupt.db"), "not-a-sqlite-database");
  const partial = await estimateAntigravitySessionLogTokenEstimates({ HOME: home }, { now });
  assert.equal(partial.length, 2);
  assert.equal(partial[0].estimated, true);
  assert.ok(partial[0].coverageNote);
  assert.equal(partial[0].totalTokens, 2_040);
});

test("Antigravity attaches local tokens only for the default local CLI account, never remote or extra accounts", async (t) => {
  _clearLocalTokenLogCache();
  const dir = await makeTempDir(t, "agy-provider-");
  const convDir = join(dir, ".gemini", "antigravity-cli", "conversations");
  await mkdir(convDir, { recursive: true });

  const now = Date.now();
  const resetsAt = new Date(now + 4 * DAY_MS).toISOString();
  createAntigravityDb(join(convDir, "conv.db"), [
    {
      idx: 1,
      chatTimeSec: Math.floor((now - 60_000) / 1000),
      responseId: "resp-live-1",
      model: "gemini-3.5-flash",
      inputOther: 1_000,
      cacheWrite: 0,
      cacheRead: 4_000,
      output: 500,
      reasoning: 300,
      nonReasoningOutput: 200,
    },
  ]);

  const agyBin = join(dir, "agy");
  await writeFile(
    agyBin,
    `#!/bin/sh\nprintf 'Gemini Models\\tWeekly Limit Remaining\\t80%%\\t${resetsAt}\\nGemini Models\\tFive Hour Limit Remaining\\t100%%\\t\\n'\n`,
  );
  await chmod(agyBin, 0o755);

  // Default local CLI collection attaches both today and weekly_cycle layers.
  const card = await collectAntigravityUsage({
    USAGE_HUB_AGY_BIN: agyBin,
    PATH: process.env.PATH,
    HOME: dir,
  });
  assert.equal(card.state, "ready");
  assert.equal(card.windows.length, 2);
  assert.equal(card.tokenUsage.basis, "session_logs");
  assert.equal(card.tokenUsage.periodId, "today");
  assert.equal(card.tokenUsage.totalTokens, 5_500);
  assert.equal(card.tokenUsage.inputTokens, 5_000);
  assert.equal(card.tokenUsage.cachedInputTokens, 4_000);
  assert.equal(card.tokenUsage.outputTokens, 500);
  assert.equal(card.tokenUsage.reasoningOutputTokens, 300);
  assert.deepEqual(
    card.tokenEstimates.map((e) => e.periodId),
    ["today", "weekly_cycle", "rolling_7d"],
  );

  // Passes hosted remote snapshot sanitization.
  const sanitized = sanitizeRemoteSnapshot({
    generatedAt: new Date(now).toISOString(),
    collector: { version: "1.0.0", state: "online" },
    providers: [card],
  });
  assert.equal(sanitized.providers[0].tokenUsage.totalTokens, 5_500);
  assert.equal(sanitized.providers[0].tokenUsage.reasoningOutputTokens, 300);

  // normalizeAntigravityUsage stays pure (no local logs attached).
  const normalized = normalizeAntigravityUsage(
    `Gemini Models\tWeekly Limit Remaining\t80%\t${resetsAt}\n`,
  );
  assert.equal(normalized.tokenUsage, null);

  // Remote snapshots, local_cache snapshots, extra accounts, and non-default env accounts never claim local logs.
  for (const [label, provider, extraEnv] of [
    ["remote_snapshot", { ...normalized, sourceKind: "remote_snapshot" }, {}],
    ["local_cache", { ...normalized, sourceKind: "local_cache" }, {}],
    ["extra account id", { ...normalized, id: "antigravity--a2" }, {}],
    ["extra accountKey", { ...normalized, accountKey: "a2" }, {}],
    ["remote accountSlot", { ...normalized, accountSlot: "remote" }, {}],
    ["custom account env", normalized, { USAGE_HUB_ANTIGRAVITY_ACCOUNT: "work" }],
  ]) {
    const guarded = await withAntigravityLocalTokens(provider, { HOME: dir, ...extraEnv }, { now });
    assert.equal(guarded.tokenUsage, null, label);
    assert.deepEqual(guarded.tokenEstimates, [], label);
  }

  // Missing directory returns null tokenUsage cleanly without breaking quota polling.
  const emptyHome = await makeTempDir(t, "agy-empty-");
  const noLogsCard = await collectAntigravityUsage({
    USAGE_HUB_AGY_BIN: agyBin,
    PATH: process.env.PATH,
    HOME: emptyHome,
  });
  assert.equal(noLogsCard.state, "ready");
  assert.equal(noLogsCard.tokenUsage, null);
  assert.deepEqual(noLogsCard.tokenEstimates, []);
});

test("agy that has nobody signed in, or fails, keeps the tokens counted here", { skip: process.platform === "win32" }, async (t) => {
  _clearLocalTokenLogCache();
  const HOME = await makeTempDir(t, "agy-signed-out-");
  const conversations = join(HOME, ".gemini", "antigravity-cli", "conversations");
  await mkdir(conversations, { recursive: true });
  createAntigravityDb(join(conversations, "conv.db"), [{
    idx: 1, chatTimeSec: Math.floor(Date.now() / 1000) - 60, responseId: "resp-1", model: "gemini-3.5-flash",
    inputOther: 1_000, cacheWrite: 0, cacheRead: 4_000, output: 500, reasoning: 300, nonReasoningOutput: 200,
  }]);
  const agy = join(HOME, ".local", "bin", "agy");
  await mkdir(join(HOME, ".local", "bin"), { recursive: true });
  const says = (text, code) => writeFile(agy, `#!/bin/sh\necho '${text}' >&2\nexit ${code}\n`, { mode: 0o755 });
  const chosen = { HOME, PATH: "/usr/bin:/bin", USAGE_HUB_AGY_BIN: agy };
  const found = { ...chosen, [DISCOVERED]: { USAGE_HUB_AGY_BIN: agy } };
  const total = (card) => card.tokenUsage?.totalTokens;

  await says("Error: not signed in", 1);
  // Nobody asked for this card, so it shows what is known and is no fault.
  const quiet = await collectAntigravityUsage(found);
  assert.deepEqual([quiet.state, quiet.sourceKind, quiet.windows, total(quiet)], ["ready", "session_logs", [], 5_500]);
  assert.equal(quiet.message, "Open agy once and sign in, and the remaining quota appears here.");
  // The user pointed at this one, so what is wrong with it is said as before.
  const own = await collectAntigravityUsage(chosen);
  assert.deepEqual([own.state, total(own)], ["auth_error", 5_500]);

  await says("dial tcp: connection refused", 1);
  for (const env of [found, chosen]) {
    const failed = await collectAntigravityUsage(env);
    assert.deepEqual([failed.state, failed.retryable, total(failed)], ["error", true, 5_500]);
  }

  // With no tokens either there is nothing to show, unless it was switched on.
  await rm(conversations, { recursive: true });
  _clearLocalTokenLogCache();
  await says("Error: not signed in", 1);
  const round = (desktop) => collectLocalProviders(found, { quiet: true, desktop, limitProviders: ["antigravity"] });
  assert.deepEqual(await round({}), []);
  const [asked] = await round({ sources: { antigravity: { mode: "on" } } });
  assert.deepEqual([asked.state, asked.sourceKind], ["needs_configuration", "local_cache"]);
  assert.match(asked.message, /^Open agy once and sign in/);
});

test("Local token cache invalidates immediately when a session log file changes", async (t) => {
  _clearLocalTokenLogCache();
  const home = await makeTempDir(t, "kimi-cache-");
  const sessionDir = join(home, ".kimi-code", "sessions", "s1");
  await mkdir(sessionDir, { recursive: true });
  const wire = join(sessionDir, "wire.jsonl");
  const now = fixedNoon();

  const line = (output) =>
    JSON.stringify({
      type: "usage.record",
      time: now - 10_000,
      model: "kimi-k3.1-pro",
      usage: { inputOther: 100, inputCacheRead: 0, inputCacheCreation: 0, output },
    });

  await writeFile(wire, line(50) + "\n");
  const first = await estimateKimiSessionLogTokenEstimates({ HOME: home }, { now });
  assert.equal(first[0].totalTokens, 150);

  // Second call hits cache with identical result.
  const cached = await estimateKimiSessionLogTokenEstimates({ HOME: home }, { now });
  assert.equal(cached[0].totalTokens, 150);

  // Appending a second record invalidates cache immediately.
  await writeFile(wire, `${line(50)}\n${line(200)}\n`);
  const updated = await estimateKimiSessionLogTokenEstimates({ HOME: home }, { now });
  assert.equal(updated[0].totalTokens, 450);
});

test("Zero-today reading, outboundSnapshot sanitization, Antigravity unkeyed sessions, and multi-pool weekly alignment", async (t) => {
  _clearLocalTokenLogCache();
  const home = await makeTempDir(t, "local-edge-");
  const now = fixedNoon();

  // Kimi: only a 2-day-old record -> week is positive, today is an explicit 0 reading.
  const kimiSession = join(home, ".kimi-code", "sessions", "older-only");
  await mkdir(kimiSession, { recursive: true });
  await writeFile(
    join(kimiSession, "wire.jsonl"),
    JSON.stringify({
      type: "usage.record",
      time: now - 2 * DAY_MS,
      model: "kimi-k3.1-pro",
      usage: { inputOther: 50, inputCacheRead: 150, inputCacheCreation: 0, output: 40 },
    }) + "\n",
  );
  const kimiZeroToday = await estimateKimiSessionLogTokenEstimates({ HOME: home }, { now });
  assert.deepEqual(
    kimiZeroToday.map((e) => [e.periodId, e.totalTokens]),
    [["today", 0], ["rolling_7d", 240]],
  );

  // Kimi: records only older than 7 days -> returns empty array (no fabricated zero).
  const ancientHome = await makeTempDir(t, "kimi-ancient-");
  const ancientSession = join(ancientHome, ".kimi-code", "sessions", "ancient");
  await mkdir(ancientSession, { recursive: true });
  await writeFile(
    join(ancientSession, "wire.jsonl"),
    JSON.stringify({
      type: "usage.record",
      time: now - 12 * DAY_MS,
      model: "kimi-k3.1-pro",
      usage: { inputOther: 500, inputCacheRead: 0, inputCacheCreation: 0, output: 100 },
    }) + "\n",
  );
  assert.deepEqual(await estimateKimiSessionLogTokenEstimates({ HOME: ancientHome }, { now }), []);

  // Antigravity: unkeyed rows in the same DB collapse into 1 session; multi-pool windows align to active weekly reset.
  const convDir = join(home, ".gemini", "antigravity-cli", "conversations");
  await mkdir(convDir, { recursive: true });
  const todaySec = Math.floor((now - 30 * 60_000) / 1000);
  createAntigravityDb(join(convDir, "single.db"), [
    { idx: 1, chatTimeSec: todaySec, model: "gemini-3.5-flash", inputOther: 100, cacheRead: 200, output: 50 },
    { idx: 2, chatTimeSec: todaySec + 10, model: "gemini-3.5-flash", inputOther: 100, cacheRead: 200, output: 50 },
  ]);
  const resetsAt = new Date(now + 3 * DAY_MS).toISOString();
  const agyAligned = await estimateAntigravitySessionLogTokenEstimates(
    { HOME: home },
    {
      now,
      windows: [
        { id: "3p_weekly", durationSeconds: WEEK_SECONDS, resetsAt: null },
        { id: "gemini_weekly", durationSeconds: WEEK_SECONDS, resetsAt },
      ],
    },
  );
  assert.deepEqual(
    agyAligned.map((e) => [e.periodId, e.totalTokens, e.sessionCount]),
    [["today", 700, 1], ["weekly_cycle", 700, 1], ["rolling_7d", 700, 1]],
  );

  // When all weekly windows have null resetsAt, fall back to rolling_7d.
  const agyUnaligned = await estimateAntigravitySessionLogTokenEstimates(
    { HOME: home },
    {
      now,
      windows: [{ id: "gemini_weekly", durationSeconds: WEEK_SECONDS, resetsAt: null }],
    },
  );
  assert.deepEqual(agyUnaligned.map((e) => e.periodId), ["today", "rolling_7d"]);

  // outboundSnapshot preserves tokenUsage & tokenEstimates cleanly with zero local details.
  const outgoing = outboundSnapshot({
    generatedAt: new Date(now).toISOString(),
    collector: { version: "1.0.0", state: "online", startedAt: new Date(now).toISOString() },
    providers: [
      {
        id: "antigravity",
        name: "Antigravity",
        shortName: "AG",
        accent: "#94b9ff",
        state: "ready",
        plan: null,
        source: "Antigravity CLI quota",
        sourceKind: "cli",
        updatedAt: new Date(now).toISOString(),
        windows: [],
        balance: null,
        message: null,
        tokenUsage: agyAligned[0],
        tokenEstimates: agyAligned,
      },
    ],
  });
  assert.equal(outgoing.providers[0].tokenUsage.totalTokens, 700);
  assert.equal(outgoing.providers[0].tokenEstimates.length, 3);
  assert.doesNotMatch(JSON.stringify(outgoing), /single\.db|antigravity-cli/);
  assert.ok(!JSON.stringify(outgoing).includes(home));
});
