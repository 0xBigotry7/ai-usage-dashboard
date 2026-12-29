import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  getClaudeCliUsage,
  normalizeClaudeCliUsage,
  resetClaudeCliUsageCache,
} from "../collector/claude-cli-usage.mjs";
import {
  getClaudeOAuthUsage,
  normalizeClaudeOAuthUsage,
  planLabelFromSubscription,
  readClaudePlanName,
  resetClaudeOAuthUsageCache,
} from "../collector/claude-oauth-usage.mjs";
import { collectClaudeCodeUsage, collectClaudeFableUsage } from "../collector/providers/claude-code.mjs";
import { SERVER_ANSWERED } from "../collector/shared.mjs";

const HOUR = 3_600_000;

async function claudeProfile(expiresAt, accessToken = "demo-token") {
  const dir = await mkdtemp(join(tmpdir(), "usage-hub-claude-signin-"));
  // Replaced in one step, as a credential store would, so a concurrent reader
  // never sees a half-written file.
  const write = async (token, expiry) => {
    const staging = join(dir, `.credentials.${token}.tmp`);
    await writeFile(staging, JSON.stringify({ claudeAiOauth: { accessToken: token, expiresAt: expiry } }));
    await rename(staging, join(dir, ".credentials.json"));
  };
  await write(accessToken, expiresAt);
  return { dir, write, env: { CLAUDE_CONFIG_DIR: dir, USAGE_HUB_CLAUDE_OAUTH_USAGE: "1" } };
}

const PAYLOAD = {
  five_hour: null,
  seven_day: { utilization: 35, resets_at: "2031-06-01T12:00:00.000000+00:00" },
  limits: [
    { kind: "weekly_all", percent: 35, resets_at: "2031-06-01T12:00:00.000000+00:00", scope: null },
    {
      kind: "weekly_scoped",
      percent: 23,
      resets_at: "2031-06-01T12:00:00.123456+00:00",
      scope: { model: { id: null, display_name: "Fable" }, surface: null },
    },
  ],
};

test("normalizes the weekly total and the per-model weekly window", () => {
  const { windows, scoped } = normalizeClaudeOAuthUsage(PAYLOAD);
  assert.deepEqual(windows.map((w) => [w.id, w.usedPercent]), [["weekly", 35]]);
  assert.equal(scoped.length, 1);
  assert.equal(scoped[0].model, "Fable");
  assert.equal(scoped[0].window.usedPercent, 23);
  // Sub-minute jitter in the reported reset is rounded away.
  assert.equal(scoped[0].window.resetsAt, "2031-06-01T12:00:00.000Z");
  const jittered = normalizeClaudeOAuthUsage({ seven_day: { utilization: 1, resets_at: "2031-06-01T11:59:59.911Z" } });
  assert.equal(jittered.windows[0].resetsAt, "2031-06-01T12:00:00.000Z");
});

test("keeps a 5-hour window when the account has one and ignores bad rows", () => {
  const { windows, scoped } = normalizeClaudeOAuthUsage({
    five_hour: { utilization: 40, resets_at: "2031-05-26T12:00:00Z" },
    limits: [{ kind: "weekly_scoped", percent: null, scope: { model: { display_name: "Fable" } } }],
  });
  assert.deepEqual(windows.map((w) => w.id), ["five_hour"]);
  assert.deepEqual(scoped, []);
});

test("stays off, and never reads credentials, unless switched on", async () => {
  let called = false;
  const result = await getClaudeOAuthUsage({}, { fetchImpl: () => { called = true; } });
  assert.equal(result, null);
  assert.equal(called, false);
  const fable = await collectClaudeFableUsage({});
  assert.equal(fable.id, "claude-fable");
  assert.equal(fable.state, "needs_configuration");
  assert.deepEqual(fable.windows, []);
});

test("reads the plan name Claude Code recorded", async () => {
  const dir = await mkdtemp(join(tmpdir(), "usage-hub-claude-plan-"));
  await writeFile(join(dir, ".claude.json"), JSON.stringify({ oauthAccount: { planDisplayName: "Ultra" } }));
  assert.equal(await readClaudePlanName({ CLAUDE_CONFIG_DIR: dir }), "Ultra");
  const empty = await mkdtemp(join(tmpdir(), "usage-hub-claude-plan-"));
  assert.equal(await readClaudePlanName({ CLAUDE_CONFIG_DIR: empty }), null);
  assert.equal(planLabelFromSubscription("max"), "Max");
  assert.equal(planLabelFromSubscription(null), null);
});

test("isolates cached quota after an account switch in the same selected profile", async () => {
  const dir = await mkdtemp(join(tmpdir(), "usage-hub-profile-"));
  const env = { CLAUDE_CONFIG_DIR: dir, USAGE_HUB_CLAUDE_OAUTH_USAGE: "1" };
  let calls = 0;
  const fetchImpl = async () => ({ ok: true, json: async () => ({seven_day: {utilization: ++calls * 20}}) });
  for (const [credential, expected] of [["demo-one", 20], ["demo-one", 20], ["demo-two", 40]]) {
    await writeFile(join(dir, ".credentials.json"), JSON.stringify({claudeAiOauth: {accessToken: credential}}));
    const result = await getClaudeOAuthUsage(env, { fetchImpl });
    assert.equal(result.windows[0].usedPercent, expected);
  }
  assert.equal(calls, 2);
});

test("a status-line fallback keeps its own capture time and says why it is shown", async () => {
  resetClaudeOAuthUsageCache();
  const { dir, env } = await claudeProfile(Date.now() - 25 * HOUR);
  const capturedAt = new Date(Date.now() - 48 * HOUR).toISOString();
  const quotaFile = join(dir, "claude-quota.json");
  await writeFile(quotaFile, JSON.stringify({
    capturedAt,
    rateLimits: { seven_day: { used_percentage: 10, resets_at: Math.floor(Date.now() / 1000) + 72 * 3600 } },
  }));

  const claude = await collectClaudeCodeUsage({ ...env, USAGE_HUB_CLAUDE_QUOTA_FILE: quotaFile });
  assert.equal(claude.state, "ready");
  assert.deepEqual(claude.windows.map((w) => [w.id, w.usedPercent]), [["weekly", 10]]);
  // The reading is two days old, so the card must not claim to be current.
  assert.equal(claude.updatedAt, capturedAt);
  assert.equal(claude.source, "Claude Code status line");
  assert.equal(claude.sourceKind, "status_line");
  assert.match(claude.message, /access token expired/);
  assert.match(claude.message, /last status-line reading/);

  const fable = await collectClaudeFableUsage(env);
  assert.equal(fable.state, "needs_configuration");
  assert.equal(fable.retryable, false);
  assert.deepEqual(fable.windows, []);
});

test("an expired stored token says so and points at the route that does not expire", async () => {
  resetClaudeOAuthUsageCache();
  const now = Date.parse("2031-01-01T00:00:00Z");
  const { env } = await claudeProfile(now - HOUR);
  const fetchImpl = async () => { throw new Error("must not be called with an expired token"); };
  const result = await getClaudeOAuthUsage(env, { fetchImpl, now });
  assert.equal(result.reason, "expired");
  assert.match(result.message, /USAGE_HUB_CLAUDE_BIN/);
});

test("only a rate limit makes the stored-token route wait; any other failure is asked about again", async () => {
  resetClaudeOAuthUsageCache();
  const start = Date.parse("2031-01-01T00:00:00Z");
  const { env } = await claudeProfile(start + 24 * HOUR);
  let requests = 0;
  let answer = () => { throw new TypeError("fetch failed"); };
  const fetchImpl = async () => {
    requests += 1;
    return answer();
  };
  const read = async (minute) => getClaudeOAuthUsage(env, { fetchImpl, now: start + minute * 60_000 });

  // One dropped request used to silence the route for a quarter of an hour,
  // through the quick retry, Refresh and a wake alike.
  assert.equal((await read(0)).reason, "network");
  assert.equal((await read(0.05)).reason, "network");
  assert.equal(requests, 2);
  // The two Claude cards of one round still share a request.
  answer = async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
    throw new TypeError("fetch failed");
  };
  const [one, other] = await Promise.all([read(1), read(1)]);
  assert.equal(one, other);
  assert.equal(requests, 3);

  // An answer, only not the usage: a proxy's page, an empty body.
  for (const body of ["<html>Sign in to the network</html>", "", "[]", "null"]) {
    answer = () => new Response(body, { status: 200 });
    const result = await read(2);
    assert.equal(result.reason, "unexpected_answer", body);
    assert.match(result.message, /unexpected answer/);
  }
  assert.equal(requests, 7);

  answer = () => new Response("{}", { status: 429 });
  assert.equal((await read(20)).reason, "http_429");
  assert.equal((await read(30)).reason, "http_429");
  assert.equal(requests, 8);
  answer = () => new Response(JSON.stringify({ seven_day: { utilization: 12 } }), { status: 200 });
  assert.equal((await read(36)).ok, true);
  assert.equal(requests, 9);
});

test("the Claude cards carry the usage endpoint's own refusal apart from a request that got no answer", async (t) => {
  resetClaudeOAuthUsageCache();
  const { dir, env } = await claudeProfile(Date.now() + 24 * HOUR);
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });

  globalThis.fetch = async () => new Response("{}", { status: 429 });
  const fable = await collectClaudeFableUsage(env);
  assert.equal(fable.state, "error");
  // The mark is the collector's own: a client is sent the card without it.
  const { [SERVER_ANSWERED]: answered, ...shown } = fable;
  assert.equal(answered, true);
  assert.equal(JSON.stringify(fable), JSON.stringify(shown));
  assert.equal((await collectClaudeCodeUsage(env))[SERVER_ANSWERED], true);
  // With local logs the Claude card is put together another way.
  await mkdir(join(dir, "projects"));
  assert.equal((await collectClaudeCodeUsage(env))[SERVER_ANSWERED], true);

  resetClaudeOAuthUsageCache();
  globalThis.fetch = async () => { throw new TypeError("fetch failed"); };
  const unanswered = await collectClaudeFableUsage(env);
  assert.equal(unanswered.state, "error");
  assert.equal(unanswered[SERVER_ANSWERED], false);
  assert.equal((await collectClaudeCodeUsage(env))[SERVER_ANSWERED], false);

  // Nor did the endpoint answer when the collector worked the failure out on
  // this Mac: a stored token that has run out, a command line that won't start.
  const expired = await claudeProfile(Date.now() - HOUR);
  const lapsed = await collectClaudeFableUsage(expired.env);
  assert.equal(lapsed.state, "needs_configuration");
  assert.equal(lapsed[SERVER_ANSWERED], false);
  resetClaudeCliUsageCache();
  const failed = await collectClaudeFableUsage({
    USAGE_HUB_CLAUDE_BIN: join(dir, "missing"),
    USAGE_HUB_CLAUDE_SIGNIN_DIR: dir,
    PATH: process.env.PATH,
  });
  assert.equal(failed.state, "needs_configuration");
  assert.equal(failed[SERVER_ANSWERED], false);
});

// A stand-in for the claude executable: it answers the get_usage control
// request the way Claude Code does and records what it was started with.
async function fakeClaude(response) {
  const dir = await mkdtemp(join(tmpdir(), "usage-hub-claude-cli-"));
  const binary = join(dir, "claude");
  const seen = join(dir, "seen.json");
  await writeFile(binary, `#!${process.execPath}
const fs = require("node:fs");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({
    args: process.argv.slice(2), request: message.request, env: Object.keys(process.env).sort(),
    configDir: process.env.CLAUDE_CONFIG_DIR ?? null,
  }));
  process.stdout.write(JSON.stringify({ type: "system", subtype: "init" }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "control_response", response: {
    subtype: "success", request_id: message.request_id, response: ${JSON.stringify(response)},
  } }) + "\\n");
});
`);
  await chmod(binary, 0o755);
  return { dir, binary, seen: async () => JSON.parse(await readFile(seen, "utf8")) };
}

const SIGNED_IN = {
  subscription_type: "max",
  rate_limits_available: true,
  rate_limits: {
    five_hour: { utilization: 7, utilization_precise: 7.4, resets_at: "2031-06-01T05:00:00.031Z" },
    seven_day: { utilization: 100, utilization_precise: 99.6, resets_at: "2031-06-05T07:59:59.911Z" },
    model_scoped: [{ display_name: "Fable", utilization: 31, resets_at: "2031-06-05T08:00:00.000Z" }],
  },
};

test("Claude Code fetches its own plan usage: no prompt, no token, a sign-in folder of its own", async () => {
  resetClaudeCliUsageCache();
  const cli = await fakeClaude(SIGNED_IN);
  const env = {
    USAGE_HUB_CLAUDE_BIN: cli.binary,
    USAGE_HUB_CLAUDE_SIGNIN_DIR: join(cli.dir, "profile"),
    CLAUDE_CONFIG_DIR: join(cli.dir, "no-logs-here"),
    PATH: process.env.PATH,
    DEEPSEEK_API_KEY: "must-not-reach-the-cli",
  };

  const claude = await collectClaudeCodeUsage(env);
  assert.equal(claude.source, "Claude Code CLI");
  assert.equal(claude.sourceKind, "cli");
  assert.equal(claude.plan, "Max");
  // A used-up plan still reads, with resets rounded to the minute.
  assert.deepEqual(claude.windows.map((w) => [w.id, w.durationSeconds, w.usedPercent, w.resetsAt]), [
    ["five_hour", 18_000, 7.4, "2031-06-01T05:00:00.000Z"],
    ["weekly", 604_800, 100, "2031-06-05T08:00:00.000Z"],
  ]);
  const fable = await collectClaudeFableUsage(env);
  assert.equal(fable.state, "ready");
  assert.deepEqual(fable.windows.map((w) => [w.id, w.usedPercent]), [["weekly", 31]]);

  const seen = await cli.seen();
  // Both cards were served by one run of the CLI.
  assert.deepEqual(seen.request, { subtype: "get_usage", skip_behaviors: true });
  assert.ok(seen.args.includes("--input-format") && seen.args.includes("--safe-mode"));
  // The sign-in folder is the one for usage, and other providers' keys stay behind.
  assert.equal(seen.configDir, env.USAGE_HUB_CLAUDE_SIGNIN_DIR);
  assert.equal(seen.env.includes("DEEPSEEK_API_KEY"), false);
});

test("a signed-out or unanswering Claude Code is reported as such, with the command that fixes it", async () => {
  resetClaudeCliUsageCache();
  const cli = await fakeClaude({ subscription_type: null, rate_limits_available: false, rate_limits: null });
  const env = { USAGE_HUB_CLAUDE_BIN: cli.binary, USAGE_HUB_CLAUDE_SIGNIN_DIR: "/profiles/usage", PATH: process.env.PATH };
  const usage = await getClaudeCliUsage(env);
  assert.equal(usage.reason, "signed_out");
  assert.match(usage.message, /CLAUDE_CONFIG_DIR="\/profiles\/usage" claude/);
  const fable = await collectClaudeFableUsage(env);
  assert.equal(fable.state, "auth_error");
  assert.equal(fable.retryable, false);
  // With local logs present the Claude card still asks for the sign-in
  // rather than showing "Live" over token counts alone.
  await mkdir(join(cli.dir, "logs", "projects"), { recursive: true });
  const claude = await collectClaudeCodeUsage({ ...env, CLAUDE_CONFIG_DIR: join(cli.dir, "logs") });
  assert.equal(claude.state, "auth_error");
  assert.deepEqual(claude.windows, []);
  assert.match(claude.message, /use \/login/);

  // Incomplete replies must not suggest changing a working login.
  for (const partial of [{}, { rate_limits: null }, { subscription_type: "max" }]) {
    const result = normalizeClaudeCliUsage(partial);
    assert.equal(result.reason, "no_plan_usage");
    assert.doesNotMatch(result.message, /login|sign in/i);
  }
  // A setup token signs in but carries no plan usage.
  assert.equal(normalizeClaudeCliUsage({ subscription_type: "max", rate_limits: null }).reason, "no_plan_usage");

  resetClaudeCliUsageCache();
  const missing = await getClaudeCliUsage({ USAGE_HUB_CLAUDE_BIN: join(cli.dir, "missing"), PATH: process.env.PATH });
  // A path with no program behind it is a setting to correct, and is named.
  assert.equal(missing.reason, "not_a_program");
  assert.equal(missing.message, "USAGE_HUB_CLAUDE_BIN does not point to a program that can be run.");
  assert.equal((await collectClaudeFableUsage({ USAGE_HUB_CLAUDE_BIN: join(cli.dir, "missing"), PATH: process.env.PATH })).retryable, false);
});

test("Claude OAuth refuses redirects, detects WAF 403 blocks, rejects empty 200 envelopes, and respects Retry-After", async (t) => {
  resetClaudeOAuthUsageCache();
  const start = Date.parse("2031-06-01T00:00:00Z");
  // Epoch seconds in expiresAt are normalized to milliseconds without treating them as 1970.
  const { env } = await claudeProfile(Math.floor((start + 24 * HOUR) / 1000));
  const seenOptions = [];

  const redirected = await getClaudeOAuthUsage(env, {
    now: start,
    fetchImpl: async (_url, options) => {
      seenOptions.push(options);
      return new Response(null, { status: 302, headers: { Location: "https://evil.example" } });
    },
  });
  assert.equal(redirected.ok, false);
  assert.equal(redirected.reason, "http_302");
  assert.equal(seenOptions[0].redirect, "manual");
  assert.equal(seenOptions[0].cache, "no-store");

  // HTML 403 (WAF/firewall) is retryable access block, while JSON 403 is auth_error.
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async () => new Response("<html>Just a moment</html>", { status: 403 });
  const blocked = await collectClaudeFableUsage(env);
  assert.equal(blocked.state, "error");
  assert.equal(blocked.retryable, true);
  assert.equal(blocked.message, "Access blocked (HTTP 403)");

  globalThis.fetch = async () => new Response(JSON.stringify({ error: { message: "revoked" } }), { status: 403 });
  const revoked = await collectClaudeFableUsage(env);
  assert.equal(revoked.state, "auth_error");
  assert.equal(revoked.retryable, false);

  // Empty 200 JSON object / error envelope is rejected, not cached as healthy empty usage.
  for (const body of ["{}", '{"error":"bad_token"}']) {
    const empty = await getClaudeOAuthUsage(env, {
      now: start + 1_000,
      fetchImpl: async () => new Response(body, { status: 200 }),
    });
    assert.equal(empty.ok, false, body);
    assert.equal(empty.reason, "unexpected_answer", body);
  }

  // Oversized 200 response is capped instead of buffering unbounded memory.
  const oversized = await getClaudeOAuthUsage(env, {
    now: start + 2_000,
    fetchImpl: async () => new Response("x".repeat(1_200_000), { status: 200 }),
  });
  assert.equal(oversized.ok, false);
  assert.equal(oversized.reason, "unexpected_answer");

  // 429 with Retry-After > 15m extends the cache wait.
  let calls = 0;
  const rateLimitedFetch = async () => {
    calls += 1;
    return new Response("{}", { status: 429, headers: { "Retry-After": "1800" } });
  };
  assert.equal((await getClaudeOAuthUsage(env, { now: start + 3_000, fetchImpl: rateLimitedFetch })).reason, "http_429");
  // Still cached at 20 minutes (within 30-minute Retry-After).
  assert.equal((await getClaudeOAuthUsage(env, { now: start + 3_000 + 20 * 60_000, fetchImpl: rateLimitedFetch })).reason, "http_429");
  assert.equal(calls, 1);
  // Retries after 31 minutes.
  await getClaudeOAuthUsage(env, { now: start + 3_000 + 31 * 60_000, fetchImpl: rateLimitedFetch });
  assert.equal(calls, 2);
});

test("Claude CLI failures are not cached for 60s, runaway stdout is stopped, and stderr secrets are redacted", async (t) => {
  resetClaudeCliUsageCache();
  let attempts = 0;
  const now = Date.parse("2031-06-01T00:00:00Z");
  const env = { USAGE_HUB_CLAUDE_BIN: "/fake/claude" };
  const first = await getClaudeCliUsage(env, {
    now,
    request: async () => {
      attempts += 1;
      throw new Error("temporary failure");
    },
  });
  assert.equal(first.ok, false);
  const second = await getClaudeCliUsage(env, {
    now: now + 3_000,
    request: async () => {
      attempts += 1;
      return SIGNED_IN;
    },
  });
  assert.equal(second.ok, true);
  assert.equal(attempts, 2);

  // Runaway CLI stdout and noisy ANSI/secret stderr are bounded and sanitized.
  resetClaudeCliUsageCache();
  const dir = await mkdtemp(join(tmpdir(), "usage-hub-claude-bad-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const noisy = join(dir, "claude-noisy");
  await writeFile(noisy, `#!/bin/sh
printf '\\033[31merror for alice@example.com with sk-ant-api03-SECRET123456789 at /Users/alice/secret\\033[0m\\n' >&2
exit 1
`, { mode: 0o755 });
  const noisyRes = await getClaudeCliUsage({ USAGE_HUB_CLAUDE_BIN: noisy, PATH: process.env.PATH });
  assert.equal(noisyRes.ok, false);
  assert.ok(!noisyRes.message.includes("\x1b"));
  assert.doesNotMatch(noisyRes.message, /alice@example\.com|SECRET123456789|\/Users\/alice/);

  resetClaudeCliUsageCache();
  const flood = join(dir, "claude-flood");
  await writeFile(flood, `#!${process.execPath}
process.stdout.write("A".repeat(2 * 1024 * 1024));
`, { mode: 0o755 });
  const floodRes = await getClaudeCliUsage({ USAGE_HUB_CLAUDE_BIN: flood, PATH: process.env.PATH });
  assert.equal(floodRes.ok, false);
  assert.match(floodRes.message, /more output than expected/);
});
