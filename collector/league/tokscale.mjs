// The downloader has no dependency on user reports, local scans or League credentials.
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { periods } from './stats.mjs';
import { downloadSite, newWorld, openWorld, others, readBoundedJson, validName, validScore, worldView } from './world.mjs';

const pageSize = 100;
const day = 86400000;
const kinds = ['custom', 'month', 'last-month'];
function validBoard(b) {
  return b && typeof b.period === 'string' && validScore(b.fetched) && Array.isArray(b.scores) &&
    b.scores.length <= 20000 && b.scores.every((n,i) => validScore(n) && (!i || b.scores[i-1] >= n)) &&
    Array.isArray(b.names) && [b.scores.length,Math.min(b.scores.length,10)].includes(b.names.length) && b.names.every(validName);
}

export async function downloadBoard(slot, signal, { get = fetch, now = Date.now, pause = wait } = {}) {
  const period = periods(now())[slot];
  const kind = kinds[slot];
  const scores = [], names = [], costs = Object.create(null), avatars = Object.create(null), seen = new Set();
  let pages = 1, count;
  for (let page = 1; page <= pages; page++) {
    signal.throwIfAborted();
    const params = new URLSearchParams({ period: kind });
    if (slot === 0) {
      params.set('from',period);
      params.set('to',period);
    }
    params.set('sortBy','tokens');
    params.set('page',String(page));
    params.set('limit',String(pageSize));
    const res = await get('https://tokscale.ai/api/leaderboard?' + params, {
      method:'GET', credentials:'omit', redirect:'error', referrerPolicy:'no-referrer',
      signal:AbortSignal.any([signal,AbortSignal.timeout(20000)]),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw Error('HTTP ' + res.status);
    }
    const batch = await readBoundedJson(res);
    const info = batch?.pagination;
    if (!batch || typeof batch !== 'object' || !info || typeof info !== 'object') throw Error('Inconsistent pages');
    if (page === 1) {
      count = info.totalUsers;
      pages = info.totalPages;
    }
    if (batch.period !== kind || batch.sortBy !== 'tokens' || info.page !== page ||
        info.limit !== pageSize || !validScore(count) || count > 20000 ||
        info.totalUsers !== count || info.totalPages !== pages || pages !== Math.ceil(count/pageSize) ||
        !Array.isArray(batch.users) || batch.users.length !== Math.min(pageSize,count-scores.length))
      throw Error('Inconsistent pages');
    for (const user of batch.users) {
      if (!user || typeof user !== 'object') throw Error('Invalid ranking');
      const {username,totalTokens,avatarUrl,totalCost} = user;
      if (!validName(username) || seen.has(username.toLowerCase()) || !validScore(totalTokens) ||
          totalTokens > (scores.at(-1) ?? Infinity)) throw Error('Invalid ranking');
      seen.add(username.toLowerCase());
      names.push(username);
      const id = /^https:\/\/avatars\.githubusercontent\.com\/u\/(\d{1,16})(?:\?|$)/.exec(avatarUrl)?.[1];
      if (id) avatars[username]=id;
      if (Number.isFinite(totalCost) && totalCost >= 0) costs[username]=totalCost;
      scores.push(totalTokens);
    }
    if (page < pages) await pause(750,undefined,{signal});
  }
  signal.throwIfAborted();
  if (periods(now())[slot] !== period) throw Error('Period changed');
  return {period, scores, names, avatars, costs, fetched:now()};
}

export function createTokscale(options = {}) {
  const { dir = join(homedir(),'.usage-hub'), now = Date.now, pause = wait } = options;
  const file = join(dir,'league-tokscale.json');
  let state = { enabled:false, boards:[], next:0, last:0, failed:false, world:newWorld('undecided') };
  // Nobody has said yes or no yet. The pages ask, and nothing is downloaded until then.
  let undecided = false;
  // The downloads of the Global board's other sites, each on its own.
  const running = new Map();
  let controller, timer, pending = Promise.resolve();
  function serial(action) {
    const current = pending.then(action);
    pending = current.catch(() => {});
    return current;
  }
  const ready = serial(async () => {
    try {
      const stored = JSON.parse(await readFile(file,'utf8'));
      if (stored.enabled === true && validScore(stored.next) && validScore(stored.last) && Array.isArray(stored.boards))
        state = { enabled:true, next:stored.next, last:stored.last, failed:stored.failed === true,
          boards:stored.boards.filter(b => validBoard(b) && periods(now()).includes(b.period)), world:openWorld(stored.world) };
      else if (stored.world?.decision === 'off') state = { ...state, world:newWorld('off') };
    } catch (error) {
      // Never override a saved pause or an unreadable preference.
      undecided = error.code === 'ENOENT';
    }
  });
  async function persist(next) {
    await mkdir(dir,{recursive:true,mode:0o700});
    const tmp = file + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(tmp, JSON.stringify(next), {mode:0o600, flag:'wx', flush:true});
      await rename(tmp,file);
      state = next;
    } finally {
      await unlink(tmp).catch(() => {});
    }
  }
  function view() {
    const active = periods(now()), boards = state.boards.filter(b => active.includes(b.period));
    const month = boards.find(b => b.period === active[1]);
    return { ...state, undecided, busy:!!controller || running.size > 0, boards,
      world:worldView(state.world,{
        // A copy saved by an early version holds ten names only, which is not a board to join.
        board:month && month.names.length === month.scores.length ? month : null,
        failed:state.failed && !(month?.fetched >= state.last),
      },active[1]) };
  }
  function start(force) {
    if (!state.enabled || controller || (!force && now() < state.next)) return;
    const run = new AbortController();
    controller = run;
    const signal = run.signal;
    const anchor = now();
    const active = periods(anchor);
    state.last = anchor;
    state.failed = false;
    const boards = new Map(state.boards.map(b => [b.period,b]));
    const updates = new Set();
    (async () => {
      for (let pass=0; pass<2; pass++) {
        if (pass) await pause(12000,undefined,{signal});
        for (const slot of [0,1,2]) {
          signal.throwIfAborted();
          if (updates.has(slot)) continue;
          try {
            const board = await downloadBoard(slot,signal,options);
            if (board.period !== active[slot]) return;
            boards.set(board.period,board);
            updates.add(slot);
          } catch (error) {
            if (signal.aborted || /^HTTP 4/.test(error.message)) return;
          }
        }
        if (updates.size === 3) break;
      }
    })().catch(() => {}).finally(() => serial(async () => {
      if (run !== controller) return;
      controller = undefined;
      const failed = updates.size !== 3;
      const next = { ...state,failed,last:anchor,next:anchor+(failed?3600000:day),
        boards:active.flatMap(key => boards.has(key) ? [boards.get(key)] : []) };
      try { await persist(next); } catch { state = {...next,failed:true}; }
    }));
  }
  const withSite = (id,changes) => ({ ...state, world:{ ...state.world,
    sites:{ ...state.world.sites, [id]:{ ...state.world.sites[id], ...changes } } } });
  function startSites(force) {
    if (!state.enabled || state.world.decision !== 'on') return;
    for (const id of others) {
      const site = state.world.sites[id], anchor = now();
      if (running.has(id) || (force ? site.last && anchor-site.last < 120000 : anchor < site.next)) continue;
      const run = new AbortController();
      running.set(id,run);
      state = withSite(id,{ last:anchor, failed:false });
      let board, refused = false;
      (async () => {
        for (let pass=0; pass<2 && !board && !refused; pass++) {
          if (pass) await pause(12000,undefined,{signal:run.signal});
          try { board = await downloadSite(id,run.signal,options); }
          catch (error) { refused = run.signal.aborted || /^HTTP 4/.test(error.message); }
        }
      })().catch(() => {}).finally(() => serial(async () => {
        if (running.get(id) !== run) return;
        running.delete(id);
        // The last good copy stays for its own month. A site that says no is asked again
        // the next day, one that is out of order in an hour.
        const saved = state.world.sites[id].board, kept = saved?.period === periods(now())[1] ? saved : null;
        const next = withSite(id,{ failed:!board, next:anchor+(board || refused?day:3600000), board:board ?? kept });
        try { await persist(next); } catch { state = next; }
      }));
    }
  }
  function stopSites() {
    for (const run of running.values()) run.abort();
    running.clear();
  }
  async function command(action, name) {
    await ready;
    return serial(async () => {
      if (action === 'off') {
        undecided = false;
        controller?.abort();
        controller = undefined;
        stopSites();
        state = { enabled:false,boards:[],next:0,last:0,failed:false,world:newWorld('off') };
        await persist(state);
      } else if (action === 'on' && !state.enabled) {
        await persist({...state,enabled:true});
        undecided = false;
        start(true);
      } else if (action === 'refresh') {
        if (now()-state.last >= 120000) start(true);
        startSites(true);
      } else if (action === 'tick') {
        start(false);
        startSites(false);
      // The Global board stands on Tokscale's yes, and asks for one of its own.
      } else if (action === 'world-on' && state.enabled && state.world.decision !== 'on') {
        await persist({...state,world:newWorld('on')});
        startSites(true);
      } else if (action === 'world-off') {
        stopSites();
        state = {...state,world:newWorld('off')};
        await persist(state);
      } else if (action === 'me') {
        if (name !== null && !validName(name)) throw Error('Invalid handle');
        if (state.world.decision === 'on') await persist({...state,world:{...state.world,me:name}});
      }
      return view();
    });
  }
  return {
    command,
    start() {
      if (timer) return;
      const check = () => void command('tick').catch(() => {});
      check();
      timer = setInterval(check,60000);
      timer.unref();
    },
    stop() { clearInterval(timer); timer = undefined; controller?.abort(); controller = undefined; stopSites(); },
  };
}
export const tokScale = createTokscale();
