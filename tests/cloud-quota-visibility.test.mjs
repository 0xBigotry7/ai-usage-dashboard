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
const matchingHour = (hoursAgo, usedPercent) => [here, other].map(deviceId =>
  ({ ...sample, deviceId, hourBucket: hour - hoursAgo, usedPercent }));
const overlap = [...matchingHour(2, 17), ...matchingHour(1, 19)];
function state(cloudQuotaHourly) {
  return { enabled: true, includeQuota: true, sessionToken: 'fixture', accountId: 'fixture-account',
    deviceId: here, devices: [here, other, third].map(id => ({ id, label: 'Laptop' })), cloudQuotaHourly };
}
const remote = (samples, card = local) => remoteQuotaProviders(state(samples), allowed, now, card ? [card] : []);

test('two matching weekly progress readings still identify the replica when the latest hour lags', () => {
  const rows = [...overlap, sample, { ...sample, deviceId: third, usedPercent: 32 }];
  assert.deepEqual(remote(rows), remote([rows.at(-1)]));
  assert.equal(remote(rows, null).length, 2);
  const current = { ...sample, usedPercent: 24 };
  assert.equal(remote([...matchingHour(1, 19), current]).length, 0);
  assert.equal(remote([...overlap, { ...sample, resetsAt: '2026-09-27T11:30:18Z' }]).length, 1);
});

test('one weekly coincidence, repeated plateaus and samples outside this cycle keep both cards', () => {
  assert.equal(remote([sample]).length, 1);
  assert.equal(remote([{ ...sample, usedPercent: 24 }]).length, 1);
  assert.equal(remote([{ ...sample, usedPercent: 24, hourBucket: hour - 1 }]).length, 1);
  for (const rows of [
    matchingHour(1, 19), [...matchingHour(2, 19), ...matchingHour(1, 19)],
    [...matchingHour(2, 0), ...matchingHour(1, 19)],
    [...matchingHour(150, 17), ...matchingHour(1, 19)],
    [overlap[0], { ...overlap[1], hourBucket: hour - 3 }, ...matchingHour(1, 19)],
    [overlap[0], { ...overlap[1], deviceId: third }, ...matchingHour(1, 19)],
  ]) {
    assert.ok(remote([...rows, sample]).some(card => card.id === remote([sample])[0].id));
  }
});

test('a drop across hours on either device contradicts a shared cycle even after two matches', () => {
  assert.equal(remote([...overlap, { ...sample, usedPercent: 12 }]).length, 1);
  assert.equal(remote([...overlap, sample], { ...local, windows: [{ ...weekly, usedPercent: 12 }] }).length, 1);
  // Both devices progress individually, but one has overtaken the other by a full hour.
  const remoteAhead = { ...sample, usedPercent: 33, hourBucket: hour - 1 };
  assert.equal(remote([...matchingHour(3, 15), ...matchingHour(2, 17), remoteAhead]).length, 1);
  assert.equal(remote([...matchingHour(2, 19), ...matchingHour(1, 17), sample]).length, 1);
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

test('dual windows require precise resets and matching current non-extreme counts in the same pool', () => {
  const rows = [
    { ...sample, providerId: 'antigravity', windowId: 'gemini_weekly' },
    { ...sample, providerId: 'antigravity', windowId: 'gemini_5h', usedPercent: 32, resetsAt: '2026-09-23T14:12:13Z' },
    { ...sample, providerId: 'antigravity', windowId: '3p_weekly', resetsAt: null, usedPercent: 0 },
  ];
  const matching = samples => ({ ...local, id: 'antigravity', windows: samples.map(({ windowId, resetsAt, usedPercent }) =>
    ({ id: windowId, resetsAt, usedPercent })) });
  const card = matching(rows);
  assert.equal(remote(rows, card).length, 0);
  for (const index of [0, 1]) {
    for (const change of [
      { usedPercent: 0 }, { usedPercent: 100 }, { resetsAt: rows[index].resetsAt.replace(/:\d\dZ$/, ':00Z') },
    ]) {
      const edited = rows.map((row, i) => i === index ? { ...row, ...change } : row);
      assert.equal(remote(edited, matching(edited)).length, 1);
    }
    for (const change of [{ usedPercent: 92 }, { hourBucket: hour - 1 }]) {
      const edited = rows.map((row, i) => i === index ? { ...row, ...change } : row);
      assert.equal(remote(edited, card).length, 1);
    }
  }
  const rolledBack = { ...rows[1], hourBucket: hour - 1, usedPercent: 40 };
  assert.equal(remote([...rows, rolledBack], card).length, 1);
  const weeklyHistory = overlap.map(row => ({ ...row, providerId: 'antigravity', windowId: 'gemini_weekly' }));
  const conflictingShort = { ...rows[1], usedPercent: 15 };
  assert.equal(remote([...weeklyHistory, rows[0], conflictingShort], card).length, 1);
  const ambiguous = [...rows, { ...rows[1], windowId: 'gemini_five_hour' }];
  assert.equal(remote(ambiguous, matching(ambiguous)).length, 1);
  const scheduled = rows.map((row, i) => i === 2 ? row :
    { ...row, resetsAt: i ? '2026-09-23T14:30:00Z' : '2026-09-27T11:00:00Z' });
  assert.equal(remote(scheduled, matching(scheduled)).length, 1);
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
