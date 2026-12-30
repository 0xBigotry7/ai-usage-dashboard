import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { boardPeriods, rangeFor, weeklyPages } from '../collector/league/atlas/atlas.mjs';

const week = date => rangeFor('week', Date.parse(date));
const sample = n => ({
  sortBy: 'tokens', period: 'custom',
  pagination: { limit: 100, page: n, totalUsers: 207, totalPages: 3 },
  users: [{ username: 'Nova', totalTokens: 48 }, { username: 'Sol', totalTokens: 40 }],
});

test('Leaderboards offer the three snapshot dates and a Monday-to-date UTC week', async () => {
  assert.deepEqual(boardPeriods, ['today', 'week', 'month', 'previous']);
  const requests = [];
  const get = weeklyPages((range, n) => { requests.push([range, n]); return sample(n); }, () => {});
  for (const date of ['2027-01-03T23:59Z','2027-01-04T00:00Z','2027-01-05T00:00Z']) get(week(date), 1);
  await settle();
  assert.deepEqual(requests, [
    ['2026-12-28_2027-01-03', 1],
    ['2027-01-04_2027-01-04', 1],
    ['2027-01-04_2027-01-05', 1],
  ]);
});

test('Weekly requests survive redraws and only the active page can redraw the view', async () => {
  let now = 0, renders = 0;
  const pending = [];
  const get = weeklyPages(() => {
    const task = Promise.withResolvers();
    pending.push(task);
    return task.promise;
  }, () => { renders++; }, () => now);
  const range = week('2026-10-11');
  const first = get(range, 1);
  get(null);
  assert.equal(get(range, 1), first);
  const second = get(range, 2);
  await settle();
  assert.equal(pending.length, 2);
  pending[1].resolve(sample(2));
  await settle();
  assert.equal(renders, 1);
  assert.equal(second.result.pagination.page, 2);
  pending[0].resolve(sample(1));
  await settle();
  assert.equal(renders, 1);
  assert.equal(get(range, 1), first);
  now += 61_000;
  const retry = get(range, 1);
  assert.equal(retry.loading, true);
  assert.equal(retry.result, first.result);
  get(null); // A profile or another range is active.
  await settle();
  pending[2].reject(Error('offline'));
  await settle();
  assert.equal(renders, 1);
  assert.equal(retry.failed, true);
  assert.equal(retry.result, first.result);
});

test('A mismatched or invalid page is never ranked, and explicit retry works', async () => {
  for (const bad of [sample(2), { ...sample(1), period: 'all' },
    { ...sample(1), users: sample(1).users.reverse() },
    { ...sample(1), users: [{ username: '../bad', totalTokens: 10 }] }]) {
    let reads = 0;
    const get = weeklyPages(() => ++reads === 1 ? bad : sample(1), () => {});
    const range = week('2026-09-30');
    const state = get(range, 1);
    await settle();
    assert.equal(state.failed, true);
    assert.equal(state.result, undefined);
    assert.equal(get(range, 1), state);
    const retried = get(range, 1, true);
    await settle();
    assert.equal(retried.result.users.length, 2);
  }
});
