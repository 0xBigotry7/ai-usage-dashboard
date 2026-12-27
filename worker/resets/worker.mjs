import { DurableObject } from 'cloudflare:workers';
import { feeds, poll, assemble, minute, FETCH_MAX_AGE, DOCUMENT_MAX_AGE, DELAYED_AFTER } from './ingest.mjs';
import { publisherTime, SIGNAL_MAX_AGE } from './evidence.mjs';
import { MODEL_MAX_AGE } from './forecast.mjs';

const maxAge = 20 * minute;
const live = input => input?.status === 'ok' || input?.status === 'delayed';
function available(data, now) {
  const stamp = publisherTime(data?.generatedAt);
  return stamp <= now && now - stamp < maxAge && Object.values(data?.inputs ?? {}).some(live);
}

// A timer may cross a source, forecast or announcement boundary before the
// next poll. Edge copies and conditional responses share this exact cutoff.
function nextChange(data) {
  let until = Date.parse(data.generatedAt) + maxAge;
  function include(value, lifetime) {
    const time = Date.parse(value);
    if (Number.isFinite(time)) until = Math.min(until, time + lifetime);
  }
  for (const input of Object.values(data.inputs)) {
    if (!live(input)) continue;
    include(input.fetchedAt, FETCH_MAX_AGE + 1);
    include(input.publishedAt, (input.status === 'ok' ? DELAYED_AFTER : DOCUMENT_MAX_AGE) + 1);
  }
  for (const forecast of data.forecasts ?? []) include(forecast.asOf, MODEL_MAX_AGE + 1);
  for (const event of data.events ?? []) {
    include(event.announcedAt, 30 * 1440 * minute + 1);
    include(event.scheduledAt, 1440 * minute + 1);
    const hasOfficialForecast = (data.forecasts ?? []).some(
      f => f.provider === event.provider && f.basis === 'official_announcement',
    );
    if (event.signalScore == null && !hasOfficialForecast) continue;
    include(event.scheduledAt, 0);
    if (event.sources?.includes('si')) include(data.inputs?.si?.publishedAt, SIGNAL_MAX_AGE + 1);
    include(data.inputs?.odds?.publishedAt, SIGNAL_MAX_AGE + 1);
  }
  return until;
}

export class ResetArchive extends DurableObject {
  constructor(ctx,env) {
    super(ctx,env);
    this.db = ctx.storage;
  }

  async snapshot() {
    // Cold start and recovery only. No client request is passed to the poller.
    if (await this.db.getAlarm() == null) await this.db.setAlarm(Date.now()+500);
    const data = await this.db.get('snapshot');
    const now = Date.now();
    if (!available(data, now) || nextChange(data) > now) return data;
    // Re-project only the stored records. A read never contacts a publisher,
    // writes a replacement snapshot, or extends a stalled alarm's lifetime.
    const keys = Object.keys(feeds);
    const rows = await this.db.get(keys);
    const records = Object.fromEntries(keys.map(key => [key, rows.get(key)]));
    return { ...assemble(records, now), generatedAt: data.generatedAt };
  }

  async health() {
    const snapshot = await this.snapshot();
    return {generatedAt:snapshot?.generatedAt, inputs:snapshot?.inputs,
      nextPoll:await this.db.getAlarm(), state:await this.db.get('state')};
  }

  async alarm() {
    const now = Date.now();
    let armed = false;
    try {
      await this.db.setAlarm(now + 5*minute + 2000);
      armed = true;
      const keys = Object.keys(feeds);
      await this.db.put('state','fetching');
      const old = await this.db.get(keys);
      const rows = await Promise.all(keys.map(key => poll(key, old.get(key), now)));
      const records = Object.fromEntries(keys.map((key,i) => [key, rows[i]]));
      await this.db.put('state','normalizing');
      const result = assemble(records, Date.now());
      await this.db.put('state','storing');
      const changes = {snapshot:result, state:'ready'};
      for (const key of keys) if (records[key] !== old.get(key)) changes[key] = records[key];
      await this.db.put(changes);
    } catch (e) {
      console.warn('alarm', String(e).slice(0, 160));
      await this.db.put('state', 'error').catch(() => {});
      if (!armed || (await this.db.getAlarm().catch(() => null)) == null) {
        await this.db.setAlarm(Date.now() + 5*minute + 2000).catch(() => {});
      }
    }
  }
}

const path = '/v1/resets.json';
const home = 'AI Usage Dashboard · Public resets\nGET ' + path +
  '\nPublic announcements, independent observations and platform estimates only. No account data.\n' +
  'Data from SI Resets https://si-resets.com/ and AI Resets https://airesets.dev/forecast/ (CC BY 4.0 https://creativecommons.org/licenses/by/4.0/).\n' +
  'Codex timeline and cadence by codex-reset.com https://codex-reset.com/\n' +
  'Normalized, deduplicated, rounded. Antigravity is an empirical 90-day frequency. All times UTC.\n';
const unavailable = () => Response.json({error:'temporarily unavailable'}, {status:503,
  headers:{'Retry-After':'15','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Access-Control-Allow-Origin':'*'}});

async function readFeed(request, env, ctx, url) {
  const key = new Request(url.origin + path);
  const cache = globalThis.caches?.default;
  let response;
  try {
    response = await cache?.match(key);
  } catch { /* The archive still works without an edge cache. */ }
  const match = /^W\/"(\d+)-(\d+)"$/.exec(response?.headers.get('etag'));
  const now = Date.now();
  if (response?.status === 200 && match && Number(match[1]) <= now &&
      now - Number(match[1]) < maxAge && now < Number(match[2])) {
    const headers = new Headers(response.headers);
    const ttl = Math.min(60, Math.floor((Number(match[2]) - now) / 1000));
    headers.set('Cache-Control', 'public, max-age=' + ttl);
    response = new Response(response.body, {headers});
  } else {
    const data = await env.ARCHIVE.getByName('global').snapshot();
    const at = Date.now();
    if (!available(data, at)) return unavailable();
    const until = nextChange(data);
    // A transition can happen in transit between the object and the edge.
    if (until <= at) return unavailable();
    const ttl = Math.min(60, Math.floor((until - at) / 1000));
    response = Response.json(data,{headers:{
      'Cache-Control':'public, max-age=' + ttl,
      'ETag':'W/"' + Date.parse(data.generatedAt) + '-' + until + '"',
      'X-Content-Type-Options':'nosniff','Access-Control-Allow-Origin':'*',
    }});
    if (cache && ttl) {
      const copy = response.clone();
      ctx.waitUntil(Promise.resolve().then(() => cache.put(key, copy)).catch(() => {}));
    }
  }
  const tag = response.headers.get('etag');
  const inm = request.headers.get('if-none-match');
  const validators = tag && inm && inm.length <= 4096 ? inm.split(',').map(x => x.trim()) : [];
  if (validators.some(x => x === '*' || x === tag || x === tag.slice(2))) {
    response.body?.cancel().catch(() => {});
    return new Response(null, {status:304, headers:{
      ETag:tag, 'Cache-Control':response.headers.get('cache-control'),
      'X-Content-Type-Options':'nosniff', 'Access-Control-Allow-Origin':'*',
    }});
  }
  return response;
}

const resetService = {
  async fetch(request,env,ctx) {
    const url = new URL(request.url);
    if (!['GET','HEAD'].includes(request.method)) {
      return new Response(null,{status:405,headers:{Allow:'GET, HEAD','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}});
    }
    if (url.search || !['/',path,'/healthz'].includes(url.pathname)) {
      return new Response(null,{status:404,headers:{'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}});
    }
    let response;
    try {
      if (url.pathname === '/healthz') {
        const health = await env.ARCHIVE.getByName('global').health();
        response = Response.json(health,{status:available(health, Date.now()) ? 200 : 503,
          headers:{'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}});
      } else if (url.pathname === '/') {
        response = new Response(home,{headers:{'Content-Type':'text/plain; charset=utf-8','X-Content-Type-Options':'nosniff'}});
      } else {
        response = await readFeed(request, env, ctx, url);
      }
    } catch {
      response = unavailable();
    }
    if (request.method === 'HEAD') {
      response.body?.cancel().catch(() => {});
      return new Response(null, {status:response.status, headers:response.headers});
    }
    return response;
  }
};

export default resetService;
