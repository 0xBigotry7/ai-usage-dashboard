// Signing in is all it takes. The service here is the Worker in this
// repository, on an in-memory database; no test reaches another computer.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createCloudSyncClient, handleCloudSyncRequest, publicSyncStatus } from '../collector/cloud-sync.mjs';
import { createHistoryStore } from '../collector/history.mjs';
import { retainHistory } from '../collector/league/history.mjs';
import { buildOutboundInspection } from '../collector/outbound-inspector.mjs';
import { pageLanguage } from '../collector/sign-in-page.mjs';
import { createWorkerFetchHarness, mockIdentity, serveWorker } from './cloud-service.mjs';
import { signed } from './signed.mjs';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const paths = (requests, from = 0) => requests.slice(from).map(r => `${r.method} ${new URL(r.url).pathname}`);
async function until(read, what, ms = 15_000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > end) assert.fail(`Timed out: ${what}`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

async function setup(t) {
  const home = await mkdtemp(join(tmpdir(), 'burnrings-sign-in-'));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const harness = createWorkerFetchHarness();
  t.after(() => harness.close());
  Object.assign(harness.env, {
    GITHUB_CLIENT_ID: 'gh', GITHUB_CLIENT_SECRET: 'gh-secret', GOOGLE_CLIENT_ID: 'go', GOOGLE_CLIENT_SECRET: 'go-secret',
  });
  const clock = { at: Math.floor(Date.now() / HOUR) * HOUR + 20 * 60_000 };
  function device(name, used, total) {
    const machine = { used, total, offline: false, scans: 0 };
    machine.ctx = { readLocalQuotaHourly: () => [{
      providerId: 'codex', windowId: 'weekly', usedPercent: machine.used,
      capturedAt: new Date(clock.at).toISOString(), resetsAt: new Date(clock.at + 48 * HOUR + 1234).toISOString(),
    }] };
    const options = {
      env: { HOME: join(home, name) }, now: () => clock.at,
      canUseCloud: () => machine.cloud !== false,
      fetchImpl: (url, init) => {
        if (machine.offline === true || (machine.offline && machine.offline.test(url))) throw new Error('offline');
        return harness.fetchImpl(url, init).then(answer => machine.answer?.(answer, String(url)) ?? answer);
      },
      prepareOverview: async () => { machine.scans++; },
      readOverviewRows: () => [{ date: new Date(clock.at).toISOString().slice(0, 10), source: 'codex', model: 'gpt-5.4',
        key: name, total: machine.total, cache: 0, output: 0, write: 0 }],
    };
    machine.client = createCloudSyncClient(options);
    machine.file = machine.client.stateFile;
    machine.restart = () => {
      machine.client.stopAutoSync();
      machine.client = createCloudSyncClient(options);
    };
    t.after(() => machine.client.stopAutoSync());
    return machine;
  }
  return { home, harness, clock, device };
}

test('Two devices: signing in is the only step, and the board is never joined', async t => {
  const { harness, device } = await setup(t);
  const a = device('a', 22, 1000), b = device('b', 84, 500);
  await a.client.startAutoSync(a.ctx);
  await b.client.startAutoSync(b.ctx);
  assert.equal(harness.requests.length, 0, 'nothing leaves before sign-in');

  const { recoveryCode, status } = await a.client.register({ handle: 'OneStep', deviceLabel: 'MacBook Pro' });
  assert.equal(status.autoSync, true);
  assert.equal(status.includeQuota, true);
  assert.equal(status.autoPublishLeaderboard, false);
  await until(async () => (await a.client.getStatus()).mergedSummary.totalTokens === 1000, 'the first upload');

  // The answer to the sign-in already holds the other computer's data.
  const linked = await b.client.link({ handle: 'OneStep', recoveryCode, deviceLabel: 'Mac mini' });
  assert.equal(linked.pull.totals.totalTokens, 1000);
  const [ring] = await b.client.withRemoteQuotas([]);
  assert.match(ring.name, /^OpenAI Codex · MacBook Pro/);
  assert.equal(ring.windows[0].usedPercent, 22);
  await until(async () => (await b.client.getStatus()).mergedSummary.totalTokens === 1500, 'the second upload');

  await a.client.refresh(a.ctx);
  // The last contact was in this same minute of the frozen clock.
  assert.equal((await a.client.refresh(a.ctx)).reason, 'recent');
  assert.ok(!paths(harness.requests).some(p => /leaderboard|league|join/.test(p)), 'nothing public');
  assert.equal(harness.sqlite.prepare('SELECT COUNT(*) AS n FROM league_members').get().n, 0);
  assert.equal(harness.sqlite.prepare('SELECT COUNT(*) AS n FROM league_results').get().n, 0);
  const sent = harness.requests.filter(r => r.url.endsWith('/push')).map(r => r.body).join('');
  assert.doesNotMatch(sent, /prompt|path|\/Users|hostname|"key"/i);
});

test('Days saved for BurnBoard go out with the first upload, as the preview and the sheet say', async t => {
  const { home, harness, clock, device } = await setup(t);
  const a = device('a', 10, 1000);
  const env = { HOME: join(home, 'a') };
  const date = new Date(clock.at - 60 * DAY).toISOString().slice(0, 10);
  await retainHistory('codex', env, { version: 1, rows: [
    { date, source: 'codex', model: 'other', key: '0'.repeat(32), total: 50, cache: 0, output: 0, write: 0 },
  ] }, clock.at, true, join(env.HOME, '.usage-hub', 'league-history'));
  const dates = body => body.dailyUsage.map(row => row.utcDate);
  const preview = await buildOutboundInspection({ env, stateFile: a.file, now: clock.at, readLocalQuotaHourly: () => [] });
  assert.deepEqual(dates(preview.dryRunPayload.body), [date]);
  await a.client.register({ handle: 'SavedDays' });
  await a.client.sync(a.ctx);
  assert.ok(dates(JSON.parse(harness.requests.find(r => r.url.endsWith('/push')).body)).includes(date));
  const sheet = await readFile(new URL('../apps/macos-menu-bar/Sources/UsageMenuBar/SettingsPage.swift', import.meta.url), 'utf8');
  assert.match(sheet, /daily token counts by tool and model \(this month and any saved history\)/);
});

test('Pause stops both directions, survives a restart and a new sign-in; resume catches up', async t => {
  const { harness, clock, device } = await setup(t);
  const a = device('a', 10, 1000);
  await a.client.startAutoSync(a.ctx);
  const { recoveryCode } = await a.client.register({ handle: 'PauseMe' });
  await until(async () => (await a.client.getStatus()).mergedSummary.totalTokens === 1000, 'the first upload');
  const paused = await a.client.updateSettings({ autoSync: false });
  assert.equal(paused.status.paused, true);
  assert.equal(paused.status.connected, true);
  assert.equal(paused.status.includeQuota, true, 'pausing keeps what syncs');
  const before = harness.requests.length;
  a.total = 4000;
  clock.at += 10 * 60_000;
  assert.equal((await a.client.refresh(a.ctx)).reason, 'paused');
  a.restart();
  await a.client.startAutoSync(a.ctx, 5);
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(harness.requests.length, before, 'no request while paused');
  // The session ends and the person signs in again: still paused.
  const again = await a.client.link({ handle: 'PauseMe', recoveryCode });
  assert.equal(again.status.paused, true);
  a.client.stopAutoSync();
  await a.client.startAutoSync(a.ctx);
  await a.client.updateSettings({ autoSync: true });
  await until(async () => (await a.client.getStatus()).mergedSummary.totalTokens === 4000, 'catching up');
});

test('A device from before this change keeps its settings and gets one offer', async t => {
  const { harness, device } = await setup(t);
  const a = device('a', 10, 1000);
  await a.client.register({ handle: 'Upgraded' });
  await until(async () => (await a.client.getStatus()).lastSyncAt, 'the pull that follows the sign-in');
  // 1.4.1 wrote neither field, and stored "off" for "never asked" too.
  const old = JSON.parse(await readFile(a.file, 'utf8'));
  delete old.quotaChosen;
  delete old.suspended;
  const load = async patch => { await writeFile(a.file, JSON.stringify({ ...old, ...patch })); a.restart(); return a.client.getStatus(); };

  let status = await load({ autoSync: true, includeQuota: false });
  assert.equal(status.includeQuota, false);
  assert.equal(status.quotaOffer, true);
  const before = harness.requests.length;
  await a.client.sync({ ...a.ctx, automatic: true });
  assert.ok(!harness.requests.slice(before).some(r => /includeQuota/.test(r.url) || /usedPercent/.test(r.body ?? '')));
  // Saying no ends it, for good.
  assert.equal((await a.client.updateSettings({ includeQuota: false })).status.quotaOffer, false);
  a.restart();
  assert.equal((await a.client.getStatus()).quotaOffer, false);

  status = await load({ autoSync: false, includeQuota: false });
  assert.equal(status.paused, true);
  assert.equal(status.quotaOffer, false, 'no offer to somebody who turned sync off');
  status = await load({ autoSync: true, includeQuota: true, autoPublishLeaderboard: true });
  assert.equal(status.autoPublishLeaderboard, true);
  assert.equal(status.quotaOffer, false);
});

test('Leaving Cloud Sync stops everything; coming back resumes sync but never publishing', async t => {
  const { harness, device } = await setup(t);
  const a = device('a', 10, 1000);
  await a.client.startAutoSync(a.ctx);
  await a.client.register({ handle: 'ThereAndBack' });
  await a.client.updateSettings({ autoPublishLeaderboard: true });
  await until(async () => (await a.client.getStatus()).lastSyncAt, 'the first sync');
  a.cloud = false;
  await a.client.pause();
  await a.client.pause();
  const stopped = await a.client.getStatus();
  for (const key of ['autoSync', 'includeQuota', 'autoPublishLeaderboard']) assert.equal(stopped[key], false, key);
  assert.equal((await a.client.resume()).status.autoSync, false, 'not without permission');
  const before = harness.requests.length;
  a.total = 2000;
  a.cloud = true;
  const back = await a.client.resume();
  assert.equal(back.status.autoSync, true);
  assert.equal(back.status.includeQuota, true);
  assert.equal(back.status.autoPublishLeaderboard, false);
  await until(async () => (await a.client.getStatus()).mergedSummary.totalTokens === 2000, 'syncing again');
  assert.ok(!paths(harness.requests, before).some(p => p.includes('leaderboard')));

  // The app's own notice of the old mode arrives after the mode came back.
  const { post } = await loopback(t, a.client);
  const late = await post('settings', { autoSync: false, includeQuota: false, autoPublishLeaderboard: false, suspend: true });
  assert.equal(late.json.status.autoSync, true);

  // Paused by hand first: leaving and returning must not switch it on.
  await a.client.updateSettings({ autoSync: false });
  a.cloud = false;
  await a.client.pause();
  a.cloud = true;
  assert.equal((await a.client.resume()).status.paused, true);
});

test('Between full syncs only a changed quota contacts the service, without a log scan', async t => {
  const { harness, clock, device } = await setup(t);
  const a = device('a', 10, 1000);
  await a.client.register({ handle: 'LightTicks' });
  await a.client.sync(a.ctx);
  const scans = a.scans, before = harness.requests.length;
  a.total = 9000;
  const light = () => a.client.sync({ ...a.ctx, automatic: true, light: true });
  assert.equal((await light()).reason, 'unchanged');
  assert.deepEqual(paths(harness.requests, before), []);
  clock.at += 5 * 60_000;
  a.used = 31;
  assert.equal((await light()).push.acceptedQuota, 1);
  assert.deepEqual(paths(harness.requests, before), ['POST /v1/sync/push', 'GET /v1/sync/pull']);
  assert.equal(a.scans, scans);
  assert.equal((await a.client.sync({ ...a.ctx, automatic: true })).pull.totals.totalTokens, 9000);
});

test('A service in trouble is asked less and less often, and at once by somebody who looks', async t => {
  const { harness, clock, device } = await setup(t);
  t.mock.timers.enable({ apis: ['setInterval'] });
  const a = device('a', 10, 1000);
  await a.client.register({ handle: 'Patient' });
  await a.client.startAutoSync(a.ctx, 1000);
  let trouble;
  a.answer = () => trouble?.();
  const start = clock.at;
  // Ticks of five minutes, each with another ring. At which did it ask?
  const asked = async ticks => {
    const at = [];
    for (let tick = 1; tick <= ticks; tick++) {
      const before = harness.requests.length;
      clock.at += 5 * 60_000;
      a.used = (clock.at - start) / HOUR;
      t.mock.timers.tick(1000);
      // It reads its settings and then waits its turn. So do these.
      await new Promise(resolve => setTimeout(resolve, 15));
      for (let turn = 0; turn < 3; turn++) await a.client.resume();
      if (harness.requests.length > before) at.push(tick);
    }
    return at;
  };
  assert.deepEqual(await asked(3), [1, 2, 3]);
  for (const status of [503, 429]) {
    trouble = () => Response.json({ error: 'Not now' }, { status });
    assert.deepEqual(await asked(34), [1, 4, 10, 22, 34], `after ${status}`);
    trouble = null;
    await a.client.refresh(a.ctx);
    assert.equal((await a.client.getStatus()).lastError, null);
    assert.deepEqual(await asked(2), [1, 2], 'back to normal');
  }
  // Without a connection nobody is asked, so the next tick tries again.
  a.offline = true;
  await asked(2);
  a.offline = false;
  assert.deepEqual(await asked(1), [1]);
});

test('A changed ring reaches a peer that looks at it, with the time it was read', async t => {
  const { clock, device } = await setup(t);
  const a = device('a', 10, 1000), b = device('b', 50, 500);
  const { recoveryCode } = await a.client.register({ handle: 'FreshRings', deviceLabel: 'A' });
  await a.client.sync(a.ctx);
  await b.client.link({ handle: 'FreshRings', recoveryCode, deviceLabel: 'B' });
  a.used = 37;
  clock.at += 5 * 60_000;
  await a.client.sync({ ...a.ctx, automatic: true, light: true });
  await b.client.refresh(b.ctx);
  const [ring] = await b.client.withRemoteQuotas([]);
  assert.equal(ring.windows[0].usedPercent, 37);
  const age = clock.at - Date.parse(ring.updatedAt);
  // The mock service stamps rows with the real clock, inside the same hour.
  assert.ok(age >= 0 && age <= 25 * 60_000);
  assert.ok(Date.parse(ring.updatedAt) >= Math.floor(clock.at / HOUR) * HOUR);
});

test('A clock that is behind does not stop the download when a new day begins', async t => {
  const { harness, clock, device } = await setup(t);
  const a = device('a', 10, 1000), b = device('b', 50, 500);
  const { recoveryCode } = await a.client.register({ handle: 'Yesterday' });
  await a.client.sync(a.ctx);
  // For this computer, what A used today is from tomorrow.
  clock.at -= DAY;
  const linked = await b.client.link({ handle: 'Yesterday', recoveryCode });
  assert.equal(linked.status.lastError, null);
  await b.client.sync(b.ctx);
  assert.equal((await b.client.getStatus()).mergedSummary.totalTokens, 1500);
  // It is not counted before its day has begun here.
  assert.equal(await b.client.readCombinedLeague({ rows: [] }), undefined);
  clock.at += DAY;
  assert.equal((await b.client.readCombinedLeague({ rows: [] })).rows[0].total, 1000);
  assert.ok(harness.requests.slice(-2).every(r => !r.url.includes('/pull') || r.url.includes('dayCursor')), 'only changes');
});

test('Offline at sign-in and after it: signed in stays signed in, and it recovers', async t => {
  const { device } = await setup(t);
  const a = device('a', 10, 1000), b = device('b', 20, 500);
  const { recoveryCode } = await a.client.register({ handle: 'Offline' });
  await a.client.sync(a.ctx);
  a.offline = true;
  a.total = 3000;
  await assert.rejects(a.client.sync({ ...a.ctx, automatic: true }), { code: 'network_error' });
  const status = await a.client.getStatus();
  assert.equal(status.connected, true);
  assert.equal(status.autoSync, true);
  assert.equal(status.mergedSummary.totalTokens, 1000, 'the last merged usage stays');
  assert.ok(status.lastError);
  a.offline = false;
  // A light round is enough to clear the fault, the next full one uploads.
  await a.client.sync({ ...a.ctx, automatic: true, light: true });
  assert.equal((await a.client.getStatus()).lastError, null);
  assert.equal((await a.client.sync(a.ctx)).pull.totals.totalTokens, 3000);

  // The connection drops right after the service accepted the sign-in.
  b.offline = /\/pull/;
  const linked = await b.client.link({ handle: 'Offline', recoveryCode });
  assert.equal(linked.status.connected, true);
  assert.ok(linked.status.lastError);
  b.offline = false;
  await b.client.refresh(b.ctx);
  assert.equal((await b.client.getStatus()).mergedSummary.totalTokens, 3000);
  assert.equal((await b.client.getStatus()).lastError, null);
});

test('An upload the network cut off goes on with the first contact after it', async t => {
  const { device } = await setup(t);
  const a = device('a', 10, 1000);
  await a.client.startAutoSync(a.ctx);
  a.offline = /\/push/;
  await a.client.register({ handle: 'CutOff' });
  await until(async () => (await a.client.getStatus()).lastProblem === 'offline', 'the upload is cut off');
  a.offline = false;
  // Somebody looks at the window. This asks for the others, and sends only rings.
  await a.client.refresh(a.ctx);
  await until(async () => (await a.client.getStatus()).mergedSummary.totalTokens === 1000, 'the rest is sent', 2000);

  // A service in trouble is left alone, as before.
  a.total = 2000;
  a.answer = (answer, url) => url.endsWith('/push') ? Response.json({ error: 'Cloud sync unavailable' }, { status: 503 }) : answer;
  await assert.rejects(a.client.sync({ ...a.ctx, automatic: true }), { status: 503 });
  a.answer = null;
  const scans = a.scans;
  await a.client.refresh(a.ctx);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(a.scans, scans);
});

test('An answer the network cut off in the middle counts as a cut, not as trouble at the service', async t => {
  const { device } = await setup(t);
  const a = device('a', 10, 1000);
  await a.client.startAutoSync(a.ctx);
  a.answer = (answer, url) => url.includes('/pull')
    ? new Response(new ReadableStream({ pull: body => body.error(new TypeError('terminated')) })) : answer;
  await a.client.register({ handle: 'CutShort' });
  await until(async () => (await a.client.getStatus()).lastProblem, 'the sync has stopped');
  assert.equal((await a.client.getStatus()).lastProblem, 'offline');
  a.answer = null;
  await a.client.refresh(a.ctx);
  await until(async () => (await a.client.getStatus()).mergedSummary.totalTokens === 1000, 'everything is sent', 2000);
});

test('The app learns what kind of trouble there is, and can say it in its own language', async t => {
  const { device } = await setup(t);
  const a = device('a', 10, 1000);
  await a.client.register({ handle: 'Trouble' });
  const { post } = await loopback(t, a.client, a.ctx);
  const kinds = async () => [(await post('sync')).json.problem, (await a.client.getStatus()).lastProblem];
  a.offline = true;
  assert.deepEqual(await kinds(), ['offline', 'offline']);
  a.offline = false;
  for (const [status, error] of [[503, 'Cloud sync unavailable'], [500, 'HTTP 500'], [429, 'Too many requests']]) {
    a.answer = () => Response.json({ error }, { status });
    assert.deepEqual(await kinds(), ['service', 'service'], error);
  }
  // A page of something in between, a firewall for example.
  for (const page of ['<html>blocked</html>', '{}']) {
    a.answer = () => new Response(page, { status: 403 });
    assert.deepEqual(await kinds(), ['service', 'service'], page);
  }
  // What the service explains itself is not covered up.
  a.answer = () => Response.json({ error: 'Too many failed verification attempts. Please request a new code.' }, { status: 429 });
  assert.deepEqual(await kinds(), [undefined, null]);
  a.answer = null;
  assert.deepEqual(await kinds(), [undefined, null]);
  assert.equal((await a.client.getStatus()).lastError, null);
});

test('Signing out ends the session and the data; signing in again starts with everything on', async t => {
  const { harness, device } = await setup(t);
  const a = device('a', 10, 1000);
  const { recoveryCode } = await a.client.register({ handle: 'SignOut' });
  await a.client.sync(a.ctx);
  await a.client.updateSettings({ autoSync: false, includeQuota: false });
  await a.client.disconnect();
  const out = await a.client.getStatus();
  assert.equal(out.connected, false);
  assert.equal(out.signInExpired, false);
  const saved = JSON.parse(await readFile(a.file, 'utf8'));
  assert.equal(saved.sessionToken, null);
  assert.deepEqual(saved.cloudRows, []);
  assert.deepEqual(saved.cloudQuotaHourly, []);
  assert.equal(harness.sqlite.prepare('SELECT COUNT(*) AS n FROM sync_sessions').get().n, 0);
  const before = harness.requests.length;
  await a.client.startAutoSync(a.ctx);
  assert.equal((await a.client.refresh(a.ctx)).reason, 'paused');
  assert.equal(harness.requests.length, before);
  const { status } = await a.client.link({ handle: 'SignOut', recoveryCode });
  assert.equal(status.autoSync, true);
  assert.equal(status.includeQuota, true);
});

test('An ended session says so instead of reading as connected', async t => {
  const { clock, harness, device } = await setup(t);
  const a = device('a', 10, 1000);
  await a.client.register({ handle: 'Expired' });
  await a.client.sync(a.ctx);
  clock.at += 91 * 24 * HOUR;
  const status = await a.client.getStatus();
  assert.equal(status.connected, false);
  assert.equal(status.signInExpired, true);
  clock.at -= 91 * 24 * HOUR;
  harness.sqlite.exec('DELETE FROM sync_sessions');
  await assert.rejects(a.client.sync(a.ctx), { status: 401 });
  assert.equal((await a.client.getStatus()).signInExpired, true);
  assert.equal(publicSyncStatus({ expiresAt: null }).signInExpired, false);
});

// A registers, B and C link: every one of them knows the others.
async function three(t, handle) {
  const world = await setup(t);
  const a = world.device('a', 22, 1000), b = world.device('b', 84, 500), c = world.device('c', 41, 70);
  const { recoveryCode } = await a.client.register({ handle, deviceLabel: 'MacBook Pro' });
  await a.client.sync(a.ctx);
  await b.client.link({ handle, recoveryCode, deviceLabel: 'Mac mini' });
  await b.client.sync(b.ctx);
  await c.client.link({ handle, recoveryCode, deviceLabel: 'Mac Studio' });
  await c.client.sync(c.ctx);
  await a.client.sync(a.ctx);
  const names = async mac => (await mac.client.getStatus()).devices.map(d => d.label);
  const rings = async mac => (await mac.client.withRemoteQuotas([])).map(card => card.windows[0].usedPercent).sort();
  // The tokens of the other computers, as "All my devices", "My usage" and circles count them.
  const others = async mac => ((await mac.client.readCombinedLeague({ rows: [], currentMonth: true, everySource: true }))?.rows ?? [])
    .reduce((sum, row) => sum + row.total, 0);
  return { ...world, a, b, c, recoveryCode, names, rings, others, id: async mac => (await mac.client.getStatus()).deviceId };
}
const board = harness => harness.sqlite.prepare('SELECT thousands FROM league_results ORDER BY period').all().map(r => r.thousands);

test('Removing a computer signs it out at once and takes its rings and tokens off the others', async t => {
  const { harness, a, b, c, names, rings, others, id } = await three(t, 'SoldMac');
  a.total = 3000;
  b.total = 9000;
  await b.client.sync(b.ctx);
  await a.client.sync({ ...a.ctx, publishLeaderboard: true });
  assert.deepEqual(await names(a), ['MacBook Pro', 'Mac mini', 'Mac Studio']);
  assert.deepEqual(await rings(a), [41, 84]);
  assert.equal(await others(a), 9070);
  assert.deepEqual(board(harness), [12, 12]);

  const before = harness.requests.length;
  const answer = await a.client.removeDevice({ deviceId: await id(b) });
  assert.deepEqual(paths(harness.requests, before), [`DELETE /v1/auth/devices/${await id(b)}`], 'one request, no sync');
  assert.deepEqual(answer.status.devices.map(d => d.label), ['MacBook Pro', 'Mac Studio']);
  assert.deepEqual(await rings(a), [41]);
  assert.equal(await others(a), 70);
  await until(async () => JSON.parse(await readFile(a.file, 'utf8')).devices.length === 2, 'the file follows');
  a.restart();
  assert.deepEqual(await names(a), ['MacBook Pro', 'Mac Studio']);

  // The third computer finds out with its next look.
  assert.equal((await names(c)).length, 3);
  await c.client.sync(c.ctx);
  assert.deepEqual(await names(c), ['MacBook Pro', 'Mac Studio']);
  assert.deepEqual(await rings(c), [22]);
  assert.equal(await others(c), 3000);

  // What it uploaded stays with the account, and so does the score it is part of.
  assert.equal(harness.sqlite.prepare('SELECT MAX(total_tokens) AS n FROM sync_daily_usage').get().n, 9000);
  await a.client.sync({ ...a.ctx, publishLeaderboard: true });
  assert.deepEqual(board(harness), [12, 12]);
});

// A new computer that was set up from the old one has its logs. The service
// gives the others one row for such a session, and it may be the old one's.
for (const [how, leave] of [
  ['is removed', async (old, next) => next.client.removeDevice({ deviceId: (await old.client.getStatus()).deviceId })],
  ['disconnects', old => old.client.disconnect()],
]) test(`The others go on counting a computer when the one it was set up from ${how}`, async t => {
  const { a: next, b: old, c, others } = await three(t, 'SetUpFrom');
  const day = new Date(Date.now() - 40 * DAY).toISOString().slice(0, 10);
  const logs = counts => ({ readLocalLeagueRows: () => counts.map((total, n) => (
    { date: day, source: 'codex', model: 'gpt-5.4', key: `log${n}`, total, cache: 0, output: 0, write: 0 })) });
  await next.client.sync({ ...next.ctx, ...logs([5000, 300]) });
  await old.client.sync({ ...old.ctx, ...logs([5000, 700, 20]) });
  await c.client.sync(c.ctx);
  const all = async () => ((await c.client.readCombinedLeague({ rows: [], all: true }))?.rows ?? []).reduce((sum, row) => sum + row.total, 0);
  assert.equal(await all(), 1000 + 500 + 5720);
  await leave(old, next);
  await c.client.sync(c.ctx);
  assert.equal(await all(), 1000 + 5300);
  assert.equal(await others(c), 1000);
});

test('A circle keeps the score that a removed computer helped to reach', async t => {
  const { harness } = await setup(t);
  const circle = (action, body) => harness.fetchImpl(`https://example.org/v1/circles/${'a'.repeat(32)}/${action}`, {
    method: 'PUT', body: JSON.stringify(body),
    headers: { authorization: `Bearer ${'1'.repeat(64)}`, 'content-type': 'application/json', origin: 'http://localhost:4317' },
  }).then(answer => answer.json());
  const period = new Date().toISOString().slice(0, 7);
  await circle('create', { alias: 'Earth', listed: false, title: 'Pair' });
  const score = async tokens => {
    await circle('live', { scores: [{ period, tokens }] });
    return harness.sqlite.prepare("SELECT json_extract(dimensions, '$.tokens') AS n FROM league_results").get().n;
  };
  assert.equal(await score(12_070), 12_070, 'three computers');
  assert.equal(await score(3070), 12_070, 'two are left');
  assert.equal(await score(13_000), 13_000, 'until they have passed it');
});

test('A removed computer says so, forgets the others, sends nothing more and stays out', async t => {
  const { harness, clock, a, b, rings, recoveryCode, id } = await three(t, 'RemovedMac');
  await a.client.removeDevice({ deviceId: await id(b) });
  clock.at += 10 * 60_000;
  b.total = 800;
  await assert.rejects(b.client.refresh(b.ctx), { status: 401 });
  const status = await b.client.getStatus();
  assert.deepEqual([status.connected, status.signInExpired, status.signedOut], [false, true, true]);
  assert.deepEqual(status.devices, []);
  assert.deepEqual(await rings(b), []);
  const saved = await readFile(b.file, 'utf8');
  assert.equal(JSON.parse(saved).sessionToken, null);
  assert.doesNotMatch(saved, /MacBook|Studio|usedPercent|totalTokens/);

  const before = harness.requests.length;
  b.restart();
  await b.client.startAutoSync(b.ctx, 5);
  await b.client.refresh(b.ctx);
  await b.client.sync(b.ctx);
  await b.client.pause();
  await b.client.resume();
  await b.client.updateSettings({ autoSync: true, includeQuota: true });
  await new Promise(resolve => setTimeout(resolve, 60));
  b.client.stopAutoSync();
  assert.equal(harness.requests.length, before, 'no request of any kind');
  assert.equal((await b.client.getStatus()).signedOut, true, 'also after a restart');

  // Only a person can bring it back, as a new entry and without counting twice.
  const { status: back } = await b.client.link({ handle: 'RemovedMac', recoveryCode });
  assert.deepEqual([back.connected, back.signedOut], [true, false]);
  await b.client.sync(b.ctx);
  assert.equal((await b.client.getStatus()).mergedSummary.totalTokens, 1870);
});

test('Any request that finds the session gone says so: a new name, and deleting the account', async t => {
  for (const act of [m => m.updateHandle({ handle: 'NewName' }), m => m.disconnect({ deleteCloudAccount: true })]) {
    const { a, b, id } = await three(t, 'AnyRequest');
    await a.client.removeDevice({ deviceId: await id(b) });
    await assert.rejects(act(b.client), { status: 401 });
    assert.equal((await b.client.getStatus()).signedOut, true);
  }
});

test('A sign-in that ran out is not called signed out', async t => {
  const { clock, a } = await three(t, 'RanOut');
  clock.at += 91 * DAY;
  await assert.rejects(a.client.sync(a.ctx), { code: 'session_expired' });
  const status = await a.client.getStatus();
  assert.deepEqual([status.signInExpired, status.signedOut], [true, false]);
});

test('Removing handles a computer that is gone, unknown or this one, no connection and no sign-in', async t => {
  const { harness, clock, a, b, c, names, id } = await three(t, 'Awkward');
  const [idA, idB, idC] = [await id(a), await id(b), await id(c)];
  let before = harness.requests.length;
  await assert.rejects(a.client.removeDevice({ deviceId: idA }), { status: 400, code: 'own_device' });
  await assert.rejects(a.client.removeDevice({ deviceId: '../account' }), { status: 400, code: 'invalid_device' });
  await assert.rejects(a.client.removeDevice(), { status: 400, code: 'invalid_device' });
  await assert.rejects(a.client.removeDevice({ deviceId: 'f'.repeat(32) }), { status: 404, code: 'device_not_found' });
  a.cloud = false;
  await assert.rejects(a.client.removeDevice({ deviceId: idB }), { status: 403, code: 'cloud_disabled' });
  a.cloud = true;
  assert.equal(harness.requests.length, before, 'none of them asks the service');

  a.offline = true;
  await assert.rejects(a.client.removeDevice({ deviceId: idB }), { code: 'network_error' });
  assert.equal((await names(a)).length, 3, 'still listed: it is still signed in');
  a.offline = false;

  // C was faster. For A the outcome is the one it asked for, also when asked twice.
  await c.client.removeDevice({ deviceId: idB });
  assert.deepEqual((await a.client.removeDevice({ deviceId: idB })).status.devices.map(d => d.label), ['MacBook Pro', 'Mac Studio']);
  before = harness.requests.length;
  await a.client.removeDevice({ deviceId: idB });
  assert.equal(harness.requests.length, before);

  // Another 404 is no proof that the computer is signed out.
  const service = harness.fetchImpl;
  harness.fetchImpl = async () => Response.json({ error: 'Not found' }, { status: 404 });
  await assert.rejects(a.client.removeDevice({ deviceId: idC }), { status: 404 });
  assert.equal((await names(a)).length, 2);
  harness.fetchImpl = service;

  // This computer was removed itself, or its own sign-in has run out.
  await c.client.removeDevice({ deviceId: idA });
  await assert.rejects(a.client.removeDevice({ deviceId: idC }), { status: 401 });
  assert.equal((await a.client.getStatus()).signedOut, true);
  await assert.rejects(a.client.removeDevice({ deviceId: idC }), { status: 401, code: 'not_connected' });
  clock.at += 91 * DAY;
  await assert.rejects(c.client.removeDevice({ deviceId: idB }), { status: 401, code: 'session_expired' });
});

test('Removing works during a pause and does not end it', async t => {
  const { a, b, names, id } = await three(t, 'PausedRemoval');
  await a.client.updateSettings({ autoSync: false });
  const { status } = await a.client.removeDevice({ deviceId: await id(b) });
  assert.equal(status.paused, true);
  assert.equal((await names(a)).length, 2);
});

test('Removing does not wait for a running upload, which cannot bring the computer back', async t => {
  const { harness, a } = await three(t, 'NoWaiting');
  for (const held of ['/v1/sync/push', '/v1/sync/pull']) {
    const deviceId = (await a.client.getStatus()).devices.find(d => !d.current).id;
    a.total += 1000;
    let release, reached;
    const arrived = new Promise(resolve => { reached = resolve; });
    a.answer = async (answer, url) => {
      if (url.includes(held)) { reached(); await new Promise(resolve => { release = resolve; }); }
      return answer;
    };
    const syncing = a.client.sync(a.ctx);
    await arrived;
    const { status } = await a.client.removeDevice({ deviceId });
    assert.ok(!status.devices.some(d => d.id === deviceId));
    a.answer = undefined;
    release();
    const done = await syncing;
    assert.ok(!done.status.devices.some(d => d.id === deviceId), 'not in the answer of the sync');
    assert.ok(!JSON.parse(await readFile(a.file, 'utf8')).devices.some(d => d.id === deviceId), 'nor in the file');
  }
  assert.equal(harness.sqlite.prepare('SELECT COUNT(*) AS n FROM sync_sessions').get().n, 1);
});

test('The local route for removing has the guards of its neighbours', async t => {
  const { harness, a, b, id } = await three(t, 'RouteGuards');
  const env = { HOME: join(a.file, '../..') };
  const server = createServer((req, res) => handleCloudSyncRequest(req, res, { env, client: a.client, allowedOrigins: new Set(['http://127.0.0.1:3000']) }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/api/cloud-sync/devices/remove`;
  const deviceId = await id(b);
  const body = JSON.stringify({ deviceId });
  const send = async (headers, init = {}) => fetch(url, { method: 'POST',
    headers: { ...await signed(env.HOME, '/api/cloud-sync/devices/remove', body), ...headers }, body, ...init });
  const before = harness.requests.length;
  assert.equal((await send({})).status, 403, 'neither the header nor the same origin');
  assert.equal((await send({ origin: 'https://example.org', 'x-usage-hub-local': 'sync' })).status, 403);
  assert.equal((await send({ 'sec-fetch-site': 'cross-site', 'x-usage-hub-local': 'sync' })).status, 403);
  assert.equal((await fetch(url)).status, 405);
  a.cloud = false;
  assert.equal((await (await send({ 'x-usage-hub-local': 'sync' })).json()).error, 'cloud_disabled');
  a.cloud = true;
  a.offline = true;
  const offline = await send({ 'x-usage-hub-local': 'sync' });
  assert.deepEqual([offline.status, (await offline.json()).problem], [502, 'offline']);
  a.offline = false;
  assert.equal(harness.requests.length, before);
  const done = await send({ 'x-usage-hub-local': 'sync' });
  assert.equal(done.status, 200);
  assert.equal((await done.json()).status.devices.length, 2);
});

test('A long upload says how many days are done; a short one says nothing', async t => {
  const { harness, clock, device } = await setup(t);
  const a = device('a', 10, 1000);
  await a.client.register({ handle: 'LongUpload' });
  const rows = days => Array.from({ length: days * 400 }, (_, n) => ({
    date: new Date(clock.at - (days - 1 - Math.floor(n / 400)) * DAY).toISOString().slice(0, 10),
    source: 'codex', model: 'gpt-5.4', key: `s${n}`, total: 10, cache: 0, output: 0, write: 0 }));
  const seen = [];
  a.answer = async (answer, url) => {
    if (url.endsWith('/push')) seen.push((await a.client.getStatus()).upload);
    return answer;
  };
  await a.client.sync({ readLocalLeagueRows: () => rows(8) });
  assert.ok(seen.length >= 8 && seen.every(upload => upload === null), 'short');
  seen.length = 0;
  harness.sqlite.exec('DELETE FROM sync_daily_usage');
  await a.client.sync({ readLocalLeagueRows: () => rows(31) });
  assert.deepEqual(seen[0], { doneDays: 0, totalDays: 31 });
  assert.deepEqual(seen[12], { doneDays: 12, totalDays: 31 });
  assert.ok(seen.every((upload, n) => !n || upload.doneDays >= seen[n - 1].doneDays));
  assert.equal((await a.client.getStatus()).upload, null, 'over');

  // An upload that breaks off says nothing more either.
  a.answer = (answer, url) => url.endsWith('/push') ? Response.json({ error: 'down' }, { status: 503 }) : answer;
  await assert.rejects(a.client.sync({ readLocalLeagueRows: () => rows(31).map(row => ({ ...row, total: 20 })) }));
  assert.equal((await a.client.getStatus()).upload, null);
});

// The service says with each answer when the session ends, and moves that
// while it is used. `null`: a service from before it did.
async function signedIn(t) {
  const world = await setup(t);
  const a = world.device('a', 10, 1000);
  const says = { end: null };
  a.answer = (answer, url) => {
    if (url.includes('/v1/auth/')) return answer;
    const headers = new Headers(answer.headers);
    headers.delete('X-Session-Expires-At');
    if (says.end !== null) headers.set('X-Session-Expires-At', says.end);
    return new Response(answer.body, { status: says.status ?? answer.status, headers });
  };
  await a.client.register({ handle: 'StaysIn' });
  await a.client.sync(a.ctx);
  const saved = async () => JSON.parse(await readFile(a.file, 'utf8')).expiresAt;
  return { ...world, a, says, saved, first: await saved(), connected: async () => (await a.client.getStatus()).connected };
}

test('A sign-in that is used outlives its first end, also across a restart', async t => {
  const { a, clock, says, saved, first, connected } = await signedIn(t);
  for (let days = 0; days < 180; days += 60) {
    clock.at += 60 * DAY;
    says.end = clock.at + 90 * DAY;
    // Only a question: the Worker keeps its own time and takes no later days.
    await a.client.sync({ light: true, fetchPeers: true, readLocalQuotaHourly: () => [] });
    assert.equal(await saved(), says.end);
    a.restart();
    assert.equal(await connected(), true);
  }
  assert.ok(clock.at > first);
  // Without use it ends.
  clock.at += 91 * DAY;
  assert.equal(await connected(), false);
  assert.equal((await a.client.getStatus()).signInExpired, true);
});

test('An end that moved by less than a day counts at once and is saved once a day has come together', async t => {
  const { a, clock, says, saved, first, connected } = await signedIn(t);
  for (const hours of [8, 16]) {
    says.end = first + hours * HOUR;
    await a.client.sync(a.ctx);
    assert.equal(await saved(), first);
  }
  const { at } = clock;
  clock.at = first + HOUR;
  assert.equal(await connected(), true);
  clock.at = at;
  says.end = first + DAY;
  await a.client.sync(a.ctx);
  assert.equal(await saved(), first + DAY);
});

for (const [what, end] of [
  ['earlier than the known one', first => first - DAY], ['the known one', first => first],
  ['more than 400 days ahead', (_, at) => at + 400 * DAY + 1], ['no whole number', first => `${first + 2 * DAY}.5`],
  ['written another way', () => '9e12'], ['a date', first => new Date(first + 2 * DAY).toISOString()], ['empty', () => ''],
]) {
  test(`An end is ignored when it is ${what}`, async t => {
    const { a, clock, says, saved, first, connected } = await signedIn(t);
    says.end = String(end(first, clock.at));
    await a.client.sync(a.ctx);
    assert.equal(await saved(), first);
    clock.at = first - 1;
    assert.equal(await connected(), true);
    clock.at = first;
    assert.equal(await connected(), false);
  });
}

test('An end 400 days ahead is taken', async t => {
  const { a, clock, says, saved } = await signedIn(t);
  says.end = clock.at + 400 * DAY;
  await a.client.sync(a.ctx);
  assert.equal(await saved(), says.end);
});

test('Without the header a sign-in ends when it did before, and a refused request does not move it', async t => {
  const { a, clock, says, saved, first, connected } = await signedIn(t);
  await a.client.sync(a.ctx);
  assert.equal(await saved(), first);
  Object.assign(says, { end: first + 5 * DAY, status: 500 });
  await assert.rejects(a.client.sync(a.ctx), { status: 500 });
  assert.equal(await saved(), first);
  clock.at = first;
  assert.equal(await connected(), false);
});

test('A new sign-in starts with its own end', async t => {
  const { a, clock, says, saved } = await signedIn(t);
  says.end = clock.at + 300 * DAY;
  await a.client.sync(a.ctx);
  says.end = null;
  await a.client.disconnect();
  await a.client.register({ handle: 'Another' });
  assert.ok(await saved() < clock.at + 91 * DAY);
});

test('Replacing cloud totals works while this Mac is paused, and leaves it paused', async t => {
  const { harness, device } = await setup(t);
  const a = device('a', 10, 9000), b = device('b', 20, 500);
  const { recoveryCode } = await a.client.register({ handle: 'PausedOne' });
  await a.client.sync(a.ctx);
  await b.client.link({ handle: 'PausedOne', recoveryCode });
  await b.client.sync(b.ctx);
  await a.client.sync(a.ctx);
  await a.client.updateSettings({ autoSync: false });
  a.total = 4000;
  assert.deepEqual((await a.client.replaceUsage(a.ctx)).local, { totalTokens: 4000, activeDays: 1 });

  // The upload fails after the deletion. Nothing completes it by itself now,
  // and until then the other computer's share stays in the total.
  a.offline = /push/;
  await assert.rejects(a.client.replaceUsage({ replace: true, expectedTokens: 4000 }), { code: 'replace_incomplete' });
  const others = await a.client.readCombinedLeague({ rows: [] });
  assert.deepEqual(others.rows.map(row => row.total), [500]);
  a.offline = false;
  const before = harness.requests.length;
  assert.equal((await a.client.refresh(a.ctx)).reason, 'paused');
  assert.equal(harness.requests.length, before);
  assert.equal((await a.client.sync(a.ctx)).pull.totals.totalTokens, 4500);
  a.total = 3000;
  const { status } = await a.client.replaceUsage({ replace: true, expectedTokens: 3000 });
  assert.deepEqual([status.paused, status.mergedSummary.totalTokens], [true, 3500]);
});

test('Replacing cloud totals also lowers what this Mac sent before signing in again', async t => {
  const { harness, device } = await setup(t);
  const a = device('a', 10, 100), b = device('b', 20, 9000), c = device('c', 30, 700);
  const { recoveryCode } = await a.client.register({ handle: 'ComeBack' });
  await a.client.sync(a.ctx);
  for (const one of [b, c]) {
    await one.client.link({ handle: 'ComeBack', recoveryCode });
    await one.client.sync(one.ctx);
    await one.client.disconnect();
  }
  b.total = 6000;
  await b.client.link({ handle: 'ComeBack', recoveryCode });
  await b.client.sync(b.ctx);
  await b.client.replaceUsage({ ...b.ctx, replace: true, expectedTokens: 6000 });
  await a.client.sync(a.ctx);
  const others = await a.client.readCombinedLeague({ rows: [] });
  assert.deepEqual(others.rows.map(row => row.total), [6000]);
  // What another signed-out computer counted is not this one's to delete.
  const stored = harness.sqlite.prepare('SELECT total_tokens AS n FROM sync_daily_usage ORDER BY n').all();
  assert.deepEqual(stored.map(row => row.n), [100, 700, 6000]);
});

test('Replacing cloud totals on a paused Mac sends no quota readings', async t => {
  const { home, harness, clock, device } = await setup(t);
  const a = device('a', 0, 9000);
  const store = createHistoryStore(join(home, 'a', '.usage-hub', 'usage.db'));
  t.after(() => store.close());
  const read = used => store.save([{ id: 'codex', state: 'ready', windows: [
    { id: 'weekly', usedPercent: used, resetsAt: new Date(clock.at + 48 * HOUR).toISOString() },
  ] }], new Date(clock.at));
  const sent = from => harness.requests.slice(from).filter(r => r.url.endsWith('/push'))
    .flatMap(r => JSON.parse(r.body).quotaHourly.map(row => row.usedPercent));
  read(20);
  await a.client.register({ handle: 'QuietOne' });
  await a.client.sync();
  assert.deepEqual(sent(0), [20]);
  await a.client.updateSettings({ autoSync: false });
  clock.at += 30 * 60_000;
  read(35);
  a.total = 4000;
  const before = harness.requests.length;
  const { push, status } = await a.client.replaceUsage({ replace: true, expectedTokens: 4000 });
  assert.deepEqual([push.acceptedDaily, status.paused, sent(before)], [1, true, []]);
  await a.client.updateSettings({ autoSync: true });
  await a.client.sync();
  assert.deepEqual(sent(before), [35], 'resuming catches up');
});

test('Replacing cloud totals needs an open sign-in, and says when it has ended', async t => {
  const { harness, clock, device } = await setup(t);
  const a = device('a', 10, 9000);
  await assert.rejects(a.client.replaceUsage(), { code: 'not_connected' });
  await a.client.register({ handle: 'EndedOne' });
  await a.client.sync(a.ctx);
  const before = harness.requests.length;
  clock.at += 91 * DAY;
  await assert.rejects(a.client.replaceUsage({ replace: true, expectedTokens: 9000 }), { code: 'session_expired', status: 401 });
  assert.equal(harness.requests.length, before, 'nothing is asked or deleted');
  clock.at -= 91 * DAY;
  // Removed on another computer: this is where it is noticed.
  harness.sqlite.exec('DELETE FROM sync_sessions');
  await assert.rejects(a.client.replaceUsage({ replace: true, expectedTokens: 9000 }), { status: 401 });
  assert.equal((await a.client.getStatus()).signInExpired, true);
  assert.equal(harness.requests.filter(r => r.method === 'DELETE').length, 0);
  await a.client.disconnect();
  await assert.rejects(a.client.replaceUsage(), { code: 'not_connected' });
});

test('An ended session is no pause: signing in again brings back what synced, or what was paused', async t => {
  const { harness, device } = await setup(t);
  const a = device('a', 10, 1000);
  const { recoveryCode } = await a.client.register({ handle: 'Rejected' });
  await a.client.sync(a.ctx);
  const reject = async () => {
    harness.sqlite.exec('DELETE FROM sync_sessions');
    await assert.rejects(a.client.sync(a.ctx), { status: 401 });
  };
  const signInAgain = async () => (await a.client.link({ handle: 'Rejected', recoveryCode })).status;

  // The network mode changes while nobody is signed in, and is not a choice
  // about sync. Before or after the sign-in, sync is back.
  for (const back of [true, false]) {
    await reject();
    a.cloud = false;
    await a.client.pause();
    assert.equal((await a.client.getStatus()).staysPaused, false);
    a.cloud = true;
    if (back) await a.client.resume();
    const status = await signInAgain();
    assert.deepEqual([status.paused, status.includeQuota], [false, true]);
  }

  // Paused by hand it stays paused, and the sheet and the browser can say so.
  await a.client.updateSettings({ autoSync: false });
  harness.sqlite.exec('DELETE FROM sync_sessions');
  await assert.rejects(a.client.sync(a.ctx), { status: 401 });
  assert.equal((await a.client.getStatus()).staysPaused, true);
  const status = await signInAgain();
  assert.deepEqual([status.paused, status.staysPaused], [true, false]);
});

// What a browser does with the address it is given: follow, and carry nothing
// but the headers of a page navigation.
const navigation = { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' };
// `fetch` sets those headers itself, so a page is read without it.
const visit = (url, headers = navigation) => new Promise((resolve, reject) => {
  request(url, { headers }, answer => {
    let text = '';
    answer.setEncoding('utf8').on('data', chunk => { text += chunk; });
    answer.on('end', () => resolve({ status: answer.statusCode, headers: new Headers(answer.headers), text: async () => text }));
  }).on('error', reject).end();
});

async function browse(start, service) {
  let next = start;
  for (let hop = 0; hop < 8; hop++) {
    let url = new URL(next);
    if (['github.com', 'accounts.google.com'].includes(url.hostname)) {
      const back = new URL(url.searchParams.get('redirect_uri'));
      back.searchParams.set('code', 'synthetic-code');
      back.searchParams.set('state', url.searchParams.get('state'));
      url = back;
    }
    const answer = await (url.origin === service?.origin ? service.fetch(url.href) : visit(url));
    const location = answer.headers.get('location');
    if (!location) return { answer, text: await answer.text(), url };
    next = new URL(location, url).href;
  }
  return assert.fail('too many redirects');
}

async function loopback(t, client, ctx = {}) {
  const env = { HOME: join(client.stateFile, '../..') };
  const server = createServer((req, res) => handleCloudSyncRequest(req, res, { env, client, ...ctx }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (path, body = {}) => {
    const answer = await fetch(`${base}/api/cloud-sync/${path}`, { method: 'POST',
      headers: { 'x-usage-hub-local': 'sync', 'content-type': 'application/json',
        ...await signed(env.HOME, `/api/cloud-sync/${path}`, JSON.stringify(body)) },
      body: JSON.stringify(body) });
    return { status: answer.status, json: await answer.json() };
  };
  return { base, post };
}

test('The browser returns to the app by itself, for GitHub and Google, with no code to paste', async t => {
  const { harness, device } = await setup(t);
  const person = { id: 7, login: 'synthetic' };
  mockIdentity(t, person);
  const service = { origin: 'https://api.burnrings.com', fetch: harness.fetchImpl };
  for (const provider of ['github', 'google']) {
    const a = device(provider, 10, 1000);
    const { base, post } = await loopback(t, a.client);
    const start = await post('oauth/start', { provider, deviceLabel: 'MacBook Pro' });
    assert.equal(start.status, 200);
    assert.equal(new URL(start.json.url).origin, service.origin);
    assert.equal((await a.client.getStatus()).signIn, 'waiting');
    const { answer, text, url } = await browse(start.json.url, service);
    assert.equal(answer.status, 200);
    assert.match(text, /You’re signed in/);
    assert.equal(url.href, `${base}/api/cloud-sync/oauth/done`, 'no code left in the address');
    assert.doesNotMatch(text, /aiud_/);
    assert.match(answer.headers.get('content-security-policy'), /default-src 'none'/);
    const status = await a.client.getStatus();
    assert.equal(status.connected, true);
    assert.equal(status.signIn, null);
    assert.equal(status.deviceLabel, 'MacBook Pro');
    assert.equal(status.autoSync && status.includeQuota, true);
    assert.equal(status.autoPublishLeaderboard, false);
    await until(async () => (await a.client.getStatus()).lastSyncAt, 'the first download');
  }
});

test('Only the page this computer asked for can finish a sign-in', async t => {
  const { harness, clock, device } = await setup(t);
  mockIdentity(t, { id: 8, login: 'attacker' });
  const service = { origin: 'https://api.burnrings.com', fetch: harness.fetchImpl };
  const a = device('a', 10, 1000);
  const { base, post } = await loopback(t, a.client);
  const callback = `${base}/api/cloud-sync/oauth/callback`;
  const exchanges = () => harness.requests.filter(r => r.url.includes('/exchange')).length;
  const code = `aiud_gh_${'a'.repeat(48)}`;
  const failed = async (url, headers) => {
    const answer = await visit(url, headers);
    assert.equal(answer.headers.get('location'), '/api/cloud-sync/oauth/done?failed=1');
  };

  // Another page cannot hand this computer a code out of the blue.
  await failed(`${callback}?code=${code}&provider=github`);
  const { json } = await post('oauth/start', { provider: 'github' });
  const nonce = new URL(new URL(json.url).searchParams.get('callbackUrl')).searchParams.get('state');
  assert.match(nonce, /^[a-f0-9]{48}$/);
  await failed(`${callback}?code=${code}&provider=github&state=${'0'.repeat(48)}`);
  await failed(`${callback}?code=${code}&provider=google&state=${nonce}`);
  // Nor from a frame, an image or a script, even with the right address.
  for (const dest of ['iframe', 'image', 'script', 'empty']) {
    const answer = await visit(`${callback}?code=${code}&provider=github&state=${nonce}`, { ...navigation, 'sec-fetch-dest': dest });
    assert.equal(answer.status, 403, dest);
  }
  assert.equal((await visit(`${base}/api/cloud-sync/status`)).status, 403, 'other routes stay closed to a link');
  assert.equal(exchanges(), 0);
  assert.equal((await fetch(`${base}/api/cloud-sync/oauth/start`, { method: 'POST', body: '{}' })).status, 403);
  assert.equal((await post('oauth/start', { provider: 'example' })).status, 400);

  // The right address once, and only once.
  const done = await browse(json.url, service);
  assert.equal(done.answer.status, 200);
  await failed(`${callback}?code=${code}&provider=github&state=${nonce}`);
  await a.client.disconnect();

  // Refused on the page of GitHub: the app stops waiting at once.
  const refused = new URL((await post('oauth/start', { provider: 'github' })).json.url).searchParams.get('callbackUrl');
  await failed(`${refused}&error=access_denied&provider=github`);
  assert.equal((await a.client.getStatus()).signIn, 'failed');
  await failed(`${refused}&code=${code}&provider=github`);

  // Cancelled in the app, or left for longer than the service keeps it.
  for (const end of [() => post('oauth/cancel'), () => { clock.at += 11 * 60_000; }]) {
    const next = (await post('oauth/start', { provider: 'github' })).json.url;
    await end();
    assert.equal((await a.client.getStatus()).signIn, null);
    const late = new URL(new URL(next).searchParams.get('callbackUrl'));
    await failed(`${late.href}&code=${code}&provider=github`);
  }
  assert.equal((await a.client.getStatus()).connected, false);

  // The service refuses the code: the app is told, and can start over.
  const open = new URL((await post('oauth/start', { provider: 'github' })).json.url).searchParams.get('callbackUrl');
  await failed(`${open}&code=${code}&provider=github`);
  assert.equal((await a.client.getStatus()).signIn, 'failed');
  a.cloud = false;
  assert.equal((await post('oauth/start', { provider: 'github' })).status, 403, 'needs cloud access');
});

test('Cancelling while the service is still answering signs nobody in and sends nothing', async t => {
  const { harness, device } = await setup(t);
  mockIdentity(t, { id: 6, login: 'cancelled' });
  const service = { origin: 'https://api.burnrings.com', fetch: harness.fetchImpl };
  const a = device('a', 10, 1000);
  await a.client.startAutoSync(a.ctx);
  const { post } = await loopback(t, a.client);
  a.answer = async (answer, url) => {
    if (url.includes('/exchange')) await post('oauth/cancel');
    return answer;
  };
  const { text } = await browse((await post('oauth/start', { provider: 'github' })).json.url, service);
  assert.match(text, /Sign-in didn’t finish/);
  const status = await a.client.getStatus();
  assert.deepEqual([status.connected, status.signIn], [false, null]);
  assert.equal(harness.sqlite.prepare('SELECT COUNT(*) AS n FROM sync_sessions').get().n, 0);
  assert.ok(!paths(harness.requests).some(path => path.includes('/v1/sync/')));
});

test('A service that shows a code still works: the pasted code signs in the same way', async t => {
  const { harness, device } = await setup(t);
  mockIdentity(t, { id: 9, login: 'paste' });
  const service = { origin: 'https://api.burnrings.com', fetch: harness.fetchImpl };
  const a = device('a', 10, 1000);
  const { githubStartUrl } = await a.client.getProviders();
  const { text } = await browse(githubStartUrl, service);
  const [handoffCode] = /aiud_gh_[a-f0-9]{48}/.exec(text);
  const { status } = await a.client.exchangeGitHub({ handoffCode, deviceLabel: 'Pasted' });
  assert.equal(status.autoSync && status.includeQuota, true);
  assert.equal(status.autoPublishLeaderboard, false);
});

test('The page a browser ends on says when sync is still paused', async t => {
  const { harness, device } = await setup(t);
  mockIdentity(t, { id: 5, login: 'paused' });
  const service = { origin: 'https://api.burnrings.com', fetch: harness.fetchImpl };
  const a = device('a', 10, 1000);
  const { base, post } = await loopback(t, a.client);
  const signIn = async () => browse((await post('oauth/start', { provider: 'github' })).json.url, service);
  assert.match((await signIn()).text, /is syncing this computer now/);
  await a.client.updateSettings({ autoSync: false });
  harness.sqlite.exec('DELETE FROM sync_sessions');
  const { text, answer } = await signIn();
  assert.equal(answer.status, 200);
  assert.match(text, /You’re signed in/);
  assert.match(text, /still paused on this computer/);
  assert.doesNotMatch(text, /is syncing/);
  assert.equal((await a.client.getStatus()).paused, true);
  // Every language has all six texts, and the page still loads nothing.
  for (const language of ['zh-CN', 'zh-TW', 'ja', 'ko', 'ar', 'es', 'fr', 'en']) {
    for (const end of ['', '?paused=1', '?failed=1']) {
      const page = await visit(`${base}/api/cloud-sync/oauth/done${end}`, { ...navigation, 'accept-language': language });
      const html = await page.text();
      assert.doesNotMatch(html, /undefined|https?:|<script|<img/, language + end);
      assert.equal(html.includes('dir="rtl"'), language === 'ar');
    }
  }
});

test('The return page speaks the browser’s language', () => {
  for (const [accepted, language] of [
    ['zh-CN,zh;q=0.9', 'zh-Hans'], ['zh-TW', 'zh-Hant'], ['zh-Hant-HK,en', 'zh-Hant'], ['fr-CA,en;q=0.5', 'fr'],
    ['pt-BR,es;q=0.8', 'es'], ['ja', 'ja'], ['nl', 'en'], [undefined, 'en'], ['constructor', 'en'],
  ]) assert.equal(pageLanguage(accepted), language, accepted);
});

// Two whole collectors, each with its own home and its own Codex log, and
// the service over HTTP. What a second Mac does, minus the Mac.
async function machines(t, id) {
  const { home, harness } = await setup(t);
  const service = await serveWorker(t, harness);
  mockIdentity(t, { id, login: `person-${id}` });
  async function machine(name, used, total, resetsAt, { policy: first = 'cloudSync', logs: hasLogs = true, grok = 0, model = 'gpt-5.4' } = {}) {
    const own = join(home, name);
    const logs = join(own, '.codex', 'sessions');
    await mkdir(logs, { recursive: true });
    await mkdir(join(own, '.usage-hub'), { recursive: true });
    const policy = async mode => {
      const file = join(own, '.usage-hub', 'network-policy.json');
      await writeFile(file + '.tmp', JSON.stringify({ version: 1, mode, vendors: false }));
      await rename(file + '.tmp', file);
    };
    await policy(first);
    const line = (type, payload) => JSON.stringify({ timestamp: new Date().toISOString(), type, payload }) + '\n';
    const log = join(logs, `rollout-${name}.jsonl`);
    const report = (percent, tokens) => line('event_msg', { type: 'token_count',
      info: { total_token_usage: { input_tokens: tokens, cached_input_tokens: 0, output_tokens: 0, total_tokens: tokens },
        last_token_usage: { input_tokens: tokens, cached_input_tokens: 0, output_tokens: 0, total_tokens: tokens } },
      rate_limits: { limit_id: 'codex', primary: { used_percent: percent, window_minutes: 10080, resets_at: resetsAt } } });
    if (hasLogs) await writeFile(log, line('session_meta', { id: `session-${name}`, cwd: '/synthetic/secret-project' }) +
      line('turn_context', { model }) + report(used, total));
    if (grok) {
      const session = join(own, '.grok', 'sessions', '%2Fsynthetic%2Fsecret-project', `grok-${name}`);
      const usage = { inputTokens: grok, outputTokens: 0, cachedReadTokens: 0, cacheCreationTokens: 0, reasoningTokens: 0,
        totalTokens: grok, modelCalls: 1 };
      await mkdir(session, { recursive: true });
      await writeFile(join(session, 'summary.json'), '{}');
      await writeFile(join(session, 'usage.json'), JSON.stringify({ sessionId: `grok-${name}`, turns: [{ turnNumber: 0,
        endedAt: new Date().toISOString(), ...usage, turnCount: 1, primaryModelId: 'grok-4.7-build', modelUsage: { 'grok-4.7-build': usage } }] }));
    }
    const probe = createServer();
    await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address();
    await new Promise(resolve => probe.close(resolve));
    const child = spawn(process.execPath, [fileURLToPath(new URL('../collector/server.mjs', import.meta.url))], {
      env: { HOME: own, PATH: process.env.PATH, USAGE_HUB_PORT: String(port), USAGE_HUB_DESKTOP: '1',
        USAGE_HUB_PROVIDERS: grok ? 'codex,grok' : 'codex', USAGE_HUB_CLOUD_SYNC_ORIGIN: service.origin, USAGE_HUB_CLOUD_SYNC_ALLOW_LOCAL_HTTP: '1' },
      stdio: 'ignore',
    });
    t.after(() => child.kill('SIGKILL'));
    const base = `http://127.0.0.1:${port}`;
    const get = async path => (await fetch(base + path)).json();
    const post = async (path, body = {}) => (await fetch(base + path, { method: 'POST',
      headers: { 'x-usage-hub-local': 'sync', 'content-type': 'application/json', ...await signed(own, path, JSON.stringify(body)) },
      body: JSON.stringify(body) })).json();
    await until(() => get('/api/usage').then(r => r.generatedAt && r, () => null), `${name} starts`);
    const cards = async () => (await get('/api/usage')).providers;
    const circles = () => fetch(base + '/league/overview', { method: 'POST', headers: { origin: base, 'x-league-local': 'scan' } });
    return { get, post, circles, policy, status: () => get('/api/cloud-sync/status'), cards,
      add: (percent, tokens) => appendFile(log, report(percent, tokens)),
      rings: async () => (await cards()).filter(p => /--cloud/.test(p.id)) };
  }
  const signIn = async (mac, deviceLabel) => {
    const { url } = await mac.post('/api/cloud-sync/oauth/start', { provider: 'github', deviceLabel });
    assert.match((await browse(url)).text, /signed in/);
  };
  return { harness, service, machine, signIn };
}
// Never on a quarter of an hour: that could be the calendar's, not a plan's.
const inThreeDays = () => Math.floor(Date.now() / 900_000) * 900 + 3 * 86400 + 17;

test('Tokens without a known price show no amount for all computers together either', { timeout: 60_000 }, async t => {
  const { machine, signIn } = await machines(t, 86);
  const model = 'gpt-imaginary-99';
  const a = await machine('a', 22, 12_000, inThreeDays(), { model });
  const b = await machine('b', 84, 5_000, inThreeDays() + 3600, { model });
  await signIn(a, 'MacBook Pro');
  await until(async () => (await a.status()).mergedSummary?.totalTokens === 12_000, 'A uploads by itself');
  await signIn(b, 'Mac mini');
  await until(async () => (await b.status()).mergedSummary?.totalTokens === 17_000, 'B has the merged usage');
  const { today, weekly } = (await b.get('/api/cost')).allDevices;
  for (const period of [today, weekly]) {
    assert.equal(period.totalTokens, 17_000);
    assert.deepEqual([period.apiEquivalentDisplay, period.netCacheSavingsDisplay], ['—', '—']);
  }
});

test('Two running collectors: browser sign-in on each shows merged usage and the other one’s ring', { timeout: 60_000 }, async t => {
  const { harness, service, machine, signIn } = await machines(t, 77);
  const a = await machine('a', 22, 12_000, inThreeDays());
  const b = await machine('b', 84, 5_000, inThreeDays() + 3600);
  assert.equal(harness.requests.length, 0);
  assert.equal((await b.get('/api/cost')).allDevices, null, 'nothing to add up before the sign-in');

  await signIn(a, 'MacBook Pro');
  await until(async () => (await a.status()).mergedSummary?.totalTokens === 12_000, 'A uploads by itself');
  const started = Date.now();
  await signIn(b, 'Mac mini');
  const [ring] = await until(async () => { const r = await b.rings(); return r.length && r; }, 'B shows the ring of A');
  t.diagnostic(`the other ring was there ${Date.now() - started} ms after the second sign-in began`);
  assert.match(ring.name, /MacBook Pro/);
  assert.equal(ring.windows[0].usedPercent, 22);
  await until(async () => (await b.status()).mergedSummary.totalTokens === 17_000, 'B has the merged usage');
  assert.equal((await b.status()).devices.length, 2);
  // What the Overview shows: one line for all computers, and this one's own
  // figures as they were.
  const cost = await b.get('/api/cost?currency=CNY');
  assert.equal(cost.today.totalTokens, 5_000);
  assert.equal(cost.allDevices.today.totalTokens, 17_000);
  assert.equal(cost.allDevices.weekly.totalTokens, 17_000);
  assert.equal(cost.allDevices.month.totalTokens, 17_000);
  assert.equal(cost.allDevices.rolling30d.totalTokens, 17_000);
  assert.equal(cost.allDevices.deviceCount, 2);
  assert.ok(Math.abs(cost.allDevices.today.apiEquivalentUsd / cost.today.apiEquivalentUsd - 17 / 5) < 1e-6);
  assert.match(cost.allDevices.month.apiEquivalentDisplay, /¥/);
  assert.deepEqual([cost.allDevices.today.unpriced, cost.allDevices.partial, cost.allDevices.paused], [false, false, false]);
  assert.equal(cost.payback.scope, 'all_devices_rolling_30d');
  assert.equal(cost.payback.windowDays, 30);
  assert.equal(cost.payback.includesCloudDevices, true);
  assert.equal(cost.payback.deviceCount, 2);
  assert.equal(cost.payback.local.scope, 'local_rolling_30d');
  assert.equal(cost.payback.local.includesCloudDevices, false);
  const bCombinedCodex = cost.payback.byProvider.find(p => p.provider === 'codex')?.monthlyUsageUsd ?? 0;
  const bLocalCodex = cost.payback.local.byProvider.find(p => p.provider === 'codex')?.monthlyUsageUsd ?? 0;
  assert.ok(bCombinedCodex > bLocalCodex && Math.abs(bCombinedCodex / bLocalCodex - 17 / 5) < 1e-6);

  // A looks: B's ring and tokens arrive without waiting for a timer.
  await a.post('/api/cloud-sync/sync');
  assert.equal((await a.rings())[0].windows[0].usedPercent, 84);
  assert.equal((await a.status()).mergedSummary.totalTokens, 17_000);

  // The network mode of B leaves the cloud and comes back.
  await b.policy('localAndFeeds');
  await until(async () => !(await b.status()).autoSync, 'B stops');
  assert.deepEqual(await b.rings(), []);
  assert.equal((await b.get('/api/cost')).allDevices, null);
  await b.policy('cloudSync');
  await until(async () => (await b.status()).autoSync, 'B resumes');
  await until(async () => (await b.rings()).length === 1, 'B shows the ring again');

  // The service goes away: what was merged stays on screen.
  service.down.now = true;
  await a.post('/api/cloud-sync/sync');
  assert.equal((await a.status()).connected, true);
  assert.equal((await a.status()).mergedSummary.totalTokens, 17_000);
  assert.equal((await a.rings()).length, 1);
  service.down.now = false;

  await b.post('/api/cloud-sync/disconnect');
  assert.deepEqual(await b.rings(), []);
  assert.equal((await b.status()).connected, false);
  const sent = harness.requests.map(r => (r.url.includes('/v1/auth/') ? '' : r.body ?? '')).join('');
  assert.doesNotMatch(sent, /secret-project|session-a|session-b|rollout|prompt/);
  assert.equal(harness.sqlite.prepare('SELECT COUNT(*) AS n FROM league_members').get().n, 0);
});

test('Two running collectors: a removed one leaves Overview at once and stops feeding circles', { timeout: 60_000 }, async t => {
  const { harness, machine, signIn } = await machines(t, 78);
  const a = await machine('a', 22, 12_000, inThreeDays());
  const b = await machine('b', 84, 5_000, inThreeDays() + 3600);
  await signIn(a, 'MacBook Pro');
  await signIn(b, 'Mac mini');
  await until(async () => (await b.status()).mergedSummary?.totalTokens === 17_000, 'B uploads');
  await a.post('/api/cloud-sync/sync');
  assert.equal((await a.rings()).length, 1);
  assert.equal((await a.get('/api/cost')).allDevices.today.totalTokens, 17_000);
  assert.equal((await b.circles()).status, 200);

  const { deviceId } = await b.status();
  assert.equal((await a.post('/api/cloud-sync/devices/remove', { deviceId })).ok, true);
  assert.deepEqual(await a.rings(), []);
  assert.equal((await a.get('/api/cost')).allDevices, null);
  const circles = await a.circles();
  assert.equal((await circles.json()).today, 12_000);

  await b.post('/api/cloud-sync/sync');
  assert.equal((await b.status()).signedOut, true);
  assert.deepEqual(await b.rings(), []);
  assert.equal((await b.circles()).status, 403);
  const before = harness.requests.length;
  await b.post('/api/cloud-sync/refresh');
  await b.post('/api/cloud-sync/sync');
  assert.equal(harness.requests.length, before);
});

// Before anything is allowed, and with nothing sent, the preview is already
// the first upload: quota, name and this month's tokens included.
for (const mode of ['localOnly', 'localAndFeeds', 'cloudSync']) {
  test(`What the preview shows before a sign-in in ${mode} is what the first upload sends`, { timeout: 60_000 }, async t => {
    const { harness, machine, signIn } = await machines(t, 79);
    const mac = await machine('a', 22, 12_000, inThreeDays(), { policy: mode, grok: 3_000 });
    await until(async () => (await mac.cards()).find(card => card.id === 'codex')?.windows?.length, 'the first reading');
    const preview = await mac.get('/api/outbound-inspector?deviceLabel=MacBook%20Pro');
    assert.equal(harness.requests.length, 0);
    assert.equal(preview.cloudSync.connected, false);
    assert.equal(preview.dryRunPayload.quotaHourlyCount, 1);
    assert.deepEqual(preview.dryRunPayload.body.dailyUsage.map(row => row.source), ['codex', 'grok']);

    await mac.policy('cloudSync');
    await signIn(mac, 'MacBook Pro');
    const push = await until(() => harness.requests.find(r => r.url.endsWith('/push')), 'the first upload');
    // The account decides how a session's fingerprint is salted; the rest is
    // the same to the letter.
    const plain = body => JSON.stringify(body, (key, value) => key === 'sessionHash' ? value.length : value);
    assert.equal(plain(JSON.parse(push.body)), plain(preview.dryRunPayload.body));
    // Signed in, the saved name counts, whatever the caller passes along.
    const signedIn = await mac.get('/api/outbound-inspector?deviceLabel=Other');
    assert.doesNotMatch(JSON.stringify(signedIn.dryRunPayload.body), /Other/);
  });
}

// As the service is before its update: it refuses a batch with Grok Build in
// it, names no sources, and says nothing about the end of a session.
test('All my devices counts Grok Build once the service takes it, and says so until then', { timeout: 60_000 }, async t => {
  const { harness, machine, signIn } = await machines(t, 80);
  const current = harness.fetchImpl;
  let old = true;
  harness.fetchImpl = async (url, init) => {
    if (!old) return current(url, init);
    if (Buffer.from(init.body ?? '').includes('"grok"')) return Response.json({ error: 'Invalid daily usage row' }, { status: 400 });
    const answer = await current(url, init);
    if (!url.includes('/pull')) return answer;
    const data = await answer.json();
    delete data.sources;
    return Response.json(data);
  };
  const a = await machine('a', 22, 12_000, inThreeDays(), { grok: 3_000 });
  const b = await machine('b', 84, 5_000, inThreeDays() + 3600, { grok: 700 });
  await signIn(a, 'MacBook Pro');
  await until(async () => (await a.status()).mergedSummary?.totalTokens === 12_000, 'A uploads what the service takes');
  assert.equal((await a.status()).lastError, null);
  await signIn(b, 'Mac mini');
  const total = async (mac, tokens) => (await until(async () => {
    const { allDevices } = await mac.get('/api/cost');
    return allDevices?.today.totalTokens === tokens && { allDevices };
  }, `a total of ${tokens}`)).allDevices;
  assert.deepEqual((await total(b, 17_700)).notSynced, ['Grok Build', 'MiniMax Code', 'ZCode']);

  old = false;
  for (const mac of [a, a, b, b]) await mac.post('/api/cloud-sync/sync');
  assert.deepEqual((await total(b, 20_700)).notSynced, ['MiniMax Code', 'ZCode']);
  await a.post('/api/cloud-sync/sync');
  await total(a, 20_700);
});

test('Two running collectors on one subscription: one ring on each, both show the newer reading', { timeout: 60_000 }, async t => {
  const { harness, machine, signIn } = await machines(t, 78);
  const reset = inThreeDays();
  const a = await machine('a', 40, 12_000, reset);
  const b = await machine('b', 55, 5_000, reset);
  await signIn(a, 'MacBook Pro');
  await until(async () => (await a.status()).mergedSummary?.totalTokens === 12_000, 'A uploads by itself');
  await signIn(b, 'Mac mini');
  await until(async () => (await b.status()).mergedSummary?.totalTokens === 17_000, 'B has the merged usage');
  await a.post('/api/cloud-sync/sync');
  for (const mac of [a, b]) {
    const codex = await until(async () => {
      const cards = (await mac.cards()).filter(card => card.id.startsWith('codex'));
      return cards[0]?.windows[0]?.usedPercent === 55 && cards;
    }, 'the newer reading');
    assert.deepEqual(codex.map(card => card.id), ['codex'], 'one plan, one card');
    assert.equal((await mac.get('/api/cost')).allDevices.today.totalTokens, 17_000);
  }
  // Only the picture is shared: each one still reports its own reading.
  const sent = harness.requests.filter(r => r.url.endsWith('/push')).flatMap(r => JSON.parse(r.body).quotaHourly);
  assert.deepEqual(sent.map(row => row.usedPercent), [40, 55]);

  // A third one where no tool was ever used shows what the others have.
  const c = await machine('c', 0, 0, reset, { logs: false });
  assert.deepEqual(await c.rings(), []);
  await signIn(c, 'iMac');
  const cost = await until(async () => { const reply = await c.get('/api/cost'); return reply.allDevices && reply; }, 'the total on C');
  assert.equal(cost.today.totalTokens, 0);
  assert.equal(cost.allDevices.today.totalTokens, 17_000);
  assert.ok((await c.rings()).length > 0);
});
