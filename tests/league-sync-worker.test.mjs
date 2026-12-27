import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import {
  generateRecoveryCode,
  hashRecoveryCode,
  normalizeRecoveryCode,
  sanitizeDeviceLabel,
  timingSafeEqualBytes,
  validateHandle,
  verifyRecoveryCode,
} from '../league/accounts.mjs';
import { validateDailyRow, validateQuotaRow } from '../league/sync.mjs';
import worker from '../league/worker.mjs';

const allow = { limit: async () => ({ success: true }) };
const needsWrangler = {
  skip: typeof zlib.createZstdDecompress !== 'function' && 'wrangler needs Node 22.19',
};

function applySqlFile(db, name) {
  const sql = readFileSync(new URL(`../league/${name}.sql`, import.meta.url), 'utf8');
  return sql
    .split(/;\n(?=CREATE|INSERT)/)
    .map((s) => s.trim())
    .filter(Boolean);
}

// Fast in-memory SQLite D1 adapter (used for pure unit/OAuth tests without spinning up miniflare).
function createMemoryD1() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON');
  for (const name of ['schema', 'circles', 'sync', 'sync']) {
    sqlite.exec(readFileSync(new URL(`../league/${name}.sql`, import.meta.url), 'utf8'));
  }
  const wrap = (sql, values = []) => ({
    async first(col) {
      const row = sqlite.prepare(sql).get(...values);
      if (!row) return null;
      return col ? row[col] : row;
    },
    async all() {
      return { results: sqlite.prepare(sql).all(...values) };
    },
    async run() {
      const info = sqlite.prepare(sql).run(...values);
      return { success: true, meta: { changes: info.changes } };
    },
  });
  return {
    sqlite,
    prepare(sql) {
      return {
        bind(...values) {
          return wrap(sql, values);
        },
        ...wrap(sql, []),
      };
    },
    async batch(statements) {
      sqlite.exec('BEGIN IMMEDIATE');
      try {
        const out = [];
        for (const stmt of statements) {
          if (typeof stmt.all === 'function') {
            try {
              out.push(await stmt.all());
            } catch {
              await stmt.run();
              out.push({ results: [] });
            }
          } else {
            await stmt.run();
            out.push({ results: [] });
          }
        }
        sqlite.exec('COMMIT');
        return out;
      } catch (error) {
        try {
          sqlite.exec('ROLLBACK');
        } catch {
          // Already rolled back.
        }
        throw error;
      }
    },
    close() {
      sqlite.close();
    },
  };
}

// Real local D1 through wrangler's getPlatformProxy (identical to tests/circles.test.mjs).
async function localSyncD1(t) {
  const scratch = await mkdtemp(join(tmpdir(), 'league-sync-d1-'));
  process.env.WRANGLER_LOG_PATH = scratch;
  process.env.WRANGLER_REGISTRY_PATH = scratch;
  process.env.WRANGLER_SEND_METRICS = 'false';
  const { getPlatformProxy } = await import('wrangler');
  const proxy = await getPlatformProxy({
    configPath: fileURLToPath(new URL('../league/wrangler.example.jsonc', import.meta.url)),
    persist: false,
  });
  t.after(async () => {
    await proxy.dispose();
    await rm(scratch, { recursive: true, force: true });
  });
  const db = proxy.env.LEAGUE;
  // Apply migrations twice to guarantee idempotency across upgrades.
  for (const name of ['schema', 'circles', 'sync', 'sync']) {
    for (const statement of applySqlFile(db, name)) {
      await db.prepare(statement).run();
    }
  }
  return db;
}

async function reqJson(env, method, path, { body, token, origin, headers: extra = {} } = {}) {
  const headers = { ...extra };
  if (origin !== undefined) headers.Origin = origin;
  if (token) headers.Authorization = `Bearer ${token}`;
  let serialized;
  if (body !== undefined) {
    serialized = JSON.stringify(body);
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = String(Buffer.byteLength(serialized, 'utf8'));
  }
  const res = await worker.fetch(
    new Request(`https://league-api.sailinglabs.ai${path}`, {
      method,
      headers,
      body: serialized,
    }),
    env,
  );
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, json, text };
}

test('Recovery code generation, PBKDF2 hashing, constant-time verify, and strict validators', async () => {
  const code = generateRecoveryCode();
  assert.match(code, /^AIUD-[23456789A-HJ-NP-Z]{6}(?:-[23456789A-HJ-NP-Z]{6}){4}$/);
  assert.equal(normalizeRecoveryCode(`  ${code.toLowerCase().replaceAll('-', ' ')}  `), code);
  assert.equal(normalizeRecoveryCode('short'), null);

  const salt = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
  const hash = await hashRecoveryCode(code, salt);
  assert.match(hash, /^[a-f0-9]{64}$/);
  assert.equal(await verifyRecoveryCode(code, salt, hash), true);
  assert.equal(await verifyRecoveryCode(code.toLowerCase(), salt, hash), true);
  assert.equal(await verifyRecoveryCode('AIUD-222222-222222-222222-222222-222222', salt, hash), false);
  assert.equal(await verifyRecoveryCode('not-a-code', salt, hash), false);
  assert.equal(timingSafeEqualBytes(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3])), true);
  assert.equal(timingSafeEqualBytes(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 4])), false);
  assert.equal(timingSafeEqualBytes(new Uint8Array([1, 2]), new Uint8Array([1, 2, 3])), false);

  // Handles
  assert.equal(validateHandle('Gary'), 'Gary');
  assert.equal(validateHandle('核心小队'), '核心小队');
  assert.equal(validateHandle('a'), null); // < 2 chars
  assert.equal(validateHandle('x'.repeat(25)), null); // > 24 chars
  assert.equal(validateHandle('user@example.com'), null);

  // Device labels strip/reject sensitive values
  assert.equal(sanitizeDeviceLabel('MacBook Pro 16'), 'MacBook Pro 16');
  assert.equal(sanitizeDeviceLabel(''), 'My Device');
  assert.equal(sanitizeDeviceLabel('/Users/gary/secret'), null);
  assert.equal(sanitizeDeviceLabel('gary@company.com'), null);
  assert.equal(sanitizeDeviceLabel('my-mac.local'), null);
  assert.equal(sanitizeDeviceLabel('sk-live-secret12345'), null);

  // Daily & quota row bounds validation
  const now = Date.parse('2026-12-20T12:00:00Z');
  const validDaily = {
    utcDate: '2026-12-20',
    source: 'codex',
    model: 'gpt-5.4',
    sessionHash: 'a'.repeat(32),
    totalTokens: 10_000,
    inputTokens: 2_000,
    cachedTokens: 5_000,
    cacheWriteTokens: 1_000,
    outputTokens: 2_000,
    reasoningTokens: 500,
  };
  assert.ok(validateDailyRow(validDaily, now));
  assert.equal(validateDailyRow({ ...validDaily, prompt: 'leak' }, now), null);
  assert.equal(validateDailyRow({ ...validDaily, filePath: '/etc/passwd' }, now), null);
  assert.equal(validateDailyRow({ ...validDaily, hostname: 'secret.local' }, now), null);
  assert.equal(validateDailyRow({ ...validDaily, totalTokens: 0 }, now), null);
  assert.equal(validateDailyRow({ ...validDaily, totalTokens: 1e12 + 1 }, now), null);
  assert.equal(validateDailyRow({ ...validDaily, inputTokens: 9_000 }, now), null); // exceeds total
  assert.equal(validateDailyRow({ ...validDaily, reasoningTokens: 2_001 }, now), null); // exceeds output
  assert.equal(validateDailyRow({ ...validDaily, source: 'openai' }, now), null);
  assert.equal(validateDailyRow({ ...validDaily, model: 'corp-private-llm' }, now), null);
  assert.equal(validateDailyRow({ ...validDaily, utcDate: '2026-12-25' }, now), null); // future date

  const hourBucket = Math.floor(now / 3_600_000);
  const validQuota = {
    providerId: 'claude',
    windowId: '5h',
    hourBucket,
    usedPercent: 42.5,
    remainingValue: 12.34,
    unit: 'USD',
    resetsAt: '2026-12-20T17:00:00.000Z',
  };
  assert.ok(validateQuotaRow(validQuota, now));
  assert.equal(validateQuotaRow({ ...validQuota, apiKey: 'sk-123' }, now), null);
  assert.equal(validateQuotaRow({ ...validQuota, providerId: 'claude--work' }, now), null);
  assert.equal(validateQuotaRow({ ...validQuota, usedPercent: 100.1 }, now), null);
  assert.equal(validateQuotaRow({ ...validQuota, usedPercent: -1 }, now), null);
  assert.equal(validateQuotaRow({ ...validQuota, usedPercent: null, remainingValue: null }, now), null);
});

test('Worker D1 integration: dual auth, multi-device dedup sync, merged leaderboard, and cascading wipe', needsWrangler, async (t) => {
  const db = await localSyncD1(t);
  const env = { LEAGUE: db, LIMIT: allow, SYNC_PEPPER: 'test-pepper-v11' };
  const today = new Date().toISOString().slice(0, 10);
  const month = today.slice(0, 7);
  const hourBucket = Math.floor(Date.now() / 3_600_000);

  // Add a banned word to league_words and verify account registration blocks it too.
  await db.prepare("INSERT INTO league_words(word, whole) VALUES('forbiddenword', 0)").run();

  // Providers check without GitHub secrets.
  const providersOff = await reqJson(env, 'GET', '/v1/auth/providers');
  assert.equal(providersOff.status, 200);
  assert.deepEqual(providersOff.json, { recoveryCode: true, github: false });

  // Banned handle is rejected (422) and leaves no account behind.
  const blocked = await reqJson(env, 'POST', '/v1/auth/register', {
    body: { handle: 'f0rbiddenword', deviceLabel: 'MacBook Pro', platform: 'darwin' },
  });
  assert.equal(blocked.status, 422);

  // Unknown extra field is rejected (400).
  const extraField = await reqJson(env, 'POST', '/v1/auth/register', {
    body: { handle: 'GarySync', prompt: 'never-allow' },
  });
  assert.equal(extraField.status, 400);

  // Register Device #1.
  const reg1 = await reqJson(env, 'POST', '/v1/auth/register', {
    body: { handle: 'GarySync', deviceLabel: 'MacBook Pro', platform: 'darwin' },
  });
  assert.equal(reg1.status, 201);
  assert.equal(reg1.json.account.handle, 'GarySync');
  assert.match(reg1.json.recoveryCode, /^AIUD-/);
  assert.match(reg1.json.sessionToken, /^aiud_s_[a-f0-9]{64}$/);
  const { recoveryCode, sessionToken: token1, deviceId: device1 } = reg1.json;

  // Verify raw recoveryCode & raw sessionToken NEVER exist in D1!
  const storedAccount = await db.prepare('SELECT * FROM sync_accounts WHERE id = ?').bind(reg1.json.account.id).first();
  assert.notEqual(storedAccount.recovery_hash, recoveryCode);
  assert.ok(!JSON.stringify(storedAccount).includes(recoveryCode));
  const storedSession = await db.prepare('SELECT * FROM sync_sessions WHERE account_id = ?').bind(reg1.json.account.id).first();
  assert.notEqual(storedSession.token_hash, token1);

  // Case-insensitive duplicate handle is rejected (409).
  const dup = await reqJson(env, 'POST', '/v1/auth/register', {
    body: { handle: 'garysync', deviceLabel: 'Other' },
  });
  assert.equal(dup.status, 409);

  // Wrong recovery code fails (401).
  const badLink = await reqJson(env, 'POST', '/v1/auth/link', {
    body: { handle: 'GarySync', recoveryCode: 'AIUD-222222-222222-222222-222222-222222', deviceLabel: 'Linux' },
  });
  assert.equal(badLink.status, 401);

  // Link Device #2 using case-insensitive handle + recovery code.
  const link2 = await reqJson(env, 'POST', '/v1/auth/link', {
    body: { handle: 'garysync', recoveryCode: recoveryCode.toLowerCase(), deviceLabel: 'Mac mini', platform: 'darwin' },
  });
  assert.equal(link2.status, 200);
  assert.equal(link2.json.account.id, reg1.json.account.id);
  assert.notEqual(link2.json.deviceId, device1);
  assert.equal(link2.json.recoveryCode, undefined);
  const { sessionToken: token2, deviceId: device2 } = link2.json;

  // GET /v1/auth/me returns both linked devices.
  const me1 = await reqJson(env, 'GET', '/v1/auth/me', { token: token1 });
  assert.equal(me1.status, 200);
  assert.equal(me1.json.devices.length, 2);
  assert.equal(me1.json.devices.find((d) => d.id === device1).current, true);
  assert.equal(me1.json.devices.find((d) => d.id === device2).current, false);

  // Device #1 pushes Session A (12_000) and Session B (5_000) + hourly quota.
  const hashA = '1'.repeat(32);
  const hashB = '2'.repeat(32);
  const hashC = '3'.repeat(32);
  const push1 = await reqJson(env, 'POST', '/v1/sync/push', {
    token: token1,
    body: {
      dailyUsage: [
        {
          utcDate: today,
          source: 'codex',
          model: 'gpt-5.4',
          sessionHash: hashA,
          totalTokens: 12_000,
          inputTokens: 2_000,
          cachedTokens: 7_000,
          cacheWriteTokens: 0,
          outputTokens: 3_000,
          reasoningTokens: 500,
        },
        {
          utcDate: today,
          source: 'claude',
          model: 'claude-sonnet-4-6',
          sessionHash: hashB,
          totalTokens: 5_000,
          inputTokens: 1_000,
          cachedTokens: 2_500,
          cacheWriteTokens: 500,
          outputTokens: 1_000,
          reasoningTokens: 0,
        },
      ],
      quotaHourly: [
        {
          providerId: 'claude',
          windowId: '5h',
          hourBucket,
          usedPercent: 35,
          remainingValue: null,
          unit: null,
          resetsAt: null,
        },
      ],
    },
  });
  assert.equal(push1.status, 200);
  assert.equal(push1.json.acceptedDaily, 2);
  assert.equal(push1.json.acceptedQuota, 1);

  // Device #1 re-pushes Session A with a STALE lower total (8_000) -> MAX preserves 12_000!
  const stalePush = await reqJson(env, 'POST', '/v1/sync/push', {
    token: token1,
    body: {
      dailyUsage: [
        {
          utcDate: today,
          source: 'codex',
          model: 'gpt-5.4',
          sessionHash: hashA,
          totalTokens: 8_000,
          inputTokens: 1_000,
          cachedTokens: 5_000,
          cacheWriteTokens: 0,
          outputTokens: 2_000,
          reasoningTokens: 100,
        },
      ],
    },
  });
  assert.equal(stalePush.status, 200);

  // Device #2 pushes mirrored Session A (16_000 — same sessionHash!) + unique Session C (9_000).
  const push2 = await reqJson(env, 'POST', '/v1/sync/push', {
    token: token2,
    body: {
      dailyUsage: [
        {
          utcDate: today,
          source: 'codex',
          model: 'gpt-5.4',
          sessionHash: hashA,
          totalTokens: 16_000,
          inputTokens: 3_000,
          cachedTokens: 9_000,
          cacheWriteTokens: 0,
          outputTokens: 4_000,
          reasoningTokens: 800,
        },
        {
          utcDate: today,
          source: 'codex',
          model: 'gpt-5.4',
          sessionHash: hashC,
          totalTokens: 9_000,
          inputTokens: 1_500,
          cachedTokens: 5_500,
          cacheWriteTokens: 0,
          outputTokens: 2_000,
          reasoningTokens: 400,
        },
      ],
    },
  });
  assert.equal(push2.status, 200);

  // Pull verifies cross-device deduplication:
  // Session A = max(12_000, 16_000) = 16_000 (NOT 28_000!), Session B = 5_000, Session C = 9_000 -> Total = 30_000!
  const pull = await reqJson(env, 'GET', `/v1/sync/pull?since=${today}&includeQuota=1`, { token: token1 });
  assert.equal(pull.status, 200);
  assert.equal(pull.json.mergedRows.length, 3);
  assert.equal(pull.json.totals.totalTokens, 30_000);
  assert.equal(pull.json.totals.bySource.codex, 25_000);
  assert.equal(pull.json.totals.bySource.claude, 5_000);
  assert.equal(pull.json.devices.length, 2);
  assert.equal(pull.json.quotaHourly.length, 1);
  assert.equal(pull.json.quotaHourly[0].usedPercent, 35);

  // Publish merged cross-device total to Open League from Device #1.
  const pub1 = await reqJson(env, 'POST', '/v1/sync/leaderboard/publish', {
    token: token1,
    body: { periods: [month, today], rooms: ['open', 'f'.repeat(32)], includeDaily: true },
  });
  assert.equal(pub1.status, 200);
  const openMonth = pub1.json.published.find((p) => p.room === 'open' && p.period === month);
  assert.equal(openMonth.published, true);
  assert.equal(openMonth.thousands, 30);
  assert.equal(openMonth.totalTokens, 30_000);
  const unjoinedPrivate = pub1.json.published.find((p) => p.room === 'f'.repeat(32));
  assert.equal(unjoinedPrivate.published, false);
  assert.equal(unjoinedPrivate.reason, 'not_a_member');

  // Device #2 publishes again — MUST upsert the EXACT SAME member row (no duplicate leaderboard entries!).
  const pub2 = await reqJson(env, 'POST', '/v1/sync/leaderboard/publish', {
    token: token2,
    body: { periods: [month], rooms: ['open'], includeDaily: false },
  });
  assert.equal(pub2.status, 200);
  assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM league_members WHERE room = 'open'").first('n'), 1);
  assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM league_results WHERE room = 'open' AND period = ?").bind(month).first('n'), 1);

  // Register a second independent account to verify strict cross-account isolation.
  const otherReg = await reqJson(env, 'POST', '/v1/auth/register', {
    body: { handle: 'OtherUser', deviceLabel: 'Linux Box', platform: 'linux' },
  });
  assert.equal(otherReg.status, 201);
  const crossDelete = await reqJson(env, 'DELETE', `/v1/auth/devices/${device2}`, {
    token: otherReg.json.sessionToken,
  });
  assert.equal(crossDelete.status, 404);

  // Owner removes Device #2 -> revokes Device #2's session immediately while keeping history.
  const delDev2 = await reqJson(env, 'DELETE', `/v1/auth/devices/${device2}`, { token: token1 });
  assert.equal(delDev2.status, 200);
  assert.equal((await reqJson(env, 'GET', '/v1/auth/me', { token: token2 })).status, 401);
  assert.equal((await reqJson(env, 'GET', '/v1/sync/pull', { token: token1 })).json.totals.totalTokens, 30_000);

  // Security redlines: foreign origin & cross-site rejected, bad payloads rejected.
  const foreignOrigin = await reqJson(env, 'GET', '/v1/auth/me', {
    token: token1,
    origin: 'https://evil.example',
  });
  assert.equal(foreignOrigin.status, 403);
  const crossSite = await reqJson(env, 'GET', '/v1/auth/me', {
    token: token1,
    headers: { 'Sec-Fetch-Site': 'cross-site' },
  });
  assert.equal(crossSite.status, 403);
  const promptInject = await reqJson(env, 'POST', '/v1/sync/push', {
    token: token1,
    body: {
      dailyUsage: [
        {
          utcDate: today,
          source: 'codex',
          model: 'gpt-5.4',
          sessionHash: hashA,
          totalTokens: 20_000,
          prompt: 'secret user prompt',
        },
      ],
    },
  });
  assert.equal(promptInject.status, 400);

  // Full cascading account wipe removes account, devices, sessions, daily usage, quota history, AND leaderboard rows!
  const wipe = await reqJson(env, 'DELETE', '/v1/auth/account', { token: token1 });
  assert.equal(wipe.status, 200);
  assert.equal(wipe.json.deleted, true);
  assert.equal((await reqJson(env, 'GET', '/v1/auth/me', { token: token1 })).status, 401);
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM sync_daily_usage WHERE account_id = ?').bind(reg1.json.account.id).first('n'), 0);
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM sync_quota_hourly WHERE account_id = ?').bind(reg1.json.account.id).first('n'), 0);
  assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM league_members WHERE room = 'open'").first('n'), 0);
  assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM league_results WHERE room = 'open'").first('n'), 0);

  // OtherUser remains completely unaffected.
  assert.equal((await reqJson(env, 'GET', '/v1/auth/me', { token: otherReg.json.sessionToken })).status, 200);
});

test('GitHub OAuth start, callback, one-time handoff exchange, open-redirect guard, and replay protection', async (t) => {
  const db = createMemoryD1();
  t.after(() => db.close());

  // Without GitHub credentials configured -> 501.
  const noGhEnv = { LEAGUE: db, LIMIT: allow };
  assert.equal((await reqJson(noGhEnv, 'GET', '/v1/auth/github/start')).status, 501);

  const ghEnv = {
    LEAGUE: db,
    LIMIT: allow,
    GITHUB_CLIENT_ID: 'gh_client_123',
    GITHUB_CLIENT_SECRET: 'gh_secret_super_random_456',
  };

  // Providers endpoint advertises github: true.
  const providers = await reqJson(ghEnv, 'GET', '/v1/auth/providers');
  assert.deepEqual(providers.json, { recoveryCode: true, github: true });

  // Open-redirect guard rejects non-loopback callbackUrl.
  const badRedirect = await reqJson(
    ghEnv,
    'GET',
    '/v1/auth/github/start?callbackUrl=https://evil.example/steal',
  );
  assert.equal(badRedirect.status, 400);

  // Start OAuth flow with valid loopback callback URL.
  const start = await worker.fetch(
    new Request(
      'https://league-api.sailinglabs.ai/v1/auth/github/start?deviceLabel=Studio%20Mac&platform=darwin&callbackUrl=http%3A%2F%2F127.0.0.1%3A4317%2Fcallback',
    ),
    ghEnv,
  );
  assert.equal(start.status, 302);
  const location = new URL(start.headers.get('Location'));
  assert.equal(location.origin, 'https://github.com');
  assert.equal(location.pathname, '/login/oauth/authorize');
  assert.equal(location.searchParams.get('scope'), 'read:user');
  const state = location.searchParams.get('state');
  assert.ok(state && state.includes('.'));

  // Stub global fetch for GitHub token exchange + profile fetch.
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target === 'https://github.com/login/oauth/access_token') {
      return Response.json({ access_token: 'gho_mock_token_123', token_type: 'bearer', scope: 'read:user' });
    }
    if (target === 'https://api.github.com/user') {
      return Response.json({
        id: 424242,
        login: 'OctoBuilder',
        avatar_url: 'https://avatars.githubusercontent.com/u/424242?v=4',
      });
    }
    throw new Error(`Unexpected outbound fetch: ${target}`);
  };

  // Tampered state is rejected.
  const badCallback = await worker.fetch(
    new Request(`https://league-api.sailinglabs.ai/v1/auth/github/callback?code=validcode1234&state=${encodeURIComponent(state + 'x')}`),
    ghEnv,
  );
  assert.equal(badCallback.status, 400);

  // Valid callback redirects to validated loopback URL with one-time handoff code.
  const callback = await worker.fetch(
    new Request(`https://league-api.sailinglabs.ai/v1/auth/github/callback?code=validcode1234&state=${encodeURIComponent(state)}`),
    ghEnv,
  );
  assert.equal(callback.status, 302);
  const handoffRedirect = new URL(callback.headers.get('Location'));
  assert.equal(handoffRedirect.origin, 'http://127.0.0.1:4317');
  assert.equal(handoffRedirect.searchParams.get('handle'), 'OctoBuilder');
  const handoffCode = handoffRedirect.searchParams.get('code');
  assert.match(handoffCode, /^aiud_gh_[a-f0-9]{48}$/);

  // Replaying the same OAuth state fails (single-use!).
  const replayState = await worker.fetch(
    new Request(`https://league-api.sailinglabs.ai/v1/auth/github/callback?code=validcode1234&state=${encodeURIComponent(state)}`),
    ghEnv,
  );
  assert.equal(replayState.status, 400);

  // Exchange one-time handoff code for device session token.
  const exchanged = await reqJson(ghEnv, 'POST', '/v1/auth/github/exchange', {
    body: { handoffCode },
  });
  assert.equal(exchanged.status, 200);
  assert.equal(exchanged.json.account.provider, 'github');
  assert.equal(exchanged.json.account.handle, 'OctoBuilder');
  assert.equal(exchanged.json.account.avatarUrl, 'https://avatars.githubusercontent.com/u/424242');
  assert.equal(exchanged.json.device.label, 'Studio Mac');
  assert.match(exchanged.json.sessionToken, /^aiud_s_[a-f0-9]{64}$/);

  // Replaying the same handoff code fails (401).
  const replayHandoff = await reqJson(ghEnv, 'POST', '/v1/auth/github/exchange', {
    body: { handoffCode },
  });
  assert.equal(replayHandoff.status, 401);

  // Scheduled cleanup removes expired sync sessions/states/handoffs without throwing.
  await worker.scheduled(null, ghEnv);
});

test('Worker sync enforces batch limits, streaming byte cap, device purgeData, logout, and GitHub HTML/collision flows', async (t) => {
  const db = createMemoryD1();
  t.after(() => db.close());
  const env = {
    LEAGUE: db,
    LIMIT: allow,
    GITHUB_CLIENT_ID: 'gh_client_abc',
    GITHUB_CLIENT_SECRET: 'gh_secret_xyz',
  };
  const today = new Date().toISOString().slice(0, 10);

  // Register account & link a second device.
  const reg = await reqJson(env, 'POST', '/v1/auth/register', {
    body: { handle: 'OctoBuilder', deviceLabel: 'Laptop A', platform: 'darwin' },
  });
  assert.equal(reg.status, 201);
  const link = await reqJson(env, 'POST', '/v1/auth/link', {
    body: { handle: 'OctoBuilder', recoveryCode: reg.json.recoveryCode, deviceLabel: 'Laptop B', platform: 'linux' },
  });
  assert.equal(link.status, 200);

  // Batch size > 500 is rejected (400).
  const hugeBatch = Array.from({ length: 501 }, (_, i) => ({
    utcDate: today,
    source: 'codex',
    model: 'gpt-5.4',
    sessionHash: i.toString(16).padStart(32, '0'),
    totalTokens: 100,
  }));
  const overBatch = await reqJson(env, 'POST', '/v1/sync/push', {
    token: reg.json.sessionToken,
    body: { dailyUsage: hugeBatch },
  });
  assert.equal(overBatch.status, 400);

  // Streaming >512 KiB body with forged tiny Content-Length is rejected (400).
  const giantBody = JSON.stringify({ dailyUsage: [], pad: 'x'.repeat(530 * 1024) });
  const overBytes = await worker.fetch(
    new Request('https://league-api.sailinglabs.ai/v1/sync/push', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${reg.json.sessionToken}`,
        'Content-Type': 'application/json',
        'Content-Length': '32',
      },
      body: giantBody,
    }),
    env,
  );
  assert.equal(overBytes.status, 400);

  // Push from Laptop B then delete Laptop B with ?purgeData=1 -> Laptop B's rows are purged.
  await reqJson(env, 'POST', '/v1/sync/push', {
    token: link.json.sessionToken,
    body: {
      dailyUsage: [
        { utcDate: today, source: 'claude', model: 'claude-sonnet-4-6', sessionHash: '9'.repeat(32), totalTokens: 7_500 },
      ],
    },
  });
  assert.equal((await reqJson(env, 'GET', '/v1/sync/pull', { token: reg.json.sessionToken })).json.totals.totalTokens, 7_500);

  const purgeResp = await reqJson(env, 'DELETE', `/v1/auth/devices/${link.json.deviceId}?purgeData=1`, {
    token: reg.json.sessionToken,
  });
  assert.equal(purgeResp.status, 200);
  assert.equal(purgeResp.json.purgedData, true);
  assert.equal((await reqJson(env, 'GET', '/v1/sync/pull', { token: reg.json.sessionToken })).json.totals.totalTokens, 0);

  // Logout revokes Laptop A's session token immediately.
  assert.equal((await reqJson(env, 'POST', '/v1/auth/logout', { token: reg.json.sessionToken })).status, 200);
  assert.equal((await reqJson(env, 'GET', '/v1/auth/me', { token: reg.json.sessionToken })).status, 401);

  // GitHub OAuth HTML handoff fallback + automatic handle collision resolution when "OctoBuilder" is already taken.
  const start = await worker.fetch(new Request('https://league-api.sailinglabs.ai/v1/auth/github/start'), env);
  const state = new URL(start.headers.get('Location')).searchParams.get('state');
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  globalThis.fetch = async (url) => {
    if (String(url) === 'https://github.com/login/oauth/access_token') {
      return Response.json({ access_token: 'gho_collision_test' });
    }
    return Response.json({ id: 777888, login: 'OctoBuilder', avatar_url: 'https://evil.example/avatar.png' });
  };

  const cbHtml = await worker.fetch(
    new Request(`https://league-api.sailinglabs.ai/v1/auth/github/callback?code=abcdefgh1234&state=${encodeURIComponent(state)}`),
    env,
  );
  assert.equal(cbHtml.status, 200);
  assert.match(cbHtml.headers.get('Content-Type'), /^text\/html/);
  assert.match(cbHtml.headers.get('Content-Security-Policy'), /default-src 'none'/);
  const html = await cbHtml.text();
  const codeMatch = /aiud_gh_[a-f0-9]{48}/.exec(html);
  assert.ok(codeMatch, 'Expected one-time handoff code in HTML page');

  const exchanged = await reqJson(env, 'POST', '/v1/auth/github/exchange', {
    body: { handoffCode: codeMatch[0], deviceLabel: 'GitHub Mac' },
  });
  assert.equal(exchanged.status, 200);
  // Collided handle resolved cleanly to gh-777888, and non-GitHub avatar URL stripped to null!
  assert.equal(exchanged.json.account.handle, 'gh-777888');
  assert.equal(exchanged.json.account.avatarUrl, null);
});
