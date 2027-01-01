import { seasonResult, recordSeason } from '../collector/league/challenge.mjs';
import { createTokscale, downloadBoard } from '../collector/league/tokscale.mjs';
import { publicBoards } from '../collector/league/atlas/atlas.mjs';
import { standings } from '../collector/league/tokscale-view.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdir, mkdtemp, writeFile, rm, readFile, symlink } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { scan, serveLeague } from '../collector/league/route.mjs';
import {
  merge,
  modelBucket,
  boardSources as sources,
  periods,
  submission,
  summarize,
  compact,
} from '../collector/league/stats.mjs';
import worker, { validScore } from '../league/worker.mjs';
import { DatabaseSync } from 'node:sqlite';

const now = Date.now();
const [today, month] = periods(now);
const fixture = {
  date: today,
  source: 'codex',
  model: 'gpt-5.4',
  key: 'b'.repeat(32),
  total: 1234567,
  cache: 43000,
  output: 60000,
  write: 0,
};
const snapshot = { version: 1, rows: [fixture] };

test('Open League reuses in-flight reads, isolates periods and retries only when asked', async () => {
  let time = 0;
  const calls = [], renders = [];
  const load = publicBoards((key) => {
    calls.push(key);
    if (calls.length === 2) throw Error('offline');
    return { key, version: calls.length };
  }, (key) => renders.push(key), () => time);
  const settle = () => new Promise(resolve => setImmediate(resolve));
  const first = load('2026-12');
  assert.equal(load('2026-12', true), first);
  assert.equal(first.loading, true);
  const other = load('2026-11');
  await settle();
  assert.equal(first.result.key, '2026-12');
  assert.equal(other.failed, true);
  assert.equal(load('2026-11'), other);
  assert.equal(load('2026-12'), first);
  assert.deepEqual(calls, ['2026-12', '2026-11']);
  const retry = load('2026-11', true);
  time += 61000;
  const fresh = load('2026-12');
  assert.equal(fresh.result, first.result);
  await settle();
  assert.equal(retry.result.key, '2026-11');
  assert.equal(fresh.result.version, 4);
  assert.deepEqual(renders, calls);
});

test('League UTC rollover, mirrored devices and incomplete coverage', () => {
  assert.deepEqual(periods(Date.parse('2026-01-01T00:00Z')), [
    '2026-01-01',
    '2026-01',
    '2025-12',
  ]);
  const newer = { ...fixture, total: fixture.total + 100 };
  const extra = {
    ...fixture,
    key: 'e'.repeat(32),
    cache: null,
    model: 'other',
  };
  const data = merge([
    snapshot,
    snapshot,
    { version: 1, rows: [newer, extra] },
  ]);
  const s = summarize(data, month);
  assert.equal(s.total, newer.total + extra.total);
  assert.equal(s.priced, newer.total);
  assert.equal(s.unknown, extra.total);
  assert.equal(s.output, fixture.output);
  assert.equal(s.cache, fixture.cache);
  assert.throws(() =>
    merge([{ version: 1, rows: [{ ...fixture, total: -1 }] }]),
  );
  assert.throws(() => submission({ ...s, partial: true }, 'Power'));
  const score = submission(
    { ...s, prompt: 'private', model: 'do not send' },
    'Power',
  );
  assert.deepEqual(score, { period: month, tier: 'Power', thousands: 2469 });
  assert(validScore(score, now));
  for (const rejected of [
    { prompt: 'hi' },
    { thousands: 0 },
    { thousands: 1.3 },
    { tier: 'team' },
    { period: '1995-01' },
  ])
    assert(!validScore({ ...score, ...rejected }, now));
});

test('League scans synthetic deltas, cache creation and replay without disclosing paths or messages', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'league-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { CODEX_HOME: root, CLAUDE_CONFIG_DIR: root };
  const timestamp = new Date(now).toISOString();
  async function add(directory, records) {
    await mkdir(join(root, directory), { recursive: true });
    await writeFile(
      join(root, directory, 'sensitive.jsonl'),
      records.map((r) => JSON.stringify({ timestamp, ...r })).join('\n'),
    );
  }
  const turn = {
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        last_token_usage: { total_tokens: 12000 },
        total_token_usage: {
          total_tokens: 12000,
          input_tokens: 10000,
          cached_input_tokens: 7000,
          output_tokens: 2000,
          reasoning_output_tokens: 1000,
        },
      },
    },
  };
  await add('sessions', [
    { type: 'turn_context', payload: { model: 'gpt-5.4' } },
    turn,
    turn,
  ]);
  const msg = {
    type: 'assistant',
    sessionId: 'sensitive',
    requestId: 'sensitive',
    message: {
      id: 'sensitive',
      content: 'sensitive',
      model: 'claude-sonnet-4-6',
      usage: {
        input_tokens: 100,
        cache_creation_input_tokens: 250,
        cache_read_input_tokens: 450,
        output_tokens: 200,
      },
    },
  };
  await add('projects', [msg, msg]);
  const file = merge(
    [await scan('codex', env, now), await scan('claude', env, now)],
    now,
  );
  assert(!JSON.stringify(file).includes('sensitive'));
  const r = summarize(file, today);
  assert.equal(r.total, 13000);
  assert.equal(r.cache, 7450);
  assert.equal(r.output, 2200);
  assert.equal(r.write, 250);
  assert.equal(r.fresh, 3100);
  assert.equal(r.priced, r.total);
  assert(
    Math.abs(
      r.value -
        (3000 * 2.5 +
          7000 * 0.25 +
          2000 * 15 +
          100 * 3 +
          250 * 3.75 +
          450 * 0.3 +
          200 * 15) /
          1e6,
    ) < 1e-9,
  );
  assert.deepEqual(
    (await scan('claude', { ...env, USAGE_HUB_CLAUDE_LOG_ESTIMATE: '0' }, now))
      .rows,
    [],
  );
});

test('League scanner rejects ambient requests and foreign origins before file access', async () => {
  for (const path of ['scan/codex', 'tokscale/on']) {
    const url = new URL('http://127.0.0.1:4317/league/' + path);
    for (const headers of [
      {},
      { origin: 'https://elsewhere.example', 'x-league-local': 'scan' },
      { origin: url.origin },
    ]) {
      const res = {
        setHeader() {},
        writeHead(status) {
          assert.equal(status, 403);
        },
        end() {},
      };
      await serveLeague(
        { headers, method: 'POST', socket: { remoteAddress: '127.0.0.1' } },
        res,
        url,
      );
    }
  }
});

test('The dashboard can stop the public downloads, and ask for nothing else', async () => {
  const origin = 'http://localhost:3000';
  const asked = [];
  const board = { command: async (action) => { asked.push(action); return { enabled: false, boards: [] }; } };
  for (const [path, status, allowed] of [['tokscale/off', 200, origin], ['tokscale/on', 403], ['scan/codex', 403]]) {
    const reply = { headers: {} };
    await serveLeague(
      { headers: { origin, 'x-league-local': 'scan' }, method: 'POST', socket: { remoteAddress: '127.0.0.1' } },
      { setHeader(name, value) { reply.headers[name] = value; }, writeHead(code) { reply.status = code; }, end() {} },
      new URL('http://127.0.0.1:4317/league/' + path),
      { board },
    );
    assert.equal(reply.status, status, path);
    assert.equal(reply.headers['Access-Control-Allow-Origin'], allowed, path);
  }
  assert.deepEqual(asked, ['off']);
});

// One request to the League route as the page sends it, answered by `get` in
// place of the public services.
async function leagueRoute(path, get, board = { command: async () => ({ enabled: true, boards: [] }) }, method = 'POST') {
  const url = new URL('http://127.0.0.1:4317/league/' + path);
  const reply = { status: 0, body: '', headers: {} };
  await serveLeague(
    { headers: { origin: url.origin, 'x-league-local': 'scan' }, method, socket: { remoteAddress: '127.0.0.1' } },
    { setHeader() {}, writeHead(status, headers) { reply.status = status; reply.headers = headers; }, end(body = '') { reply.body = String(body); } },
    url,
    { board, get },
  );
  const json = reply.headers?.['Content-Type'] === 'application/json' && reply.body ? JSON.parse(reply.body) : null;
  return { status: reply.status, headers: reply.headers, json };
}

test('A count is shortened by rounding, as the League view shortens it', () => {
  assert.deepEqual([8249999, 999950, 999995, 9999, 999].map(compact), ['8.25M', '999.95K', '1M', '10K', '999']);
});

test('The League route answers HEAD for its files and names a wrong method or path', async () => {
  const ask = (path, method) => leagueRoute(path, undefined, undefined, method);
  for (const method of ['GET', 'HEAD']) assert.equal((await ask('style.css', method)).status, 200);
  for (const [path, type] of [
    ['medals.webp','image/webp'], ['medals.json','application/json'],
    ['atlas/circle-background.html','text/html'],
    ...['atlas/circle-background','atlas/circle-live','medals','atlas/medal-geometry','atlas/medal-viewer','atlas/medal-renderer']
      .map(name => [name+'.mjs','text/javascript']),
  ]) {
    const file = await ask(path, 'HEAD');
    assert.equal(file.status, 200, path);
    assert.equal(file.headers['Content-Type'].split(';')[0], type);
  }
  const posted = await ask('style.css', 'POST');
  assert.deepEqual([posted.status, posted.headers.Allow, posted.json], [405, 'GET, HEAD', { error: 'method_not_allowed' }]);
  const fetched = await ask('tokscale/status', 'GET');
  assert.deepEqual([fetched.status, fetched.headers.Allow], [405, 'POST']);
  assert.deepEqual([(await ask('scan/nothing', 'POST')).status, (await ask('nothing.css', 'GET')).json], [404, { error: 'not_found' }]);
});

test('A live board page is passed on only with whole page counts', async () => {
  const users = [{ username: 'ada', totalTokens: 9000, totalCost: 1.5 }, { username: 'bo', totalTokens: 4000, totalCost: 'free' }];
  const page = (pagination) => leagueRoute('page/all/1', async () =>
    Response.json({ users, pagination, period: 'all', sortBy: 'tokens' }));
  const whole = { page: 1, limit: 100, totalUsers: 2, totalPages: 1 };
  assert.deepEqual((await page({ ...whole, hasNext: false })).json, {
    users: [{ username: 'ada', totalTokens: 9000, totalCost: 1.5 }, { username: 'bo', totalTokens: 4000 }],
    pagination: whole, period: 'all', sortBy: 'tokens',
  });
  for (const pagination of [undefined, { page: 1, limit: 100, totalPages: 1 }, { ...whole, totalUsers: '2' },
    { ...whole, totalPages: '1' }, { ...whole, totalUsers: -1 }, { ...whole, totalPages: 1.5 }])
    assert.equal((await page(pagination)).status, 502, JSON.stringify(pagination));
  const paused = await leagueRoute('page/all/1', () => assert.fail('A paused download asked the public board'),
    { command: async () => ({ enabled: false, boards: [] }) });
  assert.equal(paused.status, 403);
});

test('A public profile reaches the page with every field in the type it draws', async () => {
  const day = { date: '2026-05-01', totals: { tokens: 1200 } };
  const profile = (body) => leagueRoute('profile/ada', async (address) => address.endsWith('/devices')
    ? Response.json({ devices: [] }) : Response.json(body),
  { command: async () => ({ enabled: true, boards: [{ names: ['ada'] }] }) });
  const sound = await profile({
    contributions: [day], updatedAt: '2026-05-02T00:00:00Z',
    user: { username: 'ada', displayName: 'Ada L.', createdAt: '2025-01-01T00:00:00Z', rank: 7,
      avatarUrl: 'https://avatars.githubusercontent.com/u/42?v=4' },
    stats: { totalTokens: 1200, totalCost: 0.5, activeDays: 1, sessionCount: 3, submissionCount: 2 },
  });
  assert.equal(sound.status, 200);
  assert.deepEqual(sound.json.user, { username: 'ada', displayName: 'Ada L.', avatarId: '42', createdAt: '2025-01-01T00:00:00Z', rank: 7 });
  assert.deepEqual([sound.json.stats.totalTokens, sound.json.stats.totalCost, sound.json.stats.sessionCount, sound.json.stats.submissionCount], [1200, 0.5, 3, 2]);
  const bent = await profile({
    contributions: [day], updatedAt: { at: 1 },
    user: { username: 'ada', displayName: { name: 'Ada' }, createdAt: 5, rank: { place: 1 }, avatarUrl: 'https://example.com/u/42' },
    stats: { totalTokens: '1200', totalCost: -1, activeDays: 1.5, sessionCount: [3], submissionCount: {} },
  });
  assert.equal(bent.status, 200);
  assert.deepEqual(bent.json.user, { username: 'ada', displayName: null, avatarId: null, createdAt: null, rank: null });
  assert.equal(bent.json.updatedAt, null);
  assert.deepEqual(Object.values(bent.json.stats), Array(10).fill(null));
  assert.equal((await profile({ contributions: 'none' })).status, 502);
  const unseen = await leagueRoute('profile/stranger', () => assert.fail('A name from no board was looked up'));
  assert.equal(unseen.status, 403);
  assert.deepEqual(unseen.json, { error: 'forbidden' });
});

test('A public profile cannot turn its text round or claim a time that has not been', async () => {
  const { json } = await leagueRoute('profile/ada', async (address) => address.endsWith('/devices')
    ? Response.json({ devices: [{ displayName: '\u202egnp.exe', lastSubmittedAt: '2099-12-31T23:59:00Z' }] })
    : Response.json({
      contributions: [], updatedAt: '2099-12-31T23:59:00Z',
      user: { username: 'ada', displayName: 'A\u202edmin\u0007', createdAt: '1969-01-01T00:00:00Z' },
      modelUsage: [{ model: 'gpt\u2066-5.5', tokens: 10, percentage: 250 }],
    }),
  { command: async () => ({ enabled: true, boards: [{ names: ['ada'] }] }) });
  assert.deepEqual([json.user.displayName, json.user.createdAt, json.updatedAt], ['Admin', null, null]);
  assert.deepEqual(json.modelUsage, [{ model: 'gpt-5.5', tokens: 10, cost: null, percentage: null }]);
  assert.deepEqual([json.devices[0].displayName, json.devices[0].lastSubmittedAt], ['gnp.exe', null]);
});

test('BurnBoard offers every scan source exactly once, with no logs selected by default', async () => {
  const html = await readFile(new URL('../collector/league/index.html', import.meta.url), 'utf8');
  const picker = html.match(/<section id="choose">([\s\S]*?)<\/section>/)[1];
  const inputs = [...picker.matchAll(/<input\b[^>]*>/g)].map(([tag]) => tag);
  for (const id of Object.keys(sources)) {
    const matches = inputs.filter((tag) => tag.includes(`id="${id}"`));
    assert.equal(matches.length, 1, id);
    assert.match(matches[0], /type="checkbox"/);
    assert.doesNotMatch(matches[0], /\bchecked\b|\bdisabled\b/);
  }
});

test('All BurnBoard scan routes read locally and respect the OpenCode provider switch', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'burnboard-scans-'));
  const keys = ['HOME', 'USERPROFILE', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'KIMI_CODE_HOME', 'XDG_DATA_HOME',
    'GEMINI_CLI_HOME', 'QWEN_HOME', 'COMMANDCODE_HOME', 'USAGE_HUB_DISABLE_PROVIDERS', 'USAGE_HUB_PROVIDERS'];
  const before = new Map(keys.map((key) => [key, process.env[key]]));
  t.after(async () => {
    for (const [key, value] of before) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(home, { recursive: true, force: true });
  });
  for (const key of keys) delete process.env[key];
  process.env.HOME = process.env.USERPROFILE = home;
  const local = (id) => leagueRoute('scan/' + id, () => assert.fail('A scan asked a public service'));
  for (const id of Object.keys(sources)) {
    const { status, json } = await local(id);
    assert.equal(status, 200, id);
    assert.deepEqual(json.rows, [], id);
  }
  for (const id of ['opencode-local', 'opencode']) {
    process.env.USAGE_HUB_DISABLE_PROVIDERS = id;
    assert.equal((await local('opencode')).status, 403, id);
  }
  process.env.USAGE_HUB_PROVIDERS = 'codex; opencode-local';
  assert.equal((await local('opencode')).status, 403);
  delete process.env.USAGE_HUB_DISABLE_PROVIDERS;
  assert.equal((await local('claude')).status, 403);
  assert.equal((await local('codex')).status, 200);
  assert.equal((await local('opencode')).status, 200);
});

test('A League scan reads every account of the source and names no account', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'league-accounts-'));
  const before = { HOME: process.env.HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
  t.after(async () => {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(home, { recursive: true, force: true });
  });
  process.env.HOME = home;
  delete process.env.CLAUDE_CONFIG_DIR;
  const turn = (id, output_tokens) => JSON.stringify({
    timestamp: new Date(now).toISOString(), type: 'assistant', sessionId: id, requestId: id,
    message: { id, model: 'claude-sonnet-4-6', usage: { input_tokens: 100, output_tokens } },
  });
  for (const [folder, id, output] of [['.claude', 'own', 200], ['.claude-team', 'team', 700]]) {
    await mkdir(join(home, folder, 'projects'), { recursive: true });
    await writeFile(join(home, folder, 'projects', id + '.jsonl'), turn(id, output));
  }
  await mkdir(join(home, '.usage-hub'));
  await writeFile(join(home, '.usage-hub', 'desktop-connections.json'), JSON.stringify({ version: 1, sources: {
    claude: { accounts: [{ key: 'team', alias: 'Northwind', values: { CLAUDE_CONFIG_DIR: join(home, '.claude-team') } }] },
  } }));
  const { status, json } = await leagueRoute('scan/claude', () => assert.fail('A scan asked a public service'));
  assert.equal(status, 200);
  // Scans asked for at the same moment wait their turn. None is refused.
  const together = await Promise.all(['claude', 'claude', 'codex'].map((source) => leagueRoute('scan/' + source)));
  assert.deepEqual(together.map((answer) => answer.status), [200, 200, 200]);
  assert.deepEqual(together[1].json.rows, json.rows);
  assert.deepEqual(json.rows.map((row) => row.total).sort(), [300, 800]);
  assert.equal(new Set(json.rows.map((row) => row.key)).size, 2);
  assert.doesNotMatch(JSON.stringify(json), /Northwind|team|claude-team/);
});

test('League SQL enforces self-only replacement, ties, minimum population, group isolation and withdrawal', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(
    await readFile(new URL('../league/schema.sql', import.meta.url), 'utf8'),
  );
  const env = {
    LIMIT: { limit: async () => ({ success: true }) },
    LEAGUE: {
      prepare(sql) {
        const stmt = db.prepare(sql);
        return {
          bind(...values) {
            return {
              first: () => stmt.get(...values),
              all: () => stmt.all(...values),
              run: () => stmt.run(...values),
            };
          },
        };
      },
      batch: async (stmts) => stmts.map((s) => ({ results: s.all() })),
    },
  };
  async function call(id, method, score, tier = 'Private') {
    const body = score ? JSON.stringify(score) : undefined;
    const headers = {
      Origin: 'http://127.0.0.1:4317',
      'Content-Type': 'application/json',
      'Content-Length': String(body?.length ?? 0),
    };
    if (id)
      headers.Authorization = 'Bearer ' + id.toString(16).padStart(64, '0');
    const req = new Request(
      'https://example.org/v1/league?period=' + today + '&tier=' + tier,
      { method, headers, body },
    );
    return worker.fetch(req, env);
  }
  const score = { period: today, tier: 'Power', thousands: 100 };
  assert.equal((await call(0, 'PUT', score)).status, 401);
  assert.equal((await call(1, 'PUT', { ...score, email: 'no' })).status, 400);
  for (let i = 1; i <= 20; i++)
    assert.equal(
      (await call(i, 'PUT', { ...score, thousands: 100 + i })).status,
      200,
    );
  await call(1, 'PUT', { ...score, thousands: 120, tier: 'Private' });
  const board = await (await call(1, 'GET')).json();
  assert.equal(board.size, 20);
  assert.deepEqual(board.personal, {
    place: 1,
    thousands: 120,
    tied: 2,
    top: 10,
  });
  assert.equal(board.leaders, undefined);
  assert.deepEqual(board.cuts, []);
  for (let i=2;i<=11;i++) await call(i, 'PUT', {...score,thousands:10});
  const view = await (await call(0,'GET')).json();
  assert.deepEqual(view, {size:20,personal:null,cuts:[{lessThan:20,below:10}]});
  assert(!JSON.stringify(board).includes('owner'));
  assert.deepEqual(await (await call(1, 'GET', null, 'Power')).json(), {
    limited: true,
    minimum: 20,
  });
  assert.equal((await call(1, 'DELETE')).status, 200);
  assert.equal((await (await call(2, 'GET')).json()).limited, true);
});

test('Kimi and Antigravity count real components once and keep local labels off the wire', async t => {
  const HOME = await mkdtemp(join(tmpdir(), 'league-'));
  t.after(() => rm(HOME, {recursive:true, force:true}));
  const root = join(HOME,'.kimi-code','sessions','private-session');
  await mkdir(root,{recursive:true});
  const e = {type:'usage.record',time:now,model:'kimi-code/k3.1-pro',usage:{
    inputOther:100,inputCacheRead:500,inputCacheCreation:50,output:100,
  }};
  await writeFile(join(root,'wire.jsonl'),[e,{...e,type:'context'}, {...e,model:'private-alias'}].map(x=>JSON.stringify(x)).join('\n'));
  const kimi = await scan('kimi',{HOME},now);
  // Sessions behind a link are not read, and the report says that it is not whole.
  const linked = join(HOME,'linked');
  await mkdir(linked);
  await symlink(join(HOME,'.kimi-code','sessions'),join(linked,'sessions'));
  assert.deepEqual(await scan('kimi',{HOME,KIMI_CODE_HOME:linked},now),{version:1,rows:[],partial:true});
  assert.equal(kimi.partial,false);
  assert.equal(kimi.rows.length,2);
  assert(!JSON.stringify(kimi).includes('private'));
  // The folder the Kimi source itself reads from, when it has been moved.
  const moved = join(HOME,'moved');
  await mkdir(join(moved,'sessions','one'),{recursive:true});
  await writeFile(join(moved,'sessions','one','wire.jsonl'),JSON.stringify({...e,usage:{inputOther:7,output:1}}));
  const elsewhere = await scan('kimi',{HOME,KIMI_CODE_HOME:moved},now);
  assert.deepEqual(elsewhere.rows.map(r=>r.total),[8]);
  const agy = join(HOME,'.gemini','antigravity-cli','conversations');
  await mkdir(agy,{recursive:true});
  const variable = n => n < 128 ? [n] : [128 + n % 128, ...variable(Math.floor(n/128))];
  const message = fields => Buffer.concat(Object.entries(fields).map(([key,value])=>{
    if(typeof value === 'number') return Buffer.from([...variable(key*8), ...variable(value)]);
    const b = Buffer.from(value);
    return Buffer.concat([Buffer.from([...variable(key*8+2), ...variable(b.length)]), b]);
  }));
  const db = new DatabaseSync(join(agy,'private.db'));
  db.exec('CREATE TABLE steps(step_type INTEGER,metadata BLOB); CREATE TABLE gen_metadata(idx INTEGER,data BLOB)');
  db.prepare('INSERT INTO steps VALUES(15,?)').run(message({1:message({1:Math.floor(now/1000)}),9:message({11:'private-id'})}));
  const chat = message({19:'gemini-3.5-flash',4:message({2:400,3:120,4:40,5:900,9:100,10:20,11:'private-id'})});
  for(const idx of [1,2]) db.prepare('INSERT INTO gen_metadata VALUES(?,?)').run(idx,message({1:chat}));
  db.close();
  const before = await readFile(join(agy,'private.db'));
  const file = await scan('antigravity',{HOME},now);
  assert.deepEqual(await readFile(join(agy,'private.db')),before);
  assert(!JSON.stringify(file).includes('private'));
  assert.equal(file.partial,false);
  assert.equal(file.rows[0].reasoning,100);
  const combined = summarize(merge([file,kimi,file,kimi],now),month);
  assert.deepEqual(combined.byModel,{'gemini-3.5-flash':1460,'kimi-k3.1-pro':750,other:750});
  assert.equal(combined.total,2960);
  assert.equal(combined.cache,1900);
  assert.equal(combined.output,320);
  assert.equal(combined.write,140);
  assert.equal(combined.priced,2210);
  assert.deepEqual(submission(combined,'Private'),{period:month,thousands:2,tier:'Private'});
  await writeFile(join(agy,'bad.db'),'corrupt');
  assert.equal((await scan('antigravity',{HOME},now)).partial,true);
  assert.throws(()=>merge([{version:1,rows:[{...fixture,model:'private-alias'}]}]));
});

test('League levels use raw period tokens across 8 tiers, badges require distinct sources, days and known models', async () => {
  const { awards } = await import('../collector/league/awards.mjs');
  for (const [total, level] of [
    [0, 0], [1, 1], [99999999, 1], [100000000, 2], [999999999, 2], [1e9, 3], [9999999999, 3],
    [1e10, 4], [49999999999, 4], [5e10, 5], [99999999999, 5], [1e11, 6], [499999999999, 6],
    [5e11, 7], [999999999999, 7], [1e12, 8], [2.5e12, 8],
  ]) {
    assert.equal(awards([{ ...fixture, total }], month).level, level);
  }
  assert.equal(awards([{ ...fixture, total: 2.5e12 }], month).multiplier, 2.5);
  assert.equal(awards([{ ...fixture, total: 1e12 }], month).multiplier, null);

  const rows = Array.from({ length: 7 }, (_, i) => ({
    date: '2026-01-0' + (i + 1), source: ['kimi', 'codex', 'antigravity'][i % 3],
    model: ['kimi-k3', 'gpt-5.4', 'gemini-3.5-flash'][i % 3], total: 2e9,
  }));
  const all = awards(rows, '2026-01');
  assert.equal(all.level, 4);
  assert.equal(all.longest, 7);
  assert.equal(all.totalCount, 37);
  assert.equal(all.showcase.length, 6);
  assert.equal(all.badges.filter((b) => b[1]).length, 6);
  const byId = (res, id) => res.achievements.find((a) => a.id === id);
  assert.equal(byId(all, 'polyglot').earned, true);
  assert.equal(byId(all, 'orbit').earned, true);
  assert.equal(byId(all, 'momentum').earned, true);
  assert.equal(byId(all, 'titan').earned, true);
  assert.equal(byId(all, 'streak_1b_5d').earned, true);

  const gap = awards(rows.filter((_, i) => i !== 3).map((r) => ({ ...r, model: 'other' })), '2026-01');
  assert.equal(byId(gap, 'polyglot').earned, false);
  assert.equal(byId(gap, 'momentum').earned, false);
  assert.equal(byId(gap, 'orbit').earned, true);

  assert.equal(awards(rows, '2026-02').level, 0);
  assert.equal(awards(rows, '2026-02').lifetimeTotal, 14e9);
  const singleDay = awards(rows, '2026-01-01');
  assert.equal(byId(singleDay, 'polyglot').earned, false);
  assert.equal(byId(singleDay, 'orbit').earned, false);
  assert.equal(byId(singleDay, 'giga_day').earned, true);
  assert.equal(byId(singleDay, 'titan').earned, true);
  assert.deepEqual(submission({ ...summarize(snapshot, month), awards: all }, 'Private'), { period: month, thousands: 1234, tier: 'Private' });
});

test('Aggregate cuts never expose groups of fewer than five entries', async () => {
  const { distribution } = await import('../league/worker.mjs');
  assert.deepEqual(distribution(21, [
    {bucket:0,n:1}, {bucket:1,n:3}, {bucket:2,n:1}, {bucket:3,n:11}, {bucket:4,n:4}, {bucket:5,n:1}
  ]), [{lessThan:10,below:5},{lessThan:20,below:16}]);
  const notice = await worker.fetch(new Request('https://example.org/'), {});
  assert.equal(notice.status,200);
  const text = await notice.text();
  assert.match(text, /Withdraw/);
  // The notice is the same for every version, and quota is opt-in up to 1.4.1 only.
  // The 31 days hold for these snapshots. Token days can be older.
  assert.match(text, /hourly snapshots of quota percentages, prepaid balances and reset times, going back up to 31 days at each upload\. Versions up to 1\.4\.1 send them only after you turn that on\. Later versions send them after a new sign-in unless you turn it off\./);
  assert.match(text, /The service deletes these snapshots after about a month\./);
  assert.match(text, /A device stays signed in until about 90 days after it last contacted the service\./);
  const blocked = await worker.fetch(new Request('https://example.org/v1/league',{headers:{Origin:'https://example.net'}}), {});
  assert.equal(blocked.status,403);
});

const clock = Date.parse('2026-03-10T11:00Z');
function publicPage(url) {
  const params = new URL(url).searchParams;
  const page = Number(params.get('page'));
  const users = Array.from({length:page === 1 ? 100 : 1}, (_,i) => {
    const n = (page-1)*100+i;
    return {username:'u'+n,totalTokens:1000-n};
  });
  return {period:params.get('period'),sortBy:'tokens',users,
    pagination:{page,limit:100,totalPages:2,totalUsers:101}};
}

test('The bundled catalog names every model and every benchmark run', async () => {
  const catalog = JSON.parse(await readFile(new URL('../collector/league/atlas/catalog.json', import.meta.url), 'utf8'));
  const named = (x) => typeof x.name === 'string' && x.name.trim() !== '';
  assert.ok(catalog.models.length > 100 && catalog.benchmarks.length > 5);
  assert.deepEqual(catalog.models.filter((m) => !named(m) || !m.modelKey), []);
  for (const benchmark of catalog.benchmarks) {
    assert.ok(named(benchmark) && benchmark.results.length, benchmark.id);
    assert.deepEqual(benchmark.results.filter((r) => !named(r) || !Number.isFinite(r.score)), [], benchmark.id);
  }
});

test('Tokscale reads every public page independently of local rank and preserves ties', async () => {
  const calls = [];
  const get = async (url,opts) => {
    calls.push([url,opts]);
    return {ok:true,json:async()=>publicPage(url)};
  };
  const board = await downloadBoard(0,new AbortController().signal,{get,now:()=>clock,pause:async()=>{}});
  assert.equal(board.scores.length,101);
  assert.equal(board.names.length,101);
  assert.equal(board.names.at(-1),"u100");
  assert.equal(standings(board,899).position,102);
  assert.equal(standings(board,1001).position,1);
  assert.equal(standings(board,0).position,null);
  assert.deepEqual(standings(board,999).rows.slice(0,4).map(row=>row.rank),[1,2,2,4]);
  assert.equal(calls.length,2);
  for (const [i,[url,opts]] of calls.entries()) {
    assert.equal(url,'https://tokscale.ai/api/leaderboard?period=custom&from=2026-03-10&to=2026-03-10&sortBy=tokens&page='+(i+1)+'&limit=100');
    assert.equal(opts.method,'GET');
    assert.equal(opts.credentials,'omit');
    assert.equal(opts.redirect,'error');
    assert.equal(opts.headers,undefined);
    assert.equal(opts.body,undefined);
  }
  for (const corrupt of [
    b=>b.users[0].username='u1',
    b=>b.users[0].totalTokens=2000,
    b=>b.pagination.totalUsers++,
  ]) {
    await assert.rejects(downloadBoard(1,new AbortController().signal,{
      pause:async()=>{},get:async url=>{
        const page=publicPage(url);
        if(page.pagination.page===2) corrupt(page);
        return {ok:true,json:async()=>page};
      },
    }),/Invalid ranking|Inconsistent pages/);
  }
});

test('Tokscale waits for a yes, persists daily schedule, aborts and forgets on disable',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'tokscale-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  let time=clock, calls=0, hold=false, signal;
  const options={dir,now:()=>time,pause:async()=>{},get:async(url,opts)=>{
    calls++;
    if(hold) {
      signal=opts.signal;
      return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(Error('cancel'))));
    }
    return {ok:true,json:async()=>publicPage(url)};
  }};
  let client=createTokscale(options);
  assert.equal((await client.command('tick')).enabled,false);
  await client.command('refresh');
  assert.equal(calls,0);
  assert.equal((await client.command('status')).undecided,true);
  assert.equal(calls,0);
  await client.command('on');
  await client.command('on');
  assert.equal((await client.command('status')).undecided,false);
  for(let i=0;i<100 && (await client.command('status')).busy;i++)
    await new Promise(resolve=>setImmediate(resolve));
  assert.equal((await client.command('status')).boards.length,3);
  assert.equal(calls,6);
  client.stop();
  client=createTokscale(options);
  time+=86400000-1;
  assert.equal((await client.command('tick')).boards.length,2);
  assert.equal(calls,6);
  time++;
  hold=true;
  assert.equal((await client.command('tick')).busy,true);
  assert.equal(calls,7);
  await client.command('off');
  assert.equal(signal.aborted,true);
  client=createTokscale(options);
  assert.deepEqual((await client.command('tick')).boards,[]);
  const paused=await client.command('status');
  assert.deepEqual([paused.enabled,paused.undecided],[false,false]);
  assert.equal(calls,7);
});

test('Season medals include all tied places and reject unpublishable community results', () => {
  const result = {period:'2026-05',rank:1,size:100,tied:1,local:false};
  assert.equal(seasonResult(result).medal,1);
  assert.equal(seasonResult({...result,tied:2}).medal,5);
  assert.equal(seasonResult({...result,rank:5,tied:2}).medal,10);
  assert.equal(seasonResult({...result,rank:10,tied:2}).medal,undefined);
  assert.equal(seasonResult({...result,rank:100,tied:2}),null);
  assert.equal(seasonResult({...result,size:19}),null);
  assert.equal(seasonResult({...result,partial:true}),null);
  assert.equal(seasonResult({...result,local:true,partial:true}).medal,1);
});

test('Local season history keeps peak badges and distinct places, isolated by scope and interval', () => {
  const map = new Map();
  const storage = {getItem:k=>map.get(k),setItem:(k,v)=>map.set(k,v)};
  const period='2026-05-01';
  const visit = (rank,extra={})=>recordSeason(storage,seasonResult({
    period,rank,size:100,tied:1,local:true,...extra,
  }));
  assert.equal(visit(1)[period].previous,undefined);
  visit(7);
  assert.deepEqual(visit(7)[period],{rank:7,previous:1,size:100,best:1,earned:1});
  assert.equal(visit(20,{local:false})[period].best,20);
  assert.equal(visit(12,{period:'2026-05'})['2026-05'].best,12);
  assert.equal(map.size,3);
  const entries=visit(3,{period:'2026-05-02'});
  assert.equal(entries[period].rank,7);
  assert.equal(entries['2026-05-02'].previous,undefined);
  for(let day=0;day<100;day++) visit(3,{period:new Date(Date.UTC(2026,5,day+1)).toISOString().slice(0,10)});
  assert.equal(Object.keys(visit(3,{period:'2026-12-31'})).length,90);
  assert.doesNotMatch(JSON.stringify([...map]),/token|credential|username|authorization/i);
});

test('Snapshot keeps only numeric GitHub avatar references, never remote URLs',async()=>{
  const get=async url=>{
    const page=publicPage(url);
    page.users[0].totalCost=123.45;
    if(page.users[1])page.users[1].totalCost=-1;
    page.users[0].avatarUrl='https://avatars.githubusercontent.com/u/77?v=4';
    if(page.users[1])page.users[1].avatarUrl='https://avatars.githubusercontent.com.example.org/u/88';
    return {ok:true,json:async()=>page};
  };
  const board=await downloadBoard(1,new AbortController().signal,{get,now:()=>clock,pause:async()=>{}});
  assert.equal(board.costs.u0,123.45);
  assert.equal(board.costs.u1,undefined);
  assert.equal(board.avatars.u0,'77');
  assert.equal(board.avatars.u1,undefined);
  assert.ok(!JSON.stringify(board).includes('https://'));
});

test('Offline graph audit validates sums and never merges metadata or missing dates', async () => {
  const {parseAuditGraph,auditRows}=await import('../collector/league/atlas/atlas.mjs');
  const graph={
    meta:{version:'4.26.1'},summary:{totalTokens:360},mcpServers:['private'],
    contributions:[{date:today,totals:{tokens:360},clients:[{
      client:'codex',modelId:'private',
      tokens:{input:90,output:30,cacheRead:210,cacheWrite:0,reasoning:30}
    }]}],
  };
  const parsed=parseAuditGraph(graph);
  assert.deepEqual(parsed,{rows:[{source:'codex',date:today,total:360}],ignored:0});
  const bounds={start:today,end:today};
  const rows=[{date:today,source:'codex',total:600},{date:today,source:'kimi',total:200}];
  const result=auditRows(rows,parsed,bounds);
  assert.deepEqual([result.left,result.right,result.changed,result.matched,result.observed],[600,360,1,1,800]);
  assert.equal(result.list.find(x=>x.source==='kimi').delta,null);
  assert.equal(auditRows([],parsed,bounds).list[0].delta,null);
  assert.throws(()=>parseAuditGraph({...graph,contributions:[...graph.contributions,...graph.contributions]}));
  graph.contributions[0].clients[0].tokens.reasoning=-1;
  assert.throws(()=>parseAuditGraph(graph));
  graph.contributions[0].clients[0].tokens.reasoning=1;
  assert.throws(()=>parseAuditGraph(graph));
  assert.equal(rows[0].total,600);
});

test('Codex League scans archived rollouts once and compares last-turn counters without changing the score', async t=>{
  const home=await mkdtemp(join(tmpdir(),'audit-'));
  t.after(()=>rm(home,{recursive:true,force:true}));
  for(const dir of ['sessions','archived_sessions'])await mkdir(join(home,dir));
  const fields=n=>({input_tokens:n*10,cached_input_tokens:n*7,output_tokens:n*2,reasoning_output_tokens:n,total_tokens:n*12});
  const events=[10,20,20,50].map((n,i)=>JSON.stringify({
    timestamp:new Date(now-10000+i).toISOString(),type:'event_msg',
    payload:{type:'token_count',info:{total_token_usage:fields(n),last_token_usage:fields(10)}}
  })).join('\n');
  const path='rollout-00000000-1111-4222-8333-000000000000.jsonl';
  await writeFile(join(home,'archived_sessions',path),events);
  const first=await scan('codex',{CODEX_HOME:home},now,true);
  await writeFile(join(home,'sessions',path),events);
  const next=await scan('codex',{CODEX_HOME:home},now,true);
  assert.deepEqual(next,first);
  assert.equal(next.rows[0].total,600);
  assert.deepEqual(next.rows[0].check,{base:600,turns:360,compared:3,different:1,missing:0,resets:0});
  const {auditRows}=await import('../collector/league/atlas/atlas.mjs');
  const result=auditRows(next.rows,null,{start:'1970-01-01',end:today});
  assert.equal(result.list[0].delta,240);
  assert.throws(()=>merge([{version:1,rows:[{...next.rows[0],check:{...next.rows[0].check,base:999}}]}]));
});

test('A Codex turn without an output count costs the split, not the whole scan',async t=>{
  const full={input_tokens:1000,cached_input_tokens:200,output_tokens:50,reasoning_output_tokens:10,total_tokens:1050};
  const twice=Object.fromEntries(Object.entries(full).map(([k,v])=>[k,v*2]));
  const without=u=>Object.fromEntries(Object.entries(u).filter(([k])=>k!=='output_tokens'));
  for(const [turns,total] of [
    [[[full,full],[without(twice),without(full)]],2100],
    [[[{...without(full),reasoning_output_tokens:0},{...without(full),reasoning_output_tokens:0}]],1050],
  ]){
    const home=await mkdtemp(join(tmpdir(),'partial-'));
    t.after(()=>rm(home,{recursive:true,force:true}));
    await mkdir(join(home,'sessions'));
    await writeFile(join(home,'sessions','rollout-00000000-1111-4222-8333-000000000001.jsonl'),turns.map(([sum,last],i)=>JSON.stringify({
      timestamp:new Date(now-10000+i).toISOString(),type:'event_msg',
      payload:{type:'token_count',info:{total_token_usage:sum,last_token_usage:last}}
    })).join('\n'));
    const [row,...rest]=(await scan('codex',{CODEX_HOME:home},now,true)).rows;
    assert.deepEqual([row.total,row.output,row.reasoning,rest.length],[total,null,undefined,0]);
  }
});

test('A missing last count is uncovered and offsetting turn gaps stay visible',async()=>{
  const {recordTurnCheck}=await import('../collector/session-log-estimate.mjs');
  const {auditRows}=await import('../collector/league/atlas/atlas.mjs');
  let check=recordTurnCheck(null,100,90,false);
  check=recordTurnCheck(check,50,60,true);
  check=recordTurnCheck(check,30,null,false);
  const result=auditRows([{date:today,source:'Codex',total:180,check}],null,{start:today,end:today});
  assert.deepEqual([result.left,result.right,result.changed,result.list[0].missing,result.list[0].resets],[150,150,1,30,1]);
});

test('League streams Zstandard rollouts once, keeping plain session identity and handling corrupt archives', async t=>{
  const zlib=await import('node:zlib');
  const home=await mkdtemp(join(tmpdir(),'league-compressed-'));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const dir=join(home,'sessions');
  await mkdir(dir);
  const file=join(dir,'rollout-00000000-1111-4222-8333-000000000000.jsonl');
  const events=JSON.stringify({timestamp:new Date(now-1000).toISOString(),type:'event_msg',
    payload:{type:'token_count',info:{total_token_usage:{total_tokens:15000},last_token_usage:{total_tokens:15000}}}});
  const read=()=>scan('codex',{CODEX_HOME:home},now,true);
  await writeFile(file,events);
  const expected=await read();
  assert.equal(expected.rows[0].total,15000);
  if(zlib.zstdCompressSync){
    await writeFile(file+'.zst',zlib.zstdCompressSync(events));
    assert.deepEqual(await read(),expected);
    await rm(file);
    assert.deepEqual(await read(),expected);
  }
  await writeFile(join(dir,'broken.jsonl.zst'),'corrupt');
  const failed=await read();
  assert.equal(failed.partial,true);
  assert.deepEqual(failed.rows,expected.rows);
});

test('Local history retains high-water counters across rotation, rollback and corruption, with isolated scopes and erasure',async t=>{
  const {retainHistory,clearHistory}=await import('../collector/league/history.mjs');
  const {readdir,stat}=await import('node:fs/promises');
  const home=await mkdtemp(join(tmpdir(),'league-history-'));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const read=(rows,all=false,root='first')=>retainHistory('codex',{CODEX_HOME:root},{version:1,rows},now,all,home);
  const older={...fixture,date:'2001-01-01',key:'a'.repeat(32)};
  const first=await read([older,fixture],true);
  assert.deepEqual(first.retainedDates,[]);
  assert.deepEqual((await read([])).rows,[fixture]);
  assert.deepEqual((await read([],true,'second')).rows,[]);
  const more={...fixture,total:fixture.total+700};
  assert.deepEqual((await read([more])).rows,[more]);
  const reduced=await read([fixture]);
  assert.equal(reduced.partial,true);
  assert.deepEqual(reduced.retainedDates,[today]);
  assert.deepEqual(reduced.rows,[more]);
  const file=join(home,(await readdir(home)).find(x=>x.endsWith('.json')));
  if(process.platform!=='win32')assert.equal((await stat(file)).mode&0o777,0o600);
  await writeFile(file,'{');
  assert.equal((await read([],true)).rows.length,2);
  await writeFile(file,'{}');
  await writeFile(file+'.bak','{}');
  await assert.rejects(read([fixture]));
  await clearHistory('codex',{CODEX_HOME:'first'},home);
  assert.deepEqual(await readdir(home),[]);
  const kimi=(rows,env)=>retainHistory('kimi',{HOME:'home',...env},{version:1,rows},now,true,home);
  await kimi([{...fixture,source:'kimi'}],{});
  assert.deepEqual((await kimi([],{KIMI_CODE_HOME:'moved'})).rows,[]);
  assert.equal((await kimi([],{KIMI_CODE_HOME:join('home','.kimi-code')})).rows.length,1);
});

test('Model names keep their published form, and anything else stays out', () => {
  for (const name of ['gpt-5', 'gpt-5.4-mini', 'gpt-5.1-codex-max', 'gpt-5.1-codex-mini', 'gpt-4o', 'gpt-4o-mini', 'o3', 'o4-mini',
    'claude-haiku-4-5', 'claude-3-7-sonnet', 'claude-3-5-haiku', 'gemini-2.5-flash', 'gemini-2.5-flash-lite',
    'gemini-3-pro-preview', 'kimi-k3.1-pro', 'kimi-k3.2-flash'])
    assert.equal(modelBucket(name), name);
  assert.equal(modelBucket('kimi-code/k3.2-flash'), 'kimi-k3.2-flash');
  for (const name of ['acme-internal-gpt', 'gpt-5-acme', 'o3-acme', 'my-claude-3-7-sonnet', 'router/gpt-5', 'gemini-pro-team', 7])
    assert.equal(modelBucket(name), 'other');
});

test('History saved before a model had a name is not counted beside its named rows', async t => {
  const {retainHistory}=await import('../collector/league/history.mjs');
  const home=await mkdtemp(join(tmpdir(),'league-history-'));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const env={HOME:'home'},digest=x=>createHash('sha256').update(x).digest('hex');
  const row=(key,model,total)=>({date:today,source:'kimi',key:key.repeat(32),model,total,cache:0,output:0,write:0});
  // As an earlier release saved it: three sessions whose flash turns were 'other'.
  const report=merge([{version:1,rows:[row('a','other',500),row('b','other',900),row('c','other',300),row('a','kimi-k3.1-pro',100)]}],now);
  const file=join(home,'kimi-'+digest('home').slice(0,24)+'.json');
  const body=JSON.stringify({report,checksum:digest(JSON.stringify(report))});
  await writeFile(file,body);await writeFile(file+'.bak',body);
  const totals=async rows=>Object.fromEntries((await retainHistory('kimi',env,{version:1,rows},now,true,home)).rows
    .map(x=>[x.key[0]+' '+x.model,x.total]).sort());
  // a: read again in full. b: its log has shrunk since. c: its log is gone.
  const scan=[row('a','kimi-k3.2-flash',450),row('a','other',50),row('a','kimi-k3.1-pro',100),row('b','kimi-k3.2-flash',400)];
  const expected={'a kimi-k3.1-pro':100,'a kimi-k3.2-flash':450,'a other':50,'b other':900,'c other':300};
  assert.deepEqual(await totals(scan),expected);
  // Once saved under the present names, a shrunken log keeps both of its rows.
  assert.deepEqual(await totals([row('a','kimi-k3.2-flash',200)]),expected);
});

test('Profile compares adjacent equal UTC spans without inventing inactive days',async()=>{
  const {periodPulse}=await import('../collector/league/atlas/atlas.mjs');
  const rows=[['2024-02-27',500],['2024-02-28',80],['2024-03-01',100],['2024-03-03',500]]
    .map(([date,total])=>({date,total}));
  const span={start:'2024-03-01',end:'2024-03-02',id:'custom'};
  const result=periodPulse({rows},span);
  assert.equal(result.span,2);
  assert.equal(result.delta,25);
  assert.deepEqual(result.previous.days,[['2024-02-28',80]]);
  assert.equal(periodPulse({rows:[]},span),null);
  assert.equal(periodPulse({rows},{...span,id:'all'}),null);
});

test('League merge, challenge history, route and local logs harden against hostile inputs and huge lines', async (t) => {
  // Impossible calendar dates & null rows throw Invalid League row, never RangeError/TypeError.
  assert.throws(() => merge([{ version: 1, rows: [null] }]), /Invalid League row/);
  assert.throws(() => merge([{ version: 1, rows: [{ ...fixture, date: '2025-99-99' }] }]), /Invalid League row/);

  // Corrupted season history entries in storage are dropped instead of poisoning best with NaN.
  const store = new Map([['league/seasons/v1/local/month', JSON.stringify({
    '2026-01': null,
    '2026-02': { rank: 1 },
    '2026-03': { rank: 4, size: 50, best: 2 },
  })]]);
  const storage = { getItem: (k) => store.get(k), setItem: (k, v) => store.set(k, v) };
  const recorded = recordSeason(storage, seasonResult({ period: '2026-04', rank: 5, size: 100, tied: 1, local: true }));
  assert.equal(recorded['2026-01'], undefined);
  assert.equal(recorded['2026-02'], undefined);
  assert.equal(recorded['2026-03'].best, 2);
  assert.equal(recorded['2026-04'].best, 5);

  // Page route rejects malicious usernames, negative counts, and oversized responses without poisoning viewedNames.
  const whole = { page: 1, limit: 100, totalUsers: 1, totalPages: 1 };
  for (const badUsers of [
    [{ username: '../admin', totalTokens: 100 }],
    [{ username: '<script>', totalTokens: 100 }],
    [{ username: 'ada', totalTokens: -5 }],
    [null],
  ]) {
    const res = await leagueRoute('page/all/1', async () =>
      Response.json({ users: badUsers, pagination: whole, period: 'all', sortBy: 'tokens' }));
    assert.equal(res.status, 502);
  }
  const oversizedPage = await leagueRoute('page/all/1', async () =>
    new Response('x', { headers: { 'Content-Length': String(3 * 1024 * 1024) } }));
  assert.equal(oversizedPage.status, 502);

  // Profile route strips bidi/control chars inside contributions and validates date ranges.
  const { status, json } = await leagueRoute('profile/ada', async (address) => address.endsWith('/devices')
    ? Response.json({ devices: [{ displayName: 'Mac', firstDay: 'not-a-day', lastDay: '2026-05-01', totalTokens: 10, activeDays: 1 }] })
    : Response.json({
      contributions: [{
        date: '2026-05-01',
        totals: { tokens: 500, cost: 'bad', messages: 2 },
        clients: [{ client: 'cl\u202eaude', models: { 'claude\u2066-opus': { tokens: 500, cost: 1.5 } } }],
      }],
      dateRange: { start: '2026-05-01', end: { bad: true } },
      chartRange: { start: 'bad', end: '2026-05-01' },
      user: { username: 'ada' },
    }),
  { command: async () => ({ enabled: true, boards: [{ names: ['ada'] }] }) });
  assert.equal(status, 200);
  assert.equal(json.contributions[0].clients[0].client, 'claude');
  assert.deepEqual(Object.keys(json.contributions[0].clients[0].models), ['claude-opus']);
  assert.equal(json.contributions[0].totals.cost, undefined);
  assert.deepEqual(json.dateRange, { start: '2026-05-01', end: null });
  assert.deepEqual(json.chartRange, { start: null, end: '2026-05-01' });
  assert.deepEqual([json.devices[0].firstDay, json.devices[0].lastDay], [null, '2026-05-01']);

  // Invalid PORT env var cannot inject bogus tokens into CSP frame-ancestors.
  const prevPort = process.env.PORT;
  t.after(() => { if (prevPort === undefined) delete process.env.PORT; else process.env.PORT = prevPort; });
  process.env.PORT = 'Infinity';
  const cspHeaders = {};
  await serveLeague(
    { headers: {}, method: 'GET', socket: { remoteAddress: '127.0.0.1' } },
    { setHeader(k, v) { cspHeaders[k] = v; }, writeHead() {}, end() {} },
    new URL('http://127.0.0.1:4317/league/'),
  );
  assert.doesNotMatch(cspHeaders['Content-Security-Policy'], /Infinity/);

  // Kimi bounded line reader handles >4MB lines without crashing and flags symlinked child folders/files as partial.
  const home = await mkdtemp(join(tmpdir(), 'league-kimi-hardening-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const sessDir = join(home, '.kimi-code', 'sessions', 's1');
  await mkdir(sessDir, { recursive: true });
  const validUsage = JSON.stringify({
    type: 'usage.record', time: now, model: 'kimi-k3.1-pro',
    usage: { inputOther: 50, inputCacheRead: 100, inputCacheCreation: 0, output: 25 },
  });
  const hugeBenign = JSON.stringify({ type: 'tool_output', content: 'a'.repeat(4 * 1024 * 1024 + 64) });
  await writeFile(join(sessDir, 'wire.jsonl'), hugeBenign + '\n' + validUsage + '\n');
  const resBenign = await scan('kimi', { HOME: home }, now);
  assert.equal(resBenign.partial, false);
  assert.equal(resBenign.rows[0].total, 175);

  const hugeUsage = '{"type":"usage.record","pad":"' + 'x'.repeat(4 * 1024 * 1024 + 64) + '"}';
  await writeFile(join(sessDir, 'wire.jsonl'), hugeUsage + '\n' + validUsage + '\n');
  const resPartial = await scan('kimi', { HOME: home }, now);
  assert.equal(resPartial.partial, true);
  assert.equal(resPartial.rows[0].total, 175);

  // Symlink inside sessions marks partial instead of silently skipping.
  const linkTarget = join(home, 'elsewhere');
  await mkdir(linkTarget);
  await writeFile(join(sessDir, 'wire.jsonl'), validUsage + '\n');
  await symlink(linkTarget, join(home, '.kimi-code', 'sessions', 'linked-child'));
  const resLinked = await scan('kimi', { HOME: home }, now);
  assert.equal(resLinked.partial, true);
});

test('Weekly paged boards retain early profiles and only numeric GitHub avatar references until pause', async () => {
  const path = 'page/2026-09-21_2026-09-24/';
  for (let n = 1; n <= 11; n++) {
    const { json } = await leagueRoute(path + n, async () => Response.json({
      period: 'custom', sortBy: 'tokens',
      pagination: { page: n, limit: 100, totalUsers: 1100, totalPages: 11 },
      users: Array.from({ length: 100 }, (_, i) => ({
        username: 'Weekly' + n + '_' + i, totalTokens: 2000 - (n * 100 + i),
        avatarUrl: i ? 'https://example.org/u/7' : 'https://avatars.githubusercontent.com/u/123?v=4',
      })),
    }));
    assert.equal(json.users[0].avatarId, '123');
    assert.equal(json.users[1].avatarId, undefined);
    assert.ok(json.users.every(u => !('avatarUrl' in u)));
  }
  const profile = 'profile/Weekly1_0';
  const user = await leagueRoute(profile, async address => address.endsWith('/devices')
    ? Response.json({ devices: [] }) : Response.json({ contributions: [], user: { username: 'Weekly1_0' } }));
  assert.equal(user.status, 200);
  const never = () => assert.fail('Unexpected outbound request');
  assert.equal((await leagueRoute('avatar/7', never)).status, 403);
  const avatar = await leagueRoute('avatar/123', async () => new Response('image', {headers:{'content-type':'image/png'}}));
  assert.equal(avatar.status, 200);
  await leagueRoute('tokscale/off', never);
  assert.equal((await leagueRoute(profile, never)).status, 403);
  assert.equal((await leagueRoute('avatar/123', never)).status, 403);
});
