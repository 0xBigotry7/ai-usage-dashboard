import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { recordSeason, seasonResult } from '../collector/league/challenge.mjs';
import { serveLeague } from '../collector/league/route.mjs';
import { createTokscale } from '../collector/league/tokscale.mjs';
import { downloadSite, joinBoards } from '../collector/league/world.mjs';
import { worldCard } from '../collector/league/tokscale-view.mjs';
import { around, profileLink, worldStandings } from '../collector/league/world-view.mjs';

const clock = Date.parse('2026-12-25T06:00:00Z');
const hour = 3600000, day = 24 * hour;
const row = (username, tokens, extra = {}) => ({ username, tokens, cost: 1, trust: 'claimed', underReview: false, ...extra });
const seat = (username, totalTokens, activeDays = 3) => ({ rank: 1, username, totalTokens, totalCost: '1.50', activeDays, streak: 0 });
const tokscaleRows = [['Ada', 900], ['bo', 700], ['cy', 0]];
const viberankRows = [row('ada', 950), row('dee', 700), row('odd', 600, { underReview: true }), row('nil', 0)];
const clawdRows = [seat('eve', 800), seat('BO', 100), seat('nobody', 0)];

/** Answers for the three sites. `change` replaces or damages one of them. */
function sites({ viberank = viberankRows, clawdboard = clawdRows, month = '2026-12', change = {} } = {}) {
  const calls = [];
  const get = async (url, options) => {
    calls.push([url, options]);
    const { hostname, searchParams: asked } = new URL(url);
    const id = { 'tokscale.ai': 'tokscale', 'www.viberank.app': 'viberank', 'clawdboard.ai': 'clawdboard' }[hostname];
    let body;
    if (id === 'tokscale') body = { period: asked.get('period'), sortBy: 'tokens',
      users: tokscaleRows.map(([username, totalTokens]) => ({ username, totalTokens })),
      pagination: { page: 1, limit: 100, totalPages: 1, totalUsers: tokscaleRows.length } };
    else if (id === 'viberank') {
      const from = Number(asked.get('offset'));
      body = { window: 'month', cls: 'ranked', sort: 'tokens', total: viberank.length,
        updatedAt: month + '-25T05:00:00.000Z', rows: viberank.slice(from, from + 200) };
    } else body = { period: 'this-month', sort: 'tokens', order: 'desc', entries: clawdboard };
    const changed = await change[id]?.(body, url, options);
    if (changed instanceof Response) return changed;
    return Response.json(changed ?? body);
  };
  const asked = (part) => calls.filter(([url]) => url.includes(part)).length;
  return { get, calls, asked };
}

async function setup(t, options = {}, saved) {
  const dir = await mkdtemp(join(tmpdir(), 'world-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'league-tokscale.json');
  if (saved) await writeFile(file, JSON.stringify(saved));
  const time = { now: clock };
  const web = sites(options);
  const make = () => {
    const client = createTokscale({ dir, now: () => time.now, pause: async () => {}, get: options.get ?? web.get });
    t.after(() => client.stop());
    return client;
  };
  return { ...web, file, time, make, client: make(), saved: async () => JSON.parse(await readFile(file, 'utf8')) };
}
async function settled(client) {
  for (let i = 0; i < 2000; i++) {
    const state = await client.command('status');
    if (!state.busy) return state;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail('The download did not end');
}
async function agree(client) {
  await client.command('on');
  await client.command('world-on');
  return settled(client);
}
const board = (scores, fetched = clock) => ({ period: '2026-12', fetched, scores, names: scores.map((_, i) => 'u' + i), costs: {}, avatars: {} });
const from0110 = (extra = {}) => ({ enabled: true, failed: false, last: clock - hour, next: clock + 23 * hour, boards: [board([50, 40])], ...extra });
const source = (state, id) => state.world.sources.find((s) => s.id === id);

test('Nothing is asked of any site before a yes', async (t) => {
  const { client, calls } = await setup(t);
  for (const action of ['status', 'tick', 'refresh', 'world-on']) await client.command(action);
  const state = await client.command('me', 'ada');
  assert.equal(calls.length, 0);
  assert.equal(state.undecided, true);
  assert.deepEqual(state.world, { decision: 'undecided', period: '2026-12', me: null, entries: [],
    sources: ['tokscale', 'viberank', 'clawdboard'].map((id) => ({ id, count: 0, fetched: null, failed: false, truncated: false })) });
});

test('A yes to Tokscale leaves the two other sites alone', async (t) => {
  const { client, asked, time } = await setup(t);
  await client.command('on');
  let state = await settled(client);
  assert.equal(state.world.decision, 'undecided');
  assert.deepEqual(state.world.entries, []);
  time.now += day;
  await client.command('tick');
  state = await settled(client);
  assert.equal(state.boards.length, 3);
  assert.deepEqual([asked('tokscale'), asked('viberank'), asked('clawdboard')], [6, 0, 0]);
});

test('One question names all three sites, and a yes sends nothing of the user', async (t) => {
  const { client, calls, saved } = await setup(t);
  const state = await agree(client);
  assert.deepEqual(state.world, {
    decision: 'on', period: '2026-12', me: null,
    sources: [
      { id: 'tokscale', count: 2, fetched: clock, failed: false, truncated: false },
      { id: 'viberank', count: 2, fetched: clock, failed: false, truncated: false },
      { id: 'clawdboard', count: 2, fetched: clock, failed: false, truncated: false },
    ],
    entries: [
      { name: 'ada', score: 950, sources: ['tokscale', 'viberank'] },
      { name: 'eve', score: 800, sources: ['clawdboard'] },
      { name: 'bo', score: 700, sources: ['tokscale', 'clawdboard'] },
      { name: 'dee', score: 700, sources: ['viberank'] },
    ],
  });
  const urls = calls.map(([url]) => url);
  assert.ok(urls.includes('https://www.viberank.app/api/v2/board?window=month&cls=ranked&sort=tokens&limit=200&offset=0'));
  assert.ok(urls.includes('https://clawdboard.ai/api/leaderboard?period=this-month&sort=tokens&limit=50'));
  for (const [, options] of calls) {
    const { signal, ...rest } = options;
    assert.ok(signal instanceof AbortSignal);
    assert.deepEqual(rest, { method: 'GET', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer' });
  }
  // Rows that the board leaves out are not kept on disk either.
  assert.doesNotMatch(JSON.stringify(await saved()), /"odd"|"nil"|"nobody"/);
});

test('A state saved by 0.11.0 keeps its yes to Tokscale and asks about the two others', async (t) => {
  const { client, calls, saved } = await setup(t, {}, from0110());
  let state = await client.command('tick');
  assert.deepEqual([state.enabled, state.undecided, state.busy, state.boards.length, state.world.decision], [true, false, false, 1, 'undecided']);
  assert.equal(calls.length, 0);
  await client.command('world-on');
  state = await settled(client);
  assert.deepEqual([state.world.decision, state.boards.length], ['on', 1]);
  assert.ok(state.world.entries.some(({ name }) => name === 'eve'));
  // Tokscale was not due, so only the two new sites were asked.
  assert.deepEqual(calls.map(([url]) => new URL(url).hostname).sort(), ['clawdboard.ai', 'www.viberank.app']);
  assert.equal((await saved()).boards.length, 1);
});

test('A pause saved by 0.11.0 stays a pause', async (t) => {
  const { client, calls } = await setup(t, {}, { enabled: false, boards: [], next: 0, last: 0, failed: false });
  await client.command('tick');
  const state = await client.command('world-on');
  assert.deepEqual([state.enabled, state.undecided, state.world.decision], [false, false, 'undecided']);
  assert.equal(calls.length, 0);
});

test('A no to the two others is remembered and keeps Tokscale working', async (t) => {
  const { client, make, time, asked } = await setup(t, {}, from0110());
  assert.equal((await client.command('world-off')).world.decision, 'off');
  client.stop();
  time.now += day;
  const next = make();
  assert.equal((await next.command('tick')).world.decision, 'off');
  const state = await settled(next);
  assert.deepEqual([state.enabled, state.boards.length, state.world.decision, state.world.entries.length], [true, 3, 'off', 0]);
  assert.deepEqual([asked('viberank'), asked('clawdboard')], [0, 0]);
});

test('Turning the two sites off deletes their rows and the own handle, and leaves Tokscale', async (t) => {
  const { client, saved } = await setup(t);
  await agree(client);
  assert.equal((await client.command('me', 'Dee')).world.me, 'Dee');
  const state = await client.command('world-off');
  assert.deepEqual([state.enabled, state.boards.length, state.world.decision, state.world.me, state.world.entries], [true, 3, 'off', null, []]);
  assert.deepEqual(state.world.sources.slice(1).map((s) => [s.count, s.fetched]), [[0, null], [0, null]]);
  assert.doesNotMatch(JSON.stringify(await saved()), /dee|eve/i);
});

test('Pausing Tokscale turns the world board off too and deletes everything', async (t) => {
  const { client, make, saved } = await setup(t);
  await agree(client);
  await client.command('me', 'dee');
  const state = await client.command('off');
  assert.deepEqual([state.enabled, state.boards, state.world.decision, state.world.me, state.world.entries], [false, [], 'off', null, []]);
  assert.doesNotMatch(JSON.stringify(await saved()), /dee|eve|ada/i);
  const again = make();
  assert.equal((await again.command('on')).world.decision, 'off');
  await settled(again);
});

test('A download that is under way is aborted by a no', async (t) => {
  const signals = [];
  const { client } = await setup(t, { change: { viberank: (_, url, { signal }) => {
    signals.push(signal);
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(Error('stopped'))));
  } } });
  await client.command('on');
  assert.equal((await client.command('world-on')).busy, true);
  await client.command('world-off');
  assert.equal(signals[0].aborted, true);
  const state = await settled(client);
  assert.deepEqual([state.boards.length, state.world.decision, state.world.entries], [3, 'off', []]);
});

test('Every site is asked once a day, also across restarts', async (t) => {
  const { client, make, time, asked } = await setup(t);
  await agree(client);
  client.stop();
  const next = make();
  time.now += day - 1;
  await next.command('tick');
  await settled(next);
  assert.deepEqual([asked('viberank'), asked('clawdboard')], [1, 1]);
  time.now++;
  await next.command('tick');
  await settled(next);
  assert.deepEqual([asked('viberank'), asked('clawdboard')], [2, 2]);
  // The button waits two minutes, as it does for Tokscale.
  time.now += 119999;
  await next.command('refresh');
  await settled(next);
  assert.equal(asked('clawdboard'), 2);
  time.now++;
  await next.command('refresh');
  await settled(next);
  assert.equal(asked('clawdboard'), 3);
});

test('A site that fails leaves the others standing and is named', async (t) => {
  let broken = true;
  const { client, time, asked } = await setup(t, { change: { viberank: () => { if (broken) throw Error('offline'); } } });
  let state = await agree(client);
  assert.deepEqual([state.failed, state.boards.length], [false, 3]);
  assert.deepEqual(source(state, 'viberank'), { id: 'viberank', count: 0, fetched: null, failed: true, truncated: false });
  assert.equal(source(state, 'clawdboard').failed, false);
  assert.deepEqual(state.world.entries.map(({ name }) => name), ['Ada', 'eve', 'bo']);
  // Only the site that failed is asked again, an hour later.
  const before = asked('clawdboard');
  broken = false;
  time.now += hour;
  await client.command('tick');
  state = await settled(client);
  assert.deepEqual([source(state, 'viberank').failed, asked('clawdboard')], [false, before]);
  // The copy of the same month stays when a later download fails.
  broken = true;
  time.now += day;
  await client.command('tick');
  state = await settled(client);
  assert.deepEqual([source(state, 'viberank').failed, source(state, 'viberank').count, source(state, 'viberank').fetched], [true, 2, clock + hour]);
});

test('A site that refuses is left alone for a day', async (t) => {
  const { client, time, asked } = await setup(t, { change: { clawdboard: () => new Response('', { status: 403 }) } });
  assert.equal(source(await agree(client), 'clawdboard').failed, true);
  assert.equal(asked('clawdboard'), 1);
  time.now += day - 1;
  await client.command('tick');
  await settled(client);
  assert.equal(asked('clawdboard'), 1);
});

test('A failure of Tokscale does not cost the two others', async (t) => {
  const { client } = await setup(t, { change: { tokscale: () => new Response('', { status: 500 }) } });
  const state = await agree(client);
  assert.deepEqual([state.failed, source(state, 'tokscale').failed, source(state, 'tokscale').fetched], [true, true, null]);
  assert.deepEqual(state.world.entries.map(({ name }) => name), ['ada', 'eve', 'dee', 'BO']);
});

const download = (id, options, now = () => clock) =>
  downloadSite(id, new AbortController().signal, { get: sites(options).get, now, pause: async () => {} });

test('Malformed answers are refused', async () => {
  const bad = {
    viberank: [
      (b) => { b.window = 'week'; }, (b) => { b.sort = 'cost'; }, (b) => { b.cls = 'open'; }, (b) => { b.total = '4'; }, (b) => { b.total = 5; },
      (b) => { b.total = 20001; }, (b) => { b.rows = null; }, (b) => { b.rows[0].tokens = '950'; }, (b) => { b.rows[0].tokens = -1; },
      (b) => { b.rows[0].tokens = 2 ** 53; }, (b) => { b.rows[1].tokens = 951; }, (b) => { b.rows[1].username = 'ADA'; },
      (b) => { delete b.rows[0].underReview; }, (b) => { b.rows[0] = null; }, (b) => { b.updatedAt = 'soon'; },
      // A copy that the site cached before the month began.
      (b) => { b.updatedAt = '2026-11-30T23:59:59.000Z'; }, () => Response.json(null), () => new Response('<html>'),
    ],
    clawdboard: [
      (b) => { b.period = '30d'; }, (b) => { b.sort = 'cost'; }, (b) => { b.order = 'asc'; }, (b) => { b.entries = {}; },
      (b) => { b.entries = Array.from({ length: 51 }, (_, i) => seat('u' + i, 100 - i)); }, (b) => { b.entries[0].totalTokens = 1.5; },
      (b) => { b.entries[1].totalTokens = 900; }, (b) => { b.entries[1].username = 'EVE'; }, (b) => { delete b.entries[0].activeDays; },
      // More active days than the month has had: the answer is about another month.
      (b) => { b.entries[0].activeDays = 27; }, () => Response.json([]),
    ],
  };
  for (const [id, changes] of Object.entries(bad))
    for (const [i, damage] of changes.entries())
      await assert.rejects(download(id, { change: { [id]: (body) => {
        const copy = structuredClone(body), answer = damage(copy);
        return answer ?? copy;
      } } }), `${id} ${i}`);
});

test('A handle that cannot be shown costs its own row only', async () => {
  const odd = ['<b>x</b>', null, 'a'.repeat(101), '../me', 'ünal'];
  const kept = await download('viberank', { viberank: [...odd.map((name) => row(name, 1000)), row('ada', 950)] });
  assert.deepEqual([kept.names, kept.scores], [['ada'], [950]]);
  assert.deepEqual((await download('clawdboard', { clawdboard: [seat(null, 900), seat('eve', 800, 26)] })).names, ['eve']);
});

test('Viberank is read page by page, and pages that disagree are refused', async () => {
  const many = Array.from({ length: 222 }, (_, i) => row('u' + i, 1000 - i));
  const web = sites({ viberank: many });
  const pauses = [];
  const read = await downloadSite('viberank', new AbortController().signal, { get: web.get, now: () => clock, pause: async (ms) => pauses.push(ms) });
  assert.deepEqual([read.scores.length, read.names.at(-1), read.period, read.truncated], [222, 'u221', '2026-12', false]);
  assert.deepEqual(web.calls.map(([url]) => new URL(url).searchParams.get('offset')), ['0', '200']);
  assert.equal(pauses.length, 1);
  for (const damage of [(b) => { b.total = 223; }, (b) => { b.rows[0] = many[0]; }, (b) => { b.rows.pop(); }])
    await assert.rejects(download('viberank', { viberank: many, change: { viberank: (body, url) => {
      if (url.endsWith('offset=200')) damage(body);
    } } }));
});

test('A full clawdboard page above zero has an unknown tail', async (t) => {
  const full = (last) => Array.from({ length: 50 }, (_, i) => seat('c' + i, i === 49 ? last : 1000 - i));
  assert.equal((await download('clawdboard', { clawdboard: full(0) })).truncated, false);
  assert.equal((await download('clawdboard', { clawdboard: full(1) })).truncated, true);
  assert.equal((await download('clawdboard', { clawdboard: full(1).slice(1) })).truncated, false);
  const { client, make } = await setup(t, { clawdboard: full(1) });
  assert.equal(source(await agree(client), 'clawdboard').truncated, true);
  // It is still known after a restart.
  assert.equal(source(await make().command('status'), 'clawdboard').truncated, true);
});

test('Equal handles are one entry with the higher total and every source', () => {
  assert.deepEqual(joinBoards([
    ['tokscale', { names: ['Ada', 'bo', 'cy', 'zed'], scores: [900, 700, 700, 0] }],
    ['viberank', null],
    ['clawdboard', { names: ['BO', 'ada'], scores: [800, 5] }],
  ]), [
    { name: 'Ada', score: 900, sources: ['tokscale', 'clawdboard'] },
    { name: 'BO', score: 800, sources: ['tokscale', 'clawdboard'] },
    { name: 'cy', score: 700, sources: ['tokscale'] },
  ]);
  // The names an object has by itself are ordinary handles.
  assert.deepEqual(joinBoards([['viberank', { names: ['constructor', '__proto__'], scores: [2, 1] }]]).map(({ name }) => name), ['constructor', '__proto__']);
});

test('The own handle is checked, kept on this computer only, and can be undone', async (t) => {
  const { client, make, calls } = await setup(t);
  await agree(client);
  const before = calls.length;
  assert.equal((await client.command('me', 'dee')).world.me, 'dee');
  assert.equal((await make().command('status')).world.me, 'dee');
  for (const name of ['<b>', '', 7, undefined, {}]) await assert.rejects(client.command('me', name));
  assert.equal((await client.command('status')).world.me, 'dee');
  assert.equal((await client.command('me', null)).world.me, null);
  assert.equal(calls.length, before);
});

test('A month that ends during a download is never filed under the old one', async (t) => {
  let now = Date.parse('2026-12-31T23:59:59Z');
  await assert.rejects(download('viberank', { change: { viberank: () => { now = Date.parse('2027-01-01T00:00:01Z'); } } }, () => now), /Period changed/);
  // The second try of the same run belongs to the new month.
  const { client, time } = await setup(t, { change: { clawdboard: (body) => {
    time.now = Date.parse('2027-01-01T00:00:05Z');
    return { ...body, entries: [seat('new', 5, 1)] };
  } } });
  time.now = Date.parse('2026-12-31T23:59:50Z');
  await client.command('on');
  await settled(client);
  await client.command('world-on');
  const state = await settled(client);
  assert.equal(state.world.period, '2027-01');
  // Viberank and Tokscale still had December: they are not in January's board.
  assert.deepEqual(state.world.entries, [{ name: 'new', score: 5, sources: ['clawdboard'] }]);
  assert.deepEqual(state.world.sources.map((s) => s.fetched !== null), [false, false, true]);
});

test('A damaged world part of the saved state costs that part only', async (t) => {
  const on = (sitesSaved, extra = {}) => from0110({ world: { decision: 'on', me: null, sites: sitesSaved, ...extra } });
  const good = { last: clock, next: clock + day, failed: false, board: { period: '2026-12', fetched: clock, names: ['dee'], scores: [70], truncated: false } };
  for (const [world, decision, names] of [
    ['x', 'undecided', []], [{ decision: 'maybe' }, 'undecided', []],
    [on({ viberank: good, clawdboard: { ...good, board: { ...good.board, scores: [-1] } } }).world, 'on', ['dee', 'u0', 'u1']],
    [on({ viberank: { ...good, board: { ...good.board, names: ['<b>'] } } }, { me: '<b>' }).world, 'on', ['u0', 'u1']],
  ]) {
    const { client } = await setup(t, {}, from0110({ world }));
    const state = await client.command('status');
    assert.deepEqual([state.enabled, state.world.decision, state.world.me], [true, decision, null]);
    assert.deepEqual(state.world.entries.map(({ name }) => name), names);
  }
});

const entries = [
  { name: 'Ada', score: 900, sources: ['tokscale', 'viberank'] },
  { name: 'bo', score: 700, sources: ['tokscale'] },
  { name: 'cy', score: 700, sources: ['viberank'] },
  { name: 'dee', score: 100, sources: ['clawdboard'] },
];
const known = ['tokscale', 'viberank', 'clawdboard'].map((id) => ({ id, count: 1, fetched: clock, failed: false, truncated: false }));
const world = (extra = {}) => ({ decision: 'on', period: '2026-12', me: null, sources: known, entries, ...extra });

test('The place counts higher totals, shares ties and includes the local entry in the field', () => {
  const place = (total, extra, source) => {
    const { position, size, tied, ahead } = worldStandings(world(extra), total, source);
    return [position, size, tied, ahead];
  };
  assert.deepEqual(place(700), [2, 5, 3, 25]);
  assert.deepEqual(place(1000), [1, 5, 1, 100]);
  assert.deepEqual(place(1), [5, 5, 1, 0]);
  assert.deepEqual(place(0), [null, 4, 0, null]);
  assert.deepEqual(place(700, {}, 'tokscale'), [2, 3, 2, 0]);
  const { rows } = worldStandings(world(), 700);
  assert.deepEqual(rows.map(({ rank, name, local }) => [rank, local ? 'YOU' : name]), [[1, 'Ada'], [2, 'YOU'], [2, 'bo'], [2, 'cy'], [5, 'dee']]);
});

test('The own public row is left out only while the local entry is inserted', () => {
  const mine = worldStandings(world({ me: 'ADA' }), 800);
  assert.deepEqual([mine.position, mine.size, mine.rows.some(({ name }) => name === 'Ada')], [1, 4, false]);
  const alone = worldStandings(world({ me: 'ADA' }), 0);
  assert.deepEqual([alone.position, alone.size, alone.rows[0].name], [null, 4, 'Ada']);
});

test('An unknown tail and a missing site show in the standings they belong to', () => {
  const cut = world({ sources: known.map((s) => ({ ...s, truncated: s.id === 'clawdboard' })) });
  assert.deepEqual([worldStandings(cut, 700).atBest, worldStandings(cut, 700).ahead], [true, null]);
  assert.equal(worldStandings(cut, 700, 'tokscale').atBest, false);
  const gone = world({ sources: known.map((s) => (s.id === 'viberank' ? { ...s, fetched: null } : s)) });
  assert.deepEqual(worldStandings(gone, 700).missing, ['viberank']);
  assert.deepEqual(worldStandings(gone, 700, 'tokscale').missing, []);
});

test('The view shows the first rows and those around the own place, once each', () => {
  const list = Array.from({ length: 30 }, (_, i) => ({ rank: i + 1, name: 'u' + i, local: i === 20 }));
  const ranks = (rows) => rows.map((r) => r?.rank ?? null);
  assert.deepEqual(ranks(around(list)), [1, 2, 3, 4, 5, null, 18, 19, 20, 21, 22, 23, 24]);
  assert.deepEqual(ranks(around(list.map((r, i) => ({ ...r, local: i === 7 })))), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  assert.deepEqual(ranks(around(list.map((r) => ({ ...r, local: false })))), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.deepEqual(ranks(around(list.slice(0, 3))), [1, 2, 3]);
});

test('The picture names its board, its sites and what is missing', () => {
  const card = (state, total, source = '') => worldCard(state, worldStandings(state, total, source), total, false, source);
  const whole = card(world(), 700);
  assert.deepEqual([whole.mark, whole.period, whole.place, whole.about], ['GLOBAL BOARD', '2026-12', '#2 / 5', 'Three public leaderboards, not every AI user']);
  assert.equal(whole.foot, 'tokscale.ai · viberank.app · clawdboard.ai   /   2026-12-25 06:00 UTC');
  const one = card(world(), 700, 'viberank');
  assert.deepEqual([one.mark, one.about, one.foot.split(' ')[0]], ['GLOBAL BOARD  /  VIBERANK ONLY', 'One public leaderboard, not every AI user', 'viberank.app']);
  const gone = card(world({ sources: known.map((s) => (s.id === 'viberank' ? { ...s, fetched: null } : s)) }), 700);
  assert.deepEqual([gone.about, gone.note], ['Two public leaderboards, not every AI user', 'Local estimate · not submitted · incomplete, without Viberank']);
  const cut = card(world({ sources: known.map((s) => ({ ...s, truncated: true })) }), 700);
  assert.deepEqual([cut.place, cut.line], ['#2 / 5+', 'AT BEST   ·   700 TOKENS']);
  // Beyond the first ten the local row follows them.
  const long = world({ entries: Array.from({ length: 20 }, (_, i) => ({ name: 'u' + i, score: 100 - i, sources: ['tokscale'] })) });
  assert.deepEqual(card(long, 5).rows.map(({ rank }) => rank), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 21]);
});

test('Profile links stay on the three sites', () => {
  assert.equal(profileLink('tokscale', 'ada'), 'https://tokscale.ai/u/ada');
  assert.equal(profileLink('viberank', 'ada'), 'https://www.viberank.app/profile/ada');
  assert.equal(profileLink('clawdboard', '../x?y'), 'https://clawdboard.ai/user/..%2Fx%3Fy');
});

test('The Global board keeps a place history of its own', () => {
  const store = new Map();
  const storage = { getItem: (key) => store.get(key), setItem: (key, value) => store.set(key, value) };
  const result = { period: '2026-12', rank: 3, size: 100, tied: 1, local: true };
  recordSeason(storage, seasonResult(result));
  recordSeason(storage, seasonResult({ ...result, rank: 9, size: 900, global: true }));
  assert.deepEqual([...store.keys()], ['league/seasons/v1/local/month', 'league/seasons/v1/global/month']);
  assert.equal(JSON.parse(store.get('league/seasons/v1/global/month'))['2026-12'].best, 9);
});

/** One request to the route with a body, as a page of `origin` sends it. */
async function post(path, body, { origin = 'http://127.0.0.1:4317', method = 'POST', headers, remoteAddress = '127.0.0.1' } = {}) {
  const asked = [], reply = {};
  const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(body)]), {
    method, headers: headers ?? { origin, 'x-league-local': 'scan' }, socket: { remoteAddress } });
  await serveLeague(req, { setHeader() {}, writeHead(status) { reply.status = status; }, end(text = '') { reply.body = String(text); } },
    new URL('http://127.0.0.1:4317/league/tokscale/' + path),
    { board: { command: async (...args) => { asked.push(args); return { enabled: true, boards: [] }; } } });
  return { status: reply.status, asked };
}

test('The new actions answer this page on this computer only', async () => {
  for (const [path, body] of [['world-on'], ['world-off'], ['me', '{"name":"ada"}']]) {
    for (const wrong of [
      { origin: 'https://elsewhere.example' }, { origin: 'http://localhost:3000' }, { headers: { origin: 'http://127.0.0.1:4317' } },
      { headers: { 'x-league-local': 'scan' } }, { remoteAddress: '192.168.1.9' },
    ]) assert.deepEqual(await post(path, body, wrong), { status: 403, asked: [] }, path + JSON.stringify(wrong));
    assert.equal((await post(path, body, { method: 'GET' })).status, 405);
  }
  assert.deepEqual(await post('world-on'), { status: 200, asked: [['world-on']] });
  assert.deepEqual(await post('world-off'), { status: 200, asked: [['world-off']] });
  assert.deepEqual(await post('me', '{"name":"ada"}'), { status: 200, asked: [['me', 'ada']] });
  assert.deepEqual(await post('me', '{"name":null}'), { status: 200, asked: [['me', null]] });
  for (const body of [undefined, '', 'ada', 'null', '{}', '{"name":7}', '{"name":"<b>"}', '{"name":"' + 'a'.repeat(101) + '"}', JSON.stringify({ name: 'ada', pad: 'x'.repeat(5000) })])
    assert.deepEqual(await post('me', body), { status: 400, asked: [] }, String(body).slice(0, 40));
});

test('Viberank rejects cross-page ranking regressions, oversized responses and invalid updatedAt types', async () => {
  const many = Array.from({ length: 222 }, (_, i) => row('u' + i, 1000 - i));
  // Page 2 starts with score higher than page 1 last row (801): cross-page regression must be rejected.
  await assert.rejects(download('viberank', {
    viberank: many,
    change: {
      viberank: (body, url) => {
        if (url.endsWith('offset=200')) body.rows[0] = row('u200', 999);
      },
    },
  }), /Invalid ranking/);
  // Numeric updatedAt (non-string) is rejected.
  await assert.rejects(download('viberank', {
    change: { viberank: (body) => { body.updatedAt = clock; } },
  }), /Another month/);
  // Oversized response rejected before buffering.
  await assert.rejects(download('clawdboard', {
    change: { clawdboard: () => new Response('x', { headers: { 'Content-Length': String(5 * 1024 * 1024) } }) },
  }), /Response too large/);
  // Extra fields on tokscale/me are rejected.
  assert.deepEqual(await post('me', '{"name":"ada","extra":1}'), { status: 400, asked: [] });
});

test('Empty or missing filtered Global site yields no rank and never crashes worldCard', () => {
  const missingVibe = world({
    entries: [{ name: 'Ada', score: 900, sources: ['tokscale'] }],
    sources: known.map((s) => (s.id === 'viberank' ? { ...s, fetched: null } : s)),
  });
  const standing = worldStandings(missingVibe, 500, 'viberank');
  assert.equal(standing.position, null);
  assert.deepEqual(standing.rows, []);
  const card = worldCard(missingVibe, standing, 500, false, 'viberank');
  assert.equal(card.place, 'TOP 10');
  assert.doesNotMatch(card.about, /undefined/);
  // When only the user's marked handle exists on a site, local insertion leaves no field to rank against.
  const alone = worldStandings(world({ entries: [{ name: 'Ada', score: 900, sources: ['tokscale'] }], me: 'ada' }), 500, 'tokscale');
  assert.equal(alone.position, null);
  assert.deepEqual(alone.rows, []);
});
