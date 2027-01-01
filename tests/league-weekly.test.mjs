import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { boardPeriods, countRows, ownDay, ownDays, rangeFor, snapshotRows, weeklyBoard } from '../collector/league/atlas/atlas.mjs';

const base = Date.parse('2026-09-24T12:00Z');
const week = (date = base) => rangeFor('week', date);
function page(n, count = 104) {
  const offset = 100 * (n - 1);
  return {
    sortBy: 'tokens', period: 'custom',
    pagination: { limit: 100, page: n, totalUsers: count, totalPages: Math.ceil(count / 100) },
    users: Array.from({length:Math.min(100, count-offset)}, (_, i) =>
      ({username:'Pilot'+(offset+i), totalTokens:count-offset-i, totalCost:4.50})),
  };
}

test('Weekly snapshots span UTC Monday through today and invalidate on rollover', async () => {
  assert.deepEqual(boardPeriods, ['today', 'week', 'month', 'previous']);
  let now;
  const requests = [];
  const weekly = weeklyBoard((dates,n) => { requests.push([dates,n]); return page(n, 1); }, () => {}, () => now);
  for (const date of ['2027-01-03T23:59Z','2027-01-04T00:00Z','2027-01-05T00:00Z']) {
    now = Date.parse(date);
    assert.equal(weekly.get(week(now)).result, undefined);
    await settle();
    assert.equal(weekly.snapshot.period, week(now).key);
  }
  assert.deepEqual(requests, [
    ['2026-12-28_2027-01-03', 1],
    ['2027-01-04_2027-01-04', 1],
    ['2027-01-04_2027-01-05', 1],
  ]);
});

test('No trial rank until every page is valid. Ties, costs and handles survive the page boundary', async () => {
  const last = Promise.withResolvers();
  const calls = [];
  let now = base, renders = 0;
  const weekly = weeklyBoard((dates,n) => {
    calls.push([dates,n]);
    return n===1 ? page(1) : last.promise;
  }, () => { renders++; }, () => now);
  const pending = weekly.get(week());
  await settle();
  assert.equal(pending.loading, true);
  assert.equal(weekly.snapshot, undefined);
  assert.equal(renders, 0);
  assert.equal(weekly.get(week(), true), pending);
  const second = page(2);
  second.users[0].totalTokens = 5;
  second.users[0].avatarId = '456';
  second.users[1].avatarId = 'ignored';
  last.resolve(second);
  await settle();
  assert.equal(renders, 1);
  assert.equal(weekly.snapshot.names.length, 104);
  assert.equal(weekly.snapshot.costs.Pilot100, 4.50);
  assert.deepEqual({...weekly.snapshot.avatars}, {Pilot100: '456'});
  assert.deepEqual(snapshotRows(weekly.snapshot).slice(99,102).map(x => x.place), [100,100,102]);
  now += 14 * 60_000;
  assert.equal(weekly.get(week()), pending);
  assert.deepEqual(calls, [['2026-09-21_2026-09-24',1],['2026-09-21_2026-09-24',2]]);
});

test('A live board changing between pages restarts from page one at most once', async () => {
  for (const stable of [true,false]) {
    const calls = [];
    let renders = 0;
    const weekly = weeklyBoard((_, n) => {
      calls.push(n);
      return page(n, n === 2 || (stable && calls.length > 2) ? 105 : 104);
    }, () => { renders++; }, () => base);
    const state = weekly.get(week());
    await settle();
    assert.deepEqual(calls,[1,2,1,2]);
    assert.equal(renders,1);
    if(stable) {
      assert.equal(weekly.snapshot.scores.length,105);
      assert.equal(weekly.snapshot.scores[0],105);
    } else {
      assert.equal(state.failed,true);
      assert.equal(weekly.snapshot,undefined);
    }
  }
});

test('Unstable, malformed or truncated weekly boards fail closed. A retry reads a new complete board', async () => {
  for (const corrupt of [
    p => { p.period = 'all'; },
    p => { p.sortBy = 'cost'; },
    p => { p.pagination.page = 1; },
    p => { p.pagination.totalUsers = 105; },
    p => { p.pagination.totalPages = 1; },
    p => { p.pagination.limit = 50; },
    p => { p.users.pop(); },
    p => { p.users[0].username = 'pILot0'; },
    p => { p.users[0].username = '../bad'; },
    p => { p.users[0].totalTokens = 6; },
    p => { p.users.at(-1).totalTokens = -1; },
    p => { p.users.at(-1).totalTokens = 1.1; },
  ]) {
    let reads = 0, broken = true;
    const weekly = weeklyBoard((_, n) => {
      reads++;
      const data = page(n);
      if (broken && n === 2) corrupt(data);
      return data;
    }, () => {}, () => base);
    const initial = weekly.get(week());
    await settle();
    assert.equal(initial.failed, true);
    assert.equal(weekly.snapshot, undefined);
    assert.equal(weekly.get(week()), initial);
    const attempts = reads;
    assert.ok(attempts === 2 || attempts === 4);
    broken = false;
    weekly.get(week(), true);
    await settle();
    assert.equal(weekly.snapshot.scores.length, 104);
    assert.equal(reads, attempts + 2);
  }
});

test('A disabled download cancels pending work and cannot populate the next enabled session', async () => {
  const first = Promise.withResolvers();
  let reads = 0, redraws = 0;
  const weekly = weeklyBoard(() => ++reads===1?first.promise:page(1, 3), () => {redraws++;}, () => base);
  weekly.get(week());
  weekly.clear();
  weekly.get(week());
  await settle();
  first.resolve(page(1));
  await settle();
  assert.equal(reads, 2);
  assert.equal(redraws, 1);
  assert.equal(weekly.snapshot.scores.length, 3);
  weekly.clear();
  assert.equal(weekly.snapshot, undefined);
});

test('A failed refresh keeps the last complete weekly snapshot with its original timestamp', async () => {
  let now = base;
  const weekly = weeklyBoard((_, n) => {
    if(now!==base && n===2)throw Error('offline');
    return page(n);
  }, () => {}, () => now);
  weekly.get(week());
  await settle();
  const saved = weekly.snapshot;
  now += 15 * 60_000;
  const state = weekly.get(week());
  assert.equal(state.loading, true);
  await settle();
  assert.equal(state.failed, true);
  assert.equal(weekly.snapshot, saved);
  assert.equal(weekly.snapshot.fetched, base);
});

test('Oversized boards stop immediately and incomplete weeks cannot cross midnight', async () => {
  let now = base, reads = 0;
  const weekly = weeklyBoard(() => {
    if (++reads===1) return page(1,20001);
    now += 86400000;
    return page(1);
  }, () => {}, () => now);
  weekly.get(week());
  await settle();
  assert.equal(reads, 1);
  weekly.get(week(),true);
  await settle();
  assert.equal(reads, 2);
  assert.equal(weekly.snapshot, undefined);
});

test('Own usage follows the calendar here, and records dated ahead of it count as today', () => {
  const zone = process.env.TZ;
  try {
    process.env.TZ = 'America/New_York';
    assert.equal(ownDay(Date.parse('2026-12-31T23:59Z')), '2026-12-31');
    // 11 p.m. on New Year's Eve: the records are already dated January 1.
    const evening = Date.parse('2027-01-01T04:00Z');
    assert.equal(ownDay(evening), '2026-12-31');
    assert.equal(ownDay(Date.parse('2027-01-01T05:00Z')), '2027-01-01');
    const rows = [{date:'2026-12-30',total:1},{date:'2026-12-31',total:10},{date:'2027-01-01',total:5}];
    const own = ownDays({rows, retainedDates:['2026-12-31','2027-01-01']}, ownDay(evening));
    assert.deepEqual(own.retainedDates, ['2026-12-31']);
    const range = id => rangeFor(id, Date.parse(own.ownDay));
    assert.deepEqual([range('today').start, range('month').key, range('year').start], ['2026-12-31', '2026-12', '2026-01-01']);
    assert.equal(countRows(own, range('today')).total, 15);
    // Nothing is lost, and what was read is left as it was.
    assert.equal(countRows(own, range('all')).total, 16);
    assert.equal(rows[2].date, '2027-01-01');
    // East of Greenwich the day of the newest records is kept.
    process.env.TZ = 'Asia/Shanghai';
    assert.equal(ownDay(Date.parse('2026-12-31T18:00Z')), '2026-12-31');
    assert.equal(ownDay(Date.parse('2027-01-01T00:00Z')), '2027-01-01');
  } finally {
    if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone;
  }
});
