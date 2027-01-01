// One plan used on two computers is one card, with the newest reading. Two
// accounts stay two cards. Everything here is a projection for display.
import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeClaudeCliUsage } from '../collector/claude-cli-usage.mjs';
import { normalizeClaudeOAuthUsage } from '../collector/claude-oauth-usage.mjs';
import { createCloudSyncClient, remoteQuotaProviders } from '../collector/cloud-sync.mjs';
import { withGauges } from '../collector/gauge.mjs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MINUTE = 60_000, HOUR = 60 * MINUTE;
const here = 'a'.repeat(32), other = 'b'.repeat(32), third = 'c'.repeat(32);
const iso = time => new Date(time).toISOString();
const now = Date.parse('2026-12-31T19:40:00Z');
const hour = Math.floor(now / HOUR);
const state = (cloudQuotaHourly, extra = {}) => ({ version: 1, enabled: true, includeQuota: true, sessionToken: 'fixture',
  accountId: 'fixture', deviceId: here, devices: [here, other, third].map(id => ({ id, label: 'MacBook Pro' })), cloudQuotaHourly, ...extra });
const row = (providerId, window, at, deviceId = other) => ({ deviceId, providerId, windowId: window.id,
  usedPercent: window.usedPercent, resetsAt: window.resetsAt ?? null, hourBucket: Math.floor(at / HOUR), updatedAt: at + MINUTE });
const card = (id, windows, at, extra = {}) => ({ id, name: id, state: 'ready', sourceKind: 'oauth', source: 'fixture',
  updatedAt: iso(at), balance: null, tokenUsage: null, windows, ...extra });

async function shown(t, providers, saved, at = now) {
  const HOME = await mkdtemp(join(tmpdir(), 'shared-plan-'));
  t.after(() => rm(HOME, { recursive: true, force: true }));
  const stateFile = join(HOME, 'cloud-sync.json');
  await writeFile(stateFile, JSON.stringify(saved));
  const before = structuredClone(providers);
  const client = createCloudSyncClient({ env: { HOME }, stateFile, now: () => at,
    fetchImpl: () => assert.fail('display must not use a network request') });
  const result = await client.withRemoteQuotas(providers, at, {});
  assert.deepEqual(providers, before, 'readings are never changed in place');
  return result;
}

// What the vendor answers at a moment, as each collector turns it into a card.
const claudeAnswer = (five, week, fable) => ({
  five_hour: { utilization: five, resets_at: '2026-12-31T22:59:59.943Z' },
  seven_day: { utilization: week, resets_at: '2027-01-04T13:00:00.031Z' },
  limits: [{ kind: 'weekly_scoped', percent: fable, resets_at: '2027-01-04T13:00:00.112Z', scope: { model: { display_name: 'Fable' } } }],
});
function claude(five, week, fable, at) {
  const { windows, scoped } = normalizeClaudeOAuthUsage(claudeAnswer(five, week, fable));
  return withGauges([card('claude', windows, at), card('claude-fable', [scoped[0].window], at)]);
}
const rowsOf = (cards, at, deviceId) => cards.flatMap(({ id, windows }) => windows.map(window => row(id, window, at, deviceId)));

test('one Claude plan on two Macs is one card on each, and shows the newer reading', async t => {
  // The other Mac read it eight minutes later.
  const mine = claude(40, 30, 12, now - 10 * MINUTE), theirs = claude(43, 31, 13, now - 2 * MINUTE);
  const cards = await shown(t, mine, state(rowsOf(theirs, now - 2 * MINUTE)));
  assert.deepEqual(cards.map(({ id }) => id), ['claude', 'claude-fable']);
  assert.deepEqual(cards[0].windows.map(w => w.usedPercent), [43, 31]);
  assert.equal(cards[1].windows[0].usedPercent, 13);
  // The rings, Fable's among them, quote the same figures.
  assert.deepEqual(cards[0].gauge.pools[0].rings.map(ring => [ring.id, ring.usedPercent]),
    [['weekly', 31], ['claude-fable:weekly', 13], ['five_hour', 43]]);
  assert.equal(cards[1].mergedInto, 'claude');
  assert.equal(cards[0].updatedAt, iso(now - MINUTE));
  assert.equal(cards[0].source, 'fixture', 'still this computer\'s card');

  // On the other Mac the reading of its own is the newer one.
  const [unchanged] = await shown(t, theirs, state(rowsOf(mine, now - 10 * MINUTE)));
  assert.equal(unchanged, theirs[0]);
});

test('Claude Code itself reports decimals where the endpoint reports whole numbers', async t => {
  const { windows } = normalizeClaudeCliUsage({ subscription_type: 'max', rate_limits: {
    five_hour: { utilization: 40, utilization_precise: 39.6, resets_at: '2026-12-31T23:00:00Z' },
    seven_day: { utilization: 30, utilization_precise: 30.4, resets_at: '2027-01-04T13:00:00Z' },
  } });
  const theirs = claude(40, 30, 0, now - 20 * MINUTE);
  const cards = await shown(t, [card('claude', windows, now - MINUTE)], state(rowsOf([theirs[0]], now - 20 * MINUTE)));
  assert.equal(cards.length, 1);
  assert.deepEqual(cards[0].windows.map(w => w.usedPercent), [39.6, 30.4]);
});

// Two Macs that each read every five minutes, upload what changed and fetch
// every fifteen. Returns how often the first one shows two cards, counted once
// `known` minutes have passed.
function hours(minutes, { mine, theirs, provider, asleep = () => false, known = 0 }) {
  const start = hour * HOUR + 7 * MINUTE, rows = new Map();
  let saved = [], reading, elsewhere, twice = 0, turns = 0, last;
  const upload = (deviceId, windows, at) => {
    for (const window of windows) {
      const key = [deviceId, window.id, Math.floor(at / HOUR)].join();
      const known = rows.get(key);
      if (known?.usedPercent !== window.usedPercent || known.resetsAt !== window.resetsAt) {
        rows.set(key, { ...row(provider, window, at, deviceId), updatedAt: at + MINUTE });
      }
    }
  };
  for (let m = 0; m < minutes; m++) {
    const at = start + m * MINUTE;
    if (m % 5 === 0) upload(here, (reading = { at, windows: mine(m) }).windows, at);
    if (m % 5 === 2 && !asleep(m)) upload(other, (elsewhere = { at, windows: theirs(m) }).windows, at);
    if (m % 15 === 3) saved = structuredClone([...rows.values()]);
    if (!elsewhere || !saved.length || m < known) continue;
    const two = remoteQuotaProviders(state(saved), new Set([provider]), at, [card(provider, reading.windows, reading.at)]).length > 0;
    twice += two;
    turns += last !== undefined && last !== two;
    last = two;
  }
  return { twice, turns };
}
const plan = ({ five, week, session, weekly }) => m => [
  { id: 'five_hour', usedPercent: Math.min(99, five(m)), resetsAt: iso(session) },
  { id: 'weekly', usedPercent: Math.min(99, week(m)), resetsAt: iso(weekly) },
];
const steps = (from, every) => m => from + Math.floor(m / every);

test('while it is used, a plan on two Macs never turns into two cards', () => {
  const precise = { session: (hour + 4) * HOUR + 7_123, weekly: (hour + 90) * HOUR + 9_321 };
  const whole = { session: (hour + 4) * HOUR, weekly: (hour + 90) * HOUR };
  for (const [provider, resets] of [['codex', precise], ['claude', whole]]) {
    for (const [five, week] of [[steps(10, 4), steps(30, 40)], [steps(10, 25), steps(30, 240)], [steps(10, 1), steps(30, 9)]]) {
      const mine = plan({ five, week, ...resets });
      assert.deepEqual(hours(180, { provider, mine, theirs: mine }), { twice: 0, turns: 0 });
      assert.deepEqual(hours(180, { provider, mine, theirs: mine, asleep: m => m > 40 && m < 130 }), { twice: 0, turns: 0 });
    }
  }
});

test('two Claude accounts on one schedule are told apart once an hour has turned, and then for good', () => {
  const resets = { session: (hour + 4) * HOUR, weekly: (hour + 90) * HOUR };
  const busy = plan({ five: steps(10, 4), week: steps(30, 40), ...resets });
  const idle = plan({ five: () => 6, week: () => 12, ...resets });
  const ahead = plan({ five: steps(40, 9), week: steps(55, 60), ...resets });
  // Nothing is recorded before 19:07. Minute 63 fetches the first rows of 20:00.
  for (const [mine, theirs] of [[busy, idle], [idle, busy], [busy, ahead], [ahead, busy]]) {
    assert.deepEqual(hours(180, { provider: 'claude', mine, theirs, known: 63 }), { twice: 117, turns: 0 });
  }
  // Another schedule tells from the first reading.
  const elsewhere = plan({ five: steps(10, 4), week: steps(30, 40), session: resets.session, weekly: resets.weekly + 24 * HOUR });
  assert.deepEqual(hours(60, { provider: 'claude', mine: busy, theirs: elsewhere }), { twice: 57, turns: 0 });
});

test('a computer that changes its account gets its card back', async t => {
  const week = { id: 'weekly', resetsAt: iso((hour + 90) * HOUR + 9_321) };
  const shared = [30, 32, 34].flatMap((usedPercent, i) => [here, other].map(id =>
    row('codex', { ...week, usedPercent }, now - (3 - i) * HOUR, id)));
  const mine = [card('codex', [{ ...week, usedPercent: 35 }], now - MINUTE)];
  assert.equal((await shown(t, mine, state(shared))).length, 1);
  // Unused so far, then used: neither is the week this computer is in.
  for (const window of [
    { id: 'weekly', usedPercent: 0, resetsAt: iso(now + 7 * 24 * HOUR - 3 * MINUTE) },
    { id: 'weekly', usedPercent: 0, resetsAt: null },
    { id: 'weekly', usedPercent: 2, resetsAt: iso(now + 7 * 24 * HOUR - 9 * MINUTE) },
  ]) assert.equal((await shown(t, mine, state([...shared, row('codex', window, now - 3 * MINUTE)]))).length, 2);
});

test('a session in use on the other Mac joins the card, a finished one gives way', async t => {
  const weekly = { id: 'weekly', label: 'Weekly', durationSeconds: 604_800, usedPercent: 30, resetsAt: iso((hour + 90) * HOUR + 9_321) };
  const session = { id: 'five_hour', usedPercent: 12, resetsAt: iso(now + 4 * HOUR + 1_234) };
  const theirs = [weekly, session].map(window => row('codex', window, now - 3 * MINUTE));
  // Session logs leave out a session that has ended.
  const [joined] = await shown(t, [card('codex', [weekly], now - MINUTE)], state(theirs));
  assert.deepEqual(joined.windows.map(w => [w.id, w.usedPercent, w.durationSeconds]), [['five_hour', 12, 18_000], ['weekly', 30, 604_800]]);
  assert.deepEqual(joined.gauge.pools[0].rings.map(ring => ring.windowId), ['weekly', 'five_hour']);
  const ended = { ...session, usedPercent: 88, resetsAt: iso(now - 9 * MINUTE) };
  const [renewed] = await shown(t, [card('codex', [ended, weekly], now - 30 * MINUTE)], state(theirs));
  assert.deepEqual(renewed.windows.map(w => [w.usedPercent, w.resetsAt]), [[12, session.resetsAt], [30, weekly.resetsAt]]);
});

test('the other Mac\'s tokens stay a layer of their own on the shared card', async t => {
  const weekly = { id: 'weekly', usedPercent: 30, resetsAt: iso((hour + 90) * HOUR + 9_321) };
  const daily = (deviceId, totalTokens) => ({ deviceId, utcDate: iso(now).slice(0, 10), source: 'codex', model: 'gpt-5.4',
    sessionHash: deviceId.slice(0, 31) + 'f', totalTokens, inputTokens: totalTokens, cachedTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0 });
  const today = { basis: 'session_logs', periodId: 'today', totalTokens: 900, models: [] };
  const mine = [card('codex', [weekly], now - MINUTE, { tokenUsage: today })];
  const saved = state([other, third].map(id => row('codex', weekly, now - 9 * MINUTE, id)),
    { cloudRows: [daily(here, 900), daily(other, 1200), daily(third, 300)], lastSyncAt: iso(now) });
  const [only, ...rest] = await shown(t, mine, saved);
  assert.deepEqual(rest, []);
  assert.equal(only.tokenUsage, today);
  assert.deepEqual(only.tokenEstimates.map(e => [e.basis, e.periodId, e.totalTokens]),
    [['session_logs', 'today', 900], ['synced_logs', 'today', 1500], ['synced_logs', 'rolling_7d', 1500]]);
  assert.equal(only.syncedCost, undefined, 'this card prices this computer only');
});

test('one prepaid balance is one card, two balances are two', async t => {
  const balance = (value, at, deviceId = other, unit = 'CNY') => ({ deviceId, providerId: 'deepseek', windowId: 'balance',
    usedPercent: null, remainingValue: value, unit, resetsAt: null, hourBucket: Math.floor(at / HOUR), updatedAt: at });
  const mine = (value, at = now - MINUTE, extra = {}) => [card('deepseek', [], at, { billing: 'prepaid', balance: { label: 'Balance', value, unit: 'CNY', ...extra } })];
  const count = async (providers, rows) => (await shown(t, providers, state(rows))).length;
  assert.equal(await count(mine(88.42), [balance(88.42, now - 9 * MINUTE)]), 1);
  assert.equal(await count(mine(88.1), [balance(88.42, now - 9 * MINUTE)]), 2, 'nothing yet to tell them by');
  const past = [here, other].map(id => balance(88.42, now - 2 * HOUR, id));
  assert.equal(await count(mine(88.1), [...past, balance(88.42, now - 9 * MINUTE)]), 1, 'spent since the other Mac looked');
  assert.equal(await count(mine(188.1), [...past]), 1, 'topped up since the other Mac looked');
  assert.equal(await count(mine(88.1), [...past, balance(40.05, now - 9 * MINUTE)]), 2, 'less, read earlier');
  assert.equal(await count(mine(10), [balance(10, now - 9 * MINUTE)]), 2, 'many accounts hold exactly ten');
  assert.equal(await count(mine(88.42), [balance(88.42, now - 9 * MINUTE, other, 'USD')]), 2);
  const later = [here, other].map(id => balance(88.42, now - 3 * HOUR, id));
  const [newer] = await shown(t, mine(88.42, now - 2 * HOUR), state([...later, balance(80.5, now - 9 * MINUTE)]));
  assert.deepEqual(newer.balance, { label: 'Balance', value: 80.5, unit: 'CNY' });
});
