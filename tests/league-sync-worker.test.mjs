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
  deriveEmailHash,
  generateEmailOtpCode,
  generateRecoveryCode,
  handleAuthRequest,
  hashEmailOtpCode,
  hashRecoveryCode,
  isAnonymousHandle,
  maskEmail,
  normalizeEmail,
  normalizeEmailOtpCode,
  normalizeRecoveryCode,
  sanitizeDeviceLabel,
  sanitizeGoogleAvatarUrl,
  timingSafeEqualBytes,
  validateHandle,
  verifyRecoveryCode,
} from '../league/accounts.mjs';
import { validateDailyRow, validateQuotaRow } from '../league/sync.mjs';
import worker from '../league/worker.mjs';
import { firstSyncSources, sources } from '../collector/league/stats.mjs';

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
  for (const name of ['schema', 'circles', 'sync', 'sync', 'migrations/0003_sync_partitions', 'migrations/0003_sync_partitions']) {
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
async function localSyncD1(t, { legacy = false } = {}) {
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
  for (const name of ['schema', 'circles', 'sync', 'sync', 'migrations/0003_sync_partitions', 'migrations/0003_sync_partitions']) {
    if (legacy && name.startsWith('migrations/')) continue;
    for (const statement of applySqlFile(db, name)) {
      const schema = legacy ? statement.replace(
        /CHECK\(source IN \([^)]+\)\)/,
        "CHECK(source IN ('codex', 'claude', 'kimi', 'antigravity'))",
      ) : statement;
      await db.prepare(schema).run();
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

  // Providers check without GitHub/Google/Email secrets.
  const providersOff = await reqJson(env, 'GET', '/v1/auth/providers');
  assert.equal(providersOff.status, 200);
  assert.deepEqual(providersOff.json, { recoveryCode: true, github: false, google: false, emailOtp: false });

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
  assert.deepEqual(providers.json, { recoveryCode: true, github: true, google: false, emailOtp: false });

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
  globalThis.fetch = async (url, init) => {
    const target = String(url);
    assert.equal(init?.redirect, 'manual');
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
  assert.ok(isAnonymousHandle(handoffRedirect.searchParams.get('handle')));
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
  assert.equal(exchanged.json.account.handle, handoffRedirect.searchParams.get('handle'));
  assert.equal(exchanged.json.account.avatarUrl, 'https://avatars.githubusercontent.com/u/424242');
  assert.equal(exchanged.json.device.label, 'Studio Mac');
  assert.match(exchanged.json.sessionToken, /^aiud_s_[a-f0-9]{64}$/);

  // Simulate a pre-upgrade profile alias on both the account and Open League.
  // Existing sessions must publish under an anonymous alias as well.
  const accountId = exchanged.json.account.id;
  await db.prepare("UPDATE sync_accounts SET handle = 'OctoBuilder' WHERE id = ?").bind(accountId).run();
  await db.prepare(`INSERT INTO league_members(room,member,alias,joined)
    SELECT 'open', member_digest, handle, created_at FROM sync_accounts WHERE id = ?`).bind(accountId).run();
  const today = new Date().toISOString().slice(0, 10);
  const token = exchanged.json.sessionToken;
  const push = await reqJson(ghEnv, 'POST', '/v1/sync/push', {
    token, body: { dailyUsage: [
      { utcDate: today, source: 'codex', model: 'gpt-5.4', sessionHash: 'a'.repeat(32), totalTokens: 12000 },
    ] },
  });
  assert.equal(push.status, 200);
  const publish = await reqJson(ghEnv, 'POST', '/v1/sync/leaderboard/publish', {
    token, body: { periods: [today] },
  });
  assert.equal(publish.status, 200);
  const alias = await db.prepare("SELECT alias FROM league_members WHERE room = 'open'").first('alias');
  assert.ok(isAnonymousHandle(alias));
  assert.equal(publish.json.handle, alias);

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
  assert.equal(cbHtml.headers.get('Cache-Control'), 'no-store, no-transform');
  const html = await cbHtml.text();
  const codeMatch = /aiud_gh_[a-f0-9]{48}/.exec(html);
  assert.ok(codeMatch, 'Expected one-time handoff code in HTML page');

  const exchanged = await reqJson(env, 'POST', '/v1/auth/github/exchange', {
    body: { handoffCode: codeMatch[0], deviceLabel: 'GitHub Mac' },
  });
  assert.equal(exchanged.status, 200);
  // The alias reveals neither login nor provider ID, and non-GitHub avatars are dropped.
  assert.ok(isAnonymousHandle(exchanged.json.account.handle));
  assert.equal(exchanged.json.account.avatarUrl, null);
});

test('Google OAuth start, callback, open-redirect guard, single-use handoff, state replay, and multi-device linking', async (t) => {
  const db = createMemoryD1();
  t.after(() => db.close());

  // Without Google credentials -> 501 and providers advertises google: false.
  const noGoogleEnv = { LEAGUE: db, LIMIT: allow };
  assert.equal((await reqJson(noGoogleEnv, 'GET', '/v1/auth/google/start')).status, 501);
  assert.equal((await reqJson(noGoogleEnv, 'GET', '/v1/auth/google/callback')).status, 501);

  const env = {
    LEAGUE: db,
    LIMIT: allow,
    SYNC_PEPPER: 'test-pepper-google',
    GITHUB_CLIENT_ID: 'gh_client_123',
    GITHUB_CLIENT_SECRET: 'gh_secret_123',
    GOOGLE_CLIENT_ID: 'google_client_123.apps.googleusercontent.com',
    GOOGLE_CLIENT_SECRET: 'google_secret_super_random_789',
  };

  // Providers endpoint advertises google: true alongside github: true.
  const providers = await reqJson(env, 'GET', '/v1/auth/providers');
  assert.deepEqual(providers.json, {
    recoveryCode: true,
    github: true,
    google: true,
    emailOtp: false,
  });

  // Google avatar sanitizer accepts Google lh*.googleusercontent.com URLs and rejects foreign hosts.
  assert.equal(
    sanitizeGoogleAvatarUrl('https://lh3.googleusercontent.com/a/ACg8ocK_demo12345=s96-c'),
    'https://lh3.googleusercontent.com/a/ACg8ocK_demo12345=s96-c',
  );
  assert.equal(sanitizeGoogleAvatarUrl('https://evil.example/avatar.png'), null);
  assert.equal(sanitizeGoogleAvatarUrl('https://lh3.googleusercontent.com/a/abc?x=1'), null);

  // Open-redirect guard rejects non-loopback callback URLs.
  for (const badCb of ['https://evil.example/steal', 'http://192.168.1.50:4317/cb', 'javascript:alert(1)']) {
    const bad = await reqJson(env, 'GET', `/v1/auth/google/start?callbackUrl=${encodeURIComponent(badCb)}`);
    assert.equal(bad.status, 400);
  }

  // Start Google OAuth with valid loopback callbackUrl (allowed even with Sec-Fetch-Site: cross-site redirect).
  const start1 = await worker.fetch(
    new Request(
      'https://league-api.sailinglabs.ai/v1/auth/google/start?deviceLabel=Work%20MacBook&platform=darwin&callbackUrl=http%3A%2F%2F127.0.0.1%3A4317%2Fcallback',
      { headers: { 'Sec-Fetch-Site': 'cross-site' } },
    ),
    env,
  );
  assert.equal(start1.status, 302);
  const authUrl = new URL(start1.headers.get('Location'));
  assert.equal(authUrl.origin, 'https://accounts.google.com');
  assert.equal(authUrl.pathname, '/o/oauth2/v2/auth');
  assert.equal(authUrl.searchParams.get('client_id'), env.GOOGLE_CLIENT_ID);
  assert.equal(authUrl.searchParams.get('response_type'), 'code');
  assert.equal(authUrl.searchParams.get('scope'), 'openid profile');
  assert.equal(authUrl.searchParams.get('redirect_uri'), 'https://league-api.sailinglabs.ai/v1/auth/google/callback');
  const state1 = authUrl.searchParams.get('state');
  assert.ok(state1 && state1.includes('.'));

  // Cross-provider state isolation: a GitHub-signed state MUST be rejected on Google callback!
  const ghStart = await worker.fetch(new Request('https://league-api.sailinglabs.ai/v1/auth/github/start'), env);
  const ghState = new URL(ghStart.headers.get('Location')).searchParams.get('state');
  const crossState = await worker.fetch(
    new Request(`https://league-api.sailinglabs.ai/v1/auth/google/callback?code=4%2F0AQlEd8_valid_code&state=${encodeURIComponent(ghState)}`),
    env,
  );
  assert.equal(crossState.status, 400);

  // Tampered state is rejected.
  const badState = await worker.fetch(
    new Request(`https://league-api.sailinglabs.ai/v1/auth/google/callback?code=4%2F0AQlEd8_valid_code&state=${encodeURIComponent(state1 + 'x')}`),
    env,
  );
  assert.equal(badState.status, 400);

  // Stub global fetch for Google token + userinfo endpoints.
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  let googlePicture = 'https://lh3.googleusercontent.com/a/ACg8ocK_validAvatar99=s96-c';
  globalThis.fetch = async (url, init) => {
    const target = String(url);
    assert.equal(init?.redirect, 'manual');
    if (target === 'https://oauth2.googleapis.com/token') {
      assert.equal(init.method, 'POST');
      assert.match(String(init.body), /grant_type=authorization_code/);
      return Response.json({ access_token: 'ya29.mock_google_token', token_type: 'Bearer' });
    }
    if (target === 'https://openidconnect.googleapis.com/v1/userinfo') {
      assert.equal(init.headers.Authorization, 'Bearer ya29.mock_google_token');
      return Response.json({
        sub: '108473829102938475612',
        name: 'Gary Builder',
        email: 'gary.private@gmail.com',
        picture: googlePicture,
      });
    }
    throw new Error(`Unexpected outbound fetch: ${target}`);
  };

  // Valid callback with Google-style slash authorization code redirects to validated loopback URL.
  const cb1 = await worker.fetch(
    new Request(
      `https://league-api.sailinglabs.ai/v1/auth/google/callback?code=${encodeURIComponent('4/0AQlEd8_mock_google_code')}&state=${encodeURIComponent(state1)}`,
      { headers: { 'Sec-Fetch-Site': 'cross-site' } },
    ),
    env,
  );
  assert.equal(cb1.status, 302);
  const redirect1 = new URL(cb1.headers.get('Location'));
  assert.equal(redirect1.origin, 'http://127.0.0.1:4317');
  assert.ok(isAnonymousHandle(redirect1.searchParams.get('handle')));
  assert.equal(redirect1.searchParams.get('provider'), 'google');
  const handoff1 = redirect1.searchParams.get('code');
  assert.match(handoff1, /^aiud_go_[a-f0-9]{48}$/);

  // Replaying the same OAuth state fails (single-use!).
  const replayState = await worker.fetch(
    new Request(
      `https://league-api.sailinglabs.ai/v1/auth/google/callback?code=${encodeURIComponent('4/0AQlEd8_mock_google_code')}&state=${encodeURIComponent(state1)}`,
    ),
    env,
  );
  assert.equal(replayState.status, 400);

  // Verify raw Google email NEVER appears in D1!
  const allAccountsDump = JSON.stringify((await db.prepare('SELECT * FROM sync_accounts').all()).results);
  assert.ok(!allAccountsDump.includes('gary.private@gmail.com'));

  // Cross-provider handoff isolation: Google handoff rejected by GitHub exchange!
  const wrongExchange = await reqJson(env, 'POST', '/v1/auth/github/exchange', {
    body: { handoffCode: handoff1 },
  });
  assert.equal(wrongExchange.status, 401);

  // Exchange Device #1 handoff code for session token.
  const ex1 = await reqJson(env, 'POST', '/v1/auth/google/exchange', {
    body: { handoffCode: handoff1 },
  });
  assert.equal(ex1.status, 200);
  assert.equal(ex1.json.account.provider, 'google');
  assert.equal(ex1.json.account.handle, redirect1.searchParams.get('handle'));
  assert.equal(ex1.json.account.avatarUrl, googlePicture);
  assert.equal(ex1.json.device.label, 'Work MacBook');
  assert.match(ex1.json.sessionToken, /^aiud_s_[a-f0-9]{64}$/);

  // Replaying handoff code fails (401).
  const replayHandoff = await reqJson(env, 'POST', '/v1/auth/google/exchange', {
    body: { handoffCode: handoff1 },
  });
  assert.equal(replayHandoff.status, 401);

  // Device #2 signs in with the SAME Google account (JSON handoff mode, invalid avatar stripped) -> links to existing account!
  googlePicture = 'https://evil.example/fake.png';
  const start2 = await worker.fetch(
    new Request('https://league-api.sailinglabs.ai/v1/auth/google/start?deviceLabel=Studio%20Mini&platform=darwin'),
    env,
  );
  const state2 = new URL(start2.headers.get('Location')).searchParams.get('state');
  const cb2 = await worker.fetch(
    new Request(
      `https://league-api.sailinglabs.ai/v1/auth/google/callback?code=${encodeURIComponent('4/0AQlEd8_second_device')}&state=${encodeURIComponent(state2)}`,
      { headers: { Accept: 'application/json' } },
    ),
    env,
  );
  assert.equal(cb2.status, 200);
  const cb2Json = await cb2.json();
  assert.equal(cb2Json.ok, true);
  assert.equal(cb2Json.account.id, ex1.json.account.id);
  assert.match(cb2Json.handoffCode, /^aiud_go_[a-f0-9]{48}$/);

  const ex2 = await reqJson(env, 'POST', '/v1/auth/google/exchange', {
    body: { handoffCode: cb2Json.handoffCode },
  });
  assert.equal(ex2.status, 200);
  assert.equal(ex2.json.account.id, ex1.json.account.id);
  assert.equal(ex2.json.account.handle, ex1.json.account.handle);
  assert.equal(ex2.json.account.avatarUrl, null);
  assert.notEqual(ex2.json.deviceId, ex1.json.deviceId);

  const me = await reqJson(env, 'GET', '/v1/auth/me', { token: ex2.json.sessionToken });
  assert.equal(me.status, 200);
  assert.equal(me.json.devices.length, 2);

  // Another Google user with the SAME display name ("Gary Builder") collides cleanly -> HTML handoff + unique fallback handle!
  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target === 'https://oauth2.googleapis.com/token') {
      return Response.json({ access_token: 'ya29.mock_google_collision' });
    }
    if (target === 'https://openidconnect.googleapis.com/v1/userinfo') {
      return Response.json({
        sub: '209876543210987654321',
        name: 'Gary Builder',
        email: 'other.gary@gmail.com',
      });
    }
    throw new Error(`Unexpected outbound fetch: ${target}`);
  };
  const start3 = await worker.fetch(new Request('https://league-api.sailinglabs.ai/v1/auth/google/start'), env);
  const state3 = new URL(start3.headers.get('Location')).searchParams.get('state');
  const cbHtml = await worker.fetch(
    new Request(`https://league-api.sailinglabs.ai/v1/auth/google/callback?code=${encodeURIComponent('4/0AQlEd8_html_cb')}&state=${encodeURIComponent(state3)}`),
    env,
  );
  assert.equal(cbHtml.status, 200);
  assert.match(cbHtml.headers.get('Content-Type'), /^text\/html/);
  assert.match(cbHtml.headers.get('Content-Security-Policy'), /default-src 'none'/);
  const html = await cbHtml.text();
  const codeMatch = /aiud_go_[a-f0-9]{48}/.exec(html);
  assert.ok(codeMatch, 'Expected one-time Google handoff code in HTML page');
  const ex3 = await reqJson(env, 'POST', '/v1/auth/google/exchange', {
    body: { handoffCode: codeMatch[0], deviceLabel: 'Linux Laptop', platform: 'linux' },
  });
  assert.equal(ex3.status, 200);
  assert.ok(isAnonymousHandle(ex3.json.account.handle));
  assert.notEqual(ex3.json.account.handle, ex1.json.account.handle);
  assert.notEqual(ex3.json.account.id, ex1.json.account.id);
});

test('a refused GitHub or Google sign-in goes back to the waiting app', async (t) => {
  const db = createMemoryD1();
  t.after(() => db.close());
  const env = {
    LEAGUE: db,
    LIMIT: allow,
    GITHUB_CLIENT_ID: 'gh_client_123',
    GITHUB_CLIENT_SECRET: 'gh_secret_super_random_456',
    GOOGLE_CLIENT_ID: 'google_client_123',
    GOOGLE_CLIENT_SECRET: 'google_secret_super_random_456',
  };
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  globalThis.fetch = async (url) => {
    throw new Error(`Unexpected outbound fetch: ${url}`);
  };
  const at = (path) => worker.fetch(new Request(`https://league-api.sailinglabs.ai/v1/auth/${path}`), env);
  const begin = async (provider, query = '') => {
    const start = await at(`${provider}/start${query}`);
    assert.equal(start.status, 302);
    return encodeURIComponent(new URL(start.headers.get('Location')).searchParams.get('state'));
  };

  const app = `?callbackUrl=${encodeURIComponent('http://127.0.0.1:4999/api/cloud-sync/oauth/callback?state=of-the-app')}`;
  for (const provider of ['github', 'google']) {
    const state = await begin(provider, app);
    const refusal = `${provider}/callback?error=access_denied&error_description=%3Cb%3Eno%3C%2Fb%3E&state=`;

    // Only the state this service signed names a place to go back to.
    assert.equal((await at(`${refusal}${state}x`)).status, 400);

    const back = await at(`${refusal}${state}`);
    assert.equal(back.status, 302);
    assert.equal(back.headers.get('Cache-Control'), 'no-store');
    const target = new URL(back.headers.get('Location'));
    assert.equal(target.origin + target.pathname, 'http://127.0.0.1:4999/api/cloud-sync/oauth/callback');
    assert.deepEqual(Object.fromEntries(target.searchParams), {
      state: 'of-the-app', error: 'access_denied', provider,
    });

    // It ends that sign-in, for a code as well.
    assert.equal((await at(`${refusal}${state}`)).status, 400);
    assert.equal((await at(`${provider}/callback?code=validcode1234&state=${state}`)).status, 400);

    // Versions that paste a code gave no address.
    const plain = await at(`${refusal}${await begin(provider)}`);
    assert.equal(plain.status, 403);
    assert.deepEqual(await plain.json(), { error: 'The sign-in was refused' });
  }
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM sync_accounts').first('n'), 0);
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM sync_oauth_handoffs').first('n'), 0);
});

test('Email 6-digit OTP: unconfigured 503, Resend/webhook delivery, salted-hash-only storage, 5-attempt lockout, TTL expiry, rate limit, and multi-device linking', async (t) => {
  const db = createMemoryD1();
  t.after(() => db.close());

  // Unit-check email validators, masking, and OTP helpers.
  assert.equal(normalizeEmail('  123456789@QQ.COM  '), '123456789@qq.com');
  assert.equal(normalizeEmail('Alice.Dev+work@163.com'), 'alice.dev+work@163.com');
  assert.equal(normalizeEmail('not-an-email'), null);
  assert.equal(normalizeEmail('a@localhost'), null);
  assert.equal(normalizeEmail('a@b.c'), null);
  assert.equal(normalizeEmail('bad\r\n@example.com'), null);
  assert.equal(maskEmail('123456789@qq.com'), '1****9@qq.com');
  assert.equal(maskEmail('ab@163.com'), 'a*@163.com');
  assert.equal(maskEmail('x@qq.com'), '*@qq.com');
  assert.equal(normalizeEmailOtpCode(' 123 456 '), '123456');
  assert.equal(normalizeEmailOtpCode('123-456'), '123456');
  assert.equal(normalizeEmailOtpCode('12345'), null);
  assert.equal(normalizeEmailOtpCode('abcdef'), null);
  assert.match(generateEmailOtpCode(), /^\d{6}$/);
  const h1 = await deriveEmailHash('user@qq.com', { SYNC_PEPPER: 'p1' });
  const h2 = await deriveEmailHash('user@qq.com', { SYNC_PEPPER: 'p2' });
  assert.notEqual(h1, h2);
  assert.match(await hashEmailOtpCode('123456', 'a'.repeat(32), h1), /^[a-f0-9]{64}$/);

  // 1) Unconfigured server returns 503 with exact error and emailOtp: false.
  const offEnv = { LEAGUE: db, LIMIT: allow, SYNC_PEPPER: 'pepper-email-test' };
  const providersOff = await reqJson(offEnv, 'GET', '/v1/auth/providers');
  assert.deepEqual(providersOff.json, { recoveryCode: true, github: false, google: false, emailOtp: false });
  const startOff = await reqJson(offEnv, 'POST', '/v1/auth/email/start', {
    body: { email: '123456789@qq.com' },
  });
  assert.equal(startOff.status, 503);
  assert.equal(startOff.json.error, 'Email verification is not configured on this server');
  const verifyOff = await reqJson(offEnv, 'POST', '/v1/auth/email/verify', {
    body: { email: '123456789@qq.com', code: '123456' },
  });
  assert.equal(verifyOff.status, 503);
  assert.equal(verifyOff.json.error, 'Email verification is not configured on this server');

  // 2) Add a banned word to test handle moderation on email auth.
  await db.prepare("INSERT INTO league_words(word, whole) VALUES('forbiddenword', 0)").run();

  // 3) Configured with injected SEND_EMAIL hook (simulating QQ Mail user).
  const sentEmails = [];
  const hookEnv = {
    LEAGUE: db,
    LIMIT: allow,
    SYNC_PEPPER: 'pepper-email-test',
    SEND_EMAIL: async (msg) => {
      sentEmails.push(msg);
      return true;
    },
  };
  const providersOn = await reqJson(hookEnv, 'GET', '/v1/auth/providers');
  assert.deepEqual(providersOn.json, { recoveryCode: true, github: false, google: false, emailOtp: true });

  // Invalid emails rejected with 400.
  for (const badEmail of ['', 'invalid', 'foo@bar', 'foo@bar..com', 'a b@qq.com']) {
    const resp = await reqJson(hookEnv, 'POST', '/v1/auth/email/start', { body: { email: badEmail } });
    assert.equal(resp.status, 400);
  }
  // Banned requested handle rejected with 422.
  const bannedStart = await reqJson(hookEnv, 'POST', '/v1/auth/email/start', {
    body: { email: '123456789@qq.com', handle: 'f0rbiddenword' },
  });
  assert.equal(bannedStart.status, 422);

  // Start OTP for QQ Mail user with requested handle.
  const start1 = await reqJson(hookEnv, 'POST', '/v1/auth/email/start', {
    body: { email: '123456789@QQ.COM', handle: 'ChinaDev' },
  });
  assert.equal(start1.status, 200);
  assert.deepEqual(start1.json, { ok: true, expiresInSeconds: 600 });
  assert.equal(sentEmails.length, 1);
  assert.equal(sentEmails[0].to, '123456789@qq.com');
  assert.equal(sentEmails[0].expiresInSeconds, 600);
  assert.equal(sentEmails[0].app, 'BurnRings');
  const code1 = sentEmails[0].code;
  assert.match(code1, /^\d{6}$/);

  // Privacy check: raw email and raw 6-digit code MUST NEVER appear anywhere in D1!
  const otpRowsDump = JSON.stringify((await db.prepare('SELECT * FROM sync_email_otps').all()).results);
  assert.ok(!otpRowsDump.includes('123456789@qq.com'));
  assert.ok(!otpRowsDump.includes('123456789@QQ.COM'));
  assert.ok(!otpRowsDump.includes(code1));

  // Wrong-code attempt increment + 5-attempt lockout!
  const wrongCode = code1 === '000000' ? '999999' : '000000';
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    const wrong = await reqJson(hookEnv, 'POST', '/v1/auth/email/verify', {
      body: { email: '123456789@qq.com', code: wrongCode, deviceLabel: 'MacBook Pro' },
    });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.json.attemptsRemaining, 5 - attempt);
  }
  // 5th wrong attempt triggers lockout (429) and wipes code_hash/code_salt!
  const fifthWrong = await reqJson(hookEnv, 'POST', '/v1/auth/email/verify', {
    body: { email: '123456789@qq.com', code: wrongCode, deviceLabel: 'MacBook Pro' },
  });
  assert.equal(fifthWrong.status, 429);
  assert.equal(fifthWrong.json.locked, true);
  assert.equal(fifthWrong.json.attemptsRemaining, 0);

  // Even the previously valid code MUST fail after 5-attempt lockout!
  const afterLockout = await reqJson(hookEnv, 'POST', '/v1/auth/email/verify', {
    body: { email: '123456789@qq.com', code: code1, deviceLabel: 'MacBook Pro' },
  });
  assert.equal(afterLockout.status, 429);
  assert.equal(afterLockout.json.locked, true);

  // Request a fresh OTP (send #2), then verify with formatted 6-digit code ("123 456")!
  const start2 = await reqJson(hookEnv, 'POST', '/v1/auth/email/start', {
    body: { email: '123456789@qq.com', handle: 'ChinaDev' },
  });
  assert.equal(start2.status, 200);
  const code2 = sentEmails[1].code;
  const formattedCode2 = `${code2.slice(0, 3)} ${code2.slice(3)}`;

  const verify1 = await reqJson(hookEnv, 'POST', '/v1/auth/email/verify', {
    body: { email: '123456789@qq.com', code: formattedCode2, deviceLabel: 'MacBook Pro', platform: 'darwin' },
  });
  assert.equal(verify1.status, 200);
  assert.equal(verify1.json.account.provider, 'email');
  assert.equal(verify1.json.account.handle, 'ChinaDev');
  assert.equal(verify1.json.device.label, 'MacBook Pro');
  assert.match(verify1.json.sessionToken, /^aiud_s_[a-f0-9]{64}$/);

  // Replaying the consumed 6-digit code fails (401, single-use!).
  const replayCode = await reqJson(hookEnv, 'POST', '/v1/auth/email/verify', {
    body: { email: '123456789@qq.com', code: code2, deviceLabel: 'MacBook Pro' },
  });
  assert.equal(replayCode.status, 401);

  // Confirm raw email STILL never appears in sync_accounts or sync_email_otps!
  const fullDbDump = JSON.stringify({
    accounts: (await db.prepare('SELECT * FROM sync_accounts').all()).results,
    otps: (await db.prepare('SELECT * FROM sync_email_otps').all()).results,
  });
  assert.ok(!fullDbDump.includes('123456789@qq.com'));
  assert.ok(!fullDbDump.includes(code2));

  // Device #2 signs in with the SAME email (uppercase) -> resolves to EXISTING account & merges history!
  const today = new Date().toISOString().slice(0, 10);
  const pushDev1 = await reqJson(hookEnv, 'POST', '/v1/sync/push', {
    token: verify1.json.sessionToken,
    body: {
      dailyUsage: [
        { utcDate: today, source: 'codex', model: 'gpt-5.4', sessionHash: 'a'.repeat(32), totalTokens: 11_000 },
      ],
    },
  });
  assert.equal(pushDev1.status, 200);

  const start3 = await reqJson(hookEnv, 'POST', '/v1/auth/email/start', {
    body: { email: '123456789@QQ.COM' },
  });
  assert.equal(start3.status, 200);
  const code3 = sentEmails[2].code;
  const verify2 = await reqJson(hookEnv, 'POST', '/v1/auth/email/verify', {
    body: { email: '123456789@QQ.COM', code: code3, deviceLabel: 'Linux Server', platform: 'linux' },
  });
  assert.equal(verify2.status, 200);
  assert.equal(verify2.json.account.id, verify1.json.account.id);
  assert.equal(verify2.json.account.handle, 'ChinaDev');
  assert.notEqual(verify2.json.deviceId, verify1.json.deviceId);

  // Device #2 immediately sees Device #1's history!
  const pullDev2 = await reqJson(hookEnv, 'GET', '/v1/sync/pull', { token: verify2.json.sessionToken });
  assert.equal(pullDev2.status, 200);
  assert.equal(pullDev2.json.totals.totalTokens, 11_000);
  assert.equal(pullDev2.json.devices.length, 2);

  // Per-email send rate limiting: sends #4 and #5 succeed, send #6 within 15-minute window returns 429!
  assert.equal((await reqJson(hookEnv, 'POST', '/v1/auth/email/start', { body: { email: '123456789@qq.com' } })).status, 200);
  assert.equal((await reqJson(hookEnv, 'POST', '/v1/auth/email/start', { body: { email: '123456789@qq.com' } })).status, 200);
  const sixthSend = await reqJson(hookEnv, 'POST', '/v1/auth/email/start', { body: { email: '123456789@qq.com' } });
  assert.equal(sixthSend.status, 429);
  assert.ok(Number(sixthSend.headers.get('Retry-After')) >= 1);

  // 4) TTL expiration check using direct handleAuthRequest with deterministic clock `now`.
  const t0 = 1_760_000_000_000;
  let capturedTtlCode = null;
  const directReply = (payload, status = 200, more = {}) =>
    new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json', ...more } });
  const ttlStart = await handleAuthRequest({
    req: new Request('https://league-api.sailinglabs.ai/v1/auth/email/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'expiry.user@163.com' }),
    }),
    url: new URL('https://league-api.sailinglabs.ai/v1/auth/email/start'),
    env: offEnv,
    db,
    now: t0,
    reply: directReply,
    sendEmail: async ({ code }) => {
      capturedTtlCode = code;
      return true;
    },
  });
  assert.equal(ttlStart.status, 200);
  assert.match(capturedTtlCode, /^\d{6}$/);

  // 601 seconds later -> expired (401)!
  const ttlVerifyExpired = await handleAuthRequest({
    req: new Request('https://league-api.sailinglabs.ai/v1/auth/email/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'expiry.user@163.com', code: capturedTtlCode, deviceLabel: 'Laptop' }),
    }),
    url: new URL('https://league-api.sailinglabs.ai/v1/auth/email/verify'),
    env: offEnv,
    db,
    now: t0 + 601_000,
    reply: directReply,
    sendEmail: async () => true,
  });
  assert.equal(ttlVerifyExpired.status, 401);

  // 5) Email sign-ins without a requested handle never publish a mailbox prefix.
  const autoStart1 = await reqJson(hookEnv, 'POST', '/v1/auth/email/start', {
    body: { email: 'forbiddenword@163.com' },
  });
  assert.equal(autoStart1.status, 200);
  const autoCode1 = sentEmails[sentEmails.length - 1].code;
  const autoVerify1 = await reqJson(hookEnv, 'POST', '/v1/auth/email/verify', {
    body: { email: 'forbiddenword@163.com', code: autoCode1 },
  });
  assert.equal(autoVerify1.status, 200);
  assert.ok(isAnonymousHandle(autoVerify1.json.account.handle));

  // ChinaDev is already taken -> explicit handle collision returns 409 WITHOUT burning OTP,
  // and omitting handle auto-deduplicates cleanly using the same 6-digit code!
  const autoStart2 = await reqJson(hookEnv, 'POST', '/v1/auth/email/start', {
    body: { email: 'ChinaDev@163.com' },
  });
  assert.equal(autoStart2.status, 200);
  const autoCode2 = sentEmails[sentEmails.length - 1].code;
  const takenExplicit = await reqJson(hookEnv, 'POST', '/v1/auth/email/verify', {
    body: { email: 'ChinaDev@163.com', code: autoCode2, handle: 'ChinaDev' },
  });
  assert.equal(takenExplicit.status, 409);
  const autoVerify2 = await reqJson(hookEnv, 'POST', '/v1/auth/email/verify', {
    body: { email: 'ChinaDev@163.com', code: autoCode2 },
  });
  assert.equal(autoVerify2.status, 200);
  assert.ok(isAnonymousHandle(autoVerify2.json.account.handle));

  // Per-IP rate limiting via env.LIMIT rejects email/start cleanly with 429 + Retry-After.
  const limitedEnv = {
    ...hookEnv,
    LIMIT: { limit: async ({ key }) => ({ success: key !== '203.0.113.9' }) },
  };
  const ipLimited = await reqJson(limitedEnv, 'POST', '/v1/auth/email/start', {
    headers: { 'CF-Connecting-IP': '203.0.113.9' },
    body: { email: 'rate.ip@qq.com' },
  });
  assert.equal(ipLimited.status, 429);
  assert.equal(ipLimited.headers.get('Retry-After'), '60');

  // 6) Verify Resend REST API and custom EMAIL_WEBHOOK_URL delivery modes via mocked fetch.
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  const capturedFetches = [];
  globalThis.fetch = async (url, init) => {
    capturedFetches.push({ url: String(url), method: init.method, headers: init.headers, body: JSON.parse(init.body) });
    return Response.json({ id: 'msg_123' }, { status: 200 });
  };

  const resendEnv = {
    LEAGUE: db,
    LIMIT: allow,
    SYNC_PEPPER: 'pepper-email-test',
    RESEND_API_KEY: 're_test_123456',
    EMAIL_FROM: 'BurnRings <sync@sailinglabs.ai>',
  };
  assert.equal((await reqJson(resendEnv, 'GET', '/v1/auth/providers')).json.emailOtp, true);
  const resendStart = await reqJson(resendEnv, 'POST', '/v1/auth/email/start', {
    body: { email: 'resend.user@gmail.com' },
  });
  assert.equal(resendStart.status, 200);
  assert.equal(capturedFetches[0].url, 'https://api.resend.com/emails');
  assert.equal(capturedFetches[0].headers.Authorization, 'Bearer re_test_123456');
  assert.equal(capturedFetches[0].body.from, 'BurnRings <sync@sailinglabs.ai>');
  assert.deepEqual(capturedFetches[0].body.to, ['resend.user@gmail.com']);
  // Resend keeps the subjects of sent mails in its log too.
  assert.doesNotMatch(capturedFetches[0].body.subject, /\d/);
  assert.match(capturedFetches[0].body.text, /\b\d{6}\b/);

  const webhookEnv = {
    LEAGUE: db,
    LIMIT: allow,
    SYNC_PEPPER: 'pepper-email-test',
    EMAIL_WEBHOOK_URL: 'https://mailer.example.com/v1/send-otp',
    EMAIL_WEBHOOK_TOKEN: 'wh_secret_token_99',
  };
  assert.equal((await reqJson(webhookEnv, 'GET', '/v1/auth/providers')).json.emailOtp, true);
  const webhookStart = await reqJson(webhookEnv, 'POST', '/v1/auth/email/start', {
    body: { email: 'webhook.user@163.com' },
  });
  assert.equal(webhookStart.status, 200);
  assert.equal(capturedFetches[1].url, 'https://mailer.example.com/v1/send-otp');
  assert.equal(capturedFetches[1].headers.Authorization, 'Bearer wh_secret_token_99');
  assert.equal(capturedFetches[1].body.to, 'webhook.user@163.com');
  assert.match(capturedFetches[1].body.code, /^\d{6}$/);
  assert.equal(capturedFetches[1].body.expiresInSeconds, 600);
  assert.equal(capturedFetches[1].body.app, 'BurnRings');

  // 7) Scheduled cron prunes expired sync_email_otps rows cleanly.
  const beforeCron = await db.prepare('SELECT COUNT(*) AS n FROM sync_email_otps').first('n');
  assert.ok(beforeCron >= 1);
  await db.prepare('UPDATE sync_email_otps SET expires_at = 1, window_started_at = 1').run();
  await worker.scheduled(null, hookEnv);
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM sync_email_otps').first('n'), 0);
});

test('Worker D1 integration: Google OAuth + Email 6-digit OTP on real Wrangler D1', needsWrangler, async (t) => {
  const db = await localSyncD1(t);
  const sent = [];
  const env = {
    LEAGUE: db,
    LIMIT: allow,
    SYNC_PEPPER: 'wrangler-d1-pepper',
    GOOGLE_CLIENT_ID: 'd1_google_id',
    GOOGLE_CLIENT_SECRET: 'd1_google_secret',
    SEND_EMAIL: async (msg) => {
      sent.push(msg);
      return true;
    },
  };

  const providers = await reqJson(env, 'GET', '/v1/auth/providers');
  assert.deepEqual(providers.json, { recoveryCode: true, github: false, google: true, emailOtp: true });

  // Email OTP create + second-device link + account wipe removes sync_email_otps row too.
  assert.equal((await reqJson(env, 'POST', '/v1/auth/email/start', { body: { email: 'd1.user@qq.com', handle: 'D1EmailUser' } })).status, 200);
  const verify = await reqJson(env, 'POST', '/v1/auth/email/verify', {
    body: { email: 'd1.user@qq.com', code: sent[0].code, deviceLabel: 'D1 Mac', platform: 'darwin' },
  });
  assert.equal(verify.status, 200);
  assert.equal(verify.json.account.provider, 'email');
  assert.equal(verify.json.account.handle, 'D1EmailUser');

  // Delete account cleans up both sync_accounts and sync_email_otps!
  assert.equal((await reqJson(env, 'DELETE', '/v1/auth/account', { token: verify.json.sessionToken })).status, 200);
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM sync_accounts').first('n'), 0);
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM sync_email_otps').first('n'), 0);

  // Scheduled cleanup succeeds on real Wrangler D1.
  await worker.scheduled(null, env);
});

for (const legacy of [false, true]) {
  test(`Worker D1: all source IDs, mixed push and replay on ${legacy ? 'upgraded' : 'new'} schema`, needsWrangler, async t => {
    const db = await localSyncD1(t, { legacy });
    const env = { LEAGUE: db, LIMIT: allow };
    const { json: account } = await reqJson(env, 'POST', '/v1/auth/register', {
      body: { handle: 'HistoryOwner', deviceLabel: 'Test' },
    });
    const token = account.sessionToken;
    const utcDate = new Date().toISOString().slice(0, 10);
    const dailyUsage = Object.keys(sources).map((source, index) => ({
      utcDate, source, model: 'other', sessionHash: index.toString(16).padStart(32, '0'),
      totalTokens: 11000, inputTokens: 7300, cachedTokens: 200, cacheWriteTokens: 500,
      outputTokens: 3000, reasoningTokens: 1000,
    }));
    const old = { ...dailyUsage[0], inputTokens: 5300, totalTokens: 9000 };
    const push = rows => reqJson(env, 'POST', '/v1/sync/push', { token, body: { dailyUsage: rows } });
    assert.equal((await push([old])).status, 200);
    if (legacy) {
      const schema = await db.prepare("SELECT sql FROM sqlite_schema WHERE name='sync_daily_usage'").first('sql');
      assert.doesNotMatch(schema, /opencode/);
      const before = await db.prepare('SELECT * FROM sync_daily_usage').first();
      const migration = readFileSync(new URL('../league/migrations/0001_sync_daily_sources.sql', import.meta.url), 'utf8');
      const statements = migration.split(';').map(sql => sql.trim()).filter(Boolean).map(sql => db.prepare(sql));
      await db.batch(statements);
      for (const stmt of applySqlFile(db, 'migrations/0003_sync_partitions')) await db.prepare(stmt).run();
      const versions = () => db.prepare('SELECT * FROM sync_partitions').all().then(r => r.results);
      const triggers = () => db.prepare("SELECT name, tbl_name FROM sqlite_schema WHERE type = 'trigger' ORDER BY name").all().then(r => r.results);
      const kept = [await versions(), await triggers()];
      await db.batch(applySqlFile(db, 'migrations/0004_sync_grok_source').join(';\n').split(/;\n(?=CREATE|INSERT|DROP|ALTER)/)
        .map(sql => db.prepare(sql)));
      assert.deepEqual([await versions(), await triggers()], kept);
      assert.deepEqual(await db.prepare('SELECT * FROM sync_daily_usage').first(), before);
      assert.equal((await db.prepare('PRAGMA foreign_key_check').all()).results.length, 0);
    }
    const index = await db.prepare("SELECT name FROM sqlite_schema WHERE name = 'sync_daily_usage_account_date'").first();
    assert.ok(index);
    const schema = await db.prepare("SELECT sql FROM sqlite_schema WHERE name='sync_daily_usage'").first('sql');
    const check = schema.match(/CHECK\(source IN \(([^)]+)\)\)/)[1];
    assert.deepEqual(check.split(',').map(id => id.trim().slice(1, -1)).sort(), Object.keys(sources).sort());
    for (let attempt = 0; attempt < 2; attempt++) {
      const mixed = await push(dailyUsage);
      assert.equal(mixed.status, 200);
      assert.equal(mixed.json.acceptedDaily, dailyUsage.length);
    }
    assert.equal((await push([{ ...old, source: 'unknown' }])).status, 400);
    assert.equal((await push([old])).status, 200);
    const pull = await reqJson(env, 'GET', '/v1/sync/pull?sources=' + Object.keys(sources).join(), { token });
    assert.deepEqual(pull.json.sources, Object.keys(sources));
    assert.equal(pull.json.totals.totalTokens, dailyUsage.length * 11000);
    assert.equal(pull.json.mergedRows.length, dailyUsage.length);
    // A client from before Grok Build refuses a pull that contains it.
    const older = await reqJson(env, 'GET', '/v1/sync/pull?changes=1', { token });
    assert.deepEqual(older.json.mergedRows.map(row => row.source).sort(), [...firstSyncSources].sort());
    assert.equal((await reqJson(env, 'DELETE', '/v1/auth/account', { token })).status, 200);
    assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM sync_daily_usage').first('n'), 0);
  });
}

test('Device slots follow live sessions and logout/relink preserves account history', async t => {
  const db = createMemoryD1();
  t.after(() => db.close());
  const env = { LEAGUE: db, LIMIT: allow };
  const handle = 'TwentyDevices';
  const { json: initial } = await reqJson(env, 'POST', '/v1/auth/register', { body: { handle } });
  let token = initial.sessionToken;
  const today = new Date().toISOString().slice(0, 10);
  const first = await reqJson(env, 'POST', '/v1/sync/push', {
    token,
    body: {
      dailyUsage: [{ utcDate: today, source: 'codex', model: 'other', sessionHash: 'a'.repeat(32), totalTokens: 9000 }],
      quotaHourly: [{ providerId: 'codex', windowId: 'weekly', hourBucket: Math.floor(Date.now() / 3600000), usedPercent: 53 }],
    },
  });
  assert.equal(first.status, 200);
  const link = () => reqJson(env, 'POST', '/v1/auth/link', {
    body: { handle, recoveryCode: initial.recoveryCode, deviceLabel: 'Test' },
  });
  for (let count = 0; count < 21; count++) {
    assert.equal((await reqJson(env, 'POST', '/v1/auth/logout', { token })).status, 200);
    assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM sync_devices').first('n'), 0);
    const linked = await link();
    assert.equal(linked.status, 200);
    token = linked.json.sessionToken;
  }
  for (let count = 1; count < 20; count++) assert.equal((await link()).status, 200);
  assert.equal((await link()).status, 409);
  // A legacy orphan and an expired device should not permanently consume slots.
  await db.prepare('DELETE FROM sync_sessions WHERE token_hash IN (SELECT token_hash FROM sync_sessions LIMIT 1)').run();
  await db.prepare('UPDATE sync_sessions SET expires_at = 1 WHERE token_hash IN (SELECT token_hash FROM sync_sessions LIMIT 1)').run();
  assert.equal((await link()).status, 200);
  const last = await link();
  assert.equal(last.status, 200);
  const pull = await reqJson(env, 'GET', '/v1/sync/pull?includeQuota=1', { token: last.json.sessionToken });
  assert.equal(pull.json.devices.length, 20);
  assert.equal(pull.json.totals.totalTokens, 9000);
  assert.equal(pull.json.quotaHourly[0].usedPercent, 53);
});

test('Post-login handle choice: GitHub account name opt-in, moderated custom nickname, conflict guard, anonymous reset, and D1 migration 0002', async (t) => {
  const db = createMemoryD1();
  t.after(() => db.close());
  await db.prepare("INSERT INTO league_words(word, whole) VALUES('badword', 0), ('违规词', 0)").run();

  const env = {
    LEAGUE: db,
    LIMIT: allow,
    GITHUB_CLIENT_ID: 'gh_handle_id',
    GITHUB_CLIENT_SECRET: 'gh_handle_secret',
  };

  // Unauthenticated PATCH rejected with 401; wrong method rejected with 405; CORS preflight advertises PATCH.
  assert.equal((await reqJson(env, 'PATCH', '/v1/auth/handle', { body: { handle: 'CleanName' } })).status, 401);
  const preflight = await worker.fetch(
    new Request('https://league-api.sailinglabs.ai/v1/auth/handle', {
      method: 'OPTIONS',
      headers: { Origin: 'http://127.0.0.1:4317' },
    }),
    env,
  );
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers.get('Access-Control-Allow-Methods'), /\bPATCH\b/);

  // Sign in via GitHub OAuth -> starts anonymous with suggestedHandle stored privately for the owner.
  const start = await worker.fetch(new Request('https://league-api.sailinglabs.ai/v1/auth/github/start'), env);
  const state = new URL(start.headers.get('Location')).searchParams.get('state');
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  globalThis.fetch = async (url) => {
    if (String(url) === 'https://github.com/login/oauth/access_token') {
      return Response.json({ access_token: 'gho_handle_choice' });
    }
    return Response.json({
      id: 192658339,
      login: '0xBigotry7',
      avatar_url: 'https://avatars.githubusercontent.com/u/192658339?v=4',
    });
  };
  const cb = await worker.fetch(
    new Request(`https://league-api.sailinglabs.ai/v1/auth/github/callback?code=validhandle123&state=${encodeURIComponent(state)}`, {
      headers: { Accept: 'application/json' },
    }),
    env,
  );
  assert.equal(cb.status, 200);
  const cbJson = await cb.json();
  assert.ok(isAnonymousHandle(cbJson.account.handle));
  assert.match(cbJson.account.handle, /^[A-Z][a-z]+[A-Z][a-z]+-\d{4}$/);
  assert.equal(cbJson.account.suggestedHandle, '0xBigotry7');
  assert.equal(cbJson.account.handleCustom, false);

  const ex = await reqJson(env, 'POST', '/v1/auth/github/exchange', {
    body: { handoffCode: cbJson.handoffCode, deviceLabel: 'MBP' },
  });
  assert.equal(ex.status, 200);
  const token = ex.json.sessionToken;
  assert.equal(ex.json.account.suggestedHandle, '0xBigotry7');
  assert.equal(ex.json.account.handleCustom, false);

  // Push and publish once under anonymous alias so league_members row exists.
  const today = new Date().toISOString().slice(0, 10);
  await reqJson(env, 'POST', '/v1/sync/push', {
    token,
    body: { dailyUsage: [{ utcDate: today, source: 'codex', model: 'gpt-5.4', sessionHash: 'c'.repeat(32), totalTokens: 15000 }] },
  });
  const pub0 = await reqJson(env, 'POST', '/v1/sync/leaderboard/publish', { token, body: { periods: [today] } });
  assert.equal(pub0.status, 200);

  // 1) Opt into GitHub account username -> updates sync_accounts & Open BurnBoard alias AND persists across /me and /pull!
  const useAcct = await reqJson(env, 'PATCH', '/v1/auth/handle', { token, body: { useAccountName: true } });
  assert.equal(useAcct.status, 200);
  assert.equal(useAcct.json.account.handle, '0xBigotry7');
  assert.equal(useAcct.json.account.handleCustom, true);
  assert.equal(
    await db.prepare("SELECT alias FROM league_members WHERE room = 'open'").first('alias'),
    '0xBigotry7',
  );
  const meAfter = await reqJson(env, 'GET', '/v1/auth/me', { token });
  assert.equal(meAfter.json.account.handle, '0xBigotry7');
  assert.equal(meAfter.json.account.suggestedHandle, '0xBigotry7');
  assert.equal(meAfter.json.account.handleCustom, true);

  // Subsequent GitHub login on Device #2 must preserve custom handle instead of clobbering back to Ringer-…!
  const start2 = await worker.fetch(new Request('https://league-api.sailinglabs.ai/v1/auth/github/start'), env);
  const state2 = new URL(start2.headers.get('Location')).searchParams.get('state');
  const cb2 = await worker.fetch(
    new Request(`https://league-api.sailinglabs.ai/v1/auth/github/callback?code=validhandle456&state=${encodeURIComponent(state2)}`, {
      headers: { Accept: 'application/json' },
    }),
    env,
  );
  const cb2Json = await cb2.json();
  assert.equal(cb2Json.account.handle, '0xBigotry7');

  // 2) Sensitive-word moderation blocks leetspeak & CJK prohibited words with 422 without changing handle.
  for (const blocked of ['b4dword', 'my违规词nick', 'BADWORD99']) {
    const rej = await reqJson(env, 'PATCH', '/v1/auth/handle', { token, body: { handle: blocked } });
    assert.equal(rej.status, 422, `Expected 422 for ${blocked}`);
    assert.equal(rej.json.error, 'Handle not allowed');
  }

  // Invalid format / length / ambiguous payload rejected with 400.
  assert.equal((await reqJson(env, 'PATCH', '/v1/auth/handle', { token, body: { handle: 'x' } })).status, 400);
  assert.equal((await reqJson(env, 'PATCH', '/v1/auth/handle', { token, body: { handle: 'a@b.com' } })).status, 400);
  assert.equal((await reqJson(env, 'PATCH', '/v1/auth/handle', { token, body: { handle: 'OkName', anonymous: true } })).status, 400);

  // 3) Collision against another sync account OR another Open League member returns 409.
  await reqJson(env, 'POST', '/v1/auth/register', { body: { handle: 'TakenName' } });
  const conflict = await reqJson(env, 'PATCH', '/v1/auth/handle', { token, body: { handle: 'takenname' } });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.error, 'Handle already taken');

  await db
    .prepare("INSERT INTO league_members(room, member, alias, joined) VALUES('open', ?, 'BoardOnlyAlias', ?)")
    .bind('e'.repeat(64), Date.now())
    .run();
  const boardConflict = await reqJson(env, 'PATCH', '/v1/auth/handle', { token, body: { handle: 'BoardOnlyAlias' } });
  assert.equal(boardConflict.status, 409);

  // 4) Valid custom nickname (including CJK) succeeds and syncs Open BurnBoard alias!
  const custom = await reqJson(env, 'PATCH', '/v1/auth/handle', { token, body: { handle: '星环玩家' } });
  assert.equal(custom.status, 200);
  assert.equal(custom.json.account.handle, '星环玩家');
  assert.equal(custom.json.account.handleCustom, true);
  assert.equal(
    await db.prepare("SELECT alias FROM league_members WHERE room = 'open' AND member <> ?").bind('e'.repeat(64)).first('alias'),
    '星环玩家',
  );

  // 5) Reset back to anonymous alias works cleanly and clears handleCustom.
  const anon = await reqJson(env, 'PATCH', '/v1/auth/handle', { token, body: { anonymous: true } });
  assert.equal(anon.status, 200);
  assert.ok(isAnonymousHandle(anon.json.account.handle));
  assert.match(anon.json.account.handle, /^[A-Z][a-z]+[A-Z][a-z]+-\d{4}$/);
  // Legacy Ringer-hex aliases are still recognized as anonymous.
  assert.equal(isAnonymousHandle('Ringer-f2605f9efa82'), true);
  assert.equal(anon.json.account.handleCustom, false);
  assert.equal(anon.json.account.suggestedHandle, '0xBigotry7');
  assert.equal(
    await db.prepare("SELECT alias FROM league_members WHERE room = 'open' AND member <> ?").bind('e'.repeat(64)).first('alias'),
    anon.json.account.handle,
  );
});

test('Worker D1 migration 0002_handle_preferences upgrades pre-migration sync_accounts cleanly', needsWrangler, async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), 'league-mig0002-'));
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
  for (const name of ['schema', 'circles']) {
    for (const stmt of applySqlFile(db, name)) await db.prepare(stmt).run();
  }
  const preSyncSql = readFileSync(new URL('../league/sync.sql', import.meta.url), 'utf8')
    .replace(/\n\s*provider_handle TEXT,/, '')
    .replace(/\n\s*handle_custom INTEGER NOT NULL DEFAULT 0 CHECK\(handle_custom IN \(0, 1\)\),/, '');
  for (const stmt of preSyncSql.split(/;\n(?=CREATE|INSERT)/).map((s) => s.trim()).filter(Boolean)) {
    await db.prepare(stmt).run();
  }
  const now = Date.now();
  await db
    .prepare(
      `INSERT INTO sync_accounts(id, handle, provider, provider_sub, avatar_url, recovery_hash, recovery_salt, member_digest, created_at, updated_at)
       VALUES('acc1', 'bigotry7', 'recovery', NULL, NULL, 'h', 's', 'm1', ?, ?),
             ('acc2', 'Ringer-f2605f9efa82', 'github', '192658339', NULL, NULL, NULL, 'm2', ?, ?)`,
    )
    .bind(now, now, now, now)
    .run();

  const migration = readFileSync(new URL('../league/migrations/0002_handle_preferences.sql', import.meta.url), 'utf8');
  const statements = migration
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((sql) => db.prepare(sql));
  await db.batch(statements);

  const rows = (await db.prepare('SELECT id, handle, provider_handle, handle_custom FROM sync_accounts ORDER BY id').all()).results;
  assert.deepEqual(rows, [
    { id: 'acc1', handle: 'bigotry7', provider_handle: null, handle_custom: 1 },
    { id: 'acc2', handle: 'Ringer-f2605f9efa82', provider_handle: null, handle_custom: 0 },
  ]);
  assert.equal((await db.prepare('PRAGMA foreign_key_check').all()).results.length, 0);
});

test('D1 keeps idle checks small and replaces late days without scanning unrelated history', needsWrangler, async t => {
  const db = await localSyncD1(t);
  const env = { LEAGUE: db, LIMIT: allow };
  const { json: a } = await reqJson(env, 'POST', '/v1/auth/register', { body: { handle: 'ColdHistory' } });
  const token = a.sessionToken;
  const today = new Date().toISOString().slice(0, 10);
  const hour = Math.floor(Date.now() / 3600000);
  const base = '/v1/sync/pull?changes=1&includeQuota=1&quotaByDevice=1';
  const pull = async (cursor = '') => {
    const reply = await reqJson(env, 'GET', base + cursor, { token });
    assert.equal(reply.status, 200);
    return reply.json;
  };
  const cursor = ({ changes: c }) => '&dayCursor=' + c.dayRevision + '&hourCursor=' + c.hourRevision;
  const empty = await pull();
  const seed = await db.prepare(`
    WITH RECURSIVE rows(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM rows WHERE i<3499)
    INSERT INTO sync_daily_usage(account_id,device_id,utc_date,source,model,session_hash,total_tokens,updated_at)
      SELECT ?,?,date(?, '-' || (i / 50) || ' days'),'codex','other',printf('%032x', i),1000,0 FROM rows`)
    .bind(a.account.id, a.deviceId, today).run();
  assert.ok(seed.success);
  const first = await pull(cursor(empty));
  assert.equal(first.changes.days, null, 'a backlog of more than 64 days resets just that stream');
  assert.deepEqual(first.changes.hours, []);
  assert.equal(first.mergedRows.length, 3500);
  assert.equal(first.devices[0].activeDays, 70);
  const warm = await pull(cursor(first));
  assert.deepEqual(warm.changes.days, []);
  assert.deepEqual(warm.mergedRows, []);
  assert.ok(JSON.stringify(warm).length < 1500);
  const backfill = first.mergedRows[0];
  const body = {
    dailyUsage: [{ source: 'codex', model: 'other', utcDate: backfill.utcDate,
      sessionHash: backfill.sessionHash, totalTokens: 9000 }],
    quotaHourly: [{ providerId: 'codex', windowId: 'weekly', hourBucket: hour, usedPercent: 0 }],
  };
  const push = () => reqJson(env, 'POST', '/v1/sync/push', { token, body });
  assert.equal((await push()).status, 200);
  const late = await pull(cursor(warm));
  assert.deepEqual(late.changes.days, [backfill.utcDate]);
  assert.deepEqual(late.changes.hours, [hour]);
  assert.equal(late.mergedRows.length, 50);
  assert.equal(late.devices[0].totalTokens, 3508000);
  assert.equal((await push()).status, 200);
  const replay = await pull(cursor(late));
  assert.deepEqual(replay.changes.days, []);
  assert.deepEqual(replay.changes.hours, []);
  const periods = [backfill.utcDate, backfill.utcDate + '..' + today, 'all'];
  const published = await reqJson(env, 'POST', '/v1/sync/leaderboard/publish', { token, body: { periods } });
  assert.deepEqual(published.json.published.map(p => p.totalTokens), [58000, 3508000, 3508000]);
  const reset = await pull('&dayCursor=999999&hourCursor=999999');
  assert.equal(reset.changes.days, null);
  assert.equal(reset.changes.hours, null);
  assert.equal(reset.mergedRows.length, first.mergedRows.length);
  assert.equal((await reqJson(env, 'DELETE', '/v1/auth/account', { token })).status, 200);
  for (const table of ['sync_daily_usage', 'sync_quota_hourly', 'sync_partitions']) {
    assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM ' + table).first('n'), 0);
  }
});

test('An older publish cannot replace newer totals and a revoked device cannot reinsert a purged batch', async t => {
  const db = createMemoryD1();
  t.after(() => db.close());
  const env = { LEAGUE: db, LIMIT: allow };
  const { json: a } = await reqJson(env, 'POST', '/v1/auth/register', { body: { handle: 'RacingDevices' } });
  const token = a.sessionToken;
  const now = Date.now();
  const today = new Date(now).toISOString().slice(0, 10);
  const dailyUsage = [{ utcDate: today, source: 'codex', model: 'other', sessionHash: '1'.repeat(32), totalTokens: 5000 }];
  assert.equal((await reqJson(env, 'POST', '/v1/sync/push', { token, body: { dailyUsage } })).status, 200);
  const publish = () => reqJson(env, 'POST', '/v1/sync/leaderboard/publish', { token, body: { periods: [today] } });
  assert.equal((await publish()).json.published[0].totalTokens, 5000);
  const cached = JSON.parse(db.sqlite.prepare("SELECT rollup FROM sync_partitions WHERE kind = 'day'").get().rollup);
  assert.deepEqual(cached.scores, [['codex', 'other', 5000]]);
  assert.deepEqual(cached.devices, [[a.deviceId, 5000]]);
  const prepare = db.prepare;
  let racing = true;
  db.prepare = sql => {
    if (racing && /INSERT INTO league_results/.test(sql)) {
      racing = false;
      db.sqlite.exec('UPDATE sync_daily_usage SET total_tokens=9000; UPDATE league_results SET thousands=9');
    }
    return prepare(sql);
  };
  assert.equal((await publish()).status, 409);
  assert.equal(db.sqlite.prepare('SELECT thousands FROM league_results').get().thousands, 9);
  assert.equal((await publish()).json.published[0].totalTokens, 9000);
  db.sqlite.exec('DELETE FROM sync_devices; DELETE FROM sync_daily_usage');
  assert.throws(() => db.sqlite.prepare(`INSERT INTO sync_daily_usage
    (account_id,device_id,utc_date,source,model,session_hash,total_tokens,updated_at)
    VALUES (?,?,?,'codex','other',?,1000,?)`).run(a.account.id, a.deviceId, today, '1'.repeat(32), now),
  /sync device revoked/);
  assert.throws(() => db.sqlite.prepare(`INSERT INTO sync_quota_hourly
    (account_id,device_id,provider_id,window_id,hour_bucket,used_percent,updated_at)
    VALUES (?,?,'codex','weekly',?,40,?)`).run(a.account.id, a.deviceId, Math.floor(now / 3600000), now),
  /sync device revoked/);
});

test('D1 deletes quota readings after about a month, and no device downloads anything for it', needsWrangler, async t => {
  const db = await localSyncD1(t);
  const env = { LEAGUE: db, LIMIT: allow };
  const hour = Math.floor(Date.now() / 3600000);
  const kept = hour - 32 * 24;
  const register = async handle => (await reqJson(env, 'POST', '/v1/auth/register', { body: { handle } })).json;
  // `windows` readings an hour, from `from` hours ago up to `to` hours ago.
  const seed = (a, windows, from, to) => db.prepare(`
    WITH RECURSIVE rows(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM rows WHERE i<?)
    INSERT INTO sync_quota_hourly(account_id,device_id,provider_id,window_id,hour_bucket,used_percent,updated_at)
      SELECT ?,?,'codex','w' || CAST(i % ? AS INTEGER),? + CAST(i / ? AS INTEGER),50,0 FROM rows`)
    .bind((from - to + 1) * windows - 1, a.account.id, a.deviceId, windows, hour - from, windows).run();
  const pull = async (a, cursor) => {
    const since = '&quotaByDevice=1&quotaSinceHour=' + (hour - 31 * 24);
    const reply = await reqJson(env, 'GET', '/v1/sync/pull?changes=1&includeQuota=1' + since +
      (cursor ? '&dayCursor=0&hourCursor=' + cursor.changes.hourRevision : ''), { token: a.sessionToken });
    assert.equal(reply.status, 200);
    return reply.json;
  };
  const push = (a, windowId) => reqJson(env, 'POST', '/v1/sync/push', { token: a.sessionToken, body: {
    quotaHourly: [{ providerId: 'codex', windowId, hourBucket: hour, usedPercent: 10 }] } });
  const count = (table, a, where = '') => db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE account_id = ? ${where}`)
    .bind(a.account.id).first('n');

  const busy = await register('BusyReadings');
  await seed(busy, 5, 100 * 24, 0);
  // Last used 40 days ago: its newest version belongs to an hour that goes.
  const gone = await register('GoneReadings');
  await seed(gone, 2, 60 * 24, 40 * 24);
  const crowd = await register('CrowdReadings');
  await db.batch([
    db.prepare(`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<119)
      INSERT INTO sync_accounts(id,handle,member_digest,created_at,updated_at) SELECT 'crowd' || i, 'crowd' || i, 'crowd' || i, 0, 0 FROM n`),
    db.prepare(`INSERT INTO sync_devices(id,account_id,label,created_at,last_seen_at) SELECT id, id, id, 0, 0 FROM sync_accounts WHERE id LIKE 'crowd%'`),
    db.prepare(`INSERT INTO sync_quota_hourly(account_id,device_id,provider_id,window_id,hour_bucket,used_percent,updated_at)
      SELECT id, id, 'codex', 'weekly', ?, 50, 0 FROM sync_accounts WHERE id LIKE 'crowd%'`).bind(hour - 50 * 24),
  ]);
  await seed(crowd, 1, 31 * 24, 0);

  const before = { busy: await pull(busy), gone: await pull(gone), crowd: await pull(crowd) };
  assert.equal(before.busy.quotaHourly.length, 5 * (31 * 24 + 1));
  await worker.scheduled(null, env);

  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM sync_quota_hourly WHERE hour_bucket < ?').bind(kept).first('n'), 0);
  assert.equal(await count('sync_quota_hourly', busy), 5 * (32 * 24 + 1));
  assert.equal(await count('sync_partitions', busy), 32 * 24 + 2);
  assert.equal(await count('sync_quota_hourly', gone), 0);
  assert.equal(await count('sync_partitions', gone), 1);

  // The other computers keep what they have: no reset, no row.
  for (const [name, a] of Object.entries({ busy, gone, crowd })) {
    const after = await pull(a, before[name]);
    assert.ok(Array.isArray(after.changes.hours) && after.changes.hours.length <= 1, name);
    assert.deepEqual(after.quotaHourly, [], name);
    await worker.scheduled(null, env);
    assert.deepEqual((await pull(a, after)).changes.hours, [], name);
    // What comes next is still newer than what they have seen.
    assert.equal((await push(a, 'next')).status, 200);
    for (const cursor of [before[name], after]) {
      assert.deepEqual((await pull(a, cursor)).quotaHourly.filter(row => row.windowId === 'next').map(row => row.hourBucket), [hour], name);
    }
  }
  assert.equal((await pull(busy, before.busy)).quotaHourly.length, 6);
});

test('One group of accounts that cannot be cleaned does not keep the readings of the others', async t => {
  const db = createMemoryD1();
  t.after(() => db.close());
  const old = Math.floor(Date.now() / 3600000) - 40 * 24;
  for (let i = 0; i < 120; i++) {
    db.sqlite.prepare('INSERT INTO sync_accounts(id,handle,member_digest,created_at,updated_at) VALUES(?,?,?,0,0)').run('a' + i, 'a' + i, 'a' + i);
    db.sqlite.prepare("INSERT INTO sync_devices(id,account_id,label,created_at,last_seen_at) VALUES(?,?,'x',0,0)").run('d' + i, 'a' + i);
    db.sqlite.prepare(`INSERT INTO sync_quota_hourly(account_id,device_id,provider_id,window_id,hour_bucket,used_percent,updated_at)
      VALUES(?,?,'codex','weekly',?,50,0)`).run('a' + i, 'd' + i, old);
  }
  const left = () => db.sqlite.prepare('SELECT COUNT(*) AS n FROM sync_quota_hourly').get().n;
  const { batch } = db;
  let calls = 0;
  db.batch = statements => {
    if (++calls === 2) throw new Error('D1_ERROR: D1 DB is overloaded'); // the first is the clean-up of sign-ins
    return batch(statements);
  };
  await worker.scheduled(null, { LEAGUE: db });
  assert.equal(left(), 50);
  await worker.scheduled(null, { LEAGUE: db });
  assert.equal(left(), 0);
});

const DAY = 86_400_000;
const expiryHeader = (res) => res.headers.get('X-Session-Expires-At');
const storedSessions = async (db) => (
  await db.prepare('SELECT device_id, created_at, expires_at, last_used_at FROM sync_sessions ORDER BY created_at, device_id').all()
).results;

test('Worker D1: a sign-in lasts while it is used and ends after 90 days without use', needsWrangler, async (t) => {
  const db = await localSyncD1(t);
  const env = { LEAGUE: db, LIMIT: allow };
  const start = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const at = (days) => t.mock.timers.setTime(start + days * DAY);

  const signedIn = (await reqJson(env, 'POST', '/v1/auth/register', {
    body: { handle: 'EveryDay', deviceLabel: 'Used' },
  })).json;
  const link = async (deviceLabel) => (await reqJson(env, 'POST', '/v1/auth/link', {
    body: { handle: 'EveryDay', recoveryCode: signedIn.recoveryCode, deviceLabel },
  })).json;
  const unused = await link('Unused');
  const token = signedIn.sessionToken;
  const pull = () => reqJson(env, 'GET', '/v1/sync/pull', { token });
  const session = async () => (await storedSessions(db)).find((row) => row.device_id === signedIn.deviceId);
  assert.equal(signedIn.expiresAt, start + 90 * DAY);

  // The date moves at most once a day.
  at(0.9);
  assert.equal(expiryHeader(await pull()), String(start + 90 * DAY));
  assert.equal((await session()).expires_at, start + 90 * DAY);
  at(1);
  assert.equal(expiryHeader(await pull()), String(start + 91 * DAY));
  at(1.5);
  assert.equal(expiryHeader(await pull()), String(start + 91 * DAY));
  assert.equal((await session()).expires_at, start + 91 * DAY);

  // Still signed in long after the 90th day, and the daily job leaves it alone.
  for (const day of [80, 160]) {
    at(day);
    const res = await pull();
    assert.equal(res.status, 200, `day ${day}`);
    assert.equal(expiryHeader(res), String(start + (day + 90) * DAY));
    await worker.scheduled(null, env);
  }
  assert.deepEqual((await storedSessions(db)).map((row) => row.device_id), [signedIn.deviceId]);
  const refused = await reqJson(env, 'GET', '/v1/sync/pull', { token: unused.sessionToken });
  assert.equal(refused.status, 401);
  assert.equal(expiryHeader(refused), null);

  // The unused device stays in the list, also after the daily job, until a new
  // sign-in clears it. The used one stays.
  const still = await reqJson(env, 'GET', '/v1/auth/me', { token });
  assert.deepEqual(still.json.devices.map((device) => device.label).sort(), ['Unused', 'Used']);
  const third = await link('Third');
  const listed = await reqJson(env, 'GET', '/v1/auth/me', { token });
  assert.deepEqual(listed.json.devices.map((device) => device.id), [signedIn.deviceId, third.deviceId]);

  // Nothing brings a session back once its time is over.
  at(250);
  const before = await session();
  const late = await pull();
  assert.equal(late.status, 401);
  assert.equal(expiryHeader(late), null);
  assert.deepEqual(await session(), before);
  await worker.scheduled(null, env);
  assert.deepEqual(await storedSessions(db), []);
});

test('Device lists: a device is written once an hour, and the one that asks is here now', async (t) => {
  const db = createMemoryD1();
  t.after(() => db.close());
  const env = { LEAGUE: db, LIMIT: allow };
  const start = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const one = (await reqJson(env, 'POST', '/v1/auth/register', { body: { handle: 'LastSeen', deviceLabel: 'One' } })).json;
  const two = (await reqJson(env, 'POST', '/v1/auth/link', {
    body: { handle: 'LastSeen', recoveryCode: one.recoveryCode, deviceLabel: 'Two' },
  })).json;
  const seen = async (path, { sessionToken: token }) => Object.fromEntries(
    (await reqJson(env, 'GET', path, { token })).json.devices.map(device => [device.label, device.lastSeenAt - start]));
  const minute = 60_000;
  for (const path of ['/v1/auth/me', '/v1/sync/pull', '/v1/sync/pull?changes=1']) {
    db.sqlite.prepare('UPDATE sync_devices SET last_seen_at = ?').run(start);
    db.sqlite.prepare('UPDATE sync_sessions SET last_used_at = ?').run(start);
    t.mock.timers.setTime(start + 59 * minute);
    assert.deepEqual(await seen(path, one), { One: 59 * minute, Two: 0 }, path);
    assert.deepEqual(await seen(path, two), { One: 0, Two: 59 * minute }, path);
    t.mock.timers.setTime(start + 60 * minute);
    await seen(path, one);
    assert.deepEqual(await seen(path, two), { One: 60 * minute, Two: 60 * minute }, path);
  }
});

test('Worker D1: every successful answer names the end of the session, except where the request ended it', needsWrangler, async (t) => {
  const db = await localSyncD1(t);
  const env = { LEAGUE: db, LIMIT: allow };
  const first = (await reqJson(env, 'POST', '/v1/auth/register', {
    body: { handle: 'Header', deviceLabel: 'First' },
  })).json;
  const link = async () => (await reqJson(env, 'POST', '/v1/auth/link', {
    body: { handle: 'Header', recoveryCode: first.recoveryCode, deviceLabel: 'Other' },
  })).json;
  const other = await link();
  const token = first.sessionToken;

  for (const [method, path, body] of [
    ['GET', '/v1/auth/me'],
    ['PATCH', '/v1/auth/handle', { anonymous: true }],
    ['PATCH', '/v1/auth/handle', { handle: 'Header' }],
    ['POST', '/v1/sync/push', {}],
    ['GET', '/v1/sync/pull'],
    ['GET', '/v1/sync/pull?changes=1&includeQuota=1'],
    ['POST', '/v1/sync/leaderboard/publish', { periods: ['all'] }],
    ['DELETE', '/v1/sync/usage'],
    ['DELETE', `/v1/auth/devices/${other.deviceId}`],
  ]) {
    const res = await reqJson(env, method, path, { token, body });
    assert.equal(res.status, 200, `${method} ${path}: ${res.text}`);
    assert.equal(expiryHeader(res), String(first.expiresAt), `${method} ${path}`);
  }

  const leaving = await link();
  const removed = await link();
  for (const [method, path, ended] of [
    ['POST', '/v1/auth/logout', leaving],
    ['DELETE', `/v1/auth/devices/${removed.deviceId}`, removed],
    ['DELETE', '/v1/auth/account', first],
  ]) {
    // Old enough that the request would move the date.
    await db.prepare('UPDATE sync_sessions SET expires_at = ? WHERE device_id = ?').bind(Date.now() + DAY, ended.deviceId).run();
    const res = await reqJson(env, method, path, { token: ended.sessionToken });
    assert.equal(res.status, 200, `${method} ${path}: ${res.text}`);
    assert.equal(expiryHeader(res), null, `${method} ${path}`);
    assert.equal((await storedSessions(db)).some((row) => row.device_id === ended.deviceId), false);
    assert.equal((await reqJson(env, 'GET', '/v1/auth/me', { token: ended.sessionToken })).status, 401);
  }
});

test('Worker D1: moving the end of a session cannot undo what another request did in between', needsWrangler, async (t) => {
  const db = await localSyncD1(t);
  const env = { LEAGUE: db, LIMIT: allow };
  const { sessionToken: token } = (await reqJson(env, 'POST', '/v1/auth/register', {
    body: { handle: 'Between', deviceLabel: 'One' },
  })).json;
  const soon = Date.now() + DAY;
  // Runs `meanwhile` after the session was read and before its date is moved.
  const withRace = (meanwhile) => {
    let done = false;
    return {
      LIMIT: allow,
      LEAGUE: {
        batch: (statements) => db.batch(statements),
        prepare(sql) {
          const statement = db.prepare(sql);
          if (done || !/^UPDATE sync_sessions SET expires_at/.test(sql)) return statement;
          done = true;
          return {
            bind: (...values) => ({
              first: async () => {
                await meanwhile();
                return statement.bind(...values).first();
              },
            }),
          };
        },
      },
    };
  };
  const setExpiry = (value) => db.prepare('UPDATE sync_sessions SET expires_at = ?').bind(value).run();
  const read = (meanwhile) => reqJson(withRace(meanwhile), 'GET', '/v1/auth/me', { token });

  // Two requests at once: one moves the date and both name the same one.
  await setExpiry(soon);
  let moved;
  const second = await read(async () => {
    moved = expiryHeader(await reqJson(env, 'GET', '/v1/auth/me', { token }));
  });
  assert.equal(second.status, 200);
  assert.ok(Number(moved) > soon + 88 * DAY);
  assert.equal(expiryHeader(second), moved);
  assert.equal((await storedSessions(db))[0].expires_at, Number(moved));

  await setExpiry(soon);
  assert.equal((await read(() => setExpiry(1))).status, 401);
  assert.equal((await storedSessions(db))[0].expires_at, 1);

  await setExpiry(soon);
  assert.equal((await read(() => db.prepare('DELETE FROM sync_sessions').run())).status, 401);
  assert.deepEqual(await storedSessions(db), []);
});
