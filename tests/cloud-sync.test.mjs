import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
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
  remoteQuotaProviders,
  sanitizeDailyUsageRows,
  sanitizeQuotaHourlyRows,
} from '../collector/cloud-sync.mjs';
import { summarize } from '../collector/league/stats.mjs';
import { createMonthReader } from '../collector/league/month.mjs';
import { retainHistory } from '../collector/league/history.mjs';
import { createHistoryStore } from '../collector/history.mjs';
import { buildOutboundInspection } from '../collector/outbound-inspector.mjs';
import worker from '../league/worker.mjs';

function createWorkerFetchHarness() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON');
  for (const name of ['schema', 'circles', 'sync', 'migrations/0003_sync_partitions']) {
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

  // Keep the latest primary reading without ever folding in another account.
  const quota = sanitizeQuotaHourlyRows(
    [
      {
        providerId: 'claude',
        windowId: '5h',
        usedPercent: 20,
        capturedAt: '2026-12-20T10:05:00.000Z',
        prompt: 'leak',
        hostname: 'secret.local',
      },
      {
        providerId: 'claude',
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
    allowedOrigins: new Set(['http://localhost:3000']),
    readLocalLeagueRows: async () => device1LocalRows,
    readLocalQuotaHourly: async () => [
      { providerId: 'claude', windowId: '5h', usedPercent: 28, capturedAt: capturedIso },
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

  const untrustedPort = await fetch(`${srv1.baseUrl}/api/cloud-sync/settings`, {
    method: 'POST',
    headers: { Origin: 'http://localhost:9300', [CLOUD_SYNC_CSRF_HEADER]: CLOUD_SYNC_CSRF_VALUE },
    body: '{}',
  });
  assert.equal(untrustedPort.status, 403);
  assert.equal(untrustedPort.headers.get('access-control-allow-origin'), null);
  const ownPort = await fetch(`${srv1.baseUrl}/api/cloud-sync/status`, { headers: { Origin: srv1.baseUrl } });
  assert.equal(ownPort.status, 200);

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

  // BurnBoard sees the same winner set using just the completed local scan
  // and the pull cache. Only the other device's unique Claude row is added.
  const beforeProjection = harness.requests.length;
  const projected = await client2.readCombinedLeague({ rows: device2LocalRows });
  assert.equal(summarize(projected, month).total, 30_000);
  assert.deepEqual(projected.rows.filter(row => row.device === 'cloud').map(row => row.source), ['claude']);
  assert.equal(harness.requests.length, beforeProjection);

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
  assert.match(googleEx.status.handle, /^[A-Z][a-z]+[A-Z][a-z]+-\d{4}$/);
  assert.equal(googleEx.status.deviceLabel, 'Mac Studio');
  assert.equal(googleEx.status.avatarUrl, 'https://lh3.googleusercontent.com/a/ACg8ocK_collectorTest=s96-c');
  if (process.platform !== 'win32') {
    assert.equal((await stat(fileGoogle)).mode & 0o777, 0o600);
  }
  const googleStatusText = await (await fetch(`${srvGoogle.baseUrl}/api/cloud-sync/status`)).text();
  assert.ok(!googleStatusText.includes('google.user@gmail.com'));
  assert.ok(!googleStatusText.includes(handoffCode));
});

async function isolatedCloud(t) {
  const home = await mkdtemp(join(tmpdir(), 'burnrings-cloud-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const harness = createWorkerFetchHarness();
  t.after(() => harness.close());
  return { home, harness };
}

test('Two clean collectors opt into hourly sync and see distinct remote rings without relaying them', async t => {
  const { home, harness } = await isolatedCloud(t);
  const now = Date.now();
  const timestamp = new Date(now);
  const futureReset = new Date(now + 3600000).toISOString();
  const makeDevice = async (id, value) => {
    const env = { HOME: join(home, id) };
    if (id === 'one') env.USAGE_HUB_DB = join(home, 'custom-history.db');
    const history = createHistoryStore(env.USAGE_HUB_DB || join(env.HOME, '.usage-hub', 'usage.db'));
    history.save([
      { id: 'codex', state: 'ready', windows: [
        { id: 'weekly', usedPercent: value, resetsAt: futureReset },
        { id: 'five_hour', usedPercent: 99, resetsAt: new Date(now - 12000).toISOString() },
      ] },
      { id: 'kimi', state: 'ready', windows: [{ id: 'weekly', usedPercent: 60 }] },
    ], new Date(now - 25 * 3600000));
    history.save([{ id: 'codex', state: 'ready', windows: [
      { id: 'weekly', usedPercent: value, resetsAt: futureReset },
      { id: 'five_hour', usedPercent: 99, resetsAt: new Date(now - 12000).toISOString() },
    ] }], timestamp);
    history.close();
    const client = createCloudSyncClient({ env, fetchImpl: harness.fetchImpl, now: () => now });
    const { baseUrl } = await startLoopbackServer(t, () => ({ client }));
    async function request(path, body) {
      const response = await fetch(`${baseUrl}/api/cloud-sync/${path}`, body === undefined ? {} : {
        method: 'POST',
        headers: { [CLOUD_SYNC_CSRF_HEADER]: CLOUD_SYNC_CSRF_VALUE, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      assert.ok(response.ok, `${path} returned ${response.status}`);
      return response.json();
    }
    return { request, client, env };
  };
  const first = await makeDevice('one', 22);
  const second = await makeDevice('two', 84);
  const handle = 'TwoSyntheticDevices';
  const { recoveryCode } = await first.request('register', { handle, deviceLabel: 'Test Device' });
  assert.equal((await first.request('status')).includeQuota, false);
  assert.equal((await first.request('sync', {})).push.acceptedQuota, 0);
  await first.request('settings', { includeQuota: true });
  assert.equal((await first.request('status')).includeQuota, true);
  const preview = await buildOutboundInspection({ env: first.env, now });
  const firstSync = await first.request('sync', {});
  assert.ok(firstSync.push.acceptedQuota > 0);
  const firstPush = harness.requests.filter(r => r.url.endsWith('/v1/sync/push')).at(-1);
  assert.equal(JSON.stringify(preview.dryRunPayload.body), firstPush.body);
  assert.equal(preview.dryRunPayload.bytes, Buffer.byteLength(firstPush.body));
  assert.equal(preview.dryRunPayload.body.deviceLabel, 'Test Device');
  await second.request('link', { handle, recoveryCode, deviceLabel: 'Test Device' });
  assert.equal((await second.request('merged?includeQuota=1')).quotaHourly.length, 0);
  await second.request('settings', { includeQuota: true });
  await second.request('sync', {});
  const afterPeer = harness.requests.length;
  await first.request('sync', {});
  await first.request('sync', {});
  assert.deepEqual(harness.requests.slice(afterPeer).map(r => new URL(r.url).pathname),
    ['/v1/sync/pull', '/v1/sync/pull']);
  const merged = await first.request('merged?includeQuota=1');
  const currentHour = Math.floor(now / 3600000);
  const weekly = merged.quotaHourly.filter(row => row.providerId === 'codex' &&
    row.hourBucket === currentHour && row.windowId === 'weekly');
  assert.deepEqual(weekly.map(row => row.usedPercent).sort(), [22, 84]);
  assert.equal(new Set(weekly.map(row => row.deviceId)).size, 2);
  assert.equal((await first.request('merged')).quotaHourly, undefined);
  const local = [{ id: 'codex', windows: [{ id: 'weekly', usedPercent: 22 }] }];
  const cards = await first.client.withRemoteQuotas(local, now);
  assert.equal(cards.length, 2);
  assert.equal(cards[0], local[0]);
  assert.equal(cards[1].sourceKind, 'remote_snapshot');
  assert.equal(cards[1].attentionAfterSeconds, 7200);
  assert.equal(Date.parse(cards[1].updatedAt), currentHour * 3600000);
  assert.match(cards[1].id, /^codex--cloud[a-f0-9]{12}$/);
  assert.match(cards[1].name, /Test Device · [a-f0-9]{4}$/);
  assert.equal(cards[1].windows.length, 1);
  assert.equal(cards[1].windows[0].used, null);
  assert.equal(cards[1].windows[0].limit, null);
  assert.equal(cards[1].windows[0].resetsAt, futureReset);
  assert.equal(cards[1].gauge.pools[0].rings[0].usedPercent, 84);
  const otherCards = await second.client.withRemoteQuotas([], now);
  assert.equal(otherCards[0].windows[0].usedPercent, 22);
  assert.notEqual(otherCards[0].id, cards[1].id);
  assert.equal((await first.client.withRemoteQuotas(local, now + 3600000)).length, 1);
  assert.equal((await first.client.withRemoteQuotas(local, now, { sources: { codex: { mode: 'off' } } })).length, 1);
  const latest = JSON.parse(firstPush.body);
  assert.ok(!latest.quotaHourly.some(row => row.usedPercent === 84 || row.deviceId));
  await first.request('settings', { includeQuota: false });
  assert.equal((await first.client.withRemoteQuotas(local, now)).length, 1);
  assert.equal((await first.request('sync', {})).push.acceptedQuota, 0);
});

test('Inspector and upload agree across batches, explicit opt-out and disabled retained sources', async t => {
  const { home, harness } = await isolatedCloud(t);
  const env = { HOME: home, USAGE_HUB_DISABLE_PROVIDERS: 'opencode-local; gemini-cli' };
  const client = createCloudSyncClient({ env, fetchImpl: harness.fetchImpl });
  await client.register({ handle: 'Inspection', deviceLabel: '测试设备' });
  await client.updateSettings({ includeQuota: true });
  const dir = join(home, '.usage-hub', 'league-history');
  await mkdir(dir, { recursive: true });
  const now = Date.now();
  const date = new Date(now).toISOString().slice(0, 10);
  const rows = Array.from({ length: 404 }, (_, i) => ({
    date, source: 'codex', model: 'other', key: i.toString(16).padStart(32, '0'),
    total: 11000, cache: 0, output: 0, write: 0,
  }));
  await retainHistory('codex', env, { version: 1, rows }, now, true, dir);
  for (const source of ['opencode', 'gemini-cli', 'qwen-code']) {
    await retainHistory(source, env, { version: 1, rows: [{ ...rows[0], source }] }, now, true, dir);
  }
  const desktopPath = join(home, '.usage-hub', 'desktop-connections.json');
  await writeFile(desktopPath, JSON.stringify({ version: 1, sources: { 'qwen-code': { mode: 'off' } } }));
  const readLocalQuotaHourly = () => [
    { providerId: 'qwen-code', windowId: 'weekly', usedPercent: 13, hourBucket: Math.floor(now / 3600000) },
    { providerId: 'codex', windowId: 'weekly', usedPercent: 31, hourBucket: Math.floor(now / 3600000) },
  ];
  const report = await buildOutboundInspection({ env, now, readLocalQuotaHourly });
  assert.equal(report.dryRunPayload.dailyUsageCount, 404);
  assert.equal(report.dryRunPayload.quotaHourlyCount, 1);
  assert.equal(report.dryRunPayload.body.deviceLabel, '测试设备');
  assert.equal(report.dryRunPayload.truncated, true);
  const result = await client.sync({ readLocalQuotaHourly });
  assert.equal(result.push.acceptedDaily, 404);
  const sent = harness.requests.filter(r => r.url.endsWith('/v1/sync/push'));
  assert.equal(sent.length, 2);
  assert.ok(sent.every(r => r.url === report.dryRunPayload.destination));
  assert.ok(sent.every(r => !/opencode|gemini-cli|qwen-code/.test(r.body)));
  assert.deepEqual(report.dryRunPayload.batches.map(b => b.bytes), sent.map(r => Buffer.byteLength(r.body)));
  assert.deepEqual(report.dryRunPayload.batches.map(b => b.includesDeviceLabel), [true, false]);
  assert.equal(report.audit.checkedBytes, sent.reduce((sum, r) => sum + Buffer.byteLength(r.body), 0));
  const explicit = await client.sync({ includeQuota: false, readLocalQuotaHourly: () => assert.fail('unexpected quota read') });
  assert.equal(explicit.push.acceptedQuota, 0);
  assert.equal(explicit.pull.quotaCount, 0);
  assert.ok(!harness.requests.at(-1).url.includes('includeQuota'));
  const before = harness.requests.length;
  await writeFile(desktopPath, '{malformed');
  await assert.rejects(client.sync(), /connection settings/);
  assert.equal(harness.requests.length, before);
});

test('Daily preview and push use only the configured primary log root and respect changes', async t => {
  const { home, harness } = await isolatedCloud(t);
  const env = { HOME: home, USAGE_HUB_PROVIDERS: 'codex' };
  const dir = join(home, '.usage-hub', 'league-history');
  const path = join(home, '.usage-hub', 'desktop-connections.json');
  const now = Date.now();
  const row = {
    date: new Date(now).toISOString().slice(0, 10), source: 'codex', model: 'other',
    key: 'a'.repeat(32), total: 100, cache: 0, output: 0, write: 0,
  };
  const primary = join(home, 'main'), secondary = join(home, 'work');
  const settings = { version: 1, sources: { codex: {
    mode: 'on', values: { CODEX_HOME: primary },
    accounts: [{ key: 'work', values: { CODEX_HOME: secondary } }],
  } } };
  // The private and former accounts deliberately have larger counters
  // for the same session. They must be excluded before deduplication.
  for (const [root, total] of [[primary, 100], [secondary, 200], [join(home, 'old'), 300], [undefined, 400]]) {
    await retainHistory('codex', { ...env, CODEX_HOME: root }, {
      version: 1, rows: [{ ...row, total }],
    }, now, true, dir);
  }
  await retainHistory('kimi', env, { version: 1, rows: [{ ...row, source: 'kimi' }] }, now, true, dir);
  await writeFile(join(dir, 'other.json'), JSON.stringify({ report: { rows: [{ ...row, total: 500 }] } }));
  await writeFile(path, JSON.stringify(settings));
  const client = createCloudSyncClient({ env, fetchImpl: harness.fetchImpl });
  await client.register({ handle: 'Checkpoints', deviceLabel: 'Sync test' });
  async function verify(expected) {
    const preview = await buildOutboundInspection({ env, now });
    const before = harness.requests.length;
    const synced = await client.sync();
    const batches = harness.requests.slice(before).filter(r => r.url.endsWith('/v1/sync/push'));
    assert.equal(batches.length, expected.length ? 1 : 0);
    const pushed = batches.length ? JSON.parse(batches[0].body) : { dailyUsage: [] };
    assert.deepEqual(preview.dryRunPayload.body.dailyUsage, pushed.dailyUsage);
    assert.deepEqual(pushed.dailyUsage.map(item => item.totalTokens), expected);
    assert.equal(synced.push.acceptedDaily, expected.length);
  }
  await verify([100]);
  settings.sources.codex.values.CODEX_HOME = join(home, 'new');
  await writeFile(path, JSON.stringify(settings));
  await verify([]);
  await writeFile(path, JSON.stringify({ ...settings, league: { retain: false }, sources: {} }));
  await verify([]);
});

test('Privacy downgrade aborts a pending push, queued work, discovery and timer sync across restart', async t => {
  const { home, harness } = await isolatedCloud(t);
  let allowed = true;
  let started;
  const pushing = new Promise(resolve => { started = resolve; });
  let suspendedRequests = 0;
  const options = {
    env: { HOME: home }, canUseCloud: () => allowed,
    fetchImpl: async (url, init) => {
      if (!url.endsWith('/v1/sync/push')) return harness.fetchImpl(url, init);
      suspendedRequests++;
      started();
      return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }));
    },
  };
  const client = createCloudSyncClient(options);
  await client.register({ handle: 'SyntheticPrivacy' });
  await client.updateSettings({ autoSync: true, autoPublishLeaderboard: true, includeQuota: true });
  const before = harness.requests.length;
  const active = assert.rejects(client.sync({ readLocalQuotaHourly: () => [
    { providerId: 'codex', windowId: 'weekly', hourBucket: Math.floor(Date.now() / 3600000), usedPercent: 20 },
  ] }), { code: 'cloud_disabled' });
  const queued = assert.rejects(client.sync(), { code: 'cloud_disabled' });
  await pushing;
  allowed = false;
  await client.pause();
  await Promise.all([active, queued]);
  const restarted = createCloudSyncClient(options);
  const status = await restarted.getStatus();
  assert.equal(status.cloudAllowed, false);
  assert.equal(status.autoSync, false);
  assert.equal(status.autoPublishLeaderboard, false);
  assert.equal(status.includeQuota, false);
  assert.equal((await restarted.getProviders()).google, false);
  await assert.rejects(restarted.updateSettings({ autoSync: true }), { code: 'cloud_disabled' });
  await assert.rejects(restarted.sync(), { code: 'cloud_disabled' });
  restarted.startAutoSync({}, 3);
  await new Promise(resolve => setTimeout(resolve, 30));
  restarted.stopAutoSync();
  assert.equal(suspendedRequests, 1);
  assert.equal(harness.requests.length, before);
  const version = { version: 2, enabled: true, autoSync: true, sessionToken: 'fake' };
  await writeFile(restarted.stateFile, JSON.stringify(version));
  allowed = true;
  await assert.rejects(restarted.sync(), { code: 'unsupported_version' });
  assert.deepEqual(JSON.parse(await readFile(restarted.stateFile, 'utf8')), version);
  assert.equal(harness.requests.length, before);
});

test('Hourly sync and preview admit only the local primary, even across upgrades and rollback writes', async t => {
  const { home, harness } = await isolatedCloud(t);
  const env = { HOME: home, USAGE_HUB_DB: join(home, 'history.db') };
  const client = createCloudSyncClient({ env, fetchImpl: harness.fetchImpl });
  await client.register({ handle: 'PrivateSlots' });
  await client.updateSettings({ includeQuota: true });
  const hour = Math.floor(Date.now() / 3600000) - 1;
  const at = minute => new Date(hour * 3600000 + minute * 60000);
  function save(store, id, minute, metadata = {}) {
    const stamp = at(minute);
    store.save([{
      id, state: 'ready', updatedAt: stamp.toISOString(),
      windows: [{ id: 'weekly', usedPercent: minute }], ...metadata,
    }], stamp);
  }
  const legacy = createHistoryStore(env.USAGE_HUB_DB);
  save(legacy, 'kimi', 1);
  legacy.database.exec('ALTER TABLE usage_history DROP COLUMN local_observation');
  legacy.close();
  const preview = async () => (await buildOutboundInspection({ env })).dryRunPayload.body;
  assert.deepEqual((await preview()).quotaHourly, []);
  const old = new DatabaseSync(env.USAGE_HUB_DB, { readOnly: true });
  assert.ok(old.prepare('PRAGMA table_info(usage_history)').all().every(c => c.name !== 'local_observation'));
  old.close();

  const store = createHistoryStore(env.USAGE_HUB_DB);
  save(store, 'codex', 2);
  save(store, 'codex--work', 3, { accountKey: 'work' });
  save(store, 'codex--pub', 4, { accountKey: 'pub', accountPublish: true });
  save(store, 'codex--local', 5, { accountSlot: 'local' });
  save(store, 'codex--remote', 6, { accountSlot: 'remote' });
  save(store, 'codex--agent0123456789ab', 7, { sourceKind: 'remote_snapshot' });
  save(store, 'codex--cloud0123456789ab', 8, { sourceKind: 'remote_snapshot' });
  save(store, 'codex', 11, { sourceKind: 'manual' });
  save(store, 'codex', 16, { sourceKind: 'remote_snapshot' });
  save(store, 'codex', 21, { accountKey: 'work', accountPublish: true });
  // Older writers update the observation without updating its provenance.
  save(store, 'codex', 26);
  store.database.prepare('UPDATE usage_history SET captured_at = ? WHERE used_percent = 26').run(at(27).toISOString());
  store.close();

  const data = await preview();
  assert.deepEqual(data.quotaHourly.map(row => [row.providerId, row.usedPercent]), [['codex', 2]]);
  const sync = await client.sync();
  assert.equal(sync.push.acceptedQuota, 1);
  const sent = harness.requests.filter(request => request.url.endsWith('/v1/sync/push')).at(-1);
  assert.equal(sent.body, JSON.stringify(data));

  const readLocalQuotaHourly = () => [
    { providerId: 'codex', usedPercent: 2 },
    ...['--work', '--pub', '--local', '--remote', '--cloud0123456789ab', '--agent0123456789ab'].map(suffix => ({
      providerId: 'codex' + suffix, usedPercent: 99, accountPublish: true,
    })),
    { providerId: 'codex', usedPercent: 97, sourceKind: 'remote_snapshot' },
    { providerId: 'codex', usedPercent: 96, sourceKind: 'manual' },
    { providerId: 'codex', usedPercent: 95, accountKey: 'pub', accountPublish: true },
    { providerId: 'codex', usedPercent: 94, local_observation: null },
  ].map(row => ({ ...row, windowId: 'weekly', hourBucket: hour }));
  const callback = await buildOutboundInspection({ env, readLocalQuotaHourly });
  assert.deepEqual(callback.dryRunPayload.body.quotaHourly, [], 'the matching primary sample is already confirmed');
  assert.equal(callback.dryRunPayload.bytes, 0);
  const changed = await buildOutboundInspection({ env, readLocalQuotaHourly: () =>
    readLocalQuotaHourly().map(row => row.usedPercent === 2 ? { ...row, usedPercent: 3 } : row) });
  assert.deepEqual(changed.dryRunPayload.body.quotaHourly, [{ ...data.quotaHourly[0], usedPercent: 3 }]);
  await writeFile(join(home, '.usage-hub', 'desktop-connections.json'), JSON.stringify({
    version: 1, sources: { codex: { separateAccounts: true } },
  }));
  assert.deepEqual((await preview()).quotaHourly, []);
  assert.equal((await client.sync({ readLocalQuotaHourly })).push.acceptedQuota, 0);
});

test('Antigravity remote cards retain four public windows in two pools, ordered weekly first', () => {
  const now = Date.now();
  const deviceId = 'b'.repeat(32);
  const rows = ['3p_5h', '3p_weekly', 'gemini_5h', 'gemini_weekly'].map((windowId, i) => ({
    deviceId, providerId: 'antigravity', windowId, usedPercent: i * 10 + 1,
    hourBucket: Math.floor(now / 3600000), resetsAt: new Date(now + 1800000).toISOString(),
    group: 'Private Name', groupBrand: 'private', durationSeconds: 1,
  }));
  const [card] = remoteQuotaProviders({
    deviceId: 'a'.repeat(32), devices: [{ id: deviceId, label: 'Device' }], cloudQuotaHourly: rows,
  }, new Set(['antigravity']), now);
  assert.equal(card.windows.length, 4);
  assert.equal(card.windows.at(-1).id, 'gemini_weekly');
  assert.deepEqual(card.gauge.pools.map(pool => [pool.name, pool.brand]), [['Gemini', null], ['Claude', 'claude']]);
  assert.deepEqual(card.gauge.pools.map(pool => pool.rings.map(ring => [ring.windowId, ring.durationSeconds])), [
    [['gemini_weekly', 604800], ['gemini_5h', 18000]],
    [['3p_weekly', 604800], ['3p_5h', 18000]],
  ]);
  assert.ok(!JSON.stringify(card).includes('Private Name'));
});

test('Loopback /api/cloud-sync/handle proxies account-name opt-in, moderated custom handle, and anonymous reset with CSRF guard', async (t) => {
  const { home, harness } = await isolatedCloud(t);
  await harness.db.prepare("INSERT INTO league_words(word, whole) VALUES('forbiddenword', 0)").run();
  const stateFile = join(home, '.usage-hub', 'cloud-sync.json');

  // Seed a GitHub OAuth account with suggestedHandle = '0xBigotry7'.
  const origFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = origFetch;
  });
  globalThis.fetch = async (url) => {
    if (String(url) === 'https://github.com/login/oauth/access_token') {
      return Response.json({ access_token: 'gho_local_handle_test' });
    }
    return Response.json({ id: 551199, login: '0xBigotry7', avatar_url: 'https://avatars.githubusercontent.com/u/551199?v=4' });
  };
  const ghEnv = {
    ...harness.env,
    GITHUB_CLIENT_ID: 'gh_id_local',
    GITHUB_CLIENT_SECRET: 'gh_sec_local',
  };
  const ghStart = await worker.fetch(new Request('https://league-api.sailinglabs.ai/v1/auth/github/start'), ghEnv);
  const ghState = new URL(ghStart.headers.get('Location')).searchParams.get('state');
  const ghCb = await worker.fetch(
    new Request(`https://league-api.sailinglabs.ai/v1/auth/github/callback?code=code12345678&state=${encodeURIComponent(ghState)}`, {
      headers: { Accept: 'application/json' },
    }),
    ghEnv,
  );
  const { handoffCode } = await ghCb.json();
  globalThis.fetch = origFetch;

  const client = createCloudSyncClient({
    env: { HOME: home },
    stateFile,
    fetchImpl: async (url, init) => worker.fetch(new Request(String(url), init), ghEnv),
  });
  const { port } = await startLoopbackServer(t, () => ({ client }));

  const exResp = await fetch(`http://127.0.0.1:${port}/api/cloud-sync/github/exchange`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', [CLOUD_SYNC_CSRF_HEADER]: CLOUD_SYNC_CSRF_VALUE },
    body: JSON.stringify({ handoffCode, deviceLabel: 'MBP' }),
  });
  assert.equal(exResp.status, 200);
  const exJson = await exResp.json();
  assert.match(exJson.status.handle, /^[A-Z][a-z]+[A-Z][a-z]+-\d{4}$/);
  assert.equal(exJson.status.suggestedHandle, '0xBigotry7');
  assert.equal(exJson.status.handleCustom, false);

  // Missing CSRF header rejected with 403.
  const noCsrf = await fetch(`http://127.0.0.1:${port}/api/cloud-sync/handle`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ useAccountName: true }),
  });
  assert.equal(noCsrf.status, 403);

  // Switch to GitHub username via useAccountName: true.
  const useAcct = await fetch(`http://127.0.0.1:${port}/api/cloud-sync/handle`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', [CLOUD_SYNC_CSRF_HEADER]: CLOUD_SYNC_CSRF_VALUE },
    body: JSON.stringify({ useAccountName: true }),
  });
  assert.equal(useAcct.status, 200);
  const useAcctJson = await useAcct.json();
  assert.equal(useAcctJson.status.handle, '0xBigotry7');
  assert.equal(useAcctJson.status.handleCustom, true);

  // Prohibited custom nickname rejected with 422 and preserves local handle!
  const blocked = await fetch(`http://127.0.0.1:${port}/api/cloud-sync/handle`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', [CLOUD_SYNC_CSRF_HEADER]: CLOUD_SYNC_CSRF_VALUE },
    body: JSON.stringify({ handle: '@f0rbiddenword' }),
  });
  assert.equal(blocked.status, 422);
  const statusAfterBlocked = await (await fetch(`http://127.0.0.1:${port}/api/cloud-sync/status`)).json();
  assert.equal(statusAfterBlocked.handle, '0xBigotry7');

  // Custom nickname with leading @ stripped cleanly -> persists locally.
  const custom = await fetch(`http://127.0.0.1:${port}/api/cloud-sync/handle`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', [CLOUD_SYNC_CSRF_HEADER]: CLOUD_SYNC_CSRF_VALUE },
    body: JSON.stringify({ handle: '@BurnPilot' }),
  });
  assert.equal(custom.status, 200);
  assert.equal((await custom.json()).status.handle, 'BurnPilot');

  // Switch back to anonymous alias.
  const anon = await fetch(`http://127.0.0.1:${port}/api/cloud-sync/handle`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', [CLOUD_SYNC_CSRF_HEADER]: CLOUD_SYNC_CSRF_VALUE },
    body: JSON.stringify({ anonymous: true }),
  });
  assert.equal(anon.status, 200);
  const anonJson = await anon.json();
  assert.match(anonJson.status.handle, /^[A-Z][a-z]+[A-Z][a-z]+-\d{4}$/);
  assert.equal(anonJson.status.handleCustom, false);
  assert.equal(anonJson.status.suggestedHandle, '0xBigotry7');
});

test('Cloud login reuses Overview on two machines with no saved history, deduplicates and sends only changes', async t => {
  const { home, harness } = await isolatedCloud(t);
  const now = Date.now();
  const handle = 'TwoOverviewDevices';
  const pushes = () => harness.requests.filter(r => r.url.endsWith('/v1/sync/push')).map(r => JSON.parse(r.body));
  async function machine(name, initial) {
    const env = { HOME: join(home, name) };
    const desktop = { version: 1, sources: {}, league: { retain: false } };
    const hub = join(env.HOME, '.usage-hub');
    await mkdir(hub, { recursive: true });
    await writeFile(join(hub, 'desktop-connections.json'), JSON.stringify(desktop));
    let scans = 0, total = initial;
    const month = createMonthReader(async (_source, _env, at, _all, { onUsage }) => {
      scans++;
      onUsage('mirrored-private-session', at, 'gpt-5.4', 100, undefined, 10, 20, 0, 5);
      onUsage('private-' + name, at, 'gpt-5.4', total, undefined, 20, 30, 0, 10);
      return { version: 1, rows: [], partial: false };
    });
    const prepareOverview = at => month([{ id: 'codex', sourceKind: 'session_logs',
      tokenEstimates: [{ basis: 'session_logs', totalTokens: total + 100 }] }], desktop, env, at);
    const client = createCloudSyncClient({
      env, now: () => now, fetchImpl: harness.fetchImpl, prepareOverview, readOverviewRows: month.syncRows,
    });
    await prepareOverview(now);
    const preview = () => buildOutboundInspection({ env, now, readOverviewRows: month.syncRows });
    t.after(() => client.stopAutoSync());
    return { client, month, preview, hub, scans: () => scans, change: n => { total = n; } };
  }
  const first = await machine('first', 200);
  const other = await machine('second', 300);
  await first.client.startAutoSync();
  assert.equal(pushes().length, 0);
  const { recoveryCode, status } = await first.client.register({ handle, deviceLabel: 'First' });
  assert.equal(status.autoSync, true);
  assert.equal(status.autoPublishLeaderboard, false);
  assert.equal(status.includeQuota, false);
  // Login starts a background push on an already running collector.
  const until = Date.now() + 5000;
  while ((await first.client.getStatus()).mergedSummary.totalTokens !== 300 && Date.now() < until) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(pushes().length, 1);
  assert.equal(pushes()[0].dailyUsage.length, 2);
  assert.deepEqual(pushes()[0].quotaHourly, []);
  assert.ok(!JSON.stringify(pushes()).includes('private-'));
  const linked = await other.client.link({ handle, recoveryCode, deviceLabel: 'Second' });
  assert.equal(linked.status.autoSync, true);
  const preview = await other.preview();
  assert.equal(preview.dryRunPayload.dailyUsageCount, 2);
  // Startup sync on the second machine must not wait for a timer or a UI action.
  await other.client.startAutoSync();
  assert.deepEqual(pushes()[1], preview.dryRunPayload.body);
  assert.equal((await other.client.getStatus()).mergedSummary.totalTokens, 600);
  assert.equal((await first.preview()).dryRunPayload.dailyUsageCount, 0);
  const next = await first.client.sync();
  assert.equal(next.push.acceptedDaily, 0);
  assert.equal(next.pull.totals.totalTokens, 600);
  assert.equal(next.pull.totals.reasoningTokens, 25);
  assert.equal((await first.client.readMergedLeagueRows()).summary.totalTokens, 600);
  assert.equal((await first.month.combinedOverview(first.client.readCombinedLeague, now)).month, 600);
  assert.equal(first.scans(), 1);
  assert.equal(other.scans(), 1);
  for (const side of [first, other]) {
    await assert.rejects(stat(join(side.hub, 'league-history')), { code: 'ENOENT' });
  }
  assert.ok(!harness.requests.some(r => r.url.includes('/leaderboard/publish')));
  first.change(220);
  const advanced = await first.client.sync();
  assert.equal(advanced.pull.totals.totalTokens, 620);
  assert.equal(advanced.push.acceptedDaily, 1);
  assert.equal(pushes().at(-1).dailyUsage[0].totalTokens, 220);
  assert.equal(first.scans(), 2);
  const manual = await other.client.updateSettings({ autoSync: false });
  assert.equal(manual.status.autoSync, false);
  other.client.stopAutoSync();
  const count = pushes().length;
  await other.client.startAutoSync();
  assert.equal(pushes().length, count);
  assert.equal((await other.client.sync()).pull.totals.totalTokens, 620);
});

test('Only acknowledged rows can suppress a retry, and a paused session cannot send an in-flight overview', async t => {
  const { home, harness } = await isolatedCloud(t);
  const env = { HOME: home };
  const now = Date.now();
  const date = new Date(now).toISOString().slice(0, 10);
  const row = { date, source: 'codex', key: '4'.repeat(32), model: 'other', total: 300,
    output: null, cache: null, write: 0 };
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  let hold = false, failNext = true;
  const client = createCloudSyncClient({
    env, now: () => now,
    prepareOverview: async () => { if (hold) { started.resolve(); await finish.promise; } },
    readOverviewRows: () => [row],
    fetchImpl: (url, init) => {
      if (failNext && url.endsWith('/v1/sync/push')) {
        failNext = false;
        return Response.json({ error: 'offline' }, { status: 503 });
      }
      return harness.fetchImpl(url, init);
    },
  });
  await client.register({ handle: 'RetryCounters' });
  await assert.rejects(client.sync());
  assert.equal((await client.sync()).push.acceptedDaily, 1);
  row.cache = 50;
  row.output = 20;
  assert.equal((await client.sync()).push.acceptedDaily, 1);
  assert.equal((await client.sync()).push.acceptedDaily, 0);
  hold = true;
  const before = harness.requests.length;
  const pending = assert.rejects(client.sync(), { code: 'cloud_disabled' });
  await started.promise;
  const pause = client.pause();
  finish.resolve();
  await Promise.all([pending, pause]);
  assert.equal(harness.requests.length, before);
});

test('Switching the primary folder mid-push stops the remaining Overview batches', async t => {
  const { home, harness } = await isolatedCloud(t);
  const env = { HOME: home };
  const date = new Date().toISOString().slice(0, 10);
  const client = createCloudSyncClient({
    env,
    readOverviewRows: () => Array.from({ length: 401 }, (_, n) => ({
      source: 'codex', model: 'other', key: n.toString(16).padStart(32, '0'),
      date, total: 123, output: 1, cache: 0, write: 0,
    })),
    fetchImpl: async (url, init) => {
      const result = await harness.fetchImpl(url, init);
      if (url.endsWith('/v1/sync/push')) {
        await writeFile(join(home, '.usage-hub', 'desktop-connections.json'), JSON.stringify({
          version: 1, sources: { codex: { mode: 'on', values: { CODEX_HOME: join(home, 'changed') } } },
        }));
      }
      return result;
    },
  });
  await client.register({ handle: 'ChangedPrimary' });
  await assert.rejects(client.sync(), { code: 'sources_changed' });
  assert.equal(harness.requests.filter(r => r.url.endsWith('/v1/sync/push')).length, 1);
});

async function throttledOverview(t, waitForRetry) {
  const { home, harness } = await isolatedCloud(t);
  const date = new Date().toISOString().slice(0, 10);
  const pushes = () => harness.requests.filter(req => req.url.endsWith('/v1/sync/push'));
  // Exercise the Worker's actual 429 and Retry-After header on just the second batch.
  harness.env.LIMIT.limit = async () => ({
    success: !harness.requests.at(-1).url.endsWith('/v1/sync/push') || pushes().length !== 2,
  });
  const restart = () => createCloudSyncClient({
    env: { HOME: home }, fetchImpl: harness.fetchImpl, waitForRetry,
    readOverviewRows: () => Array.from({ length: 401 }, (_, n) => ({
      source: 'codex', model: 'other', key: n.toString(16).padStart(32, '0'),
      date, total: 123, output: 1, cache: 0, write: 0,
    })),
  });
  const client = restart();
  await client.register({ handle: 'BusyOverview' });
  return { client, home, pushes, harness, restart };
}

test('A throttled Overview waits for Retry-After and retries only the rejected batch', async t => {
  const waits = [];
  const { client, pushes } = await throttledOverview(t, async (ms, signal) => {
    signal.throwIfAborted();
    waits.push(ms);
    assert.equal(pushes().length, 2);
  });
  const result = await client.sync();
  assert.deepEqual(waits, [60_000]);
  assert.deepEqual(pushes().map(req => JSON.parse(req.body).dailyUsage.length), [400, 1, 1]);
  assert.equal(pushes()[1].body, pushes()[2].body);
  assert.equal(result.push.acceptedDaily, 401);
  assert.equal(result.pull.totals.bySource.codex, 401 * 123);
});

test('Pausing during Retry-After cancels the pending push and releases the sync queue', { timeout: 5000 }, async t => {
  const waiting = Promise.withResolvers();
  const { client, pushes } = await throttledOverview(t, async (_, signal) => {
    waiting.resolve(signal);
    await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  });
  const pending = assert.rejects(client.sync(), { code: 'cloud_disabled' });
  const signal = await waiting.promise;
  await Promise.all([pending, client.pause()]);
  assert.equal(signal.aborted, true);
  assert.equal(pushes().length, 2);
  assert.equal((await client.getStatus()).autoSync, false);
});

test('A changed primary folder during Retry-After blocks the stale batch', async t => {
  const { client, home, pushes } = await throttledOverview(t, async () => {
    await writeFile(join(home, '.usage-hub', 'desktop-connections.json'), JSON.stringify({
      version: 1, sources: { codex: { mode: 'on', values: { CODEX_HOME: join(home, 'other') } } },
    }));
  });
  await assert.rejects(client.sync(), { code: 'sources_changed' });
  assert.equal(pushes().length, 2);
});

test('A full cloud pull may exceed 8 MiB but a push acknowledgement may not', async t => {
  const { home, harness } = await isolatedCloud(t);
  let pad = '/v1/sync/pull';
  const client = createCloudSyncClient({
    env: { HOME: home },
    fetchImpl: async (url, init) => {
      const response = await harness.fetchImpl(url, init);
      if (!response.ok || new URL(url).pathname !== pad) return response;
      // Valid JSON whitespace avoids manufacturing thousands of unrelated sessions.
      return new Response(' '.repeat(8 * 1024 * 1024) + await response.text(), { headers: response.headers });
    },
  });
  await client.register({ handle: 'LargeSnapshot' });
  const result = await client.sync({ readLocalLeagueRows: () => [{
    source: 'codex', date: new Date().toISOString().slice(0, 10), key: '1'.repeat(32),
    model: 'other', total: 123, output: 1, cache: 0, write: 0,
  }] });
  assert.equal(result.pull.totals.bySource.codex, 123);
  pad = '/v1/sync/push';
  await client.updateSettings({ deviceLabel: 'Renamed' });
  await assert.rejects(client.sync(), { code: 'response_too_large' });
});

test('After exhausting Retry-After a restarted collector pulls confirmed rows before resuming', async t => {
  const waits = [];
  const { client, harness, restart, pushes } = await throttledOverview(t, async ms => {
    waits.push(ms);
    assert.ok(waits.length <= 2, 'retry budget must be bounded');
    harness.env.LIMIT.limit = async () => ({ success: false });
  });
  await assert.rejects(client.sync(), { status: 429 });
  assert.deepEqual(waits, [60_000, 60_000]);
  assert.deepEqual(pushes().map(req => JSON.parse(req.body).dailyUsage.length), [400, 1, 1, 1]);

  harness.env.LIMIT.limit = async () => ({ success: true });
  const before = harness.requests.length;
  const resumed = restart();
  const result = await resumed.sync();
  const routes = harness.requests.slice(before).map(req => new URL(req.url).pathname);
  assert.deepEqual(routes, ['/v1/sync/pull', '/v1/sync/push', '/v1/sync/pull']);
  assert.deepEqual(JSON.parse(pushes().at(-1).body).dailyUsage, JSON.parse(pushes()[1].body).dailyUsage);
  assert.equal(result.push.acceptedDaily, 1);
  assert.equal(result.pull.totals.bySource.codex, 401 * 123);
  assert.equal((await resumed.getStatus()).lastError, null);
});

test('Warm dual sync sends only changed buckets, keeps device coverage and skips unchanged automatic publication', async t => {
  const { home, harness } = await isolatedCloud(t);
  const now = Date.now();
  const hour = Math.floor(now / 3600000);
  const date = new Date(now).toISOString().slice(0, 10);
  const prior = new Date(now - 86400000).toISOString().slice(0, 10);
  const daily = [
    { date, source: 'codex', model: 'other', key: 'mirror', total: 5000 },
    { date: prior, source: 'codex', model: 'other', key: 'independent', total: 3000 },
  ];
  const samples = Array.from({ length: 24 * 30 }, (_, i) => ({
    providerId: 'codex', windowId: 'weekly', hourBucket: hour - i, usedPercent: 51,
  }));
  const replies = [];
  const env = { HOME: home };
  const config = {
    env, now: () => now, readOverviewRows: () => daily,
    fetchImpl: async (url, init) => {
      const res = await harness.fetchImpl(url, init);
      if (url.includes('/v1/sync/pull')) replies.push(await res.clone().json());
      return res;
    },
  };
  const run = client => client.sync({ automatic: true, readLocalQuotaHourly: () => samples });
  const a = createCloudSyncClient(config);
  const handle = 'IncrementalAccount';
  const { recoveryCode } = await a.register({ handle, deviceLabel: 'One' });
  await a.updateSettings({ includeQuota: true, autoPublishLeaderboard: true });
  const first = await run(a);
  assert.equal(first.push.acceptedQuota, 720);
  assert.equal(first.pull.totals.totalTokens, 8000);
  assert.equal(first.publish.published[0].totalTokens, 5000);
  assert.equal(replies.at(-1).changes.hours, null);
  const restarted = createCloudSyncClient(config);
  const before = harness.requests.length;
  const warm = await run(restarted);
  const requests = harness.requests.slice(before);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'GET');
  assert.ok(requests[0].url.includes('dayCursor='));
  assert.deepEqual(replies.at(-1).mergedRows, []);
  assert.deepEqual(replies.at(-1).quotaHourly, []);
  assert.deepEqual(warm.pull.devices, first.pull.devices);
  assert.equal(warm.pull.quotaCount, 720);
  assert.equal(warm.publish, null);
  assert.equal(warm.pull.totals.totalTokens, 8000);
  samples[0].usedPercent = 0;
  samples[1].resetsAt = new Date(now + 3600000).toISOString();
  const preview = await buildOutboundInspection({ env, now, readOverviewRows: () => daily, readLocalQuotaHourly: () => samples });
  const corrected = await run(restarted);
  assert.equal(corrected.push.acceptedQuota, 2);
  assert.equal(corrected.publish, null);
  assert.equal(replies.at(-1).quotaHourly.length, 2);
  assert.equal(replies.at(-1).mergedRows.length, 0);
  assert.deepEqual(preview.dryRunPayload.body, JSON.parse(harness.requests.at(-2).body));
  const b = createCloudSyncClient({
    env: { HOME: join(home, 'peer') }, now: () => now, fetchImpl: harness.fetchImpl,
    readOverviewRows: () => [{ ...daily[0], total: 8000 }, { ...daily[0], key: 'extra', total: 6000 }],
  });
  await b.link({ handle, recoveryCode, deviceLabel: 'Two' });
  const sent = await b.sync({ includeQuota: true, readLocalQuotaHourly: () => [samples[0]] });
  assert.equal(sent.push.acceptedQuota, 1, 'a peer with the same percentage is independent');
  const merged = await run(restarted);
  assert.deepEqual(replies.at(-1).changes.days, [date]);
  assert.equal(replies.at(-1).mergedRows.length, 2);
  assert.equal(merged.pull.totals.totalTokens, 17000);
  assert.equal(merged.pull.quotaCount, 721);
  assert.equal(merged.publish.published[0].totalTokens, 14000);
  assert.equal(merged.pull.devices.find(d => d.current).totalTokens, 8000);
  assert.equal(merged.pull.devices.find(d => !d.current).totalTokens, 14000);

  const settings = JSON.parse(await readFile(join(home, '.usage-hub', 'cloud-sync.json'), 'utf8'));
  const deleted = await harness.fetchImpl('https://example.org/v1/auth/devices/' + sent.status.deviceId + '?purgeData=1', {
    method: 'DELETE', headers: { Authorization: 'Bearer ' + settings.sessionToken },
  });
  assert.equal(deleted.status, 200);
  const purged = await run(restarted);
  assert.equal(purged.pull.totals.totalTokens, 8000);
  assert.equal(purged.pull.quotaCount, 720);
  assert.equal(purged.publish.published[0].totalTokens, 5000);
  assert.equal(purged.pull.devices.length, 1);
  assert.equal((await run(restarted)).push.acceptedDaily, 0);
  await restarted.updateSettings({ includeQuota: false });
  assert.equal((await run(restarted)).pull.quotaCount, 0);
  assert.ok(!harness.requests.at(-1).url.includes('hourCursor'));
  await restarted.updateSettings({ includeQuota: true });
  assert.equal((await restarted.sync({ readLocalQuotaHourly: () => [] })).pull.quotaCount, 720);
  assert.equal(replies.at(-1).changes.hours, null);
});

test('Mirror retry after a lost response confirms the local loser even without a changed day', async t => {
  const { home, harness } = await isolatedCloud(t);
  const row = { date: new Date().toISOString().slice(0, 10), source: 'codex', key: 'mirror', model: 'other', total: 5000 };
  const a = createCloudSyncClient({ env: { HOME: home }, fetchImpl: harness.fetchImpl, readOverviewRows: () => [row] });
  const handle = 'MirrorRecovery';
  const { recoveryCode } = await a.register({ handle });
  await a.sync();
  let lose = true;
  const b = createCloudSyncClient({
    env: { HOME: join(home, 'peer') }, readOverviewRows: () => [{ ...row, total: 3000 }],
    fetchImpl: async (url, init) => {
      const res = await harness.fetchImpl(url, init);
      if (lose && url.endsWith('/push')) {
        lose = false;
        throw new Error('Lost acknowledgement');
      }
      return res;
    },
  });
  await b.link({ handle, recoveryCode });
  await assert.rejects(b.sync(), { code: 'network_error' });
  assert.equal((await b.sync()).pull.totals.totalTokens, 5000);
  assert.equal((await b.sync()).push.acceptedDaily, 0);
});

test('Legacy fallback, malformed delta and malformed full snapshot never advance past missing rows', async t => {
  const { home, harness } = await isolatedCloud(t);
  let mode = 'legacy';
  const row = { date: new Date().toISOString().slice(0, 10), source: 'codex', key: 'only', model: 'other', total: 3000 };
  const client = createCloudSyncClient({
    env: { HOME: home }, readOverviewRows: () => [row],
    fetchImpl: async (url, init) => {
      if (!url.includes('/pull')) return harness.fetchImpl(url, init);
      if (mode === 'legacy') return harness.fetchImpl(url.split('?')[0], init);
      const response = await harness.fetchImpl(url, init);
      if (mode === 'corrupt') {
        const data = await response.json();
        data.mergedRows[0].totalTokens = -1;
        return Response.json(data);
      }
      return response;
    },
  });
  await client.register({ handle: 'UpgradeCollector' });
  const state = async () => JSON.parse(await readFile(join(home, '.usage-hub', 'cloud-sync.json'), 'utf8'));
  assert.equal((await client.sync()).pull.totals.totalTokens, 3000);
  assert.equal((await state()).dayCursor, null);
  mode = 'current';
  await client.sync();
  assert.ok((await state()).dayCursor > 0);
  row.total = 6000;
  mode = 'corrupt';
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(client.sync(), { code: 'invalid_response' });
    assert.equal((await state()).dayCursor, null);
    assert.equal((await state()).cloudRows[0].totalTokens, 3000);
  }
  mode = 'current';
  assert.equal((await client.sync()).pull.totals.totalTokens, 6000);
});

test('Disabling hourly sharing aborts a pending backoff before the next quota upload', async t => {
  const { home, harness } = await isolatedCloud(t);
  const backoff = Promise.withResolvers();
  let pushes = 0;
  const client = createCloudSyncClient({
    env: { HOME: home },
    fetchImpl: async (url, init) => {
      if (!url.endsWith('/push')) return harness.fetchImpl(url, init);
      pushes++;
      return Response.json({}, { status: 429, headers: { 'Retry-After': '60' } });
    },
    waitForRetry: async (_, signal) => {
      backoff.resolve();
      await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    },
  });
  await client.register({ handle: 'Revocation' });
  await client.updateSettings({ includeQuota: true });
  const pending = assert.rejects(client.sync({ readLocalQuotaHourly: () => [{
    providerId: 'codex', windowId: 'weekly', hourBucket: Math.floor(Date.now() / 3600000), usedPercent: 10,
  }] }), { code: 'cloud_disabled' });
  await backoff.promise;
  await client.updateSettings({ includeQuota: false });
  await pending;
  assert.equal(pushes, 1);
  assert.equal((await client.getStatus()).includeQuota, false);
});

test('Replacing cloud totals lowers a wrong upload, keeps the session and other devices, and never deletes blindly', async t => {
  const { home, harness } = await isolatedCloud(t);
  const date = new Date().toISOString().slice(0, 10);
  const prior = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  const row = { source: 'codex', model: 'other' };
  let rows = [
    { ...row, date, key: 'shared', total: 9000 }, { ...row, date, key: 'wrong', total: 700000 },
    { ...row, date: prior, key: 'old', total: 2000 },
  ];
  let fail = () => false;
  const fetchImpl = async (url, init) => {
    const failure = fail(url, init);
    if (failure === 'before') return Response.json({ error: 'Not found' }, { status: 404 });
    const response = await harness.fetchImpl(url, init);
    if (failure === 'after') throw new Error('Lost reply');
    return response;
  };
  const env = { HOME: home };
  const a = createCloudSyncClient({ env, fetchImpl, readOverviewRows: () => rows });
  await assert.rejects(a.replaceUsage(), { code: 'not_connected' });
  assert.equal(harness.requests.length, 0);
  const { recoveryCode } = await a.register({ handle: 'WrongUpload', deviceLabel: 'One' });
  await a.sync();
  const b = createCloudSyncClient({ env: { HOME: join(home, 'peer') }, fetchImpl: harness.fetchImpl,
    readOverviewRows: () => [{ ...row, date, key: 'shared', total: 9500 }, { ...row, date, key: 'peer', total: 4000 }] });
  await b.link({ handle: 'WrongUpload', recoveryCode, deviceLabel: 'Two' });
  await b.sync();
  assert.equal((await a.sync()).pull.totals.totalTokens, 715500);

  rows = [{ ...row, date, key: 'shared', total: 6000 }, { ...row, date: prior, key: 'old', total: 2000 }];
  assert.equal((await a.sync()).pull.totals.totalTokens, 715500, 'a normal sync never lowers a count');
  const deletes = () => harness.requests.filter(r => r.method === 'DELETE').length;
  const total = async client => (await client.getStatus()).mergedSummary.totalTokens;
  const preview = await a.replaceUsage();
  assert.deepEqual([preview.replaced, preview.cloud, preview.local],
    [false, { totalTokens: 711000, activeDays: 2 }, { totalTokens: 8000, activeDays: 2 }]);
  await assert.rejects(a.replaceUsage({ replace: true }), { code: 'local_totals_changed' });
  await assert.rejects(a.replaceUsage({ replace: true, expectedTokens: 8001 }), { code: 'local_totals_changed' });
  const kept = rows;
  rows = [];
  await assert.rejects(a.replaceUsage({ replace: true, expectedTokens: 1 }), { code: 'nothing_to_upload' });
  rows = kept;
  assert.equal(deletes(), 0);

  // A service from before this request leaves everything as it was.
  fail = (_url, init) => init.method === 'DELETE' && 'before';
  await assert.rejects(a.replaceUsage({ replace: true, expectedTokens: 8000 }), { code: 'replace_unsupported' });
  assert.equal((await a.getStatus()).lastError, null);
  assert.equal(await total(a), 715500);

  // The deletion happened but its reply was lost. The next sync completes it.
  fail = (_url, init) => init.method === 'DELETE' && 'after';
  await assert.rejects(a.replaceUsage({ replace: true, expectedTokens: 8000 }), { code: 'network_error' });
  fail = () => false;
  const repaired = await a.sync();
  assert.equal(repaired.push.acceptedDaily, 2);
  assert.equal(repaired.pull.totals.totalTokens, 15500);

  // An upload that stops halfway says so, and the next sync completes it too.
  fail = url => url.endsWith('/push') && 'before';
  await assert.rejects(a.replaceUsage({ replace: true, expectedTokens: 8000 }), { code: 'replace_incomplete' });
  fail = () => false;
  assert.equal((await a.sync()).pull.totals.totalTokens, 15500);

  const { deviceId } = await a.getStatus();
  const done = await a.replaceUsage({ replace: true, expectedTokens: 8000 });
  assert.equal(done.replaced, true);
  assert.equal(done.status.connected, true);
  assert.equal(done.status.deviceId, deviceId);
  assert.equal(done.publish, null, 'replacing does not publish by itself');
  assert.equal(done.status.devices.find(d => d.current).totalTokens, 8000);
  assert.equal((await a.sync()).push.acceptedDaily, 0);
  assert.equal((await b.sync()).pull.totals.totalTokens, 15500);
  assert.equal((await b.getStatus()).devices.find(d => d.current).totalTokens, 13500);
});

test('Replacing cloud totals needs cloud access and a trusted local request', async t => {
  const { home, harness } = await isolatedCloud(t);
  const date = new Date().toISOString().slice(0, 10);
  let cloud = true;
  const client = createCloudSyncClient({ env: { HOME: home }, fetchImpl: harness.fetchImpl, canUseCloud: () => cloud,
    readOverviewRows: () => [{ date, source: 'codex', model: 'other', key: 'one', total: 5000 }] });
  await client.register({ handle: 'LocalOnly' });
  await client.sync();
  const { baseUrl } = await startLoopbackServer(t, () => ({ client }));
  const post = (body, headers = { [CLOUD_SYNC_CSRF_HEADER]: CLOUD_SYNC_CSRF_VALUE }) =>
    fetch(baseUrl + '/api/cloud-sync/replace', { method: 'POST', body: JSON.stringify(body), headers });
  assert.equal((await post({ replace: true, expectedTokens: 5000 }, {})).status, 403);
  cloud = false;
  const sent = harness.requests.length;
  assert.equal((await post({ replace: true, expectedTokens: 5000 })).status, 403);
  assert.equal(harness.requests.length, sent);
  cloud = true;
  const preview = await (await post({})).json();
  assert.equal(preview.replaced, false);
  assert.equal((await (await post({ replace: true, expectedTokens: preview.local.totalTokens })).json()).replaced, true);
  assert.equal(harness.requests.filter(r => r.method === 'DELETE').length, 1);
  assert.equal((await fetch(baseUrl + '/api/cloud-sync/replace')).status, 405);
});

test('Grok Build waits for a service that accepts it, then reaches the other device with its earlier days', async t => {
  const { home, harness } = await isolatedCloud(t);
  const date = new Date().toISOString().slice(0, 10);
  const row = { date, model: 'other', key: 'one' };
  const pushed = () => harness.requests.filter(r => r.url.endsWith('/push'))
    .flatMap(r => JSON.parse(r.body).dailyUsage.map(x => x.source));
  // A Worker from before this source ignores the parameter, names no sources
  // and answers 400 to the whole batch.
  let old = true;
  const fetchImpl = async (url, init) => {
    if (old && init.body?.includes('"grok"')) return Response.json({ error: 'Invalid daily usage row' }, { status: 400 });
    const res = await harness.fetchImpl(url, init);
    if (!old || !url.includes('/pull')) return res;
    const data = await res.json();
    delete data.sources;
    return Response.json(data);
  };
  const a = createCloudSyncClient({ env: { HOME: home }, fetchImpl,
    readOverviewRows: () => [{ ...row, source: 'codex', total: 5000 }, { ...row, source: 'grok', total: 3000 }] });
  const { recoveryCode } = await a.register({ handle: 'GrokSync' });
  for (let i = 0; i < 2; i++) assert.equal((await a.sync()).pull.totals.totalTokens, 5000);
  assert.deepEqual(pushed(), ['codex']);
  // The first sync after the service is upgraded learns of the source.
  old = false;
  await a.sync();
  assert.equal((await a.sync()).pull.totals.bySource.grok, 3000);
  assert.deepEqual(pushed(), ['codex', 'grok']);
  assert.equal((await a.sync()).push.acceptedDaily, 0);

  // An older collector on the second device pulled this day without Grok.
  const env = { HOME: join(home, 'peer') };
  const file = join(env.HOME, '.usage-hub', 'cloud-sync.json');
  const b = createCloudSyncClient({ env, fetchImpl, readOverviewRows: () => [] });
  await b.link({ handle: 'GrokSync', recoveryCode });
  const state = JSON.parse(await readFile(file, 'utf8'));
  delete state.pulledSources;
  state.cloudRows = state.cloudRows.filter(r => r.source !== 'grok');
  await writeFile(file, JSON.stringify(state));
  assert.equal((await b.sync()).pull.totals.totalTokens, 8000);
});
