import { clearHistory, completeFrom, retainHistory } from './history.mjs';
import { unread } from './titles.mjs';
import { tokScale } from './tokscale.mjs';
import { validName } from './world.mjs';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { STATUS_CODES } from 'node:http';
import {
  readDesktopPreferences,
  sourceConfiguration,
} from '../desktop-preferences.mjs';
import { accountEnvironment, accountSettings, extraAccounts } from '../accounts.mjs';
import { estimateClaudeSessionLogTokenEstimates } from '../claude-session-log.mjs';
import { estimateCodexSessionLogTokenEstimates, recordTurnCheck } from '../session-log-estimate.mjs';
import { antigravity, kimi } from './local-logs.mjs';
import { sources, modelBucket, day, periods, merge } from './stats.mjs';

export async function scan(source, env, now = Date.now(), history = false) {
  const rows = new Map();
  const league = {
    since: history ? 0 : Date.parse(periods(now)[2] + '-01'),
    partial: false,
    add(session, ms, raw, total, cache, output, write, reasoning, last, reset) {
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
      if (Number.isSafeInteger(reasoning) && reasoning>=0 && reasoning<=output)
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
    now,
  );
}

const assets = new Map([
  ...['index.html','start.mjs','atlas.mjs','circles.mjs','language.mjs','words.mjs','atlas.css','qr.vendor','catalog.json','DATA-NOTICES.txt','QR-NOTICE.txt']
    .map(file=>['atlas/'+file,'atlas/'+file]),
  ['', 'index.html'],
  ['awards.mjs', 'awards.mjs'],
  ['install-qr.png','install-qr.png'],
  ['challenge.mjs','challenge.mjs'],
  ['tokscale-view.mjs', 'tokscale-view.mjs'],
  ['world-view.mjs', 'world-view.mjs'],
  ['ui.mjs', 'ui.mjs'],
  ['stats.mjs', 'stats.mjs'],
  ['card.mjs', 'card.mjs'],
  ['titles.mjs', 'titles.mjs'],
  ['share.mjs', 'share.mjs'],
  ['style.css', 'style.css'],
]);
// One scan at a time: each writes the kept history. The others wait their turn.
let turn = Promise.resolve();
const viewedNames=new Set();
const viewedAvatars=new Set();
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
// The handle in the body of `me`: null takes the mark away, undefined is no answer.
async function handle(req) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 1000) return undefined;
  }
  try {
    const { name } = JSON.parse(body);
    return name === null || validName(name) ? name : undefined;
  } catch {
    return undefined;
  }
}
export async function serveLeague(req, res, url, { board = tokScale, get = fetch } = {}) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-DNS-Prefetch-Control', 'off');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  const framePorts = [...new Set([3000, Number(process.env.PORT) || 3000])];
  const dashboards = framePorts.flatMap((port) => [`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
  const frameOrigins = dashboards.join(' ');
  res.setHeader(
    'Content-Security-Policy',
    url.pathname === '/league/atlas/index.html'
      ? `default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self' data:; connect-src 'self' https://league-api.sailinglabs.ai; frame-ancestors 'self' ${frameOrigins}; base-uri 'none'; form-action 'none'`
      : `frame-src 'self'; default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self' blob: data:; connect-src 'self' https:; frame-ancestors 'self' ${frameOrigins}; base-uri 'none'; form-action 'none'`,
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
  const page = /^page\/(all|\d{4}-\d\d-\d\d_\d{4}-\d\d-\d\d)\/([1-9]\d{0,2})$/.exec(path);
  const avatar = /^avatar\/(\d{1,16})$/.exec(path);
  const profile = /^profile\/([a-zA-Z0-9_-]{1,100})$/.exec(path);
  const tok = /^tokscale\/(status|on|off|refresh|world-on|world-off|me)$/.exec(path);
  if (!tok && !page && !avatar && !profile && !Object.keys(sources).some(id => path === 'scan/' + id)) return fail(404);
  if (req.method !== 'POST') return fail(405, { Allow: 'POST' });
  // The dashboard's League switch is outside this page's origin, and stopping
  // the downloads is the one thing it may ask for.
  const fromDashboard = path === 'tokscale/off' && dashboards.includes(req.headers.origin);
  if (fromDashboard) res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
  if (
    (req.headers.origin !== url.origin && !fromDashboard) ||
    req.headers['x-league-local'] !== 'scan' ||
    !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)
  )
    return fail(403);
  if (avatar) {
    try {
      const state=await board.command('status');
      if (!state.enabled || (!viewedAvatars.has(avatar[1]) && !state.boards.some(b=>Object.values(b.avatars??{}).includes(avatar[1])))) return fail(403);
      const response=await get('https://avatars.githubusercontent.com/u/'+avatar[1]+'?s=80',{
        credentials:'omit',redirect:'error',referrerPolicy:'no-referrer',signal:AbortSignal.timeout(8000),
      });
      const type=response.headers.get('content-type');
      if(!response.ok||!['image/png','image/jpeg','image/webp'].includes(type))return fail(502);
      const chunks=[];
      let size=0;
      for await(const chunk of response.body){
        size+=chunk.length;
        if(size>300000)return fail(502);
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
      if(!upstream.ok)return fail(502);
      const {users,pagination,period:actual,sortBy}=await upstream.json();
      if(actual!==period||sortBy!=='tokens'||!Array.isArray(users)||users.length>100)return fail(502);
      // The page counts and turns pages with these four.
      const {page:at,limit,totalUsers,totalPages}=pagination??{};
      if([at,limit,totalUsers,totalPages].some(n=>count(n)===null))return fail(502);
      const list=users.map(({username,totalTokens,totalCost})=>({username,totalTokens,
        ...(Number.isFinite(totalCost) && totalCost >= 0 ? {totalCost} : {})}));
      for(const {username} of list){
        if(viewedNames.size>=1000)viewedNames.delete(viewedNames.values().next().value);
        viewedNames.add(username);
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
      if (!upstream.ok) return fail(502);
      const body = await upstream.json(), now = Date.now();
      const {contributions,user,stats,updatedAt,dateRange,chartRange,clients,models,mcpServers,modelUsage}=body;
      if (!Array.isArray(contributions)) return fail(502);
      const avatarId = githubAvatarId(user?.avatarUrl);
      if (avatarId) {
        if (viewedAvatars.size >= 1000) viewedAvatars.delete(viewedAvatars.values().next().value);
        viewedAvatars.add(avatarId);
      }
      let devices = [];
      if (devicesResp?.ok) {
        try {
          const devJson = await devicesResp.json();
          if (Array.isArray(devJson?.devices)) {
            devices = devJson.devices.slice(0, 50).map(d => ({
              displayName: text(d?.displayName, 80) ?? 'Unnamed device',
              customName: text(d?.customName, 80),
              lastSubmittedAt: moment(d?.lastSubmittedAt, now),
              totalTokens: Number.isSafeInteger(d?.totalTokens) && d.totalTokens >= 0 ? d.totalTokens : 0,
              totalCost: Number.isFinite(d?.totalCost) && d.totalCost >= 0 ? d.totalCost : null,
              activeDays: Number.isSafeInteger(d?.activeDays) && d.activeDays >= 0 ? d.activeDays : 0,
              firstDay: typeof d?.firstDay === 'string' ? d.firstDay : null,
              lastDay: typeof d?.lastDay === 'string' ? d.lastDay : null,
            }));
          }
        } catch { /* Optional devices list. */ }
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
      res.writeHead(200, { 'Content-Type':'application/json' });
      res.end(JSON.stringify({
        contributions,
        updatedAt: moment(updatedAt, now),
        dateRange: dateRange && typeof dateRange === 'object' ? { start: dateRange.start, end: dateRange.end } : null,
        chartRange: chartRange && typeof chartRange === 'object' ? { start: chartRange.start, end: chartRange.end } : null,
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
    const desktop = await readDesktopPreferences();
    const settings = sourceConfiguration(source, desktop, process.env);
    // Every account of the source on this machine has its own logs, and its
    // own saved history beside them.
    const accounts = [settings.env, ...extraAccounts(source, desktop).map((account) =>
      sourceConfiguration(source, accountSettings(source, account, desktop),
        accountEnvironment(source, process.env, account)).env)];
    const retention = req.headers['x-league-retain'];
    if (retention === 'erase') {
      for (const env of accounts) await clearHistory(source, env);
      res.writeHead(204);
      res.end();
      return;
    }
    if (
      settings.mode === 'off' ||
      (process.env.USAGE_HUB_DISABLE_PROVIDERS || '')
        .split(',')
        .some((id) => id.trim().toLowerCase() === source)
    )
      return fail(403);
    const now = Date.now(), all = req.headers['x-league-history'] === 'all';
    const reports = [];
    for (const env of accounts) {
      const current = await scan(source, env, now, all);
      reports.push(retention === 'local' ? await retainHistory(source, env, current, now, all)
        : { ...current, completeSince: current.partial ? unread : completeFrom(source, now, all) });
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ...merge(reports, now),
      retainedDates: [...new Set(reports.flatMap((report) => report.retainedDates ?? []))].sort(),
      // From this day on every account of the source was read in full.
      completeSince: reports.map((report) => report.completeSince).sort().at(-1),
    }));
  } catch {
    fail(500);
  } finally {
    done();
  }
}
