import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, beforeEach } from 'node:test';

// The route's network policy and the history writer capture HOME at import.
const sandbox = await fs.mkdtemp(join(tmpdir(), 'league-preview-'));
const keys = [
  'HOME', 'USERPROFILE', 'CODEX_HOME', 'KIMI_CODE_HOME', 'CLAUDE_CONFIG_DIR', 'XDG_DATA_HOME',
  'USAGE_HUB_CLAUDE_SIGNIN_DIR', 'USAGE_HUB_DESKTOP', 'USAGE_HUB_LEAGUE_RETAIN',
  'USAGE_HUB_PROVIDERS', 'USAGE_HUB_DISABLE_PROVIDERS', 'USAGE_HUB_CODEX_LOG_ESTIMATE',
  'USAGE_HUB_CLAUDE_LOG_ESTIMATE', 'USAGE_HUB_KIMI_LOG_ESTIMATE', 'USAGE_HUB_OPENCODE_LOG_ESTIMATE',
];
const original = new Map(keys.map(key => [key, process.env[key]]));
function setHome(home) {
  for (const key of keys) delete process.env[key];
  process.env.HOME = process.env.USERPROFILE = home;
  process.env.USAGE_HUB_DESKTOP = '1';
}
setHome(sandbox);
after(async () => {
  for (const [key, value] of original) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await fs.rm(sandbox, { recursive: true, force: true });
});
const { serveLeague } = await import('../collector/league/route.mjs');
const { retainHistory } = await import('../collector/league/history.mjs');
const now = Date.parse('2026-01-01T00:01:00Z');
const row = {
  date: '2026-01-01', source: 'codex', model: 'gpt-5.4', total: 100, cache: 30, output: 20, write: 0,
};
const empty = { rows: [], partial: true };
let home, dir, settings;
beforeEach(async t => {
  home = await fs.mkdtemp(join(sandbox, 'home-'));
  setHome(home);
  dir = join(home, '.usage-hub', 'league-history');
  settings = join(home, '.usage-hub', 'desktop-connections.json');
  t.mock.method(Date, 'now', () => now);
});

async function save(rows, env = {}) {
  const report = { version: 1, rows: rows.map(r => ({ key: 'a'.repeat(32), ...r })) };
  await retainHistory(rows[0].source, { HOME: home, ...env }, report, now, true, dir);
}

async function writeCheckpoint(path, row) {
  const report = { version: 1, rows: [{ key: 'c'.repeat(32), ...row }] };
  const checksum = createHash('sha256').update(JSON.stringify(report)).digest('hex');
  await fs.writeFile(path, JSON.stringify({ report, checksum }));
}

async function request(headers = {}, { method = 'POST', remoteAddress = '127.0.0.1', path = 'preview' } = {}) {
  const url = new URL('http://127.0.0.1:4317/league/' + path);
  const reply = { headers: {} };
  const offline = () => assert.fail('preview contacted another service');
  await serveLeague({
    method, socket: { remoteAddress },
    headers: {
      origin: url.origin, 'x-league-local': 'scan', 'x-league-retain': 'local', 'x-league-sources': 'codex', ...headers,
    },
  }, {
    setHeader(name, value) { reply.headers[name] = value; },
    writeHead(status, values) { reply.status = status; Object.assign(reply.headers, values); },
    end(body) { reply.body = JSON.parse(body); },
  }, url, { get: offline, board: { command: offline } });
  return reply;
}

test('Preview requires local POST, same origin, retention and an explicit valid source list', async () => {
  const get = await request({}, { method: 'GET' });
  assert.equal(get.status, 405);
  assert.equal(get.headers.Allow, 'POST');
  assert.equal((await request({}, { remoteAddress: '192.0.2.1' })).status, 403);
  for (const headers of [
    { origin: undefined }, { origin: 'http://localhost:3000' }, { origin: 'https://example.test' },
    { 'x-league-local': undefined }, { 'x-league-local': 'read' },
    { 'x-league-retain': undefined }, { 'x-league-retain': 'erase' },
  ]) {
    const reply = await request(headers);
    assert.equal(reply.status, 403);
    assert.equal(reply.headers['Access-Control-Allow-Origin'], undefined);
  }
  for (const selection of [undefined, '', ' ', 'codex,', '*', 'codex,foreign', '__proto__', 'opencode-local']) {
    assert.equal((await request({ 'x-league-sources': selection })).status, 400);
  }
});

test('Preview never falls back to a log scan or creates storage when no counters are saved', async () => {
  const sessions = join(home, '.codex', 'sessions');
  await fs.mkdir(sessions, { recursive: true });
  await fs.writeFile(join(sessions, 'rollout.jsonl'), JSON.stringify({
    timestamp: new Date(now).toISOString(), type: 'event_msg',
    payload: { type: 'token_count', info: { total_token_usage: { total_tokens: 1000 } } },
  }));
  const reply = await request();
  assert.equal(reply.status, 200);
  assert.equal(reply.headers['Cache-Control'], 'no-store');
  assert.equal(reply.headers['Content-Type'], 'application/json');
  assert.deepEqual(reply.body, empty);
  assert.deepEqual(await fs.readdir(home), ['.codex']);
});

test('Preview merges only active local roots before stripping fingerprints and limiting UTC dates', async () => {
  const main = join(home, 'main'), extra = join(home, 'work'), old = join(home, 'former');
  const previous = { ...row, date: '2025-12-01', cache: null, output: null };
  const older = { ...row, date: '2025-11-30' };
  const check = { base: 90, turns: 2, compared: 1, missing: 1, different: 0, resets: 0 };
  const larger = { ...row, total: 200, reasoning: 3, check };
  const other = { ...row, source: 'claude', model: 'other' };
  await save([row, previous, older], { CODEX_HOME: main });
  await save([larger, { ...row, key: 'b'.repeat(32) }], { CODEX_HOME: extra });
  await save([{ ...row, total: 300 }], { CODEX_HOME: old });
  await save([{ ...row, total: 400 }]);
  await save([other]);
  const codex = { mode: 'on', values: { CODEX_HOME: main }, accounts: [
    { key: 'work', alias: 'Private', values: { CODEX_HOME: extra } },
    { key: 'ext', from: 'remote', values: { CODEX_HOME: old } },
    { key: 'bad', method: 'invalid', values: { CODEX_HOME: old } },
  ] };
  await fs.writeFile(settings, JSON.stringify({ version: 1, sources: { codex } }));
  assert.deepEqual((await request()).body, { rows: [larger, previous, row], partial: true });
  const all = await request({ 'x-league-sources': 'codex, claude, codex', 'x-league-history': 'all' });
  assert.deepEqual(all.body, { rows: [larger, previous, older, row, other], partial: true });
  codex.accounts = [];
  await fs.writeFile(settings, JSON.stringify({ version: 1, sources: { codex } }));
  assert.deepEqual((await request({ 'x-league-history': 'unknown' })).body.rows, [row, previous]);
});

test('An extra quota snapshot cannot reactivate a former default log directory', async () => {
  const claude = { ...row, source: 'claude', model: 'other' };
  await save([claude]);
  const source = { mode: 'on', values: { CLAUDE_CONFIG_DIR: join(home, 'current') }, accounts: [
    { key: 'file', values: { USAGE_HUB_CLAUDE_QUOTA_FILE: join(home, 'quota.json') } },
  ] };
  await fs.writeFile(settings, JSON.stringify({ version: 1, sources: { claude: source } }));
  assert.deepEqual((await request({ 'x-league-sources': 'claude' })).body, empty);
});

test('Extra checkpoint and diagnostic fields stay private, including when a primary is a symlink',
  { skip: process.platform === 'win32' }, async () => {
    await save([row]);
    const file = join(dir, (await fs.readdir(dir)).find(name => name.endsWith('.json')));
    const check = { base: 100, turns: 2, compared: 2, missing: 0, different: 1, resets: 0 };
    await writeCheckpoint(file + '.bak', { ...row, path: home, session: 'private', check: { ...check, name: 'private' } });
    const outside = join(home, 'unrelated.json');
    await writeCheckpoint(outside, { ...row, total: 900 });
    await fs.unlink(file);
    await fs.symlink(outside, file);
    assert.deepEqual((await request()).body, { rows: [{ ...row, check }], partial: true });
  });

test('A damaged primary uses a validated backup without repair or disclosure, then fails closed per root', async () => {
  const other = { ...row, source: 'kimi' };
  await save([row]);
  await save([other]);
  const file = join(dir, (await fs.readdir(dir)).find(name => /^codex-.*\.json$/.test(name)));
  const bad = JSON.parse(await fs.readFile(file, 'utf8'));
  bad.report.rows[0].total = 500;
  await fs.writeFile(file, JSON.stringify(bad));
  const backup = file + '.bak';
  const before = await fs.stat(backup);
  assert.deepEqual((await request()).body, { rows: [row], partial: true });
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), bad);
  assert.equal((await fs.stat(backup)).ino, before.ino);
  for (const change of [{ source: 'kimi' }, { model: 'private-alias' }, { date: '2026-01-02' }]) {
    await writeCheckpoint(backup, { ...row, ...change });
    assert.deepEqual((await request({ 'x-league-sources': 'codex,kimi' })).body, { rows: [other], partial: true });
  }
  await fs.writeFile(file, '{');
  await fs.writeFile(backup, '{}');
  assert.deepEqual((await request()).body, empty);
});

test('Settings, explicit opt-outs, provider aliases and disabled log readers apply on every preview', async () => {
  const opencode = { ...row, source: 'opencode' };
  await save([row]);
  await save([opencode]);
  const preview = async () => (await request({ 'x-league-sources': 'codex,opencode' })).body;
  process.env.USAGE_HUB_PROVIDERS = 'opencode-local';
  assert.deepEqual((await preview()).rows, [opencode]);
  process.env.USAGE_HUB_DISABLE_PROVIDERS = 'opencode';
  assert.deepEqual(await preview(), empty);
  delete process.env.USAGE_HUB_PROVIDERS;
  process.env.USAGE_HUB_DISABLE_PROVIDERS = 'opencode-local';
  assert.deepEqual((await preview()).rows, [row]);
  process.env.USAGE_HUB_CODEX_LOG_ESTIMATE = 'off';
  assert.deepEqual(await preview(), empty);
  delete process.env.USAGE_HUB_CODEX_LOG_ESTIMATE;
  process.env.USAGE_HUB_LEAGUE_RETAIN = '0';
  assert.deepEqual(await preview(), empty);
  delete process.env.USAGE_HUB_LEAGUE_RETAIN;
  for (const config of [
    { league: { retain: false } }, { 'league.retain': false }, { version: 2 },
    { sources: { codex: { mode: 'off' } } }, { sources: { codex: { mode: 'invalid' } } },
  ]) {
    await fs.writeFile(settings, JSON.stringify({ version: 1, ...config }));
    assert.deepEqual(await preview(), empty);
  }
  await fs.writeFile(settings, '{');
  assert.deepEqual(await preview(), empty);
});

test('Preview can finish while the scan queue is blocked', { timeout: 5000 }, async t => {
  await save([row]);
  await fs.writeFile(settings, JSON.stringify({ version: 1, sources: { claude: { mode: 'off' } } }));
  const waiting = Promise.withResolvers(), resume = Promise.withResolvers();
  const stat = fs.stat;
  const blocked = t.mock.method(fs, 'stat', async path => {
    waiting.resolve();
    await resume.promise;
    return stat(path);
  }, { times: 1 });
  syncBuiltinESMExports();
  const scan = request({}, { path: 'scan/claude' });
  try {
    await waiting.promise;
    blocked.mock.restore();
    syncBuiltinESMExports();
    assert.deepEqual((await request()).body.rows, [row]);
  } finally {
    resume.resolve();
    assert.equal((await scan).status, 403);
  }
});
