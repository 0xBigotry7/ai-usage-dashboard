import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

const tools = ['antigravity', 'codex', 'gemini-cli', 'kimi'];
const now = Date.now() - 1000;
const route = new URL('../collector/league/route.mjs', import.meta.url).href;
const selection = { 'x-league-sources': tools.join(','), 'x-league-history': 'all', 'x-league-retain': 'local' };
const preview = (headers = {}) => ['preview', { ...selection, ...headers }];
function batch(headers = {}) {
  const id = randomUUID();
  return tools.map(tool => ['scan/' + tool, { ...selection, 'x-league-batch': id, ...headers }]);
}

// A fresh collector per call makes the tests independent of in-memory caches.
// Only loopback requests are simulated, without opening a socket.
function run(home, requests, env = {}) {
  const script = `
    import { serveLeague } from ${JSON.stringify(route)};
    const offline = () => { throw Error('unexpected network request'); };
    const answers = [];
    for (const [path, headers] of JSON.parse(process.argv[1])) {
      const url = new URL('http://127.0.0.1:4317/league/' + path);
      const req = { method: 'POST', socket: { remoteAddress: '127.0.0.1' },
        headers: { origin: url.origin, 'x-league-local': 'scan', ...headers } };
      const res = { setHeader() {}, writeHead(status) { this.code = status; },
        end(data) { answers.push([this.code, data ? JSON.parse(data) : null]); } };
      await serveLeague(req, res, url, { get: offline, board: { command: offline } });
    }
    console.log(JSON.stringify(answers));
  `;
  return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script, JSON.stringify(requests)], {
    encoding: 'utf8', env: { HOME: home, USERPROFILE: home, USAGE_HUB_DESKTOP: '1', ...env },
  }));
}

// A single Antigravity response with separate thinking and cached counts.
function conversation(path) {
  const variable = n => n < 128 ? [n] : [128 + n % 128, ...variable(Math.floor(n / 128))];
  const message = fields => Buffer.concat(Object.entries(fields).map(([key, value]) => {
    if (typeof value === 'number') return Buffer.from([...variable(key * 8), ...variable(value)]);
    const data = Buffer.from(value);
    return Buffer.concat([Buffer.from([...variable(key * 8 + 2), ...variable(data.length)]), data]);
  }));
  const db = new DatabaseSync(path);
  try {
    db.exec('CREATE TABLE steps(step_type INTEGER,metadata BLOB); CREATE TABLE gen_metadata(idx INTEGER,data BLOB)');
    const usage = message({ 2: 50, 3: 20, 4: 4, 5: 6, 9: 10, 10: 10, 11: 'private-response' });
    const timestamp = message({ 4: message({ 1: Math.floor(now / 1000) }) });
    const chat = message({ 4: usage, 9: timestamp, 19: 'gemini-3.5-flash' });
    db.prepare('INSERT INTO gen_metadata VALUES(1,?)').run(message({ 1: chat }));
  } finally {
    db.close();
  }
}

const kimiTurn = time => JSON.stringify({ type: 'usage.record', time, model: 'kimi-k3.1-pro',
  usage: { inputOther: 100, inputCacheRead: 40, inputCacheCreation: 30, output: 30 } }) + '\n';

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'league-report-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const agy = join(home, '.gemini', 'antigravity-cli', 'conversations');
  const codex = join(home, '.codex', 'sessions');
  const gemini = join(home, '.gemini', 'tmp');
  const kimi = join(home, '.kimi-code', 'sessions', 'private-session');
  for (const path of [agy, codex, gemini, kimi]) await mkdir(path, { recursive: true });
  conversation(join(agy, 'private.db'));
  const timestamp = new Date(now).toISOString();
  const tokens = { input_tokens: 90, output_tokens: 10, total_tokens: 100, cached_input_tokens: 20 };
  await writeFile(join(codex, 'rollout-private.jsonl'), JSON.stringify({ timestamp, type: 'event_msg',
    payload: { type: 'token_count', info: { total_token_usage: tokens, last_token_usage: tokens } } }) + '\n');
  await writeFile(join(gemini, 'session-private.json'), JSON.stringify({ sessionId: 'private-session',
    messages: [{ id: 'm1', timestamp, type: 'gemini', model: 'gemini-2.5-pro',
      tokens: { input: 100, output: 50, total: 150 }, content: 'private-message' }] }));
  const file = join(kimi, 'wire.jsonl');
  await writeFile(file, kimiTurn(now - 100 * 86400000) + kimiTurn(now));
  return { home, file };
}

const sorted = rows => rows.toSorted((a, b) => a.source.localeCompare(b.source) || a.date.localeCompare(b.date));
function display(answers) {
  return sorted(answers.flatMap(([status, report]) => {
    assert.equal(status, 200);
    return report.rows.map(row => {
      const visible = { ...row };
      delete visible.key;
      return visible;
    });
  }));
}
function report(home, headers, env) {
  const [[status, body]] = run(home, [preview(headers)], env);
  assert.equal(status, 200);
  assert.equal(body.partial, true);
  assert.doesNotMatch(JSON.stringify(body), /private-|"key"|\.usage-hub/);
  return { ...body, rows: sorted(body.rows) };
}
const read = (home, headers, env) => report(home, headers, env).rows;
const snapshot = home => join(home, '.usage-hub', 'league-history', 'last-report-v1.cache');

test('After restart a half-finished refresh cannot mix new per-tool counts into the last full report', async t => {
  const { home, file } = await fixture(t);
  const first = display(run(home, batch()));
  assert.deepEqual(first.map(r => [r.source, r.total]), [
    ['antigravity', 80], ['codex', 100], ['gemini-cli', 150], ['kimi', 200], ['kimi', 200],
  ]);
  const saved = report(home);
  assert.ok(Number.isSafeInteger(saved.savedAt) && saved.savedAt >= now && saved.savedAt <= Date.now());
  assert.deepEqual(saved.rows, first);
  await appendFile(file, kimiTurn(now));
  // Two interrupted clients have collectively read every source. Neither
  // one has finished a report that can replace the previous snapshot.
  const replies = run(home, [batch().at(-1), ...batch().slice(0, -1), preview()]);
  const updated = display([replies[0]]);
  assert.equal(updated.at(-1).total, 400);
  assert.deepEqual(sorted(replies.at(-1)[1].rows), first);
  assert.equal(replies.at(-1)[1].savedAt, saved.savedAt);
  assert.deepEqual(report(home), saved);
  const complete = display(run(home, batch()));
  assert.deepEqual(complete.filter(r => r.source === 'kimi'), updated);
  const updatedReport = report(home);
  assert.ok(updatedReport.savedAt > saved.savedAt);
  assert.deepEqual(updatedReport.rows, complete);
});

test('Saved reports respect source selection, history range, current profiles and retention on each read', async t => {
  const { home } = await fixture(t);
  const rows = display(run(home, batch()));
  const exceptKimi = rows.filter(r => r.source !== 'kimi');
  assert.deepEqual(read(home, { 'x-league-sources': tools.slice(0, -1).join(',') }), exceptKimi);
  assert.deepEqual(read(home, { 'x-league-history': undefined }), [...exceptKimi, rows.at(-1)]);
  assert.deepEqual(read(home, {}, { KIMI_CODE_HOME: join(home, 'other-account') }), exceptKimi);
  assert.deepEqual(read(home, {}, { USAGE_HUB_DISABLE_PROVIDERS: 'kimi' }), exceptKimi);
  assert.deepEqual(read(home, {}, { USAGE_HUB_LEAGUE_RETAIN: '0' }), []);
  assert.deepEqual(read(home), rows);
});

test('No retention means no saved report, and erasing a source invalidates its cached rows', async t => {
  const { home } = await fixture(t);
  const transient = display(run(home, batch({ 'x-league-retain': undefined })));
  assert.ok(transient.length > 0);
  assert.deepEqual(read(home), []);
  const saved = display(run(home, batch()));
  assert.deepEqual(read(home), saved);
  // A scan started before deletion must not restore the erased source
  // when the rest of its batch finishes.
  const [first, ...rest] = batch();
  const replies = run(home, [first, ['scan/antigravity', { 'x-league-retain': 'erase' }], ...rest]);
  assert.deepEqual(replies.map(([status]) => status), [200, 204, 200, 200, 200]);
  assert.deepEqual(read(home), saved.filter(r => r.source !== 'antigravity'));
});

test('The private report file contains only display rows, without session keys or raw identifiers', async t => {
  const { home } = await fixture(t);
  const parts = run(home, batch());
  const path = snapshot(home);
  if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o777, 0o600);
  const stored = await readFile(path, 'utf8');
  assert.ok(!stored.includes(home));
  assert.doesNotMatch(stored, /private-|\.usage-hub|"key"|"session"|"path"/);
  for (const [, part] of parts) for (const row of part.rows) {
    assert.ok(row.key && !stored.includes(row.key));
  }
  const data = JSON.parse(stored.slice(stored.indexOf('\n') + 1));
  assert.deepEqual(sorted(data.rows), display(parts));
  assert.equal(data.at, report(home).savedAt);
});

test('Damaged and symlinked reports fall back to checkpoints without claiming a complete snapshot', async t => {
  const { home, file } = await fixture(t);
  const first = display(run(home, batch()));
  const path = snapshot(home);
  const copy = join(home, 'older-report');
  await appendFile(file, kimiTurn(now));
  const current = display(run(home, [batch().at(-1)]));
  const fallback = [...first.filter(r => r.source !== 'kimi'), ...current];
  assert.deepEqual(read(home), first);
  await rename(path, copy);
  // Alter a valid numeric field without updating its checksum.
  const damaged = (await readFile(copy, 'utf8')).replace('"total":200', '"total":201');
  await writeFile(path, damaged, { mode: 0o600 });
  const afterDamage = report(home);
  assert.equal(afterDamage.savedAt, undefined);
  assert.deepEqual(afterDamage.rows, fallback);
  assert.equal(await readFile(path, 'utf8'), damaged);
  if (process.platform !== 'win32') {
    await rm(path);
    await symlink(copy, path);
    const afterLink = report(home);
    assert.equal(afterLink.savedAt, undefined);
    assert.deepEqual(afterLink.rows, fallback);
  }
});
