import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { _clearLocalTokenLogCache } from "../collector/local-token-logs.mjs";
import { collectLocalProviders } from "../collector/providers/index.mjs";
import { collectKimiUsage } from "../collector/providers/kimi.mjs";

// Kimi Code signs in for about 15 minutes at a time and renews that itself
// while it is open. These are the states BurnRings finds it in. The sign-ins,
// people and answers are made up, and no request leaves the test.
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const COM = "kimi-code.json";
// Kimi Code names the file of its other site after that site's addresses.
const AI = `kimi-code-env-${createHash("sha256").update(JSON.stringify({
  oauthHost: "https://auth.kimi.ai", baseUrl: "https://api.kimi.ai/coding/v1",
})).digest("hex").slice(0, 16)}.json`;
const OLD = "Open Kimi Code again to update.";
const OPEN_ONCE = "Open Kimi Code once and the remaining quota appears here.";
const SIGN_IN = "Kimi Code is not signed in. Open it and sign in with /login, or enter a Kimi Code API key.";

const token = (user, id = "1") => [{ alg: "none" }, { user_id: user, jti: id }, "synthetic"]
  .map((part) => Buffer.from(typeof part === "string" ? part : JSON.stringify(part)).toString("base64url")).join(".");

async function machine(t, answer) {
  _clearLocalTokenLogCache();
  const HOME = await mkdtemp(join(tmpdir(), "burnrings-kimi-"));
  t.after(() => rm(HOME, { recursive: true, force: true }));
  const start = Date.now();
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const requests = [];
  globalThis.fetch = async (url, { headers } = {}) => {
    requests.push({ host: new URL(url).hostname, headers: Object.fromEntries(new Headers(headers)) });
    return answer?.() ?? Response.json({ usages: {
      limit_5h: { used_ratio: 0.1, reset_time: new Date(start + 2 * HOUR).toISOString() },
      limit_7d: { used_ratio: 0.45, reset_time: new Date(start + 80 * HOUR).toISOString() },
    } });
  };
  const put = async (path, content) => {
    await mkdir(dirname(join(HOME, path)), { recursive: true });
    await writeFile(join(HOME, path), typeof content === "string" ? content : JSON.stringify(content), { mode: 0o600 });
  };
  return {
    HOME, start, requests, put,
    signIn: (file, { user = "one", minutes = 15, id, access = token(user, id) } = {}) =>
      put(`.kimi-code/credentials/${file}`, {
        access_token: access, refresh_token: "synthetic-refresh", expires_at: (start + minutes * MINUTE) / 1000, expires_in: 900,
      }),
    log: (age = MINUTE) => put(".kimi-code/sessions/chat/wire.jsonl", `${JSON.stringify({
      type: "usage.record", time: start - age, model: "kimi-k3.1-pro", usage: { inputOther: 300, inputCacheRead: 700, output: 200 },
    })}\n`),
    read: (minutes = 0, env = {}) => collectKimiUsage({ HOME, PATH: "/usr/bin:/bin", ...env }, { now: start + minutes * MINUTE }),
  };
}

const used = (card) => card.windows.map(({ id, usedPercent }) => [id, usedPercent]);
const total = (card) => card.tokenUsage?.totalTokens ?? null;

test("the request says it is BurnRings, and nothing in it passes for Kimi's own program", async (t) => {
  const mac = await machine(t);
  await mac.signIn(COM);
  await mac.put(".kimi-code/device_id", "synthetic-device");
  assert.equal((await mac.read()).state, "ready");
  await mac.read(0, { KIMI_CODE_API_KEY: "synthetic-key" });
  assert.equal(mac.requests.length, 2);
  for (const { headers } of mac.requests) {
    assert.deepEqual(Object.keys(headers).sort(), ["accept", "authorization", "user-agent"]);
    assert.match(headers["user-agent"], /^AI-Usage-Dashboard\/\d/);
    assert.ok(!JSON.stringify(headers).includes("synthetic-device"));
  }
});

test("when the sign-in has run out, the last figures stay, with their own time and what renews them", async (t) => {
  const mac = await machine(t);
  await mac.log();
  await mac.signIn(COM);
  const live = await mac.read();
  assert.deepEqual(used(live), [["five_hour", 10], ["weekly", 45]]);
  // A sign-in that works is nothing to warn about.
  assert.deepEqual([live.message, live.passive], [null, undefined]);

  // Kimi Code was closed; nobody is asked. Every reading below is made from
  // the disk alone, as it is after BurnRings was started again.
  await mac.signIn(COM, { minutes: -1 });
  for (const [minutes, message] of [[5, null], [20, OLD]]) {
    const card = await mac.read(minutes);
    assert.deepEqual([card.state, card.sourceKind, card.updatedAt, card.message], ["ready", "local_cache", live.updatedAt, message]);
    // Nobody asks now, so their age is no fault.
    assert.equal(card.passive, true);
    assert.deepEqual(used(card), used(live));
    assert.equal(total(card), 1_200);
  }
  // A limit that has been reset since is not known any more.
  assert.deepEqual(used(await mac.read(3 * 60)), [["weekly", 45]]);
  const over = await mac.read(81 * 60);
  assert.deepEqual([over.state, over.sourceKind, over.windows, over.message], ["ready", "session_logs", [], OPEN_ONCE]);
  // Nor is another account shown the figures of the one before it.
  await mac.signIn(COM, { user: "two", minutes: -1 });
  assert.deepEqual([(await mac.read(5)).windows, (await mac.read(5)).message], [[], OPEN_ONCE]);
  assert.equal(mac.requests.length, 1);

  // Opened again, it is asked again.
  await mac.signIn(COM, { minutes: 40 });
  assert.equal((await mac.read(25)).updatedAt, new Date(mac.start + 25 * MINUTE).toISOString());
  assert.equal(mac.requests.length, 2);
});

test("a sign-in that does not name its user keeps its figures, and they are not lent to the next one", async (t) => {
  const mac = await machine(t);
  await mac.signIn(COM, { access: "synthetic-opaque-one" });
  const live = await mac.read();
  await mac.signIn(COM, { access: "synthetic-opaque-one", minutes: -1 });
  assert.deepEqual(used(await mac.read(5)), used(live));
  await mac.signIn(COM, { access: "synthetic-opaque-two", minutes: -1 });
  assert.deepEqual(used(await mac.read(5)), []);
});

test("the last figures are kept for this user alone, without the sign-in or whose it is", async (t) => {
  const mac = await machine(t);
  await mac.signIn(COM, { user: "synthetic-person" });
  await mac.read();
  const path = join(mac.HOME, ".usage-hub/kimi-last-reading.json");
  if (process.platform !== "win32") assert.equal((await stat(path)).mode & 0o777, 0o600);
  const text = await readFile(path, "utf8");
  assert.deepEqual(Object.keys(JSON.parse(text)).sort(), ["account", "updatedAt", "version", "windows"]);
  for (const secret of [token("synthetic-person"), "synthetic-refresh", "synthetic-person"]) assert.ok(!text.includes(secret));
  assert.deepEqual(await readdir(dirname(path)), ["kimi-last-reading.json"], "nothing half-written is left");
  // Damaged by something else, it is as good as absent.
  await mac.signIn(COM, { user: "synthetic-person", minutes: -1 });
  for (const damage of ["", "null", "[]", "{}", text.slice(0, -9), text.replace('"version":1', '"version":2'),
    JSON.stringify({ ...JSON.parse(text), windows: [null, 1, {}] }), JSON.stringify({ ...JSON.parse(text), updatedAt: "2999-01-01T00:00:00Z" })]) {
    await writeFile(path, damage);
    assert.deepEqual((await mac.read(5)).windows, [], damage.slice(0, 40));
  }
  // A key does not run out, so nothing is kept for it.
  await rm(path);
  await mac.read(0, { KIMI_CODE_API_KEY: "synthetic-key" });
  await assert.rejects(stat(path), { code: "ENOENT" });
});

test("found with a sign-in that has run out, Kimi Code only has to be opened, and is looked at every round", async (t) => {
  const mac = await machine(t);
  await collectLocalProviders({ HOME: mac.HOME }, { quiet: true, limitProviders: [] });
  await mac.signIn(COM, { minutes: -600 });
  const round = async (options = {}) =>
    (await collectLocalProviders({ HOME: mac.HOME, PATH: "/usr/bin:/bin" }, { quiet: true, limitProviders: ["kimi"], ...options }))[0];
  const bare = await round();
  // Not "Needs setup": there is nothing to enter.
  assert.deepEqual([bare.state, bare.sourceKind, bare.message], ["needs_configuration", "local_cache", OPEN_ONCE]);
  await mac.log();
  _clearLocalTokenLogCache();
  const counted = await round();
  assert.deepEqual([counted.state, counted.sourceKind, total(counted), counted.message], ["ready", "session_logs", 1_200, OPEN_ONCE]);
  assert.equal(mac.requests.length, 0);
  // Kimi Code was opened. The next round shows the ring, not one in five minutes.
  await mac.signIn(COM);
  assert.deepEqual(used(await round()), [["five_hour", 10], ["weekly", 45]]);
  // From here on Kimi is asked by the clock again.
  await round();
  assert.equal(mac.requests.length, 1);
});

test("a kimi.ai sign-in is found too, and each sign-in goes to its own site only", async (t) => {
  assert.equal(AI, "kimi-code-env-0e4f99c69cc27850.json");
  const mac = await machine(t);
  const asked = async (minutes = 0, env) => {
    mac.requests.length = 0;
    const { state } = await mac.read(minutes, env);
    return mac.requests.map(({ host, headers }) => [host, headers.authorization]).concat(mac.requests.length ? [] : [state]);
  };
  await mac.signIn(AI, { id: "ai" });
  const [ai, com] = ["ai", "com"].map((id) => `Bearer ${token("one", id)}`);
  assert.deepEqual(await asked(), [["api.kimi.ai", ai]]);
  // With both, the one that still works; then the one renewed last.
  await mac.signIn(COM, { id: "com", minutes: -5 });
  assert.deepEqual(await asked(), [["api.kimi.ai", ai]]);
  await mac.signIn(COM, { id: "com", minutes: 30 });
  assert.deepEqual(await asked(), [["api.kimi.com", com]]);
  // An address of the user's own picks the site.
  assert.deepEqual(await asked(0, { KIMI_CODE_BASE_URL: "https://api.kimi.ai/coding/v1" }), [["api.kimi.ai", ai]]);
  assert.deepEqual(await asked(0, { KIMI_CODE_BASE_URL: "https://api.kimi.com" }), [["api.kimi.com", com]]);
  await rm(join(mac.HOME, ".kimi-code/credentials", AI));
  assert.deepEqual(await asked(0, { KIMI_CODE_BASE_URL: "https://api.kimi.ai" }), ["needs_configuration"]);
});

test("signed out, refused and never signed in each say what to do, and only a key's own fault mentions the key", async (t) => {
  const refuse = () => Response.json({ error: "unauthorized" }, { status: 401 });
  const mac = await machine(t, refuse);
  await mac.log();
  assert.deepEqual(await mac.read().then(({ state, message }) => [state, message]), ["needs_configuration", SIGN_IN]);
  // What Kimi Code leaves when Kimi has taken a sign-in back.
  await mac.signIn(COM, { access: "" });
  const revoked = await mac.read();
  assert.deepEqual([revoked.state, revoked.message, total(revoked)], ["auth_error", SIGN_IN, 1_200]);
  assert.equal(mac.requests.length, 0);
  await mac.signIn(COM);
  assert.deepEqual(await mac.read().then(({ state, message }) => [state, message]),
    ["auth_error", "Kimi did not accept the saved sign-in. Open Kimi Code once to renew it."]);
  assert.deepEqual(await mac.read(0, { KIMI_CODE_API_KEY: "synthetic-key" }).then(({ state, message }) => [state, message]),
    ["auth_error", "Kimi Code API key is not usable. Check KIMI_CODE_API_KEY."]);
});
