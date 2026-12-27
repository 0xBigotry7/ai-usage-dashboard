import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  CLOUD_SYNC_CSRF_HEADER,
  CLOUD_SYNC_CSRF_VALUE,
  createCloudSyncClient,
  deriveSessionHash,
  handleCloudSyncRequest,
  mergeCloudAndLocalRows,
  normalizeCloudSyncOrigin,
  sanitizeDailyUsageRows,
  sanitizeQuotaHourlyRows,
} from '../collector/cloud-sync.mjs';
import { summarize } from '../collector/league/stats.mjs';
import worker from '../league/worker.mjs';

function createWorkerFetchHarness() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON');
  for (const name of ['schema', 'circles', 'sync']) {
    sqlite.exec(readFileSync(new URL(`../league/${name}.sql`, import.meta.url), 'utf8'));
  }
  const expandSql = (sql, values) => {
    if (!/\?\d+/.test(sql)) return { sql, values };
    const expanded = [];
    const rewritten = sql.replace(/\?(\d+)/g, (_, n) => {
      expanded.push(values[Number(n) - 1]);
      return '?';
    });
    return { sql: rewritten, values: expanded };
  };
  const wrap = (rawSql, rawValues = []) => {
    const { sql, values } = expandSql(rawSql, rawValues);
    const returnsRows = /^\s*(?:SELECT|WITH|PRAGMA)\b|\bRETURNING\b/i.test(sql);
    return {
      returnsRows,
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
    };
  };
  const db = {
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
          if (stmt.returnsRows) {
            out.push(await stmt.all());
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
  };
  const env = {
    LEAGUE: db,
    LIMIT: { limit: async () => ({ success: true }) },
    SYNC_PEPPER: 'test-pepper-collector',
  };
  const requests = [];
  const fetchImpl = async (url, init = {}) => {
    requests.push({ url: String(url), method: init.method || 'GET', body: init.body });
    return worker.fetch(new Request(String(url), init), env);
  };
  return {
    sqlite,
    db,
    env,
    requests,
    fetchImpl,
    close: () => sqlite.close(),
  };
}

async function startLoopbackServer(t, ctxFactory) {
  const server = createServer(async (req, res) => {
    const handled = await handleCloudSyncRequest(req, res, ctxFactory());
    if (!handled) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ fallback: true, path: req.url }));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { server, port, baseUrl: `http://127.0.0.1:${port}` };
}

test('Opt-in guarantee: disconnected client makes zero outbound calls', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cloud-sync-optout-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let networkCalls = 0;
  const client = createCloudSyncClient({
    stateFile: join(dir, 'cloud-sync.json'),
    fetchImpl: async () => {
      networkCalls += 1;
      throw new Error('Must never call network when opted out');
    },
  });

  const status = await client.getStatus();
  assert.equal(status.connected, false);
  assert.equal(status.enabled, false);
  assert.equal(status.sessionToken, undefined);
  assert.equal(status.recoveryCode, undefined);

  const syncResult = await client.sync({
    readLocalLeagueRows: async () => [
      {
        date: '2026-12-20',
        source: 'codex',
        key: 'a'.repeat(32),
        model: 'gpt-5.4',
        total: 5_000,
        cache: 1_000,
        output: 1_000,
        write: 0,
      },
    ],
  });
  assert.equal(syncResult.skipped, true);
  assert.equal(syncResult.reason, 'not_connected');
  assert.equal(networkCalls, 0);
});

test('Strict allowlist sanitizer strips prompts, paths, keys, hostnames, and private models', () => {
  const now = Date.parse('2026-12-20T12:00:00Z');
  const rawDaily = [
    {
      date: '2026-12-20',
      source: 'codex',
      key: 'a'.repeat(32),
      model: 'corp-secret-internal-model',
      total: 10_000,
      cache: 4_000,
      output: 2_000,
      write: 500,
      reasoning: 400,
      // Adversarial fields that MUST be stripped:
      prompt: 'TOP_SECRET_PROMPT_TEXT',
      messages: [{ role: 'user', content: 'PRIVATE_CHAT' }],
      filePath: '/Users/gary/secret-repo/.env',
      apiKey: 'sk-proj-secret12345678',
      hostname: 'gary-macbook-pro.local',
      email: 'gary@private.example',
      rawSessionId: 'raw-session-uuid-9999',
      check: { base: 10_000, turns: 1 },
    },
    // Duplicate lower reading of same session should lose to 10_000:
    {
      date: '2026-12-20',
      source: 'codex',
      key: 'a'.repeat(32),
      model: 'corp-secret-internal-model',
      total: 6_000,
      cache: 1_000,
      output: 1_000,
      write: 0,
    },
    // Invalid rows that MUST be dropped:
    { date: '2026-12-20', source: 'unknown-tool', key: 'b'.repeat(32), model: 'gpt-5.4', total: 500 },
    { date: '2099-01-01', source: 'codex', key: 'c'.repeat(32), model: 'gpt-5.4', total: 500 },
    { date: '2026-12-20', source: 'codex', key: 'd'.repeat(32), model: 'gpt-5.4', total: -50 },
  ];

  const sanitized = sanitizeDailyUsageRows(rawDaily, 'acct123', now);
  assert.equal(sanitized.length, 1);
  const serialized = JSON.stringify(sanitized);
  for (const forbidden of [
    'TOP_SECRET_PROMPT_TEXT',
    'PRIVATE_CHAT',
    '/Users/gary',
    'sk-proj',
    'gary-macbook-pro',
    'gary@private.example',
    'raw-session-uuid-9999',
    'corp-secret-internal-model',
  ]) {
    assert.ok(!serialized.includes(forbidden), `Leaked sensitive string: ${forbidden}`);
  }
  assert.deepEqual(sanitized[0], {
    utcDate: '2026-12-20',
    source: 'codex',
    model: 'other',
    sessionHash: deriveSessionHash('acct123', 'codex', '2026-12-20', 'a'.repeat(32)),
    totalTokens: 10_000,
    inputTokens: 3_500,
    cachedTokens: 4_000,
    cacheWriteTokens: 500,
    outputTokens: 2_000,
    reasoningTokens: 400,
  });

  // Quota sanitizer strips account suffix (--work), downsamples hourly keeping latest, drops out-of-range.
  const quota = sanitizeQuotaHourlyRows(
    [
      {
        providerId: 'claude--work',
        windowId: '5h',
        usedPercent: 20,
        capturedAt: '2026-12-20T10:05:00.000Z',
        prompt: 'leak',
        hostname: 'secret.local',
      },
      {
        providerId: 'claude--work',
        windowId: '5h',
        usedPercent: 48.5,
        capturedAt: '2026-12-20T10:55:00.000Z',
      },
      {
        providerId: 'codex',
        windowId: 'weekly',
        usedPercent: 150, // invalid > 100
        capturedAt: '2026-12-20T10:30:00.000Z',
      },
    ],
    now,
  );
  assert.equal(quota.length, 1);
  assert.equal(quota[0].providerId, 'claude');
  assert.equal(quota[0].usedPercent, 48.5);
  assert.ok(!JSON.stringify(quota).includes('work'));
  assert.ok(!JSON.stringify(quota).includes('leak'));

  // Origin validator refuses plaintext HTTP to remote hosts and embedded credentials.
  assert.equal(normalizeCloudSyncOrigin('https://league-api.sailinglabs.ai'), 'https://league-api.sailinglabs.ai');
  assert.throws(() => normalizeCloudSyncOrigin('http://league-api.sailinglabs.ai'), /HTTPS/);
  assert.throws(() => normalizeCloudSyncOrigin('https://user:pass@league-api.sailinglabs.ai'), /credentials/);
});

test('Multi-device cloud sync lifecycle via loopback HTTP handler + real Worker + 0600 file + CSRF guards', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cloud-sync-e2e-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const harness = createWorkerFetchHarness();
  t.after(() => harness.close());

  const today = new Date().toISOString().slice(0, 10);
  const month = today.slice(0, 7);
  const capturedIso = new Date().toISOString();

  const file1 = join(dir, 'device1-sync.json');
  const file2 = join(dir, 'device2-sync.json');
  const client1 = createCloudSyncClient({ stateFile: file1, fetchImpl: harness.fetchImpl });
  const client2 = createCloudSyncClient({ stateFile: file2, fetchImpl: harness.fetchImpl });

  const device1LocalRows = [
    {
      date: today,
      source: 'codex',
      key: 'a'.repeat(32), // Mirrored session also present on Device #2
      model: 'gpt-5.4',
      total: 12_000,
      cache: 6_000,
      output: 2_000,
      write: 0,
      reasoning: 400,
      prompt: 'MUST_NEVER_LEAVE_DEVICE_1',
    },
    {
      date: today,
      source: 'claude',
      key: 'b'.repeat(32), // Unique to Device #1
      model: 'claude-sonnet-4-6',
      total: 8_000,
      cache: 4_000,
      output: 1_500,
      write: 500,
    },
  ];
  const device2LocalRows = [
    {
      date: today,
      source: 'codex',
      key: 'a'.repeat(32), // Same mirrored session, slightly newer reading (15_000)
      model: 'gpt-5.4',
      total: 15_000,
      cache: 8_000,
      output: 2_500,
      write: 0,
      reasoning: 500,
    },
    {
      date: today,
      source: 'kimi',
      key: 'c'.repeat(32), // Unique to Device #2
      model: 'kimi-k2.5',
      total: 7_000,
      cache: 3_000,
      output: 1_000,
      write: 0,
    },
  ];

  const srv1 = await startLoopbackServer(t, () => ({
    client: client1,
    readLocalLeagueRows: async () => device1LocalRows,
    readLocalQuotaHourly: async () => [
      { providerId: 'claude--personal', windowId: '5h', usedPercent: 28, capturedAt: capturedIso },
    ],
  }));
  const srv2 = await startLoopbackServer(t, () => ({
    client: client2,
    readLocalLeagueRows: async () => device2LocalRows,
  }));

  // Non-cloud-sync route returns false so server.mjs continues routing cleanly.
  const passthrough = await fetch(`${srv1.baseUrl}/api/usage`);
  assert.deepEqual(await passthrough.json(), { fallback: true, path: '/api/usage' });

  // CSRF & Origin guards:
  // 1) Ambient POST without Origin or X-Usage-Hub-Local: sync is rejected (403).
  const ambientPost = await fetch(`${srv1.baseUrl}/api/cloud-sync/sync`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(ambientPost.status, 403);

  // 2) Cross-port loopback Origin without X-Usage-Hub-Local: sync is rejected (403).
  const missingCsrf = await fetch(`${srv1.baseUrl}/api/cloud-sync/sync`, {
    method: 'POST',
    headers: { Origin: 'http://localhost:3000', 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(missingCsrf.status, 403);

  // 3) Foreign origin is rejected (403) even with X-Usage-Hub-Local: sync!
  const foreignPost = await fetch(`${srv1.baseUrl}/api/cloud-sync/sync`, {
    method: 'POST',
    headers: {
      Origin: 'https://evil.example',
      [CLOUD_SYNC_CSRF_HEADER]: CLOUD_SYNC_CSRF_VALUE,
      'Content-Type': 'application/json',
    },
    body: '{}',
  });
  assert.equal(foreignPost.status, 403);

  // 4) Non-loopback peer or Host is rejected directly on handler (403).
  for (const [remoteAddress, host] of [
    ['192.168.1.99', '127.0.0.1:4317'],
    ['127.0.0.1', 'evil.example:4317'],
  ]) {
    let capturedStatus = 0;
    await handleCloudSyncRequest(
      { url: '/api/cloud-sync/status', method: 'GET', headers: { host }, socket: { remoteAddress } },
      { writeHead(s) { capturedStatus = s; }, end() {} },
      { client: client1 },
    );
    assert.equal(capturedStatus, 403);
  }

  // 5) Wrong method -> 405 with Allow header; unknown subpath -> 404.
  const wrongMethod = await fetch(`${srv1.baseUrl}/api/cloud-sync/status`, {
    method: 'POST',
    headers: { [CLOUD_SYNC_CSRF_HEADER]: CLOUD_SYNC_CSRF_VALUE },
  });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('Allow'), 'GET, HEAD');
  assert.equal((await fetch(`${srv1.baseUrl}/api/cloud-sync/unknown`)).status, 404);

  // Device #1 registers via loopback POST with X-Usage-Hub-Local: sync header.
  const regResp = await fetch(`${srv1.baseUrl}/api/cloud-sync/register`, {
    method: 'POST',
    headers: {
      Origin: 'http://localhost:3000',
      [CLOUD_SYNC_CSRF_HEADER]: CLOUD_SYNC_CSRF_VALUE,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ handle: 'MultiMacUser', deviceLabel: 'Work MBP' }),
  });
  assert.equal(regResp.status, 201);
  const regData = await regResp.json();
  assert.equal(regData.ok, true);
  assert.equal(regData.status.connected, true);
  assert.equal(regData.status.handle, 'MultiMacUser');
  assert.match(regData.recoveryCode, /^AIUD-/);
  assert.equal(regData.status.sessionToken, undefined);

  // Verify credential store permissions are 0o600 on POSIX.
  if (process.platform !== 'win32') {
    const fileStat = await stat(file1);
    assert.equal(fileStat.mode & 0o777, 0o600);
  }

  // GET /api/cloud-sync/status NEVER exposes sessionToken or recoveryCode!
  const statusResp = await fetch(`${srv1.baseUrl}/api/cloud-sync/status`);
  const statusText = await statusResp.text();
  const statusJson = JSON.parse(statusText);
  assert.equal(statusResp.status, 200);
  assert.equal(statusJson.connected, true);
  assert.equal(statusJson.sessionToken, undefined);
  assert.equal(statusJson.recoveryCode, undefined);
  const savedDiskState = JSON.parse(await readFile(file1, 'utf8'));
  assert.ok(!statusText.includes(savedDiskState.sessionToken));
  assert.ok(!statusText.includes(regData.recoveryCode));

  // Toggle settings via same-origin POST (no CSRF header needed when Origin === collector origin).
  const settingsResp = await fetch(`${srv1.baseUrl}/api/cloud-sync/settings`, {
    method: 'POST',
    headers: { Origin: srv1.baseUrl, 'Content-Type': 'application/json' },
    body: JSON.stringify({ autoSync: true, autoPublishLeaderboard: true, deviceLabel: 'MBP 16' }),
  });
  assert.equal(settingsResp.status, 200);
  const settingsJson = await settingsResp.json();
  assert.equal(settingsJson.status.autoSync, true);
  assert.equal(settingsJson.status.autoPublishLeaderboard, true);
  assert.equal(settingsJson.status.deviceLabel, 'MBP 16');

  // Device #1 syncs -> pushes sanitized rows + quota + auto-publishes Open League!
  const sync1Resp = await fetch(`${srv1.baseUrl}/api/cloud-sync/sync`, {
    method: 'POST',
    headers: { [CLOUD_SYNC_CSRF_HEADER]: CLOUD_SYNC_CSRF_VALUE, 'Content-Type': 'application/json' },
    body: JSON.stringify({ includeQuota: true }),
  });
  assert.equal(sync1Resp.status, 200);
  const sync1 = await sync1Resp.json();
  assert.equal(sync1.ok, true);
  assert.equal(sync1.push.acceptedDaily, 2);
  assert.equal(sync1.push.acceptedQuota, 1);
  assert.equal(sync1.pull.totals.totalTokens, 20_000);
  assert.equal(sync1.publish.published.find((p) => p.period === month).thousands, 20);

  // Confirm zero secrets/prompts ever crossed the wire to the Worker!
  const wirePayload = JSON.stringify(harness.requests);
  assert.ok(!wirePayload.includes('MUST_NEVER_LEAVE_DEVICE_1'));
  assert.ok(!wirePayload.includes('personal'));

  // Device #2 links using handle + recoveryCode and IMMEDIATELY pulls Device #1's history!
  const linkResp = await fetch(`${srv2.baseUrl}/api/cloud-sync/link`, {
    method: 'POST',
    headers: { [CLOUD_SYNC_CSRF_HEADER]: CLOUD_SYNC_CSRF_VALUE, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      handle: 'MultiMacUser',
      recoveryCode: regData.recoveryCode,
      deviceLabel: 'Studio Mac mini',
    }),
  });
  assert.equal(linkResp.status, 200);
  const linkJson = await linkResp.json();
  assert.equal(linkJson.ok, true);
  assert.equal(linkJson.pull.totals.totalTokens, 20_000);

  // Device #2 syncs its local rows (mirrored Session A @ 15_000 + unique Session C @ 7_000) & publishes!
  const sync2Resp = await fetch(`${srv2.baseUrl}/api/cloud-sync/sync`, {
    method: 'POST',
    headers: { [CLOUD_SYNC_CSRF_HEADER]: CLOUD_SYNC_CSRF_VALUE, 'Content-Type': 'application/json' },
    body: JSON.stringify({ publishLeaderboard: true, periods: [month, today] }),
  });
  assert.equal(sync2Resp.status, 200);
  const sync2 = await sync2Resp.json();
  // Exact cross-device deduplicated sum:
  // Session A: max(12_000, 15_000) = 15_000
  // Session B (Device 1): 8_000
  // Session C (Device 2): 7_000
  // Total = 30_000!
  assert.equal(sync2.pull.totals.totalTokens, 30_000);
  assert.equal(sync2.publish.published.find((p) => p.period === month).thousands, 30);

  // GET /api/cloud-sync/merged returns League-compatible rows ready for summarize()!
  const mergedResp = await fetch(`${srv2.baseUrl}/api/cloud-sync/merged`);
  assert.equal(mergedResp.status, 200);
  const merged = await mergedResp.json();
  assert.equal(merged.summary.totalTokens, 30_000);
  const leagueSummary = summarize(merged, month);
  assert.equal(leagueSummary.total, 30_000);

  // Also test mergeCloudAndLocalRows standalone deduplication.
  const directMerge = mergeCloudAndLocalRows({
    localRows: device1LocalRows,
    cloudRows: [
      {
        utcDate: today,
        source: 'codex',
        model: 'gpt-5.4',
        sessionHash: deriveSessionHash(savedDiskState.accountId, 'codex', today, 'a'.repeat(32)),
        totalTokens: 15_000,
        inputTokens: 4_500,
        cachedTokens: 8_000,
        cacheWriteTokens: 0,
        outputTokens: 2_500,
        reasoningTokens: 500,
      },
    ],
    accountId: savedDiskState.accountId,
  });
  assert.equal(directMerge.summary.totalTokens, 23_000); // max(12k, 15k) + 8k

  // Disconnect with deleteCloudAccount: true wipes cloud account & local state cleanly!
  const disconnectResp = await fetch(`${srv2.baseUrl}/api/cloud-sync/disconnect`, {
    method: 'POST',
    headers: { [CLOUD_SYNC_CSRF_HEADER]: CLOUD_SYNC_CSRF_VALUE, 'Content-Type': 'application/json' },
    body: JSON.stringify({ deleteCloudAccount: true }),
  });
  assert.equal(disconnectResp.status, 200);
  const disconnected = await disconnectResp.json();
  assert.equal(disconnected.deletedCloudAccount, true);
  assert.equal(disconnected.status.connected, false);
  assert.equal(disconnected.status.handle, null);
  assert.equal(await harness.db.prepare('SELECT COUNT(*) AS n FROM sync_accounts').first('n'), 0);
  assert.equal(await harness.db.prepare("SELECT COUNT(*) AS n FROM league_results WHERE room = 'open'").first('n'), 0);
});

test('Local disconnect preserves cloud backup, revoked 401 session disables cleanly, and CORS/HEAD work', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cloud-sync-edge-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const harness = createWorkerFetchHarness();
  t.after(() => harness.close());

  const today = new Date().toISOString().slice(0, 10);
  const client = createCloudSyncClient({ stateFile: join(dir, 'sync.json'), fetchImpl: harness.fetchImpl });
  const srv = await startLoopbackServer(t, () => ({
    client,
    readLocalLeagueRows: async () => [
      { date: today, source: 'codex', key: 'e'.repeat(32), model: 'gpt-5.4', total: 4_000, cache: 1_000, output: 1_000, write: 0 },
    ],
  }));

  // Preflight OPTIONS & HEAD /api/cloud-sync/status.
  const preflight = await fetch(`${srv.baseUrl}/api/cloud-sync/sync`, {
    method: 'OPTIONS',
    headers: { Origin: 'http://localhost:3000' },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), 'http://localhost:3000');
  assert.equal((await fetch(`${srv.baseUrl}/api/cloud-sync/status`, { method: 'HEAD' })).status, 200);

  // Register & sync.
  const reg = await (
    await fetch(`${srv.baseUrl}/api/cloud-sync/register`, {
      method: 'POST',
      headers: { [CLOUD_SYNC_CSRF_HEADER]: CLOUD_SYNC_CSRF_VALUE, 'Content-Type': 'application/json' },
      body: JSON.stringify({ handle: 'BackupKeepUser', deviceLabel: 'Primary' }),
    })
  ).json();
  await fetch(`${srv.baseUrl}/api/cloud-sync/sync`, {
    method: 'POST',
    headers: { [CLOUD_SYNC_CSRF_HEADER]: CLOUD_SYNC_CSRF_VALUE, 'Content-Type': 'application/json' },
    body: '{}',
  });

  // Disconnect locally WITHOUT deleting cloud account -> cloud data remains restorable!
  const localOut = await (
    await fetch(`${srv.baseUrl}/api/cloud-sync/disconnect`, {
      method: 'POST',
      headers: { [CLOUD_SYNC_CSRF_HEADER]: CLOUD_SYNC_CSRF_VALUE, 'Content-Type': 'application/json' },
      body: JSON.stringify({ deleteCloudAccount: false }),
    })
  ).json();
  assert.equal(localOut.deletedCloudAccount, false);
  assert.equal(localOut.status.connected, false);
  assert.equal(await harness.db.prepare('SELECT COUNT(*) AS n FROM sync_daily_usage').first('n'), 1);

  // Re-link simulates reinstalling after OS wipe -> restores the 4_000 tokens from cloud!
  const restored = await (
    await fetch(`${srv.baseUrl}/api/cloud-sync/link`, {
      method: 'POST',
      headers: { [CLOUD_SYNC_CSRF_HEADER]: CLOUD_SYNC_CSRF_VALUE, 'Content-Type': 'application/json' },
      body: JSON.stringify({ handle: 'BackupKeepUser', recoveryCode: reg.recoveryCode, deviceLabel: 'Fresh OS' }),
    })
  ).json();
  assert.equal(restored.pull.totals.totalTokens, 4_000);

  // Simulate server-side session revocation -> sync surfaces 401 and flips local client to disconnected cleanly.
  await harness.db.prepare('DELETE FROM sync_sessions').run();
  const revokedSync = await fetch(`${srv.baseUrl}/api/cloud-sync/sync`, {
    method: 'POST',
    headers: { [CLOUD_SYNC_CSRF_HEADER]: CLOUD_SYNC_CSRF_VALUE, 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(revokedSync.status, 401);
  const afterRevoke = await (await fetch(`${srv.baseUrl}/api/cloud-sync/status`)).json();
  assert.equal(afterRevoke.connected, false);
  assert.ok(afterRevoke.lastError);
});

test('4-channel auth loopback routes: providers discovery + offline fallback, Google OAuth exchange, and Email 6-digit OTP multi-device merge', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cloud-sync-4ch-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const harness = createWorkerFetchHarness();
  t.after(() => harness.close());

  const sentEmails = [];
  harness.env.GITHUB_CLIENT_ID = 'gh_id_local';
  harness.env.GITHUB_CLIENT_SECRET = 'gh_secret_local';
  harness.env.GOOGLE_CLIENT_ID = 'google_id_local';
  harness.env.GOOGLE_CLIENT_SECRET = 'google_secret_local';
  harness.env.SEND_EMAIL = async (msg) => {
    sentEmails.push(msg);
    return true;
  };

  const today = new Date().toISOString().slice(0, 10);
  const file1 = join(dir, 'email-dev1.json');
  const file2 = join(dir, 'email-dev2.json');
  const fileGoogle = join(dir, 'google-dev.json');

  const client1 = createCloudSyncClient({ stateFile: file1, fetchImpl: harness.fetchImpl });
  const client2 = createCloudSyncClient({ stateFile: file2, fetchImpl: harness.fetchImpl });
  const clientGoogle = createCloudSyncClient({ stateFile: fileGoogle, fetchImpl: harness.fetchImpl });
  const offlineClient = createCloudSyncClient({
    stateFile: join(dir, 'offline.json'),
    fetchImpl: async () => {
      throw new Error('ECONNREFUSED');
    },
  });

  const srv1 = await startLoopbackServer(t, () => ({
    client: client1,
    readLocalLeagueRows: async () => [
      { date: today, source: 'codex', key: '1'.repeat(32), model: 'gpt-5.4', total: 9_000, cache: 3_000, output: 1_500, write: 0 },
    ],
  }));
  const srv2 = await startLoopbackServer(t, () => ({
    client: client2,
    readLocalLeagueRows: async () => [
      { date: today, source: 'claude', key: '2'.repeat(32), model: 'claude-sonnet-4-6', total: 6_000, cache: 2_000, output: 1_000, write: 0 },
    ],
  }));
  const srvGoogle = await startLoopbackServer(t, () => ({
    client: clientGoogle,
    readLocalLeagueRows: async () => [],
  }));
  const srvOffline = await startLoopbackServer(t, () => ({
    client: offlineClient,
  }));

  // 1) GET /api/cloud-sync/providers queries remote worker & returns start URLs.
  const providersResp = await fetch(`${srv1.baseUrl}/api/cloud-sync/providers`);
  assert.equal(providersResp.status, 200);
  assert.deepEqual(await providersResp.json(), {
    origin: 'https://league-api.sailinglabs.ai',
    recoveryCode: true,
    github: true,
    google: true,
    emailOtp: true,
    githubStartUrl: 'https://league-api.sailinglabs.ai/v1/auth/github/start',
    googleStartUrl: 'https://league-api.sailinglabs.ai/v1/auth/google/start',
  });
  assert.equal((await fetch(`${srv1.baseUrl}/api/cloud-sync/providers`, { method: 'HEAD' })).status, 200);

  // 2) Graceful offline fallback when remote worker is unreachable!
  const offlineProviders = await fetch(`${srvOffline.baseUrl}/api/cloud-sync/providers`);
  assert.equal(offlineProviders.status, 200);
  assert.deepEqual(await offlineProviders.json(), {
    origin: 'https://league-api.sailinglabs.ai',
    recoveryCode: true,
    github: false,
    google: false,
    emailOtp: false,
    githubStartUrl: 'https://league-api.sailinglabs.ai/v1/auth/github/start',
    googleStartUrl: 'https://league-api.sailinglabs.ai/v1/auth/google/start',
  });

  // 3) CSRF protection applies to all new POST auth routes.
  for (const route of ['/api/cloud-sync/google/exchange', '/api/cloud-sync/email/start', '/api/cloud-sync/email/verify']) {
    const blocked = await fetch(`${srv1.baseUrl}${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(blocked.status, 403, `Expected CSRF block on ${route}`);
  }

  // 4) Email 6-digit OTP start + verify on Device #1 (China-friendly QQ Mail).
  const emailBad = await fetch(`${srv1.baseUrl}/api/cloud-sync/email/start`, {
    method: 'POST',
    headers: { [CLOUD_SYNC_CSRF_HEADER]: CLOUD_SYNC_CSRF_VALUE, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'not-valid' }),
  });
  assert.equal(emailBad.status, 400);

  const emailStart1 = await fetch(`${srv1.baseUrl}/api/cloud-sync/email/start`, {
    method: 'POST',
    headers: { [CLOUD_SYNC_CSRF_HEADER]: CLOUD_SYNC_CSRF_VALUE, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: '123456789@qq.com', handle: 'QQSyncUser' }),
  });
  assert.equal(emailStart1.status, 200);
  assert.deepEqual(await emailStart1.json(), {
    ok: true,
    expiresInSeconds: 600,
    maskedEmail: '1****9@qq.com',
  });
  assert.equal(sentEmails.length, 1);
  const otp1 = sentEmails[0].code;

  // Wrong 6-digit code surfaces 401 with attemptsRemaining.
  const wrongOtp = await fetch(`${srv1.baseUrl}/api/cloud-sync/email/verify`, {
    method: 'POST',
    headers: { [CLOUD_SYNC_CSRF_HEADER]: CLOUD_SYNC_CSRF_VALUE, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: '123456789@qq.com', code: otp1 === '000000' ? '999999' : '000000' }),
  });
  assert.equal(wrongOtp.status, 401);
  const wrongOtpJson = await wrongOtp.json();
  assert.equal(wrongOtpJson.attemptsRemaining, 4);

  // Valid 6-digit code saves 0600 credentials and returns status + pull.
  const emailVerify1 = await fetch(`${srv1.baseUrl}/api/cloud-sync/email/verify`, {
    method: 'POST',
    headers: { [CLOUD_SYNC_CSRF_HEADER]: CLOUD_SYNC_CSRF_VALUE, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: '123456789@qq.com', code: otp1, deviceLabel: 'MacBook Pro' }),
  });
  assert.equal(emailVerify1.status, 200);
  const ev1Json = await emailVerify1.json();
  assert.equal(ev1Json.ok, true);
  assert.equal(ev1Json.status.connected, true);
  assert.equal(ev1Json.status.provider, 'email');
  assert.equal(ev1Json.status.handle, 'QQSyncUser');
  if (process.platform !== 'win32') {
    assert.equal((await stat(file1)).mode & 0o777, 0o600);
  }

  // Verify neither GET /api/cloud-sync/status NOR cloud-sync.json leaks email, OTP code, or sessionToken!
  const status1Text = await (await fetch(`${srv1.baseUrl}/api/cloud-sync/status`)).text();
  const disk1Text = await readFile(file1, 'utf8');
  assert.ok(!status1Text.includes('123456789@qq.com'));
  assert.ok(!status1Text.includes(otp1));
  assert.ok(!status1Text.includes(JSON.parse(disk1Text).sessionToken));
  assert.ok(!disk1Text.includes('123456789@qq.com'));
  assert.ok(!disk1Text.includes(otp1));

  // Device #1 pushes 9,000 tokens; Device #2 links via same QQ email and merges 6,000 -> 15,000 total!
  const sync1 = await (
    await fetch(`${srv1.baseUrl}/api/cloud-sync/sync`, {
      method: 'POST',
      headers: { [CLOUD_SYNC_CSRF_HEADER]: CLOUD_SYNC_CSRF_VALUE, 'Content-Type': 'application/json' },
      body: '{}',
    })
  ).json();
  assert.equal(sync1.pull.totals.totalTokens, 9_000);

  await fetch(`${srv2.baseUrl}/api/cloud-sync/email/start`, {
    method: 'POST',
    headers: { [CLOUD_SYNC_CSRF_HEADER]: CLOUD_SYNC_CSRF_VALUE, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: '123456789@QQ.COM' }),
  });
  const otp2 = sentEmails[1].code;
  const emailVerify2 = await fetch(`${srv2.baseUrl}/api/cloud-sync/email/verify`, {
    method: 'POST',
    headers: { [CLOUD_SYNC_CSRF_HEADER]: CLOUD_SYNC_CSRF_VALUE, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: '123456789@QQ.COM', code: otp2, deviceLabel: 'Mac mini' }),
  });
  assert.equal(emailVerify2.status, 200);
  const ev2Json = await emailVerify2.json();
  assert.equal(ev2Json.status.handle, 'QQSyncUser');
  assert.equal(ev2Json.pull.totals.totalTokens, 9_000);

  const sync2 = await (
    await fetch(`${srv2.baseUrl}/api/cloud-sync/sync`, {
      method: 'POST',
      headers: { [CLOUD_SYNC_CSRF_HEADER]: CLOUD_SYNC_CSRF_VALUE, 'Content-Type': 'application/json' },
      body: '{}',
    })
  ).json();
  assert.equal(sync2.pull.totals.totalTokens, 15_000);
  assert.equal(sync2.pull.devices.length, 2);

  // 5) POST /api/cloud-sync/google/exchange end-to-end via Worker OAuth start -> callback -> collector exchange!
  const googleStart = await worker.fetch(
    new Request('https://league-api.sailinglabs.ai/v1/auth/google/start?deviceLabel=Google%20Mac&platform=darwin'),
    harness.env,
  );
  const googleState = new URL(googleStart.headers.get('Location')).searchParams.get('state');
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  globalThis.fetch = async (url, init) => {
    const target = String(url);
    if (target === 'https://oauth2.googleapis.com/token') {
      return Response.json({ access_token: 'ya29.collector_test' });
    }
    if (target === 'https://openidconnect.googleapis.com/v1/userinfo') {
      return Response.json({
        sub: '998877665544332211',
        name: 'GoogleSyncUser',
        email: 'google.user@gmail.com',
        picture: 'https://lh3.googleusercontent.com/a/ACg8ocK_collectorTest=s96-c',
      });
    }
    return originalFetch(url, init);
  };

  const googleCb = await worker.fetch(
    new Request(
      `https://league-api.sailinglabs.ai/v1/auth/google/callback?code=${encodeURIComponent('4/0AQlEd8_collector')}&state=${encodeURIComponent(googleState)}`,
      { headers: { Accept: 'application/json' } },
    ),
    harness.env,
  );
  const { handoffCode } = await googleCb.json();
  assert.match(handoffCode, /^aiud_go_[a-f0-9]{48}$/);

  const googleExResp = await fetch(`${srvGoogle.baseUrl}/api/cloud-sync/google/exchange`, {
    method: 'POST',
    headers: { [CLOUD_SYNC_CSRF_HEADER]: CLOUD_SYNC_CSRF_VALUE, 'Content-Type': 'application/json' },
    body: JSON.stringify({ handoffCode, deviceLabel: 'Mac Studio' }),
  });
  assert.equal(googleExResp.status, 200);
  const googleEx = await googleExResp.json();
  assert.equal(googleEx.ok, true);
  assert.equal(googleEx.status.connected, true);
  assert.equal(googleEx.status.provider, 'google');
  assert.equal(googleEx.status.handle, 'GoogleSyncUser');
  assert.equal(googleEx.status.deviceLabel, 'Mac Studio');
  assert.equal(googleEx.status.avatarUrl, 'https://lh3.googleusercontent.com/a/ACg8ocK_collectorTest=s96-c');
  if (process.platform !== 'win32') {
    assert.equal((await stat(fileGoogle)).mode & 0o777, 0o600);
  }
  const googleStatusText = await (await fetch(`${srvGoogle.baseUrl}/api/cloud-sync/status`)).text();
  assert.ok(!googleStatusText.includes('google.user@gmail.com'));
  assert.ok(!googleStatusText.includes(handoffCode));
});
