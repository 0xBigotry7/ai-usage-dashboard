import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  _clearCliLogParserCache,
  canonicalizeCommandCodeModel,
  estimateCommandCodeTokenEstimates,
  estimateGeminiCliTokenEstimates,
  estimateOpenCodeTokenEstimates,
  estimateQwenCodeTokenEstimates,
  listExtraCliTokenSummaries,
  normalizeGeminiSessionTokens,
  normalizeQwenUsageMetadata,
  opencode,
  opencodeDataDirs,
  scanExtraCliLogs,
} from "../collector/cli-log-parsers.mjs";
import { outboundSnapshot } from "../collector/outbound-snapshot.mjs";
import {
  collectCommandCodeUsage,
  collectGeminiCliUsage,
  collectOpenCodeLocalUsage,
  collectQwenCodeUsage,
  hasLocalCliLogs,
  localCliProviderAdapters,
} from "../collector/providers/local-cli-tools.mjs";
import { sanitizeRemoteSnapshot } from "../lib/remote-usage.ts";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

function fixedNoon() {
  const date = new Date();
  date.setHours(12, 0, 0, 0);
  return date.getTime();
}

async function makeTempDir(t, prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("OpenCode reads the native data root without scanning other apps' profiles", async t => {
  const home = await makeTempDir(t, "opencode-native-");
  const custom = join(home, ".config", "orca", "managed-data-accounts", "opencode", "fixture", "data");
  await mkdir(join(custom, "opencode"), { recursive: true });
  assert.deepEqual(opencodeDataDirs({ HOME: home }), [join(home, ".local", "share", "opencode")]);
  assert.deepEqual(opencodeDataDirs({ HOME: home, XDG_DATA_HOME: custom }), [join(custom, "opencode")]);
});

function createLeagueCollector(since = 0) {
  const rows = [];
  return {
    since,
    partial: false,
    rows,
    add(key, ms, model, total, cache, output, write, reasoning) {
      rows.push({ key, ms, model, total, cache, output, write, reasoning });
    },
  };
}

test("OpenCode parses v2 WAL DB, channel v1 DB, legacy JSON fallback, dedups IDs, preserves duration & cost", async (t) => {
  _clearCliLogParserCache();
  const home = await makeTempDir(t, "opencode-test-");
  const xdg = join(home, "xdg-data");
  const ocDir = join(xdg, "opencode");
  await mkdir(ocDir, { recursive: true });

  const now = fixedNoon();
  const t1Created = now - 2 * HOUR_MS;
  const t1Completed = t1Created + 4_500;
  const t2Created = now - HOUR_MS;
  const t2Completed = t2Created + 2_000;
  const t3Created = now - 3 * DAY_MS;

  // 1) Primary opencode.db in WAL mode with v2 schema (`session_message` + `session_v2`).
  const v2DbPath = join(ocDir, "opencode.db");
  const dbV2 = new DatabaseSync(v2DbPath);
  try {
    dbV2.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, title TEXT);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, time_updated INTEGER, data TEXT);
    `);
    dbV2
      .prepare("INSERT INTO session_v2 VALUES (?, ?, ?)")
      .run("sess-v2-1", "/Users/secret/private-repo", "TOP_SECRET_SESSION_TITLE");

    const insertV2 = dbV2.prepare(
      "INSERT INTO session_message VALUES (?, ?, ?, ?, ?)",
    );
    // Valid v2 assistant row with nested model, reasoning, duration, and positive cost.
    insertV2.run(
      "msg-shared-1",
      "sess-v2-1",
      "assistant",
      t1Completed,
      JSON.stringify({
        id: "msg-shared-1",
        model: { id: "claude-sonnet-4-6\u202e\u0000", providerID: "anthropic" },
        tokens: {
          input: 1000,
          output: 200,
          reasoning: 50,
          cache: { read: 400, write: 100 },
        },
        time: { created: t1Created, completed: t1Completed },
        cost: 0.0425,
        secretPrompt: "TOP_SECRET_OPENCODE_PROMPT",
      }),
    );
    // Row missing cache.write -> MUST be dropped per OpenCode contract.
    insertV2.run(
      "msg-missing-cache",
      "sess-v2-1",
      "assistant",
      t1Completed,
      JSON.stringify({
        id: "msg-missing-cache",
        model: { id: "claude-sonnet-4-6", providerID: "anthropic" },
        tokens: {
          input: 9999,
          output: 9999,
          cache: { read: 100 },
        },
        time: { created: t1Created },
      }),
    );
    // User row -> ignored.
    insertV2.run(
      "msg-user-1",
      "sess-v2-1",
      "user",
      t1Created,
      JSON.stringify({
        id: "msg-user-1",
        text: "TOP_SECRET_USER_TEXT",
        tokens: { input: 500, output: 0, cache: { read: 0, write: 0 } },
      }),
    );
  } finally {
    dbV2.close();
  }

  // 2) Channel DB `opencode-beta.db` with v1 schema (`message` + `session`).
  const v1DbPath = join(ocDir, "opencode-beta.db");
  const dbV1 = new DatabaseSync(v1DbPath);
  try {
    dbV1.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_updated INTEGER, data TEXT);
    `);
    dbV1
      .prepare("INSERT INTO session VALUES (?, ?, ?)")
      .run("sess-v1-1", "/Users/secret/other-repo", "ANOTHER_SECRET_TITLE");

    const insertV1 = dbV1.prepare("INSERT INTO message VALUES (?, ?, ?, ?)");
    // Duplicate ID with v2 DB -> must be deduplicated (v2 wins, never double-counted).
    insertV1.run(
      "msg-shared-1",
      "sess-v1-1",
      t1Completed,
      JSON.stringify({
        id: "msg-shared-1",
        role: "assistant",
        modelID: "claude-sonnet-4-6",
        providerID: "anthropic",
        tokens: { input: 8888, output: 8888, cache: { read: 0, write: 0 } },
        time: { created: t1Created },
        cost: 99.9,
      }),
    );
    // Unique v1 assistant row with cost === 0 (must NOT be treated as authoritative cost).
    insertV1.run(
      "msg-v1-unique",
      "sess-v1-1",
      t2Completed,
      JSON.stringify({
        id: "msg-v1-unique",
        role: "assistant",
        modelID: "gpt-5.4",
        providerID: "openai",
        tokens: { input: 600, output: 150, cache: { read: 200, write: 0 } },
        time: { created: t2Created, completed: t2Completed },
        cost: 0,
      }),
    );
  } finally {
    dbV1.close();
  }

  // Sidecar names that must be ignored by DB discovery.
  await writeFile(join(ocDir, "opencode.db-wal"), "not-a-db");
  await writeFile(join(ocDir, "opencode.db-shm"), "not-a-db");

  // 3) Legacy pre-1.2 JSON files under storage/message/*/*.json.
  const legacySessionDir = join(ocDir, "storage", "message", "sess-legacy-1");
  await mkdir(legacySessionDir, { recursive: true });
  // Collides with SQLite `msg-v1-unique` -> skipped!
  await writeFile(
    join(legacySessionDir, "dup.json"),
    JSON.stringify({
      id: "msg-v1-unique",
      sessionID: "sess-legacy-1",
      role: "assistant",
      modelID: "gpt-5.4",
      tokens: { input: 50000, output: 50000, cache: { read: 0, write: 0 } },
      time: { created: t2Created },
    }),
  );
  // Unique legacy JSON WITHOUT `id` (falls back to `legacy-json-path:<rel>`), 3 days ago.
  await writeFile(
    join(legacySessionDir, "no-id.json"),
    JSON.stringify({
      sessionID: "sess-legacy-1",
      role: "assistant",
      modelID: "gpt-5.4",
      providerID: "openai",
      tokens: { input: 300, output: 100, cache: { read: 100, write: 50 } },
      time: { created: t3Created },
    }),
  );
  // Legacy user JSON -> ignored.
  await writeFile(
    join(legacySessionDir, "user.json"),
    JSON.stringify({
      role: "user",
      content: "TOP_SECRET_LEGACY_USER",
      time: { created: t2Created },
    }),
  );

  const env = { HOME: home, XDG_DATA_HOME: xdg };
  const estimates = await estimateOpenCodeTokenEstimates(env, { now });
  assert.deepEqual(
    estimates.map((e) => e.periodId),
    ["today", "rolling_7d"],
  );

  const [today, week] = estimates;
  assert.equal(today.basis, "session_logs");
  assert.equal(today.scope, "local_device");
  assert.equal(today.estimated, false);
  // Today = msg-shared-1 (uncached 1000 + read 400 + write 100 = 1500 in; 200 + 50 = 250 out)
  //       + msg-v1-unique (uncached 600 + read 200 + write 0 = 800 in; 150 out)
  assert.equal(today.uncachedInputTokens, 1600);
  assert.equal(today.cachedInputTokens, 600);
  assert.equal(today.cacheWriteTokens, 100);
  assert.equal(today.inputTokens, 2300);
  assert.equal(today.outputTokens, 400);
  assert.equal(today.reasoningOutputTokens, 50);
  assert.equal(today.totalTokens, 2700);
  assert.equal(today.durationMs, 6_500);
  assert.equal(today.timedTokens, 2700);
  assert.equal(today.timedOutputTokens, 400);
  // Only msg-shared-1 had cost > 0 (0.0425); msg-v1-unique had cost: 0 -> incomplete at summary level.
  assert.equal(today.providerReportedCostUsd, 0.0425);
  assert.equal(today.providerReportedCostComplete, false);
  assert.equal(today.sessionCount, 2);

  const claudeModel = today.models.find((m) => m.label === "claude-sonnet-4-6");
  assert.ok(claudeModel, "control/bidi chars must be stripped from claude-sonnet-4-6");
  assert.equal(claudeModel.uncachedInputTokens, 1000);
  assert.equal(claudeModel.cachedInputTokens, 400);
  assert.equal(claudeModel.cacheWriteTokens, 100);
  assert.equal(claudeModel.inputTokens, 1500);
  assert.equal(claudeModel.outputTokens, 250);
  assert.equal(claudeModel.reasoningOutputTokens, 50);
  assert.equal(claudeModel.durationMs, 4_500);
  assert.equal(claudeModel.providerReportedCostUsd, 0.0425);
  assert.equal(claudeModel.providerReportedCostComplete, true);
  assert.equal(claudeModel.providerHint, "anthropic");

  const gptModel = today.models.find((m) => m.label === "gpt-5.4");
  assert.ok(gptModel);
  assert.equal(gptModel.providerReportedCostUsd, null);
  assert.equal(gptModel.providerReportedCostComplete, false);
  assert.equal(gptModel.providerHint, "openai");

  // Rolling 7d adds legacy JSON (uncached 300 + read 100 + write 50 = 450 in; 100 out -> +550 total).
  assert.equal(week.totalTokens, 3250);
  assert.equal(week.inputTokens, 2750);
  assert.equal(week.uncachedInputTokens, 1900);
  assert.equal(week.cachedInputTokens, 700);
  assert.equal(week.cacheWriteTokens, 150);
  assert.equal(week.outputTokens, 500);
  assert.equal(week.sessionCount, 3);

  // Verify zero sidecars created beside opencode-beta.db and zero secret leakage.
  const dirFiles = await readdir(ocDir);
  assert.ok(!dirFiles.includes("opencode-beta.db-shm"));
  assert.ok(!dirFiles.includes("opencode-beta.db-wal"));
  const serialized = JSON.stringify(estimates);
  assert.doesNotMatch(
    serialized,
    /TOP_SECRET|private-repo|other-repo|sess-v2-1|sess-legacy-1/,
  );
  assert.ok(!serialized.includes(home));

  // Verify BurnBoard league interface works identically.
  const league = createLeagueCollector(now - 7 * DAY_MS);
  await opencode(env, now, league);
  assert.equal(league.partial, false);
  assert.equal(league.rows.length, 3);
  assert.equal(
    league.rows.reduce((sum, r) => sum + r.total, 0),
    3250,
  );
});

test("Gemini CLI scans ONLY tmp/, normalizes cache overlap & tool tokens, deduplicates streaming IDs, and falls back to stats.models", async (t) => {
  _clearCliLogParserCache();
  const home = await makeTempDir(t, "gemini-cli-test-");
  const geminiRoot = join(home, ".gemini");
  const tmpRoot = join(geminiRoot, "tmp");
  const chatsDir = join(tmpRoot, "projhash123", "chats");
  const antigravitySibling = join(geminiRoot, "antigravity-cli", "conversations");
  await mkdir(chatsDir, { recursive: true });
  await mkdir(antigravitySibling, { recursive: true });

  const now = fixedNoon();
  const ts1 = new Date(now - 3 * HOUR_MS).toISOString();
  const ts2 = new Date(now - 2 * HOUR_MS).toISOString();
  const ts3 = new Date(now - HOUR_MS).toISOString();

  // Decoys outside `tmp/` MUST NEVER be scanned.
  await writeFile(
    join(geminiRoot, "session-decoy.json"),
    JSON.stringify({
      sessionId: "decoy-root",
      messages: [
        {
          timestamp: ts1,
          model: "gemini-2.5-pro",
          tokens: { input: 999999, output: 999999 },
        },
      ],
    }),
  );
  await writeFile(
    join(antigravitySibling, "session-antigravity.json"),
    JSON.stringify({
      sessionId: "decoy-agy",
      messages: [
        {
          timestamp: ts1,
          model: "gemini-2.5-pro",
          tokens: { input: 888888, output: 888888 },
        },
      ],
    }),
  );

  // Ignored 4-segment path under tmp/ (not `session-*.json`, not `<hash>/chats/<uuid>.json`).
  const deepDir = join(tmpRoot, "projhash123", "nested", "chats");
  await mkdir(deepDir, { recursive: true });
  await writeFile(
    join(deepDir, "ignored.json"),
    JSON.stringify({
      messages: [
        {
          timestamp: ts1,
          model: "gemini-2.5-pro",
          tokens: { input: 777777, output: 10 },
        },
      ],
    }),
  );

  // 1) Legacy `tmp/session-legacy.json` with cache overlap (`total === input + output + thoughts + tool`).
  // input=1000 includes cached=400; tool=30 added onto net input -> uncached=630, cached=400, input=1030, out=250 (thoughts=50), total=1280.
  await writeFile(
    join(tmpRoot, "session-legacy.json"),
    JSON.stringify({
      sessionId: "gem-legacy-1",
      startTime: ts1,
      messages: [
        {
          id: "m1",
          timestamp: ts1,
          type: "gemini",
          model: "gemini-2.5-pro",
          content: "TOP_SECRET_GEMINI_CONTENT",
          tokens: {
            input: 1000,
            cached: 400,
            output: 200,
            thoughts: 50,
            tool: 30,
            total: 1280,
          },
        },
      ],
    }),
  );

  // 2) Modern `tmp/<projectHash>/chats/<uuid>.json` WITHOUT cache overlap (`total === exclusiveTotal`).
  // promptTokenCount=600 (already net), cached=400, tool=20 -> uncached=620, cached=400, input=1020, out=250 (reasoning=50), total=1270.
  await writeFile(
    join(chatsDir, "550e8400-e29b-41d4-a716-446655440000.json"),
    JSON.stringify({
      sessionId: "gem-modern-1",
      lastUpdated: ts2,
      messages: [
        {
          id: "m2",
          timestamp: ts2,
          type: "gemini",
          model: "gemini-2.5-pro",
          tokens: {
            promptTokenCount: 600,
            cachedContentTokenCount: 400,
            candidatesTokenCount: 200,
            reasoning: 50,
            tool_tokens: 20,
            totalTokenCount: 1270,
          },
        },
      ],
    }),
  );

  // 3) Streaming JSONL: duplicate streaming `id` overwrites in-place; `init` provides default model;
  // trailing `stats.models` is NOT double-counted because direct messages exist.
  await writeFile(
    join(chatsDir, "session-stream.jsonl"),
    [
      JSON.stringify({
        type: "init",
        session_id: "gem-stream-1",
        model: "gemini-2.5-pro",
        timestamp: ts3,
      }),
      JSON.stringify({
        type: "gemini",
        id: "stream-turn-1",
        timestamp: ts3,
        content: "partial TOP_SECRET_STREAM",
        tokens: { input: 500, cached: 100, output: 20, total: 520 },
      }),
      JSON.stringify({
        type: "gemini",
        id: "stream-turn-1",
        timestamp: ts3,
        content: "final TOP_SECRET_STREAM",
        tokens: { input: 500, cached: 100, output: 120, total: 620 },
      }),
      JSON.stringify({
        type: "result",
        timestamp: ts3,
        stats: {
          models: {
            "gemini-2.5-pro": {
              tokens: { prompt: 500, cached: 100, candidates: 120 },
            },
          },
        },
      }),
    ].join("\n") + "\n",
  );

  // 4) Headless stats-only JSONL (no direct messages -> `stats.models` fallback activates).
  // Inside `tokens` wrapper -> cached=200 always subtracted from prompt=500 -> uncached=300, cached=200, out=125 (thoughts=25), total=625.
  await writeFile(
    join(chatsDir, "session-headless.jsonl"),
    [
      JSON.stringify({
        type: "init",
        sessionId: "gem-headless-1",
        model: "gemini-2.5-flash",
        timestamp: ts3,
      }),
      JSON.stringify({
        type: "result",
        timestamp: ts3,
        stats: {
          models: {
            "gemini-2.5-flash": {
              api: { totalRequests: 1 },
              tokens: { prompt: 500, cached: 200, candidates: 100, thoughts: 25 },
            },
          },
        },
      }),
    ].join("\n") + "\n",
  );

  const estimates = await estimateGeminiCliTokenEstimates({ HOME: home }, { now });
  assert.equal(estimates.length, 2);
  const [today] = estimates;
  assert.equal(today.estimated, false);
  assert.equal(today.sessionCount, 4);
  // Pro: 1280 (legacy) + 1270 (modern) + 620 (stream final) = 3170
  // Flash: 625 (headless stats)
  // Grand total = 3795
  assert.equal(today.totalTokens, 3795);
  assert.equal(today.uncachedInputTokens, 630 + 620 + 400 + 300);
  assert.equal(today.cachedInputTokens, 400 + 400 + 100 + 200);
  assert.equal(today.cacheWriteTokens, 0);
  assert.equal(today.inputTokens, today.uncachedInputTokens + today.cachedInputTokens);
  assert.equal(today.outputTokens, 250 + 250 + 120 + 125);
  assert.equal(today.reasoningOutputTokens, 50 + 50 + 25);

  const serialized = JSON.stringify(estimates);
  assert.doesNotMatch(serialized, /TOP_SECRET|decoy|projhash123|gem-legacy-1/);

  // Unit verification of normalizeGeminiSessionTokens directly.
  const directCheck = normalizeGeminiSessionTokens({
    input: 400,
    cached: 150,
    output: 100,
    tool: 25,
    total: 525,
  });
  assert.equal(directCheck.uncachedInput, 275);
  assert.equal(directCheck.cacheRead, 150);
  assert.equal(directCheck.totalTokens, 525);
});

test("Qwen Code handles OpenAI-compat & Gemini thoughts modes, cache subtraction, and positional dedup", async (t) => {
  _clearCliLogParserCache();
  const home = await makeTempDir(t, "qwen-code-test-");
  const chatsDir = join(home, ".qwen", "projects", "my-project", "chats");
  await mkdir(chatsDir, { recursive: true });

  const now = fixedNoon();
  const ts = new Date(now - HOUR_MS).toISOString();

  const lines = [
    // User line with secret prompt -> ignored even if usageMetadata exists.
    JSON.stringify({
      type: "user",
      sessionId: "qwen-sess-1",
      timestamp: ts,
      content: "TOP_SECRET_QWEN_PROMPT",
      usageMetadata: { promptTokenCount: 5000, candidatesTokenCount: 100 },
    }),
    // Zero-token assistant line -> ignored (must not advance positional index).
    JSON.stringify({
      type: "assistant",
      sessionId: "qwen-sess-1",
      model: "qwen3-coder-plus",
      timestamp: ts,
      usageMetadata: {
        promptTokenCount: 0,
        candidatesTokenCount: 0,
        thoughtsTokenCount: 0,
        cachedContentTokenCount: 0,
        totalTokenCount: 0,
      },
    }),
    // 1) OpenAI-compat (`total === prompt + candidates`): thoughts inside candidates.
    // prompt=1000, cached=400 -> uncached=600, cached=400, input=1000.
    // candidates=300, thoughts=100, total=1300 -> output=300, reasoning=100, total=1300.
    JSON.stringify({
      type: "assistant",
      sessionId: "qwen-sess-1",
      model: "qwen3-coder-plus",
      timestamp: ts,
      usageMetadata: {
        promptTokenCount: 1000,
        cachedContentTokenCount: 400,
        candidatesTokenCount: 300,
        thoughtsTokenCount: 100,
        totalTokenCount: 1300,
      },
    }),
    // 2) OpenAI-compat (`totalTokenCount === 0 && candidates > 0`): thoughts inside candidates.
    // prompt=500, cached=100 -> uncached=400, cached=100, input=500.
    // candidates=200, thoughts=80, total=0 -> output=200, reasoning=80, total=700.
    JSON.stringify({
      type: "assistant",
      sessionId: "qwen-sess-1",
      model: "qwen3-coder-plus",
      timestamp: ts,
      usageMetadata: {
        promptTokenCount: 500,
        cachedContentTokenCount: 100,
        candidatesTokenCount: 200,
        thoughtsTokenCount: 80,
        totalTokenCount: 0,
      },
    }),
    // 3) Gemini-native (`total !== prompt + candidates`): thoughts additive outside candidates.
    // prompt=800, cached=200 -> uncached=600, cached=200, input=800.
    // candidates=150, thoughts=50, total=1000 -> output=200, reasoning=50, total=1000.
    JSON.stringify({
      type: "assistant",
      sessionId: "qwen-sess-1",
      model: "qwen3-max",
      timestamp: ts,
      usageMetadata: {
        promptTokenCount: 800,
        cachedContentTokenCount: 200,
        candidatesTokenCount: 150,
        thoughtsTokenCount: 50,
        totalTokenCount: 1000,
      },
    }),
  ].join("\n") + "\n";

  await writeFile(join(chatsDir, "chat-a.jsonl"), lines);
  // Mirrored file with same sessionId -> positional dedup `qwen:qwen-sess-1:<idx>` prevents double-counting!
  await writeFile(join(chatsDir, "chat-b-copy.jsonl"), lines);

  const estimates = await estimateQwenCodeTokenEstimates({ HOME: home }, { now });
  assert.equal(estimates.length, 2);
  const [today] = estimates;
  assert.equal(today.estimated, false);
  assert.equal(today.sessionCount, 1);
  assert.equal(today.uncachedInputTokens, 600 + 400 + 600);
  assert.equal(today.cachedInputTokens, 400 + 100 + 200);
  assert.equal(today.cacheWriteTokens, 0);
  assert.equal(today.inputTokens, 2300);
  assert.equal(today.outputTokens, 300 + 200 + 200);
  assert.equal(today.reasoningOutputTokens, 100 + 80 + 50);
  assert.equal(today.totalTokens, 3000);

  const serialized = JSON.stringify(estimates);
  assert.doesNotMatch(serialized, /TOP_SECRET_QWEN_PROMPT|my-project|qwen-sess-1/);

  // Unit verification of both branches of normalizeQwenUsageMetadata.
  const openaiCompat = normalizeQwenUsageMetadata({
    promptTokenCount: 400,
    cachedContentTokenCount: 100,
    candidatesTokenCount: 250,
    thoughtsTokenCount: 75,
    totalTokenCount: 650,
  });
  assert.equal(openaiCompat.thoughtsInCandidates, true);
  assert.equal(openaiCompat.outputInclusive, 250);
  assert.equal(openaiCompat.reasoning, 75);

  const geminiNative = normalizeQwenUsageMetadata({
    promptTokenCount: 400,
    cachedContentTokenCount: 100,
    candidatesTokenCount: 250,
    thoughtsTokenCount: 75,
    totalTokenCount: 725,
  });
  assert.equal(geminiNative.thoughtsInCandidates, false);
  assert.equal(geminiNative.outputInclusive, 325);
  assert.equal(geminiNative.reasoning, 75);
});

test("Command Code handles /rewind pruning, fail-open broken chains, checkpoints skip, costUsd: 0.0, fork dedup, and -free models", async (t) => {
  _clearCliLogParserCache();
  const home = await makeTempDir(t, "commandcode-test-");
  const ccRoot = join(home, ".commandcode");
  const slugDir = join(ccRoot, "projects", "workspace-slug");
  await mkdir(slugDir, { recursive: true });

  const now = fixedNoon();
  const ts1 = new Date(now - 3 * HOUR_MS).toISOString();
  const ts2 = new Date(now - 2 * HOUR_MS).toISOString();
  const ts3 = new Date(now - HOUR_MS).toISOString();

  // Default model fallback from `<projectsParent>/config.json`.
  await writeFile(
    join(ccRoot, "config.json"),
    JSON.stringify({ model: "laguna/laguna-s-2.1-free" }),
  );

  // Snapshot stream `*.checkpoints.jsonl` MUST be explicitly skipped.
  await writeFile(
    join(slugDir, "sess-1.checkpoints.jsonl"),
    JSON.stringify({
      type: "message",
      id: "cp-1",
      parentId: null,
      timestamp: ts1,
      model: "anthropic/claude-opus-4-6",
      message: { role: "assistant" },
      usage: { inputTokens: 999999, outputTokens: 999999, costUsd: 50 },
    }) + "\n",
  );

  // 1) Main v3 transcript with `/rewind` pruning, model_change, explicit `costUsd: 0.0`,
  //    all-zero turn dropped, and per-request billed zero-token turn preserved.
  const mainLines = [
    JSON.stringify({ type: "session", version: 3, id: "cc-sess-1" }),
    JSON.stringify({
      type: "message",
      id: "u1",
      parentId: "",
      timestamp: ts1,
      message: { role: "user", content: "TOP_SECRET_CC_PROMPT" },
    }),
    // Uses config.json default `laguna/laguna-s-2.1-free` (-free MUST NOT be stripped!).
    // inputTokens=1000 includes cacheRead=300 & cacheWrite=100 -> uncached=600, input=1000, output=200, total=1200.
    JSON.stringify({
      type: "message",
      id: "a1",
      parentId: "u1",
      timestamp: ts1,
      message: { role: "assistant", content: "TOP_SECRET_CC_REPLY" },
      usage: {
        inputTokens: 1000,
        outputTokens: 200,
        cacheReadTokens: 300,
        cacheWriteTokens: 100,
        costUsd: 0.0,
      },
    }),
    // Abandoned branch after a1 -> MUST BE PRUNED by /rewind walk!
    JSON.stringify({
      type: "message",
      id: "u2-old",
      parentId: "a1",
      timestamp: ts2,
      message: { role: "user" },
    }),
    JSON.stringify({
      type: "message",
      id: "a2-abandoned",
      parentId: "u2-old",
      timestamp: ts2,
      message: { role: "assistant" },
      usage: { inputTokens: 88888, outputTokens: 11111, costUsd: 9.99 },
    }),
    // Model switch + rewound active branch starting back at `a1`.
    JSON.stringify({
      type: "model_change",
      timestamp: ts3,
      model: "minimax/MiniMax-M3-Free",
    }),
    JSON.stringify({
      type: "message",
      id: "u2-active",
      parentId: "a1",
      timestamp: ts3,
      message: { role: "user" },
    }),
    // Reported-zero turn with no cost -> dropped!
    JSON.stringify({
      type: "message",
      id: "a2-zero",
      parentId: "u2-active",
      timestamp: ts3,
      message: { role: "assistant" },
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    }),
    // Active assistant turn on MiniMax-M3-Free with explicit `costUsd: 0.0`.
    JSON.stringify({
      type: "message",
      id: "a2-active",
      parentId: "a2-zero",
      timestamp: ts3,
      message: { role: "assistant" },
      usage: { inputTokens: 500, outputTokens: 100, cacheReadTokens: 100, cacheWriteTokens: 0, costUsd: 0.0 },
    }),
    // Per-request billed zero-token turn (`costUsd > 0.0`) -> kept!
    JSON.stringify({
      type: "message",
      id: "a3-billed",
      parentId: "a2-active",
      timestamp: ts3,
      model: "openai/gpt-5.4",
      message: { role: "assistant" },
      usage: { inputTokens: 0, outputTokens: 0, costUsd: 0.02 },
    }),
  ];
  await writeFile(join(slugDir, "sess-1.jsonl"), mainLines.join("\n") + "\n");

  // 2) Forked copy of the shared prefix (`u1`, `a1`) with a DIFFERENT file mtime ->
  //    fork dedup `<entry.id>:<entryTimestampMs>` MUST collapse `a1` across files!
  const forkPath = join(slugDir, "sess-1-fork.jsonl");
  await writeFile(
    forkPath,
    [
      JSON.stringify({ type: "session", version: 3, id: "cc-sess-fork" }),
      mainLines[1],
      mainLines[2],
    ].join("\n") + "\n",
  );
  const olderTime = new Date(now - 10_000);
  await utimes(forkPath, olderTime, olderTime);

  // 3) Broken-chain transcript -> MUST FAIL-OPEN (keep all turns rather than truncating billed history).
  await writeFile(
    join(slugDir, "sess-broken-chain.jsonl"),
    [
      JSON.stringify({ type: "session", version: 3, id: "cc-sess-broken" }),
      JSON.stringify({
        type: "message",
        id: "b1",
        parentId: null,
        timestamp: ts2,
        model: "anthropic/claude-sonnet-4-6",
        message: { role: "assistant" },
        usage: { inputTokens: 400, outputTokens: 100, cacheReadTokens: 50, cacheWriteTokens: 0, costUsd: 0.01 },
      }),
      JSON.stringify({
        type: "message",
        id: "b2",
        parentId: "missing-ancestor-id",
        timestamp: ts3,
        model: "anthropic/claude-sonnet-4-6",
        message: { role: "assistant" },
        usage: { inputTokens: 300, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.005 },
      }),
    ].join("\n") + "\n",
  );

  const estimates = await estimateCommandCodeTokenEstimates({ HOME: home }, { now });
  assert.equal(estimates.length, 2);
  const [today] = estimates;
  assert.equal(today.estimated, false);

  // Kept turns:
  //   a1 (laguna-s-2.1-free): 600 uncached + 300 read + 100 write = 1000 in, 200 out = 1200, cost=0.0
  //   a2-active (MiniMax-M3-Free): 400 uncached + 100 read = 500 in, 100 out = 600, cost=0.0
  //   a3-billed (gpt-5.4): 0 tokens, cost=0.02
  //   b1 + b2 (claude-sonnet-4-6, fail-open): 650 uncached + 50 read = 700 in, 150 out = 850, cost=0.015
  assert.equal(today.totalTokens, 1200 + 600 + 850);
  assert.equal(today.uncachedInputTokens, 600 + 400 + 350 + 300);
  assert.equal(today.cachedInputTokens, 300 + 100 + 50);
  assert.equal(today.cacheWriteTokens, 100);
  assert.equal(today.inputTokens, 2200);
  assert.equal(today.outputTokens, 450);
  assert.equal(today.providerReportedCostUsd, 0.035);
  assert.equal(today.providerReportedCostComplete, true);

  const laguna = today.models.find((m) => m.label === "laguna-s-2.1-free");
  assert.ok(laguna, "-free suffix must NEVER be stripped");
  assert.equal(laguna.providerHint, "laguna");
  assert.equal(laguna.providerReportedCostUsd, 0);
  assert.equal(laguna.providerReportedCostComplete, true);

  const minimax = today.models.find((m) => m.label === "MiniMax-M3-Free");
  assert.ok(minimax, "-Free suffix must NEVER be stripped");
  assert.equal(minimax.providerHint, "minimax");
  assert.equal(minimax.providerReportedCostUsd, 0);
  assert.equal(minimax.providerReportedCostComplete, true);

  const gpt = today.models.find((m) => m.label === "gpt-5.4");
  assert.ok(gpt, "per-request billed zero-token turn should be preserved");
  assert.equal(gpt.estimatedTokens, 0);
  assert.equal(gpt.providerReportedCostUsd, 0.02);

  // Verify BurnBoard league collector safely skips zero-token turn (BurnBoard requires total > 0).
  const league = createLeagueCollector(now - 7 * DAY_MS);
  await scanExtraCliLogs("command-code", { HOME: home }, now, league);
  assert.ok(league.rows.every((row) => row.total > 0));
  assert.equal(
    league.rows.reduce((sum, r) => sum + r.total, 0),
    2650,
  );

  // Verify canonicalizeCommandCodeModel helper directly.
  assert.deepEqual(canonicalizeCommandCodeModel("openrouter/minimax/MiniMax-M3-Free"), {
    model: "MiniMax-M3-Free",
    providerHint: "openrouter",
  });

  const serialized = JSON.stringify(estimates);
  assert.doesNotMatch(serialized, /TOP_SECRET|workspace-slug|cc-sess-1/);
});

test("Symlinks are rejected and marked approximate across all 4 parsers", async (t) => {
  _clearCliLogParserCache();
  const home = await makeTempDir(t, "symlink-sec-");
  const external = await makeTempDir(t, "symlink-target-");
  const now = fixedNoon();
  const ts = new Date(now - HOUR_MS).toISOString();

  // Create external target files that must NEVER be read via symlinks.
  const extJson = join(external, "secret.json");
  await writeFile(
    extJson,
    JSON.stringify({
      sessionId: "ext",
      messages: [
        { timestamp: ts, model: "gemini-2.5-pro", tokens: { input: 50000, output: 1000 } },
      ],
    }),
  );
  const extJsonl = join(external, "secret.jsonl");
  await writeFile(
    extJsonl,
    JSON.stringify({
      type: "assistant",
      sessionId: "ext-q",
      model: "qwen3-max",
      timestamp: ts,
      usageMetadata: { promptTokenCount: 50000, candidatesTokenCount: 1000, totalTokenCount: 51000 },
    }) + "\n",
  );
  const extCc = join(external, "secret-cc.jsonl");
  await writeFile(
    extCc,
    JSON.stringify({
      type: "message",
      id: "ext-m1",
      parentId: null,
      timestamp: ts,
      model: "openai/gpt-5.4",
      message: { role: "assistant" },
      usage: { inputTokens: 50000, outputTokens: 1000 },
    }) + "\n",
  );
  const extDb = join(external, "opencode.db");
  const db = new DatabaseSync(extDb);
  db.exec(`
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT);
    INSERT INTO message VALUES ('ext-1', 'ext-s', '${JSON.stringify({
      id: "ext-1",
      role: "assistant",
      modelID: "gpt-5.4",
      tokens: { input: 50000, output: 1000, cache: { read: 0, write: 0 } },
      time: { created: now - HOUR_MS },
    })}');
  `);
  db.close();

  // Set up valid + symlinked entries for all 4 tools.
  const ocDir = join(home, ".local", "share", "opencode");
  await mkdir(ocDir, { recursive: true });
  await symlink(extDb, join(ocDir, "opencode-linked.db"));
  const validOcDb = new DatabaseSync(join(ocDir, "opencode.db"));
  validOcDb.exec(`
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT);
    INSERT INTO message VALUES ('ok-1', 'ok-s', '${JSON.stringify({
      id: "ok-1",
      role: "assistant",
      modelID: "gpt-5.4",
      tokens: { input: 100, output: 50, cache: { read: 0, write: 0 } },
      time: { created: now - HOUR_MS },
    })}');
  `);
  validOcDb.close();

  const gemDir = join(home, ".gemini", "tmp");
  await mkdir(gemDir, { recursive: true });
  await symlink(extJson, join(gemDir, "session-linked.json"));
  await writeFile(
    join(gemDir, "session-valid.json"),
    JSON.stringify({
      sessionId: "gem-ok",
      messages: [{ timestamp: ts, model: "gemini-2.5-pro", tokens: { input: 100, output: 50 } }],
    }),
  );

  const qwenDir = join(home, ".qwen", "projects", "p1", "chats");
  await mkdir(qwenDir, { recursive: true });
  await symlink(extJsonl, join(qwenDir, "linked.jsonl"));
  await writeFile(
    join(qwenDir, "valid.jsonl"),
    JSON.stringify({
      type: "assistant",
      sessionId: "q-ok",
      model: "qwen3-max",
      timestamp: ts,
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50, totalTokenCount: 150 },
    }) + "\n",
  );

  const ccDir = join(home, ".commandcode", "projects", "p1");
  await mkdir(ccDir, { recursive: true });
  await symlink(extCc, join(ccDir, "linked.jsonl"));
  await writeFile(
    join(ccDir, "valid.jsonl"),
    JSON.stringify({
      type: "message",
      id: "cc-ok-1",
      parentId: null,
      timestamp: ts,
      model: "openai/gpt-5.4",
      message: { role: "assistant" },
      usage: { inputTokens: 100, outputTokens: 50 },
    }) + "\n",
  );

  const env = { HOME: home };
  const summaries = await listExtraCliTokenSummaries(env, now);
  assert.equal(summaries.length, 4);
  for (const summary of summaries) {
    assert.equal(summary.partial, true, `${summary.id} must flag partial on symlink`);
    assert.equal(summary.tokenUsage.totalTokens, 150, `${summary.id} must not follow symlink`);
    assert.equal(summary.tokenUsage.estimated, true);
    assert.ok(summary.tokenUsage.coverageNote, `${summary.id} must include coverageNote`);
  }
});

test("Local CLI provider cards work passively with zero API keys, zero outbound calls, and today===0 + rolling_7d>0", async (t) => {
  _clearCliLogParserCache();
  const home = await makeTempDir(t, "local-providers-");
  const now = fixedNoon();
  const threeDaysAgoIso = new Date(now - 3 * DAY_MS).toISOString();

  // Fail loudly if ANY outbound fetch is attempted.
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("Local CLI collectors must never make outbound requests");
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const env = { HOME: home };

  // Before creating logs: synchronous hasLocalCliLogs returns false and cards return needs_configuration.
  for (const id of ["gemini-cli", "qwen-code", "command-code", "opencode"]) {
    const present = hasLocalCliLogs(id, env);
    assert.strictEqual(present, false);
  }
  const missingCard = await collectGeminiCliUsage(env, { now });
  assert.equal(missingCard.state, "needs_configuration");
  assert.equal(missingCard.sourceKind, "session_logs");
  assert.deepEqual(missingCard.windows, []);
  assert.equal(missingCard.tokenUsage, null);

  // Create logs with activity 3 days ago (today === 0, rolling_7d > 0) for all 4 tools.
  await mkdir(join(home, ".gemini", "tmp"), { recursive: true });
  await writeFile(join(home, ".gemini", "tmp", "session-empty.json"), "{}");
  assert.equal((await collectGeminiCliUsage(env, { now })).state, "needs_configuration");
  await writeFile(
    join(home, ".gemini", "tmp", "session-old.json"),
    JSON.stringify({
      sessionId: "gem-3d",
      messages: [
        { timestamp: threeDaysAgoIso, model: "gemini-2.5-pro", tokens: { input: 200, output: 100 } },
      ],
    }),
  );

  await mkdir(join(home, ".qwen", "projects", "p", "chats"), { recursive: true });
  await writeFile(
    join(home, ".qwen", "projects", "p", "chats", "c.jsonl"),
    JSON.stringify({
      type: "assistant",
      sessionId: "q-3d",
      model: "qwen3-coder-plus",
      timestamp: threeDaysAgoIso,
      usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 100, totalTokenCount: 300 },
    }) + "\n",
  );

  await mkdir(join(home, ".commandcode", "projects", "p"), { recursive: true });
  await writeFile(
    join(home, ".commandcode", "projects", "p", "s.jsonl"),
    JSON.stringify({
      type: "message",
      id: "cc-3d-1",
      parentId: null,
      timestamp: threeDaysAgoIso,
      model: "minimax/MiniMax-M3-Free",
      message: { role: "assistant" },
      usage: { inputTokens: 200, outputTokens: 100, costUsd: 0.0 },
    }) + "\n",
  );

  const ocDir = join(home, ".local", "share", "opencode");
  await mkdir(ocDir, { recursive: true });
  const ocDb = new DatabaseSync(join(ocDir, "opencode.db"));
  ocDb.exec(`
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT);
    INSERT INTO message VALUES ('oc-3d', 'oc-s', '${JSON.stringify({
      id: "oc-3d",
      role: "assistant",
      modelID: "claude-sonnet-4-6",
      tokens: { input: 200, output: 100, cache: { read: 0, write: 0 } },
      time: { created: now - 3 * DAY_MS },
    })}');
  `);
  ocDb.close();

  const cards = await Promise.all([
    collectGeminiCliUsage(env, { now }),
    collectQwenCodeUsage(env, { now }),
    collectCommandCodeUsage(env, { now }),
    collectOpenCodeLocalUsage(env, { now }),
  ]);

  assert.deepEqual(
    localCliProviderAdapters.map((adapter) => adapter.id).filter((id) => id !== "mcode").sort(),
    cards.map((card) => card.id).sort(),
  );
  for (const card of cards) {
    assert.strictEqual(hasLocalCliLogs(card.id, env), true);
    assert.equal(card.state, "ready", `${card.id} should be ready when rolling_7d > 0`);
    assert.equal(card.sourceKind, "session_logs");
    assert.deepEqual(card.windows, []);
    assert.equal(card.message, null);
    assert.ok(card.tokenUsage, `${card.id} should populate tokenUsage`);
    assert.equal(card.tokenUsage.periodId, "today");
    assert.equal(card.tokenUsage.totalTokens, 0);
    assert.ok(card.tokenUsage.assumption.length > 0);
    assert.deepEqual(
      card.tokenEstimates.map((e) => e.periodId),
      ["today", "rolling_7d"],
    );
    assert.equal(card.tokenEstimates[1].totalTokens, 300);
  }

  // Verify disable env flags suppress estimates and hasLocalCliLogs.
  assert.strictEqual(
    hasLocalCliLogs("gemini-cli", { HOME: home, USAGE_HUB_GEMINI_CLI_LOG_ESTIMATE: "off" }),
    false,
  );
  assert.deepEqual(
    await estimateOpenCodeTokenEstimates(
      { HOME: home, USAGE_HUB_OPENCODE_LOG_ESTIMATE: "0" },
      { now },
    ),
    [],
  );
});

test("Brand SVGs for Qwen and Command Code match BurnRings icon conventions", async () => {
  for (const [file, title] of [
    ["qwen.svg", "<title>Qwen</title>"],
    ["commandcode.svg", "<title>Command Code</title>"],
  ]) {
    const svg = await readFile(
      new URL(`../public/brands/${file}`, import.meta.url),
      "utf8",
    );
    assert.match(svg, /^<svg\b[^>]*fill="currentColor"/);
    assert.match(svg, /viewBox="0 0 24 24"/);
    assert.ok(svg.includes(title));
    assert.match(svg, /<path\b/);
    assert.match(svg, /<\/svg>$/);
  }
});

test("OpenCode handles dual v2+v1 tables in one DB, corrupt JSON rows, and read-only directory WAL DBs", async (t) => {
  _clearCliLogParserCache();
  const home = await makeTempDir(t, "opencode-ro-");
  const ocDir = join(home, ".local", "share", "opencode");
  await mkdir(ocDir, { recursive: true });
  const now = fixedNoon();

  // Create a single WAL DB containing BOTH session_message (no session_v2/session join table!)
  // AND v1 message table, plus one malformed JSON row.
  const dbPath = join(ocDir, "opencode.db");
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, data TEXT);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT);
    `);
    db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?)").run(
      "v2-good",
      "s1",
      "assistant",
      JSON.stringify({
        id: "v2-good",
        model: { id: "claude-opus-4-6", providerID: "anthropic" },
        tokens: { input: 200, output: 100, cache: { read: 50, write: 25 } },
        time: { created: now - HOUR_MS, completed: now - HOUR_MS + 1000 },
        cost: 0.01,
      }),
    );
    db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?)").run(
      "v2-corrupt",
      "s1",
      "assistant",
      "{not-valid-json",
    );
    db.prepare("INSERT INTO message VALUES (?, ?, ?)").run(
      "v1-only",
      "s2",
      JSON.stringify({
        id: "v1-only",
        role: "assistant",
        modelID: "gpt-5.4",
        tokens: { input: 300, output: 100, cache: { read: 0, write: 0 } },
        time: { created: now - HOUR_MS },
      }),
    );
  } finally {
    db.close();
  }

  // Lock the directory read-only to prove immutable read-only opening creates zero sidecars.
  if (process.platform !== "win32") {
    await chmod(ocDir, 0o555);
  }
  try {
    const estimates = await estimateOpenCodeTokenEstimates({ HOME: home }, { now });
    assert.equal(estimates.length, 2);
    const [today] = estimates;
    assert.equal(today.estimated, true, "corrupt JSON row must mark partial");
    assert.ok(today.coverageNote);
    // v2-good (200+50+25+100 = 375) + v1-only (300+100 = 400) = 775
    assert.equal(today.totalTokens, 775);
    assert.equal(today.durationMs, 1000);
  } finally {
    if (process.platform !== "win32") {
      await chmod(ocDir, 0o755).catch(() => {});
    }
  }
});

test("Oversized JSONL lines (>4 MiB) are dropped safely without OOM and cache invalidates on append", async (t) => {
  _clearCliLogParserCache();
  const home = await makeTempDir(t, "oversized-jsonl-");
  const qwenDir = join(home, ".qwen", "projects", "proj-big", "chats");
  await mkdir(qwenDir, { recursive: true });
  const now = fixedNoon();
  const ts = new Date(now - HOUR_MS).toISOString();

  const filePath = join(qwenDir, "session.jsonl");
  const hugePadding = "x".repeat(4 * 1024 * 1024 + 512);
  const initialContent =
    [
      // Oversized user line (no usageMetadata / assistant) -> dropped cleanly without flagging partial.
      `{"type":"user","content":"${hugePadding}"}`,
      JSON.stringify({
        type: "assistant",
        sessionId: "q-big",
        model: "qwen3-coder-plus",
        timestamp: ts,
        usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 100, totalTokenCount: 300 },
      }),
    ].join("\n") + "\n";
  await writeFile(filePath, initialContent);

  const first = await estimateQwenCodeTokenEstimates({ HOME: home }, { now });
  assert.equal(first[0].totalTokens, 300);
  assert.equal(first[0].estimated, false);

  // Append a second assistant line + an oversized assistant line -> cache must invalidate and mark partial.
  const appended =
    initialContent +
    JSON.stringify({
      type: "assistant",
      sessionId: "q-big",
      model: "qwen3-coder-plus",
      timestamp: ts,
      usageMetadata: { promptTokenCount: 150, candidatesTokenCount: 50, totalTokenCount: 200 },
    }) +
    "\n" +
    `{"type":"assistant","usageMetadata":{"promptTokenCount":999},"blob":"${hugePadding}"}\n`;
  await writeFile(filePath, appended);

  const second = await estimateQwenCodeTokenEstimates({ HOME: home }, { now: now + 1000 });
  assert.equal(second[0].totalTokens, 500);
  assert.equal(second[0].estimated, true);
  assert.ok(second[0].coverageNote);
});

test("Local CLI provider cards survive outboundSnapshot and sanitizeRemoteSnapshot cleanly", async (t) => {
  _clearCliLogParserCache();
  const home = await makeTempDir(t, "outbound-cli-");
  const now = fixedNoon();
  const ts = new Date(now - HOUR_MS).toISOString();

  await mkdir(join(home, ".gemini", "tmp"), { recursive: true });
  await writeFile(
    join(home, ".gemini", "tmp", "session-1.json"),
    JSON.stringify({
      sessionId: "gem-out",
      messages: [{ timestamp: ts, model: "gemini-2.5-pro", tokens: { input: 500, cached: 100, output: 100, total: 600 } }],
    }),
  );
  await mkdir(join(home, ".qwen", "projects", "p", "chats"), { recursive: true });
  await writeFile(
    join(home, ".qwen", "projects", "p", "chats", "s.jsonl"),
    JSON.stringify({
      type: "assistant",
      sessionId: "q-out",
      model: "qwen3-max",
      timestamp: ts,
      usageMetadata: { promptTokenCount: 400, candidatesTokenCount: 100, totalTokenCount: 500 },
    }) + "\n",
  );
  await mkdir(join(home, ".commandcode", "projects", "p"), { recursive: true });
  await writeFile(
    join(home, ".commandcode", "projects", "p", "s.jsonl"),
    JSON.stringify({
      type: "message",
      id: "cc-out",
      parentId: null,
      timestamp: ts,
      model: "minimax/MiniMax-M3-Free",
      message: { role: "assistant" },
      usage: { inputTokens: 300, outputTokens: 100, costUsd: 0.0 },
    }) + "\n",
  );
  const ocDir = join(home, ".local", "share", "opencode");
  await mkdir(ocDir, { recursive: true });
  const db = new DatabaseSync(join(ocDir, "opencode.db"));
  db.exec(`
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT);
    INSERT INTO message VALUES ('oc-out', 's', '${JSON.stringify({
      id: "oc-out",
      role: "assistant",
      modelID: "claude-sonnet-4-6",
      tokens: { input: 250, output: 50, cache: { read: 50, write: 0 } },
      time: { created: now - HOUR_MS },
    })}');
  `);
  db.close();

  const env = { HOME: home };
  const providers = await Promise.all([
    collectGeminiCliUsage(env, { now }),
    collectQwenCodeUsage(env, { now }),
    collectCommandCodeUsage(env, { now }),
    collectOpenCodeLocalUsage(env, { now }),
  ]);

  const rawSnapshot = {
    generatedAt: new Date(now).toISOString(),
    collector: { version: "0.0.0", state: "online", startedAt: new Date(now).toISOString(), host: "secret-mac.local" },
    providers,
  };
  const outgoing = outboundSnapshot(rawSnapshot);
  const sanitized = sanitizeRemoteSnapshot(outgoing);
  assert.ok(sanitized, "sanitizeRemoteSnapshot should accept local CLI provider cards");
  assert.equal(sanitized.providers.length, 4);
  for (const p of sanitized.providers) {
    assert.equal(p.state, "ready");
    assert.ok(p.tokenUsage && p.tokenUsage.totalTokens > 0, `${p.id} tokenUsage survived remote gate`);
  }
  assert.doesNotMatch(JSON.stringify(sanitized), /secret-mac/);

  await assert.rejects(
    () => scanExtraCliLogs("unknown-cli", env, now, createLeagueCollector(0)),
    /Unsupported extra CLI source/,
  );
});
