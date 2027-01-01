import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, utimes, writeFile } from "node:fs/promises";
import { Agent, request } from "node:http";
import { connect, createServer } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { createPolicyReader, policyFile } from "../collector/network-policy.mjs";
import { escapeHtml, localInputDate } from "../collector/muse-form.mjs";
import { signed } from "./signed.mjs";

// The collector as it really runs: its own process, with a home directory that
// has no sign-in, no key and no log in it, so nothing is asked of any vendor.
// The one thing added is a clock that a test can put to sleep.
const serverPath = fileURLToPath(new URL("../collector/server.mjs", import.meta.url));
const closedLid = new URL("./closed-lid.mjs", import.meta.url).href;

async function freePort() {
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function startCollector(t, { fixtureHome, desktop, settings = desktop && JSON.stringify({ version: 1, ...desktop }), env = {} } = {}) {
  const home = fixtureHome ?? await mkdtemp(join(tmpdir(), "usage-hub-server-"));
  await mkdir(join(home, ".usage-hub"), { recursive: true });
  if (settings) await writeFile(join(home, ".usage-hub", "desktop-connections.json"), settings);
  const port = await freePort();
  const child = spawn(process.execPath, ["--import", closedLid, serverPath], {
    env: { HOME: home, PATH: process.env.PATH, TEST_FETCH_LOG: join(home, "requests.log"), USAGE_HUB_PORT: String(port), USAGE_HUB_PROVIDERS: "muse", ...env },
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  t.after(async () => {
    child.kill("SIGKILL");
    if (!fixtureHome) await rm(home, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => {
    child.once("message", resolve);
    child.once("exit", (code) => reject(new Error(`collector exited with ${code}`)));
  });
  // `fetch` tidies a URL and sets Host itself; these tests need neither.
  const ask = (path, { method = "GET", headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const outgoing = request({ host: "127.0.0.1", port, path, method, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (answer) => {
      let text = "";
      answer.setEncoding("utf8");
      answer.on("data", (chunk) => { text += chunk; });
      answer.on("end", () => resolve({ status: answer.statusCode, headers: answer.headers, text }));
    });
    outgoing.on("error", reject);
    outgoing.end(body);
  });
  const sleep = (milliseconds) => new Promise((resolve) => {
    child.once("message", resolve);
    child.send(milliseconds);
  });
  return { ask, child, home, port, sleep };
}

test("an update drains the in-flight CLI before a replacement collector reuses its profile", { skip: process.platform === "win32" }, async t => {
  const home = await mkdtemp(join(tmpdir(), "usage-hub-upgrade-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const config = join(home, ".usage-hub");
  const bin = join(home, "test-codex");
  const profile = join(home, "existing-login");
  const settings = JSON.stringify({ version: 1, sources: {
    codex: { mode: "on", values: { USAGE_HUB_CODEX_BIN: bin, CODEX_HOME: profile } },
  } });
  await mkdir(config);
  await mkdir(profile);
  await writeFile(join(profile, "marker"), "signed-in");
  await writeFile(join(config, "desktop-connections.json"), settings);
  await writeFile(join(config, "network-policy.json"), JSON.stringify({ version: 1, mode: "localAndFeeds", vendors: true }));
  // No reply until shutdown. Simulate a tool finishing its own writes after EOF.
  await writeFile(bin, [
    "#!" + process.execPath,
    'const fs = require("node:fs");',
    "const root = process.env.CODEX_HOME;",
    'if (fs.readFileSync(root + "/marker", "utf8") !== "signed-in") process.exit(1);',
    'const log = value => fs.appendFileSync(root + "/events", value);',
    'process.stdin.once("end", () => setTimeout(() => log("closed "), 150));',
    'process.stdin.once("data", () => log("started "));',
  ].join("\n"), { mode: 0o700 });
  const events = () => readFile(join(profile, "events"), "utf8").catch(() => "");
  for (let i = 0; i < 2; i++) {
    const { child } = await startCollector(t, {
      fixtureHome: home, env: { USAGE_HUB_PROVIDERS: "codex", USAGE_HUB_DESKTOP: "1" },
    });
    const prior = "started closed ".repeat(i);
    const limit = Date.now() + 5_000;
    while (await events() === prior && Date.now() < limit) await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(await events(), prior + "started ");
    const exited = once(child, "exit");
    child.kill("SIGTERM");
    assert.equal((await exited)[0], 0);
    assert.equal(await events(), prior + "started closed ");
    assert.equal(await readFile(join(profile, "marker"), "utf8"), "signed-in");
    assert.equal(await readFile(join(config, "desktop-connections.json"), "utf8"), settings);
  }
});

test("the collector does not start on a port another program answers on", async (t) => {
  // On every address, as an OpenTelemetry collector holds its port (4317 too).
  // macOS would still let 127.0.0.1 be bound, and this program's local
  // traffic would then arrive at the collector.
  const other = createServer();
  await new Promise((resolve) => other.listen(0, "0.0.0.0", resolve));
  const home = await mkdtemp(join(tmpdir(), "usage-hub-server-"));
  t.after(() => {
    other.close();
    return rm(home, { recursive: true, force: true });
  });
  const child = spawn(process.execPath, [serverPath], {
    env: { HOME: home, PATH: process.env.PATH, USAGE_HUB_PORT: String(other.address().port), USAGE_HUB_PROVIDERS: "none" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  t.after(() => child.kill("SIGKILL"));
  let said = "";
  child.stderr.setEncoding("utf8").on("data", (text) => { said += text; });
  const [code] = await once(child, "exit");
  assert.equal(code, 1);
  assert.match(said, new RegExp(`Port ${other.address().port} is already in use`));
});

test("the collector stops when asked, even with a request half sent", async (t) => {
  const { child, port } = await startCollector(t);
  const stalled = connect(port, "127.0.0.1");
  t.after(() => stalled.destroy());
  await once(stalled, "connect");
  stalled.write(`GET /healthz HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nX-Slow: `);
  // Give the collector the time to see the bytes.
  await new Promise((resolve) => setTimeout(resolve, 100));
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  let timer;
  const tooLong = new Promise((resolve) => { timer = setTimeout(resolve, 6_000, ["still running"]); });
  const [code] = await Promise.race([exited, tooLong]);
  clearTimeout(timer);
  assert.equal(code, 0);
});

test("the snapshot says how often a round is due", async (t) => {
  // A client can then tell a collector set to a long interval from a stuck one.
  const { ask } = await startCollector(t, { env: { USAGE_HUB_POLL_INTERVAL_MS: "600000" } });
  const usage = async (options) => JSON.parse((await ask(options ? "/api/refresh" : "/api/usage", options)).text);
  assert.equal((await usage()).collector.pollIntervalMs, 600_000);
  assert.equal((await usage({ method: "POST" })).collector.pollIntervalMs, 600_000);
});

test("a request with a malformed target is refused and the collector keeps running", async (t) => {
  const { ask } = await startCollector(t);
  // Any web page can send this one: it needs no permission and no answer.
  for (const target of ["//", "//:", "/\\"]) {
    const { status } = await ask(target);
    assert.ok(status === 400 || status === 404, `${target} answered ${status}`);
  }
  assert.equal((await ask("/healthz")).status, 200);
});

test("only this machine's own names and the dashboard's own page are served", async (t) => {
  const { ask, port } = await startCollector(t, { env: { PORT: "3456" } });
  assert.equal((await ask("/api/usage", { headers: { Host: `rebound.example:${port}` } })).status, 403);

  const allowed = async (origin) => (await ask("/api/usage", { headers: { Origin: origin } })).headers["access-control-allow-origin"];
  assert.equal(await allowed("http://localhost:3000"), "http://localhost:3000");
  // PORT moves the dashboard; the page there has to be let in too.
  assert.equal(await allowed("http://localhost:3456"), "http://localhost:3456");
  // Unapproved origins and direct no-Origin requests must NOT receive a fallback ACAO header.
  assert.equal(await allowed("https://evil.example"), undefined);
  assert.equal((await ask("/api/usage")).headers["access-control-allow-origin"], undefined);

  const elsewhere = { headers: { Origin: "https://evil.example" } };
  assert.equal((await ask("/api/refresh", { method: "POST", ...elsewhere })).status, 403);
  assert.equal((await ask("/api/widget", elsewhere)).status, 403);
  // It names local paths, so not even the dashboard's own page may read it.
  assert.equal((await ask("/api/sources", { headers: { Origin: "http://localhost:3000" } })).status, 403);
  assert.equal((await ask("/api/sources")).status, 200);
  // A page's <script> sends no Origin; the browser still marks the request.
  for (const site of ["cross-site", "same-site"]) {
    assert.equal((await ask("/api/sources", { headers: { "Sec-Fetch-Site": site } })).status, 403, site);
  }
  // Typed into the address bar, which is how a person reads it.
  assert.equal((await ask("/api/sources", { headers: { "Sec-Fetch-Site": "none" } })).status, 200);
});

test("a known address asked the wrong way says which ways it answers", async (t) => {
  const { ask } = await startCollector(t);
  const head = await ask("/healthz", { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.text, "");
  const wrong = await ask("/api/refresh");
  assert.equal(wrong.status, 405);
  assert.equal(wrong.headers.allow, "POST");
  assert.equal((await ask("/api/usage", { method: "DELETE" })).headers.allow, "GET, HEAD");
  assert.equal((await ask("/api/nothing")).status, 404);
});

test("a port that cannot be one stops the collector with a sentence, not a stack trace", async () => {
  // Node 22 would put its own warning about node:sqlite before the sentence.
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", serverPath], {
    env: { HOME: tmpdir(), PATH: process.env.PATH, USAGE_HUB_PORT: "abc" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let said = "";
  child.stderr.setEncoding("utf8").on("data", (text) => { said += text; });
  const [code] = await once(child, "exit");
  assert.equal(code, 1);
  assert.equal(said, 'USAGE_HUB_PORT must be a port number from 1 to 65535, not "abc".\n');
});

test("another computer is refused, whatever Host it sends", async (t) => {
  const lan = Object.values(networkInterfaces()).flat().find(({ family, internal }) => family === "IPv4" && !internal)?.address;
  if (!lan) return t.skip("this machine has no network address to call from");
  const { port } = await startCollector(t, { env: { USAGE_HUB_HOST: "0.0.0.0" } });
  // Through the network address the request arrives as from another machine.
  const status = await new Promise((resolve, reject) => {
    request({ host: lan, port, path: "/api/usage", headers: { Host: `127.0.0.1:${port}` } }, (answer) => {
      answer.resume();
      resolve(answer.statusCode);
    }).on("error", reject).end();
  });
  assert.equal(status, 403);
});

test("tokens moving between the OpenCode cards are not taken for new use", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "usage-hub-go-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, ".local", "share", "opencode"), { recursive: true });
  const db = new DatabaseSync(join(home, ".local", "share", "opencode", "opencode.db"));
  t.after(() => db.close());
  db.exec("CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, data TEXT)");
  // No time of completion, so there is no speed to show but this one.
  const reply = (id, providerID, input) => db.prepare("INSERT INTO session_message VALUES (?, 's1', 'assistant', ?)").run(id, JSON.stringify({
    model: { id: "kimi-k3.1-pro", providerID }, tokens: { input, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: Date.now() }, cost: 0,
  }));
  reply("m1", "opencode-go", 4800);
  reply("m2", "openrouter", 200);
  const { ask } = await startCollector(t, { fixtureHome: home, desktop: { sources: {} },
    env: { USAGE_HUB_PROVIDERS: "opencode-go,opencode-local", OPENCODE_GO_API_KEY: "synthetic-key" } });
  const both = { "opencode-go": 4800, "opencode-local": 200 };
  for (const [go, expected] of [["auto", both], ["off", { "opencode-local": 5000 }], ["auto", both]]) {
    await writeFile(join(home, ".usage-hub", "desktop-connections.json"),
      JSON.stringify({ version: 1, sources: { "opencode-go": { mode: go } } }));
    await ask("/api/refresh", { method: "POST" });
    // The plan's limits are asked for twice before they are given up.
    for (let attempt = 0; ; attempt += 1) {
      const { providers, burnRate } = JSON.parse((await ask("/api/usage")).text);
      assert.equal(burnRate.tokensPerMinute, null, go);
      const tokens = Object.fromEntries(providers.map(({ id, tokenUsage }) => [id, tokenUsage?.totalTokens]));
      if (isDeepStrictEqual(tokens, expected)) break;
      assert.ok(attempt < 100, JSON.stringify(tokens));
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
});

test("a settings file that cannot be read is reported to every client until it is mended", async (t) => {
  const file = join(await mkdtemp(join(tmpdir(), "usage-hub-muse-")), "muse.json");
  t.after(() => rm(join(file, ".."), { recursive: true, force: true }));
  await writeFile(file, JSON.stringify({
    weeklyRemaining: 80, resetDate: "2031-06-01", bonusTokens: 0, updatedAt: "2031-05-30T08:00:00.000Z",
  }));
  const settings = JSON.stringify({ version: 1, sources: { muse: { mode: "on", values: { USAGE_HUB_MUSE_FILE: file } } } });
  // Broken from the start, as after an edit by hand that lost a bracket.
  const { ask, home } = await startCollector(t, { settings: settings.slice(0, -1) });
  const read = async (path, options) => JSON.parse((await ask(path, options)).text);
  const refreshed = await read("/api/refresh", { method: "POST" });
  assert.equal(refreshed.collector.state, "error");
  assert.match(refreshed.collector.message, /~\/\.usage-hub\/desktop-connections\.json.*not valid JSON/);
  // The web page reads this, and it is refused the paths in /api/sources.
  assert.ok(!refreshed.collector.message.includes(home));
  assert.deepEqual(refreshed.providers, []);
  const health = await read("/healthz");
  assert.deepEqual([health.ok, health.state, health.message], [true, "error", refreshed.collector.message]);

  await writeFile(join(home, ".usage-hub", "desktop-connections.json"), settings);
  const mended = await read("/api/refresh", { method: "POST" });
  assert.equal(mended.collector.state, "online");
  assert.equal(mended.collector.message, undefined);
  assert.deepEqual(mended.providers.map(({ id }) => id), ["muse"]);

  // Broken while running: the reading stays, and so does the reason.
  await writeFile(join(home, ".usage-hub", "desktop-connections.json"), "{}");
  const stopped = await read("/api/refresh", { method: "POST" });
  assert.equal(stopped.collector.state, "error");
  assert.match(stopped.collector.message, /version/);
  assert.deepEqual(stopped.providers.map(({ id }) => id), ["muse"]);
  assert.equal((await read("/api/usage")).collector.state, "error");
});

test("the manual Muse form is taken only from its own page", async (t) => {
  const file = join(await mkdtemp(join(tmpdir(), "usage-hub-muse-")), "not-there-yet", "muse.json");
  t.after(() => rm(join(file, "..", ".."), { recursive: true, force: true }));
  const { ask, port } = await startCollector(t, {
    desktop: { sources: { muse: { mode: "on", values: { USAGE_HUB_MUSE_FILE: file } } } },
    env: { PORT: "3456" },
  });
  const formPage = await ask("/muse");
  assert.match(formPage.text, /href="http:\/\/localhost:3456\/"/);
  assert.equal(formPage.headers["x-frame-options"], "DENY");
  assert.match(formPage.headers["content-security-policy"], /frame-ancestors 'none'/);
  // Dark dashboard palette by default, with no white light-mode flash override.
  assert.match(formPage.text, /--page:#0b0d10/);
  assert.doesNotMatch(formPage.text, /prefers-color-scheme:\s*light/);
  // UTF-8 multi-byte POST body > 4096 bytes (even with <4096 UTF-16 chars) is rejected cleanly.
  const multiByteOverflow = await ask("/muse", {
    method: "POST",
    headers: { Origin: `http://127.0.0.1:${port}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: `weeklyRemaining=50&note=${"中".repeat(1_500)}`,
  });
  assert.equal(multiByteOverflow.status, 400);
  assert.match(multiByteOverflow.text, /The update is too large\./);
  // HTML escaping & corrupt/extreme timestamp resilience on Muse form helpers.
  assert.equal(escapeHtml('<script>"x"&\'y\'</script>'), "&lt;script&gt;&quot;x&quot;&amp;&#39;y&#39;&lt;/script&gt;");
  assert.equal(localInputDate("not-a-date"), "");
  assert.equal(localInputDate("+275760-09-13T00:00:00.000Z"), "");
  assert.equal(localInputDate("-000001-01-01T00:00:00.000Z"), "");
  const day = new Date(Date.now() + 3 * 86_400_000);
  const resetDate = [day.getFullYear(), day.getMonth() + 1, day.getDate()].map((part) => String(part).padStart(2, "0")).join("-");
  const post = (origin) => ask("/muse", {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ weeklyRemaining: "80", resetDate, bonusTokens: "0" }).toString(),
  });
  assert.equal((await post("https://evil.example")).status, 403);
  // Any page can send these targets. Neither may pass for the form's own
  // address, with which the page's Origin would then agree.
  for (const target of ["//evil.example/muse", "http://evil.example/muse"]) {
    const { status } = await ask(target, {
      method: "POST",
      headers: { Origin: "http://evil.example", "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ weeklyRemaining: "1", resetDate, bonusTokens: "0" }).toString(),
    });
    assert.ok(status === 400 || status === 404, `${target} answered ${status}`);
  }
  // The folder is made on the first save.
  assert.equal((await post(`http://127.0.0.1:${port}`)).status, 303);
  const { providers } = JSON.parse((await ask("/api/usage")).text);
  assert.equal(providers.find(({ id }) => id === "muse").windows[0].usedPercent, 20);

  // A refused entry names its field and comes back as typed, not as saved.
  const refused = await ask("/muse", {
    method: "POST",
    headers: { Origin: `http://127.0.0.1:${port}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ weeklyRemaining: "55", resetDate, bonusTokens: "0x10" }).toString(),
  });
  assert.equal(refused.status, 400);
  assert.match(refused.text, /role="alert">Referral token balance must be a whole number/);
  assert.match(refused.text, /name="weeklyRemaining"[^>]* value="55"/);
  assert.match(refused.text, /name="bonusTokens"[^>]* value=""/);
  assert.match((await ask("/muse")).text, /name="weeklyRemaining"[^>]* value="80"/);
});

test("a source that is slow to answer does not hold back the others", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "usage-hub-slow-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const file = join(folder, "muse.json");
  await writeFile(file, JSON.stringify({
    weeklyRemaining: 80, resetDate: "2031-06-01", bonusTokens: 0, updatedAt: "2031-05-30T08:00:00.000Z",
  }));
  // Stands in for a vendor's tool on a bad day: no answer until it is let go.
  const tool = join(folder, "agy");
  const go = join(folder, "go");
  const attempts = join(folder, "attempts");
  await writeFile(tool, `#!/bin/sh
echo run >> "${attempts}"
while [ ! -f "${go}" ]; do sleep 0.1; done
printf 'Gemini Models\\tWeekly Limit Remaining\\t60%%\\t2031-06-01T00:00:00Z\\n'
`, { mode: 0o755 });
  const { ask } = await startCollector(t, {
    env: { USAGE_HUB_PROVIDERS: "muse,antigravity", USAGE_HUB_MUSE_FILE: file, USAGE_HUB_AGY_BIN: tool },
  });
  // The next round is at least half a minute away, so what shows up within
  // this time was not waiting for one.
  const shown = async (count) => {
    for (const deadline = Date.now() + 15_000; ;) {
      const cards = JSON.parse((await ask("/api/usage")).text).providers;
      const ids = cards.filter(({ state }) => state !== "waiting").map(({ id }) => id);
      if (ids.length >= count || Date.now() > deadline) return ids;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };
  assert.deepEqual(await shown(1), ["muse"]);
  // First-round progress is visible *before* the three-second publication
  // deadline. Reading it does not commit a partial sample to history.
  const early = JSON.parse((await ask("/api/usage")).text);
  assert.equal(early.generatedAt, null);
  // The slow one is seen to be on its way, and is no reading yet.
  const awaited = early.providers.find(({ id }) => id === "antigravity");
  assert.equal(awaited.state, "waiting");
  assert.deepEqual(awaited.windows, []);
  assert.deepEqual(JSON.parse((await ask("/api/history?provider=antigravity")).text).points, []);
  assert.deepEqual(JSON.parse((await ask("/api/history?provider=muse")).text).points, []);
  for (let i = 0; i < 3; i++) {
    assert.equal(JSON.parse((await ask("/api/usage")).text).collector.initializing, true);
  }
  // The widget asks rarely, so it is told that this is not all there is.
  assert.equal(JSON.parse((await ask("/api/widget")).text).initializing, true);
  await writeFile(go, "");
  assert.deepEqual(await shown(2), ["muse", "antigravity"]);
  assert.ok(!JSON.parse((await ask("/api/usage")).text).collector.initializing);
  assert.ok(!("initializing" in JSON.parse((await ask("/api/widget")).text)));
  assert.equal((await readFile(attempts, "utf8")).trim(), "run");
});

test("a source that cannot be read when the Mac wakes keeps its reading", async (t) => {
  const file = join(await mkdtemp(join(tmpdir(), "usage-hub-muse-")), "muse.json");
  t.after(() => rm(join(file, ".."), { recursive: true, force: true }));
  await writeFile(file, JSON.stringify({
    weeklyRemaining: 80, resetDate: "2031-06-01", bonusTokens: 0, updatedAt: "2031-05-30T08:00:00.000Z",
  }));
  const { ask, sleep } = await startCollector(t, {
    desktop: { sources: { muse: { mode: "on", values: { USAGE_HUB_MUSE_FILE: file } } } },
  });
  const muse = async () => JSON.parse((await ask("/api/refresh", { method: "POST" })).text)
    .providers.find(({ id }) => id === "muse");
  assert.equal((await muse()).windows[0].usedPercent, 20);

  // Muse's file is read again on every round. After an hour's sleep it is not
  // there, as on a disk that is slow to come back. Only a collector that runs
  // the sleep watch, and whose refresh clocks ask it, holds on to the reading.
  await sleep(3_600_000);
  await rm(file);
  assert.equal((await muse()).windows[0].usedPercent, 20);
});

test("reset history is a desktop-only read, unavailable to web origins", async (t) => {
  const { ask } = await startCollector(t);
  const recent = await ask("/api/resets?recent=weekly");
  assert.equal(recent.status, 200);
  assert.deepEqual(JSON.parse(recent.text), { events: [] });
  assert.equal((await ask("/api/resets?recent=weekly", { headers: { Origin: "http://localhost:3000" } })).status, 403);
  const result = await ask("/api/resets");
  assert.equal(result.status, 200);
  assert.deepEqual(JSON.parse(result.text), { events: [] });
  assert.equal((await ask("/api/resets", { headers: { Origin: "http://localhost:3000" } })).status, 403);
  assert.equal((await ask("/api/resets", { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
  assert.equal((await ask("/api/resets", { method:"POST" })).status, 405);
});

test("server hardens concurrency, malformed framing, CSRF metadata, oversized POSTs, and fast keep-alive shutdown", async (t) => {
  const { ask, child, port } = await startCollector(t, { env: { PORT: "3456" } });

  // Concurrent mixed requests across every read and refresh endpoint.
  const paths = [
    "/healthz",
    "/api/usage",
    "/api/history?hours=24",
    "/api/history?hours=%ZZ&since=+033658-01-01T00:00:00.000Z",
    "/api/widget",
    "/api/sources",
    "/api/resets",
    "/api/resets?recent=weekly",
  ];
  const burst = await Promise.all([
    ...Array.from({ length: 32 }, (_, i) => ask(paths[i % paths.length])),
    ...Array.from({ length: 8 }, () => ask("/api/refresh", { method: "POST" })),
  ]);
  for (const answer of burst) assert.equal(answer.status, 200);

  // Malformed raw TCP framing returns 400 and leaves the collector healthy.
  const raw = connect(port, "127.0.0.1");
  t.after(() => raw.destroy());
  await once(raw, "connect");
  raw.write("NOT_A_VALID_HTTP_REQUEST\r\n\r\n");
  const rawText = await new Promise((resolve) => {
    let data = "";
    raw.setEncoding("utf8").on("data", (chunk) => { data += chunk; }).on("end", () => resolve(data)).on("close", () => resolve(data));
  });
  assert.match(rawText, /400 Bad Request/);
  assert.equal((await ask("/healthz")).status, 200);

  // Oversized or invalid Content-Length on POST /api/refresh is rejected.
  assert.equal((await ask("/api/refresh", { method: "POST", headers: { "Content-Length": "99999999" } })).status, 413);

  // Cross-site requests without Origin and same-origin requests to desktop-only routes are blocked.
  assert.equal((await ask("/api/refresh", { method: "POST", headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
  assert.equal((await ask("/api/widget", { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
  assert.equal((await ask("/api/sources", { headers: { "Sec-Fetch-Site": "same-origin" } })).status, 403);
  assert.equal((await ask("/api/resets", { headers: { "Sec-Fetch-Site": "Same-Origin" } })).status, 403);
  assert.equal((await ask("/api/sources", { method: "OPTIONS", headers: { Origin: "http://localhost:3000" } })).status, 403);
  assert.equal((await ask("/api/resets", { method: "OPTIONS", headers: { Origin: "http://localhost:3000" } })).status, 403);

  // IPv6 loopback dashboard origin is accepted in CORS, and unexpected methods return 405.
  const ipv6Preflight = await ask("/api/usage", { method: "OPTIONS", headers: { Origin: "http://[::1]:3456" } });
  assert.equal(ipv6Preflight.status, 204);
  assert.equal(ipv6Preflight.headers["access-control-allow-origin"], "http://[::1]:3456");
  for (const method of ["PUT", "PATCH", "TRACE"]) {
    const res = await ask("/api/usage", { method });
    assert.equal(res.status, 405);
    assert.equal(res.headers.allow, "GET, HEAD");
  }

  // A second collector started on an occupied port must fail before touching usage.db.
  const secondHome = await mkdtemp(join(tmpdir(), "usage-hub-second-"));
  t.after(() => rm(secondHome, { recursive: true, force: true }));
  const second = spawn(process.execPath, [serverPath], {
    env: { HOME: secondHome, PATH: process.env.PATH, USAGE_HUB_PORT: String(port), USAGE_HUB_PROVIDERS: "muse" },
    stdio: ["ignore", "ignore", "ignore"],
  });
  t.after(() => second.kill("SIGKILL"));
  const [secondCode] = await once(second, "exit");
  assert.equal(secondCode, 1);
  assert.equal(existsSync(join(secondHome, ".usage-hub", "usage.db")), false);

  // Idle keep-alive sockets are closed immediately on SIGTERM instead of waiting 2s.
  const agent = new Agent({ keepAlive: true, maxSockets: 4 });
  t.after(() => agent.destroy());
  await new Promise((resolve, reject) => {
    request({ host: "127.0.0.1", port, path: "/healthz", agent, headers: { Host: `127.0.0.1:${port}` } }, (res) => {
      res.resume();
      res.on("end", resolve);
    }).on("error", reject).end();
  });
  const startedStop = performance.now();
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  const [exitCode] = await exited;
  assert.equal(exitCode, 0);
  assert.ok(performance.now() - startedStop < 1_000, "graceful shutdown waited too long on idle keep-alive sockets");
});

test("collector exits cleanly and immediately on IPC disconnect even when stdout pipe is closed (EPIPE)", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "usage-hub-ipc-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const port = await freePort();
  const child = spawn(process.execPath, [serverPath], {
    env: { HOME: home, PATH: process.env.PATH, USAGE_HUB_PORT: String(port), USAGE_HUB_PROVIDERS: "muse" },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  t.after(() => child.kill("SIGKILL"));
  await new Promise((resolve, reject) => {
    child.once("message", resolve);
    child.once("exit", (code) => reject(new Error(`collector exited with ${code}`)));
  });
  // Break stdout/stderr pipes so shutdown's console.log hits EPIPE, then disconnect IPC.
  child.stdout.destroy();
  child.stderr.destroy();
  const startedDisconnect = performance.now();
  const exited = once(child, "exit");
  child.disconnect();
  const [code] = await exited;
  assert.equal(code, 0);
  assert.ok(performance.now() - startedDisconnect < 1_500, "IPC disconnect should trigger immediate shutdown");
});

test("standalone settings remain available, managed policies never widen on file loss or invalid data", async t => {
  const home = await mkdtemp(join(tmpdir(), "burnrings-policy-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, ".usage-hub"));
  const env = { HOME: home };
  const read = createPolicyReader(env);
  const file = policyFile(env);
  const offline = { feeds: false, vendors: false, cloud: false };
  assert.deepEqual(read(), { feeds: true, vendors: true, cloud: true });
  assert.deepEqual(createPolicyReader({ ...env, USAGE_HUB_DESKTOP: "1" })(), offline);
  for (const invalid of ["{", "null", '{"mode":"cloudSync"}', '{"version":1,"mode":"later"}']) {
    await writeFile(file, invalid);
    assert.deepEqual(read(), offline);
  }
  for (const mode of ["localOnly", "localAndFeeds", "cloudSync"]) {
    for (const vendors of [false, true, "true"]) {
      await writeFile(file, JSON.stringify({ version: 1, mode, vendors }));
      assert.deepEqual(read(), {
        cloud: mode === "cloudSync", feeds: mode !== "localOnly",
        vendors: vendors === true && mode !== "localOnly",
      });
    }
  }
  await rm(file);
  assert.deepEqual(read(), offline);
});

test("desktop collector gates first launch, provider discovery, feed reads and queued cloud settings", async t => {
  const settings = JSON.stringify({ version: 1, sources: { kimi: { mode: "on", method: "active" } }, custom: "untouched" });
  const { home, ask, port } = await startCollector(t, { settings, env: {
    USAGE_HUB_DESKTOP: "1", USAGE_HUB_PROVIDERS: "kimi,deepseek",
    KIMI_CODE_API_KEY: "synthetic", DEEPSEEK_API_KEY: "synthetic",
  } });
  const file = policyFile({ HOME: home });
  const setMode = async mode => {
    await writeFile(file + ".tmp", JSON.stringify({ version: 1, mode, vendors: false }));
    await rename(file + ".tmp", file);
  };
  const requests = join(home, "requests.log");
  const settingsPath = "/api/cloud-sync/settings";
  const post = async body => ({ method: "POST", headers: {
    "x-usage-hub-local": "sync", "Content-Type": "application/json", ...await signed(home, settingsPath, JSON.stringify(body)),
  }, body: JSON.stringify(body) });
  const optIn = { autoSync: true, autoPublishLeaderboard: true, includeQuota: true };
  const status = async () => JSON.parse((await ask("/api/cloud-sync/status")).text);

  assert.equal((await status()).cloudAllowed, false);
  await ask("/api/cloud-sync/providers");
  await ask("/api/sources");
  assert.equal((await ask(settingsPath, await post(optIn))).status, 403);
  assert.equal((await ask("/league/tokscale/on", {
    method: "POST", headers: { Origin: "http://127.0.0.1:" + port, "X-League-Local": "scan" },
  })).status, 403);
  assert.match((await ask("/league/")).headers["content-security-policy"], /connect-src 'self';/);
  assert.equal(existsSync(requests), false);

  await setMode("cloudSync");
  assert.equal((await ask(settingsPath, await post(optIn))).status, 200);
  assert.equal((await status()).autoSync, true);
  await ask("/api/cloud-sync/providers");
  assert.equal(await readFile(requests, "utf8"), "/v1/auth/providers\n");

  await setMode("localAndFeeds");
  assert.equal((await ask(settingsPath, await post(optIn))).status, 403);
  await ask("/api/cloud-sync/providers");
  for (let attempt = 0; attempt < 60 && (await status()).autoSync; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  const paused = await status();
  for (const key of Object.keys(optIn)) assert.equal(paused[key], false, key);
  assert.deepEqual(JSON.parse((await ask("/league/network")).text), { feeds: true, cloud: false });
  await setMode("localOnly");
  await ask("/api/cloud-sync/providers");
  assert.equal(await readFile(requests, "utf8"), "/v1/auth/providers\n");
  assert.equal(await readFile(join(home, ".usage-hub", "desktop-connections.json"), "utf8"), settings);
});

test("Codex shows a recent quota while older logs load and later uses the newest event, not file time", async t => {
  const home = await mkdtemp(join(tmpdir(), "usage-hub-preview-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const logs = join(home, ".codex", "sessions");
  await mkdir(logs, { recursive: true });
  const paused = join(logs, "rollout-slow.jsonl");
  const now = Date.now();
  const event = (age, used) => JSON.stringify({
    type: "event_msg", timestamp: new Date(now - age).toISOString(),
    payload: { type: "token_count", rate_limits: { limit_id: "codex",
      secondary: { used_percent: used, window_minutes: 10080, resets_at: Math.floor(now / 1000) + 3600 },
    } },
  }) + "\n";
  await writeFile(paused, event(1000, 26));
  await utimes(paused, new Date(now - 60_000), new Date(now - 60_000));
  await writeFile(join(logs, "rollout-first.jsonl"), event(5000, 25) + event(-60_000, 99));
  const { ask } = await startCollector(t, {
    fixtureHome: home, desktop: { sources: { codex: { mode: "on", method: "passive" } } },
    env: { TEST_PAUSED_ROLLOUT: paused, USAGE_HUB_PROVIDERS: "codex" },
  });
  // The newest card is out a moment before the round it belongs to is over.
  const read = async (expected, initializing) => {
    for (const deadline = Date.now() + 6000; Date.now() < deadline;) {
      const data = JSON.parse((await ask("/api/usage")).text);
      const codex = data.providers.find(p => p.id === "codex");
      if (codex?.windows[0]?.usedPercent === expected &&
        Boolean(data.collector.initializing) === initializing) return { codex, data };
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.fail("Missing Codex reading " + expected);
  };
  const preview = await read(25, true);
  assert.equal(preview.codex.updatedAt, new Date(now - 5000).toISOString());
  assert.deepEqual(JSON.parse((await ask("/api/history?provider=codex")).text).points, []);
  await writeFile(paused + ".continue", "");
  const final = await read(26, false);
  assert.equal(final.codex.updatedAt, new Date(now - 1000).toISOString());
});
