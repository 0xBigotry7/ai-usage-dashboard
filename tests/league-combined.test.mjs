import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';

const now = Date.parse('2025-07-17T18:00Z');
const today = '2025-07-17', yesterday = '2025-07-16';
const accountId = 'fixture-account', here = 'a'.repeat(32), other = 'b'.repeat(32);
const key = '0'.repeat(32);
const local = {
  date: today, source: 'codex', model: 'gpt-5', total: 100, cache: 40, output: 20, write: 0, key,
  check: { base: 0, turns: 2, compared: 2, missing: 0, different: 0, resets: 0 },
};

// Keep the managed desktop policy and every path used by the readers inside
// a fixture. No account registration, connected service or real CLI needed.
const home = await mkdtemp(join(tmpdir(), 'br-combined-'));
const previous = { HOME: process.env.HOME, USAGE_HUB_DESKTOP: process.env.USAGE_HUB_DESKTOP };
process.env.HOME = home;
process.env.USAGE_HUB_DESKTOP = '1';
const hub = join(home, '.usage-hub');
await mkdir(hub);
const policy = mode => writeFile(join(hub, 'network-policy.json'), JSON.stringify({ version: 1, mode }));
await policy('cloudSync');
const { serveLeague } = await import('../collector/league/route.mjs');
const { createMonthReader } = await import('../collector/league/month.mjs');
const { dailySessionKey } = await import('../collector/league/combined.mjs');
const { buildSyncPushPlan, createCloudSyncClient, sanitizeDailyUsageRow } = await import('../collector/cloud-sync.mjs');
const { OPENCODE_GO_TOKENS } = await import('../collector/shared.mjs');
test.after(async () => {
  for (const [name, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await rm(home, { recursive: true, force: true });
});

function remote(overrides = {}, deviceId = other) {
  return { ...sanitizeDailyUsageRow({ ...local, ...overrides }, accountId, now), deviceId };
}

async function fixture(cloudRows, overrides = {}) {
  const folder = await mkdtemp(join(home, 'settings-'));
  const env = { HOME: folder };
  const stateFile = join(folder, 'sync.json');
  const state = {
    enabled: true, deviceId: here, accountId, sessionToken: 'fixture-token',
    devices: [{ id: here }, { id: other, label: 'should not appear' }],
    lastSyncAt: new Date(now).toISOString(), cloudRows, ...overrides,
  };
  const save = () => writeFile(stateFile, JSON.stringify(state));
  await save();
  const desktop = join(folder, '.usage-hub', 'desktop-connections.json');
  await mkdir(join(folder, '.usage-hub'));
  let cloud = true;
  const client = createCloudSyncClient({
    env, stateFile, now: () => now, canUseCloud: () => cloud, fetchImpl: () => assert.fail('unexpected network'),
  });
  return { client, combined: client.readCombinedLeague, env, state, stateFile, save, desktop, disable: () => { cloud = false; } };
}

async function request(handlers, body, path = 'combined', options = {}) {
  const url = new URL('http://127.0.0.1:4317/league/' + path);
  const req = Readable.from([Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]);
  req.method = options.method ?? 'POST';
  req.socket = { remoteAddress: options.address ?? '127.0.0.1' };
  req.headers = { origin: url.origin, 'x-league-local': 'scan', 'content-type': 'application/json', ...options.headers };
  const res = { setHeader() {}, writeHead(code) { this.code = code; }, end(data) { this.body = data && JSON.parse(data); } };
  await serveLeague(req, res, url, handlers);
  return { code: res.code, body: res.body };
}

test('combined report keeps the larger mirror, local ties, independent sessions, tools and model splits', async () => {
  const mirror = remote({ total: 120, reasoning: 4 });
  const second = remote({ key: '1'.repeat(32), total: 300 });
  const model = remote({ model: 'gpt-5-mini', total: 240 });
  const earlier = remote({ date: yesterday, total: 200 });
  const unique = { ...local, key: '2'.repeat(32) };
  const grok = { source: 'grok', date: today, model: 'grok-code-fast-1', total: 56, key, cache: null, output: null, write: 0 };
  const handlers = await fixture([mirror, remote(), second, second, model, earlier, remote(unique),
    remote({ ...unique, total: 999 }, here), remote({ total: 900 }, 'f'.repeat(32)),
    { ...second, sessionHash: 'invalid' }, { ...mirror, deviceId: undefined, totalTokens: 850 }]);
  const before = await readFile(handlers.stateFile, 'utf8');
  const { code, body } = await request(handlers, { rows: [local, grok, unique, local] });
  assert.equal(code, 200);
  assert.equal(body.combined, true);
  assert.equal(body.lastSyncAt, new Date(now).toISOString());
  assert.deepEqual(body.rows.filter(row => !row.device), [grok, unique]);
  const cloud = body.rows.filter(row => row.device === 'cloud');
  assert.deepEqual(cloud.map(row => row.total).sort((a, b) => a - b), [120, 200, 240, 300]);
  assert.deepEqual(cloud.find(row => row.total === 120), {
    date: today, source: 'codex', model: 'gpt-5', total: 120, cache: 40, output: 20, write: 0, reasoning: 4, device: 'cloud',
  });
  for (const secret of [here, other, accountId, 'should not appear', 'fixture-token', mirror.sessionHash, second.sessionHash]) {
    assert.equal(JSON.stringify(body).includes(secret), false);
  }
  assert.equal(await readFile(handlers.stateFile, 'utf8'), before);
  const plan = await buildSyncPushPlan({
    env: handlers.env, accountId, now, readLocalLeagueRows: () => [...body.rows, { ...local, device: 'import' }],
  });
  assert.deepEqual(plan.dailyUsage, [sanitizeDailyUsageRow(unique, accountId, now)]);
});

test('later model names of other computers reach the report, apart from every total', async () => {
  const part = (model, total) => ({ model, total, cache: 0, output: 0, write: 0 });
  const row = (key, total, parts) => ({ date: today, source: 'codex', model: 'other', key: key.repeat(32), total, cache: 0, output: 0, write: 0, parts });
  const named = (key, model, total) => ({ ...remote({ ...row(key, total), model: 'gpt-5' }), model: 'other:' + model });
  // A session of its own, one that is larger there, and one that is larger here.
  const { combined, ...handlers } = await fixture(
    [remote(row('1', 500)), remote(row('2', 900)), remote(row('3', 100))], {
      namedRows: [named('1', 'gpt-6-luna', 400), named('2', 'gpt-6-luna', 300), named('3', 'gpt-6-luna', 100), named('9', 'gpt-6-luna', 7000),
        named('1', 'gpt-9-neptune', 50), { ...named('1', 'x', 5), model: 'gpt-5' }] });
  const own = [row('2', 800, [part('gpt-5.6-terra', 600)]), row('3', 200, [part('gpt-5.6-terra', 200)])];
  const { code, body } = await request({ combined, ...handlers }, { rows: own });
  assert.equal(code, 200);
  const shown = body.rows.map(({ device, total, parts }) => [device, total, parts.map(({ model, total }) => [model, total])]);
  assert.deepEqual(shown, [
    [undefined, 200, [['gpt-5.6-terra', 200]]],
    ['cloud', 500, [['gpt-6-luna', 400]]],
    ['cloud', 900, [['gpt-5.6-terra', 600], ['gpt-6-luna', 300]]],
  ]);
  assert.doesNotMatch(JSON.stringify(body), /neptune/);
  // Counts that an app without names saved here can have them from elsewhere, also
  // where this computer's own reading is as large.
  const saved = await request({ combined, ...handlers }, { rows: [row('1', 500), row('3', 150)] });
  assert.deepEqual(saved.body.rows.map(({ device, total, parts }) => [device, total, parts?.map(({ model, total }) => [model, total])]), [
    [undefined, 500, [['gpt-6-luna', 400]]],
    [undefined, 150, [['gpt-6-luna', 100]]],
    ['cloud', 900, [['gpt-6-luna', 300]]],
  ]);
  // Parts that do not add up or have a made-up name never come back.
  const odd = await request({ combined, ...handlers }, { rows: [row('4', 100, [part('gpt-6-luna', 101), part('acme-private', 1)])] });
  assert.equal(odd.body.rows[0].parts, undefined);
});

test('only linked, enabled, session-backed rows contribute, with no self-upload fallback', async () => {
  const handlers = await fixture([remote(), remote({ total: 999 }, here)]);
  assert.equal((await request(handlers, { rows: [local] })).code, 204);
  const input = { rows: [] };
  const { state, save, combined, desktop, env } = handlers;
  for (const change of [
    { enabled: false }, { accountId: null }, { sessionToken: null }, { deviceId: null },
    { devices: [{ id: here }] }, { expiresAt: now }, { cloudRows: [{ ...remote(), deviceId: undefined }] },
  ]) {
    const original = { ...state };
    Object.assign(state, change);
    await save();
    assert.equal(await combined(input), undefined);
    Object.assign(state, original);
    delete state.expiresAt;
  }
  await save();
  assert.equal((await combined(input)).rows.length, 1);
  assert.equal(await combined({ ...input, sources: ['kimi'] }), undefined);
  env.USAGE_HUB_CODEX_LOG_ESTIMATE = 'off';
  assert.equal(await combined(input), undefined);
  delete env.USAGE_HUB_CODEX_LOG_ESTIMATE;
  env.USAGE_HUB_DISABLE_PROVIDERS = 'codex';
  assert.equal(await combined(input), undefined);
  delete env.USAGE_HUB_DISABLE_PROVIDERS;
  await writeFile(desktop, JSON.stringify({ version: 1, sources: { codex: { mode: 'off' } } }));
  assert.equal(await combined(input), undefined);
  await writeFile(desktop, '{broken');
  assert.equal(await combined(input), undefined);
  await writeFile(desktop, JSON.stringify({ version: 1 }));
  handlers.disable();
  assert.equal(await combined(input), undefined);
});

test('date scope and unknown breakdowns survive the projection without inventing prices', async () => {
  const old = remote({ date: '2025-05-01', total: 500 });
  const previous = remote({ date: '2025-06-01', total: 200, cache: null, output: null });
  const { combined } = await fixture([old, previous]);
  assert.equal(await combined({ rows: [], currentMonth: true }), undefined);
  assert.equal((await combined({ rows: [], all: true })).rows.length, 2);
  const result = await combined({ rows: [] });
  assert.deepEqual(result.rows, [{
    date: '2025-06-01', source: 'codex', model: 'gpt-5', total: 200, cache: null, output: null, write: 0, device: 'cloud',
  }]);
});

test('expired, disabled and interrupted reads leave only local usage on all display paths', async () => {
  const quota = {
    providerId: 'codex', deviceId: other, hourBucket: Math.floor(now / 3_600_000), usedPercent: 55,
    windowId: 'weekly', resetsAt: new Date(now + 86400000).toISOString(),
  };
  const { client, combined, state, save, disable } = await fixture([remote({ total: 600 })], {
    includeQuota: true, cloudQuotaHourly: [quota], expiresAt: now + 1000,
  });
  const read = () => Promise.all([
    client.withRemoteQuotas([], now, {}), client.remoteHistoryPoints([], now, {}),
    combined({ rows: [local] }), client.readMergedLeagueRows([local], { includeQuota: true }),
  ]);
  const [cards, points, board, merged] = await read();
  assert.equal(cards.length, 1);
  assert.equal(points.length, 1);
  assert.equal(board.rows[0].total, 600);
  assert.equal(merged.connected, true);
  assert.equal(merged.summary.totalTokens, 600);
  assert.equal(merged.quotaHourly.length, 1);
  const localOnly = ([cards, points, board, merged]) => {
    assert.deepEqual(cards, []);
    assert.deepEqual(points, []);
    assert.equal(board, undefined);
    assert.equal(merged.connected, false);
    assert.equal(merged.summary.totalTokens, 100);
    assert.deepEqual(merged.devices, []);
    assert.deepEqual(merged.quotaHourly, []);
  };
  state.expiresAt = now;
  await save();
  localOnly(await read());
  state.expiresAt = now + 1000;
  await save();
  const pending = read();
  await client.pause();
  localOnly(await pending);
  await save();
  disable();
  localOnly(await read());
});

test('combined route refuses malformed input and requires same-origin, loopback and cloud permission', async () => {
  const handlers = { combined: () => assert.fail('should not access sync data') };
  for (const body of [
    'bad', {}, { rows: [{}] }, { rows: [{ ...local, device: 'cloud' }] }, { rows: [], sources: ['bad'] },
    { rows: [], all: 1 }, { rows: [local], currentMonth: true }, { rows: [{ ...local, key: 'bad' }] },
  ]) assert.equal((await request(handlers, body)).code, 400);
  for (const [options, status] of [
    [{ method: 'GET' }, 405], [{ address: '192.0.2.1' }, 403], [{ headers: { origin: 'https://example.invalid' } }, 403],
    [{ headers: { 'x-league-local': '' } }, 403], [{ headers: { 'content-type': 'text/plain' } }, 400],
    [{ headers: { 'content-length': '90000000' } }, 400],
  ]) assert.equal((await request(handlers, { rows: [] }, 'combined', options)).code, status);
  await policy('localAndFeeds');
  try {
    assert.equal((await request(handlers, { rows: [] })).code, 403);
  } finally { await policy('cloudSync'); }
});

test('circle poll reuses UTC snapshot only, dedupes Codex and AGY, and ignores submitted display data', async () => {
  let scans = 0;
  const agyKey = 'd'.repeat(32);
  const read = createMonthReader(async (source, env, at, history, { onUsage }) => {
    scans++;
    if (source === 'codex') {
      onUsage('same', now, 'gpt-5', 100);
      onUsage('same', now, 'gpt-5', 20);
      onUsage('same', now - 86400000, 'gpt-5', 200);
    } else if (source === 'antigravity') onUsage('private', now, 'other', 80, agyKey);
    else onUsage('local-only', now, 'other', 50);
    return { version: 1, rows: [], partial: false };
  });
  const handlers = await fixture([
    remote({ key: dailySessionKey('codex', today, 'same'), total: 125 }),
    remote({ date: yesterday, key: dailySessionKey('codex', yesterday, 'same'), total: 150 }),
    remote({ key: agyKey, source: 'antigravity', model: 'other', total: 80 }),
    remote({ source: 'claude', model: 'other', total: 400 }),
    remote({ date: '2025-06-15', total: 5000 }),
  ]);
  handlers.overview = () => read.combinedOverview(handlers.combined, now);
  const poll = () => request(handlers, { rows: [{ ...local, total: 9999 }] }, 'overview');
  assert.equal((await poll()).code, 204);
  await read([{ id: 'codex' }, { id: 'antigravity' }, { id: 'grok' }], {}, handlers.env, now);
  assert.equal(read.overview(now).month, 450);
  const expected = { code: 200, body: { at: now, date: today, today: 655, month: 855, partial: false } };
  assert.deepEqual(await poll(), expected);
  assert.equal((await request(handlers, { rows: [{ ...local, total: 999999 }] })).code, 200);
  assert.deepEqual(await poll(), expected);
  assert.equal(scans, 3);
  assert.equal(await read.combinedOverview(handlers.combined, now + 91000), undefined);
  handlers.disable();
  assert.equal((await poll()).body.month, 450);
  assert.equal(await read.combinedOverview(() => { read.clearOverview(); }, now), undefined);
  assert.equal((await poll()).code, 204);
});

test('the total of all computers opens no log, asks for no reads and says what has no price', async () => {
  let scans = 0;
  const read = createMonthReader(async (source, env, at, history, { onUsage }) => {
    scans++;
    onUsage('same', now, 'gpt-5.4', 1_000_000, undefined, 0, 0);
    return { version: 1, rows: [], partial: false };
  });
  const spend = (date, rest) => remote({ date, key: dailySessionKey('codex', date, rest), model: 'gpt-5.4',
    total: 2_000_000, cache: 0, output: 0 });
  const { combined, env } = await fixture([
    remote({ key: dailySessionKey('codex', today, 'same'), model: 'gpt-5.4', total: 900_000, cache: 0, output: 0 }),
    spend(today, 'elsewhere'), spend(yesterday, 'elsewhere'), spend('2025-06-15', 'elsewhere'),
  ]);
  assert.equal(await read.allDevices(combined, now), undefined, 'the month has not been read yet');
  await read([{ id: 'codex' }], {}, env, now);
  const priced = await read.allDevices(combined, now);
  assert.deepEqual([priced.date, priced.today.totalTokens, priced.month.totalTokens], [today, 3_000_000, 5_000_000]);
  assert.equal(priced.today.unpriced || priced.month.unpriced || priced.partial, false);
  assert.ok(Math.abs(priced.month.costUsd / priced.today.costUsd - 5 / 3) < 1e-9, 'the same model, the same price');

  // A model nobody publishes a price for yesterday: only the month is a lower bound.
  const mixed = await fixture([spend(today, 'elsewhere'),
    remote({ date: yesterday, key: dailySessionKey('codex', yesterday, 'x'), model: 'other', total: 50 })]);
  const partly = await read.allDevices(mixed.combined, now);
  assert.deepEqual([partly.today.unpriced, partly.month.unpriced], [false, true]);
  assert.equal(partly.month.totalTokens, 3_000_050);
  assert.equal(partly.month.costUsd, partly.today.costUsd);

  // Nothing from elsewhere this month is this computer's own total.
  const alone = await fixture([]);
  assert.equal((await read.allDevices(alone.combined, now)).month.totalTokens, 1_000_000);
  assert.equal(await read.allDevices(combined, now + 91_000), undefined, 'an old reading is not shown as the total');
  assert.equal(scans, 1);
  assert.equal(read.requested(now), false, 'the value strip does not keep the logs being read');
});

test('a tool switched off here is in the total of all computers, and nowhere else', async () => {
  const handlers = await fixture([remote({ source: 'kimi', model: 'other', total: 700 })]);
  await writeFile(handlers.desktop, JSON.stringify({ version: 1, sources: { kimi: { mode: 'off' } } }));
  const read = createMonthReader(async (source, env, at, history, { onUsage }) => {
    onUsage('mine', now, 'gpt-5.4', 300, undefined, 0, 0);
    return { version: 1, rows: [], partial: false };
  });
  await read([{ id: 'codex' }], {}, handlers.env, now);
  assert.equal((await read.allDevices(handlers.combined, now)).month.totalTokens, 1000);
  assert.equal((await read.combinedOverview(handlers.combined, now)).month, 300);
  assert.equal(await handlers.combined({ rows: [local] }), undefined);
});

test('the total of all computers is there on the first day of a month and without any log here', async () => {
  // Ten minutes into the new UTC month, nothing used in it yet.
  const start = Date.parse('2025-08-01T00:10Z');
  const read = createMonthReader(async (source, env, at, history, { onUsage }) => {
    onUsage('late', start - 20 * 60_000, 'gpt-5.4', 700, undefined, 0, 0);
    return { version: 1, rows: [], partial: false };
  });
  await read([{ id: 'codex' }], {}, { HOME: home }, start);
  const none = { totalTokens: 0, costUsd: 0, unpriced: false };
  assert.deepEqual(await read.allDevices(async () => {}, start), { date: '2025-08-01', partial: false, today: none, month: none });
  // A circle still gets no score out of it.
  assert.equal(read.overview(start), undefined);

  const { combined } = await fixture([remote({ total: 5000 }), remote({ date: yesterday, total: 40 })]);
  const empty = createMonthReader(() => assert.fail('nothing to scan'));
  await empty([], {}, { HOME: home }, now);
  const elsewhere = await empty.allDevices(combined, now);
  assert.deepEqual([elsewhere.today.totalTokens, elsewhere.month.totalTokens], [5000, 5040]);
  empty.clearOverview();
  assert.equal(await empty.allDevices(combined, now), undefined, 'gone with the permission to read');
});

test('two readers at once both get the total of all computers', async () => {
  const { combined, env } = await fixture([remote({ total: 5000 })]);
  const read = createMonthReader(async (source, env, at, history, { onUsage }) => {
    onUsage('mine', now, 'gpt-5.4', 300, undefined, 0, 0);
    return { version: 1, rows: [], partial: false };
  });
  const first = read([{ id: 'codex' }], {}, env, now);
  await Promise.all([first, read([{ id: 'codex' }], {}, env, now + 1)]);
  for (const at of [now, now + 1]) {
    assert.equal((await read.allDevices(combined, at))?.month.totalTokens, 5300);
    assert.equal((await read.allDevicesSummary(combined, at))?.rolling30d.totalTokens, 5300);
  }
});

test('a reader that is done first gets the total while another one is still reading', async () => {
  const { combined, env } = await fixture([remote({ total: 5000 })]);
  const scans = [];
  const read = createMonthReader((source, env, at, history, { onUsage }) => new Promise(resolve => {
    scans.push(() => { onUsage('mine', now, 'gpt-5.4', 300, undefined, 0, 0); resolve({ version: 1, rows: [], partial: false }); });
  }));
  const later = read([{ id: 'codex' }], {}, env, now + 1);
  while (scans.length < 1) await new Promise(setImmediate);
  // Asked for earlier, but held up by something else first.
  const earlier = read([{ id: 'codex' }], {}, env, now);
  while (scans.length < 2) await new Promise(setImmediate);
  scans[0]();
  await later;
  assert.equal((await read.allDevicesSummary(combined, now + 1))?.rolling30d.totalTokens, 5300);
  scans[1]();
  await earlier;
  assert.equal((await read.allDevicesSummary(combined, now))?.rolling30d.totalTokens, 5300);
  // Nothing of it is left once the permission to read is gone.
  read.clearOverview();
  const stopped = read([{ id: 'codex' }], {}, env, now);
  while (scans.length < 3) await new Promise(setImmediate);
  read.clearOverview();
  scans[2]();
  await stopped;
  assert.equal(await read.allDevicesSummary(combined, now), undefined);
});

test('a completed empty local read can show a remote-only circle score, never a missing desktop configuration', async () => {
  const { combined } = await fixture([remote()]);
  const read = createMonthReader(() => assert.fail('no additional scan'));
  await read([], null, {}, now);
  assert.equal(await read.combinedOverview(combined, now), undefined);
  await read([], {}, {}, now);
  assert.equal(read.overview(now), undefined);
  assert.deepEqual(await read.combinedOverview(combined, now), { at: now, date: today, today: 100, month: 100, partial: false });
});

test('OpenCode billing subsets are reassembled before the cloud comparison', async () => {
  const { combined } = await fixture([
    remote({ source: 'opencode', model: 'other', key: dailySessionKey('opencode', today, 'one'), total: 180 }),
  ]);
  let calls = 0;
  const read = createMonthReader(async (source, env, at, history, { onUsage }) => {
    calls++;
    onUsage('one', now, 'other', 100);
    return { version: 1, rows: [] };
  });
  const cards = [{ id: 'opencode-go', [OPENCODE_GO_TOKENS]: true }];
  for (let i = 0; i < 2; i++) {
    await read(cards, {}, {}, now);
    assert.equal((await read.combinedOverview(combined, now)).month, 200);
  }
  assert.equal(calls, 2);
});

test('allDevicesSummary merges rolling 30d per-provider spend, weekly totals, and cache savings across linked devices', async () => {
  // now = 2025-07-17T18:00Z -> inclusive 30d window is 2025-06-18 .. 2025-07-17.
  const read = createMonthReader(async (source, env, at, history, { onUsage }) => {
    onUsage('shared-codex', now, 'gpt-5.4', 1_000_000, undefined, 500_000, 100_000);
    onUsage('local-june', Date.parse('2025-06-25T12:00:00Z'), 'gpt-5.4', 2_000_000, undefined, 0, 0);
    return { version: 1, rows: [], partial: false };
  });
  const peerRows = [
    // Smaller mirror of today's shared codex session -> must not double-count.
    remote({ date: today, source: 'codex', key: dailySessionKey('codex', today, 'shared-codex'),
      model: 'gpt-5.4', total: 800_000, cache: 400_000, output: 80_000 }),
    // Peer-only Claude usage inside rolling 30d (June 20 + today).
    remote({ date: today, source: 'claude', key: dailySessionKey('claude', today, 'peer-today'),
      model: 'claude-sonnet-4-6', total: 1_000_000, cache: 800_000, output: 100_000 }),
    remote({ date: '2025-06-20', source: 'claude', key: dailySessionKey('claude', '2025-06-20', 'peer-june'),
      model: 'claude-sonnet-4-6', total: 2_000_000, cache: 0, output: 0 }),
    // Peer row older than 30 days (June 17) -> must stay outside rolling 30d window.
    remote({ date: '2025-06-17', source: 'claude', key: dailySessionKey('claude', '2025-06-17', 'peer-old'),
      model: 'claude-sonnet-4-6', total: 9_000_000, cache: 0, output: 0 }),
  ];
  const { combined, env } = await fixture(peerRows);
  await read([{ id: 'codex' }], {}, env, now);
  const summary = await read.allDevicesSummary(combined, now);
  assert.equal(summary.date, '2025-07-17');
  assert.equal(summary.today.totalTokens, 2_000_000);
  assert.equal(summary.weekly.totalTokens, 2_000_000);
  assert.equal(summary.month.totalTokens, 2_000_000);
  assert.equal(summary.rolling30d.windowFrom, '2025-06-18');
  assert.equal(summary.rolling30d.windowTo, '2025-07-17');
  assert.equal(summary.rolling30d.totalTokens, 6_000_000);
  assert.ok(summary.today.netCacheSavingsUsd > 0);
  assert.ok(summary.today.cacheHitRate > 0.7 && summary.today.cacheHitRate < 0.8);
  assert.ok(summary.rolling30d.usageByProviderUsd.codex > 0);
  assert.ok(summary.rolling30d.usageByProviderUsd.claude > 6);
  assert.deepEqual(summary.activeSources, ['claude', 'codex']);
});
