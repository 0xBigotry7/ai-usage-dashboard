import assert from "node:assert/strict";
import test from "node:test";
import { createProviderRefreshCoordinator } from "../collector/provider-refresh.mjs";
import { createSleepWatch, createWakeRounds } from "../collector/sleep-watch.mjs";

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

function coordinatorFor(mac) {
  return createProviderRefreshCoordinator({
    now: mac.now,
    wait: async (milliseconds) => mac.awake(milliseconds),
    sleptSince: mac.watch.sleptSince,
  });
}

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
  const settle = () => new Promise((resolve) => setImmediate(resolve));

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
