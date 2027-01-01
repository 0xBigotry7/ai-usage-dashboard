// Every program on the computer can reach the collector's port. What changes the
// sync, the plan costs or Claude Code's settings needs a key that only its owner
// can read, and that is never sent.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs, { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ROUTE_METHODS } from "../collector/cloud-sync.mjs";
import { keyRefusal, localKey, localKeyFile, signature } from "../collector/local-key.mjs";
import { createWorkerFetchHarness, serveWorker } from "./cloud-service.mjs";

const skip = process.platform === "win32";
const root = fileURLToPath(new URL("..", import.meta.url));
const PATH = "/usr/bin:/bin";
const ANOTHER = "0123456789abcdef".repeat(4);

async function home(t) {
  const HOME = await mkdtemp(join(tmpdir(), "burnrings-key-"));
  t.after(() => rm(HOME, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return { HOME, PATH };
}
const mode = async path => (await lstat(path)).mode & 0o777;
const request = { method: "POST", url: "/api/cloud-sync/disconnect" }, body = '{"deleteCloudAccount":true}';
const answerTo = (given, env, changed = {}) =>
  keyRefusal({ ...request, ...changed, headers: given === undefined ? {} : { "x-usage-hub-signature": given } }, changed.body ?? body, env);

test("the key is made once, for its owner alone", { skip }, async t => {
  const env = await home(t);
  const file = localKeyFile(env), folder = dirname(file);
  await mkdir(folder, { mode: 0o755 });
  const key = await localKey(env);
  assert.match(key, /^[0-9a-f]{64}$/);
  assert.equal(await readFile(file, "utf8"), key);
  assert.deepEqual([await mode(folder), await mode(file)], [0o700, 0o600]);
  assert.equal(await localKey(env), key);
  assert.deepEqual(await readdir(folder), ["local-key"], "nothing is left beside it");

  // Another home has another one, also if the folder was moved to a disk without
  // hard links, like one formatted for Windows.
  const link = t.mock.method(fs, "link", () => Promise.reject(Object.assign(new Error("link"), { code: "ENOTSUP" })));
  syncBuiltinESMExports();
  t.after(() => { link.mock.restore(); syncBuiltinESMExports(); });
  const moved = await home(t);
  await mkdir(join(moved.HOME, "disk"), { mode: 0o755 });
  await symlink("disk", join(moved.HOME, ".usage-hub"));
  const other = await localKey(moved);
  assert.match(other, /^[0-9a-f]{64}$/);
  assert.notEqual(other, key);
  assert.equal(await mode(join(moved.HOME, "disk")), 0o700);
});

test("those who make one at the same moment end up with the same", { skip }, async t => {
  const env = await home(t);
  const all = () => Promise.all(Array.from({ length: 20 }, () => localKey(env)));
  assert.ok((await all()).every(Boolean));
  // Everybody reads it again for each request.
  assert.deepEqual([...new Set(await all())], [await readFile(localKeyFile(env), "utf8")]);
  assert.deepEqual(await readdir(dirname(localKeyFile(env))), ["local-key"]);
});

test("a key that others could have read or written is replaced", { skip }, async t => {
  const env = await home(t);
  const file = localKeyFile(env), elsewhere = join(env.HOME, "elsewhere");
  for (const [what, spoil] of Object.entries({
    "a link": async () => { await rename(file, elsewhere); await symlink(elsewhere, file); },
    "a link to nothing": async () => { await rm(file); await symlink("/nonexistent", file); },
    "a pipe": async () => { await rm(file); execFileSync("mkfifo", ["-m", "600", file]); },
    "readable by others": () => chmod(file, 0o644),
    "writable by others": () => chmod(file, 0o620),
    "somebody else's": () => t.mock.method(process, "getuid", () => 4_000_000, { times: 1 }),
    "cut short": key => writeFile(file, key.slice(1)),
    "too long": key => writeFile(file, `${key}\n`),
    "no key": () => writeFile(file, "g".repeat(64)),
  })) {
    const before = await localKey(env);
    await spoil(before);
    const key = await localKey(env);
    assert.match(key, /^[0-9a-f]{64}$/, what);
    assert.notEqual(key, before, what);
    assert.equal(await readFile(file, "utf8"), key, what);
    assert.ok((await lstat(file)).isFile(), what);
    assert.equal(await mode(file), 0o600, what);
    assert.equal(await localKey(env), key, what);
    if (what === "a link") assert.equal(await readFile(elsewhere, "utf8"), before, "what it pointed to is left alone");
  }
});

test("without a file of its own nothing is let through", { skip }, async t => {
  const env = await home(t);
  const key = await localKey(env);
  const closed = async (place, given) => {
    assert.equal(await localKey(place), null);
    const { status, code } = await answerTo(signature(given, request, body), place);
    assert.deepEqual([status, code], [503, "local_key_unavailable"]);
  };
  // All files are somebody else's.
  const owner = t.mock.method(process, "getuid", () => 4_000_000);
  await closed(env, key);
  owner.mock.restore();
  // Something lies where the key should, and is not ours to delete.
  const blocked = await home(t);
  const own = join(localKeyFile(blocked), "mine");
  await mkdir(dirname(own), { recursive: true });
  await writeFile(own, "kept");
  await closed(blocked, ANOTHER);
  assert.equal(await readFile(own, "utf8"), "kept");
  const noFolder = await home(t);
  await writeFile(join(noFolder.HOME, ".usage-hub"), "");
  await closed(noFolder, "");
});

test("what is sent fits one request for a minute, and is not the key", { skip }, async t => {
  const env = await home(t);
  const key = await localKey(env), now = Math.floor(Date.now() / 1000);
  // The app's own test expects the same.
  assert.equal(signature(ANOTHER, request, body, 1_800_000_000),
    "1800000000.1d2cfcf489aa7289284b6e795e51490571cbbbbed3ed740787bbfa827167dccb");
  const right = signature(key, request, body);
  assert.ok(!right.includes(key));
  for (const given of [right, signature(key, request, body, now - 45), signature(key, request, body, now + 45)]) {
    assert.equal(await answerTo(given, env), null);
  }
  // Whoever had the port before the collector could have caught such a request.
  for (const [what, given, changed] of [
    ["for another address", right, { url: "/api/cloud-sync/sync" }],
    ["for this address with a query", right, { url: `${request.url}?all` }],
    ["for another method", right, { method: "PUT" }],
    ["for another body", right, { body: '{"deleteCloudAccount":false}' }],
    ["too old", signature(key, request, body, now - 90)],
    ["too new", signature(key, request, body, now + 90)],
    ["with another time", right.replace(/^\d+/, String(now - 1))],
    ["with no time", right.replace(/^\d+/, "")],
    ["twice", `${right}, ${right}`],
    ["cut short", right.slice(0, -1)],
    ["not ASCII", `${right.slice(0, -2)}é`],
    ["the key itself", key],
    ["another key", signature(ANOTHER, request, body)],
    ["no key, which is what the app has where it can read none", signature("", request, body)],
  ]) {
    const { status, code, message } = await answerTo(given, env, changed);
    assert.deepEqual([status, code], [403, "local_key_wrong"], what);
    assert.match(message, /another user of this Mac or to another home folder/);
  }
  for (const none of [undefined, ""]) {
    const { status, code, message } = await answerTo(none, env);
    assert.deepEqual([status, code], [403, "local_key_missing"]);
    assert.match(message, /Update the app/);
  }
});

test("a key that was deleted is made again, and nobody else is blamed for it", { skip }, async t => {
  const env = await home(t);
  const file = localKeyFile(env);
  let given = signature(await localKey(env), request, body);
  for (const gone of [file, dirname(file)]) {
    await rm(gone, { recursive: true });
    const { status, code, message } = await answerTo(given, env);
    assert.deepEqual([status, code], [503, "local_key_unavailable"]);
    assert.match(message, /Try again\./);
    given = signature(await readFile(file, "utf8"), request, body);
    assert.equal(await answerTo(given, env), null);
  }
});

// --- A collector as it runs -------------------------------------------------

async function start(t, { HOME }, more = {}) {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  probe.close();
  await once(probe, "close");
  const env = { HOME, PATH, USAGE_HUB_PORT: String(port), USAGE_HUB_PROVIDERS: "claude", USAGE_HUB_DESKTOP: "1", ...more };
  const child = spawn(process.execPath, [join(root, "collector/server.mjs")], { env, stdio: ["ignore", "pipe", "pipe"] });
  t.after(async () => {
    child.kill("SIGKILL");
    if (child.exitCode === null && !child.signalCode) await once(child, "exit");
  });
  // All it says, in its answers and in its log.
  let said = "";
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", text => { said += text; });
  const ask = async (path, init) => {
    const answer = await fetch(`http://127.0.0.1:${port}${path}`, { redirect: "manual", ...init });
    const text = await answer.text();
    said += JSON.stringify([...answer.headers]) + text;
    return { status: answer.status, text, json: () => JSON.parse(text) };
  };
  const post = (path, sent, headers) => ask(path, { method: "POST", body: JSON.stringify(sent),
    headers: { "x-usage-hub-local": "sync", "content-type": "application/json", ...headers } });
  await until(() => ask("/healthz").then(({ status }) => status === 200, () => false), "the collector starts");
  return { ask, post, env, said: () => said };
}

async function until(done, what) {
  for (let tries = 0; tries < 400; tries += 1) {
    if (await done()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail(what);
}

const sign = (key, url, sent) => ({ "x-usage-hub-signature": signature(key, { method: "POST", url }, JSON.stringify(sent)) });
const syncs = Object.keys(ROUTE_METHODS).filter(path => ROUTE_METHODS[path] === "POST");
const CHANGES = ["/api/claude-line", "/api/subscriptions", ...syncs];
// What an app shows when it is refused. For plan costs that has always been `error`.
const shown = (path, answer) => answer.json()[path === "/api/subscriptions" ? "error" : "message"];

test("a collector changes something only with the key", { skip, timeout: 60_000 }, async t => {
  const env = await home(t);
  const harness = createWorkerFetchHarness();
  t.after(() => harness.close());
  const service = await serveWorker(t, harness);
  const settings = join(env.HOME, ".claude/settings.json");
  await mkdir(join(env.HOME, ".claude/projects"), { recursive: true });
  await writeFile(settings, "{}");
  await mkdir(join(env.HOME, ".usage-hub"));
  await writeFile(join(env.HOME, ".usage-hub/network-policy.json"), JSON.stringify({ version: 1, mode: "cloudSync", vendors: false }));
  const { ask, post, said, env: running } = await start(t, env, { USAGE_HUB_CLOUD_SYNC_ORIGIN: service.origin,
    USAGE_HUB_CLOUD_SYNC_ALLOW_LOCAL_HTTP: "1", USAGE_HUB_MUSE_FILE: join(env.HOME, "muse.json") });
  const key = await readFile(localKeyFile(env), "utf8");
  const asApp = (path, sent) => post(path, sent, sign(key, path, sent));

  // Signed in, with a plan and with a line to add, there is something to lose.
  const signedIn = await asApp("/api/cloud-sync/register", { handle: "Owner", deviceLabel: "Mac mini" });
  assert.equal(signedIn.status, 201);
  assert.ok(signedIn.json().recoveryCode);
  const plan = { id: "max", provider: "claude", kind: "subscription", periods: [] };
  assert.equal((await asApp("/api/subscriptions", { version: 1, entries: [plan] })).status, 200);
  const status = async () => (await ask("/api/cloud-sync/status")).json();
  await until(async () => (await status()).lastSyncAt, "the first sync");
  const state = async () => {
    const { connected, handle, autoSync, includeQuota, deviceLabel, devices } = await status();
    return { connected, handle, autoSync, includeQuota, deviceLabel, devices: devices.length,
      accounts: harness.sqlite.prepare("SELECT COUNT(*) AS n FROM sync_accounts").get().n,
      plans: (await ask("/api/subscriptions")).json().entries.map(({ id }) => id),
      settings: await readFile(settings, "utf8") };
  };
  const before = await state();
  assert.deepEqual(before, { connected: true, handle: "Owner", autoSync: true, includeQuota: true, deviceLabel: "Mac mini",
    devices: 1, accounts: 1, plans: ["max"], settings: "{}" });

  // A new address below /api/cloud-sync/ is tried here by itself, unless it is one
  // for reading; those are named, so that none of them changes anything.
  assert.deepEqual(Object.keys(ROUTE_METHODS).filter(path => !syncs.includes(path)),
    ["status", "providers", "merged", "oauth/callback", "oauth/done"].map(name => `/api/cloud-sync/${name}`));
  assert.ok(syncs.length > 13);
  const harm = { deleteCloudAccount: true, autoSync: false, includeQuota: false, deviceLabel: "Theirs", handle: "Theirs",
    provider: "github", replace: true, byItself: true, version: 1, entries: [] };
  for (const path of CHANGES) {
    for (const [headers, words] of [
      [{}, /Update the app/],
      [sign(ANOTHER, path, harm), /another user/],
      // Caught by a program that had the port before, and used for something else.
      [sign(key, path, {}), /another user/],
      [sign(key, "/api/cloud-sync/status", harm), /another user/],
    ]) {
      const answer = await post(path, harm, headers);
      assert.equal(answer.status, 403, path);
      assert.match(shown(path, answer), words, path);
    }
    // Nor with the key, if it comes from a web page.
    for (const headers of [{ origin: "https://example.com" }, { "sec-fetch-site": "cross-site" }]) {
      const answer = await post(path, harm, { ...sign(key, path, harm), ...headers });
      assert.deepEqual([answer.status, answer.json().error], [403, "origin_not_allowed"], path);
    }
  }
  assert.deepEqual(await state(), before);

  // What only shows something, and the way back from the browser, need none.
  const due = (await ask("/api/claude-line")).json().claude.byItself;
  for (const path of ["status", "providers", "merged"]) assert.equal((await ask(`/api/cloud-sync/${path}`)).status, 200, path);
  const { url } = (await asApp("/api/cloud-sync/oauth/start", { provider: "github" })).json();
  const back = new URL(new URL(url).searchParams.get("callbackUrl"));
  assert.equal(back.pathname, "/api/cloud-sync/oauth/callback");
  const returned = await ask(`${back.pathname}${back.search}&error=access_denied`);
  assert.equal(returned.status, 303);
  assert.equal((await ask("/api/cloud-sync/oauth/done")).status, 200);

  // With the key each is answered: done, or refused for a reason of its own.
  for (const path of CHANGES) {
    const answer = await asApp(path, {});
    assert.ok(answer.status < 500 && !/local collector/.test(answer.text), `${path}: ${answer.status} ${answer.text}`);
  }
  assert.equal((await status()).connected, false, "signed out with the last of them");
  // This computer may have an organization's rules; then there is no line to add.
  if (due) assert.equal((await asApp("/api/claude-line", { byItself: true })).json().state, "on");
  else t.diagnostic("no line to add on this computer");

  // And nobody is told what it is.
  for (const path of ["/healthz", "/muse", "/league/", "/api/usage", "/api/history", "/api/sources", "/api/resets", "/api/widget", "/api/cost",
    "/api/subscriptions", "/api/outbound-inspector", "/api/fleet/summary", "/api/export?format=json", "/api/export?format=bundle"]) {
    assert.equal((await ask(path)).status, 200, path);
  }
  for (const words of [["doctor"], ["status"], ["inspect-outbound", "--port", running.USAGE_HUB_PORT]]) {
    const { stdout, stderr } = spawnSync(process.execPath, [join(root, "bin/cli.mjs"), ...words], { env: running, encoding: "utf8" });
    assert.ok(stdout || stderr, words[0]);
    assert.ok(!`${stdout}${stderr}`.includes(key), words[0]);
  }
  assert.ok(!said().includes(key), "in an answer or the log");
  assert.ok(!JSON.stringify(harness.requests).includes(key), "sent to the service");
  for (const entry of await readdir(env.HOME, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    if (entry.isFile() && path !== localKeyFile(env)) assert.ok(!(await readFile(path, "latin1")).includes(key), path);
  }
});

test("two collectors of one user go by one key, and a later start keeps it", { skip, timeout: 60_000 }, async t => {
  const env = await home(t);
  // One folder cannot have two collectors, so the second keeps its data apart.
  const two = await Promise.all([start(t, env), start(t, env, { USAGE_HUB_DATA_DIR: join(env.HOME, "apart") })]);
  const key = await readFile(localKeyFile(env), "utf8"), path = "/api/cloud-sync/oauth/cancel";
  for (const { post } of [...two, await start(t, env, { USAGE_HUB_DATA_DIR: join(env.HOME, "later") })]) {
    assert.equal((await post(path, {}, sign(key, path, {}))).status, 200);
    assert.equal((await post(path, {}, sign(ANOTHER, path, {}))).status, 403);
  }
  assert.equal(await readFile(localKeyFile(env), "utf8"), key);
});

test("without a place for the key the collector runs, and changes nothing", { skip, timeout: 60_000 }, async t => {
  const env = await home(t);
  await mkdir(join(localKeyFile(env), "mine"), { recursive: true });
  const { ask, post, said } = await start(t, env);
  assert.match(said(), /local-key/);
  for (const path of CHANGES) {
    for (const key of ["", ANOTHER]) {
      const answer = await post(path, {}, sign(key, path, {}));
      assert.equal(answer.status, 503, path);
      assert.match(shown(path, answer), /^The local collector could not read a file it needs in ~\/\.usage-hub/);
      assert.ok(!answer.text.includes(env.HOME));
    }
  }
  for (const path of ["/api/usage", "/api/sources", "/api/claude-line", "/api/cloud-sync/status"]) assert.equal((await ask(path)).status, 200, path);
  assert.equal((await ask("/api/refresh", { method: "POST" })).status, 200);
});
