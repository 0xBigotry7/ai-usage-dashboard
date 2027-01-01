import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { _clearLocalTokenLogCache, estimateLocalCliTokenEstimates } from '../collector/local-token-logs.mjs';
import { scan } from '../collector/league/route.mjs';

const day = 86_400_000;
const now = Math.floor(Date.now() / 1000) * 1000;
const week = async (source, env, at = now) =>
  (await estimateLocalCliTokenEstimates(source, env, at)).find(row => row.periodId === 'rolling_7d');

async function fixture(t) {
  const HOME = await mkdtemp(join(tmpdir(), 'local-usage-'));
  t.after(() => rm(HOME, { recursive: true, force: true }));
  const env = { HOME, USAGE_HUB_DATA_DIR: join(HOME, 'data') };
  const dir = join(HOME, '.gemini', 'antigravity-cli', 'conversations');
  const sessions = join(HOME, '.kimi-code', 'sessions', 'private-session');
  await mkdir(dir, { recursive: true });
  await mkdir(sessions, { recursive: true });
  return { env, dir, wire: join(sessions, 'wire.jsonl') };
}

async function checkpoints(env) {
  const dir = env.USAGE_HUB_DATA_DIR;
  const names = await readdir(dir, { recursive: true });
  assert.doesNotMatch(names.join('/'), /private-/);
  return names.filter(name => name.endsWith('.gz')).map(name => join(dir, name));
}

function trackReads(t) {
  const streams = t.mock.method(fs, 'createReadStream');
  syncBuiltinESMExports();
  t.after(() => { streams.mock.restore(); syncBuiltinESMExports(); });
  return () => streams.mock.calls.map(({ arguments: [path, options] }) => [path, options.start]);
}

const usage = (output, time = now) => JSON.stringify({
  type: 'usage.record', model: 'kimi-code/k3.1-pro', time, usage: { output }, prompt: 'private-prompt',
}) + '\n';

test('Kimi shares the read, resumes at the byte offset across launches and replays changing windows', async t => {
  const { env, wire } = await fixture(t);
  const reads = trackReads(t);
  const initial = '{"message":"私有"}\n' + usage(10) + usage(20, now - 10 * day) + usage(30, now + 1000);
  await writeFile(wire, initial);
  const [estimate, board] = await Promise.all([week('kimi', env), scan('kimi', env, now, true)]);
  assert.equal(estimate.totalTokens, 10);
  assert.equal(board.rows.reduce((n, row) => n + row.total, 0), 30);
  assert.deepEqual(reads(), [[wire, 0]]);
  const files = await checkpoints(env);
  assert.equal(files.length, 1);
  assert.doesNotMatch(gunzipSync(await readFile(files[0])).toString(), /private-|私有|wire\.jsonl/);

  _clearLocalTokenLogCache();
  assert.equal((await week('kimi', env, now + 1000)).totalTokens, 40);
  assert.deepEqual(reads(), [[wire, 0]]);
  _clearLocalTokenLogCache();
  await appendFile(wire, usage(40));
  assert.equal((await week('kimi', env)).totalTokens, 50);
  assert.deepEqual(reads(), [[wire, 0], [wire, Buffer.byteLength(initial)]]);
  assert.equal((await scan('kimi', env, now, false, { since: now })).rows[0].total, 50);
  assert.equal(reads().length, 2);
  await writeFile(wire, usage(60) + usage(70) + usage(80) + usage(90) + usage(100));
  assert.equal((await week('kimi', env)).totalTokens, 400);
  assert.deepEqual(reads().at(-1), [wire, 0]);
});

test('Kimi keeps BurnBoard read-only, retries partial lines and skips aged-out files on the dashboard', async t => {
  const { env, wire } = await fixture(t);
  const reads = trackReads(t);
  await writeFile(wire, usage(5));
  const before = new Date(now - 14 * day);
  await utimes(wire, before, before);
  assert.equal(await week('kimi', env), undefined);
  assert.deepEqual(reads(), []);
  assert.equal((await scan('kimi', env, now, true)).rows[0].total, 5);
  assert.deepEqual((await scan('kimi', env, now, false, { since: now - day })).rows, []);
  assert.equal((await scan('kimi', env, now, true)).partial, false);
  assert.deepEqual(reads(), [[wire, 0]]);
  await assert.rejects(stat(env.USAGE_HUB_DATA_DIR), { code: 'ENOENT' });

  await appendFile(wire, usage(7).slice(0, -4));
  assert.equal((await scan('kimi', env, now)).partial, true);
  await appendFile(wire, usage(7).slice(-4));
  assert.equal((await week('kimi', env)).totalTokens, 12);
  const [file] = await checkpoints(env);
  await writeFile(file, 'corrupt');
  _clearLocalTokenLogCache();
  assert.equal((await week('kimi', env)).totalTokens, 12);
  assert.deepEqual(reads().at(-1), [wire, 0]);
  await unlink(wire);
  assert.equal(await week('kimi', env), undefined);
  assert.deepEqual(await checkpoints(env), []);
});

test('Kimi isolates matching session names by profile and keeps free-form labels off disk', async t => {
  const { env, wire } = await fixture(t);
  const other = { ...env, KIMI_CODE_HOME: join(env.HOME, 'private-second') };
  const session = join(other.KIMI_CODE_HOME, 'sessions', 'private-session');
  await mkdir(session, { recursive: true });
  await writeFile(wire, usage(5));
  await writeFile(join(session, 'wire.jsonl'), usage(9));
  assert.equal((await week('kimi', env)).totalTokens, 5);
  assert.equal((await week('kimi', other)).totalTokens, 9);
  assert.equal((await checkpoints(env)).length, 2);

  _clearLocalTokenLogCache();
  assert.equal((await week('kimi', other)).totalTokens, 9);
  await appendFile(wire, usage(3).replace('kimi-code/k3.1-pro', 'private account label'));
  assert.equal((await week('kimi', env)).totalTokens, 8);
  await writeFile(wire, usage(7).replace('kimi-code/k3.1-pro', 'private-route'));
  assert.equal((await week('kimi', env)).totalTokens, 7);
  for (const file of await checkpoints(env)) {
    assert.doesNotMatch(gunzipSync(await readFile(file)).toString(), /private account label|private-route/);
  }
  // A product name or a later public name is saved, with or without a price.
  for (const model of ['Kimi K9 Pro (High)', 'kimi-code/kimi-for-coding']) {
    await writeFile(wire, usage(6).replace('kimi-code/k3.1-pro', model));
    assert.equal((await week('kimi', env)).totalTokens, 6);
    const saved = await Promise.all((await checkpoints(env)).map(async file => gunzipSync(await readFile(file)).toString()));
    assert.ok(saved.join().includes(model), model);
  }
});

const varint = n => n < 128 ? [n] : [128 + n % 128, ...varint(Math.floor(n / 128))];
const message = fields => Buffer.concat(Object.entries(fields).map(([key, value]) => {
  if (typeof value === 'number') return Buffer.from([...varint(key * 8), ...varint(value)]);
  const b = Buffer.from(value);
  return Buffer.concat([Buffer.from([...varint(key * 8 + 2), ...varint(b.length)]), b]);
}));

function conversation(path) {
  const db = new DatabaseSync(path);
  db.exec('CREATE TABLE steps(step_type INTEGER, metadata BLOB); CREATE TABLE gen_metadata(idx INTEGER, data BLOB)');
  return db;
}

function insert(db, idx, id, output) {
  db.prepare('INSERT INTO gen_metadata VALUES(?,?)').run(idx, message({ 1: message({
    4: message({ 3: output, 9: 2, 11: id }),
    9: message({ 4: message({ 1: now / 1000 }) }),
    19: 'Gemini 3.1 Pro (High)',
  }) }));
}

function databaseReads(t) {
  const prepare = t.mock.method(DatabaseSync.prototype, 'prepare');
  return () => prepare.mock.calls.filter(call => call.arguments[0].includes('FROM gen_metadata')).length;
}

test('AGY reuses independent databases, deduplicates after rotation, and retains the previous UTC history key', async t => {
  const { env, dir } = await fixture(t);
  const id = 'private-response';
  const a = join(dir, 'private-a.db'), b = join(dir, 'private-b.db');
  for (const path of [a, b]) {
    const db = conversation(path);
    insert(db, 1, id, 11);
    db.close();
  }
  const reads = databaseReads(t);
  assert.equal((await week('antigravity', env)).totalTokens, 11);
  assert.equal(reads(), 2);
  const files = await checkpoints(env);
  assert.equal(files.length, 2);
  const hex = Buffer.from(id).toString('hex');
  for (const file of files) {
    const saved = gunzipSync(await readFile(file)).toString();
    assert.doesNotMatch(saved, /private-|\.db/);
    assert.ok(!saved.includes(hex));
    assert.ok(saved.includes('Gemini 3.1 Pro (High)'));
  }
  _clearLocalTokenLogCache();
  const board = await scan('antigravity', env, now);
  const date = new Date(now).toISOString().slice(0, 10);
  const key = createHash('sha256').update(['antigravity', date, hex].join('/')).digest('hex').slice(0, 32);
  assert.equal(board.rows.length, 1);
  assert.equal(board.rows[0].key, key);
  assert.equal(board.rows[0].reasoning, 2);
  assert.equal(reads(), 2);

  const writer = new DatabaseSync(b);
  insert(writer, 2, 'different', 12);
  writer.close();
  assert.equal((await week('antigravity', env)).totalTokens, 23);
  assert.equal(reads(), 3);
  await unlink(a);
  assert.equal((await week('antigravity', env)).totalTokens, 23);
  assert.equal(reads(), 3);
  assert.equal((await checkpoints(env)).length, 1);
  assert.deepEqual(await readdir(dir), ['private-b.db']);
});

test('AGY invalidates on WAL changes without modifying the writer or creating sidecars', async t => {
  const { env, dir } = await fixture(t);
  const path = join(dir, 'active.db');
  const db = conversation(path);
  t.after(() => db.close());
  db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0');
  insert(db, 1, 'first', 13);
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const reads = databaseReads(t);
  const initial = await scan('antigravity', env, now);
  if (!initial.rows.length) {
    // Accept this only on older runtimes without SQLite file: URI support.
    assert.throws(() => new DatabaseSync(pathToFileURL(path).href + '?mode=ro&immutable=1', { readOnly: true }).close(),
      { errcode: 14 });
    assert.equal(initial.partial, true);
    assert.equal(reads(), 0);
    return;
  }
  assert.equal(initial.rows[0].total, 13);
  const main = await stat(path, { bigint: true });
  insert(db, 2, 'second', 14);
  assert.equal((await stat(path, { bigint: true })).mtimeNs, main.mtimeNs);
  const wal = await readFile(path + '-wal');
  await scan('antigravity', env, now);
  assert.equal(reads(), 2);
  await week('antigravity', env);
  assert.equal(reads(), 3);
  await assert.rejects(stat(env.USAGE_HUB_DATA_DIR), { code: 'ENOENT' });
  assert.deepEqual(await readFile(path + '-wal'), wal);
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  assert.equal((await week('antigravity', env)).totalTokens, 27);
  assert.equal(reads(), 4);
});

test('AGY rejects malformed IDs and reasoning splits for persistence while exposing partial coverage', async t => {
  const { env, dir } = await fixture(t);
  const db = conversation(join(dir, 'bad-rows.db'));
  insert(db, 1, 234, 10);
  insert(db, 2, 'valid-id', 1); // Two reasoning tokens cannot fit into one output token.
  db.close();
  const board = await scan('antigravity', env, now);
  assert.equal(board.partial, true);
  assert.ok(board.rows.some(row => row.total === 1 && row.reasoning === undefined));
  assert.equal((await week('antigravity', env)).totalTokens, 11);
  await assert.rejects(stat(env.USAGE_HUB_DATA_DIR), { code: 'ENOENT' });
});
