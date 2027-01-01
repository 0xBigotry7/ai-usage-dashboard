import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { authenticateSession } from '../league/accounts.mjs';
import worker from '../league/worker.mjs';

const ip = '203.0.113.11';
const origin = 'http://localhost:4317';
const token = n => 'aiud_s_' + String(n).padStart(64, '0');

function fixture(t, limit = 1) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(readFileSync(new URL('../league/circles.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../league/sync.sql', import.meta.url), 'utf8'));
  const now = Date.now();
  for (const n of [1, 2, 3, 4, 5, 6]) {
    const account = n <= 3 ? 'A' : 'B';
    const device = 'device' + n;
    const hash = createHash('sha256').update(token(n)).digest('hex');
    db.prepare('INSERT OR IGNORE INTO sync_accounts(id,handle,member_digest,created_at,updated_at) VALUES(?,?,?,?,?)')
      .run(account, account, account, now, now);
    db.prepare('INSERT INTO sync_devices(id,account_id,label,created_at,last_seen_at) VALUES(?,?,?,?,?)')
      .run(device, account, device, 0, 0);
    db.prepare('INSERT INTO sync_sessions(token_hash,account_id,device_id,created_at,expires_at,last_used_at) VALUES(?,?,?,?,?,?)')
      .run(hash, account, device, 0, n === 6 ? now - 1 : now + 86400000, 0);
  }

  const counts = new Map();
  let lookups = 0;
  const statement = (sql, args = []) => ({
    bind: (...values) => statement(sql, values),
    first() {
      if (sql.includes('FROM sync_sessions')) lookups++;
      return db.prepare(sql).get(...args);
    },
    all: () => ({ results: db.prepare(sql).all(...args) }),
  });
  const env = {
    LEAGUE: { prepare: statement, batch: statements => statements.map(s => s.all()) },
    LIMIT: {
      async limit({ key }) {
        const seen = counts.get(key) ?? 0;
        counts.set(key, seen + 1);
        return { success: seen < limit };
      },
    },
  };
  const push = (n, address = ip) => worker.fetch(new Request('https://example.org/v1/sync/push', {
    method: 'POST', body: '{}',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token(n), 'CF-Connecting-IP': address, Origin: origin },
  }), env);
  return { db, env, counts, push, lookups: () => lookups };
}

async function limited(response) {
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('Retry-After'), '60');
  assert.deepEqual(await response.json(), { error: 'Too many requests' });
}

test('A long first upload fits into a minute, and sign-in and circles stay at 30 tries', async t => {
  const { push, env, db, counts } = fixture(t, 30);
  for (let i = 0; i < 120; i++) assert.equal((await push(1)).status, 200);
  await limited(await push(1, '203.0.113.12'));
  for (let i = 0; i < 120; i++) {
    for (const n of [2, 4, 5]) assert.equal((await push(n)).status, 200);
  }
  await limited(await push(3, '203.0.113.12')); // account is full even from another network
  assert.equal(db.prepare("SELECT last_seen_at FROM sync_devices WHERE id='device3'").get().last_seen_at, 0);
  assert.ok(db.prepare("SELECT expires_at FROM sync_sessions WHERE device_id='device3'").get().expires_at <= Date.now() + 86400000);
  const headers = { Origin: origin, 'CF-Connecting-IP': ip };
  const read = path => worker.fetch(new Request('https://example.org/v1/' + path, { headers }), env);
  assert.equal((await read('circles/open/board?period=all')).status, 200);
  for (let i = 0; i < 29; i++) assert.equal((await read('auth/providers')).status, 200);
  await limited(await read('auth/providers'));
  await limited(await read('circles/open/board?period=all'));
  // Only requests with a session have more than one budget.
  assert.ok([...counts.keys()].filter(key => /\/\d+$/.test(key)).every(key => /^sync:(network|account|device):/.test(key)));
});

test('Changing network addresses or switching sync routes does not reset the device budget', async t => {
  const { push, env } = fixture(t);
  for (let i = 0; i < 4; i++) assert.equal((await push(1)).status, 200);
  await limited(await push(1, '203.0.113.12'));
  for (const [route, method] of [['pull', 'GET'], ['leaderboard/publish', 'POST']]) {
    await limited(await worker.fetch(new Request('https://example.org/v1/sync/' + route, {
      method, headers: { Authorization: 'Bearer ' + token(1), 'CF-Connecting-IP': ip },
    }), env));
  }
  assert.equal((await push(2)).status, 200);
});

test('One network can try 120 sessions a minute one after another, and never more than 480', async t => {
  const { lookups, push } = fixture(t, 30);
  const answers = {};
  for (let i = 0; i < 200; i++) {
    const { status } = await push(1000 + i);
    answers[status] = (answers[status] ?? 0) + 1;
  }
  assert.deepEqual(answers, { 401: 30, 429: 170 });
  assert.equal(lookups(), 120);

  const burst = fixture(t, 30);
  await Promise.all(Array.from({ length: 1000 }, (_, i) => burst.push(1000 + i)));
  assert.ok(burst.lookups() > 120 && burst.lookups() <= 480, `${burst.lookups()} at once`);
});

test('Expired and invented sessions share an IP failure budget and bounded session lookups', async t => {
  const { counts, lookups, push } = fixture(t);
  assert.equal((await push(6, '2001:db8::1')).status, 401);
  for (let n = 7; n <= 10; n++) await limited(await push(n, '2001:0db8::' + n));
  assert.equal(lookups(), 4);
  assert.equal([...counts.keys()].some(key => /aiud_s_|sync:(device|account):/.test(key)), false);
  assert.equal((await push(1, '2001:db8:1::1')).status, 200);
});

test('Heartbeats coalesce across sync requests, and the end of a session moves once a day', async t => {
  const { db, env } = fixture(t);
  const req = new Request('https://example.org/', { headers: { Authorization: 'Bearer ' + token(1) } });
  const day = 86400000;
  const now = Date.now();
  const authenticate = ms => authenticateSession(req, env.LEAGUE, now + ms);
  let before = db.prepare('SELECT total_changes() AS n').get().n;
  const written = () => {
    const total = db.prepare('SELECT total_changes() AS n').get().n;
    const rows = total - before;
    before = total;
    return rows;
  };
  assert.ok(await authenticate(0));
  assert.equal(written(), 3); // the session and the device were seen, the end moved
  assert.ok(await authenticate(3599999));
  assert.equal(written(), 0);
  assert.ok(await authenticate(3600000));
  assert.equal(written(), 2);
  assert.equal((await authenticate(day - 1)).expiresAt, now + 90 * day);
  assert.equal(written(), 2);
  assert.equal((await authenticate(day)).expiresAt, now + 91 * day);
  assert.equal(written(), 1);
  assert.equal(await authenticate(91 * day), null);
  db.prepare("DELETE FROM sync_sessions WHERE device_id='device1'").run();
  written();
  assert.equal(await authenticate(day + 1), null);
  assert.equal(written(), 0);
});
