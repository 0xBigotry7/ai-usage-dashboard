import test from 'node:test';
import assert from 'node:assert/strict';
import { buildEvidence } from './evidence.mjs';

const now = Date.UTC(2025, 2, 1, 12);
const time = (offset = 0) => new Date(now + offset * 60000).toISOString();
const url = id => 'https://x.com/OpenAI/status/' + id;
const latest = { kind: 'reset', announced: true, verification: 'provisional',
  reset_type: 'full', announced_at: time(-30), source: { url: url(11) } };
const plan = { status: 'pending', reset_type: 'full', observed_at: time(-30),
  tweet_id: '11', tweet_url: url(11), scheduled_for: time(60) };
const report = { kind: 'hard-reset', provider: 'codex', publishedAt: time(-29),
  evidence: 'verified', sourceUrl: url(11) };
const observed = { id: '10', url: url(10), type: 'reset', group: 'reset', scope: 'global',
  source: 'operator-observed', announcement_state: 'announced', observation_result: 'reset_observed',
  preview: false, banked_grant: false, confirmed: true, announced_at: time(-40), observed_at: time(-30.5) };
const deadline = { kind: 'signal', signal_type: 'dated_commitment', at: time(-30), tweet_id: '11',
  url: url(11), window: { target_kind: 'deadline', target_at: time(60) } };
const si = { data: [{ id: 'codex', latest_reset: latest, scheduled_reset: plan }] };
const odds = { official_signal: deadline };
const timeline = { events: [observed] };
const freshSi = { ...si, meta: { generated_at: time(-1) } };
const signal = { ...deadline, score: { value: 93 } };
const alert = { id: '11', state: 'active', corrected: false };
const freshOdds = { updated_at: time(-2), official_signal: signal, latest_alert: alert, signal_score: 18 };

test('only the matching pending round gets its dated announcement score, including 0 and 100', () => {
  for (const value of [93, 0, 100]) {
    const odds = { ...freshOdds, official_signal: { ...signal, score: { value } } };
    const [next, previous] = buildEvidence({ si: freshSi, odds, timeline }, now);
    assert.equal(next.signalScore, value);
    assert.equal(next.scheduledAt, time(60));
    assert.equal(next.observedAt, null);
    assert.equal(next.provisional, true);
    assert.deepEqual(next.sources, ['si', 'codex']);
    assert.equal(Object.hasOwn(previous, 'signalScore'), false);
  }
});

test('a score requires both fresh publisher timestamps with a 30-minute inclusive limit', () => {
  const raw = { si: freshSi, odds: freshOdds };
  assert.equal(buildEvidence(raw, Date.parse(time(28)))[0].signalScore, 93);
  assert.equal(Object.hasOwn(buildEvidence(raw, Date.parse(time(28)) + 1)[0], 'signalScore'), false);
  for (const stamp of [undefined, null, 'invalid', time(-31), time(6)]) {
    for (const changed of [{ si: { ...freshSi, meta: { generated_at: stamp } } },
                           { odds: { ...freshOdds, updated_at: stamp } }]) {
      const [event] = buildEvidence({ ...raw, ...changed }, now);
      assert.equal(Object.hasOwn(event, 'signalScore'), false);
      assert.equal(event.scheduledAt, time(60));
    }
  }
});

test('omit scores for invalid, corrected, retracted or different announcements and deadlines', () => {
  const changes = [null, undefined, -1, 101, 92.5, '93', true, NaN].map(value => ({ score: { value } }));
  changes.push({ kind: 'other' }, { signal_type: 'hint' }, { corrected: true }, { retracted: true },
    { at: 'bad' }, { tweet_id: '12' }, { tweet_id: '12', url: url(12) },
    { window: { ...signal.window, target_kind: 'estimate' } },
    { window: { ...signal.window, target_at: time(61) } },
    { window: { ...signal.window, target_at: time(80) } });
  const variants = changes.map(change => ({ ...freshOdds, official_signal: { ...signal, ...change } }));
  for (const change of [{ corrected: true }, { state: 'retracted' }, { id: '12' }, { window: { target_at: time(80) } }]) {
    variants.push({ ...freshOdds, latest_alert: { ...alert, ...change } });
  }
  for (const odds of variants) {
    const [event] = buildEvidence({ si: freshSi, odds }, now);
    assert.equal(Object.hasOwn(event, 'signalScore'), false);
  }
});

test('scores require an SI full plan and disappear on conflict, observation or reaching the deadline', () => {
  const raw = { si: freshSi, odds: freshOdds };
  const fromPlan = scheduled_reset => ({ si: { ...freshSi, data: [{ id: 'codex', scheduled_reset }] } });
  const variants = [
    { si: { ...freshSi, data: [{ id: 'codex', latest_reset: latest }] } },
    fromPlan({ ...plan, reset_type: 'banked' }), fromPlan({ ...plan, status: 'cancelled' }),
    { ai: { items: [{ ...report, kind: 'boost' }] } },
    { timeline: { events: [{ ...observed, id: '11', url: url(11) }] } },
  ];
  for (const change of variants) {
    assert.ok(buildEvidence({ ...raw, ...change }, now).every(e => !Object.hasOwn(e, 'signalScore')));
  }
  for (const offset of [60, 61]) {
    const [event] = buildEvidence({
      si: { ...si, meta: { generated_at: time(offset) } },
      odds: { ...freshOdds, updated_at: time(offset) },
    }, Date.parse(time(offset)));
    assert.equal(Object.hasOwn(event, 'signalScore'), false);
  }
  const [aiOnly] = buildEvidence({ odds: freshOdds, ai: { items: [report] } }, now);
  assert.deepEqual(aiOnly.sources, ['ai']);
  assert.equal(aiOnly.scheduledAt, null);
  assert.equal(Object.hasOwn(aiOnly, 'signalScore'), false);
});

test('adjacent rounds stay separate, including after a pending deadline', () => {
  for (const offset of [0, 90]) {
    const [next, previous] = buildEvidence({ si, odds, timeline }, Date.parse(time(offset)));
    assert.deepEqual(next.sources, ['si', 'codex']);
    assert.equal(next.provisional, true);
    assert.equal(next.announcedAt, time(-30));
    assert.equal(next.scheduledAt, time(60));
    assert.equal(next.observedAt, null);
    assert.notEqual(next.id, previous.id);
    assert.equal(previous.observedAt, observed.observed_at);
    assert.deepEqual(previous.sources, ['codex']);
  }
});

test('a repeated source, retold announcement and shared deadline never establish observation', () => {
  const item = { ...report, sourceUrl: 'https://twitter.com/openai/status/11/?s=1#x' };
  const events = buildEvidence({ si, odds, ai: { items: [item, item], observations: [observed] } }, now);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].sources, ['si', 'ai', 'codex']);
  assert.equal(events[0].sourceUrl, url(11));
  assert.equal(events[0].observedAt, null);
  assert.equal(buildEvidence({ odds }, now).length, 0);
});

test('a positive operator observation only confirms its exact primary reference', () => {
  const event = { ...observed, id: '11', url: url(11), observed_at: time(-1) };
  const matches = buildEvidence({ si, timeline: { events: [event] } }, now);
  assert.equal(matches.length, 1);
  assert.equal(matches[0].observedAt, time(-1));
  assert.equal(matches[0].provisional, false);
});

test('unconfirmed, speculative, out-of-scope or malformed timeline entries do not count', () => {
  const variants = [{ confirmed: false }, { source: 'live' }, { preview: true }, { scope: 'some' },
    { banked_grant: true }, { reset_kind: 'partial' }, { observation_result: 'unknown' },
    { reset_verification_status: 'retracted' }, { announcement_state: 'none' }, { id: '12' },
    { observed_at: time(10) }, { observed_at: null }, { observed_at: time(-80) }];
  for (const change of variants) {
    assert.deepEqual(buildEvidence({ timeline: { events: [{ ...observed, ...change }] } }, now), []);
  }
});

test('disagreement on grant type or deadline flags a conflict and suppresses inferred timing', () => {
  const different = { ...deadline, window: { ...deadline.window, target_at: time(180) } };
  for (const raw of [{ si, ai: { items: [{ ...report, kind: 'boost' }] } },
                     { si, odds: { official_signal: different } }]) {
    const [event] = buildEvidence(raw, now);
    assert.equal(event.conflict, true);
    assert.equal(event.provisional, true);
    assert.equal(event.scheduledAt, null);
    assert.equal(event.observedAt, null);
  }
});

test('banked relief keeps expiry and merges alternate localizations of one official article', () => {
  const article = 'https://support.claude.com/en/articles/123-promotion';
  const grant = { ...latest, source: { url: article }, reset_type: 'banked', usable_until: time(-1) };
  const item = { ...report, provider: 'claude', kind: 'banked-reset', sourceUrl: article.replace('/en/', '/fr/') };
  const events = buildEvidence({ si: { data: [{ id: 'claude', latest_reset: grant }] }, ai: { items: [item] } }, now);
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, 'banked');
  assert.equal(events[0].expiresAt, time(-1));
  assert.equal(events[0].observedAt, null);
  assert.deepEqual(events[0].sources, ['si', 'ai']);
});

test('unverified or unrelated reports are omitted, boosts are not full resets', () => {
  const gemini = { ...report, provider: 'gemini', sourceUrl: 'https://x.com/GoogleAIDevs/status/55' };
  const ai = { items: [gemini, { ...report, evidence: 'unverified' }, { ...report, kind: 'unknown' },
    { ...report, kind: 'boost', provider: 'grok', sourceUrl: 'https://x.com/grok/status/44' }] };
  const data = [{ id: 'codex', latest_reset: { ...latest, announced: false } }];
  const events = buildEvidence({ si: { data }, ai }, now);
  assert.deepEqual(events.map(e => e.kind), ['boost']);
  assert.equal(buildEvidence({ ai: { items: [{ ...gemini, headline: 'Antigravity update' }] } }, now).length, 1);
});

test('ignore links with unsupported hosts, paths, author, credentials or protocol', () => {
  for (const sourceUrl of ['http://x.com/OpenAI/status/11', 'https://x.com.example.org/OpenAI/status/11',
    'https://a@x.com/OpenAI/status/11', 'https://x.com/grok/status/11', 'https://x.com/OpenAI/status/1/something',
    'https://support.claude.com/en/articles/1234', null, 'bogus']) {
    assert.deepEqual(buildEvidence({ ai: { items: [{ ...report, sourceUrl }] } }, now), []);
  }
});

test('drop malformed or expired data and bound history while preserving latest observed round', () => {
  const invalid = [time(-31 * 1440), time(60), '2025-02-30T00:00:00Z', 'bad', null, time().slice(0, 19)];
  const items = invalid.map(publishedAt => ({ ...report, publishedAt }));
  assert.deepEqual(buildEvidence({ ai: { items } }, now), []);
  const recent = Array.from({ length: 8 }, (_, n) =>
    ({ ...report, sourceUrl: url(100 + n), publishedAt: time(-n) }));
  const events = buildEvidence({ timeline, ai: { items: recent } }, now);
  assert.equal(events.length, 3);
  assert.equal(events[2].observedAt, observed.observed_at);
  assert.deepEqual(buildEvidence({ si: { data: [null] }, ai: {}, timeline: { events: null } }, now), []);
  assert.deepEqual(buildEvidence(undefined, now), []);
});

test('conflicting observation times on the same reference flag conflict and minute-precision stamps validate signalScore', () => {
  const obsA = { ...observed, id: '11', url: url(11), observed_at: time(-20) };
  const obsB = { ...observed, id: '11', url: url(11), observed_at: time(-1) };
  const [conflicted] = buildEvidence({ si: freshSi, timeline: { events: [obsA, obsB] } }, now);
  assert.equal(conflicted.conflict, true);
  assert.equal(conflicted.observedAt, null);
  assert.equal(conflicted.scheduledAt, null);
  assert.equal(Object.hasOwn(conflicted, 'signalScore'), false);

  const minuteSi = { ...freshSi, meta: { generated_at: '2025-03-01T11:59Z' } };
  const minuteOdds = { ...freshOdds, updated_at: '2025-03-01T11:58Z' };
  const [scored] = buildEvidence({ si: minuteSi, odds: minuteOdds }, now);
  assert.equal(scored.signalScore, 93);
});

test('official promise with explicit deadline text parses timezone-accurately and corroborates SI/AI', () => {
  const realNow = Date.parse('2026-12-27T09:08:00.000Z');
  const tweetUrl = 'https://x.com/thsottiaux/status/2136995950824673692';
  const summary = 'Plus reset got a bit stuck, but done now. Tomorrow there is another one to celebrate the holidays. Lands by 4pm PST. https://t.co/kNRVie2zPr';
  const realSi = {
    meta: { generated_at: '2026-12-27T09:07:41.456Z' },
    data: [{
      id: 'codex',
      latest_reset: {
        id: 'landed-codex-20261227T042500Z',
        kind: 'reset',
        reset_type: 'full',
        announced_at: '2026-12-27T04:25:00.000Z',
        text: summary,
        verification: 'provisional',
        announced: true,
        source: { url: tweetUrl },
      },
      scheduled_reset: null,
    }],
  };
  const realAi = {
    checkedAt: '2026-12-27T08:17:09.484Z',
    items: [{
      kind: 'hard-reset',
      provider: 'codex',
      evidence: 'verified',
      sourceUrl: tweetUrl,
      publishedAt: '2026-12-27T01:21:52.000Z',
    }],
  };
  const realOdds = {
    updated_at: '2026-12-27T09:06:48.501Z',
    official_signal: {
      tweet_id: '2136995950824673692',
      summary,
      at: '2026-12-27T01:21:52.000Z',
      url: tweetUrl,
      kind: 'signal',
      score: { band: 'promise', value: 83 },
      signal_type: 'promise',
      window: null,
    },
    latest_alert: {
      id: '2136995950824673692',
      state: 'active',
      corrected: false,
      window: null,
    },
    reset_outlook: {
      mode: 'announced',
      display_signal: { tweet_id: '2136995950824673692', reset_type: 'global' },
    },
  };
  // Announced Dec 26 17:21 PST -> "Tomorrow ... Lands by 4pm PST" = Dec 27 16:00 PST = Dec 28 00:00 UTC
  const [event] = buildEvidence({ si: realSi, ai: realAi, odds: realOdds }, realNow);
  assert.equal(event.id, 'codex:x:2136995950824673692');
  assert.equal(event.scheduledAt, '2026-12-28T00:00:00.000Z');
  assert.equal(event.signalScore, 83);
  assert.equal(event.provisional, true);
  assert.deepEqual(event.sources, ['si', 'ai', 'codex']);

  // Also works standalone (first-mover) before SI/AI ingest the tweet when display_signal is global & score >= 80.
  const [standalone] = buildEvidence({ odds: realOdds }, realNow);
  assert.equal(standalone.id, 'codex:x:2136995950824673692');
  assert.equal(standalone.scheduledAt, '2026-12-28T00:00:00.000Z');
  assert.equal(standalone.signalScore, 83);
  assert.deepEqual(standalone.sources, ['codex']);
});
