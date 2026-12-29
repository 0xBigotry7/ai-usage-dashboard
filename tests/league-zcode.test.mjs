import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { discoverLogSources } from '../collector/league/discover.mjs';
import { runLeagueHistoryCheckpoint } from '../collector/league/history.mjs';
import { scan } from '../collector/league/route.mjs';
import { hasZcodeUsage } from '../collector/league/zcode.mjs';

const now = Date.UTC(2025, 10, 10, 12);
const fields = `id TEXT, session_id TEXT, started_at INTEGER, model_id TEXT,
  status TEXT COLLATE NOCASE, input_tokens INTEGER, output_tokens INTEGER`;
const extras = `completed_at INTEGER, cache_read_input_tokens INTEGER,
  cache_creation_input_tokens INTEGER, reasoning_tokens INTEGER, computed_total_tokens INTEGER`;

async function fixture(t) {
  const HOME = await mkdtemp(join(tmpdir(), 'burnrings-zcode-'));
  t.after(() => rm(HOME, { recursive: true, force: true }));
  const file = join(HOME, '.zcode', 'cli', 'db', 'db.sqlite');
  async function setup(sql) {
    await mkdir(dirname(file), { recursive: true });
    const db = new DatabaseSync(file);
    try { db.exec(sql); } finally { db.close(); }
  }
  const env = { HOME, USAGE_HUB_PROVIDERS: 'zcode' };
  return { env, file, setup, read: () => scan('zcode', env, now) };
}

test('ZCode discovery requires valid completed counters, and respects explicit exclusions', async t => {
  const { env, setup, read } = await fixture(t);
  assert.equal(await hasZcodeUsage(env), false);
  assert.deepEqual((await read()).rows, []);
  assert.deepEqual(await readdir(env.HOME), []);
  await setup(`CREATE TABLE model_usage (${fields});
    INSERT INTO model_usage VALUES
      ('a','session',${now},'glm-5','pending',17,1),
      ('b','session',${now},'glm-5','COMPLETED',17,1),
      ('c','session',${now},'glm-5','completed',0,0),
      ('d','session',${now},'glm-5','completed',-2,4),
      ('e','session',${now},'glm-5','completed','bad',4),
      ('f','session',${now},'glm-5','completed',1.5,4),
      ('g','session',${now},'glm-5','completed',1,1e16),
      ('h','session',${Date.now()+86400000},'glm-5','completed',1,1),
      ('i','',${now},'glm-5','completed',1,1);`);
  assert.equal(await hasZcodeUsage(env), false);
  assert.deepEqual(await discoverLogSources(env, {}), []);
  assert.deepEqual((await read()).rows, []);
  await setup(`INSERT INTO model_usage VALUES ('j','session',${now},'GLM-5','completed',17,1)`);
  assert.equal(await hasZcodeUsage(env), true);
  assert.deepEqual(await discoverLogSources(env, {}), ['zcode']);
  assert.deepEqual(await discoverLogSources({ ...env, USAGE_HUB_DISABLE_PROVIDERS: 'zcode' }, {}), []);
  const disabled = { ...env, USAGE_HUB_ZCODE_LOG_ESTIMATE: 'off' };
  assert.deepEqual(await discoverLogSources(disabled, {}), []);
  const visited = [];
  await runLeagueHistoryCheckpoint({ env: disabled, scan: id => visited.push(id) });
  assert.deepEqual(visited, []);
  const report = await read();
  assert.equal(report.rows.length, 1);
  assert.equal(report.rows[0].model, 'glm-5');
  assert.equal(report.rows[0].total, 18);
  assert.equal(report.partial, false);
});

test('ZCode reads only ledger counters, deduplicates requests and reconciles inclusive and additive layouts', async t => {
  const { env, setup, file, read } = await fixture(t);
  await setup(`CREATE TABLE model_usage (${fields}, ${extras}, prompt TEXT);
    INSERT INTO model_usage VALUES
      ('secret-1','private-id',${now-100},'glm-5.2','completed',100,20,${now},60,5,7,120,'SENSITIVE'),
      ('secret-1','private-id',${now-100},'glm-5.2','completed',100,20,${now},60,5,7,120,'SENSITIVE'),
      ('secret-2','private-id',${now-50},'glm-5.2','completed',35,13,${now},60,5,7,120,'SENSITIVE'),
      ('secret-3','private-id',${now},'private-model','completed',12,4,NULL,NULL,NULL,NULL,NULL,'SENSITIVE'),
      ('secret-4','private-id',${now-50},'glm-5.2','completed',35,13,${now+100},60,5,7,120,'SENSITIVE'),
      ('secret-5','private-id',${now-100*86400000},'glm-5.2','completed',12,4,NULL,NULL,NULL,NULL,NULL,'SENSITIVE');`);
  const original = await readFile(file);
  assert.equal(await hasZcodeUsage(env), true);
  const report = await read();
  assert.equal(report.partial, false);
  assert.equal(report.rows.length, 2);
  const { total, output, cache, write, reasoning } = report.rows.find(row => row.model === 'glm-5.2');
  assert.deepEqual([total, output, cache, write, reasoning], [240, 40, 120, 10, 14]);
  assert.equal(report.rows.find(row => row.model === 'other').total, 16);
  assert.doesNotMatch(JSON.stringify(report), /private|secret|SENSITIVE/);
  assert.equal((await scan('zcode', env, now, true)).rows.length, 3);
  assert.deepEqual(await readFile(file), original);
  assert.deepEqual(await readdir(dirname(file)), ['db.sqlite']);
});

test('ZCode bounds inconsistent optional breakdowns without inflating totals', async t => {
  const { setup, read } = await fixture(t);
  await setup(`CREATE TABLE model_usage (${fields}, ${extras});
    INSERT INTO model_usage VALUES ('a','session',${now},'glm-5','completed',20,5,NULL,18,8,7,999),
      ('b','session',${now},'glm-5.2','completed',20,5,NULL,0,0,0,9223372036854775807);`);
  const { rows, partial } = await read();
  assert.equal(partial, true);
  assert.equal(rows.length, 2);
  assert.ok(rows.every(row => row.total === 25));
  const bounded = rows.find(row => row.model === 'glm-5');
  assert.equal(bounded.cache + bounded.write, 20);
  assert.equal(bounded.reasoning, 5);
});

test('ZCode skips malformed databases, schema lookalikes and linked paths', async t => {
  const { env, setup, file, read } = await fixture(t);
  await setup(`CREATE TABLE other (${fields});
    INSERT INTO other VALUES ('a','session',${now},'glm-5','completed',12,4);
    CREATE VIEW model_usage AS SELECT * FROM other;`);
  assert.equal(await hasZcodeUsage(env), false);
  assert.equal((await read()).partial, true);
  await setup('DROP VIEW model_usage; CREATE TABLE model_usage (id TEXT)');
  assert.equal(await hasZcodeUsage(env), false);
  await setup('DROP TABLE model_usage; ALTER TABLE other RENAME TO model_usage');
  for (const path of [file, dirname(file), join(env.HOME, '.zcode', 'cli'), join(env.HOME, '.zcode')]) {
    await rename(path, path + '.hidden');
    await symlink(path + '.hidden', path);
    assert.equal(await hasZcodeUsage(env), false);
    assert.equal((await read()).partial, true);
    await rm(path);
    await rename(path + '.hidden', path);
  }
  await writeFile(file, 'not a database');
  assert.equal(await hasZcodeUsage(env), false);
  assert.equal((await read()).partial, true);
});
