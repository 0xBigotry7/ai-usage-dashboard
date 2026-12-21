import assert from 'node:assert/strict';
import test from 'node:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdir, mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import { scan, serveLeague } from '../collector/league/route.mjs';
import {
  merge,
  periods,
  submission,
  summarize,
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
  const url = new URL('http://127.0.0.1:4317/league/scan/codex');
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
  assert.equal(kimi.partial,false);
  assert.equal(kimi.rows.length,2);
  assert(!JSON.stringify(kimi).includes('private'));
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
  const combined = summarize(merge([file,kimi,file,kimi],now),month);
  assert.deepEqual(combined.byModel,{'gemini-3.5-flash':1460,'kimi-k3.1-pro':750,other:750});
  assert.equal(combined.total,2960);
  assert.equal(combined.cache,1900);
  assert.equal(combined.output,320);
  assert.equal(combined.write,140);
  assert.equal(combined.priced,0);
  assert.deepEqual(submission(combined,'Private'),{period:month,thousands:2,tier:'Private'});
  await writeFile(join(agy,'bad.db'),'corrupt');
  assert.equal((await scan('antigravity',{HOME},now)).partial,true);
  assert.throws(()=>merge([{version:1,rows:[{...fixture,model:'private-alias'}]}]));
});

test('League levels use raw period tokens, badges require distinct sources, days and known models', async () => {
  const { awards } = await import('../collector/league/awards.mjs');
  for (const [total, level] of [[0,0],[1,1],[99999999,1],[100000000,2],[999999999,2],[1e9,3]]) {
    assert.equal(awards([{...fixture,total}],month).level,level);
  }
  const rows = Array.from({length:7},(_,i)=>({
    date: '2026-01-0'+(i+1), source:['kimi','codex','antigravity'][i%3],
    model:['kimi-k3','gpt-5.4','gemini-3.5-flash'][i%3],total:2e9,
  }));
  const all = awards(rows,'2026-01');
  assert.equal(all.level,3);
  assert.equal(all.badges.filter(b=>b[3]).length,6);
  const gap = awards(rows.filter((_,i)=>i!==3).map(r=>({...r,model:'other'})),'2026-01');
  assert.equal(gap.badges.filter(b=>b[3]).length,4);
  assert.equal(awards(rows,'2026-02').level,0);
  assert.equal(awards(rows,'2026-01-01').badges.filter(b=>b[3]).length,2);
  assert.deepEqual(submission({...summarize(snapshot,month),awards:all},'Private'),{period:month,thousands:1234,tier:'Private'});
});

test('Aggregate cuts never expose groups of fewer than five entries', async () => {
  const { distribution } = await import('../league/worker.mjs');
  assert.deepEqual(distribution(21, [
    {bucket:0,n:1}, {bucket:1,n:3}, {bucket:2,n:1}, {bucket:3,n:11}, {bucket:4,n:4}, {bucket:5,n:1}
  ]), [{lessThan:10,below:5},{lessThan:20,below:16}]);
  const notice = await worker.fetch(new Request('https://example.org/'), {});
  assert.equal(notice.status,200);
  assert.match(await notice.text(), /Withdraw/);
  const blocked = await worker.fetch(new Request('https://example.org/v1/league',{headers:{Origin:'https://example.net'}}), {});
  assert.equal(blocked.status,403);
});
