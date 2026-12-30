import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { dailySessionKey } from '../collector/league/combined.mjs';
import { createMonthReader } from '../collector/league/month.mjs';
import { scan } from '../collector/league/route.mjs';
import { sanitizeDailyUsageRows } from '../collector/cloud-sync.mjs';
import { OPENCODE_GO_TOKENS } from '../collector/shared.mjs';

const now = Date.parse('2026-08-18T17:00Z');
const date = '2026-08-18';
const minute = 60_000;
const day = 86400000;
const empty = () => ({ version: 1, rows: [] });
const card = { id: 'codex', sourceKind: 'session_logs' };
const one = async (source, env, at, history, { onUsage }) => {
  onUsage('private-session', at, 'other', 120, undefined, 40, 20, 10, 5);
  return empty();
};

test('UTC primary counters equal the existing BurnBoard scan across a local day boundary without a second read', async t => {
  const HOME = await mkdtemp(join(tmpdir(), 'overview-day-'));
  const old = process.env.TZ;
  t.after(async () => {
    await rm(HOME, { recursive: true, force: true });
    if (old === undefined) delete process.env.TZ;
    else process.env.TZ = old;
  });
  process.env.TZ = 'Asia/Shanghai';
  const root = join(HOME, '.kimi-code', 'sessions', 'private-session');
  await mkdir(root, { recursive: true });
  const lines = [now - day, now - 2 * 3600000, now].map(time => JSON.stringify({
    type: 'usage.record', time, model: 'kimi-code/k3.1-pro',
    usage: { inputOther: 100, inputCacheRead: 50, inputCacheCreation: 20, output: 40 },
  }));
  await writeFile(join(root, 'wire.jsonl'), lines.join('\n'));
  const env = { HOME, USAGE_HUB_LEAGUE_RETAIN: '0' };
  const expected = await scan('kimi', env, now);
  let calls = 0;
  const read = createMonthReader((...args) => { calls++; return scan(...args); });
  const result = await read([{ id: 'kimi' }], {}, env, now);
  const rows = read.syncRows({}, env, now);
  assert.deepEqual(rows, expected.rows);
  assert.deepEqual(rows.map(row => [row.date, row.total, row.cache, row.write, row.output]), [
    ['2026-08-17', 210, 50, 20, 40], [date, 420, 100, 40, 80],
  ]);
  assert.deepEqual(result.historyPoints.map(point => point.tokens), [420, 210]);
  assert.equal(read.overview(now).today, 420);
  rows[0].total = 1;
  assert.deepEqual(read.syncRows({}, env, now + minute), expected.rows);
  assert.equal(calls, 1);
  assert.doesNotMatch(JSON.stringify(rows), /private-session|wire.jsonl|overview-day/);
});

test('a mirrored Codex rollout has identical upload identity and split in overview, retained and archived scans', async t => {
  const HOME = await mkdtemp(join(tmpdir(), 'overview-rollout-'));
  t.after(() => rm(HOME, { recursive: true, force: true }));
  const env = { HOME, CODEX_HOME: join(HOME, 'primary') };
  const usage = n => ({ total_tokens: n * 120, input_tokens: n * 100, cached_input_tokens: n * 70,
    output_tokens: n * 20, reasoning_output_tokens: n * 10 });
  const lines = [1, 2, 2, 3].map((n, i) => JSON.stringify({
    timestamp: new Date(now - (i === 0 ? day : 0)).toISOString(), type: 'event_msg',
    payload: { type: 'token_count', info: { total_token_usage: usage(n), last_token_usage: usage(1) } },
  })).join('\n');
  for (const sub of ['sessions', 'archived_sessions']) {
    const root = join(env.CODEX_HOME, sub);
    await mkdir(root, { recursive: true });
    await writeFile(join(root, 'rollout-00000000-1111-4222-8333-000000000000.jsonl'), lines);
  }
  const read = createMonthReader(scan);
  await read([card], {}, env, now);
  const fromOverview = read.syncRows({}, env, now);
  const { rows } = await scan('codex', env, now, true, { retainedBoard: true });
  const wire = data => sanitizeDailyUsageRows(data, 'fixture', now);
  assert.deepEqual(wire(fromOverview), wire(rows));
  assert.deepEqual(wire([...fromOverview, ...rows]), wire(rows));
  assert.deepEqual(wire(fromOverview).map(r => [r.totalTokens, r.cachedTokens, r.outputTokens, r.reasoningTokens]),
    [[120, 70, 20, 10], [240, 140, 40, 20]]);
});

test('only the primary contributes, even when an extra profile wins the local mirror and a report is partial', async () => {
  const desktop = { sources: {
    claude: { accounts: [{ key: 'work', values: { CLAUDE_CONFIG_DIR: '/synthetic/extra' }, publish: true }] },
  } };
  const read = createMonthReader(async (source, env, at, history, { onUsage }) => {
    onUsage('same', at, 'other', 100, undefined, 40, 20, 0, 10);
    if (env.CLAUDE_CONFIG_DIR) onUsage('same', at, 'other', 200);
    if (source === 'kimi') throw Error('partial scan failed');
    return { ...empty(), partial: true };
  });
  await read([{ id: 'claude--work' }, { id: 'claude' }, { id: 'kimi' }, { id: 'grok' }], desktop, {}, now);
  assert.deepEqual(read.overview(now), { date, today: 400, month: 400, partial: true, at: now });
  assert.deepEqual(read.syncRows(desktop, {}, now), [{
    date, source: 'claude', key: dailySessionKey('claude', date, 'same'), model: 'other',
    total: 100, cache: 40, output: 20, write: 0, reasoning: 10,
  }]);
  const combined = await read.combinedOverview(async ({ rows }) => ({ rows: [
    ...rows, { date, total: 500, device: 'cloud' },
  ] }), now);
  assert.equal(combined.month, 900);
  assert.equal(read.syncRows(desktop, {}, now)[0].total, 100);
});

test('UTC AGY keys stay intact and unknown splits and future turns do not become charges', async () => {
  const key = 'f'.repeat(32);
  const read = createMonthReader(async (source, env, at, history, { onUsage }) => {
    onUsage('digest', at, 'other', 100, key, 15, 25, 5, 10);
    onUsage('digest', at, 'other', 100, key, 10, 20, 10, 12);
    onUsage('no-output', at, 'other', 100, undefined, 25, 15, 10, 5);
    onUsage('no-output', at, 'other', 50, undefined, null, null);
    onUsage('over', at, 'other', 20, undefined, 15, 15, 0, 5);
    onUsage('future', at + 1000, 'other', 500);
    onUsage('empty', at, 'other', 0);
    return empty();
  });
  await read([{ id: 'antigravity', sourceKind: 'cli' }], {}, {}, now);
  const [known, unknown, over] = read.syncRows({}, {}, now);
  assert.deepEqual(known, { date, source: 'antigravity', key, model: 'other', total: 200,
    cache: 25, output: 45, write: 15, reasoning: 22 });
  for (const row of [unknown, over]) {
    assert.equal(row.cache, null);
    assert.equal(row.output, null);
    assert.equal(row.reasoning, undefined);
  }
  assert.equal(read.overview(now).month, 370);
});

test('OpenCode Go payment subsets recombine at the session boundary without mutating cached counters', async () => {
  const read = createMonthReader(async (source, env, at, history, { onUsage, only }) => {
    const paid = only({ providerHint: 'opencode-go' });
    onUsage('shared', at, 'other', paid ? 100 : 200, undefined, 10, 20, 5, 10);
    return empty();
  });
  const cards = [{ id: 'opencode-go', [OPENCODE_GO_TOKENS]: true }, { id: 'opencode-local' }];
  for (const time of [now, now + minute]) {
    await read(cards, {}, {}, time);
    assert.deepEqual(read.syncRows({}, {}, time), [{
      date, source: 'opencode', key: dailySessionKey('opencode', date, 'shared'), model: 'other',
      total: 300, cache: 20, output: 40, write: 10, reasoning: 20,
    }]);
    assert.equal(read.overview(time).month, 300);
  }
});

test('extra, split, hosted, remote, imported and unsupported sources never enter the upload snapshot', async () => {
  const read = createMonthReader(one);
  for (const patch of [
    { id: 'codex--local' }, { accountSlot: 'remote' }, { accountKey: 'work', accountPublish: true }, { accountNumber: 2 },
    { sourceKind: 'manual' }, { sourceKind: 'remote_snapshot' }, { sourceKind: 'hosted' }, { deviceId: 'other' },
    { device: 'cloud' }, { device: 'import' }, { imported: true }, { id: 'grok' }, { id: 'mcode' }, { id: 'zcode' },
  ]) {
    await read([{ ...card, ...patch }], {}, { USAGE_HUB_CODEX_DISCOVER_PROFILES: 'off' }, now);
    assert.deepEqual(read.syncRows({}, {}, now), [], JSON.stringify(patch));
  }
  const split = { sources: { codex: { separateAccounts: true } } };
  await read([card], split, {}, now);
  assert.deepEqual(read.syncRows({}, {}, now), []);
  await read([card], {}, {}, now);
  assert.equal(read.syncRows({}, {}, now).length, 1);
  assert.deepEqual(read.syncRows(split, {}, now), []);
});

test('freshness follows the original scan, source settings and profile, including pending invalidations', async () => {
  const read = createMonthReader(one);
  const env = { HOME: '/synthetic/first', CODEX_HOME: '/synthetic/primary' };
  assert.deepEqual(read.syncRows({}, env, now), []);
  await read([card], {}, env, now);
  await read([card], {}, env, now + 4 * minute);
  assert.equal(read.syncRows({}, env, now + 4 * minute).length, 1);
  assert.equal(read.requested(now + 4 * minute), false);
  assert.deepEqual(read.syncRows(null, env, now + 4 * minute), []);
  for (const patch of [
    { HOME: '/synthetic/new' }, { CODEX_HOME: '/synthetic/new' }, { USAGE_HUB_PROVIDERS: 'kimi' },
    { USAGE_HUB_CODEX_LOG_ESTIMATE: 'no' }, { USAGE_HUB_DISABLE_PROVIDERS: 'codex' },
  ]) assert.deepEqual(read.syncRows({}, { ...env, ...patch }, now + 4 * minute), []);
  for (const codex of [{ mode: 'off' }, { mode: 'on', values: { CODEX_HOME: '/synthetic/new' } }]) {
    assert.deepEqual(read.syncRows({ sources: { codex } }, env, now + 4 * minute), []);
  }
  assert.deepEqual(read.syncRows({}, env, now + 5 * minute), []);
  assert.deepEqual(read.syncRows({}, env, now - 1), []);
  const pending = read([card], {}, env, now + 6 * minute);
  read.clearOverview();
  await pending;
  assert.deepEqual(read.syncRows({}, env, now + 6 * minute), []);
});

test('month rollover keeps only the last observed UTC day for one sync interval and the same profile', async () => {
  const midnight = Date.parse('2026-09-01T00:00Z');
  const read = createMonthReader(async (source, env, at, history, { onUsage }) => {
    onUsage('earlier', at - day, 'other', 900);
    onUsage('latest', at, 'other', 120);
    return empty();
  });
  const dates = time => read.syncRows({}, {}, time).map(row => row.date);
  await read([card], {}, {}, midnight - minute);
  assert.deepEqual(dates(midnight + minute), ['2026-08-31']);
  for (const time of [midnight + minute, midnight + 14 * minute]) {
    await read([card], {}, {}, time);
    assert.deepEqual(dates(time), ['2026-08-31', '2026-09-01']);
    assert.deepEqual(read.syncRows({}, { CODEX_HOME: '/synthetic/new' }, time), []);
    assert.equal(read.overview(time).month, 120);
  }
  await read([card], {}, {}, midnight + 21 * minute);
  assert.deepEqual(dates(midnight + 21 * minute), ['2026-09-01']);
  read.clearOverview();
  assert.deepEqual(dates(midnight + 21 * minute), []);
});
