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

test('a week that only one account can have is one plan, whatever the order of the readings', () => {
  assert.equal(remote([sample]).length, 0);
  assert.equal(remote([{ ...sample, usedPercent: 33 }]).length, 0);
  assert.equal(remote([{ ...sample, hourBucket: hour - 3 }]).length, 0);
  assert.equal(remote([...overlap, sample]).length, 0);
  // One source rounds the reset to the minute. Two minutes are another week.
  assert.equal(remote([{ ...sample, resetsAt: '2026-09-27T11:30:00Z' }]).length, 1);
  assert.equal(remote([{ ...sample, resetsAt: '2026-09-27T11:31:00Z' }]).length, 0);
  assert.equal(remote([{ ...sample, resetsAt: '2026-09-27T11:32:17Z' }]).length, 1);
  // A third computer on another account keeps its card.
  const elsewhere = { ...sample, deviceId: third, usedPercent: 32, resetsAt: '2026-09-28T09:12:44Z' };
  assert.deepEqual(remote([...overlap, sample, elsewhere]), remote([elsewhere]));
  // A computer that does not read the plan itself shows who does.
  assert.equal(remote([sample, elsewhere], null).length, 2);
});

test('usage that goes back between two computers belongs to two accounts', () => {
  assert.equal(remote([...overlap, { ...sample, usedPercent: 12 }]).length, 1);
  assert.equal(remote([...overlap, sample], { ...local, windows: [{ ...weekly, usedPercent: 12 }] }).length, 1);
  const remoteAhead = { ...sample, usedPercent: 33, hourBucket: hour - 1 };
  assert.equal(remote([...matchingHour(3, 15), ...matchingHour(2, 17), remoteAhead]).length, 1);
  // The service received 40% ten minutes before this computer read 24%.
  const received = { ...sample, usedPercent: 40, updatedAt: now - 10 * 60_000 };
  assert.equal(remote([received]).length, 1);
  assert.equal(remote([{ ...received, updatedAt: now - 30_000 }]).length, 0, 'the order of two readings this close is unknown');
  // One point is rounding, not another account.
  assert.equal(remote([{ ...received, usedPercent: 25 }]).length, 0);
  // Both fell together: the provider gave quota back.
  assert.equal(remote([...matchingHour(2, 19), ...matchingHour(1, 17), sample]).length, 0);
  // It was given back while the other computer slept.
  assert.equal(remote([...matchingHour(2, 60)]).length, 0);
  assert.equal(remote([{ ...matchingHour(2, 60)[1] }]).length, 1);
});

test('a schedule everybody shares needs three equal readings in a cycle without a contradiction', () => {
  const calendar = '2026-09-28T00:00:00Z';
  const card = { ...local, windows: [{ ...weekly, resetsAt: calendar }] };
  const shown = rows => remote(rows.map(row => ({ ...row, resetsAt: calendar })), card).length;
  for (const rows of [
    [sample], [{ ...sample, usedPercent: 24 }], matchingHour(1, 19), [...overlap, sample],
    [...matchingHour(3, 19), ...matchingHour(2, 19), ...matchingHour(1, 19), sample],
    [...matchingHour(3, 0), ...overlap, sample],
    [...matchingHour(150, 15), ...overlap, sample].map((row, i) => i < 2 ? { ...row, hourBucket: hour - 180 - i } : row),
    [...matchingHour(3, 15), overlap[0], { ...overlap[1], deviceId: third }, ...matchingHour(1, 19), sample],
    [...matchingHour(4, 22), ...matchingHour(3, 15), ...overlap, { ...sample, usedPercent: 12 }],
  ]) assert.ok(shown([...rows]) >= 1, JSON.stringify(rows.map(r => [r.hourBucket - hour, r.usedPercent])));
  assert.equal(shown([...matchingHour(3, 15), ...overlap, sample]), 0);
  // The new week has not started counting. The last one still tells.
  const next = '2026-10-05T00:00:00Z', later = Date.parse(calendar) + 20 * 60_000, h = Math.floor(later / 3_600_000);
  const week = [15, 17, 19].flatMap((usedPercent, i) => [here, other].map(deviceId =>
    ({ ...sample, deviceId, usedPercent, resetsAt: calendar, hourBucket: h - 4 + i })));
  const fresh = [here, other].map(deviceId => ({ ...sample, deviceId, usedPercent: 0, resetsAt: next, hourBucket: h }));
  const idle = { ...local, updatedAt: new Date(later - 3000).toISOString(), windows: [{ ...weekly, usedPercent: 0, resetsAt: next }] };
  assert.equal(remoteQuotaProviders(state([...week, ...fresh]), allowed, later, [idle]).length, 0);
});

test('resets that are missing or too far away, and old or untrusted local cards, are not identity', () => {
  for (const resetsAt of [null, '2026-10-28T00:00:02Z']) {
    const rows = [...overlap, sample].map(row => ({ ...row, resetsAt }));
    assert.equal(remote(rows, { ...local, windows: [{ ...weekly, resetsAt }] }).length, 1);
  }
  const unused = [...overlap, sample].map(row => ({ ...row, usedPercent: 0 }));
  assert.equal(remote(unused, { ...local, windows: [{ ...weekly, usedPercent: 0 }] }).length, 1);
  for (const diff of [{state: 'error'}, {stale: true}, {isStale: true}, {historyOnly: true}, {updatedAt: null},
    {updatedAt: new Date(now + 60_000).toISOString()}, {accountKey: 'extra'}, {accountSlot: 'local'},
    {sourceKind: 'remote_snapshot'}, {sourceKind: 'manual'}, {windows: []}]) {
    assert.equal(remote([...overlap, sample], { ...local, ...diff }).length, 1, JSON.stringify(diff));
  }
  assert.equal(remote([sample, { ...sample, windowId: 'five_hour' }], { ...local,
    windows: [weekly, { ...weekly, id: 'five_hour' }] }).length, 1, 'no session ends in four days');
});

test('either window of a pool can tell, and either can contradict', () => {
  const rows = [
    { ...sample, providerId: 'antigravity', windowId: 'gemini_weekly' },
    { ...sample, providerId: 'antigravity', windowId: 'gemini_5h', usedPercent: 32, resetsAt: '2026-09-23T14:12:13Z' },
    { ...sample, providerId: 'antigravity', windowId: '3p_weekly', resetsAt: null, usedPercent: 0 },
  ];
  const matching = samples => ({ ...local, id: 'antigravity', windows: samples.map(({ windowId, resetsAt, usedPercent }) =>
    ({ id: windowId, resetsAt, usedPercent })) });
  const card = matching(rows);
  assert.equal(remote(rows, card).length, 0);
  const edit = (index, change) => rows.map((row, i) => i === index ? { ...row, ...change } : row);
  // The calendar's week leaves the session, to the second. Fourteen minutes
  // past the hour leave the week.
  const week = edit(0, { resetsAt: '2026-09-28T00:00:00Z' }), session = edit(1, { resetsAt: '2026-09-23T14:12:00Z' });
  for (const edited of [week, session]) assert.equal(remote(edited, matching(edited)).length, 0);
  const both = week.map((row, i) => i === 1 ? session[1] : row);
  assert.equal(remote(both, matching(both)).length, 1);
  for (const change of [{ usedPercent: 92 }, { usedPercent: 11 }, { hourBucket: hour - 1 }]) {
    assert.equal(remote(edit(1, change), card).length, 0, 'read at another minute');
  }
  assert.equal(remote(edit(0, { resetsAt: '2026-09-29T13:30:17Z' }), card).length, 1);
  assert.equal(remote(edit(1, { resetsAt: '2026-09-23T15:40:13Z' }), card).length, 1);
  assert.equal(remote(edit(1, { hourBucket: hour - 1, usedPercent: 40 }), card).length, 1);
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
