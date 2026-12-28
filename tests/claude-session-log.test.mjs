import assert from "node:assert/strict";
import {
  appendFile,
  mkdtemp,
  mkdir,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  _cacheStats,
  claudeProjectsDir,
  estimateClaudeSessionLogTokenEstimates,
} from "../collector/claude-session-log.mjs";
import { collectClaudeCodeUsage } from "../collector/providers/claude-code.mjs";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const WEEK_SECONDS = 604_800;

let syntheticId = 0;

function assistantLine(
  timestamp,
  {
    requestId = `req-${(syntheticId += 1)}`,
    messageId,
    uuid = `uuid-${(syntheticId += 1)}`,
    model = "claude-test-model",
    sessionId = "session-1",
    sidechain = false,
    input = 0,
    cacheCreate = 0,
    cacheRead = 0,
    output = 0,
  } = {},
) {
  return JSON.stringify({
    parentUuid: null,
    isSidechain: sidechain,
    sessionId,
    type: "assistant",
    uuid,
    timestamp: new Date(timestamp).toISOString(),
    requestId,
    message: {
      ...(messageId ? { id: messageId } : {}),
      type: "message",
      role: "assistant",
      model,
      usage: {
        input_tokens: input,
        cache_creation_input_tokens: cacheCreate,
        cache_read_input_tokens: cacheRead,
        output_tokens: output,
      },
    },
  });
}

async function withClaudeConfigDir(files, run) {
  const configDir = await mkdtemp(join(tmpdir(), "usage-hub-claude-logs-"));
  try {
    const projectDir = join(configDir, "projects", "-Users-synthetic-project");
    await mkdir(projectDir, { recursive: true });
    for (const [name, lines] of Object.entries(files)) {
      await writeFile(join(projectDir, name), `${lines.join("\n")}\n`);
    }
    return await run(configDir, projectDir);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
}

function fixedNoon() {
  const now = new Date();
  now.setHours(12, 0, 0, 0);
  return now.getTime();
}

test("deduplicates repeated logs of the same API call, keeping the last occurrence", async () => {
  const now = fixedNoon();
  const recent = now - 30 * 60_000;
  const estimates = await withClaudeConfigDir(
    {
      "session-1.jsonl": [
        assistantLine(recent, {
          requestId: "req-dup",
          messageId: "msg-dup",
          input: 100,
          cacheRead: 40,
          output: 10,
        }),
        assistantLine(recent, {
          requestId: "req-dup",
          messageId: "msg-dup",
          input: 100,
          cacheRead: 40,
          output: 50,
        }),
        assistantLine(recent, {
          requestId: "req-other",
          messageId: "msg-other",
          input: 10,
          cacheCreate: 6,
          output: 5,
        }),
      ],
    },
    (configDir) =>
      estimateClaudeSessionLogTokenEstimates(
        { CLAUDE_CONFIG_DIR: configDir },
        now,
      ),
  );

  const rolling = estimates.find((estimate) => estimate.periodId === "rolling_7d");
  assert.equal(rolling.basis, "session_logs");
  assert.equal(rolling.scope, "local_device");
  assert.equal(rolling.estimated, false);
  // msg-dup counts once with its final usage: input 100 + cacheRead 40,
  // output 50. msg-other adds input 10 + cacheCreate 6, output 5.
  assert.equal(rolling.inputTokens, 156);
  assert.equal(rolling.outputTokens, 55);
  assert.equal(rolling.cachedInputTokens, 40);
  assert.equal(rolling.cacheWriteTokens, 6);
  assert.equal(rolling.models[0].cacheWriteTokens, 6);
  assert.equal(rolling.totalTokens, 211);
  assert.equal(rolling.sessionCount, 1);
  assert.deepEqual(
    rolling.models.map((model) => [model.id, model.estimatedTokens]),
    [["claude-log-claude-test-model", 211]],
  );
});

test("includes subagent sidechain turns in the totals", async () => {
  const now = fixedNoon();
  const recent = now - HOUR_MS;
  const estimates = await withClaudeConfigDir(
    {
      "session-1.jsonl": [
        assistantLine(recent, { messageId: "msg-main", input: 100, output: 20 }),
        assistantLine(recent, {
          messageId: "msg-side",
          sidechain: true,
          input: 300,
          output: 40,
        }),
      ],
    },
    (configDir) =>
      estimateClaudeSessionLogTokenEstimates(
        { CLAUDE_CONFIG_DIR: configDir },
        now,
      ),
  );

  const rolling = estimates.find((estimate) => estimate.periodId === "rolling_7d");
  assert.equal(rolling.totalTokens, 460);
  assert.equal(rolling.inputTokens, 400);
  assert.equal(rolling.outputTokens, 60);
});

test("skips synthetic models and records without a usable usage block", async () => {
  const now = fixedNoon();
  const recent = now - HOUR_MS;
  const estimates = await withClaudeConfigDir(
    {
      "session-1.jsonl": [
        assistantLine(recent, { messageId: "msg-real", input: 50, output: 5 }),
        assistantLine(recent, {
          messageId: "msg-synthetic",
          model: "<synthetic>",
          input: 9_999,
          output: 9_999,
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: new Date(recent).toISOString(),
          uuid: "uuid-null-usage",
          message: { model: "claude-test-model", usage: null },
        }),
        JSON.stringify({
          type: "user",
          timestamp: new Date(recent).toISOString(),
          uuid: "uuid-user",
          message: { usage: { input_tokens: 7_777 } },
        }),
        '{broken "usage" line',
      ],
    },
    (configDir) =>
      estimateClaudeSessionLogTokenEstimates(
        { CLAUDE_CONFIG_DIR: configDir },
        now,
      ),
  );

  const rolling = estimates.find((estimate) => estimate.periodId === "rolling_7d");
  assert.equal(rolling.totalTokens, 55);
  assert.equal(rolling.estimated, false);
});

test("separates today from the rolling week at the local midnight boundary", async () => {
  const now = fixedNoon();
  const todayStart = new Date(now);
  todayStart.setHours(0, 0, 0, 0);
  const beforeMidnight = todayStart.getTime() - HOUR_MS;
  const afterMidnight = todayStart.getTime() + HOUR_MS;
  const estimates = await withClaudeConfigDir(
    {
      "session-1.jsonl": [
        assistantLine(beforeMidnight, {
          messageId: "msg-yesterday",
          input: 1_000,
          output: 100,
        }),
        assistantLine(afterMidnight, {
          messageId: "msg-today",
          input: 200,
          cacheRead: 80,
          output: 30,
        }),
      ],
    },
    (configDir) =>
      estimateClaudeSessionLogTokenEstimates(
        { CLAUDE_CONFIG_DIR: configDir },
        now,
      ),
  );

  const today = estimates.find((estimate) => estimate.periodId === "today");
  const rolling = estimates.find((estimate) => estimate.periodId === "rolling_7d");
  assert.equal(today.totalTokens, 310);
  assert.equal(today.inputTokens, 280);
  assert.equal(today.cachedInputTokens, 80);
  assert.equal(today.outputTokens, 30);
  assert.equal(today.periodStartAt, todayStart.toISOString());
  assert.equal(rolling.totalTokens, 1_410);
  assert.equal(rolling.periodSeconds, WEEK_SECONDS);
  assert.equal(
    rolling.periodStartAt,
    new Date(now - WEEK_SECONDS * 1000).toISOString(),
  );
});

test("nothing used yet today is a zero, and no usage at all is no estimate", async () => {
  const now = fixedNoon();
  const yesterday = now - 18 * HOUR_MS;
  const read = (files) => withClaudeConfigDir(files, (configDir) =>
    estimateClaudeSessionLogTokenEstimates({ CLAUDE_CONFIG_DIR: configDir }, now));

  const [today, rolling] = await read({
    "session-1.jsonl": [assistantLine(yesterday, { messageId: "msg-yesterday", input: 1_000, output: 100 })],
  });
  assert.equal(today.periodId, "today");
  assert.equal(today.totalTokens, 0);
  assert.deepEqual(today.models, []);
  assert.equal(rolling.totalTokens, 1_100);

  // Logs with nothing in them say nothing about today either.
  assert.deepEqual(await read({ "session-1.jsonl": [] }), []);
});

test("a project folder that is a link is read like any other, once", { skip: process.platform === "win32" }, async () => {
  const now = fixedNoon();
  const elsewhere = await mkdtemp(join(tmpdir(), "usage-hub-linked-project-"));
  try {
    await writeFile(join(elsewhere, "session-2.jsonl"),
      `${assistantLine(now - HOUR_MS, { messageId: "msg-linked", input: 5_000 })}\n`);
    const estimates = await withClaudeConfigDir(
      { "session-1.jsonl": [assistantLine(now - HOUR_MS, { messageId: "msg-plain", input: 100 })] },
      async (configDir) => {
        const projects = join(configDir, "projects");
        await symlink(elsewhere, join(projects, "linked"));
        // A link back up the tree, and one to nowhere: neither loops, fails or marks the total approximate.
        await symlink(projects, join(elsewhere, "back"));
        await symlink(join(elsewhere, "gone"), join(projects, "dangling"));
        return estimateClaudeSessionLogTokenEstimates({ CLAUDE_CONFIG_DIR: configDir }, now);
      },
    );
    const today = estimates.find((estimate) => estimate.periodId === "today");
    assert.equal(today.totalTokens, 5_100);
    assert.equal(today.estimated, false);
  } finally {
    await rm(elsewhere, { recursive: true, force: true });
  }
});

test("what a League scan parsed is let go ten minutes after the last one", async (t) => {
  const now = fixedNoon();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await withClaudeConfigDir(
    { "session-1.jsonl": [assistantLine(now - HOUR_MS, { messageId: "msg-1", input: 100 })] },
    async (configDir) => {
      const scan = async () => {
        await estimateClaudeSessionLogTokenEstimates({ CLAUDE_CONFIG_DIR: configDir }, now, { since: 0, add() {} });
        return _cacheStats();
      };
      assert.equal((await scan()).misses, 1);
      t.mock.timers.tick(9 * 60_000);
      assert.equal((await scan()).hits, 1);
      // Each scan starts the wait again.
      t.mock.timers.tick(9 * 60_000);
      assert.equal((await scan()).hits, 1);
      t.mock.timers.tick(10 * 60_000);
      assert.equal((await scan()).misses, 1);
    },
  );
});

test("skips files whose mtime is older than the eight-day pre-filter window", async () => {
  const now = fixedNoon();
  const recent = now - HOUR_MS;
  const estimates = await withClaudeConfigDir(
    {
      "session-fresh.jsonl": [
        assistantLine(recent, { messageId: "msg-fresh", input: 100, output: 10 }),
      ],
      "session-stale.jsonl": [
        assistantLine(recent, {
          messageId: "msg-stale",
          input: 500_000,
          output: 500_000,
        }),
      ],
    },
    async (configDir, projectDir) => {
      const staleSeconds = (now - 10 * DAY_MS) / 1000;
      await utimes(
        join(projectDir, "session-stale.jsonl"),
        staleSeconds,
        staleSeconds,
      );
      return estimateClaudeSessionLogTokenEstimates(
        { CLAUDE_CONFIG_DIR: configDir },
        now,
      );
    },
  );

  const rolling = estimates.find((estimate) => estimate.periodId === "rolling_7d");
  assert.equal(rolling.totalTokens, 110);
  assert.equal(rolling.estimated, false);
});

test("marks estimates as approximate when a session log cannot be read", async () => {
  const now = fixedNoon();
  const recent = now - HOUR_MS;
  const estimates = await withClaudeConfigDir(
    {
      "session-good.jsonl": [
        assistantLine(recent, { messageId: "msg-good", input: 100, output: 10 }),
      ],
    },
    async (configDir, projectDir) => {
      await symlink(
        join(projectDir, "missing-target.jsonl"),
        join(projectDir, "broken.jsonl"),
      );
      return estimateClaudeSessionLogTokenEstimates(
        { CLAUDE_CONFIG_DIR: configDir },
        now,
      );
    },
  );

  assert.equal(estimates.length, 2);
  for (const estimate of estimates) {
    assert.equal(estimate.estimated, true);
    assert.match(estimate.assumption, /approximate/);
    // The reason is also sent by itself, for a client to show beside the figure.
    assert.match(estimate.coverageNote, /^Some session log files could not be read/);
  }
  const rolling = estimates.find((estimate) => estimate.periodId === "rolling_7d");
  assert.equal(rolling.totalTokens, 110);
});

test("can be disabled with the USAGE_HUB_CLAUDE_LOG_ESTIMATE toggle", async () => {
  const now = fixedNoon();
  const estimates = await withClaudeConfigDir(
    {
      "session-1.jsonl": [
        assistantLine(now - HOUR_MS, { messageId: "msg-1", input: 10, output: 1 }),
      ],
    },
    (configDir) =>
      estimateClaudeSessionLogTokenEstimates(
        { CLAUDE_CONFIG_DIR: configDir, USAGE_HUB_CLAUDE_LOG_ESTIMATE: "off" },
        now,
      ),
  );

  assert.deepEqual(estimates, []);
});

test("serves warm scans from the per-file cache with identical estimates", async () => {
  const now = fixedNoon();
  const recent = now - HOUR_MS;
  await withClaudeConfigDir(
    {
      "session-1.jsonl": [
        assistantLine(recent, { messageId: "msg-a", input: 100, output: 10 }),
      ],
      "session-2.jsonl": [
        assistantLine(recent, { messageId: "msg-b", input: 200, output: 20 }),
      ],
    },
    async (configDir) => {
      const env = { CLAUDE_CONFIG_DIR: configDir };
      const cold = await estimateClaudeSessionLogTokenEstimates(env, now);
      const coldStats = _cacheStats();
      assert.equal(coldStats.files, 2);
      assert.equal(coldStats.misses, 2);
      assert.equal(coldStats.hits, 0);

      const warm = await estimateClaudeSessionLogTokenEstimates(env, now);
      const warmStats = _cacheStats();
      assert.equal(warmStats.files, 2);
      assert.equal(warmStats.hits, 2);
      assert.equal(warmStats.misses, 0);
      // Correctness invariant: cached records must aggregate to exactly the
      // same estimates a from-disk scan produces.
      assert.deepEqual(warm, cold);
    },
  );
});

test("re-parses only files that changed and folds in their new totals", async () => {
  const now = fixedNoon();
  const recent = now - HOUR_MS;
  await withClaudeConfigDir(
    {
      "session-1.jsonl": [
        assistantLine(recent, { messageId: "msg-a", input: 100, output: 10 }),
      ],
      "session-2.jsonl": [
        assistantLine(recent, { messageId: "msg-b", input: 200, output: 20 }),
      ],
    },
    async (configDir, projectDir) => {
      const env = { CLAUDE_CONFIG_DIR: configDir };
      await estimateClaudeSessionLogTokenEstimates(env, now);

      await appendFile(
        join(projectDir, "session-2.jsonl"),
        `${assistantLine(recent, { messageId: "msg-c", input: 40, output: 4 })}\n`,
      );
      const estimates = await estimateClaudeSessionLogTokenEstimates(env, now);
      const stats = _cacheStats();
      assert.equal(stats.hits, 1);
      assert.equal(stats.misses, 1);
      const rolling = estimates.find(
        (estimate) => estimate.periodId === "rolling_7d",
      );
      assert.equal(rolling.totalTokens, 374);
      assert.equal(rolling.inputTokens, 340);
      assert.equal(rolling.outputTokens, 34);
    },
  );
});

test("evicts cache entries for files that leave the mtime window", async () => {
  const now = fixedNoon();
  const recent = now - HOUR_MS;
  await withClaudeConfigDir(
    {
      "session-keep.jsonl": [
        assistantLine(recent, { messageId: "msg-keep", input: 100, output: 10 }),
      ],
      "session-age-out.jsonl": [
        assistantLine(recent, { messageId: "msg-old", input: 500, output: 50 }),
      ],
    },
    async (configDir, projectDir) => {
      const env = { CLAUDE_CONFIG_DIR: configDir };
      await estimateClaudeSessionLogTokenEstimates(env, now);
      assert.equal(_cacheStats().files, 2);

      const staleSeconds = (now - 10 * DAY_MS) / 1000;
      await utimes(
        join(projectDir, "session-age-out.jsonl"),
        staleSeconds,
        staleSeconds,
      );
      const estimates = await estimateClaudeSessionLogTokenEstimates(env, now);
      const stats = _cacheStats();
      assert.equal(stats.files, 1);
      assert.equal(stats.hits, 1);
      assert.equal(stats.misses, 0);
      const rolling = estimates.find(
        (estimate) => estimate.periodId === "rolling_7d",
      );
      assert.equal(rolling.totalTokens, 110);
    },
  );
});

test("a very long line that cannot hold usage leaves the total exact", async () => {
  const now = fixedNoon();
  const recent = now - HOUR_MS;
  // A pasted image or a large tool result: Claude Code keeps both in "user"
  // records, and they do reach several megabytes.
  const pasted = JSON.stringify({
    parentUuid: null, isSidechain: false, sessionId: "session-1", type: "user",
    message: { role: "user", content: [{ type: "image", source: { data: "A".repeat(4.6 * 1024 * 1024) } }] },
  });
  const read = async (lines) => (await withClaudeConfigDir({ "session-1.jsonl": lines }, (configDir) =>
    estimateClaudeSessionLogTokenEstimates({ CLAUDE_CONFIG_DIR: configDir }, now)))
    .find((estimate) => estimate.periodId === "rolling_7d");
  const answer = assistantLine(recent, { messageId: "msg-ok", input: 100, output: 10 });

  const exact = await read([answer, pasted]);
  assert.deepEqual([exact.totalTokens, exact.estimated], [110, false]);
  // A long line of unknown kind may have been an answer.
  const unknown = await read([answer, "\u0000".repeat(4.6 * 1024 * 1024)]);
  assert.deepEqual([unknown.totalTokens, unknown.estimated], [110, true]);
});

test("a record with an impossible token count is skipped, not shown as the total", async () => {
  const now = fixedNoon();
  const recent = now - HOUR_MS;
  await withClaudeConfigDir(
    {
      "session-1.jsonl": [
        assistantLine(recent, { messageId: "msg-ok", input: 100, output: 10 }),
        // One damaged digit run would otherwise be "50T tokens today".
        assistantLine(recent, { messageId: "msg-damaged", input: 5e13, output: 10 }),
        assistantLine(recent, { messageId: "msg-unsafe", input: 5, cacheRead: 2 ** 60 }),
      ],
    },
    async (configDir) => {
      const rolling = (await estimateClaudeSessionLogTokenEstimates({ CLAUDE_CONFIG_DIR: configDir }, now))
        .find((estimate) => estimate.periodId === "rolling_7d");
      assert.equal(rolling.totalTokens, 110);
      assert.equal(rolling.estimated, true);
      assert.match(rolling.assumption, /impossible token count/);
    },
  );
});

test("an answer repeated by a resumed session stays with the session that logged it first", async () => {
  const now = fixedNoon();
  const first = now - 3 * HOUR_MS;
  const turn = (sessionId, id, at) => assistantLine(at, { requestId: `req-${id}`, messageId: id, sessionId, input: 1000, output: 100 });
  // The League saves its history per session. Moved to the new session, the
  // two earlier answers were counted under both. Folder order must not decide
  // it, so each name order is tried.
  for (const [older, newer] of [["aaa", "zzz"], ["zzz", "aaa"]]) {
    await withClaudeConfigDir(
      {
        [`${older}.jsonl`]: [turn(older, "msg-1", first), turn(older, "msg-2", first + 1000)],
        [`${newer}.jsonl`]: [turn(newer, "msg-1", first), turn(newer, "msg-2", first + 1000), turn(newer, "msg-3", now - HOUR_MS)],
      },
      async (configDir, projectDir) => {
        await utimes(join(projectDir, `${older}.jsonl`), new Date(first + 2000), new Date(first + 2000));
        await utimes(join(projectDir, `${newer}.jsonl`), new Date(now), new Date(now));
        const bySession = {};
        const league = { since: now - 24 * HOUR_MS, add: (session, _at, _model, total) => {
          bySession[session] = (bySession[session] ?? 0) + total;
        } };
        await estimateClaudeSessionLogTokenEstimates({ CLAUDE_CONFIG_DIR: configDir }, now, league);
        assert.deepEqual(bySession, { [older]: 2200, [newer]: 1100 });
        assert.equal(league.partial, false);
      },
    );
  }
});

test("skips oversized lines and marks the estimate approximate", async () => {
  const now = fixedNoon();
  const recent = now - HOUR_MS;
  const oversizedLine =
    assistantLine(recent, {
      messageId: "msg-huge",
      input: 999_999,
      output: 999_999,
    }) + " ".repeat(4 * 1024 * 1024);
  await withClaudeConfigDir(
    {
      "session-1.jsonl": [
        assistantLine(recent, { messageId: "msg-ok", input: 100, output: 10 }),
        oversizedLine,
      ],
    },
    async (configDir) => {
      const env = { CLAUDE_CONFIG_DIR: configDir };
      const estimates = await estimateClaudeSessionLogTokenEstimates(env, now);
      const rolling = estimates.find(
        (estimate) => estimate.periodId === "rolling_7d",
      );
      assert.equal(rolling.totalTokens, 110);
      assert.equal(rolling.estimated, true);
      assert.match(rolling.assumption, /4 MB/);
      assert.match(rolling.assumption, /approximate/);

      // The skipped-line count is cached with the file, so a warm scan must
      // still report the estimate as approximate.
      const warm = await estimateClaudeSessionLogTokenEstimates(env, now);
      assert.equal(_cacheStats().hits, 1);
      assert.deepEqual(warm, estimates);
    },
  );
});

test("reports needs_configuration when the projects directory is missing", async () => {
  const absentDir = join(tmpdir(), `usage-hub-absent-claude-${process.pid}`);
  assert.equal(claudeProjectsDir({ CLAUDE_CONFIG_DIR: absentDir }), join(absentDir, "projects"));

  const provider = await collectClaudeCodeUsage({ CLAUDE_CONFIG_DIR: absentDir });
  assert.equal(provider.id, "claude");
  assert.equal(provider.state, "needs_configuration");
  assert.match(provider.message, /Claude Code session logs not found/);
  assert.deepEqual(provider.windows, []);
  assert.equal(provider.balance, null);
  assert.equal(provider.tokenUsage, null);
  assert.deepEqual(provider.tokenEstimates, []);
});

test("reports ready with observed local tokens when session logs exist", async () => {
  const now = Date.now();
  const provider = await withClaudeConfigDir(
    {
      "session-1.jsonl": [
        assistantLine(now, {
          messageId: "msg-live",
          input: 120,
          cacheRead: 20,
          output: 30,
        }),
      ],
    },
    (configDir) => collectClaudeCodeUsage({ CLAUDE_CONFIG_DIR: configDir }),
  );

  assert.equal(provider.id, "claude");
  assert.equal(provider.name, "Claude Code");
  assert.equal(provider.shortName, "CL");
  assert.equal(provider.accent, "#D97757");
  assert.equal(provider.state, "ready");
  assert.equal(provider.message, null);
  assert.deepEqual(provider.windows, []);
  assert.equal(provider.balance, null);
  assert.equal(provider.tokenUsage.periodId, "today");
  assert.equal(provider.tokenUsage.totalTokens, 170);
  assert.deepEqual(
    provider.tokenEstimates.map((estimate) => estimate.periodId),
    ["today", "rolling_7d"],
  );
});

test("stays ready with an explanatory message when no recent usage exists", async () => {
  const provider = await withClaudeConfigDir(
    {},
    (configDir) => collectClaudeCodeUsage({ CLAUDE_CONFIG_DIR: configDir }),
  );

  assert.equal(provider.state, "ready");
  assert.match(provider.message, /No Claude Code token usage recorded/);
  assert.equal(provider.tokenUsage, null);
  assert.deepEqual(provider.tokenEstimates, []);
});

test("two accounts read in turn keep a parse cache each", async () => {
  const now = fixedNoon();
  const line = (id) => assistantLine(now - HOUR_MS, { messageId: id, input: 100, output: 10 });
  await withClaudeConfigDir({ "one.jsonl": [line("a")] }, (first) =>
    withClaudeConfigDir({ "two.jsonl": [line("b")] }, async (second) => {
      const scan = (directory) => estimateClaudeSessionLogTokenEstimates({ CLAUDE_CONFIG_DIR: directory }, now);
      await scan(first);
      await scan(second);
      await scan(first);
      assert.deepEqual(_cacheStats(), { files: 1, hits: 1, misses: 0 });
    }));
});

test("handles symlinked .jsonl directories, duplicate file symlinks, Infinity token counters, and truncated final lines", { skip: process.platform === "win32" }, async () => {
  const now = fixedNoon();
  const recent = now - HOUR_MS;
  const unkeyed = JSON.stringify({
    sessionId: "session-unkeyed",
    type: "assistant",
    timestamp: new Date(recent).toISOString(),
    message: {
      model: "claude-test-model",
      usage: { input_tokens: 100, output_tokens: 25 },
    },
  });
  const infinityRecord = `{"sessionId":"session-inf","type":"assistant","timestamp":"${new Date(recent).toISOString()}","message":{"id":"msg-inf","model":"claude-test-model","usage":{"input_tokens":1e309,"output_tokens":10}}}`;
  const truncatedTail = '{"type":"assistant","message":{"usage":{"input_tokens":50';

  await withClaudeConfigDir(
    {
      "session-1.jsonl": [unkeyed, infinityRecord, truncatedTail],
    },
    async (configDir, projectDir) => {
      // Symlink named .jsonl pointing to a directory must not crash the scan.
      const subDir = join(projectDir, "real-subdir");
      await mkdir(subDir);
      await symlink(subDir, join(projectDir, "dir-link.jsonl"));
      // Second symlink to the same .jsonl file must not double-count unkeyed lines.
      await symlink(join(projectDir, "session-1.jsonl"), join(projectDir, "session-1-copy.jsonl"));

      const estimates = await estimateClaudeSessionLogTokenEstimates({ CLAUDE_CONFIG_DIR: configDir }, now);
      const rolling = estimates.find((estimate) => estimate.periodId === "rolling_7d");
      assert.equal(rolling.totalTokens, 125);
      assert.equal(rolling.estimated, true);
      assert.match(rolling.assumption, /impossible token count/);
    },
  );
});
