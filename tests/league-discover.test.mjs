import assert from 'node:assert/strict';
import child from 'node:child_process';
import fs from 'node:fs';
import files from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after, beforeEach } from 'node:test';

// Scope module-level paths to a disposable local account before importing
// the collector. Even the HTTP tests use an in-memory request and response.
const home = await files.mkdtemp(join(await files.realpath(tmpdir()), 'burnboard-inventory-'));
const original = process.env;
const previous = original.HOME;
const env = { HOME: home, USERPROFILE: home };
process.env.HOME = home;
process.env = { ...env, NODE_TEST_CONTEXT: original.NODE_TEST_CONTEXT };
after(async () => {
  process.env = original;
  if (previous === undefined) delete process.env.HOME;
  else process.env.HOME = previous;
  await files.rm(home, { recursive: true, force: true });
});
assert.equal(homedir(), home);
const { discoverLogSources } = await import('../collector/league/discover.mjs');
const { retainHistory } = await import('../collector/league/history.mjs');
const { serveLeague } = await import('../collector/league/route.mjs');

async function file(name, data = 'synthetic') {
  const path = join(home, name);
  await files.mkdir(dirname(path), { recursive: true });
  await files.writeFile(path, data);
  return path;
}

beforeEach(async t => {
  for (const entry of await files.readdir(home))
    await files.rm(join(home, entry), { recursive: true, force: true });
  const attempted = [];
  function refuse(operation) {
    attempted.push(operation);
    throw Error('Unexpected ' + operation);
  }
  t.mock.method(globalThis, 'fetch', () => refuse('network'));
  for (const method of ['exec', 'execFile', 'spawn', 'fork', 'execSync', 'execFileSync', 'spawnSync'])
    t.mock.method(child, method, () => refuse('subprocess'));
  for (const [module, methods] of [[fs, ['openSync', 'readFileSync', 'createReadStream']], [files, ['readFile', 'open']]]) {
    for (const method of methods) {
      const real = module[method];
      t.mock.method(module, method, (path, ...args) => {
        if (/(auth\.json|credentials\.json|config\.toml|\.jsonl(?:\.zst)?)$/.test(String(path)))
          return refuse('login or transcript read');
        return real.call(module, path, ...args);
      });
    }
  }
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    assert.deepEqual(attempted, []);
  });
});

test('empty homes, credentials, empty files and backup directories are not log evidence', async () => {
  assert.deepEqual(await discoverLogSources(env, {}), []);
  assert.deepEqual(await files.readdir(home), []);
  await file('.codex/auth.json');
  await file('.codex-work-backup/auth.json');
  await file('.codex-work-backup/sessions/previous.jsonl');
  await file('.claude/credentials.json');
  await file('.claude/projects/app/empty.jsonl', '');
  await file('.kimi-code/sessions/a/metadata.json');
  await file('.qwen/projects/demo/preferences.jsonl');
  await file('.commandcode/projects/demo/session.checkpoints.jsonl');
  await file('.gemini/tmp/app/settings.json');
  await file('.gemini/antigravity-cli/conversations/empty.db', '');
  await file('.local/share/opencode/opencode.db', '');
  assert.deepEqual(await discoverLogSources(env, {}), []);
});

test('native log layouts, alternate profiles and source exclusions use one local inventory', async () => {
  await file('.codex-work/config.toml');
  await file('.codex-work/archived_sessions/rollout.jsonl.zst');
  await file('.claude/projects/demo/usage.jsonl');
  await file('.kimi-code/sessions/a/wire.jsonl');
  await file('.gemini/antigravity-cli/conversations/session.db');
  await file('.gemini/tmp/app/chats/session-1.json');
  await file('.commandcode/projects/app/session.jsonl');
  await file('.qwen/projects/demo/chats/session.jsonl');
  await file('.local/share/opencode/storage/message/a/b.json');
  const expected = ['antigravity', 'claude', 'codex', 'command-code', 'gemini-cli', 'kimi', 'opencode', 'qwen-code'];
  assert.deepEqual((await discoverLogSources(env, {})).sort(), expected);
  const disabled = { ...env, USAGE_HUB_CODEX_DISCOVER_PROFILES: 'off', USAGE_HUB_DISABLE_PROVIDERS: 'kimi,opencode-local',
    USAGE_HUB_GEMINI_CLI_LOG_ESTIMATE: 'false', USAGE_HUB_QWEN_CODE_LOG_ESTIMATE: '0' };
  assert.deepEqual((await discoverLogSources(disabled, { sources: { claude: { mode: 'off' } } })).sort(),
    ['antigravity', 'command-code']);
  assert.deepEqual(await discoverLogSources({ ...env, USAGE_HUB_PROVIDERS: 'opencode-local' }, {}), ['opencode']);
  assert.deepEqual(await discoverLogSources({ ...env, USAGE_HUB_PROVIDERS: 'opencode' },
    { sources: { 'opencode-local': { mode: 'off' } } }), []);
});

test('discovery ignores symlinks through a parent, a log folder and a file', async () => {
  const path = await file('other/projects/demo/private.jsonl');
  await files.symlink(join(home, 'other'), join(home, '.claude'));
  await files.mkdir(join(home, '.commandcode'));
  await files.symlink(join(home, 'other/projects'), join(home, '.commandcode/projects'));
  await files.mkdir(join(home, '.codex/sessions'), { recursive: true });
  await files.symlink(path, join(home, '.codex/sessions/log.jsonl'));
  assert.deepEqual(await discoverLogSources(env, {}), []);
});

test('OpenCode requires assistant counters, including both database generations, without adding sidecars', async () => {
  const dir = join(home, '.local/share/opencode');
  await files.mkdir(dir, { recursive: true });
  const path = join(dir, 'opencode.db');
  const db = new DatabaseSync(path);
  try {
    db.exec('CREATE TABLE session_message(type TEXT, data TEXT); CREATE TABLE message(data TEXT)');
    assert.deepEqual(await discoverLogSources(env, {}), []);
    const insert = db.prepare('INSERT INTO session_message VALUES (?, ?)');
    const data = JSON.stringify({ role: 'assistant', tokens: { input: 4, output: 2, cache: { read: 0, write: 0 } } });
    insert.run('user', data);
    insert.run('assistant', '{}');
    assert.deepEqual(await discoverLogSources(env, {}), []);
    insert.run('assistant', data);
    assert.deepEqual(await discoverLogSources(env, {}), ['opencode']);
    db.exec('DELETE FROM session_message');
    db.prepare('INSERT INTO message VALUES (?)').run(data);
    assert.deepEqual(await discoverLogSources(env, {}), ['opencode']);
    assert.deepEqual(await files.readdir(dir), ['opencode.db']);
  } finally { db.close(); }
});

test('retained counters survive log cleanup only for enabled roots and valid backups', async () => {
  const now = Date.now();
  const row = { date: new Date(now).toISOString().slice(0, 10), source: 'codex', key: 'a'.repeat(32),
    model: 'gpt-5.4', total: 9, cache: 0, output: 2, write: 0 };
  const dir = join(home, '.usage-hub', 'league-history');
  await retainHistory('codex', env, { version: 1, rows: [row] }, now, true, dir);
  assert.deepEqual(await discoverLogSources(env, {}), ['codex']);
  assert.deepEqual(await discoverLogSources({ ...env, USAGE_HUB_LEAGUE_RETAIN: 'off' }, {}), []);
  assert.deepEqual(await discoverLogSources({ ...env, CODEX_HOME: join(home, 'other') }, {}), []);
  assert.deepEqual(await discoverLogSources(env, { sources: { codex: { mode: 'off' } } }), []);
  const path = join(dir, (await files.readdir(dir)).find(name => name.endsWith('.json')));
  await files.writeFile(path, '{}');
  assert.deepEqual(await discoverLogSources(env, {}), ['codex']);
  await files.writeFile(path + '.bak', '{}');
  assert.deepEqual(await discoverLogSources(env, {}), []);
});

async function discover({ method = 'POST', address = '127.0.0.1', headers = {} } = {}) {
  const url = new URL('http://127.0.0.1:4317/league/discover');
  const req = { method, socket: { remoteAddress: address }, headers: {
    origin: url.origin, 'x-league-local': 'scan', ...headers,
  } };
  const res = {
    setHeader() {},
    writeHead(status) { this.status = status; },
    end(data) { this.body = JSON.parse(data); },
  };
  await serveLeague(req, res, url);
  return res;
}

test('inventory requires a same-origin local POST and returns only tool IDs', async () => {
  await file('.codex-work/auth.json');
  await file('.codex-work/sessions/private.jsonl');
  assert.equal((await discover({ method: 'GET' })).status, 405);
  assert.equal((await discover({ address: '192.0.2.1' })).status, 403);
  assert.equal((await discover({ headers: { origin: 'https://other.example' } })).status, 403);
  assert.equal((await discover({ headers: { 'x-league-local': undefined } })).status, 403);
  const res = await discover();
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { sources: ['codex'] });
  await file('.usage-hub/desktop-connections.json', JSON.stringify({ version: 1, sources: { codex: { mode: 'off' } } }));
  assert.deepEqual((await discover()).body, { sources: [] });
  await file('.usage-hub/desktop-connections.json', '{');
  assert.equal((await discover()).status, 500);
});
