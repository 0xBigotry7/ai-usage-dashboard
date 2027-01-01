import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  CLI_INSPECT_COMMAND,
  MAX_PREVIEW_ROWS,
  MAX_RECENT_UPLOADS,
  auditOutboundPayload,
  buildOutboundInspection,
  clearRecentOutboundUploads,
  formatOutboundInspection,
  getRecentOutboundUploads,
  handleOutboundInspectorRequest,
  inspectCommand,
  recordOutboundUpload,
  runInspectOutbound,
  wrapCloudSyncFetch,
} from '../collector/outbound-inspector.mjs';
import { createHistoryStore } from '../collector/history.mjs';
import { retainHistory } from '../collector/league/history.mjs';

const execFileAsync = promisify(execFile);
const serverPath = fileURLToPath(new URL('../collector/server.mjs', import.meta.url));
const cliPath = fileURLToPath(new URL('../bin/cli.mjs', import.meta.url));

async function freePort() {
  const probe = createNetServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function startInspectorServer(t, ctxFactory) {
  const server = createServer(async (req, res) => {
    const handled = await handleOutboundInspectorRequest(req, res, ctxFactory());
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

function invokeHandlerDirect(reqOverrides, ctx = {}) {
  return new Promise((resolve) => {
    let statusCode = null;
    let headers = {};
    let body = '';
    const req = {
      url: '/api/outbound-inspector',
      method: 'GET',
      headers: { host: '127.0.0.1:4317' },
      socket: { remoteAddress: '127.0.0.1' },
      ...reqOverrides,
    };
    const res = {
      headersSent: false,
      writableEnded: false,
      destroyed: false,
      writeHead(code, hdrs) {
        statusCode = code;
        headers = Object.fromEntries(
          Object.entries(hdrs || {}).map(([k, v]) => [k.toLowerCase(), v]),
        );
        this.headersSent = true;
      },
      end(chunk = '') {
        body += chunk;
        this.writableEnded = true;
        resolve({ status: statusCode, headers, body });
      },
    };
    handleOutboundInspectorRequest(req, res, ctx).then((handled) => {
      if (!handled) resolve({ handled: false });
    });
  });
}

test('auditOutboundPayload passes on clean sanitized payloads and exempts deviceId UUIDs', () => {
  const payload = {
    deviceId: '550e8400-e29b-41d4-a716-446655440000',
    dailyUsage: [
      {
        utcDate: '2026-12-27',
        source: 'codex',
        model: 'gpt-5.4',
        sessionHash: '0123456789abcdef0123456789abcdef',
        totalTokens: 12_000,
        inputTokens: 4_000,
        cachedTokens: 6_000,
        cacheWriteTokens: 0,
        outputTokens: 2_000,
        reasoningTokens: 400,
      },
    ],
    quotaHourly: [
      {
        providerId: 'claude',
        windowId: '5h',
        hourBucket: 499_560,
        usedPercent: 28,
        remainingValue: null,
        unit: null,
        resetsAt: '2026-12-27T14:00:00.000Z',
      },
    ],
  };

  const result = auditOutboundPayload(payload, { localHostname: 'gary-workstation.local' });
  assert.deepEqual(result, {
    passed: true,
    prompts: 0,
    apiKeys: 0,
    filePaths: 0,
    hostnames: 0,
    rawSessionIds: 0,
    checkedBytes: Buffer.byteLength(JSON.stringify(payload), 'utf8'),
  });

  // Provider-word or short hostnames must never cause false positives.
  const providerHostAudit = auditOutboundPayload(payload, { localHostname: 'claude.local' });
  assert.equal(providerHostAudit.passed, true);
  assert.equal(providerHostAudit.hostnames, 0);

  const shortHostAudit = auditOutboundPayload(payload, { localHostname: 'mac' });
  assert.equal(shortHostAudit.passed, true);

  // Undefined input & JSON string input both work cleanly.
  assert.equal(auditOutboundPayload(undefined).checkedBytes, 0);
  assert.equal(auditOutboundPayload(undefined).passed, true);
  assert.equal(auditOutboundPayload(JSON.stringify(payload), { localHostname: 'gary-workstation.local' }).passed, true);
});

test('auditOutboundPayload detects prompts, API keys, file paths, hostnames, and raw session IDs', () => {
  const promptLeak = auditOutboundPayload({
    prompt: 'Write a poem',
    messages: [{ role: 'user', content: 'hi', text: 'hello' }],
    transcript: 'line 1',
    response: 'ok',
    completion: 'done',
  });
  assert.equal(promptLeak.passed, false);
  assert.equal(promptLeak.prompts, 7);

  const keyLeak = auditOutboundPayload({
    a: 'sk-proj-abc123456789',
    b: 'sk-ant-api03-secret999',
    c: 'ghp_1234567890abcdef',
    d: 'github_pat_11ABCDEF123456',
    e: 'AIzaSyD-1234567890abcd',
    f: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig',
    g: 'oauth token leaked',
    refreshToken: 'rt_1',
    accessToken: 'at_1',
    sessionToken: 'st_1',
    recoveryCode: 'rc_1',
  });
  assert.equal(keyLeak.passed, false);
  assert.equal(keyLeak.apiKeys, 11);

  const pathLeak = auditOutboundPayload({
    mac: '/Users/alice/projects/secret',
    linux: '/home/bob/.bashrc',
    win: 'C:\\Users\\carol\\Documents\\key.txt',
    codex: '.codex/sessions/rollout.jsonl',
    claude: '~/.claude/projects/chat.jsonl',
  });
  assert.equal(pathLeak.passed, false);
  assert.equal(pathLeak.filePaths, 5);

  const hostLeak = auditOutboundPayload(
    {
      host: 'internal-server',
      note: 'collected on gary-macbook-pro.local',
      bare: 'seen on gary-macbook-pro today',
      'studio-box.local': 1,
    },
    { localHostname: 'gary-macbook-pro.local' },
  );
  assert.equal(hostLeak.passed, false);
  assert.equal(hostLeak.hostnames, 4);

  const sessionLeak = auditOutboundPayload({
    sessionId: 'sess-1',
    session_id: 'sess-2',
    rollout_id: 'roll-3',
    key: '11111111-2222-3333-4444-555555555555',
    nested: ['aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'],
    deviceId: '99999999-8888-7777-6666-555555555555', // allowed!
  });
  assert.equal(sessionLeak.passed, false);
  assert.equal(sessionLeak.rawSessionIds, 5);
});

test('recordOutboundUpload ring buffer caps at 20 entries and strips all secrets/auth headers', (t) => {
  clearRecentOutboundUploads();
  t.after(() => clearRecentOutboundUploads());

  for (let i = 1; i <= 25; i += 1) {
    recordOutboundUpload({
      at: new Date(Date.UTC(2026, 11, 27, 0, i, 0)).toISOString(),
      destination: `https://user:secretpass@league-api.sailinglabs.ai/v1/sync/push?token=leaked${i}`,
      kind: 'cloud_sync_push',
      bytes: 100 + i,
      status: 200,
      summary: `Push #${i} from /Users/alice/.usage-hub/env`,
      payload: {
        seq: i,
        authorization: 'Bearer sk-should-never-be-stored-123456',
        sessionToken: 'top-secret-session-token',
        recoveryCode: 'secret-recovery-code',
        headers: { Authorization: 'Bearer secret' },
        embedded: 'sk-proj-embeddedsecret123456',
        dailyUsage: [],
      },
    });
  }

  const uploads = getRecentOutboundUploads();
  assert.equal(uploads.length, MAX_RECENT_UPLOADS);
  assert.equal(uploads[0].payload.seq, 25, 'newest entry is first');
  assert.equal(uploads[19].payload.seq, 6, 'oldest retained entry is #6');
  assert.equal(uploads[0].destination, 'https://league-api.sailinglabs.ai/v1/sync/push');

  const serialized = JSON.stringify(uploads);
  for (const forbidden of [
    'secretpass',
    'leaked25',
    'top-secret-session-token',
    'secret-recovery-code',
    'sk-should-never-be-stored',
    'sk-proj-embeddedsecret',
    '/Users/alice',
  ]) {
    assert.equal(serialized.includes(forbidden), false, `ring buffer leaked ${forbidden}`);
  }
  assert.equal(uploads[0].payload.embedded, '[redacted]');

  // Defensive clone: mutating returned list must not alter internal buffer.
  uploads[0].kind = 'mutated';
  assert.equal(getRecentOutboundUploads()[0].kind, 'cloud_sync_push');
});

test('wrapCloudSyncFetch logs only sync/publish uploads and never auth bodies or Bearer headers', async (t) => {
  clearRecentOutboundUploads();
  t.after(() => clearRecentOutboundUploads());

  const wrapped = wrapCloudSyncFetch(async (url) => {
    if (String(url).includes('fail-network')) {
      throw new TypeError('fetch failed');
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  });

  // Auth calls must NOT be recorded (carry recoveryCode / handoffCode).
  await wrapped('https://league-api.sailinglabs.ai/v1/auth/link', {
    method: 'POST',
    headers: { Authorization: 'Bearer should-never-appear' },
    body: JSON.stringify({ handle: 'gary', recoveryCode: 'SUPER-SECRET-RECOVERY-CODE' }),
  });
  await wrapped('https://league-api.sailinglabs.ai/v1/auth/github/exchange', {
    method: 'POST',
    body: JSON.stringify({ handoffCode: 'SUPER-SECRET-HANDOFF-CODE' }),
  });
  await wrapped('https://league-api.sailinglabs.ai/v1/sync/pull', {
    method: 'GET',
    headers: { Authorization: 'Bearer should-never-appear' },
  });
  assert.equal(getRecentOutboundUploads().length, 0);

  // Sync push IS recorded without Authorization header.
  await wrapped('https://league-api.sailinglabs.ai/v1/sync/push', {
    method: 'POST',
    headers: { Authorization: 'Bearer top-secret-bearer-token-999' },
    body: JSON.stringify({
      dailyUsage: [{ utcDate: '2026-12-27', source: 'codex', model: 'gpt-5.4', sessionHash: 'a'.repeat(32), totalTokens: 500 }],
      quotaHourly: [],
    }),
  });
  await wrapped('https://league-api.sailinglabs.ai/v1/sync/leaderboard/publish', {
    method: 'POST',
    headers: { Authorization: 'Bearer top-secret-bearer-token-999' },
    body: JSON.stringify({ periods: ['2026-12'], rooms: ['open'], includeDaily: false }),
  });

  await assert.rejects(
    wrapped('https://fail-network.example/v1/sync/push', {
      method: 'POST',
      body: JSON.stringify({ dailyUsage: [], quotaHourly: [] }),
    }),
    /fetch failed/,
  );

  const uploads = getRecentOutboundUploads();
  assert.equal(uploads.length, 3);
  assert.equal(uploads[0].status, 0);
  assert.equal(uploads[0].kind, 'cloud_sync_push');
  assert.equal(uploads[1].kind, 'leaderboard_publish');
  assert.equal(uploads[1].status, 200);
  assert.equal(uploads[2].kind, 'cloud_sync_push');
  assert.equal(uploads[2].status, 200);
  assert.match(uploads[2].summary, /1 daily rows, 0 quota buckets/);

  const serialized = JSON.stringify(uploads);
  assert.equal(serialized.includes('top-secret-bearer-token-999'), false);
  assert.equal(serialized.includes('SUPER-SECRET-RECOVERY-CODE'), false);
  assert.equal(serialized.includes('SUPER-SECRET-HANDOFF-CODE'), false);
});

test('buildOutboundInspection sanitizes adversarial local data, reads offline SQLite/checkpoints read-only, and bounds >100 rows', async (t) => {
  clearRecentOutboundUploads();
  t.after(() => clearRecentOutboundUploads());

  const now = Date.parse('2026-12-27T09:00:00.000Z');

  // Empty HOME must remain strictly read-only (never create ~/.usage-hub or usage.db).
  const emptyHome = await mkdtemp(join(tmpdir(), 'inspector-empty-'));
  t.after(() => rm(emptyHome, { recursive: true, force: true }));
  const emptyReport = await buildOutboundInspection({ env: { HOME: emptyHome }, now });
  assert.equal(emptyReport.cliCommand, CLI_INSPECT_COMMAND);
  assert.equal(emptyReport.cloudSync.connected, false);
  assert.equal(emptyReport.cloudSync.origin, 'https://league-api.sailinglabs.ai');
  assert.equal(emptyReport.cloudSync.handle, null);
  assert.equal(emptyReport.audit.passed, true);
  assert.equal(emptyReport.dryRunPayload.dailyUsageCount, 0);
  assert.equal(emptyReport.dryRunPayload.quotaHourlyCount, 0);
  await assert.rejects(stat(join(emptyHome, '.usage-hub')), { code: 'ENOENT' });

  // Populated HOME with retained league checkpoint (including adversarial leaks),
  // offline SQLite usage.db, and connected cloud-sync.json (containing secret sessionToken).
  const home = await mkdtemp(join(tmpdir(), 'inspector-full-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const hubDir = join(home, '.usage-hub');
  const leagueDir = join(hubDir, 'league-history');
  await mkdir(leagueDir, { recursive: true });
  await retainHistory('codex', { HOME: home }, { version: 1, rows: [{
    date: '2025-12-27', source: 'codex', key: 'a'.repeat(32), model: 'gpt-5.4',
    total: 25_000, cache: 10_000, output: 5_000, write: 0, reasoning: 1_000,
  }] }, now, true, leagueDir);

  await writeFile(
    join(leagueDir, 'codex-test.json'),
    JSON.stringify({
      report: {
        rows: [
          {
            date: '2026-12-27',
            source: 'codex',
            key: '550e8400-e29b-41d4-a716-446655440000',
            model: 'gpt-5.4',
            total: 25_000,
            cache: 10_000,
            output: 5_000,
            write: 0,
            reasoning: 1_000,
            // Unrelated files must stay out of the preview and push.
            prompt: 'SECRET_PROMPT_MUST_NOT_LEAK',
            messages: [{ role: 'user', content: 'PRIVATE_CONVERSATION' }],
            apiKey: 'sk-proj-leakedkey12345678',
            filePath: '/Users/gary/.codex/sessions/raw.jsonl',
            hostname: 'gary-secret-mbp.local',
            session_id: 'raw-session-123',
          },
        ],
      },
    }),
  );

  const dbPath = join(hubDir, 'usage.db');
  const store = createHistoryStore(dbPath);
  store.save(
    [
      {
        id: 'claude',
        state: 'ready',
        updatedAt: '2026-12-27T08:30:00.000Z',
        windows: [{ id: '5h', usedPercent: 42.5, resetsAt: '2026-12-27T12:00:00.000Z' }],
      },
    ],
    new Date(now),
  );
  store.close();

  await writeFile(
    join(hubDir, 'cloud-sync.json'),
    JSON.stringify({
      version: 1,
      enabled: true,
      origin: 'https://league-api.sailinglabs.ai',
      accountId: 'acct-internal-secret-id',
      includeQuota: true,
      handle: 'gary',
      sessionToken: 'st-super-secret-token-never-expose',
    }),
  );

  const report = await buildOutboundInspection({
    env: { HOME: home },
    now,
    localHostname: 'gary-secret-mbp.local',
  });

  assert.equal(report.generatedAt, '2026-12-27T09:00:00.000Z');
  assert.deepEqual(report.cloudSync, {
    connected: true,
    origin: 'https://league-api.sailinglabs.ai',
    handle: 'gary',
  });
  assert.equal(report.audit.passed, true);
  assert.equal(report.audit.prompts, 0);
  assert.equal(report.audit.apiKeys, 0);
  assert.equal(report.audit.filePaths, 0);
  assert.equal(report.audit.hostnames, 0);
  assert.equal(report.audit.rawSessionIds, 0);
  assert.equal(report.dryRunPayload.destination, 'https://league-api.sailinglabs.ai/v1/sync/push');
  assert.equal(report.dryRunPayload.dailyUsageCount, 1);
  assert.equal(report.dryRunPayload.body.dailyUsage[0].utcDate, '2025-12-27');
  assert.equal(report.dryRunPayload.quotaHourlyCount, 1);
  assert.equal(report.dryRunPayload.truncated, false);
  assert.equal(report.dryRunPayload.bytes, report.audit.checkedBytes);
  assert.equal(report.dryRunPayload.body.quotaHourly[0].providerId, 'claude');

  const serialized = JSON.stringify(report);
  for (const secret of [
    'SECRET_PROMPT_MUST_NOT_LEAK',
    'PRIVATE_CONVERSATION',
    'sk-proj-leakedkey12345678',
    '/Users/gary',
    'gary-secret-mbp',
    '550e8400-e29b-41d4-a716-446655440000',
    'st-super-secret-token-never-expose',
    'acct-internal-secret-id',
    'claude--work',
  ]) {
    assert.equal(serialized.includes(secret), false, `inspection output leaked ${secret}`);
  }

  // >100 daily rows triggers bounded display preview while auditing full exact byte count.
  const manyRows = Array.from({ length: 135 }, (_, idx) => ({
    date: '2026-12-27',
    source: 'codex',
    key: `session-${idx}`,
    model: 'gpt-5.4',
    total: 1000 + idx,
    cache: 200,
    output: 300,
    write: 0,
  }));
  const largeReport = await buildOutboundInspection({
    env: { HOME: emptyHome },
    readLocalLeagueRows: () => manyRows,
    readLocalQuotaHourly: () => [],
    now,
  });
  assert.equal(largeReport.dryRunPayload.dailyUsageCount, 135);
  assert.equal(largeReport.dryRunPayload.body.dailyUsage.length, MAX_PREVIEW_ROWS);
  assert.equal(largeReport.dryRunPayload.truncated, true);
  assert.match(largeReport.dryRunPayload.truncationNote, /100 of 135/);
  assert.equal(largeReport.audit.passed, true);
  assert.equal(largeReport.audit.checkedBytes, largeReport.dryRunPayload.bytes);
  assert.ok(
    largeReport.dryRunPayload.bytes >
      Buffer.byteLength(JSON.stringify(largeReport.dryRunPayload.body), 'utf8'),
    'bytes reflects full audited payload, not truncated preview',
  );
});

test('a Mac with only the app\'s private Node.js is not told to run npx', () => {
  assert.equal(inspectCommand('127.0.0.1:4317', '/opt/homebrew/bin/node'), CLI_INSPECT_COMMAND);
  assert.equal(
    inspectCommand('127.0.0.1:4317', '/Users/me/.usage-hub/node/bin/node'),
    'curl -s http://127.0.0.1:4317/api/outbound-inspector',
  );
});

test('handleOutboundInspectorRequest enforces loopback-only, Origin, method, and security headers', async (t) => {
  const srv = await startInspectorServer(t, () => ({
    readLocalLeagueRows: () => [
      {
        date: '2026-12-27',
        source: 'claude',
        key: 'k1',
        model: 'claude-sonnet-4-6',
        total: 4_000,
        cache: 1_000,
        output: 800,
        write: 200,
      },
    ],
    readLocalQuotaHourly: () => [],
    getCloudSyncStatus: async () => ({
      connected: false,
      origin: 'https://league-api.sailinglabs.ai',
      handle: null,
    }),
    recentUploads: [],
    allowedOrigins: new Set(['http://localhost:3000']),
    now: Date.parse('2026-12-27T09:00:00.000Z'),
  }));

  // Non-matching paths return false so server.mjs continues routing.
  const other = await fetch(`${srv.baseUrl}/api/usage`);
  assert.deepEqual(await other.json(), { fallback: true, path: '/api/usage' });

  // GET succeeds with strict security headers and no ACAO when no Origin is sent.
  const res = await fetch(`${srv.baseUrl}/api/outbound-inspector`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(res.headers.get('access-control-allow-origin'), null);
  const data = await res.json();
  assert.equal(data.audit.passed, true);
  assert.equal(data.dryRunPayload.dailyUsageCount, 1);

  // HEAD returns 200 with empty body.
  const head = await fetch(`${srv.baseUrl}/api/outbound-inspector`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  assert.equal(head.headers.get('cache-control'), 'no-store');

  // Allowed loopback Origin gets CORS headers on OPTIONS and GET.
  const preflight = await fetch(`${srv.baseUrl}/api/outbound-inspector`, {
    method: 'OPTIONS',
    headers: { Origin: 'http://localhost:3000' },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'http://localhost:3000');

  // Foreign Origin and cross-site Sec-Fetch-Site are rejected with 403.
  const evilOrigin = await fetch(`${srv.baseUrl}/api/outbound-inspector`, {
    headers: { Origin: 'https://evil.example' },
  });
  assert.equal(evilOrigin.status, 403);
  assert.equal(evilOrigin.headers.get('access-control-allow-origin'), null);

  const untrustedPort = await fetch(`${srv.baseUrl}/api/outbound-inspector`, {
    headers: { Origin: 'http://localhost:9300' },
  });
  assert.equal(untrustedPort.status, 403);
  assert.equal(untrustedPort.headers.get('access-control-allow-origin'), null);
  const crossSite = await fetch(`${srv.baseUrl}/api/outbound-inspector`, {
    headers: { 'Sec-Fetch-Site': 'cross-site' },
  });
  assert.equal(crossSite.status, 403);

  // Unsupported methods return 405 with Allow header.
  const post = await fetch(`${srv.baseUrl}/api/outbound-inspector`, { method: 'POST' });
  assert.equal(post.status, 405);
  assert.equal(post.headers.get('allow'), 'GET, HEAD, OPTIONS');

  // Non-loopback peer and DNS-rebinding Host header are rejected with 403.
  const lan = await invokeHandlerDirect({ socket: { remoteAddress: '192.168.1.44' } });
  assert.equal(lan.status, 403);
  const rebound = await invokeHandlerDirect({ headers: { host: 'evil.example:4317' } });
  assert.equal(rebound.status, 403);
});

test('runInspectOutbound and real collector/server.mjs + bin/cli.mjs work live and offline', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'inspector-e2e-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const leagueDir = join(home, '.usage-hub', 'league-history');
  await mkdir(leagueDir, { recursive: true });
  await retainHistory('claude', { HOME: home }, { version: 1, rows: [{
    date: new Date().toISOString().slice(0, 10), source: 'claude', key: 'c'.repeat(32),
    model: 'claude-sonnet-4-6', total: 9_000, cache: 3_000, output: 2_000, write: 500,
  }] }, Date.now(), true, leagueDir);
  await writeFile(join(leagueDir, 'claude-e2e.json'), JSON.stringify({ prompt: 'NEVER_LEAK_E2E_PROMPT' }));
  await writeFile(join(home, '.usage-hub', 'network-policy.json'), JSON.stringify({ version: 1, mode: 'localOnly' }));

  const port = await freePort();
  const child = spawn(process.execPath, [serverPath], {
    env: {
      HOME: home,
      PATH: process.env.PATH,
      USAGE_HUB_PORT: String(port),
      USAGE_HUB_PROVIDERS: 'none',
      USAGE_HUB_DISABLE_AUTO_CHECKPOINT: '1',
    },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  t.after(() => child.kill('SIGKILL'));

  await new Promise((resolve, reject) => {
    child.once('message', resolve);
    child.once('exit', (code) => reject(new Error(`collector exited with ${code}`)));
  });

  // Live collector HTTP check (including DNS-rebinding Host check via http.request).
  const liveResp = await fetch(`http://127.0.0.1:${port}/api/outbound-inspector`);
  assert.equal(liveResp.status, 200);
  const liveJson = await liveResp.json();
  assert.equal(liveJson.audit.passed, true);
  // Explicitly selecting no providers must also exclude old checkpoints.
  assert.equal(liveJson.dryRunPayload.dailyUsageCount, 0);
  assert.equal(JSON.stringify(liveJson).includes('NEVER_LEAK_E2E_PROMPT'), false);

  const badHostStatus = await new Promise((resolve, reject) => {
    httpRequest(
      {
        host: '127.0.0.1',
        port,
        path: '/api/outbound-inspector',
        headers: { Host: `rebound.example:${port}` },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      },
    )
      .on('error', reject)
      .end();
  });
  assert.equal(badHostStatus, 403);

  // CLI live mode (--port + --json & human-readable).
  const { stdout: liveCliJson } = await execFileAsync(
    process.execPath,
    [cliPath, 'inspect-outbound', '--port', String(port), '--json'],
    { env: { HOME: home, PATH: process.env.PATH } },
  );
  const parsedLiveCli = JSON.parse(liveCliJson);
  assert.equal(parsedLiveCli.audit.passed, true);
  assert.equal(parsedLiveCli.dryRunPayload.dailyUsageCount, 0);

  const { stdout: liveCliText } = await execFileAsync(
    process.execPath,
    [cliPath, 'inspect-outbound', `--port=${port}`],
    { env: { HOME: home, PATH: process.env.PATH } },
  );
  assert.match(liveCliText, /BurnRings — Outbound Data Inspector \(Dry-Run & Audit\)/);
  assert.match(liveCliText, /Live collector/);
  assert.match(liveCliText, /✓ 0 prompts\s+✓ 0 API keys\s+✓ 0 file paths\s+✓ 0 hostnames\s+✓ 0 raw session IDs/);
  assert.match(liveCliText, /OFF \(nothing is sent; this is what signing in would send\)/);
  const connected = { ...parsedLiveCli, cloudSync: { ...parsedLiveCli.cloudSync, connected: true, cloudAllowed: false } };
  assert.match(formatOutboundInspection(connected), /PAUSED \(privacy settings — nothing is sent\)/);

  // CLI offline fallback mode (unused port where no collector runs).
  const closedPort = await freePort();
  const { stdout: offlineCliText } = await execFileAsync(
    process.execPath,
    [cliPath, 'inspect-outbound', '--port', String(closedPort)],
    { env: { HOME: home, PATH: process.env.PATH } },
  );
  assert.match(offlineCliText, /Standalone offline preview/);
  assert.match(offlineCliText, /1 daily rows/);

  const { stdout: offlineCliJson } = await execFileAsync(
    process.execPath,
    [cliPath, 'inspect-outbound', '--json'],
    { env: { HOME: home, PATH: process.env.PATH, USAGE_HUB_PORT: String(closedPort) } },
  );
  const parsedOffline = JSON.parse(offlineCliJson);
  assert.equal(parsedOffline.audit.passed, true);
  assert.equal(parsedOffline.dryRunPayload.dailyUsageCount, 1);

  // runInspectOutbound falls back if port answers non-inspector JSON.
  const nonInspector = await runInspectOutbound({
    collectorPort: closedPort,
    env: { HOME: home },
    fetchImpl: async () => new Response(JSON.stringify({ hello: 'world' }), { status: 200 }),
  });
  assert.equal(nonInspector.source, 'offline');
  assert.equal(nonInspector.report.audit.passed, true);

  // Formatter shows connected handle and recent uploads cleanly.
  const formattedConnected = formatOutboundInspection(
    {
      ...parsedOffline,
      cloudSync: { connected: true, origin: 'https://league-api.sailinglabs.ai', handle: 'gary' },
      recentUploads: [
        {
          at: '2026-12-27T08:55:00.000Z',
          destination: 'https://league-api.sailinglabs.ai/v1/sync/push',
          kind: 'cloud_sync_push',
          bytes: 512,
          status: 200,
          summary: '1 daily rows, 0 quota buckets',
          payload: {},
        },
      ],
    },
    { source: 'collector', collectorUrl: `http://127.0.0.1:${port}/api/outbound-inspector` },
  );
  assert.match(formattedConnected, /Connected as @gary/);
  assert.match(formattedConnected, /Recent Uploads \(1\):/);
  assert.match(formattedConnected, /HTTP 200/);
});
