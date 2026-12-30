import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createCloudSyncClient, remoteQuotaProviders } from '../collector/cloud-sync.mjs';

const now = Date.parse('2026-09-23T12:42:00Z');
const hour = Math.floor(now / 3_600_000);
const here = 'a'.repeat(32), other = 'b'.repeat(32), third = 'c'.repeat(32);
const reset = '2026-09-27T11:30:17Z';
const allowed = new Set(['codex', 'antigravity']);
const weekly = { id: 'weekly', usedPercent: 24, resetsAt: reset };
const local = {
  id: 'codex', state: 'ready', sourceKind: 'session_logs', windows: [weekly],
  updatedAt: new Date(now - 3000).toISOString(),
};
const sample = {
  providerId: 'codex', deviceId: other, hourBucket: hour,
  windowId: 'weekly', usedPercent: 21, resetsAt: reset,
};
const overlap = [
  { ...sample, deviceId: here, hourBucket: hour - 1, usedPercent: 19 },
  { ...sample, hourBucket: hour - 1, usedPercent: 19 },
];
function state(cloudQuotaHourly) {
  return { enabled: true, includeQuota: true, sessionToken: 'fixture', accountId: 'fixture-account',
    deviceId: here, devices: [here, other, third].map(id => ({ id, label: 'Laptop' })), cloudQuotaHourly };
}
const remote = (samples, card = local) => remoteQuotaProviders(state(samples), allowed, now, card ? [card] : []);

test('an overlapping weekly sample hides just the matching replica even after a later usage change', () => {
  const rows = [...overlap, sample, { ...sample, deviceId: third, usedPercent: 32 }];
  assert.deepEqual(remote(rows), remote([rows.at(-1)]));
  assert.equal(remote(rows, null).length, 2);
  assert.equal(remote([sample]).length, 1);
  assert.equal(remote([{ ...sample, usedPercent: 24 }]).length, 0);
  assert.equal(remote([{ ...sample, usedPercent: 24, hourBucket: hour - 1 }]).length, 1);
  assert.equal(remote([overlap[0], { ...overlap[1], hourBucket: hour - 2 }, sample]).length, 1);
  assert.equal(remote([...overlap.map(row => ({ ...row, hourBucket: hour - 150 })), sample]).length, 1);
  assert.equal(remote([...overlap, { ...sample, resetsAt: '2026-09-27T11:30:18Z' }]).length, 1);
});

test('shared calendar boundaries, default percentages and old or untrusted local readings are not identity', () => {
  for (const resetsAt of [null, '2026-09-28T00:00:00Z', '2026-09-27T11:30:00Z', '2026-10-28T00:00:02Z']) {
    const rows = [...overlap, sample].map(row => ({ ...row, resetsAt }));
    assert.equal(remote(rows, { ...local, windows: [{ ...weekly, resetsAt }] }).length, 1);
  }
  for (const usedPercent of [0, 100]) {
    const rows = [...overlap, sample].map(row => ({ ...row, usedPercent }));
    assert.equal(remote(rows, { ...local, windows: [{ ...weekly, usedPercent }] }).length, 1);
  }
  for (const diff of [{state: 'error'}, {stale: true}, {historyOnly: true}, {updatedAt: null},
    {updatedAt: '2026-09-23T11:59:59Z'}, {accountKey: 'extra'}, {accountSlot: 'local'},
    {sourceKind: 'remote_snapshot'}, {sourceKind: 'manual'}, {windows: []}]) {
    assert.equal(remote([...overlap, sample], { ...local, ...diff }).length, 1);
  }
  for (const extra of [{windowId: 'five_hour'}, {windowId: 'balance', remainingValue: 5, unit: 'USD'}]) {
    assert.equal(remote([...overlap, sample, { ...sample, ...extra }]).length, 1);
  }
});

test('matching independent active periods in one pool suffice, but different AGY subscriptions stay separate', () => {
  const rows = [
    { ...sample, providerId: 'antigravity', windowId: 'gemini_weekly' },
    { ...sample, providerId: 'antigravity', windowId: 'gemini_5h', resetsAt: '2026-09-23T14:12:13Z' },
    { ...sample, providerId: 'antigravity', windowId: '3p_weekly', resetsAt: null, usedPercent: 0 },
  ];
  const card = { ...local, id: 'antigravity', windows: rows.map(({ windowId, resetsAt, usedPercent }) =>
    ({ id: windowId, resetsAt, usedPercent: usedPercent ? 32 : 0 })) };
  assert.equal(remote(rows, card).length, 0);
  const different = [{ ...rows[0], resetsAt: '2026-09-29T13:30:17Z' }, ...rows.slice(1)];
  assert.equal(remote(different, card).length, 1);
  const mixed = [rows[0], { ...rows[1], windowId: '3p_5h' }, rows[2]];
  assert.equal(remote(mixed, { ...card, windows: card.windows.map((w, i) => ({ ...w, id: mixed[i].windowId })) }).length, 1);
});

test('card projection keeps original readings and cloud history intact and respects split accounts', async t => {
  const HOME = await mkdtemp(join(tmpdir(), 'cloud-visibility-'));
  t.after(() => rm(HOME, {recursive: true, force: true}));
  const stateFile = join(HOME, 'cloud-sync.json');
  const saved = JSON.stringify(state([...overlap, sample]));
  await writeFile(stateFile, saved);
  const client = createCloudSyncClient({ env: { HOME }, stateFile, now: () => now });
  const before = structuredClone(local);
  assert.deepEqual(await client.withRemoteQuotas([local], now, {}), [before]);
  const both = await client.withRemoteQuotas([local], now, { sources: { codex: { separateAccounts: true } } });
  assert.equal(both.length, 2);
  assert.equal(both[1].sourceKind, 'remote_snapshot');
  assert.equal(await readFile(stateFile, 'utf8'), saved);
});
