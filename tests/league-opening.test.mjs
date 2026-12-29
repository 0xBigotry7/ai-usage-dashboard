import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';

const saved = [{ date: '2026-01-01', source: 'codex', model: 'gpt-5.4', total: 500, cache: 50, output: 40, write: 0 }];
const fresh = [{ ...saved[0], total: 800 }];
const opening = { loading: true, rows: [], previewSources: ['codex', 'claude'] };
let instance = 0;

// Load the actual entry point once per frame. Only the renderer and the
// community client are stubs. A preview can finish in any order we choose.
async function openAtlas(t, native = false) {
  const messages = [], previews = [], frames = [], unexpected = [];
  const host = { postMessage(...args) { messages.push(args); } };
  const view = {
    mount(input) {
      frames.push(input);
      return (_, update) => { if (update) frames.push(update); };
    },
  };
  view.parent = native ? view : host;
  if (native) view.webkit = { messageHandlers: { atlas: host } };
  globalThis.window = view;
  globalThis.location = { origin: 'http://127.0.0.1:4317' };
  t.after(() => {
    delete globalThis.window;
    delete globalThis.location;
    assert.deepEqual(unexpected, []);
  });
  t.mock.method(globalThis, 'setTimeout', () => 1);
  t.mock.method(globalThis, 'clearTimeout', () => {});
  t.mock.method(globalThis, 'fetch', async (path, options) => {
    if (path === './catalog.json') return Response.json({});
    if (path === '../tokscale/status') return Response.json({ boards: [], busy: false });
    if (path !== '../preview') {
      unexpected.push(path);
      return Response.error();
    }
    const pending = Promise.withResolvers();
    previews.push({
      options,
      async reply(rows, status = 200, metadata = {}) {
        pending.resolve(Response.json({ rows, partial: true, ...metadata }, { status }));
        await settle();
      },
    });
    return pending.promise;
  });
  const url = new URL('../collector/league/atlas/start.mjs', import.meta.url);
  url.searchParams.set('frame', ++instance);
  const hooks = registerHooks({
    resolve(name, context, next) {
      if (context.parentURL === url.href && (name === './atlas.mjs' || name === './circles.mjs')) {
        const source = name === './atlas.mjs' ? 'export const mount = (...args) => window.mount(...args)' : 'export {}';
        return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) };
      }
      return next(name, context);
    },
  });
  try {
    await import(url.href);
  } finally {
    hooks.deregister();
  }
  await settle();
  assert.deepEqual(messages, native ? [['ready']] : [['league-ready', location.origin]]);
  assert.equal(frames.length, 0);
  assert.equal(previews.length, 0);
  return { receive: view.atlasReceive, previews, frames, current: () => frames.at(-1), messages };
}

test('BurnBoard shows saved counters provisionally and replaces them with the completed scan', async t => {
  const { receive, previews, current } = await openAtlas(t);
  receive({ ...opening, previewAll: true });
  assert.deepEqual(current().previewRows, []);
  receive({ ...opening, previewAll: true, theme: 'dark' });
  assert.equal(previews.length, 1);
  assert.deepEqual(previews[0].options, {
    method: 'POST', credentials: 'omit', redirect: 'error',
    headers: {
      'X-League-Local': 'scan', 'X-League-Retain': 'local',
      'X-League-Sources': 'codex,claude', 'X-League-History': 'all',
    },
  });
  await previews[0].reply(saved);
  assert.equal(current().theme, 'dark');
  assert.equal(current().previewSaved, true);
  assert.deepEqual(current().previewRows, saved);
  assert.deepEqual(current().rows, []);
  receive({ rows: fresh, loading: false, scanned: true, partial: false });
  assert.deepEqual(current().rows, fresh);
  assert.deepEqual(current().previewRows, []);
  assert.equal(current().previewSaved, false);
  assert.equal(current().partial, false);
});

test('No saved preview is requested for absent consent, empty selection, a share card or existing results', async t => {
  const { receive, previews, current, messages } = await openAtlas(t, true);
  receive({ native: true, opensReading: true, loading: true, rows: [] });
  current().readLogs();
  assert.deepEqual(messages, [['ready'], ['read']]);
  // The host sends no preview sources when retention is off. First results
  // from a running scan can still be shown, without labeling them saved.
  receive({ ...opening, previewSources: [], previewRows: fresh });
  assert.deepEqual(current().previewRows, fresh);
  assert.equal(current().previewSaved, false);
  receive({ ...opening, card: 'month' });
  receive({ ...opening, rows: fresh });
  receive({ ...opening, loading: false });
  assert.equal(previews.length, 0);
});

test('A delayed preview cannot redraw a finished scan or a later scan of the same sources', async t => {
  const { receive, previews, frames, current } = await openAtlas(t);
  receive(opening);
  assert.equal(previews[0].options.headers['X-League-History'], undefined);
  receive({ rows: fresh, loading: false });
  const count = frames.length;
  await previews[0].reply(saved);
  assert.equal(frames.length, count);
  assert.deepEqual(current().rows, fresh);
  receive(opening);
  receive({ ...opening, previewSources: [] });
  receive(opening);
  await previews[1].reply(saved);
  assert.deepEqual(current().previewRows, []);
  await previews[2].reply(fresh);
  assert.deepEqual(current().previewRows, fresh);
});

test('Changing the date range or source invalidates pending and already visible previews', async t => {
  const { receive, previews, current } = await openAtlas(t);
  receive(opening);
  receive({ ...opening, previewAll: true });
  await previews[1].reply(fresh);
  await previews[0].reply(saved);
  assert.deepEqual(current().previewRows, fresh);
  receive({ ...opening, previewSources: ['claude'] });
  assert.deepEqual(current().previewRows, []);
  assert.equal(current().previewSaved, false);
  assert.equal(previews[2].options.headers['X-League-Sources'], 'claude');
  receive({ ...opening, card: 'today' });
  await previews[2].reply(saved);
  assert.deepEqual(current().previewRows, []);
});

test('Unavailable or empty history leaves the first local scan results visible', async t => {
  const { receive, previews, current } = await openAtlas(t);
  for (const [rows, status] of [[saved, 403], [[], 200], [null, 200]]) {
    const before = previews.length;
    receive({ ...opening, previewRows: fresh });
    assert.equal(previews.length, before + 1);
    await previews.at(-1).reply(rows, status);
    assert.deepEqual(current().previewRows, fresh);
    assert.equal(current().previewSaved, false);
    receive({ loading: false, rows: [] });
  }
});

test('A fast source cannot flash over a pending whole report or remove its coverage warnings', async t => {
  const { receive, previews, current } = await openAtlas(t, true);
  receive(opening);
  receive({ ...opening, previewRows: fresh });
  assert.deepEqual(current().previewRows, []);
  const full = [...saved, { ...saved[0], source: 'claude' }];
  await previews[0].reply(full, 200, { savedPartial: true, retainedDates: ['2026-01-01'] });
  assert.deepEqual(current().previewRows, full);
  assert.deepEqual(current().previewDates, ['2026-01-01']);
  assert.equal(current().previewPartial, true);
  receive({ ...opening, previewRows: fresh });
  assert.deepEqual(current().previewRows, full);
  receive({ rows: fresh, loading: false });
  assert.deepEqual(current().previewDates, []);
  assert.equal(current().previewPartial, false);
  assert.deepEqual(current().rows, fresh);
});
