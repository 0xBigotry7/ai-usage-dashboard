import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { API, FORMER_API, INVITATIONS, currentAddress, identityKey, invitationLink, storedAddress, withdrawAll } from '../collector/league/addresses.mjs';
import { createWorkerFetchHarness } from './cloud-service.mjs';

// The network mode is looked up in the home folder as soon as these load.
const emptyHome = await mkdtemp(join(tmpdir(), 'burnrings-address-'));
after(() => rm(emptyHome, { recursive: true, force: true }));
process.env.HOME = emptyHome;
const { createCloudSyncClient } = await import('../collector/cloud-sync.mjs');
const { serveLeague } = await import('../collector/league/route.mjs');

const OWN = 'https://sync.example.org';

async function signedIn(t, origin) {
  const home = await mkdtemp(join(tmpdir(), 'burnrings-address-'));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const harness = createWorkerFetchHarness();
  t.after(() => harness.close());
  const sent = [];
  const start = (env = {}) => createCloudSyncClient({
    env: { HOME: home, ...env }, readOverviewRows: () => [],
    fetchImpl: (url, init = {}) => {
      sent.push({ host: new URL(url).origin, token: init.headers?.Authorization ?? null });
      return harness.fetchImpl(url, init);
    },
  });
  const first = start();
  await first.register({ handle: 'Mover', deviceLabel: 'MacBook Pro', origin });
  const file = first.stateFile;
  const saved = async () => JSON.parse(await readFile(file, 'utf8'));
  // What v1.5.1 and earlier left behind: the address of their time.
  await writeFile(file, JSON.stringify({ ...await saved(), origin }));
  const before = await saved();
  sent.length = 0;
  return { start, saved, before, sent };
}

test('Signed in at the former address: still signed in, as the same device, at the new one', async t => {
  const { start, saved, before, sent } = await signedIn(t, FORMER_API);
  const client = start();
  const status = await client.getStatus();
  assert.equal(status.connected, true);
  assert.equal(status.origin, API);
  await client.sync({ readLocalQuotaHourly: () => [] });
  assert.ok(sent.length > 0);
  assert.deepEqual([...new Set(sent.map(r => r.host))], [API]);
  assert.deepEqual([...new Set(sent.map(r => r.token))], [`Bearer ${before.sessionToken}`]);
  const after = await saved();
  assert.equal(after.origin, API);
  for (const key of ['accountId', 'deviceId', 'sessionToken', 'handle', 'deviceLabel', 'version']) {
    assert.equal(after[key], before[key], key);
  }
});

test('The former address in the environment or a request is the same service', async t => {
  const { start, sent } = await signedIn(t, FORMER_API);
  const client = start({ USAGE_HUB_CLOUD_SYNC_ORIGIN: FORMER_API });
  const { origin, githubStartUrl } = await client.getProviders({ origin: FORMER_API + '/' });
  assert.equal(origin, API);
  assert.equal(new URL(githubStartUrl).origin, API);
  assert.deepEqual(sent.map(r => r.host), [API]);
});

test('The former address is known in any spelling, and the saved one becomes the new', async t => {
  for (const odd of [`${FORMER_API}/`, `${FORMER_API}:443`, 'HTTPS://League-API.SailingLabs.ai', ` ${FORMER_API} `]) {
    const { start, saved, before, sent } = await signedIn(t, odd);
    const client = start();
    assert.equal((await client.getStatus()).origin, API, odd);
    await client.sync({ readLocalQuotaHourly: () => [] });
    assert.deepEqual([...new Set(sent.map(r => r.host))], [API]);
    assert.deepEqual([(await saved()).origin, (await saved()).sessionToken], [API, before.sessionToken]);
  }
});

test('A server of one’s own stays as it is, and its sign-in goes nowhere else', async t => {
  const { start, saved, before, sent } = await signedIn(t, OWN);
  const client = start();
  assert.equal((await client.getStatus()).origin, OWN);
  await client.sync({ readLocalQuotaHourly: () => [] });
  assert.deepEqual([...new Set(sent.map(r => r.host))], [OWN]);
  assert.deepEqual([...new Set(sent.map(r => r.token))], [`Bearer ${before.sessionToken}`]);
  assert.equal((await saved()).origin, OWN);
});

test('A browser finds what it kept under the former address, and keeps new things there', () => {
  assert.equal(currentAddress(FORMER_API), API);
  assert.equal(storedAddress(API), FORMER_API);
  for (const other of [OWN, 'https://league-api.sailinglabs.ai.example.org', 'http://league-api.sailinglabs.ai', null]) {
    assert.equal(currentAddress(other), other);
    assert.equal(storedAddress(other), other);
  }
  const code = '#' + 'a'.repeat(32) + '.' + 'b'.repeat(64);
  assert.equal(invitationLink(`${FORMER_API}/join${code}`), INVITATIONS + code);
  for (const other of [INVITATIONS + code, `${OWN}/join${code}`, undefined]) assert.equal(invitationLink(other), other);
});

test('An identity made under the new address by hand, in an earlier version, is found', () => {
  const kept = entries => ({ getItem: key => entries[key] ?? null });
  const former = `league/v1/${FORMER_API}`, typed = `league/v1/${API}`, own = `league/v1/${OWN}`;
  assert.equal(identityKey(API, kept({})), former);
  assert.equal(identityKey(API, kept({ [former]: 'a', [typed]: 'b' })), former);
  assert.equal(identityKey(API, kept({ [typed]: 'b' })), typed);
  for (const entries of [{}, { [own]: 'c' }, { [former]: 'a' }]) assert.equal(identityKey(OWN, kept(entries)), own);
});

test('Withdrawing removes both identities, and keeps the one that the server did not confirm', async () => {
  const kept = new Map([[`league/v1/${FORMER_API}`, 'a'], [`league/v1/${API}`, 'b'], [`league/v1/${OWN}`, 'c']]);
  const storage = { getItem: key => kept.get(key) ?? null, removeItem: key => kept.delete(key) };
  const gone = [];
  let working = false;
  const withdraw = async () => {
    if (gone.length && !working) throw new Error('offline');
    gone.push(storage.getItem(identityKey(API, storage)));
  };
  await assert.rejects(withdrawAll(API, storage, withdraw));
  assert.deepEqual([gone, [...kept.values()]], [['a'], ['b', 'c']]);
  working = true;
  await withdrawAll(API, storage, withdraw);
  assert.deepEqual([gone, [...kept.values()]], [['a', 'b'], ['c']]);
});

test('The pages may reach the new address only, and can load the file that names it', async () => {
  const ask = async path => {
    const headers = {};
    let status, body = '';
    const res = {
      setHeader: (name, value) => { headers[name] = value; },
      writeHead: (code, more) => { status = code; Object.assign(headers, more); },
      end: data => { body = String(data ?? ''); },
    };
    await serveLeague({ method: 'GET', headers: {}, socket: {} }, res, new URL(path, 'http://127.0.0.1:4317'));
    return { status, body, csp: headers['Content-Security-Policy'] };
  };
  for (const page of ['index.html', 'circle-background.html']) {
    const { csp } = await ask('/league/atlas/' + page);
    assert.match(csp, new RegExp(`connect-src 'self' ${API.replaceAll('.', '\\.')};`));
  }
  const file = await ask('/league/addresses.mjs');
  assert.equal(file.status, 200);
  assert.match(file.body, /export const API/);
});

test('Each address stands in one place', () => {
  const found = execFileSync('git', ['grep', '-lE', 'sailinglabs\\.ai|(api|burnboard|resets)\\.burnrings\\.com', '--',
    'collector', 'bin', 'lib', 'app', 'scripts', 'apps/macos-menu-bar/Sources'],
    { cwd: new URL('..', import.meta.url), encoding: 'utf8' }).trim().split('\n');
  assert.deepEqual(found, ['apps/macos-menu-bar/Sources/UsageMenuBar/ServiceAddresses.swift', 'collector/league/addresses.mjs']);
});
