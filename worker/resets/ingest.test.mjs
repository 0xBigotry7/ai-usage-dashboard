import test from 'node:test';
import assert from 'node:assert/strict';
import { assemble, feeds, MAX_RETRY_AFTER, minute, poll } from './ingest.mjs';

const now = Date.UTC(2025, 3, 15, 8);
const stamp = (minutes = 0) => new Date(now + minutes * minute).toISOString();
const publication = 'https://x.com/OpenAI/status/111';
const announcement = {
  kind: 'reset', verification: 'curated', announced: true, announced_at: stamp(-60),
  reset_type: 'full', source: { url: publication + '?ref=untrusted' }, text: 'untrusted',
};
const payloads = {
  si: { meta: { generated_at: stamp() }, data: [{ id: 'codex', latest_reset: announcement }] },
  timeline: { updated_at: stamp(), events: [{ type: 'other' }] },
  odds: { updated_at: stamp(), reset_outlook: { updated_at: stamp(), scope: 'global_or_new_banked',
    probabilities: { raw_24h: 0.15, raw_48h: 0.25 } } },
  ai: { checkedAt: stamp(), items: [{ kind: 'hard-reset', provider: 'codex', evidence: 'verified',
    sourceUrl: publication, publishedAt: stamp(-60), headline: 'untrusted' }] },
  forecast: { checkedAt: stamp(), forecasts: [{ provider: 'claude', asOf: stamp(), p24: 0.22, p48: 0.4 }] },
};
const endpoints = {
  si: ['https://si-resets.com/api/v1/trackers', 5],
  timeline: ['https://codex-reset.com/api/timeline', 5],
  odds: ['https://codex-reset.com/api/forecast', 5],
  ai: ['https://airesets.dev/alert-feed.json', 15],
  forecast: ['https://airesets.dev/forecast.json', 15],
};
const ok = key => poll(key, undefined, now, async () => Response.json(payloads[key]));

test('five fixed GET endpoints, no redirects, body, account identifiers or forwarded headers', async () => {
  assert.deepEqual(Object.keys(feeds).sort(), Object.keys(endpoints).sort());
  for (const [key, [expected, interval]] of Object.entries(endpoints)) {
    const calls = [];
    const row = await poll(key, { account: 'untrusted', headers: { Cookie: 'untrusted' } }, now,
      async (...args) => { calls.push(args); return Response.json(payloads[key]); });
    assert.equal(calls.length, 1);
    const [url, init] = calls[0];
    assert.equal(url, expected);
    assert.equal(init.method ?? 'GET', 'GET');
    assert.equal(init.body, undefined);
    assert.ok(['manual', 'error'].includes(init.redirect));
    assert.ok(init.signal instanceof AbortSignal);
    const headers = new Headers(init.headers);
    assert.deepEqual([...headers.keys()].sort(), ['accept', 'user-agent']);
    assert.equal(headers.get('accept'), 'application/json');
    assert.match(headers.get('user-agent'), /^AI-Usage-Dashboard\//);
    assert.doesNotMatch(JSON.stringify(init), /untrusted/);
    assert.deepEqual(row, { data: payloads[key], time: now, fetched: now, next: now + interval * minute, error: null });
    assert.doesNotMatch(JSON.stringify(assemble({ [key]: row }, now)), /untrusted/);
  }
});

test('reuse an unchanged row until due, then refresh at the exact interval boundary', async () => {
  for (const [key, [, interval]] of Object.entries(endpoints)) {
    const first = await ok(key);
    let calls = 0;
    const request = async () => { calls++; return Response.json(payloads[key]); };
    assert.equal(await poll(key, first, first.next - 1, request), first);
    assert.equal(calls, 0);
    const next = await poll(key, first, first.next, request);
    assert.equal(calls, 1);
    assert.equal(next.fetched, first.next);
    assert.equal(next.next, first.next + interval * minute);
    assert.equal(next.time, first.time);
  }
});

test('429 Retry-After seconds or HTTP date can extend but never shorten the polling interval', async () => {
  const first = await ok('si');
  for (const [retry, minutes] of [['1200', 20], [new Date(first.next + 20 * minute).toUTCString(), 20],
    ['5', 5], ['not-a-date', 5]]) {
    const row = await poll('si', first, first.next, async () =>
      new Response('untrusted', { status: 429, headers: { 'Retry-After': retry } }));
    assert.equal(row.error, 'http_429');
    assert.equal(row.next, first.next + minutes * minute);
    assert.equal(row.data, first.data);
    assert.equal(row.fetched, first.fetched);
    assert.equal(await poll('si', row, row.next - 1, async () => Response.json(payloads.si)), row);
  }
});

test('a Retry-After beyond the date range cannot break other publishers’ snapshots', async () => {
  const si = await poll('si', null, now, async () => new Response(null, {
    status: 429, headers: { 'Retry-After': '99999999999999999' },
  }));
  const snapshot = assemble({ si, ai: await ok('ai') }, now);
  assert.equal(snapshot.inputs.si.error, 'http_429');
  assert.equal(snapshot.inputs.si.nextCheck, stamp(5));
  assert.deepEqual(snapshot.events[0].sources, ['ai']);
});

test('a redirect is not followed and does not publish a response body or location', async () => {
  let calls = 0;
  const row = await poll('ai', null, now, async () => {
    calls++;
    return new Response('untrusted', { status: 302, headers: { Location: 'https://example.org/untrusted' } });
  });
  assert.equal(calls, 1);
  assert.equal(row.error, 'http_302');
  assert.doesNotMatch(JSON.stringify(row), /untrusted/);
});

test('a hung request is aborted after 12 seconds; old data and retry interval survive', async t => {
  const old = await ok('ai');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(console, 'warn', () => {});
  let aborted = false;
  const pending = poll('ai', old, old.next, (_, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => { aborted = true; reject(signal.reason); }, { once: true });
  }));
  t.mock.timers.tick(11999);
  assert.equal(aborted, false);
  t.mock.timers.tick(1);
  assert.equal(aborted, true);
  const row = await pending;
  assert.equal(row.error, 'timeout');
  assert.equal(row.data, old.data);
  assert.equal(row.next, old.next + 15 * minute);
});

test('timeout also covers a stalled stream after receipt of successful headers', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = poll('timeline', undefined, now, async (_, { signal }) => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"events":['));
      signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
    },
  })));
  await Promise.resolve();
  t.mock.timers.tick(12000);
  assert.deepEqual(await pending, { error: 'timeout', next: now + 5 * minute });
});

test('malformed payloads, stale, future or regressing timestamps never replace good data', async () => {
  const first = await ok('si');
  const response = time => Response.json({ ...payloads.si, meta: { generated_at: time } });
  for (const res of [new Response('no'), new Response(null), Response.json(null), Response.json({}),
    Response.json({ ...payloads.si, data: [] }), response('bogus'), response(''), response(42),
    response(stamp(-1)), response(stamp(11))]) {
    const row = await poll('si', first, first.next, async () => res);
    assert.deepEqual(row, { ...first, error: 'invalid', next: first.next + 5 * minute });
  }
  assert.equal((await poll('si', null, now, async () => response(stamp(-1441)))).error, 'invalid');
  for (const [key, invalid] of Object.entries({
    ai: { checkedAt: stamp(), items: [] }, forecast: { checkedAt: stamp(), forecasts: 'bad' },
    odds: { updated_at: stamp(), reset_outlook: {} }, timeline: { updated_at: stamp(), events: null },
  })) {
    assert.equal((await poll(key, undefined, now, async () => Response.json(invalid))).error, 'invalid');
  }
});

test('size limit applies to both declared and streamed bytes, including split UTF-8', async () => {
  const limit = 768 * 1024;
  const oversized = await poll('si', null, now, async () =>
    Response.json(payloads.si, { headers: { 'Content-Length': String(limit + 1) } }));
  assert.equal(oversized.error, 'invalid');
  const bytes = new TextEncoder().encode(JSON.stringify({ caption: '时间', ...payloads.si }));
  const first = bytes.findIndex(b => b >= 128) + 1;
  const stream = extra => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.slice(0, first));
      controller.enqueue(bytes.slice(first));
      controller.enqueue(new Uint8Array(limit - bytes.length + extra).fill(32));
      controller.close();
    },
  }));
  const valid = await poll('si', null, now, async () => stream(0));
  assert.equal(valid.data.caption, '时间');
  assert.equal((await poll('si', null, now, async () => stream(1))).error, 'invalid');
});

test('stale fetch and stale publisher clocks expire independently, even after successful retries', async () => {
  const recent = await ok('si');
  for (const [age, published, expected] of [[0, 360, 'ok'], [0, 361, 'delayed'],
    [120, 120, 'ok'], [121, 121, 'unavailable'], [0, 1440, 'delayed'], [0, 1441, 'unavailable']]) {
    const row = { ...recent, time: now - published * minute, fetched: now - age * minute };
    const snapshot = assemble({ si: row }, now);
    assert.equal(snapshot.inputs.si.status, expected);
    assert.equal(snapshot.events.length, expected === 'unavailable' ? 0 : 1);
  }
});

test('single-source network outage retains fresh evidence, drops stale claims, and recovers independently', async t => {
  t.mock.method(console, 'warn', () => {});
  const failedRequest = async () => { throw Error('untrusted'); };
  const si = await ok('si');
  const ai = await ok('ai');
  const odds = await ok('odds');
  const outage = await poll('si', si, si.next, failedRequest);
  const delayed = assemble({ si: outage, ai, odds }, si.next);
  assert.equal(delayed.inputs.si.status, 'delayed');
  assert.equal(delayed.inputs.si.error, 'network');
  assert.deepEqual(delayed.events[0].sources, ['si', 'ai']);
  assert.equal(delayed.forecasts[0].p24, 15);
  const stale = assemble({ si: { ...outage, fetched: now - 121 * minute }, ai, odds }, si.next);
  assert.equal(stale.inputs.si.status, 'unavailable');
  assert.equal(stale.inputs.ai.status, 'ok');
  assert.deepEqual(stale.events[0].sources, ['ai']);
  assert.deepEqual(stale.forecasts, delayed.forecasts);
  const cold = await poll('si', undefined, now, failedRequest);
  const missing = assemble({ si: cold, ai, odds }, now);
  assert.equal(missing.inputs.si.status, 'unavailable');
  assert.equal(missing.inputs.si.fetchedAt, null);
  assert.deepEqual(missing.events, stale.events);
  assert.doesNotMatch(JSON.stringify(missing), /untrusted/);
  const recovered = await poll('si', outage, outage.next, async () => Response.json(payloads.si));
  assert.equal(assemble({ si: recovered }, outage.next).inputs.si.status, 'ok');
});

test('when a cadence publisher drops out, the other model retains its own window and scope', async () => {
  const odds = await ok('odds');
  const alternate = { provider: 'codex', asOf: stamp(-15), p24: 0.09, p48: 0.17 };
  const forecast = await poll('forecast', null, now, async () =>
    Response.json({ checkedAt: stamp(), forecasts: [alternate] }));
  const joint = assemble({ odds, forecast }, now).forecasts;
  assert.equal(joint.length, 1);
  assert.equal(joint[0].source, 'codex');
  assert.equal(joint[0].scope, 'full_or_banked');
  const fallback = assemble({ odds: { error: 'http_503' }, forecast }, now).forecasts;
  assert.equal(fallback.length, 1);
  assert.equal(fallback[0].source, 'ai');
  assert.equal(fallback[0].scope, 'full');
  assert.equal(fallback[0].asOf, alternate.asOf);
  assert.equal(fallback[0].p24, 9);
});

test('hostile Retry-After headers are clamped, ignored outside 429/503, and stale future next values recover', async () => {
  const first = await ok('si');
  // 31+ years in seconds and year 2099 HTTP-date must be clamped to MAX_RETRY_AFTER, not freeze the source.
  for (const status of [429, 503]) {
    for (const retry of ['999999999', 'Wed, 01 Jan 2099 00:00:00 GMT']) {
      const row = await poll('si', first, first.next, async () =>
        new Response(null, { status, headers: { 'Retry-After': retry } }));
      assert.equal(row.error, 'http_' + status);
      assert.equal(row.next, first.next + MAX_RETRY_AFTER);
    }
  }
  // Redirects and other non-retryable statuses must ignore Retry-After completely.
  for (const status of [302, 404, 500]) {
    const row = await poll('si', first, first.next, async () =>
      new Response(null, { status, headers: { 'Retry-After': '3600' } }));
    assert.equal(row.error, 'http_' + status);
    assert.equal(row.next, first.next + 5 * minute);
  }
  // A corrupted/clock-skewed stored next far beyond MAX_RETRY_AFTER does not permanently wedge polling.
  let calls = 0;
  const recovered = await poll('si', { ...first, next: now + 365 * 24 * 60 * minute }, now, async () => {
    calls++;
    return Response.json(payloads.si);
  });
  assert.equal(calls, 1);
  assert.equal(recovered.error, null);
});

test('oversized Content-Length cancels body, prototype keys are stripped, and malformed stored rows never crash assemble', async () => {
  let cancelled = false;
  const bigBody = new ReadableStream({
    cancel() { cancelled = true; },
  });
  const oversized = await poll('si', null, now, async () =>
    new Response(bigBody, { headers: { 'Content-Length': String(768 * 1024 + 10) } }));
  assert.equal(oversized.error, 'invalid');
  assert.equal(cancelled, true);

  // Prototype pollution keys are stripped from parsed JSON and stray keys on failed old rows are dropped.
  const rawJson = '{"__proto__":{"polluted":true},"constructor":{"bad":1},"meta":{"generated_at":"' + stamp() +
    '"},"data":[{"id":"codex","latest_reset":' + JSON.stringify(announcement) + '}]}';
  const clean = await poll('si', null, now, async () => new Response(rawJson, { headers: { 'Content-Type': 'application/json' } }));
  assert.equal(clean.error, null);
  assert.equal(Object.hasOwn(clean.data, '__proto__'), false);
  assert.equal(Object.hasOwn(clean.data, 'constructor'), false);
  assert.equal(({}).polluted, undefined);

  const failedWithStray = await poll('si', { secret: 'leak' }, now, async () => new Response(null, { status: 500 }));
  assert.deepEqual(failedWithStray, { error: 'http_500', next: now + 5 * minute });

  // assemble tolerates null/undefined rows and non-finite timestamps without throwing RangeError/TypeError.
  const snapshot = assemble({ si: null, ai: undefined, odds: { time: Infinity, fetched: NaN, next: 1e20 } }, now);
  assert.equal(snapshot.inputs.si.status, 'unavailable');
  assert.equal(snapshot.inputs.ai.status, 'unavailable');
  assert.equal(snapshot.inputs.odds.publishedAt, null);
  assert.equal(snapshot.inputs.odds.nextCheck, null);
});
