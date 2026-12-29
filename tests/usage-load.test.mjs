import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { setImmediate as settle } from "node:timers/promises";
import test from "node:test";
import {
  LOCAL_COLLECTOR,
  describeLoadFailure,
  getLocalCollectorPort,
  getLocalCollectorUrl,
  isSignedOut,
  mergeHistory,
  parseCollectorPort,
  requestHistory,
  requestUsage,
  stopLeagueDownloads,
} from "../lib/usage-load.ts";

// Resolve the hooks' extensionless imports as the bundler does. These tests
// exercise the real fetches, timers, events and callbacks without a browser,
// account or port.
const resolveHook = registerHooks({
  resolve(name, context, next) {
    if (name === "react") {
      return {
        shortCircuit: true,
        url: "data:text/javascript," + encodeURIComponent(
          ["useState", "useCallback", "useRef", "useEffect", "useMemo", "useSyncExternalStore"]
            .map(hook => `export const ${hook} = (...args) => globalThis.usageTestHooks.${hook}(...args);`).join("\n"),
        ),
      };
    }
    if (name.startsWith(".") && !/\.[cm]?[jt]sx?$/.test(name)) {
      return next(name + ".ts", context);
    }
    return next(name, context);
  },
});
const { useUsageData } = await import("../app/hooks/use-usage-data.ts");
const { usePreferences, parseStoredPreferences, WARNING_LEVELS } = await import("../app/hooks/use-preferences.ts");
const { useDashboardShortcuts } = await import("../app/hooks/use-dashboard-shortcuts.ts");
const { useWakeLock } = await import("../app/hooks/use-wake-lock.ts");
const { useDashboardModel } = await import("../app/hooks/use-dashboard-model.ts");
resolveHook.deregister();

// Advance the hook one render at a time. Keep the state and refs between
// renders and run the same cleanup a changed effect or unmount would run.
function page(t, { hosted = false } = {}) {
  let now = Date.parse("2040-01-01T12:00:00Z");
  t.mock.method(Date, "now", () => now);
  const requests = [];
  t.mock.method(globalThis, "fetch", (url, options) => {
    const pending = Promise.withResolvers();
    const { pathname, searchParams } = new URL(url, "https://dashboard.invalid");
    const request = {
      pathname, searchParams, ...options,
      // Even an aborted request can finish decoding a queued body.
      reply(body, status = 200) { pending.resolve(Response.json(body, { status })); },
    };
    requests.push(request);
    return pending.promise;
  });
  const timers = new Map();
  const docEvents = new EventTarget();
  const winEvents = new EventTarget();
  globalThis.document = Object.assign(docEvents, { hidden: false, visibilityState: "visible" });
  globalThis.window = Object.assign(winEvents, {
    location: { hostname: hosted ? "dashboard.invalid" : "localhost" },
    setTimeout(fn, delay) { timers.set(fn, now + delay); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
    setInterval() {}, clearInterval() {},
  });
  const slots = [];
  let index;
  const changed = (a, b) => !a || b.some((value, i) => a[i] !== value);
  globalThis.usageTestHooks = {
    useState(initial) {
      const i = index++;
      slots[i] ??= { value: typeof initial === "function" ? initial() : initial };
      return [slots[i].value, value => {
        slots[i].value = typeof value === "function" ? value(slots[i].value) : value;
      }];
    },
    useRef(current) { return slots[index++] ??= { current }; },
    useCallback(fn, deps) {
      const i = index++;
      if (changed(slots[i]?.deps, deps)) slots[i] = { fn, deps };
      return slots[i].fn;
    },
    useEffect(fn, deps) {
      const i = index++;
      if (changed(slots[i]?.deps, deps)) {
        slots[i]?.cleanup?.();
        slots[i] = { deps, cleanup: fn() };
      }
    },
  };
  function Render() { index = 0; return useUsageData(); }
  const unmount = () => { for (const slot of slots.splice(0)) slot.cleanup?.(); };
  t.after(() => {
    unmount();
    delete globalThis.window;
    delete globalThis.document;
    delete globalThis.usageTestHooks;
  });
  function take(path) {
    const i = requests.findIndex(request => request.pathname === "/api/" + path);
    assert.notEqual(i, -1, `missing ${path} request`);
    return requests.splice(i, 1)[0];
  }
  function advance(ms) {
    now += ms;
    for (const [fn, due] of timers) {
      if (due <= now) { timers.delete(fn); void fn(); }
    }
  }
  async function ready() {
    Render();
    advance(0);
    if (hosted) {
      take("session").reply({ authenticated: true });
      await settle();
    }
    take("usage").reply(snapshot());
    take("history").reply({ points: [point()], truncated: true });
    await settle();
    const state = Render();
    assert.equal(state.data.providers.length, 1);
    assert.equal(state.history.length, 1);
    return state;
  }
  return {
    render: Render,
    unmount,
    take,
    requests,
    ready,
    advance,
    setNow(value) { now = value; },
    visible: () => docEvents.dispatchEvent(new Event("visibilitychange")),
    online: () => winEvents.dispatchEvent(new Event("online")),
  };
}

const point = () => ({ providerId: "sample", windowId: "weekly", capturedAt: new Date(Date.now()).toISOString(), usedPercent: 45 });
const snapshot = () => ({
  collector: { state: "online", version: "fixture" },
  generatedAt: new Date(Date.now()).toISOString(),
  providers: [{ id: "sample", name: "Sample", windows: [] }],
});

test("the first local cards appear immediately and a background GET adds slower sources", async t => {
  const p = page(t);
  p.render();
  p.advance(0);
  const first = snapshot();
  first.collector.initializing = true;
  p.take("usage").reply(first);
  p.take("history").reply({ points: [] });
  await settle();
  const partial = p.render();
  assert.deepEqual(partial.data, first);
  assert.equal(partial.refreshing, false);
  assert.equal(partial.nextPollAt, Date.now() + 2_000);
  p.advance(2_000);
  const next = p.take("usage");
  assert.equal(next.method, "GET");
  const complete = snapshot();
  complete.collector.initializing = false;
  complete.providers.push({ id: "codex", name: "Codex", windows: [] });
  next.reply(complete);
  await settle();
  const ready = p.render();
  assert.deepEqual(ready.data, complete);
  assert.equal(ready.nextPollAt, Date.now() + 60_000);
  p.advance(2_000);
  assert.equal(p.requests.length, 0);
});

test("partial local snapshots share the bounded startup retries even as timestamps advance", async t => {
  const p = page(t);
  const oldCollector = await p.ready();
  assert.equal(oldCollector.nextPollAt, Date.now() + 60_000);
  p.advance(60_000);
  for (let n = 1; n <= 31; n++) {
    const partial = snapshot();
    partial.collector.initializing = true;
    const next = p.take("usage");
    assert.equal(next.method, "GET");
    next.reply(partial);
    await settle();
    assert.equal(p.render().nextPollAt, Date.now() + (n <= 30 ? 2_000 : 60_000));
    p.advance(2_000);
  }
  assert.equal(p.requests.length, 0);
});

test("a hosted snapshot never uses the local collector's initializing flag", async t => {
  const p = page(t, { hosted: true });
  await p.ready();
  p.advance(60_000);
  const data = snapshot();
  data.collector.initializing = true;
  p.take("usage").reply(data);
  await settle();
  assert.equal(p.render().nextPollAt, Date.now() + 60_000);
  p.advance(2_000);
  assert.equal(p.requests.length, 0);
});

test("a collector restart retains the last completed round and its actual age until a new round arrives", async t => {
  const p = page(t);
  const initial = await p.ready();
  p.advance(60_000);
  p.take("usage").reply({ generatedAt: null, collector: { state: "starting", version: "2" }, providers: [] });
  await settle();
  const waiting = p.render();
  assert.deepEqual(waiting.data.providers, initial.data.providers);
  assert.equal(waiting.data.generatedAt, initial.data.generatedAt);
  assert.equal(waiting.data.collector.state, "starting");
  assert.equal(waiting.nextPollAt, Date.now() + 2_000);
  p.advance(2_000);
  p.take("usage").reply({ ...snapshot(), providers: [] });
  await settle();
  assert.deepEqual(p.render().data.providers, []);
});

function assertLocked(state) {
  assert.equal(state.locked, true);
  assert.equal(state.data, null);
  assert.deepEqual(state.history, []);
  assert.equal(state.historyTruncated, false);
  assert.equal(state.refreshing, false);
  assert.equal(state.nextPollAt, null);
}

test("a hosted 401 drops history, cancels its read and starts a new session without a cursor", async t => {
  const p = page(t, { hosted: true });
  const previous = await p.ready();
  const refresh = previous.load(true);
  const old = p.take("history");
  p.take("usage").reply({}, 401);
  assert.equal(await refresh, "locked");
  assertLocked(p.render());
  assert.equal(old.signal.aborted, true);
  const unlock = p.render().load();
  const history = p.take("history");
  assert.equal(history.searchParams.has("since"), false);
  old.reply({ points: [point()], truncated: true });
  await settle();
  assertLocked(p.render());
  history.reply({ points: [] });
  p.take("usage").reply(snapshot());
  assert.equal(await unlock, "loaded");
  assert.deepEqual(p.render().history, []);
});

test("a hosted history 401 closes the gate even when a slow usage read returns later", async t => {
  const p = page(t, { hosted: true });
  const active = await p.ready();
  const refresh = active.load(true);
  const pending = p.take("usage");
  p.take("history").reply({}, 401);
  await settle();
  assertLocked(p.render());
  assert.equal(pending.signal.aborted, true);
  pending.reply(snapshot());
  await refresh;
  assertLocked(p.render());
});

test("automatic reads coalesce on wake and a manual refresh takes precedence over both", async t => {
  const p = page(t);
  const active = await p.ready();
  p.advance(60_000);
  const old = p.take("usage");
  p.visible();
  assert.equal(p.requests.length, 0);
  const manual = active.load(true);
  assert.equal(old.signal.aborted, true);
  const fresh = p.take("refresh");
  p.take("history").reply({ points: [] });
  p.visible();
  assert.equal(p.requests.length, 0);
  assert.equal(fresh.signal.aborted, false);
  fresh.reply({ ...snapshot(), providers: [] });
  assert.equal(await manual, "loaded");
  old.reply(snapshot());
  await settle();
  assert.deepEqual(p.render().data.providers, []);
});

test("unmount cancels both pending requests", t => {
  const p = page(t);
  p.render();
  p.advance(0);
  p.unmount();
  assert.equal(p.take("usage").signal.aborted, true);
  assert.equal(p.take("history").signal.aborted, true);
});

test("a cancelled local read does not probe the collector's health route", async t => {
  const abort = new AbortController();
  t.mock.method(globalThis, "fetch", async () => {
    abort.abort();
    throw abort.signal.reason;
  });
  await requestUsage({ apiBase: LOCAL_COLLECTOR, refresh: false, signal: abort.signal });
  assert.equal(fetch.mock.callCount(), 1);
});

test("a timeout reading the response body is reported as a timeout", async t => {
  t.mock.method(globalThis, "fetch", async () => ({
    status: 200, ok: true, json: async () => { throw new DOMException("body timeout", "TimeoutError"); },
  }));
  const answer = await requestUsage({ apiBase: "", refresh: false, signal: new AbortController().signal });
  assert.deepEqual(answer, { failure: { kind: "timeout" } });
});

test("an old session probe cannot lock a newer successful manual read", async t => {
  const p = page(t, { hosted: true });
  const state = p.render();
  p.advance(0);
  const session = p.take("session");
  const refresh = state.load(true);
  p.take("history").reply({ points: [] });
  p.take("usage").reply(snapshot());
  await refresh;
  session.reply({ authenticated: false });
  await settle();
  assert.equal(p.render().locked, false);
  assert.equal(p.render().data.providers.length, 1);
});

test("signing out clears data before DELETE completes and cancels scheduled polls", async t => {
  const p = page(t, { hosted: true });
  const active = await p.ready();
  const signingOut = active.signOut();
  const session = p.take("session");
  assert.equal(session.method, "DELETE");
  assertLocked(p.render());
  p.advance(60_000);
  p.visible();
  assert.equal(p.requests.length, 0);
  session.reply({ authenticated: false });
  await signingOut;
  assertLocked(p.render());
});

test("a hidden tab catches up exactly once when shown", async t => {
  const p = page(t);
  await p.ready();
  document.hidden = true;
  document.visibilityState = "hidden";
  p.advance(60_000);
  assert.equal(p.requests.length, 0);
  document.hidden = false;
  document.visibilityState = "visible";
  p.visible();
  p.visible();
  assert.equal(p.requests.length, 1);
  p.take("usage").reply(snapshot());
  await settle();
  assert.equal(p.render().nextPollAt, Date.now() + 60_000);
});

test("an old session's history cannot release a newer request or close the new gate", async t => {
  const p = page(t, { hosted: true });
  const active = await p.ready();
  const refresh = active.load(true);
  const old = p.take("history");
  p.take("usage").reply({}, 401);
  await refresh;
  const next = p.render().load();
  const pending = p.take("history");
  p.take("usage").reply(snapshot());
  assert.equal(await next, "loaded");
  old.reply({}, 401);
  await settle();
  const state = p.render();
  assert.equal(state.locked, false);
  const manual = state.load(true);
  p.take("usage").reply(snapshot());
  assert.equal(p.requests.length, 0);
  pending.reply({ points: [point()] });
  await manual;
  await settle();
  assert.deepEqual(p.render().history, [point()]);
});

test("a local 401 is a collector failure and cannot invoke the hosted gate", async t => {
  const p = page(t);
  const active = await p.ready();
  const refresh = active.load(true);
  p.take("history").reply({}, 401);
  p.take("refresh").reply({}, 401);
  assert.equal(await refresh, "failed");
  await settle();
  const state = p.render();
  assert.equal(state.locked, false);
  assert.equal(state.failure.status, 401);
  assert.deepEqual(state.history, active.history);
  assert.equal(state.nextPollAt, Date.now() + 10_000);
});

test("a manual refresh keeps priority even before React commits its pending state", async t => {
  const p = page(t);
  const active = await p.ready();
  const refresh = active.load(true);
  const pending = p.take("refresh");
  assert.equal(await active.load(true), "superseded");
  assert.equal(await active.load(), "superseded");
  p.take("history").reply({ points: [] });
  assert.equal(p.requests.length, 0);
  assert.equal(pending.signal.aborted, false);
  pending.reply(snapshot());
  assert.equal(await refresh, "loaded");
  assert.equal(p.render().refreshing, false);
});

test("a hosted page without a session asks for neither usage nor history", async t => {
  const p = page(t, { hosted: true });
  p.render();
  p.advance(0);
  p.take("session").reply({ authenticated: false });
  await settle();
  assertLocked(p.render());
  p.advance(120_000);
  p.visible();
  assert.equal(p.requests.length, 0);
});

test("rapid visibility flips after a failure do not storm the API, while wake still advances now", async t => {
  const p = page(t, { hosted: true });
  await p.ready();
  // Next scheduled poll fails (60s backoff on hosted). `lastLoadedAt` would
  // already be >30s old, so without tracking attempt time every tab flip would
  // hammer /api/usage.
  p.advance(60_000);
  p.take("usage").reply({ error: "database_unavailable" }, 503);
  await settle();
  const afterFailure = p.render();
  assert.equal(afterFailure.failure.status, 503);
  assert.equal(afterFailure.nextPollAt, Date.now() + 60_000);

  // Rapid tab switches within 30s of the failed attempt must not hammer the API.
  p.advance(2_000);
  p.visible();
  p.advance(3_000);
  p.visible();
  assert.equal(p.requests.length, 0);
  // Even without a new fetch, waking updates `now` so ages and staleness stay truthful.
  assert.equal(p.render().now, Date.now());

  // After >30s, returning to the tab retries once.
  p.advance(30_000);
  p.visible();
  assert.equal(p.requests.length, 1);
  p.take("usage").reply(snapshot());
  await settle();
  assert.equal(p.render().failure, null);
});

test("a backward clock jump producing the same nextPollAt timestamp still arms a fresh timer", async t => {
  const p = page(t);
  const initial = await p.ready();
  const firstDeadline = initial.nextPollAt;
  p.advance(60_000);
  const poll = p.take("usage");
  // Simulate an NTP step backward of 60s during the in-flight request so the
  // next computed deadline equals `firstDeadline` to the exact millisecond.
  p.setNow(firstDeadline - 60_000);
  poll.reply(snapshot());
  await settle();
  const afterClockStep = p.render();
  assert.equal(afterClockStep.nextPollAt, firstDeadline);
  // Polling must still fire 60s later rather than stalling forever.
  p.advance(60_000);
  assert.equal(p.take("usage").pathname, "/api/usage");
});

test("reconnecting online recovers immediately from a failed hosted load without spamming when healthy", async t => {
  const p = page(t, { hosted: true });
  await p.ready();
  // Healthy state: online event causes no extra traffic.
  p.online();
  assert.equal(p.requests.length, 0);

  // Trigger a failure.
  p.advance(60_000);
  p.take("usage").reply({ error: "database_unavailable" }, 503);
  await settle();
  const failed = p.render();
  assert.equal(failed.failure.status, 503);
  assert.equal(failed.nextPollAt, Date.now() + 60_000);

  // Hidden tab waits even on online; visible tab retries immediately.
  document.hidden = true;
  p.online();
  assert.equal(p.requests.length, 0);
  document.hidden = false;
  p.online();
  p.take("usage").reply(snapshot());
  await settle();
  assert.equal(p.render().failure, null);
});

test("a non-401 failure right after unlocking exits the access gate so the alert is shown", async t => {
  const p = page(t, { hosted: true });
  p.render();
  p.advance(0);
  p.take("session").reply({ authenticated: false });
  await settle();
  assertLocked(p.render());

  const unlock = p.render().load();
  p.take("history").reply({}, 502);
  p.take("usage").reply("not json", 200);
  assert.equal(await unlock, "failed");
  const state = p.render();
  assert.equal(state.locked, false);
  assert.deepEqual(state.failure, { kind: "format" });
});

test("a load invoked after unmount is ignored and sends no requests", async t => {
  const p = page(t);
  const state = await p.ready();
  p.unmount();
  assert.equal(await state.load(true), "superseded");
  assert.equal(p.requests.length, 0);
});

test("request helpers fall back cleanly when AbortSignal.any and AbortSignal.timeout are absent", async t => {
  const origAny = AbortSignal.any;
  const origTimeout = AbortSignal.timeout;
  Object.defineProperty(AbortSignal, "any", { value: undefined, configurable: true, writable: true });
  Object.defineProperty(AbortSignal, "timeout", { value: undefined, configurable: true, writable: true });
  t.after(() => {
    Object.defineProperty(AbortSignal, "any", { value: origAny, configurable: true, writable: true });
    Object.defineProperty(AbortSignal, "timeout", { value: origTimeout, configurable: true, writable: true });
  });

  // Parent abort propagates synchronously to the composed signal.
  const parent = new AbortController();
  let seenSignal;
  t.mock.method(globalThis, "fetch", (_url, init) => {
    seenSignal = init.signal;
    const deferred = Promise.withResolvers();
    init.signal.addEventListener("abort", () => deferred.reject(init.signal.reason), { once: true });
    return deferred.promise;
  });
  const pending = requestUsage({ apiBase: LOCAL_COLLECTOR, refresh: false, signal: parent.signal });
  assert.equal(seenSignal.aborted, false);
  parent.abort(new DOMException("aborted", "AbortError"));
  assert.equal(seenSignal.aborted, true);
  assert.deepEqual(await pending, { failure: { kind: "unreachable" } });

  // Normal requests across all four helpers succeed without native AbortSignal.any/timeout.
  t.mock.method(globalThis, "fetch", async (url) => {
    if (String(url).includes("/api/session")) return Response.json({ authenticated: false });
    if (String(url).includes("/api/history")) return Response.json({ points: [], truncated: false });
    if (String(url).includes("/league/")) return Response.json({ enabled: false });
    return Response.json(snapshot());
  });
  assert.equal(await isSignedOut(new AbortController().signal), true);
  assert.deepEqual(await requestHistory({ apiBase: "", known: [], signal: new AbortController().signal }), { points: [], truncated: false });
  assert.equal(await stopLeagueDownloads(), true);
});

test("requestUsage catches a synchronous throw during the local health probe", async t => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", () => {
    calls += 1;
    if (calls === 1) return Promise.reject(new TypeError("Failed to fetch"));
    throw new TypeError("sync failure");
  });
  const answer = await requestUsage({ apiBase: LOCAL_COLLECTOR, refresh: false, signal: new AbortController().signal });
  assert.deepEqual(answer, { failure: { kind: "unreachable" } });
});

test("mergeHistory prunes expired points even on empty replies and normalizes out-of-order fresh points", () => {
  const baseNow = Date.parse("2040-01-10T12:00:00Z");
  const atHoursAgo = (hours, usedPercent = 10) => ({
    providerId: "codex",
    windowId: "weekly",
    usedPercent,
    capturedAt: new Date(baseNow - hours * 3_600_000).toISOString(),
  });
  const freshOnly = [atHoursAgo(2, 20), atHoursAgo(1, 25)];
  // Unchanged known array keeps its exact reference when nothing expires.
  assert.equal(mergeHistory(freshOnly, [], baseNow), freshOnly);
  // Expired points older than 168h are pruned even when fresh is empty.
  const mixed = [atHoursAgo(200, 5), atHoursAgo(2, 20)];
  assert.deepEqual(mergeHistory(mixed, [], baseNow), [atHoursAgo(2, 20)]);
  // Out-of-order fresh points are sorted chronologically before finding `from`.
  const merged = mergeHistory([atHoursAgo(5, 10), atHoursAgo(3, 15)], [atHoursAgo(1, 30), atHoursAgo(3, 18)], baseNow);
  assert.deepEqual(merged, [atHoursAgo(5, 10), atHoursAgo(3, 18), atHoursAgo(1, 30)]);
});

// Minimal hook harness supporting all React hooks used across app/hooks/*.
function mountHook(t, runHook, { storage = new Map(), throwingStorage = false, wakeLock } = {}) {
  const timers = new Map();
  let now = Date.parse("2040-01-01T12:00:00Z");
  t.mock.method(Date, "now", () => now);
  const docEvents = new EventTarget();
  const winEvents = new EventTarget();
  const localStorageObj = {
    getItem(key) {
      if (throwingStorage) throw new DOMException("blocked", "SecurityError");
      return storage.has(key) ? storage.get(key) : null;
    },
    setItem(key, value) {
      if (throwingStorage) throw new DOMException("quota", "QuotaExceededError");
      storage.set(key, String(value));
    },
    removeItem(key) {
      if (throwingStorage) throw new DOMException("blocked", "SecurityError");
      storage.delete(key);
    },
    clear() {
      if (throwingStorage) throw new DOMException("blocked", "SecurityError");
      storage.clear();
    },
  };
  globalThis.document = Object.assign(docEvents, { hidden: false, visibilityState: "visible" });
  const win = Object.assign(winEvents, {
    location: { hostname: "localhost", href: "http://localhost:3000/" },
    setTimeout(fn, delay) { timers.set(fn, now + delay); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
  });
  Object.defineProperty(win, "localStorage", {
    configurable: true,
    get() {
      if (throwingStorage === "getter") throw new DOMException("blocked", "SecurityError");
      return localStorageObj;
    },
  });
  globalThis.window = win;
  const origNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  if (wakeLock !== undefined) {
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: wakeLock ? { wakeLock } : {},
    });
  }
  const slots = [];
  let index = 0;
  const changed = (a, b) => !a || b.some((value, i) => !Object.is(a[i], value));
  globalThis.usageTestHooks = {
    useState(initial) {
      const i = index++;
      slots[i] ??= { value: typeof initial === "function" ? initial() : initial };
      return [slots[i].value, value => {
        slots[i].value = typeof value === "function" ? value(slots[i].value) : value;
      }];
    },
    useRef(current) { return slots[index++] ??= { current }; },
    useCallback(fn, deps) {
      const i = index++;
      if (changed(slots[i]?.deps, deps)) slots[i] = { fn, deps };
      return slots[i].fn;
    },
    useMemo(fn, deps) {
      const i = index++;
      if (changed(slots[i]?.deps, deps)) slots[i] = { value: fn(), deps };
      return slots[i].value;
    },
    useSyncExternalStore(_sub, getSnapshot) {
      const i = index++;
      slots[i] = { value: getSnapshot() };
      return slots[i].value;
    },
    useEffect(fn, deps) {
      const i = index++;
      if (changed(slots[i]?.deps, deps)) {
        slots[i]?.cleanup?.();
        slots[i] = { deps, cleanup: fn() };
      }
    },
  };
  const render = (...args) => { index = 0; return runHook(...args); };
  const unmount = () => { for (const slot of slots.splice(0)) slot.cleanup?.(); };
  t.after(() => {
    unmount();
    delete globalThis.window;
    delete globalThis.document;
    delete globalThis.usageTestHooks;
    if (wakeLock !== undefined) {
      if (origNavigator) Object.defineProperty(globalThis, "navigator", origNavigator);
      else delete globalThis.navigator;
    }
  });
  return {
    render,
    unmount,
    storage,
    localStorage: localStorageObj,
    win,
    docEvents,
    advance(ms) {
      now += ms;
      for (const [fn, due] of [...timers]) {
        if (due <= now) { timers.delete(fn); void fn(); }
      }
    },
  };
}

test("usePreferences resists corrupted storage, Safari private throws, same-tick updates, and cross-tab clears", t => {
  // Pure parser torture against malformed/hostile JSON payloads.
  for (const raw of [null, "", "{bad", "null", "42", "[]", "\"str\""]) {
    assert.deepEqual(parseStoredPreferences(raw), {
      warningThreshold: 80,
      hiddenProviders: [],
      shortcutsEnabled: true,
      showPace: true,
    });
  }
  assert.deepEqual(
    parseStoredPreferences(JSON.stringify({
      warningThreshold: 99,
      hiddenProviders: ["codex", "", 7, null, "codex", "claude"],
      showPace: "false",
      shortcutsEnabled: false,
    })),
    {
      warningThreshold: 80,
      hiddenProviders: ["codex", "claude"],
      showPace: true,
      shortcutsEnabled: false,
    },
  );

  // Back-to-back synchronous updates before re-render never clobber each other,
  // and an early click before setTimeout(0) preserves other stored fields.
  const storage = new Map([[
    "ai-usage-dashboard.preferences.v1",
    JSON.stringify({ warningThreshold: 80, hiddenProviders: ["kimi"], showPace: true, shortcutsEnabled: true }),
  ]]);
  const env = mountHook(t, () => usePreferences(), { storage });
  const initial = env.render();
  initial.toggleProvider("codex");
  initial.toggleProvider("claude");
  initial.togglePace(false);
  initial.chooseWarningThreshold(90); // 90% critical threshold supported
  initial.chooseWarningThreshold(999); // invalid threshold ignored
  env.advance(0); // deferred readStored must not overwrite user's clicks
  const after = env.render();
  assert.deepEqual(WARNING_LEVELS, [60, 70, 80, 90]);
  assert.equal(after.warningThreshold, 90);
  assert.deepEqual(after.hiddenProviders, ["kimi", "codex", "claude"]);
  assert.equal(after.showPace, false);

  // Cross-tab localStorage.clear() (key === null) resets every field to defaults.
  storage.clear();
  const clearEvent = Object.assign(new Event("storage"), { key: null, storageArea: env.localStorage });
  env.win.dispatchEvent(clearEvent);
  const reset = env.render();
  assert.equal(reset.warningThreshold, 80);
  assert.deepEqual(reset.hiddenProviders, []);
  assert.equal(reset.showPace, true);

  // sessionStorage events for the same key are ignored.
  storage.set("ai-usage-dashboard.preferences.v1", JSON.stringify({ warningThreshold: 60 }));
  env.win.dispatchEvent(Object.assign(new Event("storage"), {
    key: "ai-usage-dashboard.preferences.v1",
    storageArea: {},
  }));
  assert.equal(env.render().warningThreshold, 80);
});

test("usePreferences works in memory when Safari private mode blocks localStorage getter", t => {
  const env = mountHook(t, () => usePreferences(), { throwingStorage: "getter" });
  const initial = env.render();
  env.advance(0);
  initial.chooseWarningThreshold(60);
  initial.toggleProvider("codex");
  const updated = env.render();
  assert.equal(updated.warningThreshold, 60);
  assert.deepEqual(updated.hiddenProviders, ["codex"]);
});

test("useDashboardShortcuts blocks editable targets, modifiers, IME, autofill, and handles checkboxes", t => {
  let refreshes = 0;
  let controls = 0;
  const env = mountHook(t, (props) => useDashboardShortcuts(props));
  env.render({
    enabled: true,
    displayMode: false,
    onRefresh: () => { refreshes += 1; },
    onToggleControls: () => { controls += 1; },
  });

  const press = (key, overrides = {}) => {
    const { target, defaultPrevented: prePrevented, ...rest } = overrides;
    const event = Object.assign(new Event("keydown", { cancelable: true }), {
      key,
      repeat: false,
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      isComposing: false,
      keyCode: 0,
      ...rest,
    });
    if (prePrevented) event.preventDefault();
    if ("target" in overrides) {
      Object.defineProperty(event, "target", { value: target, configurable: true });
    }
    env.win.dispatchEvent(event);
    return prePrevented ? false : event.defaultPrevented;
  };

  // Blocked while typing in inputs, textareas, selects, contentEditable, ARIA roles, or Shadow DOM.
  for (const target of [
    { tagName: "INPUT", type: "text" },
    { tagName: "INPUT", type: "password" },
    { tagName: "TEXTAREA" },
    { tagName: "SELECT" },
    { tagName: "DIV", isContentEditable: true },
    { nodeType: 3, parentElement: { tagName: "DIV", isContentEditable: true } },
    { tagName: "SPAN", closest: () => ({}) },
    { tagName: "DIV", getAttribute: (name) => (name === "role" ? "textbox" : null) },
  ]) {
    assert.equal(press("r", { target }), false);
    assert.equal(press(",", { target }), false);
  }
  assert.equal(press("r", { composedPath: () => [{ tagName: "INPUT", type: "search" }] }), false);
  // Blocked with modifiers, repeat, IME composition, defaultPrevented, or Chrome autofill (undefined key).
  for (const extra of [
    { metaKey: true }, { ctrlKey: true }, { altKey: true }, { shiftKey: true },
    { repeat: true }, { isComposing: true }, { keyCode: 229 }, { defaultPrevented: true },
  ]) {
    assert.equal(press("r", extra), false);
  }
  assert.equal(press(undefined), false);
  assert.equal(refreshes, 0);
  assert.equal(controls, 0);

  // Allowed on a checkbox and on non-editable targets, including M and Shift+? ("?").
  let opened = 0;
  env.render({
    enabled: true,
    displayMode: false,
    onRefresh: () => { refreshes += 1; },
    onToggleControls: () => { controls += 1; },
    onOpenControls: () => { opened += 1; },
  });
  assert.equal(press("r", { target: { tagName: "INPUT", type: "checkbox" } }), true);
  assert.equal(press(","), true);
  assert.equal(press("m"), true);
  assert.equal(press("M", { shiftKey: true }), false); // Shift+M still blocked
  assert.equal(press("?", { shiftKey: true }), true); // Shift+/ -> "?" allowed
  assert.equal(press("?", { shiftKey: false }), true);
  assert.equal(press("?", { shiftKey: true, target: { tagName: "INPUT", type: "text" } }), false);
  assert.equal(press("d"), true);
  assert.equal(refreshes, 1);
  assert.equal(controls, 2);
  assert.equal(opened, 2);
  assert.equal(env.win.location.href, "/display");

  // Display mode ignores ",", "m", and "?" since /display has no Manage drawer.
  env.render({
    enabled: true,
    displayMode: true,
    onRefresh: () => { refreshes += 1; },
    onToggleControls: () => { controls += 1; },
    onOpenControls: () => { opened += 1; },
  });
  assert.equal(press("m"), false);
  assert.equal(press("?", { shiftKey: true }), false);
});

test("getLocalCollectorPort and getLocalCollectorUrl follow usage-hub-collector-port meta tag and reject invalid ports", async t => {
  assert.equal(parseCollectorPort("4417"), 4417);
  assert.equal(parseCollectorPort(" 1 "), 1);
  assert.equal(parseCollectorPort("65535"), 65535);
  for (const invalid of [null, undefined, "", "0", "-1", "65536", "99999", "4317x", "NaN"]) {
    assert.equal(parseCollectorPort(invalid), 4317, String(invalid));
  }

  let metaContent = "4417";
  const origDoc = globalThis.document;
  globalThis.document = {
    querySelector(selector) {
      if (selector === 'meta[name="usage-hub-collector-port"]' && metaContent !== null) {
        return { getAttribute: (attr) => (attr === "content" ? metaContent : null) };
      }
      return null;
    },
  };
  t.after(() => {
    if (origDoc === undefined) delete globalThis.document;
    else globalThis.document = origDoc;
  });

  assert.equal(getLocalCollectorPort(), 4417);
  assert.equal(getLocalCollectorUrl(), "http://127.0.0.1:4417");
  assert.equal(getLocalCollectorUrl("localhost"), "http://localhost:4417");
  assert.equal(getLocalCollectorUrl("127.0.0.1"), "http://127.0.0.1:4417");
  assert.match(describeLoadFailure({ kind: "unreachable" }, false).detail, /127\.0\.0\.1:4417/);
  assert.match(describeLoadFailure({ kind: "format" }, false).detail, /port 4417/);

  const seenUrls = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    seenUrls.push(String(url));
    return Response.json({ enabled: false });
  });
  assert.equal(await stopLeagueDownloads(), true);
  assert.deepEqual(seenUrls, ["http://127.0.0.1:4417/league/tokscale/off"]);

  metaContent = "70000";
  assert.equal(getLocalCollectorPort(), 4317);
  assert.equal(getLocalCollectorUrl("localhost"), "http://localhost:4317");
});

test("useWakeLock prevents infinite re-acquire loops and releases late sentinels after unmount or toggle-off", async t => {
  const created = [];
  const pendingRequests = [];
  const wakeLock = {
    request() {
      const deferred = Promise.withResolvers();
      pendingRequests.push(deferred);
      return deferred.promise;
    },
  };
  const makeSentinel = ({ failRelease = false } = {}) => {
    const events = new EventTarget();
    const sentinel = Object.assign(events, {
      released: false,
      releaseCalls: 0,
      async release() {
        sentinel.releaseCalls += 1;
        sentinel.released = true;
        if (failRelease) throw new Error("already released");
      },
    });
    created.push(sentinel);
    return sentinel;
  };

  const env = mountHook(t, () => useWakeLock(), { wakeLock });
  const initial = env.render();
  assert.equal(initial.wakeLockSupported, true);

  // Start activation, then toggle OFF before navigator.wakeLock.request resolves.
  const turningOn = initial.toggleWakeLock();
  assert.equal(pendingRequests.length, 1);
  await initial.toggleWakeLock();
  const late = makeSentinel({ failRelease: true });
  pendingRequests.shift().resolve(late);
  await turningOn;
  await settle();
  assert.equal(late.releaseCalls, 1);
  assert.equal(env.render().wakeLockActive, false);

  // Acquire cleanly, then simulate system-initiated release while still visible:
  // must NOT tight-loop re-acquiring, but DOES re-acquire on next visibilitychange.
  // Also verify ON -> OFF -> ON while a request is still in-flight reuses the pending request cleanly.
  const firstOn = env.render().toggleWakeLock();
  await env.render().toggleWakeLock(); // cancel while pending
  const secondOn = env.render().toggleWakeLock(); // turn back on while still pending
  assert.equal(pendingRequests.length, 1);
  const active = makeSentinel();
  pendingRequests.shift().resolve(active);
  await Promise.all([firstOn, secondOn]);
  assert.equal(env.render().wakeLockActive, true);
  assert.equal(env.storage.get("ai-usage-dashboard.display.awake"), "on");

  active.released = true;
  active.dispatchEvent(new Event("release"));
  assert.equal(env.render().wakeLockActive, false);
  assert.equal(pendingRequests.length, 0);

  // Tab returns to visible: re-acquires once; unmount while in-flight releases the late sentinel.
  env.docEvents.dispatchEvent(new Event("visibilitychange"));
  assert.equal(pendingRequests.length, 1);
  env.unmount();
  const afterUnmount = makeSentinel();
  pendingRequests.shift().resolve(afterUnmount);
  await settle();
  assert.equal(afterUnmount.releaseCalls, 1);
});

test("useDashboardModel avoids rebuilding derived collections when providers reference is unchanged", t => {
  const providers = [
    { id: "codex", name: "Codex", state: "ready", updatedAt: "2040-01-01T11:59:00Z", windows: [{ id: "weekly", label: "Weekly", durationSeconds: 604800, usedPercent: 85, used: null, limit: null, remaining: null, resetsAt: "2040-01-02T00:00:00Z" }] },
    { id: "deepseek", name: "DeepSeek", state: "ready", billing: "prepaid", updatedAt: "2040-01-01T11:59:00Z", windows: [] },
  ];
  const history = [
    { providerId: "codex", windowId: "weekly", usedPercent: 80, capturedAt: "2040-01-01T11:00:00Z" },
    { providerId: "codex", windowId: "weekly", usedPercent: 85, capturedAt: "2040-01-01T11:55:00Z" },
  ];
  const hiddenProviders = [];
  const env = mountHook(t, (props) => useDashboardModel(props));
  const first = env.render({
    data: { generatedAt: "2040-01-01T12:00:00Z", collector: { version: "1", state: "online", startedAt: null }, providers },
    history,
    hiddenProviders,
    warningThreshold: 70,
    now: Date.parse("2040-01-01T12:00:00Z"),
  });
  assert.equal(first.planProviders.length, 1);
  assert.equal(first.prepaidProviders.length, 1);
  assert.equal(first.riskCount, 1);

  // Collector restart wraps the same providers & generatedAt in a new payload object.
  const second = env.render({
    data: { generatedAt: "2040-01-01T12:00:00Z", collector: { version: "2", state: "starting", startedAt: null }, providers },
    history,
    hiddenProviders,
    warningThreshold: 70,
    now: Date.parse("2040-01-01T12:00:00Z"),
  });
  assert.equal(second.visibleProviders, first.visibleProviders);
  assert.equal(second.planProviders, first.planProviders);
  assert.equal(second.prepaidProviders, first.prepaidProviders);
  assert.equal(second.resolvedResets, first.resolvedResets);
  assert.equal(second.trends, first.trends);
  assert.equal(second.summary, first.summary);

  // Once the clock passes the window reset, riskCount drops to 0.
  const third = env.render({
    data: { generatedAt: "2040-01-01T12:00:00Z", collector: { version: "2", state: "starting", startedAt: null }, providers },
    history,
    hiddenProviders,
    warningThreshold: 70,
    now: Date.parse("2040-01-03T00:00:00Z"),
  });
  assert.equal(third.riskCount, 0);
});
