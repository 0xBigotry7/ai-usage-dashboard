import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { languages, translator } from '../collector/league/atlas/language.mjs';
import { completeFrom, retainHistory } from '../collector/league/history.mjs';
import { closeRace, medianLine, titlesOf, titleWords, unread, weeklyRate, withImports } from '../collector/league/titles.mjs';

const DAY = 86400000;
const at = (date, days) => new Date(Date.parse(date) + days * DAY).toISOString().slice(0, 10);
const december = { start: '2026-12-01', end: '2026-12-31' }, today = '2026-12-24';
/** Rows from `from` to `to`, whose tokens, tool and model `of(day, index)` names. */
const rows = (from, to, of) => {
  const list = [];
  for (let day = from, i = 0; day <= to; day = at(day, 1), i++) {
    for (const [total, source = 'codex', model = 'gpt-5.5', more] of [of(day, i)].flat(typeof of(day, i)?.[0] === 'number' ? 0 : 1)) {
      if (total) list.push({ date: day, source, model, total, cache: Math.floor(total * 0.8), output: Math.floor(total * 0.02), write: 0, ...more });
    }
  }
  return list;
};
const ids = (list, range = december, day = today, options) => titlesOf(list, range, day, options).map(({ id }) => id);
const first = (...args) => ids(...args)[0];
const M = 1e6;

test('each title goes to the usage that it describes', () => {
  const month = (of) => rows('2026-12-01', today, of), two = (a, b) => (day, i) => [[a(day, i), 'codex', 'gpt-5.5'], [b(day, i), 'claude', 'claude-opus-4-6']];
  const cases = {
    hello: month((day, i) => [i ? 0 : 12]),
    'by-hand': month(() => [15000]),
    'new-management': month(two((day, i) => (i < 12 ? 9 * M : 1 * M), (day, i) => (i < 12 ? 1 * M : 9 * M))),
    absence: month((day) => [day > '2026-12-03' && day < '2026-12-15' ? 0 : 5 * M]),
    'scaled-up': rows('2026-10-20', today, (day) => [day < '2026-12-01' ? 2 * M : 5 * M]),
    'touching-grass': rows('2026-10-20', today, (day) => [day < '2026-12-01' ? 5 * M : 2 * M]),
    'big-bang': month((day) => [day === '2026-12-17' ? 100 * M : 3 * M]),
    'early-promise': month((day, i) => [i < 7 ? 20 * M : i < 17 ? 3 * M : 1 * M]),
    'no-diff': rows('2026-10-20', today, () => [5 * M]),
    manager: month(() => [[5 * M, 'codex', 'gpt-5.5'], [4 * M, 'claude', 'claude-opus-4-6'], [2 * M, 'kimi', 'kimi-k3']]),
    'dual-boot': month(two(() => 6 * M, () => 5 * M)),
    'round-robin': month(() => ['gpt-5.5', 'gpt-5.4', 'claude-opus-4-6', 'claude-haiku-4-5'].map((model) => [2 * M, 'codex', model])),
    'lock-in': month(() => ['claude-opus-4-6', 'claude-sonnet-4-6', 'claude-haiku-4-5'].map((model, i) => [(8 - 3 * i) * M, 'claude', model])),
    rare: month((day, i) => [[2, 7, 12, 20].includes(i) ? 5 * M : 0]),
    regular: month((day, i) => [i === 4 ? 0 : 5 * M]),
    'bus-factor': month((day, i) => [i % 3 ? 5 * M : 0]),
  };
  for (const [id, list] of Object.entries(cases)) assert.equal(first(list), id);
  const november = rows('2026-11-01', '2026-11-30', (day, i) => [i < 23 ? 1 * M : 9 * M]);
  assert.equal(first(november, { start: '2026-11-01', end: '2026-11-30' }), 'deadline');
});

test('the later titles are reached when nothing more particular happened', () => {
  // Two days of three, so that attendance says nothing.
  const some = (of) => rows('2026-12-01', today, (day, i) => (i % 3 ? of(day, i) : [0]));
  const mixed = (more = {}) => some(() => [[8 * M, 'codex', 'gpt-5.5', more], [2 * M, 'codex', 'gpt-5.4', more]]);
  assert.deepEqual(ids(mixed()), ['normal']);
  assert.deepEqual(ids(mixed({ reasoning: 100000 })), ['overthinker']);
  assert.deepEqual(ids(mixed().map((row) => ({ ...row, cache: Math.floor(row.total * 0.98) }))), ['re-reader']);
  const arrival = (share) => rows('2026-10-20', today, (day, i) => (i % 3 === 0 ? [0]
    : [[10 * M * (day < '2026-12-09' ? 1 : 1 - share), 'codex', 'gpt-5.5'], [day < '2026-12-09' ? 0 : 10 * M * share, 'codex', 'gpt-6.2-sol']]))
    .filter((row) => row.date !== '2026-11-20');
  assert.ok(ids(arrival(0.7)).includes('straight-to-prod'));
  assert.ok(ids(arrival(0.2)).includes('canary'));
  // The same rows with a log that begins a week before the model: it may be old.
  assert.ok(!ids(arrival(0.7), december, today, { completeSince: { codex: '2026-12-01' } }).includes('straight-to-prod'));
});

test('logs that are gone or unreadable leave no title but attendance', () => {
  const list = rows('2026-11-25', today, () => [5 * M, 'claude', 'claude-opus-4-6']);
  assert.equal(first(list, december, today, { completeSince: { claude: '2026-11-25' } }), 'regular');
  // The days before Dec 5 were deleted: the rest would read as a late start.
  const cut = list.filter((row) => row.date >= '2026-12-05' && row.date !== '2026-12-20');
  assert.deepEqual(ids(cut, december, today, { completeSince: { claude: '2026-12-05' } }), []);
  assert.deepEqual(ids(list, december, today, { completeSince: { kimi: unread } }), ['regular']);
  // A trend needs the period before it in full.
  const doubled = rows('2026-10-20', today, (day) => [day < '2026-12-01' ? 2 * M : 5 * M, 'claude', 'claude-opus-4-6']);
  assert.equal(first(doubled), 'scaled-up');
  assert.equal(first(doubled, december, today, { completeSince: { claude: '2026-11-25' } }), 'regular');
  // An import reaches back to its first row, and never lengthens what is known.
  const imported = { partial: false, rows: [{ source: 'codex', date: '2026-11-03' }, { source: 'claude', date: '2026-12-01' }] };
  assert.deepEqual(withImports({ codex: '', claude: '2026-12-10' }, imported), { codex: '2026-11-03', claude: '2026-12-10' });
  assert.deepEqual(withImports({ codex: '' }, { ...imported, partial: true }), { codex: unread, claude: unread });
});

test('a period under a week has no title, and today counts once it has a record', () => {
  const daily = rows('2026-12-01', today, () => [5 * M]);
  assert.deepEqual(ids(daily, { start: today, end: today }), []);
  assert.deepEqual(titlesOf([], december, today), []);
  const [regular] = titlesOf(daily, december, today);
  assert.deepEqual([regular.days, regular.span], [24, 24]);
  const [morning] = titlesOf(daily, december, '2026-12-25');
  assert.deepEqual([morning.days, morning.span], [24, 24]);
});

test('the published median is used for its own time only, and names itself', () => {
  assert.equal(weeklyRate(300 * M, 30, '2026-11-30'), 70 * M);
  for (const [days, end] of [[1, today], [6, today], [63, today], [30, '2026-10-31'], [30, '2027-02-01']]) assert.equal(weeklyRate(300 * M, days, end), null);
  const line = (total) => medianLine(total, 30, '2026-11-30', translator('en'), 'en');
  assert.equal(line(200 * M), undefined);
  assert.match(line(300 * M), /^Ahead of half .*Jellyfish.*November 2026.*estimate$/);
  // Beside the median there is a title to choose, never one that is given.
  const middle = titlesOf(rows('2026-12-01', today, () => [8.8 * M]), december, today);
  assert.deepEqual(middle.filter(({ optional }) => optional).map(({ id }) => id), ['median']);
  assert.notEqual(middle[0].id, 'median');
});

test('a close race is less than a day away, either way', () => {
  assert.deepEqual(closeRace([500, 400, 100], 400, 2), { place: 2, race: 'behind' });
  assert.equal(closeRace([900, 400, 100], 400, 2), null);
  assert.deepEqual(closeRace([500, 400, 100], 500, 2), { place: 1, race: 'ahead' });
  assert.deepEqual(closeRace([500, 400, 400], 400, 2), { place: 2, race: 'tied' });
  assert.equal(closeRace([500], 500, 2), null);
});

test('every title is a whole sentence in every language', () => {
  const samples = [
    { id: 'hello', total: 12 }, { id: 'by-hand', total: 382000 },
    { id: 'new-management', old: { tool: 'codex', share: 0.71 }, now: { tool: 'claude', share: 0.8 }, first: 12, then: 12 },
    { id: 'absence', from: '2026-12-04', to: '2026-12-14', back: '2026-12-15', length: 11 },
    { id: 'scaled-up', span: 24, times: 3.49 }, { id: 'touching-grass', span: 24, share: 0.629 }, { id: 'deadline', share: 0.58 },
    { id: 'big-bang', share: 0.41, day: '2026-12-17', rest: 23 }, { id: 'early-promise', share: 0.55, late: 0.06 },
    { id: 'no-diff', span: 24, share: 0.004 }, { id: 'no-diff', span: 24, share: 0.02 },
    { id: 'manager', staff: [['claude', 0.46], ['codex', 0.38], ['kimi', 0.16]].map(([tool, share]) => ({ tool, share })) },
    { id: 'dual-boot', one: { tool: 'claude', share: 0.54 }, two: { tool: 'codex', share: 0.46 } },
    { id: 'round-robin', count: 5, share: 0.38 }, { id: 'lock-in', family: 'Claude', count: 3, share: 0.995 }, { id: 'lock-in', family: 'Claude', count: 3, share: 1 },
    { id: 'rare', days: 4, span: 24 }, { id: 'regular', days: 23, span: 24 }, { id: 'regular', days: 24, span: 24 },
    { id: 'straight-to-prod', model: 'claude-fable-5-2', day: '2026-12-09', share: 0.71 }, { id: 'canary', model: 'gpt-6.2-sol', day: '2026-12-09', share: 0.18 },
    { id: 'overthinker', tool: 'codex', share: 0.64 }, { id: 're-reader', share: 0.97 }, { id: 'bus-factor', model: 'claude-opus-4-6', share: 0.97 },
    { id: 'normal', days: 15, span: 24, daily: 9.2 * M }, { id: 'median', weekly: 60 * M },
    ...['tied', 'ahead', 'behind'].map((race) => ({ id: 'half-a-length', place: 2, race })),
  ];
  assert.equal(new Set(samples.map(({ id }) => id)).size, 24);
  for (const language of Object.keys(languages)) {
    for (const sample of samples) {
      const { name, line } = titleWords(sample, translator(language), language);
      assert.ok(name && line, `${language}: ${sample.id}`);
      assert.doesNotMatch(name + line, /[{}]|undefined|NaN/, `${language}: ${sample.id}`);
    }
  }
  const chinese = (id) => titleWords(samples.find((sample) => sample.id === id), translator('zh-Hans'), 'zh-Hans').line;
  assert.equal(chinese('regular'), '24 天更了 23 天，可惜没有全勤奖。');
  assert.equal(chinese('scaled-up'), '是前 24 天的 3.4 倍。没人催更，是自己要加的。');
  assert.equal(chinese('touching-grass'), '比前 24 天少了 62%，疑似在践行大睡理论：AI 负责卷，人负责睡。');
  assert.equal(chinese('manager'), '手下 3 名数字员工：1 号 Claude Code 46%，2 号 Codex 38%，3 号 Kimi Code 16%。');
  assert.equal(chinese('lock-in'), 'Claude 家 3 个模型包了 99%，别家加起来不到 1%。');
});

test('saved history knows how far back it is whole', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'league-reach-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const noon = (date) => Date.parse(date + 'T12:00:00Z');
  // Codex keeps its logs. Claude Code deletes them after 30 days.
  assert.equal(completeFrom('codex', noon('2026-12-24'), true), '');
  assert.equal(completeFrom('codex', noon('2026-12-24'), false), '2026-11-01');
  assert.equal(completeFrom('claude', noon('2026-12-24'), true), '2026-11-25');
  const read = async (date, partial = false) => (await retainHistory('claude', { CLAUDE_CONFIG_DIR: 'one' },
    { version: 1, partial, rows: [{ date, source: 'claude', key: 'a'.repeat(32), model: 'claude-opus-4-6', total: 100, cache: 0, output: 0, write: 0 }] },
    noon(date), true, home)).completeSince;
  assert.equal(await read('2026-10-10'), '2026-09-11');
  assert.equal(await read('2026-11-05'), '2026-09-11');
  // An unreadable file leaves a hole that a later read may no longer fill.
  assert.equal(await read('2026-11-30', true), unread);
  assert.equal(await read('2026-12-24'), '2026-11-25');
});

test('days that only the saved history still has earn titles like any other', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'league-kept-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const all = rows('2026-10-20', today, (day) => [day < '2026-12-01' ? 2 * M : 5 * M, 'claude', 'claude-opus-4-6'])
    .map((row, i) => ({ ...row, key: String(i).padStart(32, '0') }));
  let report;
  // Three visits. Claude Code has deleted what is over 30 days old each time.
  for (const date of ['2026-11-10', '2026-12-05', today]) {
    report = await retainHistory('claude', { CLAUDE_CONFIG_DIR: 'one' },
      { version: 1, partial: false, rows: all.filter((row) => row.date <= date && row.date > at(date, -30)) }, Date.parse(date + 'T12:00:00Z'), false, home);
  }
  assert.ok(report.retainedDates.length > 0);
  assert.equal(report.completeSince, '2026-11-01');
  assert.equal(first(report.rows, december, today, { completeSince: { claude: report.completeSince } }), 'scaled-up');
});
