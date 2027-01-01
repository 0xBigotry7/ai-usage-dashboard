import { authenticateSession, fixedOrigin, handleAuthRequest } from './accounts.mjs';
import { circles, readJsonBody } from './circles.mjs';
import { notice, invitationPage } from './privacy.mjs';
import { handleSyncRequest } from './sync.mjs';
import { deleteOldReadings } from './sync-partitions.mjs';
// Optional standalone deployment, never bound to the private Dashboard database.
import { periods, tiers, day } from '../collector/league/stats.mjs';
const minimum = 20;
const validPeriod = (period, now) =>
  typeof period === 'string' && periods(now).includes(period);
export function validScore(s, now) {
  return (
    s &&
    Object.keys(s).sort().join(',') === 'period,thousands,tier' &&
    validPeriod(s.period, now) &&
    tiers.includes(s.tier) &&
    Number.isSafeInteger(s.thousands) &&
    s.thousands > 0 &&
    s.thousands <= 1e10
  );
}
export function cutoff(now) {
  return day(now - 62 * 86400000).slice(0, 7);
}
async function ownerOf(auth) {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(auth),
  );
  return Array.from(new Uint8Array(digest), (x) =>
    x.toString(16).padStart(2, '0'),
  ).join('');
}
// Publish coarse cumulative thresholds only. Each visible interval has >= 5
// submissions. The client never supplies its score for a read-only comparison.
const boundaries = Array.from({length:10}, (_,i) => [2,5,10].map(n => n*10**i)).flat();
export function distribution(size, groups) {
  const cuts = [];
  let below = 0, previous = 0;
  for (const { bucket, n } of groups) {
    below += n;
    if (below - previous >= 5 && size - below >= 5 && bucket < boundaries.length) {
      cuts.push({ lessThan: boundaries[bucket], below });
      previous = below;
    }
  }
  return cuts;
}
const bucketSQL = 'CASE ' + boundaries.map((n,i) =>
  'WHEN thousands < ' + n + ' THEN ' + i).join(' ') + ' ELSE ' + boundaries.length + ' END';
async function standings(db, period, tier, owner) {
  const scoped = tier !== 'Private';
  const where = 'period=?' + (scoped ? ' AND tier=?' : '');
  const args = scoped ? [period, tier] : [period];
  const sql = ' FROM standings WHERE ' + where;
  const [count, mine, histogram] = await db.batch([
    db.prepare('SELECT COUNT(*) AS n' + sql).bind(...args),
    db
      .prepare(
        'WITH scores AS (SELECT owner, thousands, RANK() OVER (ORDER BY thousands DESC) AS place, COUNT(*) OVER (PARTITION BY thousands) AS tied' +
          sql +
          ') SELECT thousands,place,tied FROM scores WHERE owner=?',
      )
      .bind(...args, owner),
    db
      .prepare(
        'SELECT ' + bucketSQL + ' AS bucket, COUNT(*) AS n' + sql +
          ' GROUP BY bucket ORDER BY bucket',
      )
      .bind(...args),
  ]);
  const size = count.results[0].n;
  if (size < minimum) return { limited: true, minimum };
  const own = mine.results[0];
  const personal = own
    ? { ...own, top: Math.ceil((100 * (own.place + own.tied - 1)) / size) }
    : null;
  return { size, personal, cuts: distribution(size, histogram.results) };
}
// One host or household holds a whole IPv6 /64, so the limit counts that and
// not each of its addresses. Normalizes case and leading zeros, and tolerates
// malformed addresses (e.g. >8 groups around "::") without throwing RangeError.
export function limitKey(address) {
  if (typeof address !== 'string') return 'unknown';
  const trimmed = address.trim().toLowerCase();
  if (!trimmed) return 'unknown';
  if (!trimmed.includes(':') || trimmed.includes('.')) return trimmed;
  const parts = trimmed.split('::');
  if (parts.length > 2) return trimmed;
  const head = parts[0] ? parts[0].split(':') : [];
  const tail = parts.length === 2 && parts[1] ? parts[1].split(':') : [];
  const validGroup = (group) => /^[0-9a-f]{1,4}$/.test(group);
  if (!head.every(validGroup) || !tail.every(validGroup)) return trimmed;
  const missing = parts.length === 2 ? 8 - head.length - tail.length : 0;
  if (
    (parts.length === 1 && head.length !== 8) ||
    (parts.length === 2 && missing < 1)
  ) {
    return trimmed;
  }
  const normalizeGroup = (group) => group.replace(/^0+(?=[0-9a-f])/, '');
  return [
    ...head.map(normalizeGroup),
    ...Array(missing).fill('0'),
    ...tail.map(normalizeGroup),
  ]
    .slice(0, 4)
    .join(':');
}

export function isAllowedLoopbackOrigin(origin) {
  const match = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})$/.exec(
    origin ?? '',
  );
  if (!match) return false;
  const port = Number(match[1]);
  return match[1] === String(port) && port >= 1 && port <= 65535;
}

class RateLimitExceeded extends Error {}

// Use fixed overflow keys so existing deployments need only their LIMIT
// binding, and sign-in keeps its strict limit next to it. No part of the
// Authorization header can create a new budget.
async function takeBudget(limit, key, slots = 1) {
  for (let i = 0; i < slots; i++) {
    if ((await limit.limit({ key: i === 0 ? key : `${key}/${i}` })).success) return;
  }
  throw new RateLimitExceeded();
}

// The first upload of a long history takes about 100 requests in a row. Two
// devices of an account can do that at once, and a shared network carries two
// such accounts.
const DEVICE_BUDGETS = 4;
const ACCOUNT_BUDGETS = 2 * DEVICE_BUDGETS;
const NETWORK_BUDGETS = 4 * DEVICE_BUDGETS;
// What an unknown session takes from its network in all, so that guessing one
// after another stays at 120 tries a minute. It is known only after the lookup,
// so 480 tries at once all get one. A session is 256 random bits.
const UNKNOWN_SESSION_COST = 4;

function syncAuthenticator(limit, network) {
  return async (req, db, now) => {
    const session = await authenticateSession(req, db, now, async (accountId, deviceId) => {
      await takeBudget(limit, `sync:device:${accountId}:${deviceId}`, DEVICE_BUDGETS);
      await takeBudget(limit, `sync:account:${accountId}`, ACCOUNT_BUDGETS);
    });
    if (!session) {
      for (let i = 1; i < UNKNOWN_SESSION_COST; i++) await takeBudget(limit, `sync:network:${network}`, NETWORK_BUDGETS);
      await takeBudget(limit, `sync:invalid:${network}`);
    }
    return session;
  };
}

const pages = { '/': notice, '/join': invitationPage };

// A page for people. With PAGES_ORIGIN every other host leads there, and the
// browser carries the invitation after # along. For an hour only, so that the
// move can be taken back.
function page(url, env) {
  const origin = fixedOrigin(env?.PAGES_ORIGIN);
  if (!origin || origin === url.origin) return pages[url.pathname]();
  return new Response(null, {
    status: 301,
    headers: {
      Location: origin + url.pathname + url.search,
      'Cache-Control': 'max-age=3600',
      'Referrer-Policy': 'no-referrer',
    },
  });
}

const leagueWorker = {
  async scheduled(_, env) {
    // Standings first: a database from before the circles has no league_results,
    // and its standings must expire all the same.
    await env.LEAGUE.prepare('DELETE FROM standings WHERE period < ?')
      .bind(cutoff(Date.now()))
      .run();
    await env.LEAGUE.prepare('DELETE FROM league_results WHERE updated < ?').bind(Date.now()-90*86400000).run();
    try {
      const now = Date.now();
      await env.LEAGUE.batch([
        env.LEAGUE.prepare('DELETE FROM sync_sessions WHERE expires_at <= ?').bind(now),
        env.LEAGUE.prepare('DELETE FROM sync_oauth_states WHERE expires_at <= ?').bind(now),
        env.LEAGUE.prepare('DELETE FROM sync_oauth_handoffs WHERE expires_at <= ?').bind(now),
      ]);
    } catch {
      // Optional cloud-sync migration may not be applied on legacy deployments.
    }
    try {
      const now = Date.now();
      await env.LEAGUE
        .prepare('DELETE FROM sync_email_otps WHERE expires_at <= ? AND window_started_at <= ?')
        .bind(now, now - 15 * 60_000)
        .run();
    } catch {
      // Optional email OTP table may not be applied on legacy deployments.
    }
    try {
      await deleteOldReadings(env.LEAGUE, Date.now());
    } catch {
      // Optional cloud-sync migration may not be applied on legacy deployments.
    }
  },
  async fetch(req, env) {
    const url = new URL(req.url);
    if (['GET', 'HEAD'].includes(req.method) && Object.hasOwn(pages, url.pathname)) return page(url, env);
    const origin = req.headers.get('Origin');
    const headers = {
      'Cache-Control': 'no-store',
      'Content-Type': 'application/json',
      Vary: 'Origin',
    };
    const reply = (payload, status = 200, more) =>
      new Response(JSON.stringify(payload), { status, headers: { ...headers, ...more } });
    const isAuth = url.pathname.startsWith('/v1/auth/');
    const isSync = url.pathname.startsWith('/v1/sync/');
    if (isAuth || isSync) {
      const isOAuthRedirect =
        req.method === 'GET' &&
        (url.pathname === '/v1/auth/github/start' ||
          url.pathname === '/v1/auth/github/callback' ||
          url.pathname === '/v1/auth/google/start' ||
          url.pathname === '/v1/auth/google/callback');
      if (!isOAuthRedirect) {
        if (origin) {
          if (!isAllowedLoopbackOrigin(origin)) return reply({ error: 'Origin not allowed' }, 403);
          headers['Access-Control-Allow-Origin'] = origin;
          headers['Access-Control-Allow-Headers'] = 'Content-Type, Authorization';
          headers['Access-Control-Allow-Methods'] = 'GET, POST, PUT, PATCH, DELETE, OPTIONS';
        } else {
          const site = String(req.headers.get('Sec-Fetch-Site') || '').toLowerCase();
          if (site === 'cross-site') return reply({ error: 'Origin not allowed' }, 403);
        }
        if (req.method === 'OPTIONS') {
          if (!isAllowedLoopbackOrigin(origin)) return reply({ error: 'Origin not allowed' }, 403);
          return new Response(null, { status: 204, headers: { ...headers, 'Access-Control-Max-Age': '86400' } });
        }
      }
      if (!env.LEAGUE || !env.LIMIT) return reply({ error: 'Service not configured' }, 503);
      const network = limitKey(req.headers.get('CF-Connecting-IP'));
      const now = Date.now();
      try {
        if (isAuth) {
          await takeBudget(env.LIMIT, network);
          return await handleAuthRequest({ req, url, env, db: env.LEAGUE, now, reply });
        }
        // Bound session lookups before touching D1. Successful syncs never
        // consume the IP budget used by sign-in and circle updates.
        await takeBudget(env.LIMIT, `sync:network:${network}`, NETWORK_BUDGETS);
        return await handleSyncRequest({
          req, url, db: env.LEAGUE, now, reply, authenticate: syncAuthenticator(env.LIMIT, network),
        });
      } catch (error) {
        if (error instanceof RateLimitExceeded) return reply({ error: 'Too many requests' }, 429, { 'Retry-After': '60' });
        if (String(error).includes('sync device revoked')) return reply({ error: 'Unauthorized' }, 401);
        if (String(error).includes('UNIQUE constraint')) return reply({ error: 'Handle or resource already in use' }, 409);
        if (error instanceof SyntaxError) return reply({ error: 'Invalid payload' }, 400);
        return reply({ error: 'Cloud sync unavailable' }, 503);
      }
    }
    if (!isAllowedLoopbackOrigin(origin))
      return reply({ error: 'Origin not allowed' }, 403);
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Access-Control-Allow-Headers'] = 'Content-Type, Authorization';
    headers['Access-Control-Allow-Methods'] = 'GET, PUT, DELETE, OPTIONS';
    // A day, so that a read with a key is not preceded by a preflight every time.
    if (req.method === 'OPTIONS')
      return new Response(null, { status: 204, headers: { ...headers, 'Access-Control-Max-Age': '86400' } });
    const circle = url.pathname.startsWith('/v1/circles/');
    if (!circle && url.pathname !== '/v1/league') return reply({ error: 'Not found' }, 404);
    if (!env.LEAGUE || !env.LIMIT) return reply({ error: 'Service not configured' }, 503);
    const { success } = await env.LIMIT.limit({
      key: limitKey(req.headers.get('CF-Connecting-IP') || 'unknown'),
    });
    if (!success) return reply({ error: 'Too many requests' }, 429, { 'Retry-After': '60' });
    const auth = req.headers.get('Authorization') || '';
    if (auth && !/^Bearer [a-f0-9]{64}$/.test(auth)) return reply({ error: 'Invalid key' }, 401);
    const owner = auth ? await ownerOf(auth) : '';
    const db = env.LEAGUE;
    const now = Date.now();
    try {
      if (circle) {
        try { return await circles({req,url,db,owner,hash:ownerOf,now,reply}); }
        catch (error) {
          if (String(error).includes('UNIQUE constraint')) return reply({error:'Alias or membership already in use'},409);
          if (error instanceof SyntaxError) return reply({error:'Invalid payload'},400);
          return reply({error:'Circle unavailable'},503);
        }
      }
      if (req.method === 'GET') {
        const period = url.searchParams.get('period');
        const tier = url.searchParams.get('tier');
        if (!validPeriod(period, now) || !tiers.includes(tier))
          return reply({ error: 'Invalid UTC period or budget group' }, 400);
        return reply(await standings(db, period, tier, owner));
      }
      if (!owner) return reply({ error: 'Key required' }, 401);
      if (req.method === 'DELETE') {
        await db
          .prepare('DELETE FROM standings WHERE owner=?')
          .bind(owner)
          .run();
        return reply({ deleted: true });
      }
      if (req.method !== 'PUT') return reply({ error: 'Method not allowed' }, 405, { Allow: 'GET, PUT, DELETE' });
      const parsed = await readJsonBody(req, 256);
      if (!parsed.ok) return reply({ error: 'Invalid payload' }, 400);
      const s = parsed.value;
      if (!validScore(s, now)) return reply({ error: 'Invalid score' }, 400);
      await db
        .prepare(
          'INSERT INTO standings(owner,period,thousands,tier) VALUES(?,?,?,?) ON CONFLICT(owner,period) DO UPDATE SET thousands=excluded.thousands,tier=excluded.tier',
        )
        .bind(owner, s.period, s.thousands, s.tier)
        .run();
      return reply({ accepted: true });
    } catch {
      return reply({ error: 'Standings unavailable' }, 503);
    }
  },
};

export default leagueWorker;
