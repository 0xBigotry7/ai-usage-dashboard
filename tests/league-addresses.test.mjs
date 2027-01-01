import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fixedOrigin } from '../league/accounts.mjs';
import worker from '../league/worker.mjs';

const OLD = 'https://old.example.org', API = 'https://api.example.com', BOARD = 'https://board.example.com';
const MOVED = { SIGN_IN_ORIGIN: API, PAGES_ORIGIN: BOARD };

function service(t, settings = {}) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  for (const name of ['schema', 'circles', 'sync']) {
    sqlite.exec(readFileSync(new URL(`../league/${name}.sql`, import.meta.url), 'utf8'));
  }
  const statement = (sql, values = []) => ({
    bind: (...more) => statement(sql, more),
    first: async () => sqlite.prepare(sql).get(...values) ?? null,
    all: async () => ({ results: sqlite.prepare(sql).all(...values) }),
    run: async () => { sqlite.prepare(sql).run(...values); },
  });
  return {
    LEAGUE: { prepare: statement, batch: all => Promise.all(all.map(s => s.all())) },
    LIMIT: { limit: async () => ({ success: true }) },
    GITHUB_CLIENT_ID: 'github-id', GITHUB_CLIENT_SECRET: 'github-secret',
    GOOGLE_CLIENT_ID: 'google-id', GOOGLE_CLIENT_SECRET: 'google-secret',
    ...settings,
  };
}
const ask = (env, url, init) => worker.fetch(new Request(url, init), env);

// GitHub and Google as both behave: the code is worth something only together
// with the address that it was given for.
function providers(t) {
  const asked = [];
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = String(input);
    if (/access_token|\/token$/.test(url)) {
      asked.push(url.includes('github') ? JSON.parse(init.body).redirect_uri : new URLSearchParams(init.body).get('redirect_uri'));
      return Response.json({ access_token: 'made-up' });
    }
    return Response.json(url.includes('github') ? { id: 7, login: 'sample' } : { sub: 'sample-7', name: 'Sample' });
  });
  return asked;
}
async function begin(env, origin, provider) {
  const answer = await ask(env, `${origin}/v1/auth/${provider}/start?callbackUrl=http%3A%2F%2F127.0.0.1%3A4317%2Fback`);
  const to = new URL(answer.headers.get('Location'));
  return { back: to.searchParams.get('redirect_uri'), state: to.searchParams.get('state') };
}
const finish = (env, { back, state }) => ask(env, `${back}?code=synthetic-code&state=${encodeURIComponent(state)}`);

test('A sign-in started at any address returns to the one in the settings', async t => {
  const asked = providers(t);
  const env = service(t, MOVED);
  for (const provider of ['github', 'google']) for (const origin of [OLD, API]) {
    const started = await begin(env, origin, provider);
    assert.equal(started.back, `${API}/v1/auth/${provider}/callback`);
    const done = await finish(env, started);
    assert.equal(done.status, 302);
    assert.match(done.headers.get('Location'), /^http:\/\/127\.0\.0\.1:4317\/back\?code=aiud_g[ho]_/);
    assert.equal(asked.at(-1), started.back);
  }
});

test('Without the setting a sign-in returns to where it started', async t => {
  const env = service(t);
  for (const provider of ['github', 'google']) {
    assert.equal((await begin(env, OLD, provider)).back, `${OLD}/v1/auth/${provider}/callback`);
    assert.equal((await begin(env, API, provider)).back, `${API}/v1/auth/${provider}/callback`);
  }
});

test('A sign-in that is open while the setting comes or goes still finishes', async t => {
  const asked = providers(t);
  const before = service(t);
  const after = { ...before, ...MOVED };
  for (const provider of ['github', 'google']) for (const [first, then] of [[before, after], [after, before]]) {
    const started = await begin(first, OLD, provider);
    assert.equal((await finish(then, started)).status, 302);
    assert.equal(asked.at(-1), started.back);
  }
});

test('Only a plain https address counts as a setting', () => {
  assert.equal(fixedOrigin(' https://api.example.com/ '), API);
  for (const wrong of [undefined, '', 'api.example.com', 'http://api.example.com', `${API}/v1`, `${API}/?a`, 'https://user@api.example.com', 7]) {
    assert.equal(fixedOrigin(wrong), null);
  }
});

test('Pages lead to their own address, and requests of apps never do', async t => {
  const env = service(t, MOVED);
  for (const origin of [OLD, API, BOARD.replace('https', 'http')]) for (const path of ['/', '/join', '/join?from=card']) for (const method of ['GET', 'HEAD']) {
    const answer = await ask(env, origin + path, { method });
    assert.deepEqual([answer.status, answer.headers.get('Location')], [301, BOARD + path]);
    assert.equal(answer.headers.get('Cache-Control'), 'max-age=3600');
  }
  for (const path of ['/', '/join']) {
    const answer = await ask(env, BOARD + path);
    assert.equal(answer.status, 200);
    // Otherwise Cloudflare puts its statistics script into the page.
    assert.match(answer.headers.get('Cache-Control'), /\bno-transform$/);
  }
  const headers = { Origin: 'http://127.0.0.1:4317' };
  for (const [path, status] of [['/v1/auth/providers', 200], ['/v1/sync/pull', 401], ['/v1/league', 400], ['/join/', 404]]) {
    assert.equal((await ask(env, OLD + path, { headers })).status, status, path);
  }
  assert.equal((await ask(env, `${OLD}/`, { method: 'POST', headers })).status, 404);
  for (const path of ['/', '/join']) assert.equal((await ask(service(t), OLD + path)).status, 200);
});

const mailRequest = (env, email) => ask(env, `${OLD}/v1/auth/email/start`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email }),
});
function webhook(t, status = 200) {
  const sent = [];
  t.mock.method(globalThis, 'fetch', async (_, init) => { sent.push(JSON.parse(init.body)); return new Response('{}', { status }); });
  return sent;
}
const HOOK = { EMAIL_WEBHOOK_URL: 'https://mailer.example.com/send' };

test('Cloudflare Email Service sends the code, which is not in the subject', async t => {
  const other = webhook(t), sent = [];
  const env = service(t, { ...HOOK, EMAIL_SENDER: 'login@example.com', EMAIL: { send: async mail => { sent.push(mail); return { messageId: 'x' }; } } });
  assert.equal((await (await ask(env, `${OLD}/v1/auth/providers`)).json()).emailOtp, true);
  assert.equal((await mailRequest(env, 'Reader@example.net')).status, 200);
  assert.equal(other.length, 0);
  const [{ from, to, subject, text, html }] = sent;
  assert.deepEqual([from, to], [{ email: 'login@example.com', name: 'BurnRings' }, 'reader@example.net']);
  const [code] = /\b\d{6}\b/.exec(text);
  assert.ok(html.includes(`>${code}<`));
  assert.doesNotMatch(subject, /\d/);
  for (const words of [text, html]) assert.match(words, /verification code[\s\S]*ignore this email[\s\S]*如非本人操作/);
  const verified = await ask(env, `${OLD}/v1/auth/email/verify`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'reader@example.net', code }),
  });
  assert.equal(verified.status, 200);
});

test('When the Email Service refuses or fails, the other way sends, and no log has the address or the code', async t => {
  const other = webhook(t), logged = [];
  for (const name of ['log', 'info', 'warn', 'error']) t.mock.method(console, name, (...words) => logged.push(words.join(' ')));
  const refusals = [
    Object.assign(new Error('daily limit for reader0@example.net'), { code: 'E_DAILY_LIMIT_EXCEEDED' }),
    new TypeError('reader1@example.net'), undefined,
    Object.assign(new Error('no'), { code: 'reader3@example.net' }),
  ];
  for (const [i, refusal] of refusals.entries()) {
    const env = service(t, { ...HOOK, EMAIL_SENDER: 'login@example.com', EMAIL: { send: async () => { throw refusal; } } });
    assert.equal((await mailRequest(env, `reader${i}@example.net`)).status, 200);
    assert.equal(other.at(-1).to, `reader${i}@example.net`);
  }
  assert.equal(other.length, refusals.length);
  assert.equal(logged.length, refusals.length);
  assert.match(logged[0], /E_DAILY_LIMIT_EXCEEDED/);
  for (const line of logged) assert.doesNotMatch(line, /@|\d/);
});

test('An Email Service that does not answer leaves time for the other way', async t => {
  const other = webhook(t), asked = Promise.withResolvers();
  t.mock.method(console, 'warn', () => {});
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const env = service(t, { ...HOOK, EMAIL_SENDER: 'login@example.com', EMAIL: { send: () => { asked.resolve(); return new Promise(() => {}); } } });
  const answer = mailRequest(env, 'reader@example.net');
  await asked.promise;
  t.mock.timers.tick(4000);
  assert.equal((await answer).status, 200);
  assert.equal(other.length, 1);
});

test('A mail that the Email Service takes late brings a code that works, unless another way was faster', async t => {
  t.mock.method(console, 'warn', () => {});
  t.mock.timers.enable({ apis: ['setTimeout'] });
  webhook(t, 500);
  for (const [other, answers] of [[HOOK, true], [{}, true], [HOOK, false]]) {
    const asked = Promise.withResolvers(), taken = Promise.withResolvers();
    const env = service(t, { ...other, EMAIL_SENDER: 'login@example.com', EMAIL: { send: mail => { asked.resolve(mail); return taken.promise; } } });
    const answer = mailRequest(env, 'reader@example.net');
    const [code] = /\b\d{6}\b/.exec((await asked.promise).text);
    t.mock.timers.tick(4000);
    await new Promise(setImmediate); // The other way has failed by now.
    if (answers) taken.resolve({ messageId: 'x' });
    else t.mock.timers.tick(12_000);
    assert.equal((await answer).status, answers ? 200 : 502);
    const verified = await ask(env, `${OLD}/v1/auth/email/verify`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'reader@example.net', code }),
    });
    assert.equal(verified.status, answers ? 200 : 401);
  }
});

test('A code that nobody sent is not stored, and a binding without a sender is not used', async t => {
  t.mock.method(console, 'warn', () => {});
  const send = async () => { throw new Error('no'); };
  const alone = service(t, { EMAIL_SENDER: 'login@example.com', EMAIL: { send } });
  assert.equal((await mailRequest(alone, 'reader@example.net')).status, 502);
  assert.deepEqual((await alone.LEAGUE.prepare('SELECT * FROM sync_email_otps').all()).results, []);
  webhook(t, 500);
  assert.equal((await mailRequest({ ...alone, ...HOOK }, 'reader@example.net')).status, 502);
  const unnamed = service(t, { EMAIL: { send } });
  assert.equal((await (await ask(unnamed, `${OLD}/v1/auth/providers`)).json()).emailOtp, false);
  assert.equal((await mailRequest(unnamed, 'reader@example.net')).status, 503);
});
