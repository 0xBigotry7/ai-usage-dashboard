// Later model names between the computers of one account. Every app and service
// up to 1.5.1 knows only the row 'other', and has to keep the same totals.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createCloudSyncClient } from '../collector/cloud-sync.mjs';
import { day, laterNames, merge, summarize } from '../collector/league/stats.mjs';
import { buildOutboundInspection } from '../collector/outbound-inspector.mjs';
import { validateDailyRow } from '../league/sync.mjs';
import { createWorkerFetchHarness } from './cloud-service.mjs';

const today = day(Date.now());
const other = (key, total, more = {}) => ({ date: today, source: 'codex', model: 'other', key: key.repeat(32), total,
  cache: 0, output: 0, write: 0, ...more });
const part = (total, model = 'gpt-6-luna') => ({ model, total, cache: 0, output: 0, write: 0 });
const totals = rows => {
  const { total, byModel, value } = summarize(merge([{ version: 1, rows }]), today.slice(0, 7));
  return { total, byModel, value };
};

// A service up to 1.5.1 refuses a whole batch over a name that is not in its
// list, and ignores the question for names.
const before = fetchImpl => async (url, init = {}) => {
  if (String(init.body ?? '').includes('"other:')) return Response.json({ error: 'Invalid daily usage row' }, { status: 400 });
  const answer = await fetchImpl(url, init);
  if (!String(url).includes('/v1/sync/pull')) return answer;
  const data = await answer.json();
  // It would return such rows, if there are any, among the others.
  const mergedRows = [...data.mergedRows, ...(data.namedRows ?? [])];
  delete data.names;
  delete data.namedRows;
  return Response.json({ ...data, mergedRows });
};

async function account(t) {
  const home = await mkdtemp(join(tmpdir(), 'burnrings-names-sync-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const harness = createWorkerFetchHarness();
  t.after(() => harness.close());
  const service = { fetch: harness.fetchImpl };
  let login;
  async function computer(name, rows) {
    const env = { HOME: join(home, name) };
    const own = { env, rows, file: join(env.HOME, '.usage-hub', 'cloud-sync.json') };
    own.client = createCloudSyncClient({ env, fetchImpl: (url, init) => service.fetch(url, init), readOverviewRows: () => own.rows });
    if (login) await own.client.link(login);
    else login = { handle: 'NameSync', recoveryCode: (await own.client.register({ handle: 'NameSync' })).recoveryCode };
    own.state = async () => JSON.parse(await readFile(own.file, 'utf8'));
    own.sync = () => own.client.sync();
    // The page sends its own report, and gets that of all computers.
    own.report = async () => totals(((await own.client.readCombinedLeague({ rows: own.rows })) ?? own).rows
      .map((row, i) => ({ ...row, key: row.key ?? i.toString(16).padStart(32, 'f'), device: undefined })));
    // Any request with the sign-in of this computer, such as an older app's.
    own.ask = async (path, init = {}) => {
      const answer = await harness.fetchImpl('https://service.invalid' + path, { ...init,
        headers: { authorization: 'Bearer ' + (await own.state()).sessionToken, 'content-type': 'application/json' } });
      assert.equal(answer.status, 200, path);
      return answer.json();
    };
    return own;
  }
  const sent = () => harness.requests.filter(request => request.url.endsWith('/v1/sync/push'))
    .map(request => JSON.parse(request.body).dailyUsage.map(row => row.model));
  return { harness, service, computer, sent };
}

test('The service takes a later name only as a part of a row "other"', () => {
  const row = model => validateDailyRow({ utcDate: today, source: 'codex', model, sessionHash: 'a'.repeat(32), totalTokens: 100 }, Date.now());
  for (const name of [...laterNames, 'gpt-6.3-astra', 'claude-opus-5-6']) assert.equal(row('other:' + name)?.model, 'other:' + name);
  for (const name of laterNames) assert.equal(row(name), null, name);
  for (const model of ['other:', 'other:other', 'other:acme', 'other:gpt-6-luna-acme', 'other:openai/gpt-6-luna', 'other:other:gpt-6-luna',
    'OTHER:gpt-6-luna', ' other:gpt-6-luna', 'other:gpt-6-luna ', 'acme:gpt-6-luna']) assert.equal(row(model), null, model);
});

test('Names wait for a service that takes them, and then give other computers a value, with every total as before', async t => {
  const { harness, service, computer, sent } = await account(t);
  service.fetch = before(harness.fetchImpl);
  const a = await computer('a', [other('1', 10_000, { parts: [part(7000), part(1000, 'gpt-6.3-astra')] }), other('2', 500),
    { ...other('1', 3000), model: 'gpt-5.5' }]);
  const b = await computer('b', [other('3', 2000)]);
  for (const own of [a, a, b, b]) await own.sync();
  assert.deepEqual(sent().flat().sort(), ['gpt-5.5', 'other', 'other', 'other'], 'nothing that this service does not know');
  assert.equal((await a.state()).lastError, null);
  const without = await b.report();
  assert.deepEqual([without.total, without.byModel], [15_500, { 'gpt-5.5': 3000, other: 12_500 }]);

  // What the apps up to 1.5.1 ask for, and what the account looks like to the League.
  const old = async () => {
    const pull = await b.ask('/v1/sync/pull?changes=1&sources=codex');
    const since = await b.ask('/v1/sync/pull?since=' + today);
    for (const answer of [pull, since]) assert.deepEqual([answer.names, answer.namedRows], [undefined, undefined]);
    await b.ask('/v1/sync/leaderboard/publish', { method: 'POST', body: JSON.stringify({ periods: [today.slice(0, 7), today] }) });
    return { rows: pull.mergedRows, since: since.mergedRows, totals: since.totals,
      devices: [pull, since].map(answer => answer.devices.map(device => [device.label, device.totalTokens, device.activeDays])),
      published: harness.sqlite.prepare('SELECT period, thousands FROM league_results ORDER BY period').all().map(row => ({ ...row })),
      days: harness.sqlite.prepare("SELECT rollup FROM sync_partitions WHERE kind = 'day'").all().map(row => row.rollup) };
  };
  const earlier = await old();
  assert.equal(earlier.totals.totalTokens, 15_500);

  // The service is updated. The first sync learns of it, the second sends names.
  service.fetch = harness.fetchImpl;
  const marks = () => sent().flat().filter(model => model.startsWith('other:'));
  await a.sync();
  assert.deepEqual(marks(), []);
  await a.sync();
  assert.deepEqual(marks(), ['other:gpt-6-luna', 'other:gpt-6.3-astra']);
  const count = sent().length;
  const again = await a.sync();
  assert.deepEqual([again.push.acceptedDaily, sent().length], [0, count]);

  assert.deepEqual(await old(), earlier, 'an app up to 1.5.1 sees no difference');
  assert.doesNotMatch(earlier.days.join(), /other:/);
  await b.sync();
  const report = await b.report();
  assert.equal(report.total, 15_500);
  assert.deepEqual(report.byModel, { 'gpt-5.5': 3000, 'gpt-6-luna': 7000, 'gpt-6.3-astra': 1000, other: 4500 });
  assert.ok(report.value > without.value);
  assert.equal((await b.client.getStatus()).mergedSummary.totalTokens, 15_500);
  // The account's rows of this service, as the new app gets them.
  const pull = await b.ask('/v1/sync/pull?changes=1&names=1&sources=codex');
  assert.deepEqual(pull.names, [...laterNames]);
  assert.deepEqual(pull.mergedRows, earlier.rows);
  assert.deepEqual(pull.namedRows.map(row => [row.model, row.totalTokens]).sort(), [['other:gpt-6-luna', 7000], ['other:gpt-6.3-astra', 1000]]);
});

test('More usage raises a row and its names together', async t => {
  const { computer } = await account(t);
  const a = await computer('a', [other('1', 1000, { parts: [part(600)] })]);
  const b = await computer('b', []);
  await a.sync();
  await a.sync();
  a.rows = [other('1', 5000, { parts: [part(600), part(4000, 'gpt-5.6-terra')] })];
  for (const own of [a, b]) await own.sync();
  const { total, byModel } = await b.report();
  assert.deepEqual([total, byModel], [5000, { 'gpt-5.6-terra': 4000, 'gpt-6-luna': 600, other: 400 }]);
});

// A long upload shows how many days are done.
test('An upload goes day by day, each with its names', async t => {
  const { harness, computer } = await account(t);
  const days = [2, 1, 0].map(back => day(Date.now() - back * 86_400_000));
  const a = await computer('a', days.map((date, i) => other(String(i), 1000, { date, parts: [part(600)] })));
  await a.sync();
  const rows = harness.requests.filter(request => request.url.endsWith('/v1/sync/push')).flatMap(request => JSON.parse(request.body).dailyUsage);
  assert.deepEqual(rows.map(row => [row.utcDate, row.model]), days.flatMap(date => [[date, 'other'], [date, 'other:gpt-6-luna']]));
});

test('A session on two computers counts once, whichever of them knows its names', async t => {
  const { computer } = await account(t);
  // The same log: computer a has the names, b is on an older app and read a little more of it.
  const a = await computer('a', [other('1', 1000, { parts: [part(600)] })]);
  const b = await computer('b', [other('1', 1200)]);
  const c = await computer('c', []);
  for (const own of [a, a, b, c, a]) await own.sync();
  for (const own of [a, c]) {
    const { total, byModel } = await own.report();
    assert.deepEqual([total, byModel], [1200, { 'gpt-6-luna': 600, other: 600 }]);
  }
});

test('After an update the app loads its earlier days again, once, for their names', async t => {
  const { harness, computer } = await account(t);
  const a = await computer('a', [other('1', 1000, { parts: [part(600)] })]);
  const b = await computer('b', []);
  for (const own of [a, a, b]) await own.sync();
  // As an app up to 1.5.1 leaves the file: it keeps no field that it does not know.
  const state = await b.state();
  assert.ok(Number.isSafeInteger(state.dayCursor));
  for (const field of ['namedRows', 'acceptedNames']) delete state[field];
  await writeFile(b.file, JSON.stringify(state));
  assert.deepEqual((await b.report()).byModel, { other: 1000 });
  const pulls = () => harness.requests.filter(request => request.url.includes('/v1/sync/pull')).map(request => new URL(request.url).searchParams);
  await b.sync();
  assert.equal(pulls().at(-1).get('dayCursor'), null);
  assert.deepEqual((await b.report()).byModel, { 'gpt-6-luna': 600, other: 400 });
  await b.sync();
  assert.equal(pulls().at(-1).get('dayCursor'), String(state.dayCursor));
  assert.deepEqual((await b.report()).byModel, { 'gpt-6-luna': 600, other: 400 });
});

// An app reads answers up to 32 MB. All rows of an account with many sessions come close.
test('Names never make the answer to a large account too big for the app', async t => {
  const { harness, computer } = await account(t);
  const a = await computer('a', [other('1', 1000, { parts: [part(600)] })]);
  await a.sync();
  const copies = (model, count, back) => harness.sqlite.prepare(`
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
    INSERT INTO sync_daily_usage SELECT account_id, device_id, ?, source, model, printf('%032x', i), total_tokens, input_tokens,
      cached_tokens, cache_write_tokens, output_tokens, reasoning_tokens, updated_at FROM sync_daily_usage, n WHERE model = ? AND utc_date = ?`).run(count, day(Date.now() - back * 86_400_000), model, today).changes;
  assert.equal(copies('other', 70_000, 2), 70_000);
  for (const back of [3, 2]) assert.equal(copies('other:gpt-6-luna', 9000, back), 9000);
  const answer = await a.ask('/v1/sync/pull?changes=1&names=1');
  assert.equal(answer.mergedRows.length, 70_001);
  assert.ok(JSON.stringify(answer).length < 32 * 1024 * 1024);
  // The newest stay.
  assert.deepEqual(Object.entries(Object.groupBy(answer.namedRows, row => row.utcDate)).map(([date, rows]) => [date, rows.length]),
    [[day(Date.now() - 3 * 86_400_000), 998], [day(Date.now() - 2 * 86_400_000), 9000], [today, 1]]);
  // More rows than that alone leave no room, and no total or row is missing.
  assert.equal(copies('other', 20_000, 4), 20_000);
  const more = await a.ask('/v1/sync/pull?changes=1&names=1');
  assert.deepEqual([more.mergedRows.length, more.namedRows.length, more.devices[0].totalTokens], [90_001, 0, 90_001_000]);
});

test('A name that such an answer leaves out is sent once, not with every sync', async t => {
  const { harness, computer, sent } = await account(t);
  const a = await computer('a', [other('1', 1000, { date: day(Date.now() - 5 * 86_400_000), parts: [part(600)] })]);
  await a.sync();
  harness.sqlite.prepare(`
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 80000)
    INSERT INTO sync_daily_usage SELECT account_id, device_id, ?, source, model, printf('%032x', i), total_tokens, input_tokens,
      cached_tokens, cache_write_tokens, output_tokens, reasoning_tokens, updated_at FROM sync_daily_usage, n WHERE model = 'other'`).run(today);
  // All days come once more, as after an update.
  await writeFile(a.file, JSON.stringify({ ...await a.state(), namedRows: null, acceptedNames: null }));
  await a.sync();
  assert.deepEqual((await a.state()).namedRows, []);
  const count = sent().length;
  for (let i = 0; i < 3; i++) await a.sync();
  assert.deepEqual(sent().slice(count), [['other:gpt-6-luna']]);
});

test('A name that only a later app knows is kept for it, and neither shown nor sent', async t => {
  const { harness, service, computer, sent } = await account(t);
  const a = await computer('a', [other('1', 1000, { parts: [part(600)] })]);
  const b = await computer('b', [other('3', 50, { parts: [part(50, 'gpt-9-neptune')] })]);
  for (const own of [a, a]) await own.sync();
  service.fetch = async (url, init) => {
    const answer = await harness.fetchImpl(url, init);
    if (!String(url).includes('/v1/sync/pull')) return answer;
    const data = await answer.json();
    const extra = (data.namedRows ?? []).map(row => ({ ...row, model: 'other:gpt-9-neptune', totalTokens: 300 }));
    return Response.json({ ...data, names: [...data.names, 'gpt-9-neptune'], namedRows: [...data.namedRows, ...extra, { model: 'other:Not A Name' }, null] });
  };
  for (const own of [b, b]) await own.sync();
  assert.deepEqual((await b.report()).byModel, { 'gpt-6-luna': 600, other: 450 });
  const state = await b.state();
  assert.deepEqual(state.namedRows.map(row => row.model), ['other:gpt-6-luna', 'other:gpt-9-neptune']);
  assert.deepEqual(state.acceptedNames, [...laterNames]);
  assert.doesNotMatch(JSON.stringify(sent()), /neptune/);
});

test('If the service goes back to the version before, totals stay, and sync goes on once the names are deleted', async t => {
  const { harness, service, computer, sent } = await account(t);
  const a = await computer('a', [other('1', 1000, { parts: [part(600)] })]);
  const b = await computer('b', []);
  for (const own of [a, a, b]) await own.sync();
  service.fetch = before(harness.fetchImpl);
  a.rows = [other('1', 1500, { parts: [part(1100)] })];
  const uploads = sent().length;
  // The upload with a name is refused. Nothing that is not understood is taken over.
  await assert.rejects(a.sync());
  for (const own of [a, b]) await assert.rejects(own.sync(), /Incomplete daily snapshot/);
  assert.equal((await b.report()).total, 1000);
  assert.equal((await b.client.getStatus()).mergedSummary.totalTokens, 1000);

  // The statement from docs/cloud-sync.md.
  const sql = (await readFile(new URL('../docs/cloud-sync.md', import.meta.url), 'utf8')).match(/DELETE FROM sync_daily_usage WHERE model LIKE [^;]+;/)[0];
  assert.equal(harness.sqlite.prepare(sql).run().changes, 1);
  for (const own of [a, a, b]) await own.sync();
  assert.deepEqual(sent().slice(uploads).flat().filter(model => model.startsWith('other:')), [], 'the harness saw no further name');
  assert.deepEqual([(await b.report()).total, (await b.report()).byModel], [1500, { other: 1500 }]);
  // And forward again.
  service.fetch = harness.fetchImpl;
  for (const own of [a, a, b]) await own.sync();
  assert.deepEqual([(await b.report()).total, (await b.report()).byModel], [1500, { 'gpt-6-luna': 1100, other: 400 }]);
});

test('Day sums that the version before cached with names in them are added up again', async t => {
  const { harness, computer } = await account(t);
  const a = await computer('a', [other('1', 3000, { parts: [part(2000)] })]);
  await a.sync();
  assert.equal(harness.sqlite.prepare("SELECT COUNT(*) AS n FROM sync_daily_usage WHERE model LIKE 'other:%'").get().n, 1);
  const ask = async () => {
    const { devices } = await a.ask('/v1/sync/pull?changes=1');
    const { published } = await a.ask('/v1/sync/leaderboard/publish', { method: 'POST', body: JSON.stringify({ periods: [today.slice(0, 7)] }) });
    return { device: devices[0].totalTokens, published: published.map(({ published, thousands }) => [published, thousands]) };
  };
  const right = await ask();
  assert.deepEqual(right, { device: 3000, published: [[true, 3]] });
  const cached = JSON.stringify({ scores: [['codex', 'other', 3000], ['codex', 'other:gpt-6-luna', 2000]], devices: [[(await a.state()).deviceId, 5000]] });
  assert.equal(harness.sqlite.prepare("UPDATE sync_partitions SET rollup = ? WHERE kind = 'day'").run(cached).changes, 1);
  assert.deepEqual(await ask(), right);
});

test('The preview shows every name that an upload sends', async t => {
  const { harness, computer } = await account(t);
  const named = [other('1', 1000, { parts: [part(600)] }), other('2', 400, { parts: [part(400, 'acme-private')] })];
  const counts = body => body.dailyUsage.map(row => [row.model, row.totalTokens]).sort((a, b) => a[1] - b[1]);
  // Before a sign-in: all that the newest service would take.
  const nobody = await mkdtemp(join(tmpdir(), 'burnrings-names-preview-'));
  t.after(() => rm(nobody, { recursive: true, force: true }));
  const first = await buildOutboundInspection({ env: { HOME: nobody }, readOverviewRows: () => named });
  assert.deepEqual(counts(first.dryRunPayload.body), [['other', 400], ['other:gpt-6-luna', 600], ['other', 1000]]);

  const a = await computer('a', named.map(row => ({ ...row, parts: undefined })));
  await a.sync();
  a.rows = named;
  const preview = await buildOutboundInspection({ env: a.env, readOverviewRows: () => named });
  assert.deepEqual(counts(preview.dryRunPayload.body), [['other:gpt-6-luna', 600]]);
  const count = harness.requests.length;
  await a.sync();
  const push = harness.requests.slice(count).find(request => request.url.endsWith('/v1/sync/push'));
  assert.deepEqual(JSON.parse(push.body).dailyUsage, preview.dryRunPayload.body.dailyUsage);
  assert.doesNotMatch(JSON.stringify(harness.requests), /acme/);
});

test('Replacing the cloud totals compares and uploads each token once', async t => {
  const { computer } = await account(t);
  const a = await computer('a', [other('1', 1000, { parts: [part(600)] })]);
  const b = await computer('b', [other('3', 300, { parts: [part(300)] })]);
  for (const own of [a, a, b, b, a]) await own.sync();
  a.rows = [other('1', 800, { parts: [part(500)] })];
  const ask = await a.client.replaceUsage();
  assert.deepEqual([ask.cloud.totalTokens, ask.local.totalTokens], [1000, 800]);
  await a.client.replaceUsage({ replace: true, expectedTokens: 800 });
  for (const own of [a, b]) await own.sync();
  assert.deepEqual([(await b.report()).total, (await b.report()).byModel], [1100, { 'gpt-6-luna': 800, other: 300 }]);
  assert.deepEqual([(await a.report()).total, (await a.report()).byModel], [1100, { 'gpt-6-luna': 800, other: 300 }]);
});
