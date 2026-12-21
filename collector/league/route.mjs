import { tokScale } from './tokscale.mjs';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import {
  readDesktopPreferences,
  sourceConfiguration,
} from '../desktop-preferences.mjs';
import { estimateClaudeSessionLogTokenEstimates } from '../claude-session-log.mjs';
import { estimateCodexSessionLogTokenEstimates } from '../session-log-estimate.mjs';
import { antigravity, kimi } from './local-logs.mjs';
import { sources, modelBucket, day, periods, merge } from './stats.mjs';

export async function scan(source, env, now = Date.now(), history = false) {
  const rows = new Map();
  const league = {
    since: history ? 0 : Date.parse(periods(now)[2] + '-01'),
    partial: false,
    add(session, ms, raw, total, cache, output, write) {
      const date = day(ms);
      const modelId = raw
        .toLowerCase()
        .replace(/-(?:20\d{6}|20\d\d-\d\d-\d\d)$/, '');
      const model = modelBucket(modelId);
      const key = createHash('sha256')
        .update([source, date, session].join('/'))
        .digest('hex')
        .slice(0, 32);
      const id = key + model;
      const row = rows.get(id) ?? {
        date,
        source,
        key,
        model,
        total: 0,
        cache: 0,
        output: 0,
        write: 0,
      };
      row.total += total;
      row.cache =
        cache === null || row.cache === null ? null : row.cache + cache;
      row.output =
        output === null || row.output === null ? null : row.output + output;
      row.write += write;
      rows.set(id, row);
    },
  };
  if (source === 'codex')
    await estimateCodexSessionLogTokenEstimates(env, now, null, league);
  else if (source === 'claude')
    await estimateClaudeSessionLogTokenEstimates(env, now, league);
  else if (source === 'kimi') await kimi(env, now, league);
  else if (source === 'antigravity') await antigravity(env, now, league);
  else throw Error('Unsupported source');
  for (const row of rows.values()) {
    if ((row.cache ?? 0) + (row.output ?? 0) + row.write > row.total) {
      row.cache = null;
      row.output = null;
      row.write = 0;
    }
  }
  return merge(
    [{ version: 1, rows: [...rows.values()], partial: league.partial }],
    now,
  );
}

const assets = new Map([
  ...['index.html','start.mjs','atlas.mjs','circles.mjs','atlas.css','qr.vendor','catalog.json','DATA-NOTICES.txt','QR-NOTICE.txt']
    .map(file=>['atlas/'+file,'atlas/'+file]),
  ['', 'index.html'],
  ['awards.mjs', 'awards.mjs'],
  ['install-qr.png','install-qr.png'],
  ['challenge.mjs','challenge.mjs'],
  ['tokscale-view.mjs', 'tokscale-view.mjs'],
  ['ui.mjs', 'ui.mjs'],
  ['stats.mjs', 'stats.mjs'],
  ['poster.mjs', 'poster.mjs'],
  ['style.css', 'style.css'],
]);
let busy = false;
export async function serveLeague(req, res, url) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-DNS-Prefetch-Control', 'off');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader(
    'Content-Security-Policy',
    url.pathname === '/league/atlas/index.html'
      ? "default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self' data:; connect-src 'self' https://league-api.sailinglabs.ai; frame-ancestors 'self'; base-uri 'none'; form-action 'none'"
      : "frame-src 'self'; default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self' blob: data:; connect-src 'self' https:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  );
  const fail = (status) => {
    res.writeHead(status);
    res.end();
  };
  if (url.pathname === '/league') {
    res.writeHead(302, { Location: '/league/' });
    res.end();
    return;
  }
  const path = url.pathname.slice(8);
  if (req.method === 'GET' && assets.has(path)) {
    const type =
      path === 'atlas/catalog.json' ? 'application/json' :
      path.endsWith('.txt') ? 'text/plain' :
      path === '' || path === 'atlas/index.html'
        ? 'text/html'
        : path.endsWith('.css')
          ? 'text/css'
          : 'text/javascript';
    const file = await readFile(new URL(assets.get(path), import.meta.url));
    res.writeHead(200, { 'Content-Type': path === 'install-qr.png' ? 'image/png' : type + '; charset=utf-8' });
    res.end(file);
    return;
  }
  const tok = /^tokscale\/(open|status|on|off|refresh)$/.exec(path);
  if (req.method !== 'POST' || (!tok && !Object.keys(sources).some(id => path === 'scan/' + id)))
    return fail(404);
  if (
    req.headers.origin !== url.origin ||
    req.headers['x-league-local'] !== 'scan' ||
    !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)
  )
    return fail(403);
  if (tok) {
    try {
      const state = await tokScale.command(tok[1]);
      res.writeHead(200, { 'Content-Type':'application/json' });
      res.end(JSON.stringify(state));
    } catch { fail(500); }
    return;
  }
  if (busy) return fail(429);
  busy = true;
  try {
    const source = path.split('/')[1];
    const settings = sourceConfiguration(
      source,
      await readDesktopPreferences(),
      process.env,
    );
    if (
      settings.mode === 'off' ||
      (process.env.USAGE_HUB_DISABLE_PROVIDERS || '')
        .split(',')
        .some((id) => id.trim().toLowerCase() === source)
    )
      return fail(403);
    const data = await scan(source, settings.env, Date.now(), req.headers['x-league-history'] === 'all');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
  } catch {
    fail(500);
  } finally {
    busy = false;
  }
}
