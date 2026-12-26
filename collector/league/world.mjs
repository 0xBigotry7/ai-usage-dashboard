// The Global board: this month's public rows of Tokscale, Viberank and clawdboard,
// joined on this computer. Like the Tokscale downloader it knows nothing of user
// reports, local scans or League credentials.
import { setTimeout as wait } from 'node:timers/promises';
import { periods } from './stats.mjs';

export const validName = name => typeof name === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(name);
export const validScore = n => Number.isSafeInteger(n) && n >= 0;
/** The sites beside Tokscale, which has a switch of its own. */
export const others = ['viberank', 'clawdboard'];

const maxResponseBytes = 4 * 1024 * 1024;
const stripProto = (key, value) => (key === '__proto__' || key === 'constructor' || key === 'prototype') ? undefined : value;

export async function readBoundedJson(res, maxBytes = maxResponseBytes) {
  if (res.body === undefined && typeof res.json === 'function') return res.json();
  const declared = Number(res.headers?.get?.('content-length'));
  if (!res.body || declared > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw Error('Response too large');
  }
  let text = '', size = 0;
  const decoder = new TextDecoder();
  try {
    for await (const chunk of res.body) {
      size += chunk.byteLength ?? chunk.length;
      if (size > maxBytes) throw Error('Response too large');
      text += decoder.decode(chunk, { stream: true });
    }
  } catch (error) {
    await res.body.cancel().catch(() => {});
    throw error;
  }
  return JSON.parse(text + decoder.decode(), stripProto);
}

async function read(url, signal, get) {
  const res = await get(url, {
    method:'GET', credentials:'omit', redirect:'error', referrerPolicy:'no-referrer',
    signal:AbortSignal.any([signal,AbortSignal.timeout(20000)]),
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw Error('HTTP ' + res.status);
  }
  return readBoundedJson(res);
}

// Takes one page of rows in the order the site gives them. A handle that this app
// cannot show or link to costs its own row, not the whole site.
function collect(rows, seen, kept, previous = Infinity) {
  for (const {name,score,hidden} of rows) {
    if (!validScore(score) || score > previous) throw Error('Invalid ranking');
    previous = score;
    if (!validName(name)) continue;
    if (seen.has(name.toLowerCase())) throw Error('Invalid ranking');
    seen.add(name.toLowerCase());
    if (!score || hidden) continue;
    kept.names.push(name);
    kept.scores.push(score);
  }
  return previous;
}

const pageSize = 200;
async function viberank(period, signal, {get,pause}) {
  const kept = {names:[],scores:[]}, seen = new Set();
  let total = 1, previous = Infinity;
  for (let offset = 0; offset < total; offset += pageSize) {
    if (offset) await pause(750,undefined,{signal});
    const page = await read('https://www.viberank.app/api/v2/board?window=month&cls=ranked&sort=tokens&limit='+pageSize+'&offset='+offset,signal,get);
    if (!page || typeof page !== 'object') throw Error('Inconsistent pages');
    if (!offset) total = page.total;
    if (page.window !== 'month' || page.cls !== 'ranked' || page.sort !== 'tokens' ||
        !validScore(total) || total > 20000 || page.total !== total ||
        !Array.isArray(page.rows) || page.rows.length !== Math.min(pageSize,total-offset))
      throw Error('Inconsistent pages');
    // The site answers from a cache, which may still hold the month before.
    if (typeof page.updatedAt !== 'string' || !Number.isFinite(Date.parse(page.updatedAt)) ||
        new Date(page.updatedAt).toISOString().slice(0,7) !== period) throw Error('Another month');
    previous = collect(page.rows.map((entry) => {
      if (!entry || typeof entry !== 'object' || typeof entry.underReview !== 'boolean') throw Error('Invalid ranking');
      return {name:entry.username,score:entry.tokens,hidden:entry.underReview};
    }),seen,kept,previous);
  }
  return {...kept,truncated:false};
}

const rowLimit = 50;
async function clawdboard(period, signal, {get,now}) {
  const page = await read('https://clawdboard.ai/api/leaderboard?period=this-month&sort=tokens&limit='+rowLimit,signal,get);
  if (!page || typeof page !== 'object' || page.period !== 'this-month' || page.sort !== 'tokens' || page.order !== 'desc' ||
      !Array.isArray(page.entries) || page.entries.length > rowLimit) throw Error('Unexpected answer');
  // The answer does not name its month, which is the database's, and its published
  // code sets no time zone. More active days than this UTC month has had, and one
  // for people whose day has begun already, can only be another month's.
  const days = new Date(now()).getUTCDate() + 1;
  if (page.entries.some((entry) => !entry || typeof entry !== 'object' || !validScore(entry.activeDays) || entry.activeDays > days)) throw Error('Another month');
  const kept = {names:[],scores:[]};
  collect(page.entries.map(({username,totalTokens}) => ({name:username,score:totalTokens})),new Set(),kept);
  // It gives 50 rows at most. If the last of them has tokens, there may be more.
  return {...kept,truncated:page.entries.length === rowLimit && page.entries.at(-1).totalTokens > 0};
}

const readers = {viberank,clawdboard};
/** This month's rows of one site, without empty rows and rows under review. */
export async function downloadSite(id, signal, { get = fetch, now = Date.now, pause = wait } = {}) {
  const period = periods(now())[1];
  const rows = await readers[id](period,signal,{get,now,pause});
  signal.throwIfAborted();
  if (periods(now())[1] !== period) throw Error('Period changed');
  return {period,...rows,fetched:now()};
}

const validRows = b => validScore(b?.fetched) && /^\d{4}-\d\d$/.test(b.period) && typeof b.truncated === 'boolean' &&
  Array.isArray(b.scores) && b.scores.length <= 20000 && b.scores.every((n,i) => validScore(n) && n > 0 && (!i || b.scores[i-1] >= n)) &&
  Array.isArray(b.names) && b.names.length === b.scores.length && b.names.every(validName);

const newSite = () => ({last:0,next:0,failed:false,board:null});
export const newWorld = decision => ({decision,me:null,sites:Object.fromEntries(others.map(id => [id,newSite()]))});
/** The saved part of the state. Whatever is damaged is left out and downloaded again. */
export function openWorld(saved) {
  const world = newWorld(['on','off'].includes(saved?.decision) ? saved.decision : 'undecided');
  if (world.decision !== 'on') return world;
  if (validName(saved.me)) world.me = saved.me;
  for (const id of others) {
    const site = saved.sites?.[id];
    if (site && validScore(site.last) && validScore(site.next) && (site.board === null || validRows(site.board)))
      world.sites[id] = {last:site.last,next:site.next,failed:site.failed === true,board:site.board};
  }
  return world;
}

/** One entry per handle, with its highest total and every site it is on. Totals are never added together. */
export function joinBoards(boards) {
  const people = new Map();
  for (const [id,board] of boards) {
    board?.names.forEach((name,i) => {
      const score = board.scores[i], key = name.toLowerCase();
      if (!score) return;
      const known = people.get(key);
      if (!known) people.set(key,{name,score,sources:[id]});
      else {
        known.sources.push(id);
        if (score > known.score) Object.assign(known,{name,score});
      }
    });
  }
  return [...people.values()].sort((a,b) => b.score-a.score || (a.name < b.name ? -1 : 1));
}

/** What the pages get: see "Global board" in docs/league.md. */
export function worldView(world, tokscale, period) {
  const on = world.decision === 'on';
  const boards = [['tokscale',tokscale.board],...others.map(id => {
    const {board} = world.sites[id];
    return [id,board?.period === period ? board : null];
  })];
  return {
    decision:world.decision, period, me:world.me,
    sources:boards.map(([id,board]) => ({
      id, count:on && board ? board.scores.filter(Boolean).length : 0, fetched:board?.fetched ?? null,
      failed:id === 'tokscale' ? tokscale.failed : world.sites[id].failed, truncated:board?.truncated ?? false,
    })),
    entries:on ? joinBoards(boards) : [],
  };
}
