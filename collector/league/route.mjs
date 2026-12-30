import { withLocalCodexProfiles } from '../codex-profiles.mjs';
import { networkPolicy } from '../network-policy.mjs';
import {
  allowsLogSource, canSaveReport, clearHistory, completeFrom, logReaderEnabled,
  previewHistory, reportRoots, retainHistory, saveReportPart,
} from './history.mjs';
import { unread } from './titles.mjs';
import { tokScale } from './tokscale.mjs';
import { validName } from './world.mjs';
import { dailySessionKey, readCombinedInput } from './combined.mjs';
import { readFile } from 'node:fs/promises';
import { STATUS_CODES } from 'node:http';
import {
  readDesktopPreferences,
  sourceConfiguration,
} from '../desktop-preferences.mjs';
import { estimateClaudeSessionLogTokenEstimates } from '../claude-session-log.mjs';
import { EXTRA_CLI_SOURCE_IDS, scanExtraCliLogs } from '../cli-log-parsers.mjs';
import { estimateCodexSessionLogTokenEstimates, recordTurnCheck } from '../session-log-estimate.mjs';
import { antigravity, kimi } from './local-logs.mjs';
import { discoverLogSources } from './discover.mjs';
import { zcode } from './zcode.mjs';
import { boardSources as sources, reportModel, day, periods, merge } from './stats.mjs';

export async function scan(source, env, now = Date.now(), history = false, {
  since = history ? 0 : Date.parse(periods(now)[2] + '-01'),
  calendar = day, onUsage,
  dashboardMonth = false, retainedBoard = false, only = null,
} = {}) {
  const rows = new Map();
  const league = {
    dashboardMonth, retainedBoard,
    // The local month and the UTC month can start on different dates.
    // One pass covers their union. Only the local range is priced below.
    since: onUsage ? Math.min(since, Date.parse(day(now).slice(0, 7) + '-01')) : since,
    partial: false,
    add(session, ms, raw, total, cache, output, write, reasoning, last, reset, utcKey) {
      if (ms > now) return;
      // The readers of cli-log-parsers.mjs describe each reply here.
      if (only && !only(last)) return;
      const model = reportModel(raw);
      onUsage?.(session, ms, model, total, utcKey);
      if (ms < since) return;
      const date = calendar(ms);
      const key = dailySessionKey(source, date, session, calendar === day ? utcKey : undefined);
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
      if (output !== null && Number.isSafeInteger(reasoning) && reasoning>=0 && reasoning<=output)
        row.reasoning=(row.reasoning??0)+reasoning;
      if (source === 'codex') row.check = recordTurnCheck(row.check, total, last, reset);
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
  else if (source === 'zcode') await zcode(env, now, league);
  else if (EXTRA_CLI_SOURCE_IDS.includes(source))
    await scanExtraCliLogs(source, env, now, league);
  else throw Error('Unsupported source');
  for (const row of rows.values()) {
    // Reasoning is a part of the output. Once one turn leaves its output out,
    // the row has no output to be a part of, and merge() refuses such a row,
    // which used to fail the whole scan.
    if (row.output === null) delete row.reasoning;
    if ((row.cache ?? 0) + (row.output ?? 0) + row.write > row.total) {
      row.cache = null;
      row.output = null;
      row.write = 0;
      delete row.reasoning;
    }
  }
  return merge(
    [{ version: 1, rows: [...rows.values()], partial: league.partial }],
    Date.parse(calendar(now)),
  );
}

const assets = new Map([
  ...['index.html','start.mjs','atlas.mjs','circles.mjs','circle-live.mjs','circle-background.mjs','circle-background.html','language.mjs','words.mjs','atlas.css','qr.vendor','catalog.json','DATA-NOTICES.txt','QR-NOTICE.txt']
    .map(file=>['atlas/'+file,'atlas/'+file]),
  ['', 'index.html'],
  ['awards.mjs', 'awards.mjs'],
  ['install-qr.png','install-qr.png'],
  ['medals.mjs','medals.mjs'],
  ['medals.json','medals.json'],
  ['medals.webp','medals.webp'],
  ['atlas/medal-geometry.mjs','atlas/medal-geometry.mjs'],
  ['atlas/medal-renderer.mjs','atlas/medal-renderer.mjs'],
  ['atlas/medal-viewer.mjs','atlas/medal-viewer.mjs'],
  ['challenge.mjs','challenge.mjs'],
  ['tokscale-view.mjs', 'tokscale-view.mjs'],
  ['world-view.mjs', 'world-view.mjs'],
  ['source-picker.mjs', 'source-picker.mjs'],
  ['ui.mjs', 'ui.mjs'],
  ['stats.mjs', 'stats.mjs'],
  ['pricing-core.mjs', 'pricing-core.mjs'],
  ['card.mjs', 'card.mjs'],
  ['titles.mjs', 'titles.mjs'],
  ['share.mjs', 'share.mjs'],
  ['style.css', 'style.css'],
]);
function selectionOf(header) {
  if (typeof header !== 'string' || header.length > 256) return;
  const ids = header.split(',').map(id => id.trim());
  if (ids.every(id => Object.hasOwn(sources, id))) return new Set(ids);
}

// One scan at a time: each writes the kept history. The others wait their turn.
let turn = Promise.resolve();
const viewedNames=new Set();
const viewedAvatars=new Set();
// Allow profile and avatar clicks across one complete board, including its
// first page. Only keep references returned by the public feed.
function rememberViewed(set, value) {
  if (!value) return;
  set.delete(value);
  if (set.size >= 20000) set.delete(set.values().next().value);
  set.add(value);
}
const githubAvatarId=url=>typeof url==='string'?(/^https:\/\/avatars\.githubusercontent\.com\/u\/(\d{1,16})(?:\?|$)/.exec(url)?.[1]??null):null;
// Tokscale's answers are another party's data. The page gets a field only in
// the type it draws: anything else is left out as null, which it shows as absent.
const count = (n) => (Number.isSafeInteger(n) && n >= 0 ? n : null);
const amount = (n) => (Number.isFinite(n) && n >= 0 ? n : null);
// Without the characters that show nothing or turn the reading order round,
// which would let a name read as another one.
const text = (s, limit) =>
  typeof s === 'string' ? s.replace(/[\p{Cc}\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, '').slice(0, limit) : null;
// A moment that has been: not before these tools existed, and not after now by
// more than a day, which allows for a clock that is set wrong.
const moment = (s, now) =>
  typeof s === 'string' && Date.parse(s) >= Date.UTC(2020) && Date.parse(s) <= now + 86400000 ? s : null;
const isoDay = (s) => (typeof s === 'string' && /^\d{4}-\d\d-\d\d$/.test(s) ? s : null);
const stripProto = (key, value) => (key === '__proto__' || key === 'constructor' || key === 'prototype') ? undefined : value;
async function readJsonBody(response, maxBytes) {
  if (response.body === undefined && typeof response.json === 'function') return response.json();
  const declared = Number(response.headers?.get?.('content-length'));
  if (!response.body || declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw Error('Oversized response');
  }
  let raw = '', size = 0;
  const decoder = new TextDecoder();
  try {
    for await (const chunk of response.body) {
      size += chunk.byteLength ?? chunk.length;
      if (size > maxBytes) throw Error('Oversized response');
      raw += decoder.decode(chunk, { stream: true });
    }
  } catch (error) {
    await response.body.cancel().catch(() => {});
    throw error;
  }
  return JSON.parse(raw + decoder.decode(), stripProto);
}
function cleanContribution(d) {
  if (!d || typeof d !== 'object' || !isoDay(d.date) || count(d.totals?.tokens) === null) return null;
  const totals = { tokens: d.totals.tokens };
  if (amount(d.totals.cost) !== null) totals.cost = d.totals.cost;
  if (count(d.totals.messages) !== null) totals.messages = d.totals.messages;
  const out = { date: d.date, totals };
  if (d.tokenBreakdown && typeof d.tokenBreakdown === 'object') {
    const b = {};
    for (const k of ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning']) {
      if (count(d.tokenBreakdown[k]) !== null) b[k] = d.tokenBreakdown[k];
    }
    if (Object.keys(b).length) out.tokenBreakdown = b;
  }
  if (Array.isArray(d.clients)) {
    out.clients = d.clients.slice(0, 50).filter((c) => c && typeof c === 'object').map((c) => {
      const client = { client: text(c.client, 80) ?? '' };
      if (count(c.messages) !== null) client.messages = c.messages;
      if (c.models && typeof c.models === 'object' && !Array.isArray(c.models)) {
        const models = {};
        for (const [k, m] of Object.entries(c.models).slice(0, 200)) {
          const name = text(k, 120);
          if (!name || !m || typeof m !== 'object' || count(m.tokens) === null) continue;
          const entry = { tokens: m.tokens };
          if (count(m.messages) !== null) entry.messages = m.messages;
          if (amount(m.cost) !== null) entry.cost = m.cost;
          for (const f of ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning']) {
            if (count(m[f]) !== null) entry[f] = m[f];
          }
          models[name] = entry;
        }
        if (Object.keys(models).length) client.models = models;
      }
      return client;
    });
  }
  return out;
}
// The handle in the body of `me`: null takes the mark away, undefined is no answer.
async function handle(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    size += buf.length;
    if (size > 1000) return undefined;
    chunks.push(buf);
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const keys = Object.keys(parsed);
    if (keys.length !== 1 || keys[0] !== 'name') return undefined;
    const { name } = parsed;
    return name === null || validName(name) ? name : undefined;
  } catch {
    return undefined;
  }
}
export async function serveLeague(req, res, url, { board = tokScale, get = fetch, overview, combined } = {}) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-DNS-Prefetch-Control', 'off');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  const envPort = Number(process.env.PORT);
  const framePorts = [...new Set([3000, Number.isInteger(envPort) && envPort >= 1 && envPort <= 65535 ? envPort : 3000])];
  const dashboards = framePorts.flatMap((port) => [`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
  const frameOrigins = dashboards.join(' ');
  const { feeds, cloud } = networkPolicy();
  if (url.pathname === '/league/network' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ feeds, cloud }));
    return;
  }
  const background = url.pathname === '/league/atlas/circle-background.html';
  const atlasPage = background || url.pathname === '/league/atlas/index.html';
  res.setHeader(
    'Content-Security-Policy',
    background
      ? `default-src 'none'; script-src 'self'; connect-src 'self'${cloud ? ' https://league-api.sailinglabs.ai' : ''}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`
      : atlasPage
      ? `default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self' data:; connect-src 'self'${feeds ? ' https://league-api.sailinglabs.ai' : ''}; frame-ancestors 'self' ${frameOrigins}; base-uri 'none'; form-action 'none'`
      : `frame-src 'self'; default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self' blob: data:; connect-src 'self'${feeds ? ' https:' : ''}; frame-ancestors 'self' ${frameOrigins}; base-uri 'none'; form-action 'none'`,
  );
  // The error is named as the collector's other routes name theirs: "not_found".
  const fail = (status, headers) => {
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    res.end(JSON.stringify({ error: STATUS_CODES[status].toLowerCase().replaceAll(' ', '_') }));
  };
  if (url.pathname === '/league') {
    res.writeHead(302, { Location: '/league/' });
    res.end();
    return;
  }
  const path = url.pathname.slice(8);
  if (assets.has(path)) {
    // HEAD is GET without the body, which Node leaves out by itself.
    if (!['GET', 'HEAD'].includes(req.method)) return fail(405, { Allow: 'GET, HEAD' });
    const type =
      path.endsWith('.json') ? 'application/json' :
      path.endsWith('.txt') ? 'text/plain' :
      path === '' || atlasPage
        ? 'text/html'
        : path.endsWith('.css')
          ? 'text/css'
          : 'text/javascript';
    const file = await readFile(new URL(assets.get(path), import.meta.url));
    const image = path.endsWith('.webp') ? 'image/webp' : path.endsWith('.png') ? 'image/png' : null;
    res.writeHead(200, { 'Content-Type': image ?? type + '; charset=utf-8' });
    res.end(req.method === 'HEAD' ? undefined : file);
    return;
  }
  const page = /^page\/(all|\d{4}-\d\d-\d\d_\d{4}-\d\d-\d\d)\/([1-9]\d{0,2})$/.exec(path);
  const avatar = /^avatar\/(\d{1,16})$/.exec(path);
  const profile = /^profile\/([a-zA-Z0-9_-]{1,100})$/.exec(path);
  const tok = /^tokscale\/(status|on|off|refresh|world-on|world-off|me)$/.exec(path);
  if (!tok && !page && !avatar && !profile && path !== 'overview' && path !== 'combined' && path !== 'discover' && path !== 'preview' && !Object.keys(sources).some(id => path === 'scan/' + id)) return fail(404);
  if (req.method !== 'POST') return fail(405, { Allow: 'POST' });
  // The dashboard's League switch is outside this page's origin, and stopping
  // the downloads is the one thing it may ask for.
  const fromDashboard = path === 'tokscale/off' && dashboards.includes(req.headers.origin);
  if (fromDashboard) {
    res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
    res.setHeader('Vary', 'Origin');
  }
  if (
    (req.headers.origin !== url.origin && !fromDashboard) ||
    req.headers['x-league-local'] !== 'scan' ||
    !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)
  )
    return fail(403);
  if (!feeds && (avatar || page || profile || (tok && !['status', 'off', 'world-off'].includes(tok[1])))) return fail(403);
  if (path === 'combined') {
    if (!cloud || !combined) return fail(403);
    const input = await readCombinedInput(req).catch(() => undefined);
    if (!input) return fail(400);
    const result = await combined(input);
    if (!networkPolicy().cloud) return fail(403);
    if (!result) {
      res.writeHead(204);
      return res.end();
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(result));
  }
  if (path === 'overview') {
    if (!cloud) return fail(403);
    // The collector supplies this snapshot. No user-provided or imported
    // rows from the display endpoint may enter live scores.
    const snapshot = await overview?.();
    if (!networkPolicy().cloud) return fail(403);
    if (!snapshot) {
      res.writeHead(204);
      return res.end();
    }
    const { date, today, month, partial, at } = snapshot;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ date, today, month, partial, at }));
  }
  if (path === 'discover') {
    try {
      const found = await discoverLogSources(process.env, await readDesktopPreferences());
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ sources: found }));
    } catch { fail(500); }
    return;
  }
  if (path === 'preview') {
    if (req.headers['x-league-retain'] !== 'local') return fail(403);
    const selected = selectionOf(req.headers['x-league-sources']);
    if (!selected) return fail(400);
    const preview = await previewHistory(selected, req.headers['x-league-history'] === 'all');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(preview));
    return;
  }
  if (avatar) {
    try {
      const state=await board.command('status');
      if (!state.enabled || (!viewedAvatars.has(avatar[1]) && !state.boards.some(b=>Object.values(b.avatars??{}).includes(avatar[1])))) return fail(403);
      const response=await get('https://avatars.githubusercontent.com/u/'+avatar[1]+'?s=80',{
        credentials:'omit',redirect:'error',referrerPolicy:'no-referrer',signal:AbortSignal.timeout(8000),
      });
      const type=response.headers.get('content-type');
      if(!response.ok||!response.body||!['image/png','image/jpeg','image/webp'].includes(type)){
        await response.body?.cancel().catch(()=>{});
        return fail(502);
      }
      const chunks=[];
      let size=0;
      for await(const chunk of response.body){
        size+=chunk.byteLength??chunk.length;
        if(size>300000){await response.body.cancel().catch(()=>{});return fail(502);}
        chunks.push(chunk);
      }
      res.writeHead(200,{'Content-Type':'application/json'});
      res.end(JSON.stringify('data:'+type+';base64,'+Buffer.concat(chunks).toString('base64')));
    } catch {fail(502);}
    return;
  }
  if (page) {
    try {
      if (!(await board.command('status')).enabled) return fail(403);
      const period=page[1]==='all'?'all':'custom';
      const params=new URLSearchParams({period,sortBy:'tokens',limit:'100',page:page[2]});
      if(period==='custom'){
        const [from,to]=page[1].split('_');
        params.set('from',from);
        params.set('to',to);
      }
      const upstream=await get('https://tokscale.ai/api/leaderboard?'+params,{
        redirect:'error',credentials:'omit',signal:AbortSignal.timeout(15000),
      });
      if(!upstream.ok){await upstream.body?.cancel().catch(()=>{});return fail(502);}
      const payload=await readJsonBody(upstream,2*1024*1024);
      if(!payload||typeof payload!=='object')return fail(502);
      const {users,pagination,period:actual,sortBy}=payload;
      if(actual!==period||sortBy!=='tokens'||!Array.isArray(users)||users.length>100)return fail(502);
      // The page counts and turns pages with these four.
      const {page:at,limit,totalUsers,totalPages}=pagination??{};
      if([at,limit,totalUsers,totalPages].some(n=>count(n)===null))return fail(502);
      const list=[];
      for(const u of users){
        if(!u||typeof u!=='object'||!validName(u.username)||count(u.totalTokens)===null)return fail(502);
        const avatarId=githubAvatarId(u.avatarUrl);
        list.push({username:u.username,totalTokens:u.totalTokens,...(avatarId ? {avatarId} : {}),
          ...(amount(u.totalCost)!==null ? {totalCost:u.totalCost} : {})});
      }
      if (!(await board.command('status')).enabled) return fail(403);
      for(const {username,avatarId} of list){
        rememberViewed(viewedNames, username);
        rememberViewed(viewedAvatars, avatarId);
      }
      res.writeHead(200, { 'Content-Type':'application/json' });
      res.end(JSON.stringify({users:list,pagination:{page:at,limit,totalUsers,totalPages},period,sortBy}));
    } catch {fail(502);}
    return;
  }
  if (profile) {
    try {
      const state = await board.command('status');
      if (!state.enabled || (!viewedNames.has(profile[1]) && !state.boards.some(b=>b.names.includes(profile[1])))) return fail(403);
      const [upstream, devicesResp] = await Promise.all([
        get('https://tokscale.ai/api/users/'+profile[1]+'?period=all', {
          redirect:'error', credentials:'omit', signal:AbortSignal.timeout(12000),
        }),
        get('https://tokscale.ai/api/users/'+profile[1]+'/devices', {
          redirect:'error', credentials:'omit', signal:AbortSignal.timeout(8000),
        }).catch(()=>null),
      ]);
      if (!upstream.ok) {
        await upstream.body?.cancel().catch(()=>{});
        await devicesResp?.body?.cancel().catch(()=>{});
        return fail(502);
      }
      const body = await readJsonBody(upstream, 5 * 1024 * 1024), now = Date.now();
      if (!body || typeof body !== 'object') {
        await devicesResp?.body?.cancel().catch(()=>{});
        return fail(502);
      }
      const {contributions,user,stats,updatedAt,dateRange,chartRange,clients,models,mcpServers,modelUsage}=body;
      if (!Array.isArray(contributions)) {
        await devicesResp?.body?.cancel().catch(()=>{});
        return fail(502);
      }
      const cleanContributions = contributions.slice(0, 5000).map(cleanContribution).filter(Boolean);
      const avatarId = githubAvatarId(user?.avatarUrl);
      rememberViewed(viewedAvatars, avatarId);
      let devices = [];
      if (devicesResp?.ok) {
        try {
          const devJson = await readJsonBody(devicesResp, 1024 * 1024);
          if (Array.isArray(devJson?.devices)) {
            devices = devJson.devices.slice(0, 50).map(d => ({
              displayName: text(d?.displayName, 80) ?? 'Unnamed device',
              customName: text(d?.customName, 80),
              lastSubmittedAt: moment(d?.lastSubmittedAt, now),
              totalTokens: Number.isSafeInteger(d?.totalTokens) && d.totalTokens >= 0 ? d.totalTokens : 0,
              totalCost: Number.isFinite(d?.totalCost) && d.totalCost >= 0 ? d.totalCost : null,
              activeDays: Number.isSafeInteger(d?.activeDays) && d.activeDays >= 0 ? d.activeDays : 0,
              firstDay: isoDay(d?.firstDay),
              lastDay: isoDay(d?.lastDay),
            }));
          }
        } catch { /* Optional devices list. */ }
      } else {
        await devicesResp?.body?.cancel().catch(()=>{});
      }
      const cleanStrings = (arr, limit) => Array.isArray(arr)
        ? arr.filter(x => typeof x === 'string' && x.length > 0).slice(0, limit).map(x => text(x, 120))
        : [];
      const cleanModelUsage = Array.isArray(modelUsage)
        ? modelUsage.slice(0, 200).filter(m => typeof m?.model === 'string' && Number.isSafeInteger(m?.tokens) && m.tokens >= 0).map(m => ({
            model: text(m.model, 120),
            tokens: m.tokens,
            cost: Number.isFinite(m.cost) && m.cost >= 0 ? m.cost : null,
            percentage: Number.isFinite(m.percentage) && m.percentage >= 0 && m.percentage <= 100 ? m.percentage : null,
          }))
        : [];
      const cleanRange = (r) => r && typeof r === 'object' ? { start: isoDay(r.start), end: isoDay(r.end) } : null;
      res.writeHead(200, { 'Content-Type':'application/json' });
      res.end(JSON.stringify({
        contributions: cleanContributions,
        updatedAt: moment(updatedAt, now),
        dateRange: cleanRange(dateRange),
        chartRange: cleanRange(chartRange),
        user: {
          username: text(user?.username, 100) ?? profile[1],
          displayName: text(user?.displayName, 80),
          avatarId,
          createdAt: moment(user?.createdAt, now),
          rank: count(user?.rank),
        },
        stats: {
          totalTokens: count(stats?.totalTokens),
          totalCost: amount(stats?.totalCost),
          inputTokens: count(stats?.inputTokens),
          outputTokens: count(stats?.outputTokens),
          cacheReadTokens: count(stats?.cacheReadTokens),
          cacheWriteTokens: count(stats?.cacheWriteTokens),
          reasoningTokens: count(stats?.reasoningTokens),
          activeDays: count(stats?.activeDays),
          sessionCount: count(stats?.sessionCount),
          submissionCount: count(stats?.submissionCount),
        },
        clients: cleanStrings(clients, 50),
        models: cleanStrings(models, 300),
        mcpServers: cleanStrings(mcpServers, 50),
        modelUsage: cleanModelUsage,
        devices,
      }));
    } catch { fail(502); }
    return;
  }
  if (tok) {
    try {
      const words = [tok[1]];
      if (tok[1] === 'me') {
        const name = await handle(req);
        if (name === undefined) return fail(400);
        words.push(name);
      }
      const state = await board.command(...words);
      if (tok[1] === 'off') {
        viewedNames.clear();
        viewedAvatars.clear();
      }
      res.writeHead(200, { 'Content-Type':'application/json' });
      res.end(JSON.stringify(state));
    } catch { fail(500); }
    return;
  }
  const before = turn;
  let done;
  turn = new Promise((resolve) => { done = resolve; });
  await before;
  try {
    const source = path.split('/')[1];
    const configSource = source === 'opencode' ? 'opencode-local' : source;
    let desktop = await readDesktopPreferences();
    if (source === 'codex') desktop = await withLocalCodexProfiles(desktop, process.env);
    const settings = sourceConfiguration(configSource, desktop, process.env);
    // Every account of the source on this machine has its own logs, and its
    // own saved history beside them.
    const retention = req.headers['x-league-retain'];
    if (retention === 'erase') {
      for (const env of reportRoots(configSource, settings, desktop, process.env)) await clearHistory(source, env);
      res.writeHead(204);
      res.end();
      return;
    }
    if (settings.mode === 'off' || !allowsLogSource(source, process.env) ||
        !logReaderEnabled(source, settings.env)) return fail(403);
    const now = Date.now(), all = req.headers['x-league-history'] === 'all';
    const retainedBoard = retention === 'local' && await canSaveReport(process.env);
    const reports = [];
    for (const env of reportRoots(configSource, settings, desktop, process.env)) {
      const current = await scan(source, env, now, all, { retainedBoard });
      reports.push(retainedBoard ? await retainHistory(source, env, current, now, all)
        : { ...current, completeSince: current.partial ? unread : completeFrom(source, now, all) });
    }
    const report = {
      ...merge(reports, now),
      retainedDates: [...new Set(reports.flatMap(part => part.retainedDates ?? []))].sort(),
      completeSince: reports.map(part => part.completeSince).sort().at(-1),
    };
    const batch = req.headers['x-league-batch'];
    const selected = selectionOf(req.headers['x-league-sources']);
    if (retainedBoard && selected?.has(source) && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(batch)) {
      // Each part must have the same profile scope as the Codex scan.
      if (source !== 'codex' && selected.has('codex')) desktop = await withLocalCodexProfiles(desktop, process.env);
      // Only collector output may be cached. A cache error must not turn
      // a successful reading into a source error.
      await saveReportPart({ selected, all, desktop, batch, source, report, now }).catch(() => {});
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(report));
  } catch {
    fail(500);
  } finally {
    done();
  }
}
