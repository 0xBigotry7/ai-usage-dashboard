import assert from "node:assert/strict";
import { mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createRemoteSnapshotReader } from "../collector/providers/remote-snapshot.mjs";
import { widgetSnapshot } from "../collector/desktop-preferences.mjs";

const minute = 60_000;
const start = Date.parse("2030-01-01T12:00:00Z");
const response = (status, headers = {}) => new Response(null, { status, headers });
const good = (updatedAt = start, id = "antigravity") => Response.json({ providers: [{
  id, name: id, state: "ready", updatedAt: new Date(updatedAt).toISOString(),
  windows: [{ id: "weekly", usedPercent: 12, resetsAt: "2030-01-03T12:00:00Z" }],
}] });

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), "hosted-read-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "view-code");
  await writeFile(path, "viewer-A");
  const env = { USAGE_HUB_CLOUD_URL: "https://example.test", USAGE_HUB_VIEW_CODE_FILE: path };
  const f = {
    path, env, now: start, wake: 0, logins: [], reads: [], warnings: [], changes: [],
    login: code => response(200, { "Set-Cookie": "viewer=" + code + "; HttpOnly" }),
    read: () => good(),
  };
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(options.redirect, "manual");
    if (url.endsWith("/api/session")) {
      const { code } = JSON.parse(options.body);
      f.logins.push(code);
      return f.login(code);
    }
    assert.equal(url, "https://example.test/api/usage");
    f.reads.push({ time: (f.now - start) / minute, cookie: options.headers.Cookie });
    return f.read(options.signal);
  });
  f.reader = createRemoteSnapshotReader({
    now: () => f.now, warn: warning => f.warnings.push(warning),
    watch: { sleptSince: time => f.wake >= time },
    onChange: providers => f.changes.push(providers.map(p => p.id)),
  });
  f.tick = (minutes, force = false) => {
    f.now = start + minutes * minute;
    return f.reader.run(env, { force });
  };
  return f;
}

test("a working viewer recovers from sustained 403s on its own without renewing or retiming the quota", async t => {
  const f = await setup(t);
  await f.tick(0);
  f.read = () => response(403, { "x-debug": "viewer-secret" });
  for (let i = 1; i <= 15; i++) await f.tick(i);
  assert.deepEqual(f.reads.map(r => r.time), [0, 1, 3, 7, 12]);
  assert.equal(f.reader.status.kind, "read_denied");
  assert.equal(f.reader.status.failures, 4);
  assert.equal(f.reader.status.retryAt, new Date(start + 17 * minute).toISOString());
  assert.equal(f.warnings.length, 1);
  assert.doesNotMatch(JSON.stringify([f.reader.status, f.warnings, f.reader.providers]), /viewer-secret|viewer-A/);
  assert.equal(f.reader.providers[0].updatedAt, new Date(start).toISOString());
  assert.equal(widgetSnapshot(f.reader, true, f.now).pools[0].stale, true);
  f.read = () => good(f.now);
  await f.tick(16);
  await f.tick(17);
  assert.deepEqual(f.logins, ["viewer-A"]);
  assert.ok(f.reads.every(r => r.cookie === "viewer=viewer-A"));
  assert.equal(widgetSnapshot(f.reader, true, f.now).pools[0].stale, false);
  assert.deepEqual(f.reader.status, { okAt: new Date(f.now).toISOString(), error: null });
  assert.equal(f.reader.providers[0].message, null);
  await f.tick(18);
  assert.equal(f.reads.at(-1).time, 18);
});

test("an interrupted read can recover on wake, but a server reply is not a sleep", async t => {
  const f = await setup(t);
  await f.tick(0);
  f.read = () => { throw new DOMException("timed out", "TimeoutError"); };
  for (let i = 1; i <= 10; i++) await f.tick(i);
  assert.equal(f.reader.status.kind, "network");
  assert.deepEqual(f.reads.map(r => r.time), [0, 1, 3, 7]);
  f.wake = start + 11 * minute;
  f.read = () => response(503);
  await f.tick(11);
  assert.equal(f.reader.status.kind, "unavailable");
  f.wake = start + 12 * minute;
  f.read = () => good(f.now);
  await f.tick(12);
  assert.equal(f.reads.length, 5);
  await f.tick(16);
  assert.equal(f.reader.status.error, null);
  assert.equal(f.logins.length, 1);
});

test("Retry-After dates and seconds hold even under forced refresh, wake and long delays", async t => {
  const f = await setup(t);
  await f.tick(0);
  f.read = () => response(429, { "Retry-After": "5400" });
  await f.tick(1);
  f.wake = start + 90 * minute;
  await f.tick(90, true);
  assert.equal(f.reads.length, 2);
  f.read = () => response(403, { "Retry-After": new Date(start + 111 * minute).toUTCString() });
  await f.tick(91);
  await f.tick(110, true);
  assert.equal(f.reads.length, 3);
  f.read = () => good(f.now);
  await f.tick(111);
  assert.equal(f.reader.status.error, null);
  assert.equal(f.reads.length, 4);
  assert.equal(f.logins.length, 1);
});

test("a challenge, cold 403 or rejected viewer code keeps long backoff and does not cause a login loop", async t => {
  for (const kind of ["challenge", "http", "session"]) {
    await t.test(kind, async t => {
      const f = await setup(t);
      if (kind === "challenge") await f.tick(0);
      if (kind === "session") f.login = () => response(403);
      f.read = () => response(403, kind === "challenge" ? { "cf-mitigated": "challenge" } : {});
      for (let i = 1; i <= 44; i++) await f.tick(i);
      assert.equal(f.reader.status.kind, kind);
      assert.equal(f.reader.status.retryAt, new Date(start + 61 * minute).toISOString());
      assert.equal(f.logins.length, kind === "session" ? 5 : 1);
      assert.equal(f.reader.providers.length, kind === "challenge" ? 1 : 0);
    });
  }
});

test("401 renews only the dashboard viewer once and honors a login cooldown", async t => {
  const f = await setup(t);
  await f.tick(0);
  f.read = () => response(401);
  await f.tick(1);
  assert.equal(f.logins.length, 2);
  assert.equal(f.reads.length, 3);
  f.login = () => response(429, { "Retry-After": "600" });
  await f.tick(3);
  await f.tick(12, true);
  assert.equal(f.logins.length, 3);
  assert.equal(f.reader.status.kind, "rate_limit");
});

test("replacing or removing the code during cooldown cannot reuse a cookie or stale account", async t => {
  const f = await setup(t);
  await f.tick(0);
  f.read = () => response(403, { "Retry-After": "1200" });
  await f.tick(1);
  await writeFile(f.path, "viewer-B");
  await f.tick(2);
  assert.equal(f.reads.at(-1).cookie, "viewer=viewer-B");
  assert.deepEqual(f.reader.providers, []);
  assert.equal(f.reader.status.okAt, null);
  f.read = () => good(f.now, "new");
  await f.tick(22);
  assert.equal(f.reader.providers[0].id, "new");
  await unlink(f.path);
  await f.tick(23);
  assert.deepEqual(f.reader.providers, []);
  assert.doesNotMatch(f.reader.status.error, /view-code|viewer-B/);
  await writeFile(f.path, "viewer-C");
  await f.tick(24);
  assert.equal(f.reads.at(-1).cookie, "viewer=viewer-C");
  f.env.USAGE_HUB_CLOUD_URL = "http://invalid.test";
  await f.tick(25);
  assert.deepEqual(f.reader.providers, []);
  f.env.USAGE_HUB_CLOUD_URL = "";
  await f.tick(26);
  assert.equal(f.reader.status.error, null);
});

test("late responses cannot republish a removed viewer, even when the transport ignores abort", async t => {
  const f = await setup(t);
  const started = Promise.withResolvers();
  const delayed = Promise.withResolvers();
  f.read = signal => { started.resolve(signal); return delayed.promise; };
  const first = f.tick(0);
  const signal = await started.promise;
  await f.tick(1, true);
  assert.equal(f.reads.length, 1);
  await writeFile(f.path, "viewer-B");
  f.read = () => good(f.now, "second");
  await f.tick(2);
  assert.equal(signal.aborted, true);
  delayed.resolve(good(start, "first"));
  await first;
  assert.equal(f.reader.providers[0].id, "second");
  assert.deepEqual(f.changes, [["second"]]);
  f.reader.clear();
  assert.deepEqual(f.reader.providers, []);
  await f.tick(3);
  assert.deepEqual(f.logins, ["viewer-A", "viewer-B", "viewer-B"]);
});

test("a slow background read does not block local work or publish after a code edit between rounds", { timeout: 3000 }, async t => {
  const f = await setup(t);
  const started = Promise.withResolvers();
  const delayed = Promise.withResolvers();
  const changed = Promise.withResolvers();
  f.reader = createRemoteSnapshotReader({ onChange: providers => changed.resolve(providers) });
  f.read = () => { started.resolve(); return delayed.promise; };
  await f.reader.run(f.env, { background: true });
  await started.promise;
  await writeFile(f.path, "viewer-B");
  delayed.resolve(good(start, "old"));
  assert.deepEqual(await changed.promise, []);
  assert.deepEqual(f.reader.status, { okAt: null, error: null });
  assert.deepEqual(f.reader.providers, []);
});

test("an expired session with a cooldown is replaced once after the wait", async t => {
  const f = await setup(t);
  await f.tick(0);
  f.read = () => response(401, { "Retry-After": "600" });
  await f.tick(1);
  await f.tick(10, true);
  assert.equal(f.logins.length, 1);
  f.login = () => response(200, { "Set-Cookie": "viewer=fresh" });
  f.read = () => good(f.now);
  await f.tick(11);
  assert.equal(f.logins.length, 2);
  assert.equal(f.reads.at(-1).cookie, "viewer=fresh");
  assert.equal(f.reader.status.error, null);
});

test("temporary viewer-service failures can recover without a manual refresh", async t => {
  const f = await setup(t);
  f.login = () => response(503);
  for (let i = 0; i <= 10; i++) await f.tick(i);
  assert.equal(f.logins.length, 3);
  assert.equal(f.reader.status.kind, "unavailable");
  f.login = () => response(200, { "Set-Cookie": "viewer=fresh" });
  await f.tick(11);
  assert.equal(f.reader.status.error, null);
  assert.equal(f.reads.length, 1);
});

test("a challenge returned with 401 does not trigger an immediate login or a forced retry", async t => {
  const f = await setup(t);
  await f.tick(0);
  f.read = () => response(401, { "cf-mitigated": "challenge" });
  await f.tick(1);
  await f.tick(2, true);
  assert.equal(f.reader.status.kind, "challenge");
  assert.equal(f.logins.length, 1);
  assert.equal(f.reads.length, 2);
});
