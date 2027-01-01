import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildSyncPushPlan, createCloudSyncClient, remoteQuotaProviders } from '../collector/cloud-sync.mjs';
import { HistoryStore } from '../collector/history.mjs';

const now = Date.parse('2026-10-02T00:15:00Z');
const hour = Math.floor(now / 3_600_000);
const here = 'a'.repeat(32), other = 'b'.repeat(32), third = 'c'.repeat(32);
const lastSyncAt = new Date(now - 1000).toISOString();
const quota = {
  providerId: 'claude', windowId: 'weekly', hourBucket: hour, deviceId: other, usedPercent: 42,
  resetsAt: new Date(now + 24 * 3_600_000).toISOString(),
};
const daily = {
  deviceId: other, utcDate: '2026-10-02', source: 'claude', model: 'claude-sonnet-4',
  sessionHash: 'd'.repeat(32), totalTokens: 1_000_000, inputTokens: 400_000,
  cachedTokens: 300_000, cacheWriteTokens: 100_000, outputTokens: 200_000, reasoningTokens: 50_000,
};
const state = {
  version: 1, enabled: true, sessionToken: 'fixture', includeQuota: true, deviceId: here, accountId: 'fixture',
  lastSyncAt, devices: [here, other, third].map(id => ({id, label: 'Desktop'})),
  cloudQuotaHourly: [quota], cloudRows: [daily],
};
const project = cloudRows => remoteQuotaProviders({ ...state, cloudRows }, new Set(['claude']), now)[0];

async function clientFixture(t, overrides = {}) {
  const HOME = await mkdtemp(join(tmpdir(), 'synced-card-'));
  t.after(() => rm(HOME, {recursive: true, force: true}));
  const stateFile = join(HOME, 'cloud-sync.json');
  const save = patch => writeFile(stateFile, JSON.stringify({ ...state, ...patch }));
  await save({});
  const client = createCloudSyncClient({ env: { HOME }, stateFile, now: () => now,
    fetchImpl: () => assert.fail('display must not use a network request'), ...overrides });
  return { client, save, stateFile, HOME };
}

test('remote card prices only the winning device and source, with UTC dates and inclusive model counters', () => {
  const card = project([
    { ...daily, totalTokens: 10, deviceId: here }, daily, daily,
    { ...daily, sessionHash: 'a'.repeat(32), deviceId: here },
    { ...daily, sessionHash: 'b'.repeat(32), deviceId: third },
    { ...daily, source: 'antigravity' }, { ...daily, utcDate: '2026-10-01' },
    { ...daily, utcDate: '2026-09-26' }, { ...daily, utcDate: '2026-09-25' },
    { ...daily, utcDate: '2026-10-03' },
  ]);
  assert.deepEqual(card.tokenEstimates.map(e => [e.basis, e.periodId, e.totalTokens]),
    [['synced_logs', 'today', 1_000_000], ['synced_logs', 'rolling_7d', 3_000_000]]);
  assert.equal(card.tokenUsage, card.tokenEstimates[0]);
  assert.deepEqual(card.tokenUsage.models[0], {
    id: daily.model, label: daily.model, estimatedTokens: 1_000_000, inputTokens: 800_000,
    cachedInputTokens: 300_000, cacheWriteTokens: 100_000, outputTokens: 200_000, reasoningOutputTokens: 50_000,
    // Or the web dashboard would call them a separate quota.
    countedInTotal: true,
  });
  assert.equal(card.syncedCost.asOf, lastSyncAt);
  assert.equal(card.syncedCost.latestUsageDate, '2026-10-02');
  assert.equal(card.syncedCost.partial, false);
  assert.equal(card.syncedCost.monthlyPartial, false);
  for (const [field, days] of [['todayUsd', 1], ['weeklyUsd', 3], ['monthlyUsageUsd', 2]]) {
    assert.ok(Math.abs(card.syncedCost[field] - days * (3 * .4 + .3 * .3 + 3.75 * .1 + 15 * .2)) < 1e-8);
  }
  assert.equal(card.syncedCost.monthlyPaidUsd, undefined);
  for (const key of [here, other, third, daily.sessionHash]) assert.ok(!JSON.stringify(card).includes(key));
});

test('a later model name of another computer gives its tokens a value, and none a second time', () => {
  const unnamed = { ...daily, model: 'other' };
  const named = { ...daily, model: 'other:claude-mythos-5', totalTokens: 600_000, inputTokens: 300_000, cachedTokens: 200_000,
    cacheWriteTokens: 0, outputTokens: 100_000, reasoningTokens: 0 };
  const card = namedRows => remoteQuotaProviders({ ...state, cloudRows: [unnamed], namedRows }, new Set(['claude']), now)[0];
  const models = ({ tokenUsage }) => tokenUsage.models.map(model => [model.id, model.estimatedTokens, model.inputTokens, model.outputTokens]);
  for (const none of [undefined, null, [], [{ ...named, sessionHash: 'e'.repeat(32) }], [{ ...named, model: 'other:gpt-9-neptune' }]]) {
    assert.deepEqual(models(card(none)), [['other', 1_000_000, 800_000, 200_000]]);
    assert.equal(card(none).syncedCost.todayUsd, undefined);
  }
  const split = card([named]);
  assert.equal(split.tokenUsage.totalTokens, 1_000_000);
  assert.deepEqual(models(split), [['claude-mythos-5', 600_000, 500_000, 100_000], ['other', 400_000, 300_000, 100_000]]);
  // 10, 1 and 50 dollars for a million. The rest still has no price.
  assert.ok(Math.abs(split.syncedCost.todayUsd - (3 + .2 + 5)) < 1e-9);
  assert.equal(split.syncedCost.partial, true);
});

test('missing model rates and incomplete input splits keep token totals, never invent a cost', () => {
  for (const absent of [{deviceId: undefined}, {deviceId: 'broken'}, {sessionHash: undefined}, {deviceId: here}]) {
    const card = project([{ ...daily, ...absent }]);
    assert.equal(card.tokenUsage, null);
    assert.equal(card.syncedCost, undefined);
  }
  const unknown = { ...daily, inputTokens: 0, sessionHash: 'e'.repeat(32) };
  const omitted = project([{ ...daily, inputTokens: undefined }]);
  assert.equal(omitted.tokenUsage.inputTokens, undefined);
  assert.equal(omitted.syncedCost.todayUsd, undefined);
  const card = project([unknown, { ...daily, model: 'internal-alias' }]);
  assert.equal(card.tokenUsage.totalTokens, 2_000_000);
  assert.equal(card.tokenUsage.inputTokens, undefined);
  assert.ok(!JSON.stringify(card).includes('internal-alias'));
  assert.equal(card.syncedCost.partial, true);
  assert.equal(card.syncedCost.monthlyPartial, true);
  for (const field of ['todayUsd', 'weeklyUsd', 'monthlyUsageUsd']) assert.equal(card.syncedCost[field], undefined);
  const mixed = project([daily, { ...unknown, utcDate: '2026-09-29' }]);
  assert.equal(mixed.syncedCost.partial, true);
  assert.equal(mixed.syncedCost.monthlyPartial, false);
  assert.equal(mixed.syncedCost.todayUsd, mixed.syncedCost.weeklyUsd);
  const monthOnly = remoteQuotaProviders({ ...state, cloudRows: [daily], cloudQuotaHourly: [
    { ...quota, hourBucket: hour + 240, resetsAt: null },
  ] }, new Set(['claude']), now + 240 * 3_600_000)[0];
  assert.equal(monthOnly.tokenUsage, null);
  assert.ok(monthOnly.syncedCost.monthlyUsageUsd > 0);
  assert.equal(monthOnly.syncedCost.weeklyUsd, undefined);
});

test('only pull keeps device provenance, it never enters a subsequent upload or identity-free League rows', async t => {
  const sent = [];
  const { client, stateFile, HOME } = await clientFixture(t, { fetchImpl: async (url, init) => {
    if (url.endsWith('/push')) {
      sent.push(JSON.parse(init.body));
      return Response.json({ok: true});
    }
    assert.ok(url.includes('/pull?'));
    return Response.json({ok: true, mergedRows: [{ ...daily, path: 'secret-path' }], devices: state.devices,
      quotaHourly: [quota] });
  } });
  await client.sync({ readLocalLeagueRows: () => [], readLocalQuotaHourly: () => [] });
  const saved = JSON.parse(await readFile(stateFile, 'utf8'));
  assert.deepEqual(saved.cloudRows, [daily]);
  const plan = await buildSyncPushPlan({ env: { HOME }, accountId: state.accountId, now,
    readLocalLeagueRows: () => saved.cloudRows, readLocalQuotaHourly: () => saved.cloudQuotaHourly, includeQuota: true });
  assert.deepEqual(plan.dailyUsage, []);
  assert.deepEqual(plan.quotaHourly, []);
  assert.deepEqual(sent[0].dailyUsage, []);
  assert.ok((await client.withRemoteQuotas([], now, {}))[0].tokenUsage);
  assert.equal((await client.readMergedLeagueRows([])).rows[0].deviceId, undefined);
});

test('remote history follows visibility and range, includes prior cycles, and never enters local SQLite', async t => {
  let enabled = true;
  const { client, save, stateFile } = await clientFixture(t, { canUseCloud: () => enabled });
  const history = new HistoryStore(':memory:');
  t.after(() => history.close());
  const before = n => new Date((hour - n) * 3_600_000).toISOString();
  const cloudQuotaHourly = [
    { ...quota, hourBucket: hour - 72, resetsAt: before(24), usedPercent: 81 },
    { ...quota, hourBucket: hour - 25, resetsAt: before(27) },
    { ...quota, hourBucket: hour - 3, usedPercent: 0 }, quota,
    { ...quota, deviceId: here }, { ...quota, deviceId: 'e'.repeat(32) },
    { ...quota, hourBucket: hour + 1 }, { ...quota, hourBucket: hour - 32 * 24 },
  ];
  await save({ cloudQuotaHourly });
  const original = await readFile(stateFile, 'utf8');
  const [card] = await client.withRemoteQuotas([], now, {});
  const displayPoints = await client.remoteHistoryPoints([], now, {});
  assert.deepEqual(displayPoints, [[72, 81], [3, 0], [0, 42]].map(([n, usedPercent]) => ({
    providerId: card.id, windowId: 'weekly', capturedAt: before(n), usedPercent,
  })));
  history.save([{ id: 'local', state: 'ready', windows: [{ id: 'weekly', usedPercent: 2 }] }], new Date(now));
  assert.equal(history.queryHistory({ now, displayPoints }).points.length, 4);
  assert.deepEqual(history.queryHistory({ now, displayPoints, hours: 24, provider: card.id }).points, displayPoints.slice(1));
  assert.deepEqual(history.queryHistory({ now, displayPoints, since: before(1), provider: card.id }).points, displayPoints.slice(2));
  assert.deepEqual(history.queryHistory({ now, displayPoints, since: before(-1) }).points, []);
  assert.deepEqual(history.queryHistory({ now, provider: card.id }).points, []);
  assert.equal(await readFile(stateFile, 'utf8'), original);
  const assertHidden = async (desktop = {}) => {
    assert.deepEqual(await client.remoteHistoryPoints([], now, desktop), []);
    assert.deepEqual(await client.withRemoteQuotas([], now, desktop), []);
  };
  await assertHidden({ sources: { claude: {mode: 'off'} } });
  enabled = false;
  await assertHidden();
  enabled = true;
  for (const patch of [{enabled: false}, {sessionToken: null}, {includeQuota: false}, {devices: []}]) {
    await save(patch);
    await assertHidden();
  }
});
