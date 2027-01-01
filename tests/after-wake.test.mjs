import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getClaudeOAuthUsage, resetClaudeOAuthUsageCache } from "../collector/claude-oauth-usage.mjs";
import { createProviderRefreshCoordinator } from "../collector/provider-refresh.mjs";
import { collectDeepSeekBalance } from "../collector/providers/deepseek.mjs";
import { fetchJson, LOOK_LESS_OFTEN, NOT_ASKED } from "../collector/shared.mjs";
import { createSleepWatch, createWakeRounds, watchForWakes } from "../collector/sleep-watch.mjs";

const MINUTE = 60_000;

// A clock that both the watch and the coordinator read. `sleep` moves it the
// way a closed lid does: time passes and no timer runs.
function laptop() {
  let time = Date.parse("2026-07-30T08:00:00.000Z");
  const watch = createSleepWatch({ now: () => time });
  let wakes = 0;
  watch.start(() => { wakes += 1; });
  return {
    now: () => time,
    awake: (milliseconds) => {
      for (let left = milliseconds; left > 0; left -= 5_000) {
        time += Math.min(5_000, left);
        watch.sleptSince(0);
      }
    },
    sleep: (milliseconds) => { time += milliseconds; },
    watch,
    get wakes() { return wakes; },
  };
}

// A source that answers with the next entry of `answers`. A function runs
// first, for what happens to the computer while the request is out.
function source(answers) {
  const adapter = {
    id: "synthetic",
    name: "Synthetic AI",
    calls: 0,
    collect: async () => {
      adapter.calls += 1;
      const next = answers.length > 1 ? answers.shift() : answers[0];
      const state = typeof next === "function" ? next() : next;
      return { id: "synthetic", state, windows: [], message: state === "ready" ? null : `Synthetic ${state}` };
    },
  };
  return adapter;
}

function coordinatorFor(mac, options = {}) {
  return createProviderRefreshCoordinator({
    now: mac.now,
    wait: async (milliseconds) => mac.awake(milliseconds),
    sleptSince: mac.watch.sleptSince,
    ...options,
  });
}

// A source read over HTTP, DeepSeek's own adapter unless another is given. The
// vendor is played here: every request from now on is answered with `status`,
// or gets no answer when that is null. A function picks one request at a time.
function overHttp(t, mac, collect = collectDeepSeekBalance) {
  const original = globalThis.fetch;
  const vendor = { status: 200, requests: 0 };
  globalThis.fetch = async () => {
    vendor.requests += 1;
    const status = typeof vendor.status === "function" ? vendor.status() : vendor.status;
    if (status === null) throw new TypeError("fetch failed");
    return Response.json({ balance_infos: [{ currency: "USD", total_balance: "12.50" }] }, { status });
  };
  t.after(() => { globalThis.fetch = original; });
  const coordinator = coordinatorFor(mac);
  const adapter = { id: "deepseek", name: "DeepSeek API", collect };
  vendor.round = async () => (await coordinator.collect([adapter], { DEEPSEEK_API_KEY: "demo-key" }))[0];
  return vendor;
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("a start without a network is made up for as soon as there is one", async () => {
  const mac = laptop();
  let network = "";
  const coordinator = coordinatorFor(mac, { network: () => network });
  const answer = () => (network ? "ready" : "error");
  const adapter = source([answer]);
  const round = async () => (await coordinator.collect([adapter]))[0].state;
  // Long enough offline for the longest back-off.
  for (let minute = 0; minute < 60; minute += 1) {
    assert.equal(await round(), "error");
    mac.awake(MINUTE);
  }
  const before = adapter.calls;
  network = "192.0.2.7";
  assert.equal(await round(), "ready");
  assert.equal(adapter.calls, before + 1);
});

test("a computer that does not tell its addresses is read all the same", async (t) => {
  const real = os.networkInterfaces;
  os.networkInterfaces = () => { throw new Error("uv_interface_addresses returned Unknown system error 97"); };
  syncBuiltinESMExports();
  t.after(() => { os.networkInterfaces = real; syncBuiltinESMExports(); });
  const mac = laptop();
  const coordinator = coordinatorFor(mac);
  const adapter = source(["error", "error", "ready"]);
  assert.equal((await coordinator.collect([adapter]))[0].state, "error");
  mac.awake(3 * MINUTE);
  assert.equal((await coordinator.collect([adapter]))[0].state, "ready");
});

test("another network does not shorten a wait the vendor asked for", async (t) => {
  const mac = laptop();
  let network = "192.0.2.7";
  const coordinator = coordinatorFor(mac, { network: () => network });
  const original = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => { requests += 1; return Response.json({}, { status: 503 }); };
  t.after(() => { globalThis.fetch = original; });
  const round = () => coordinator.collect([{ id: "deepseek", name: "DeepSeek API", collect: collectDeepSeekBalance }],
    { DEEPSEEK_API_KEY: "demo-key" });
  await round();
  const before = requests;
  network = "198.51.100.4";
  mac.awake(MINUTE);
  await round();
  assert.equal(requests, before);
});

test("the sleep watch notices a sleep, and not a slow tick or a clock set back", (t) => {
  const mac = laptop();
  t.after(() => mac.watch.stop());
  const start = mac.now();
  mac.awake(10 * MINUTE);
  mac.sleep(12_000);
  assert.equal(mac.watch.sleptSince(start), false);
  mac.sleep(9 * MINUTE);
  assert.equal(mac.watch.sleptSince(start), true);
  assert.equal(mac.wakes, 1);
  mac.awake(MINUTE);
  assert.equal(mac.watch.sleptSince(mac.now() - 30_000), false);
  // A clock corrected by a moment, as happens right after a wake.
  mac.sleep(-500);
  assert.equal(mac.watch.sleptSince(start), true);
  mac.sleep(-60 * MINUTE);
  assert.equal(mac.watch.sleptSince(start - 60 * MINUTE), false);
  assert.equal(mac.wakes, 1);
});

test("nothing counts as sleep until the watch is started", () => {
  assert.equal(createSleepWatch().sleptSince(0), false);
});

test("a night of requests cut off by sleep never replaces the last reading", async (t) => {
  const mac = laptop();
  t.after(() => mac.watch.stop());
  const cutOff = () => { mac.sleep(9 * MINUTE); return "error"; };
  const adapter = source(["ready", cutOff]);
  const coordinator = coordinatorFor(mac);
  const [before] = await coordinator.collect([adapter], {});
  for (let round = 0; round < 12; round += 1) {
    mac.sleep(9 * MINUTE);
    const [card] = await coordinator.collect([adapter], {});
    assert.equal(card, before);
  }
});

test("a sign-in reported missing during sleep is not believed", async (t) => {
  const mac = laptop();
  t.after(() => mac.watch.stop());
  const adapter = source(["ready", () => { mac.sleep(9 * MINUTE); return "needs_configuration"; }, "ready"]);
  const coordinator = coordinatorFor(mac);
  await coordinator.collect([adapter], {});
  mac.awake(5 * MINUTE);
  const [card] = await coordinator.collect([adapter], {});
  assert.equal(card.state, "ready");
  // One request: a missing sign-in still gets no quick retry.
  assert.equal(adapter.calls, 2);
});

test("a source the network wasn't ready for is asked again shortly after a wake", async (t) => {
  const mac = laptop();
  t.after(() => mac.watch.stop());
  const adapter = source(["ready", "error", "error", "ready"]);
  const coordinator = coordinatorFor(mac);
  const [before] = await coordinator.collect([adapter], {});
  mac.sleep(60 * MINUTE);
  // The card itself, not a copy that says "retrying 1/3".
  assert.equal((await coordinator.collect([adapter], {}))[0], before);
  assert.equal(adapter.calls, 3);
  mac.awake(5_000);
  await coordinator.collect([adapter], {});
  assert.equal(adapter.calls, 3);
  mac.awake(15_000);
  await coordinator.collect([adapter], {});
  assert.equal(adapter.calls, 4);
});

test("a wake ends a back-off, and an outage that lasts is still reported", async (t) => {
  const mac = laptop();
  t.after(() => mac.watch.stop());
  const adapter = source(["ready", "error"]);
  const coordinator = coordinatorFor(mac);
  const states = [];
  const round = async () => states.push((await coordinator.collect([adapter], {}))[0].state);
  await round();
  for (const pause of [5, 2, 5]) { mac.awake(pause * MINUTE); await round(); }
  assert.deepEqual(states, ["ready", "ready", "ready", "error"]);

  // Ten minutes of back-off are left; the sleep takes one of them.
  const before = adapter.calls;
  mac.sleep(MINUTE);
  await round();
  assert.equal(adapter.calls, before + 2);

  // Awake long enough for the network to be back: failures count again.
  mac.awake(2 * MINUTE);
  await round();
  const settled = adapter.calls;
  mac.awake(10 * MINUTE);
  await round();
  assert.equal(adapter.calls, settled);
  assert.equal(states.at(-1), "error");
});

test("a source that fails for good after a wake turns to an error by the usual count", async (t) => {
  const mac = laptop();
  t.after(() => mac.watch.stop());
  const adapter = source(["ready", "error"]);
  const coordinator = coordinatorFor(mac);
  const [before] = await coordinator.collect([adapter], {});
  mac.sleep(60 * MINUTE);
  for (const pause of [0, 20_000, 20_000]) {
    mac.awake(pause);
    assert.equal((await coordinator.collect([adapter], {}))[0], before);
  }
  const states = [];
  for (const pause of [1, 2, 5]) {
    mac.awake(pause * MINUTE);
    states.push((await coordinator.collect([adapter], {}))[0].state);
  }
  assert.deepEqual(states, ["ready", "ready", "error"]);
});

test("the rounds after a wake come one after another, and a newer wake or a stop ends them", async () => {
  const waiting = [];
  let running = 0;
  let started = 0;
  let finish;
  const rounds = createWakeRounds(async () => {
    started += 1;
    running += 1;
    assert.equal(running, 1);
    await new Promise((resolve) => { finish = resolve; });
    running -= 1;
  }, { wait: () => new Promise((resolve) => waiting.push(resolve)) });

  const first = rounds.start();
  await settle();
  // However long a round takes, the pause before the next starts after it.
  assert.deepEqual([started, waiting.length], [1, 0]);
  finish();
  await settle();
  assert.deepEqual([started, waiting.length], [1, 1]);

  const second = rounds.start();
  await settle();
  waiting.shift()();
  await first;
  assert.equal(started, 2);
  for (const count of [3, 4]) {
    finish();
    await settle();
    waiting.shift()();
    await settle();
    assert.equal(started, count);
  }
  finish();
  await second;
  assert.deepEqual([started, waiting.length], [4, 0]);

  const last = rounds.start();
  await settle();
  finish();
  await settle();
  rounds.stop();
  waiting.shift()();
  await last;
  assert.equal(started, 5);
});

test("the collector's watch follows a wake with its rounds, and both stop together", async (t) => {
  const mac = laptop();
  t.after(() => mac.watch.stop());
  const waiting = [];
  let rounds = 0;
  const wakes = watchForWakes(async () => { rounds += 1; }, {
    watch: mac.watch,
    wait: () => new Promise((resolve) => waiting.push(resolve)),
  });
  mac.sleep(60 * MINUTE);
  mac.awake(5_000);
  await settle();
  assert.equal(rounds, 1);
  waiting.shift()();
  await settle();
  assert.equal(rounds, 2);

  wakes.stop();
  waiting.shift()();
  mac.sleep(60 * MINUTE);
  mac.awake(5_000);
  await settle();
  assert.equal(rounds, 2);
});

test("a sign-out found after a wake is reported once the network has settled", async (t) => {
  const mac = laptop();
  t.after(() => mac.watch.stop());
  const adapter = source(["ready", "auth_error"]);
  const coordinator = coordinatorFor(mac);
  await coordinator.collect([adapter], {});
  mac.sleep(60 * MINUTE);
  for (const pause of [0, 20_000, 20_000]) {
    mac.awake(pause);
    assert.equal((await coordinator.collect([adapter], {}))[0].state, "ready");
  }
  mac.awake(50_000);
  assert.equal((await coordinator.collect([adapter], {}))[0].state, "auth_error");
});

test("a wake leaves a source alone that is not due", async (t) => {
  const mac = laptop();
  t.after(() => mac.watch.stop());
  const adapter = source(["ready"]);
  const coordinator = coordinatorFor(mac);
  await coordinator.collect([adapter], {});
  mac.sleep(MINUTE);
  for (const pause of [0, 20_000, 20_000]) {
    mac.awake(pause);
    await coordinator.collect([adapter], {});
  }
  assert.equal(adapter.calls, 1);
});

test("a wake does not cut short a wait the vendor asked for", async (t) => {
  const mac = laptop();
  t.after(() => mac.watch.stop());
  const vendor = overHttp(t, mac);
  await vendor.round();
  mac.awake(5 * MINUTE);
  vendor.status = 429;
  assert.match((await vendor.round()).message, /retrying \(1\/3\)/);
  // One request and no second one three seconds later: the vendor has just
  // said that there are too many.
  assert.equal(vendor.requests, 2);

  // The lid is closed for one of the two minutes of that wait.
  mac.sleep(MINUTE);
  for (const pause of [0, 20_000, 20_000]) {
    mac.awake(pause);
    await vendor.round();
  }
  assert.equal(vendor.requests, 2);

  // The wait is over and the Mac has only just woken up. Being turned down
  // again counts as it does on any other round, and is waited out the same.
  mac.sleep(60 * MINUTE);
  assert.match((await vendor.round()).message, /retrying \(2\/3\)/);
  for (const pause of [20_000, 20_000]) {
    mac.awake(pause);
    await vendor.round();
  }
  assert.equal(vendor.requests, 3);
});

test("a refusal is counted when the retry after it gets no answer", async (t) => {
  const mac = laptop();
  t.after(() => mac.watch.stop());
  const vendor = overHttp(t, mac);
  await vendor.round();
  mac.sleep(60 * MINUTE);
  // Turned down right after the wake, and then the network is gone again.
  vendor.status = () => (vendor.requests === 2 ? 503 : null);
  assert.match((await vendor.round()).message, /retrying \(1\/3\)/);
  assert.equal(vendor.requests, 3);

  // The next wake finds a wait the vendor asked for.
  mac.sleep(MINUTE);
  await vendor.round();
  assert.equal(vendor.requests, 3);
});

test("a wake ends the wait after silence from a vendor that turned the source down earlier", async (t) => {
  const mac = laptop();
  t.after(() => mac.watch.stop());
  const vendor = overHttp(t, mac);
  await vendor.round();
  mac.awake(5 * MINUTE);
  vendor.status = 429;
  assert.match((await vendor.round()).message, /retrying \(1\/3\)/);
  mac.awake(2 * MINUTE);
  vendor.status = null;
  assert.match((await vendor.round()).message, /retrying \(2\/3\)/);
  assert.equal(vendor.requests, 4);

  // The five-minute wait now running follows silence, so a wake ends it.
  mac.sleep(MINUTE);
  vendor.status = 200;
  assert.doesNotMatch((await vendor.round()).message ?? "", /retrying/);
  assert.equal(vendor.requests, 5);
});

test("a key turned down right after a wake is asked about again before it is believed", async (t) => {
  const mac = laptop();
  t.after(() => mac.watch.stop());
  const vendor = overHttp(t, mac);
  await vendor.round();
  mac.sleep(60 * MINUTE);

  // A gateway whose tunnel isn't up yet answers 403 for a moment.
  vendor.status = 403;
  assert.equal((await vendor.round()).state, "ready");
  mac.awake(10_000);
  vendor.status = 200;
  assert.equal((await vendor.round()).state, "ready");
  assert.equal(vendor.requests, 3);

  // A key that really was withdrawn still shows once the minute is over.
  mac.sleep(60 * MINUTE);
  vendor.status = 401;
  assert.equal((await vendor.round()).state, "ready");
  mac.awake(MINUTE + 5_000);
  assert.equal((await vendor.round()).state, "auth_error");
});

test("a refusal that an adapter lets escape is counted all the same", async (t) => {
  const mac = laptop();
  t.after(() => mac.watch.stop());
  t.mock.method(console, "warn", () => {});
  const vendor = overHttp(t, mac, async () => {
    await fetchJson("https://vendor.example/usage");
    return { id: "deepseek", state: "ready", windows: [], message: null };
  });
  await vendor.round();
  mac.sleep(60 * MINUTE);
  vendor.status = 503;
  assert.match((await vendor.round()).message, /retrying \(1\/3\)/);
});

test("a Claude usage request the network wasn't ready for is sent again after the wake", async (t) => {
  const mac = laptop();
  t.after(() => mac.watch.stop());
  resetClaudeOAuthUsageCache();
  const dir = await mkdtemp(join(tmpdir(), "usage-hub-after-wake-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "demo-token" } }));
  const env = { CLAUDE_CONFIG_DIR: dir, USAGE_HUB_CLAUDE_OAUTH_USAGE: "1" };
  let online = true;
  let requests = 0;
  const fetchImpl = async () => {
    requests += 1;
    if (!online) throw new TypeError("fetch failed");
    return { ok: true, json: async () => ({ seven_day: { utilization: 35 } }) };
  };
  // The stored-token route as the Claude cards read it, on this test's clock.
  const adapter = {
    id: "claude",
    name: "Claude Code",
    collect: async () => {
      const usage = await getClaudeOAuthUsage(env, { fetchImpl, now: mac.now(), sleptSince: mac.watch.sleptSince });
      return { id: "claude", state: usage.ok ? "ready" : "error", windows: usage.windows ?? [], message: usage.message ?? null };
    },
  };
  const coordinator = coordinatorFor(mac);
  const [before] = await coordinator.collect([adapter], {});

  mac.sleep(60 * MINUTE);
  online = false;
  assert.equal((await coordinator.collect([adapter], {}))[0], before);
  mac.awake(20_000);
  online = true;
  const [after] = await coordinator.collect([adapter], {});
  assert.equal(after.state, "ready");
  assert.notEqual(after, before);
  // One before the sleep, two into the dead network, one that got through.
  assert.equal(requests, 4);
});

test("rapid double wakes serialize in-flight rounds, cancel waits on stop, and survive throwing callbacks", async (t) => {
  t.mock.method(console, "warn", () => {});

  // Overlapping wake while round 1 is still running must never overlap execution.
  let running = 0;
  let maxRunning = 0;
  let starts = 0;
  const releases = [];
  const rounds = createWakeRounds(async () => {
    starts += 1;
    running += 1;
    maxRunning = Math.max(maxRunning, running);
    await new Promise((resolve) => releases.push(resolve));
    running -= 1;
  }, { rounds: 1, gapMs: 10 });

  const first = rounds.start();
  await settle();
  assert.equal(starts, 1);
  const second = rounds.start();
  await settle();
  // Second wake waits for the in-flight round instead of running concurrently.
  assert.equal(starts, 1);
  assert.equal(maxRunning, 1);
  releases.shift()();
  await settle();
  assert.equal(starts, 2);
  assert.equal(maxRunning, 1);
  releases.shift()();
  await Promise.all([first, second]);

  // Default pause resolves immediately when stop() aborts the active wait.
  let waitDone = false;
  const longWait = createWakeRounds(async () => {}, { rounds: 2, gapMs: 60_000 });
  const runningPromise = longWait.start().then(() => { waitDone = true; });
  await settle();
  longWait.stop();
  await runningPromise;
  assert.equal(waitDone, true);

  // Non-finite clock ticks, null sleptSince queries, and throwing wake callbacks do not crash or poison the watch.
  let tick = Date.parse("2026-07-30T08:00:00.000Z");
  const watch = createSleepWatch({ now: () => tick });
  t.after(() => watch.stop());
  const wakes = watchForWakes(async () => { throw new Error("boom"); }, { watch, rounds: 1 });
  t.after(() => wakes.stop());
  assert.equal(watch.sleptSince(null), false);
  assert.equal(watch.sleptSince(NaN), false);
  const beforeBad = tick;
  tick = NaN;
  assert.equal(watch.sleptSince(beforeBad), false);
  tick = beforeBad + 10 * MINUTE;
  assert.equal(watch.sleptSince(beforeBad), true);
  await settle();
});

test("a found tool that nobody is signed in to is looked at less and less often, and at once on a refresh", async (t) => {
  const mac = laptop();
  t.after(() => mac.watch.stop());
  const looks = [];
  let signedIn = false;
  const start = mac.now();
  const adapter = { id: "synthetic", name: "Synthetic AI", collect: async () => {
    looks.push((mac.now() - start) / MINUTE);
    return { id: "synthetic", state: "ready", windows: signedIn ? [{ id: "weekly", usedPercent: 1 }] : [], [LOOK_LESS_OFTEN]: !signedIn };
  } };
  const coordinator = coordinatorFor(mac);
  const minutes = async (count) => {
    for (let minute = 0; minute < count; minute += 1) {
      await coordinator.collect([adapter], {});
      mac.awake(MINUTE);
    }
  };
  await minutes(80);
  assert.deepEqual(looks, [0, 5, 15, 45, 75]);
  // Signed in at last: the refresh button does not wait for the half hour.
  signedIn = true;
  const [card] = await coordinator.collect([adapter], {}, { force: true });
  assert.equal(card.windows.length, 1);
  await minutes(11);
  assert.deepEqual(looks.slice(5), [80, 85, 90]);
});

test("a tool reported signed out by a wake does not take its ring away", async (t) => {
  const mac = laptop();
  t.after(() => mac.watch.stop());
  const ring = { id: "synthetic", state: "ready", windows: [{ id: "weekly", usedPercent: 1 }] };
  const signedOut = { id: "synthetic", state: "ready", windows: [], [LOOK_LESS_OFTEN]: true };
  const answers = [ring, signedOut, ring, signedOut, { id: "synthetic", state: "error", windows: [], message: "no answer" }];
  const adapter = { id: "synthetic", name: "Synthetic AI", collect: async () => answers.length > 1 ? answers.shift() : answers[0] };
  const coordinator = coordinatorFor(mac);
  const read = async () => (await coordinator.collect([adapter], {}))[0];
  assert.equal(await read(), ring);
  mac.sleep(9 * MINUTE);
  assert.equal(await read(), ring);
  mac.awake(15_000);
  assert.equal(await read(), ring);
  // Said again on an ordinary day, it is true, and no older ring comes back.
  mac.awake(6 * MINUTE);
  assert.equal(await read(), signedOut);
  mac.awake(6 * MINUTE);
  assert.equal((await read()).state, "error");
});

test("what was found without asking anyone is looked at again on the next round", async (t) => {
  const mac = laptop();
  t.after(() => mac.watch.stop());
  let calls = 0;
  let card = { id: "synthetic", state: "ready", windows: [{ id: "weekly", usedPercent: 1 }], message: null, [NOT_ASKED]: true };
  const adapter = { id: "synthetic", name: "Synthetic AI", collect: async () => { calls += 1; return card; } };
  const coordinator = coordinatorFor(mac);
  const round = async () => {
    mac.awake(MINUTE);
    return (await coordinator.collect([adapter], {}))[0];
  };
  for (let look = 1; look <= 3; look += 1) {
    await round();
    assert.equal(calls, look);
  }
  // Those figures bridge a first question that fails, as any reading does.
  card = { id: "synthetic", state: "error", windows: [], message: "no answer" };
  assert.match((await round()).message, /^Stale data/);
  // A sentence about what to do is not a reading, and is not repeated as one.
  card = { id: "synthetic", state: "ready", windows: [], message: "Open it once.", [NOT_ASKED]: true };
  mac.awake(3 * MINUTE);
  assert.equal((await round()).message, "Open it once.");
  card = { id: "synthetic", state: "error", windows: [], message: "no answer" };
  assert.equal((await round()).message, "no answer");
});
