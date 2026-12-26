import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { assemble, feeds, minute } from './ingest.mjs';

// Node 22.19+ supplies the Web APIs. Stub only the runtime base class:
// the deployed handler, archive methods, polling and projections run intact.
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'cloudflare:workers') return {
      shortCircuit: true, url: 'data:text/javascript,export class DurableObject {}',
    };
    return next(specifier, context);
  },
});
const { default: service, ResetArchive } = await import('./worker.mjs');
hooks.deregister();

const base = 'https://reset.example';
const path = '/v1/resets.json';
const initial = Date.UTC(2032, 2, 1, 12);
const iso = time => new Date(time).toISOString();
const urls = new Map(Object.entries(feeds).map(([key, [url]]) => [url, key]));
const documents = time => ({
  si: { meta: { generated_at: iso(time) }, data: [{ id: 'codex', latest_reset: {
    kind: 'reset', verification: 'curated', announced: true, announced_at: iso(time - minute),
    reset_type: 'full', source: { url: 'https://x.com/OpenAI/status/123' }, text: 'raw-string',
  } }] },
  timeline: { updated_at: iso(time), events: [{ type: 'other' }] },
  odds: { updated_at: iso(time), reset_outlook: { updated_at: iso(time), scope: 'global_or_new_banked',
    probabilities: { raw_24h: 0.18, raw_48h: 0.32 } } },
  ai: { checkedAt: iso(time), items: [{ kind: 'boost' }] },
  forecast: { checkedAt: iso(time), forecasts: [{ provider: 'claude', asOf: iso(time), p24: 0.1, p48: 0.3 }] },
});

function setup(t) {
  let now = initial;
  t.mock.method(Date, 'now', () => now);
  const calls = [], actions = [], writes = [], keys = [], pending = [];
  const offline = new Set();
  const store = new Map();
  const cache = new Map();
  const storage = {
    due: null,
    async getAlarm() { return this.due; },
    async setAlarm(at) { this.due = at; actions.push(at); },
    async get(key) {
      if (Array.isArray(key)) return new Map(key.filter(k => store.has(k)).map(k => [k, structuredClone(store.get(k))]));
      return structuredClone(store.get(key));
    },
    async put(key, value) {
      const pairs = typeof key === 'string' ? [[key, value]] : Object.entries(key);
      writes.push(pairs.map(([k]) => k));
      for (const [k, v] of pairs) store.set(k, structuredClone(v));
    },
  };
  const archive = new ResetArchive({ storage }, {});
  const env = { ARCHIVE: { getByName(name) { assert.equal(name, 'global'); return archive; } } };
  const ctx = { waitUntil(p) { pending.push(p); } };
  const edge = {
    async match(key) {
      keys.push(key);
      const entry = cache.get(key.url);
      return entry && entry.until > now ? entry.response.clone() : undefined;
    },
    async put(key, response) {
      const ttl = Number(/max-age=(\d+)/.exec(response.headers.get('cache-control'))?.[1]);
      cache.set(key.url, { until: now + ttl * 1000, response });
    },
  };
  const prior = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  Object.defineProperty(globalThis, 'caches', { value: { default: edge }, configurable: true });
  t.after(() => {
    if (prior) Object.defineProperty(globalThis, 'caches', prior);
    else delete globalThis.caches;
  });
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const key = urls.get(url);
    calls.push({ key, headers: [...new Headers(init.headers)] });
    if (offline.has(key)) return new Response(null, { status: 503 });
    return Response.json(documents(now)[key]);
  });
  return {
    archive, storage, calls, offline, actions, writes, store, cache, edge, keys,
    advance(ms) { now += ms; },
    rebuild() {
      const rows = Object.fromEntries(Object.keys(feeds).map(k => [k, store.get(k)]));
      store.set('snapshot', assemble(rows, now));
    },
    async alarm() {
      now = Math.max(now, storage.due ?? now);
      storage.due = null;
      await archive.alarm();
    },
    async request(endpoint = path, method = 'GET', headers = {}) {
      const response = await service.fetch(new Request(base + endpoint, { method, headers }), env, ctx);
      await Promise.all(pending.splice(0));
      return response;
    },
  };
}

test('cold readers arm one alarm without forwarding a request or triggering a poll', async t => {
  const h = setup(t);
  for (const target of [path, '/healthz', path]) {
    const res = await h.request(target);
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('cache-control'), 'no-store');
  }
  assert.deepEqual(h.actions, [initial + 500]);
  assert.equal(h.calls.length, 0);
  assert.equal(h.cache.size, 0);
  await h.alarm();
  assert.equal(h.calls.length, 5);
  assert.equal(h.store.get('state'), 'ready');
  assert.equal(h.storage.due, initial + 500 + 5 * minute + 2000);
  assert.equal((await h.request('/healthz')).status, 200);
  assert.equal((await h.request()).status, 200);
  assert.equal(h.actions.length, 2);
  h.storage.due = null;
  await h.request('/healthz');
  assert.equal(h.actions.length, 3);
  assert.equal(h.calls.length, 5);
});

test('alarm commits a single coherent snapshot and polls 5/15 minute sources independently', async t => {
  const h = setup(t);
  for (let i = 0; i < 4; i++) {
    const start = h.calls.length;
    await h.alarm();
    const expected = i === 0 || i === 3 ? Object.keys(feeds) : ['si', 'timeline', 'odds'];
    assert.deepEqual(h.calls.slice(start).map(c => c.key), expected);
    assert.deepEqual(h.writes.at(-1).sort(), ['snapshot', 'state', ...expected].sort());
    assert.equal(h.store.get('snapshot').generatedAt, iso(Date.now()));
    assert.equal(h.store.get('snapshot').events.length, 1);
    assert.equal(h.store.get('snapshot').forecasts.length, 2);
  }
});

test('anonymous GET and HEAD share a sanitized cache entry, no client information reaches storage or upstream', async t => {
  const h = setup(t);
  const headers = { Cookie: 'session=synthetic', Authorization: 'Bearer synthetic',
    'X-Forwarded-For': '192.0.2.1', 'X-Account': 'synthetic', Origin: 'https://client.example' };
  await h.request(path, 'GET', headers);
  await h.alarm();
  const head = await h.request(path, 'HEAD', headers);
  const get = await h.request();
  assert.equal(head.status, 200);
  assert.equal(head.body, null);
  assert.equal(head.headers.get('etag'), get.headers.get('etag'));
  assert.equal(get.headers.get('cache-control'), 'public, max-age=60');
  assert.equal(get.headers.get('access-control-allow-origin'), '*');
  assert.equal(get.headers.get('set-cookie'), null);
  assert.equal(h.cache.size, 1);
  for (const key of h.keys) {
    assert.equal(key.method, 'GET');
    assert.equal(key.url, base + path);
    assert.deepEqual([...key.headers], []);
  }
  assert.doesNotMatch(JSON.stringify([h.calls, [...h.store]]), /synthetic|192\.0\.2\.1|client\.example/);
  assert.doesNotMatch(await get.text(), /synthetic|raw-string/);
  assert.equal(h.calls.length, 5);
});

test('rejected paths and methods never initialize the archive or touch cache', async t => {
  const h = setup(t);
  for (const endpoint of ['/refresh', path + '?account=synthetic', '/healthz?debug=1', '/?name=x']) {
    assert.equal((await h.request(endpoint)).status, 404);
  }
  for (const method of ['POST', 'OPTIONS', 'DELETE', 'PUT']) {
    const blocked = await h.request(path, method);
    assert.equal(blocked.status, 405);
    assert.equal(blocked.headers.get('allow'), 'GET, HEAD');
  }
  assert.equal((await h.request('/')).status, 200);
  assert.equal(h.actions.length + h.keys.length + h.calls.length, 0);
});

test('HEAD never returns a body, including cold, healthy, stale and missing endpoints', async t => {
  const h = setup(t);
  for (const phase of ['cold', 'ready', 'stale']) {
    if (phase === 'ready') await h.alarm();
    if (phase === 'stale') h.advance(20 * minute + 1);
    for (const target of [path, '/healthz', '/', '/missing']) {
      const get = await h.request(target), head = await h.request(target, 'HEAD');
      assert.equal(head.status, get.status);
      assert.equal(head.body, null, phase + ' ' + target);
      for (const name of ['content-type', 'cache-control', 'retry-after', 'etag']) {
        assert.equal(head.headers.get(name), get.headers.get(name));
      }
    }
  }
});

test('a complete outage retains delayed readings for two hours, then rejects every read until recovery', async t => {
  const h = setup(t);
  await h.alarm();
  for (const key of Object.keys(feeds)) h.offline.add(key);
  h.advance(120 * minute);
  await h.alarm();
  const data = await (await h.request()).json();
  assert.ok(Object.values(data.inputs).every(item => item.status === 'delayed'));
  assert.equal(data.forecasts.length, 2);
  h.advance(1);
  for (const target of [path, '/healthz']) assert.equal((await h.request(target)).status, 503);
  await h.alarm();
  assert.equal((await h.request()).status, 503);
  assert.equal(h.store.get('snapshot').events.length, 0);
  assert.equal(h.store.get('snapshot').forecasts.length, 0);
  h.offline.delete('si');
  await h.alarm();
  const partial = await (await h.request()).json();
  assert.equal(partial.inputs.si.status, 'ok');
  assert.equal(partial.inputs.odds.status, 'unavailable');
  assert.equal(partial.events.length, 1);
  assert.deepEqual(partial.forecasts, []);
});

test('edge freshness cannot extend the maximum snapshot age or revive a failed conditional GET', async t => {
  const h = setup(t);
  await h.alarm();
  h.advance(20 * minute - 3000);
  const last = await h.request();
  assert.equal(last.status, 200);
  const headers = { 'If-None-Match': last.headers.get('etag') };
  h.advance(3001);
  for (const target of [path, '/healthz']) {
    const stale = await h.request(target, 'GET', headers);
    assert.equal(stale.status, 503);
    assert.equal(stale.headers.get('cache-control'), 'no-store');
  }
  await h.alarm();
  const renewed = await h.request(path, 'GET', headers);
  assert.equal(renewed.status, 200);
  assert.notEqual(renewed.headers.get('etag'), headers['If-None-Match']);
});

test('invalid clocks and empty, malformed or completely unavailable status maps fail closed', async t => {
  const h = setup(t);
  await h.alarm();
  const ok = h.store.get('snapshot');
  for (const extra of [{ generatedAt: 'bad' }, { generatedAt: iso(initial + minute) }, { inputs: {} },
    { inputs: null }, { inputs: { si: null } }, { inputs: { si: { status: 'unknown' } } },
    { inputs: { si: { status: 'unavailable' } } }]) {
    h.store.set('snapshot', { ...ok, ...extra });
    for (const target of [path, '/healthz']) assert.equal((await h.request(target)).status, 503);
  }
});

test('ETag revalidation recognizes weak matches and retains anonymous access headers', async t => {
  const h = setup(t);
  await h.alarm();
  const get = await h.request();
  const tag = get.headers.get('etag');
  for (const candidate of [tag, '*', tag.slice(2), '"unrelated", ' + tag]) {
    const res = await h.request(path, 'GET', { 'If-None-Match': candidate });
    assert.equal(res.status, 304);
    assert.equal(res.body, null);
    assert.equal(res.headers.get('etag'), tag);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
  }
  assert.equal((await h.request(path, 'GET', { 'If-None-Match': '"other"' })).status, 200);
});

test('an edge cache failure is optional and an archive failure is a sanitized retryable 503', async t => {
  const h = setup(t);
  await h.alarm();
  const fail = async () => { throw Error('synthetic-private-detail'); };
  h.edge.match = h.edge.put = fail;
  assert.equal((await h.request()).status, 200);
  h.archive.snapshot = h.archive.health = fail;
  for (const target of [path, '/healthz']) {
    const res = await h.request(target);
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('retry-after'), '15');
    assert.doesNotMatch(await res.text(), /synthetic-private-detail/);
  }
});

test('a cold outage cannot become a successful empty feed or accelerate retries', async t => {
  const h = setup(t);
  for (const key of Object.keys(feeds)) h.offline.add(key);
  await h.alarm();
  const due = h.storage.due;
  for (const target of [path, '/healthz', path]) {
    const res = await h.request(target);
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('cache-control'), 'no-store');
  }
  assert.equal(h.calls.length, 5);
  assert.equal(h.storage.due, due);
  assert.equal(h.cache.size, 0);
  h.offline.clear();
  await h.alarm();
  const data = await (await h.request()).json();
  assert.equal(data.inputs.forecast.status, 'unavailable');
  assert.equal(data.inputs.si.status, 'ok');
  assert.deepEqual(data.forecasts.map(f => f.provider), ['codex']);
});

test('an expired source and model disappear without extra network traffic or a fresh assembly stamp', async t => {
  const h = setup(t);
  await h.alarm();
  h.store.get('si').fetched = initial - 120 * minute;
  h.store.get('forecast').data.forecasts[0].asOf = iso(initial - 720 * minute);
  h.store.get('ai').time = initial - 360 * minute;
  h.store.get('timeline').time = initial - 1440 * minute;
  h.rebuild();
  const first = await h.request();
  const data = await first.json();
  assert.equal(data.inputs.ai.status, 'ok');
  assert.equal(data.inputs.timeline.status, 'delayed');
  assert.equal(data.forecasts.length, 2);
  assert.equal(data.events.length, 1);
  const stored = structuredClone(h.store.get('snapshot'));
  h.advance(1);
  const revised = await h.request(path, 'GET', { 'If-None-Match': first.headers.get('etag') });
  assert.equal(revised.status, 200);
  const later = await revised.json();
  assert.equal(later.generatedAt, data.generatedAt);
  assert.equal(later.inputs.ai.status, 'delayed');
  assert.equal(later.inputs.si.status, 'unavailable');
  assert.equal(later.inputs.timeline.status, 'unavailable');
  assert.deepEqual(later.events, []);
  assert.deepEqual(later.forecasts.map(f => f.provider), ['codex']);
  assert.deepEqual((await (await h.request('/healthz')).json()).inputs, later.inputs);
  assert.equal(h.calls.length, 5);
  assert.deepEqual(h.store.get('snapshot'), stored);
  h.advance(20 * minute);
  assert.equal((await h.request()).status, 503);
});

test('a deadline crossing evicts the pending score even within the usual cache minute', async t => {
  const h = setup(t);
  await h.alarm();
  const url = 'https://x.com/OpenAI/status/123';
  const at = iso(initial - minute), deadline = iso(initial + 5000);
  h.store.get('si').data.data[0].scheduled_reset = {
    tweet_url: url, tweet_id: '123', status: 'pending', observed_at: at,
    reset_type: 'full', scheduled_for: deadline,
  };
  h.store.get('odds').data.official_signal = {
    kind: 'signal', signal_type: 'dated_commitment', at, tweet_id: '123', url,
    window: { target_kind: 'deadline', target_at: deadline }, score: { value: 93 },
  };
  h.rebuild();
  const first = await h.request();
  assert.equal((await first.json()).events[0].signalScore, 93);
  assert.equal(first.headers.get('cache-control'), 'public, max-age=5');
  h.advance(5000);
  const later = await h.request(path, 'GET', { 'If-None-Match': first.headers.get('etag') });
  assert.equal(later.status, 200);
  assert.equal((await later.json()).events[0].signalScore, undefined);
  assert.equal(h.calls.length, 5);
});

test('cache reuse, eviction and conditional responses never force polling or bypass the exact stale boundary', async t => {
  const h = setup(t);
  await h.alarm();
  const read = t.mock.method(h.archive, 'snapshot');
  const headers = { 'If-None-Match': (await h.request()).headers.get('etag') };
  h.advance(59999);
  assert.equal((await h.request(path, 'HEAD', headers)).status, 304);
  assert.equal(read.mock.callCount(), 1);
  h.advance(1);
  assert.equal((await h.request(path, 'GET', headers)).status, 304);
  assert.equal(read.mock.callCount(), 2);
  h.advance(19 * minute);
  assert.equal((await h.request(path, 'HEAD', headers)).status, 503);
  assert.equal((await h.request('/healthz')).status, 503);
  assert.equal(h.calls.length, 5);
});

test('impossible or zone-less publisher dates cannot invent a fresh snapshot or forecast', async t => {
  const h = setup(t);
  const bad = '2032-02-30T12:00:00Z'; // Date.parse silently rolls it into March.
  t.mock.method(globalThis, 'fetch', async url => {
    const data = documents(initial);
    data.si.meta.generated_at = bad;
    data.timeline.updated_at = '2032-03-01T12:00:00';
    data.odds.reset_outlook.updated_at = bad;
    data.forecast.forecasts[0].asOf = bad;
    return Response.json(data[urls.get(url)]);
  });
  await h.alarm();
  const data = await (await h.request()).json();
  assert.equal(data.inputs.si.status, 'unavailable');
  assert.equal(data.inputs.timeline.status, 'unavailable');
  assert.deepEqual(data.forecasts, []);
});

test('twelve simulated hours include a partial outage, a total outage, restart and recovery with bounded storage', async t => {
  const h = setup(t);
  let unavailable = 0;
  for (let turn = 0; turn < 144; turn++) {
    if (turn === 10) h.offline.add('forecast');
    if (turn === 30) for (const key of Object.keys(feeds)) h.offline.add(key);
    if (turn === 68) h.offline.clear();
    if (turn === 70) {
      const restarted = new ResetArchive({ storage: h.storage }, {});
      assert.deepEqual(await restarted.snapshot(), h.store.get('snapshot'));
    }
    await h.alarm();
    const fetched = h.calls.length;
    const [read, health] = await Promise.all([h.request(), h.request('/healthz')]);
    assert.equal(read.status, health.status);
    assert.equal(h.calls.length, fetched);
    assert.equal(h.storage.due, Date.now() + 5 * minute + 2000);
    assert.equal(h.store.size, Object.keys(feeds).length + 2);
    assert.ok(h.cache.size <= 1);
    const status = await health.json();
    assert.equal(status.generatedAt, iso(Date.now()));
    if (turn === 15) {
      assert.equal(status.inputs.forecast.status, 'delayed');
      assert.equal(status.inputs.si.status, 'ok');
    }
    if (read.status === 503) {
      unavailable++;
      assert.ok(turn >= 53 && turn < 68);
      assert.ok(Object.values(status.inputs).every(s => s.status === 'unavailable'));
    } else {
      assert.equal(read.status, 200);
      assert.equal((await read.json()).generatedAt, iso(Date.now()));
    }
    if (turn >= 69) assert.ok(Object.values(status.inputs).every(s => s.status === 'ok'));
  }
  assert.equal(unavailable, 15);
  assert.equal(h.calls.length, 144 * 3 + 48 * 2);
  assert.equal(h.actions.length, 144);
});

test('alarm failure keeps the recurring alarm armed, sets error state, and recovers on next tick', async t => {
  const h = setup(t);
  t.mock.method(console, 'warn', () => {});
  const originalPut = h.storage.put.bind(h.storage);
  let failOnce = true;
  h.storage.put = async (key, value) => {
    if (failOnce && key === 'state' && value === 'storing') {
      failOnce = false;
      throw Error('transient sqlite write error');
    }
    return originalPut(key, value);
  };
  await h.alarm();
  assert.equal(h.store.get('state'), 'error');
  assert.equal(h.storage.due, initial + 5 * minute + 2000);
  // Also survive a failure of the very first setAlarm call by retrying in catch.
  const originalSetAlarm = h.storage.setAlarm.bind(h.storage);
  let failAlarmOnce = true;
  h.storage.setAlarm = async at => {
    if (failAlarmOnce) {
      failAlarmOnce = false;
      throw Error('transient alarm error');
    }
    return originalSetAlarm(at);
  };
  await h.alarm();
  assert.equal(h.store.get('state'), 'error');
  assert.ok(h.storage.due > Date.now());
  // Next alarm recovers cleanly to ready and serves 200.
  await h.alarm();
  assert.equal(h.store.get('state'), 'ready');
  assert.equal((await h.request()).status, 200);
});

test('every endpoint sets X-Content-Type-Options and oversized If-None-Match does not crash or match', async t => {
  const h = setup(t);
  await h.alarm();
  const tag = (await h.request()).headers.get('etag');
  const responses = [
    await h.request('/'),
    await h.request(path),
    await h.request('/healthz'),
    await h.request('/missing'),
    await h.request(path, 'POST'),
    await h.request(path, 'GET', { 'If-None-Match': tag }),
  ];
  for (const res of responses) {
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  }
  const hugeInm = Array(5000).fill('"x"').join(',') + ',' + tag;
  const full = await h.request(path, 'GET', { 'If-None-Match': hugeInm });
  assert.equal(full.status, 200);
  // Missing a single feed key in storage during re-projection still projects all inputs cleanly.
  h.store.delete('timeline');
  h.store.get('si').fetched = initial - 120 * minute;
  h.rebuild();
  h.cache.clear();
  h.advance(1);
  const reprojected = await (await h.request()).json();
  assert.equal(reprojected.inputs.timeline.status, 'unavailable');
});
