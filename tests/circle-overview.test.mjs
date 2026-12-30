import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createMonthReader } from '../collector/league/month.mjs';
import { scan } from '../collector/league/route.mjs';

const now = Date.parse('2026-12-30T10:20:00Z');
const day = 86400000;

async function temporaryHome(t) {
  const home = await mkdtemp(join(tmpdir(), 'burnrings-circle-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

test('circle overview sees only a completed dashboard read and reuses checked account stamps', async () => {
  let calls = 0;
  const month = createMonthReader(async (source, env, at, history, { onUsage }) => {
    calls++;
    assert.equal(history, false);
    onUsage('mirrored', now - day, 'other', 1000);
    onUsage('mirrored', now, 'other', 3000);
    if (source === 'kimi') throw Error('incomplete');
    if (env.CLAUDE_CONFIG_DIR) onUsage('mirrored', now, 'other', 500);
    return { version: 1, rows: [], partial: false };
  });
  const desktop = { sources: {
    claude: { accounts: [{ key: 'work', values: { CLAUDE_CONFIG_DIR: '/synthetic/profile' } }] },
    codex: { mode: 'off' },
  } };
  const cards = ['claude', 'claude--work', 'kimi', 'codex', 'antigravity--remote'].map(id => ({ id }));
  assert.equal(month.requested(now), false);
  assert.equal(month.overview(now), undefined);
  assert.equal(calls, 0);
  assert.equal(month.requested(now + 60000), true);
  assert.equal(month.requested(now + 120000), false);
  const both = await Promise.all([month(cards, desktop, {}, now), month(cards, desktop, {}, now)]);
  assert.equal(calls, 3);
  assert.deepEqual(both[0], both[1]);
  assert.deepEqual(both[0].incompleteProviders, ['kimi']);
  const expected = { date: '2026-12-30', today: 3500, month: 4500, partial: true, at: now };
  assert.deepEqual(month.overview(now + 60000), expected);
  assert.equal(month.overview(now - 1), undefined);
  assert.equal(month.overview(now + 91000), undefined);
  await month(cards, desktop, {}, now + 92000);
  assert.equal(calls, 3);
  assert.deepEqual(month.overview(now + 93000), { ...expected, at: now + 92000 });
  cards[0].tokenEstimates = [{ basis: 'session_logs', totalTokens: 77 }];
  await month(cards, desktop, {}, now + 94000);
  assert.equal(calls, 5);
  month.clearOverview();
  assert.equal(month.requested(now + 95000), false);
  assert.equal(month.overview(now + 95000), undefined);
  await month([], desktop, {}, now + 96000);
  assert.equal(month.overview(now + 96000), undefined);
});

test('a privacy change while scanning discards the pending snapshot', async () => {
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const month = createMonthReader(async (source, env, at, history, { onUsage }) => {
    onUsage('local', now, 'other', 4000);
    await pending;
    return { version: 1, rows: [], partial: false };
  });
  const initial = month([{ id: 'kimi' }], {}, {}, now);
  month.clearOverview();
  finish();
  await initial;
  assert.equal(month.overview(now), undefined);
});

test('the same pass prices the local billing month and counts the UTC month on both sides of midnight', async t => {
  const previous = process.env.TZ;
  t.after(() => {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  });
  const home = await temporaryHome(t);
  const root = join(home, '.claude');
  const project = join(root, 'projects', 'synthetic');
  await mkdir(project, { recursive: true });
  const dates = ['2026-11-19T12:00Z', '2026-11-30T15:30Z', '2026-11-30T17:30Z', '2026-12-01T01:00Z', '2026-12-01T10:00Z'];
  await writeFile(join(project, 'test.jsonl'), dates.map((date, i) => JSON.stringify({
    type: 'assistant', timestamp: new Date(date).toISOString(), sessionId: 'synthetic', requestId: 'r' + i,
    message: { id: 'm' + i, model: 'claude-sonnet-4-6', usage: { input_tokens: 1000, output_tokens: 0 } },
  })).join('\n') + '\n');
  for (const [zone, at, local, today, utc] of [
    ['Asia/Shanghai', '2026-11-30T18:00Z', 1000, 2000, 3000],
    ['Asia/Shanghai', '2026-12-01T02:00Z', 2000, 1000, 1000],
    ['America/Los_Angeles', '2026-12-01T02:00Z', 4000, 1000, 1000],
    ['America/Los_Angeles', '2026-12-01T12:00Z', 1000, 2000, 2000],
  ]) {
    process.env.TZ = zone;
    const time = Date.parse(at);
    let calls = 0;
    const month = createMonthReader((...args) => { calls++; return scan(...args); });
    const result = await month([{ id: 'claude' }], {}, { HOME: home, CLAUDE_CONFIG_DIR: root }, time);
    assert.equal(result.historyPoints.reduce((n, row) => n + row.tokens, 0), local, zone + ' ' + at);
    assert.deepEqual(month.overview(time), { date: at.slice(0, 10), today, month: utc, partial: false, at: time });
    assert.equal(calls, 1);
  }
});

test('UTC rollover invalidates the old overview even while the local calendar day is unchanged', async () => {
  let calls = 0;
  const month = createMonthReader(async (source, env, at, history, { onUsage }) => {
    calls++;
    onUsage('recent', at, 'other', 1500);
    return { version: 1, rows: [], partial: true };
  });
  const midnight = Date.parse('2026-12-31T00:00Z');
  await month([{ id: 'codex' }], {}, {}, midnight - 1000);
  assert.equal(month.overview(midnight), undefined);
  await month([{ id: 'codex' }], {}, {}, midnight);
  assert.deepEqual(month.overview(midnight), { date: '2026-12-31', today: 1500, month: 1500, partial: true, at: midnight });
  assert.equal(calls, 2);
});

test('overview route requires cloud and a same-origin loopback POST and never exposes extra fields', async t => {
  const home = await temporaryHome(t);
  const folder = join(home, '.usage-hub');
  await mkdir(folder);
  const route = new URL('../collector/league/route.mjs', import.meta.url).href;
  const script = `
    import { serveLeague } from ${JSON.stringify(route)};
    const url = new URL('http://127.0.0.1:4317/league/overview');
    const results = [];
    let calls = 0;
    for (const [method, remoteAddress, origin, tag] of [
      ['GET'], ['POST', '203.0.113.1'], ['POST', '::1', 'https://invalid.example'], ['POST', '::1', null, ''],
      ['POST', '::1'], ['POST', '127.0.0.1'],
    ]) {
      const req = { method, socket: { remoteAddress }, headers: { origin: origin ?? url.origin, 'x-league-local': tag ?? 'scan' } };
      const res = { setHeader() {}, writeHead(status) { this.status = status; },
        end(data) { results.push([this.status, data && this.status === 200 ? JSON.parse(data) : null]); } };
      await serveLeague(req, res, url, { overview: () => ++calls === 1 ? undefined :
        { date: '2026-12-30', at: ${now}, today: 33, month: 4400, partial: true, rows: ['never'], key: 'never' } });
    }
    console.log(JSON.stringify({ results, calls }));
  `;
  for (const mode of ['cloudSync', 'localAndFeeds']) {
    await writeFile(join(folder, 'network-policy.json'), JSON.stringify({ version: 1, mode }));
    const { results, calls } = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8', env: { HOME: home, USERPROFILE: home, USAGE_HUB_DESKTOP: '1' },
    }));
    assert.deepEqual(results.map(([status]) => status), [405, 403, 403, 403, ...(mode === 'cloudSync' ? [204, 200] : [403, 403])]);
    assert.equal(calls, mode === 'cloudSync' ? 2 : 0);
    if (calls) assert.deepEqual(results.at(-1)[1], { date: '2026-12-30', at: now, today: 33, month: 4400, partial: true });
  }
});
