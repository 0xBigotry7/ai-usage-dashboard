import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// The collector as it really runs: its own process, with a home directory that
// has no sign-in, no key and no log in it, so nothing is asked of any vendor.
const serverPath = fileURLToPath(new URL("../collector/server.mjs", import.meta.url));

async function freePort() {
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function startCollector(t, { desktop, env = {} } = {}) {
  const home = await mkdtemp(join(tmpdir(), "usage-hub-server-"));
  await mkdir(join(home, ".usage-hub"));
  if (desktop) {
    await writeFile(join(home, ".usage-hub", "desktop-connections.json"), JSON.stringify({ version: 1, ...desktop }));
  }
  const port = await freePort();
  const child = spawn(process.execPath, [serverPath], {
    env: { HOME: home, PATH: process.env.PATH, USAGE_HUB_PORT: String(port), USAGE_HUB_PROVIDERS: "muse", ...env },
    stdio: ["ignore", "pipe", "ignore"],
  });
  t.after(async () => {
    child.kill("SIGKILL");
    await rm(home, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => {
    child.stdout.once("data", resolve);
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
  return { ask, port };
}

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
  assert.notEqual(await allowed("https://evil.example"), "https://evil.example");

  const elsewhere = { headers: { Origin: "https://evil.example" } };
  assert.equal((await ask("/api/refresh", { method: "POST", ...elsewhere })).status, 403);
  assert.equal((await ask("/api/widget", elsewhere)).status, 403);
  // It names local paths, so not even the dashboard's own page may read it.
  assert.equal((await ask("/api/sources", { headers: { Origin: "http://localhost:3000" } })).status, 403);
  assert.equal((await ask("/api/sources")).status, 200);
});

test("the manual Muse form is taken only from its own page", async (t) => {
  const file = join(await mkdtemp(join(tmpdir(), "usage-hub-muse-")), "not-there-yet", "muse.json");
  t.after(() => rm(join(file, "..", ".."), { recursive: true, force: true }));
  const { ask, port } = await startCollector(t, {
    desktop: { sources: { muse: { mode: "on", values: { USAGE_HUB_MUSE_FILE: file } } } },
    env: { PORT: "3456" },
  });
  assert.match((await ask("/muse")).text, /href="http:\/\/localhost:3456\/"/);
  const day = new Date(Date.now() + 3 * 86_400_000);
  const resetDate = [day.getFullYear(), day.getMonth() + 1, day.getDate()].map((part) => String(part).padStart(2, "0")).join("-");
  const post = (origin) => ask("/muse", {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ weeklyRemaining: "80", resetDate, bonusTokens: "0" }).toString(),
  });
  assert.equal((await post("https://evil.example")).status, 403);
  // The folder is made on the first save.
  assert.equal((await post(`http://127.0.0.1:${port}`)).status, 303);
  const { providers } = JSON.parse((await ask("/api/usage")).text);
  assert.equal(providers.find(({ id }) => id === "muse").windows[0].usedPercent, 20);
});
