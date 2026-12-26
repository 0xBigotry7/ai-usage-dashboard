import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { setImmediate as settle } from "node:timers/promises";
import test from "node:test";
import { LOCAL_COLLECTOR, requestUsage } from "../lib/usage-load.ts";

// Resolve the hook's extensionless import as the bundler does. These tests
// exercise the real fetches and callbacks without a browser, account or port.
const resolveHook = registerHooks({
  resolve(name, context, next) {
    if (name === "react") {
      return {
        shortCircuit: true,
        url: "data:text/javascript," + encodeURIComponent(
          ["useState", "useCallback", "useRef", "useEffect"]
            .map(name => `export const ${name} = (...args) => globalThis.usageTestHooks.${name}(...args);`).join("\n"),
        ),
      };
    }
    if (name === "../../lib/usage-load") return next(name + ".ts", context);
    return next(name, context);
  },
});
const { useUsageData } = await import("../app/hooks/use-usage-data.ts");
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
  const events = new EventTarget();
  globalThis.document = Object.assign(events, { hidden: false, visibilityState: "visible" });
  globalThis.window = {
    location: { hostname: hosted ? "dashboard.invalid" : "localhost" },
    setTimeout(fn, delay) { timers.set(fn, now + delay); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
    setInterval() {}, clearInterval() {},
  };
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
  return { render: Render, unmount, take, requests, ready, advance,
    visible: () => events.dispatchEvent(new Event("visibilitychange")) };
}

const point = () => ({ providerId: "sample", windowId: "weekly", capturedAt: new Date(Date.now()).toISOString(), usedPercent: 45 });
const snapshot = () => ({
  collector: { state: "online", version: "fixture" },
  generatedAt: new Date(Date.now()).toISOString(),
  providers: [{ id: "sample", name: "Sample", windows: [] }],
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
