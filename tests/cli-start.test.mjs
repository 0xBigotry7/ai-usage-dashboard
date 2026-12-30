import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { SECURITY_HEADERS } from "../bin/security-headers.mjs";
import { stopProcessesNaming } from "./stray-processes.mjs";

// `burnrings start` as a user gets it: the tarball `npm pack` makes from
// this tree, unpacked into an empty folder with nothing installed beside it.
// A file the page needs that `files` in package.json leaves out, or an import
// of something only a checkout has, fails here and nowhere else.
const root = fileURLToPath(new URL("..", import.meta.url));
const run = promisify(execFile);
const scratch = await mkdtemp(path.join(tmpdir(), "usage-hub-start-"));

// Nothing started here may outlive this file. Every command and collector
// below runs from the scratch folder, so its command line names it.
//
// After each test: what the test started itself is killed, the collectors
// those commands started get a moment to stop as they should, and one that is
// still there is killed and fails the test. A collector's own shutdown allows
// 2.25 seconds for a request under way.
const ours = [];
async function nothingLeftRunning(graceMs) {
  for (const child of ours.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    child.kill("SIGKILL");
    await once(child, "exit");
  }
  const left = await stopProcessesNaming(scratch, { graceMs });
  assert.deepEqual(left, [], "left running, and killed now");
}
test.afterEach(() => nothingLeftRunning(5_000));
test.after(async () => {
  try {
    await nothingLeftRunning(0);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
// Killed outright, this file runs none of the above. A process that waits for
// it to end does the same then.
const watch = spawn(process.execPath, [fileURLToPath(new URL("stray-processes.mjs", import.meta.url))], {
  env: { ...process.env, STRAY_PROCESS_MARKER: scratch },
  stdio: ["pipe", "ignore", "ignore"],
  detached: true,
});
watch.unref();
watch.stdin.unref();

// The prepack guard wants the macOS app's zip, which CI does not build and
// `start` does not use.
async function pack() {
  const { stdout } = await run(
    "npm",
    ["pack", "--ignore-scripts", "--json", "--pack-destination", scratch],
    { cwd: root },
  );
  return path.join(scratch, JSON.parse(stdout)[0].filename);
}
// The release workflow names the file it is about to publish, so that what is
// tested is what people get.
await run("tar", ["-xzf", process.env.USAGE_HUB_TARBALL || (await pack()), "-C", scratch]);
const installed = path.join(scratch, "package");

// A second copy of the package, for a test that has to damage it.
async function copyOfPackage() {
  const copy = await mkdtemp(path.join(scratch, "copy-"));
  await cp(installed, copy, { recursive: true });
  return copy;
}

// Stands in for the system's command that opens a browser, and keeps the
// address it was given.
const opened = path.join(scratch, "opened");
for (const name of ["open", "xdg-open"]) {
  await writeFile(path.join(scratch, name), '#!/bin/sh\necho "$1" >> "$OPENED"\n', { mode: 0o755 });
}

// The command is started and not waited for, and the first run of a new script
// can take a second on macOS.
async function browserAddress() {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      return await readFile(opened, "utf8");
    } catch {
      await delay(100);
    }
  }
  return null;
}

async function hold(t) {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return server.address().port;
}

async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

const listening = (port) => new Promise((resolve) => {
  const socket = connect(port, "127.0.0.1");
  socket.once("error", () => resolve(false));
  // Left open, it keeps this file running for ever on Node 22 and 24.
  socket.once("connect", () => {
    socket.destroy();
    resolve(true);
  });
});

// The home directory is empty and the one source left on is typed in by hand,
// so no sign-in is read and no vendor is asked.
async function start(t, { port, collectorPort, PATH = scratch, from = installed, HOST, args = [] }) {
  await rm(opened, { force: true });
  const child = spawn(process.execPath, [path.join(from, "bin", "cli.mjs"), ...args], {
    env: {
      HOME: await mkdtemp(path.join(scratch, "home-")),
      PATH,
      OPENED: opened,
      PORT: String(port),
      USAGE_HUB_PORT: String(collectorPort),
      USAGE_HUB_PROVIDERS: "muse",
      ...(HOST && { HOST }),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  ours.push(child);
  const output = { stdout: "", stderr: "" };
  for (const name of ["stdout", "stderr"]) {
    child[name].setEncoding("utf8").on("data", (chunk) => { output[name] += chunk; });
  }
  const exited = once(child, "close").then(([code]) => code);
  return { child, exited, output };
}

async function shown({ child, exited, output }, text) {
  while (!output.stdout.includes(text)) {
    const code = await Promise.race([once(child.stdout, "data").then(() => null), exited]);
    if (code !== null) assert.fail(`start exited with ${code}: ${output.stderr}`);
  }
}

// `fetch` tidies ".." out of an address before it is sent; this does not.
const ask = (port, target, method = "GET", headers = {}) => new Promise((resolve, reject) => {
  request({ host: "127.0.0.1", port, path: target, method, headers }, (answer) => {
    const chunks = [];
    answer.on("data", (chunk) => chunks.push(chunk));
    answer.on("end", () => resolve({ status: answer.statusCode, headers: answer.headers, body: Buffer.concat(chunks) }));
  }).on("error", reject).end();
});

test("the packed package serves both pages and every file they use, then stops on Ctrl-C", { timeout: 30_000 }, async (t) => {
  const port = await freePort();
  const collectorPort = await freePort();
  const started = await start(t, { port, collectorPort });
  await shown(started, "Press Ctrl-C");

  const assets = new Set();
  for (const page of ["/", "/display"]) {
    const { status, headers, body } = await ask(port, page);
    assert.equal(status, 200, page);
    assert.equal(headers["content-type"], "text/html; charset=utf-8", page);
    assert.match(body.toString(), /BurnRings/, page);
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
      assert.equal(headers[name.toLowerCase()], value, `${page} ${name}`);
    }
    // The page may reach the collector on this computer (at the active USAGE_HUB_PORT) and nothing further.
    const policy = headers["content-security-policy"];
    assert.match(policy, /default-src 'self'/, page);
    assert.match(policy, /frame-ancestors 'none'/, page);
    assert.deepEqual(
      [...new Set(policy.match(/https?:[^\s;]+/g))].sort(),
      [`http://127.0.0.1:${collectorPort}`, `http://localhost:${collectorPort}`],
      page,
    );
    assert.match(
      body.toString(),
      new RegExp(`<head><meta name="usage-hub-collector-port" content="${collectorPort}">`),
      `${page} injects collector port meta right after <head>`,
    );
    for (const [asset] of body.toString().matchAll(/\/_next\/static\/[\w/-]+\.(?:js|css)/g)) assets.add(asset);
  }
  assert.ok(assets.size > 2, "the pages name their scripts and their style sheet");
  for (const asset of assets) {
    const { status, headers, body } = await ask(port, asset);
    assert.equal(status, 200, asset);
    assert.match(headers["content-type"], asset.endsWith(".css") ? /^text\/css/ : /^text\/javascript/, asset);
    assert.match(headers["cache-control"], /immutable/, asset);
    assert.equal(headers["x-content-type-options"], "nosniff", asset);
    assert.ok(body.length > 0, asset);
  }

  const brands = (await readdir(path.join(root, "public", "brands"))).map((name) => `/brands/${name}`);
  assert.ok(brands.includes("/brands/codex.svg"));
  for (const file of ["/favicon.svg", "/og.png", ...brands]) {
    const { status, headers, body } = await ask(port, file);
    assert.equal(status, 200, file);
    const type = { ".svg": "image/svg+xml", ".png": "image/png", ".json": "application/json; charset=utf-8" }[path.extname(file)];
    assert.equal(headers["content-type"], type, file);
    if (file.endsWith(".svg")) {
      assert.match(headers["content-security-policy"], /default-src 'none'.*sandbox/, file);
    }
    assert.doesNotMatch(headers["cache-control"], /immutable/, file);
    assert.deepEqual(body, await readFile(path.join(root, "public", file)), file);
  }

  const page = await ask(port, "/");
  const head = await ask(port, "/", "HEAD");
  assert.equal(head.status, 200);
  assert.equal(head.headers["content-length"], String(page.body.length));
  assert.equal(head.body.length, 0);
  // A link on the page asks for the other page with a query; it gets the page.
  assert.deepEqual((await ask(port, "/display?_rsc=abc")).body, (await ask(port, "/display")).body);
  // The hosted app answers a closing slash the same way.
  for (const [target, location] of [
    ["/display/", "/display"],
    ["/display/?_rsc=abc", "/display?_rsc=abc"],
    ["/display/?a=1?b=2", "/display?a=1?b=2"],
  ]) {
    const moved = await ask(port, target);
    assert.equal(moved.status, 308, target);
    assert.equal(moved.headers.location, location, target);
  }

  // DNS rebinding Host headers are refused on loopback; uppercase & IPv6 loopback pass.
  for (const badHost of [
    `localhost.evil.com:${port}`,
    `localhost.:${port}`,
    `127.0.0.1.evil.com:${port}`,
    `evil.com:${port}`,
  ]) {
    const denied = await ask(port, "/", "GET", { Host: badHost });
    assert.equal(denied.status, 403, badHost);
  }
  for (const okHost of [`LOCALHOST:${port}`, `[::1]:${port}`]) {
    const ok = await ask(port, "/", "GET", { Host: okHost });
    assert.equal(ok.status, 200, okHost);
  }

  for (const target of [
    "/nope",
    "/brands",
    // Both of these are in the package, outside the folder that is served.
    "/../../package.json",
    "/..%2f..%2fpackage.json",
    "/%2e%2e/%2e%2e/package.json",
    "/%2E%2E/%2E%2E/package.json",
    "/..%5c..%5cpackage.json",
    "/..\\..\\package.json",
    "/brands/%2e%2e/favicon.svg",
    "/favicon.svg%00.html",
    // The build's own notes: the first is refused, the second is not packed.
    "/.vite/manifest.json",
    "/_headers",
    // No page, so nowhere to send it; and never to another site.
    "/brands/",
    "//",
    "//example.com/",
    "/%E0%A4%A",
  ]) {
    const { status, body } = await ask(port, target);
    assert.equal(status, 404, target);
    assert.equal(body.toString(), "Not found\n", target);
  }
  const posted = await ask(port, "/", "POST");
  assert.equal(posted.status, 405);
  assert.equal(posted.headers.allow, "GET, HEAD");

  // `burnrings doctor --json` runs directly from the packed tarball and sees this collector.
  const { stdout: doctorOut } = await run(
    process.execPath,
    [path.join(installed, "bin", "cli.mjs"), "doctor", "--json"],
    {
      env: {
        HOME: await mkdtemp(path.join(scratch, "doctor-home-")),
        PATH: process.env.PATH,
        USAGE_HUB_PORT: String(collectorPort),
      },
    },
  );
  const doctorReport = JSON.parse(doctorOut);
  assert.equal(doctorReport.ok, true);
  assert.equal(doctorReport.checks.find((c) => c.id === "collector").status, "ok");
  assert.equal(doctorReport.checks.find((c) => c.id === "dashboard").status, "ok");

  // `burnrings status` and `status --json` query the running collector on USAGE_HUB_PORT.
  const { stdout: statusJsonOut } = await run(
    process.execPath,
    [path.join(installed, "bin", "cli.mjs"), "status", "--json"],
    {
      env: {
        HOME: await mkdtemp(path.join(scratch, "status-home-")),
        PATH: process.env.PATH,
        USAGE_HUB_PORT: String(collectorPort),
      },
    },
  );
  const statusReport = JSON.parse(statusJsonOut);
  assert.equal(statusReport.ok, true);
  assert.equal(statusReport.collectorPort, collectorPort);
  assert.ok(Array.isArray(statusReport.providers));

  const { stdout: statusTextOut } = await run(
    process.execPath,
    [path.join(installed, "bin", "cli.mjs"), "status"],
    {
      env: {
        HOME: await mkdtemp(path.join(scratch, "status-text-home-")),
        PATH: process.env.PATH,
        USAGE_HUB_PORT: String(collectorPort),
      },
    },
  );
  assert.match(statusTextOut, new RegExp(`127\\.0\\.0\\.1:${collectorPort}`));

  // Offline status prints the exact actionable 1-line hint and exits 1.
  const unusedPort = await freePort();
  await assert.rejects(
    run(process.execPath, [path.join(installed, "bin", "cli.mjs"), "status"], {
      env: {
        HOME: await mkdtemp(path.join(scratch, "status-off-home-")),
        PATH: process.env.PATH,
        USAGE_HUB_PORT: String(unusedPort),
      },
    }),
    (error) => {
      assert.equal(error.code, 1);
      assert.equal(
        error.stderr,
        `Collector is not running on 127.0.0.1:${unusedPort}. Run "burnrings" or open the macOS app.\n`,
      );
      return true;
    },
  );

  assert.equal(await browserAddress(), `http://localhost:${port}\n`);
  assert.equal(await listening(collectorPort), true);

  started.child.kill("SIGINT");
  assert.equal(await started.exited, 0);
  assert.equal(await listening(collectorPort), false, "the collector is stopped too");
});

test("the package carries its licence and the notices of what it bundles", async () => {
  for (const name of ["LICENSE", "THIRD_PARTY_NOTICES.md"]) {
    assert.deepEqual(await readFile(path.join(installed, name)), await readFile(path.join(root, name)), name);
  }
  // Each notice the League keeps beside its data and its QR code library.
  for (const name of ["DATA-NOTICES.txt", "QR-NOTICE.txt"]) {
    assert.ok((await readFile(path.join(installed, "collector", "league", "atlas", name))).length > 0, name);
  }
});

test("a taken dashboard port is one plain line and a failure, with nothing started", { timeout: 30_000 }, async (t) => {
  const port = await hold(t);
  const collectorPort = await freePort();
  const { exited, output } = await start(t, { port, collectorPort });
  assert.equal(await exited, 1);
  assert.match(output.stderr, new RegExp(`^Port ${port} is already in use\\..* set PORT .*\\n$`));
  assert.equal(output.stdout, "");
  assert.equal(await listening(collectorPort), false);
  await assert.rejects(readFile(opened), { code: "ENOENT" });
});

test("a PORT that is not a port, and one the system would choose, are refused in one line", { timeout: 30_000 }, async (t) => {
  for (const port of ["abc", "0", "3170.5", "65536", "0x10", "1e3"]) {
    const collectorPort = await freePort();
    const { exited, output } = await start(t, { port, collectorPort });
    assert.equal(await exited, 1, port);
    assert.equal(output.stderr, `PORT must be a whole number from 1 to 65535, not "${port}".\n`);
    assert.equal(output.stdout, "", port);
    assert.equal(await listening(collectorPort), false, port);
  }
  await assert.rejects(readFile(opened), { code: "ENOENT" });
});

test("symlinks planted inside dist/client cannot escape the served root", { timeout: 30_000 }, async (t) => {
  const from = await copyOfPackage();
  await symlink(path.join(from, "package.json"), path.join(from, "dist", "client", "leak.json"));
  await symlink(from, path.join(from, "dist", "client", "escape"));
  const port = await freePort();
  const started = await start(t, { port, collectorPort: await freePort(), from, args: ["--no-open"] });
  await shown(started, "Press Ctrl-C");

  assert.equal((await ask(port, "/leak.json")).status, 404);
  assert.equal((await ask(port, "/escape/package.json")).status, 404);
  assert.equal((await ask(port, "/")).status, 200);
  started.child.kill("SIGINT");
  assert.equal(await started.exited, 0);
});

test("an address this computer does not have is one plain line and a failure", { timeout: 30_000 }, async (t) => {
  const port = await freePort();
  const collectorPort = await freePort();
  // Set aside for documentation (RFC 5737), so no computer has it.
  const { exited, output } = await start(t, { port, collectorPort, HOST: "192.0.2.1" });
  assert.equal(await exited, 1);
  assert.match(output.stderr, new RegExp(`^Cannot serve the dashboard on 192\\.0\\.2\\.1:${port}: .*EADDRNOTAVAIL.*\\n$`));
  assert.equal(output.stdout, "");
  assert.equal(await listening(collectorPort), false);
  await assert.rejects(readFile(opened), { code: "ENOENT" });
});

test("a package without its pages says so and starts nothing", { timeout: 30_000 }, async (t) => {
  const from = await copyOfPackage();
  const missing = path.join(from, "dist", "server", "prerendered-routes", "display.html");
  await rm(missing);
  const port = await freePort();
  const collectorPort = await freePort();
  const { exited, output } = await start(t, { port, collectorPort, from });
  assert.equal(await exited, 1);
  assert.match(output.stderr, /^The web dashboard's pages are missing \(.*display\.html\)\. .*npm run build.*\n$/);
  assert.equal(output.stdout, "");
  assert.equal(await listening(port), false);
  assert.equal(await listening(collectorPort), false);
  await assert.rejects(readFile(opened), { code: "ENOENT" });
});

test("Ctrl-C does not wait for a collector that will not stop", { timeout: 30_000 }, async (t) => {
  const from = await copyOfPackage();
  // Says it is up as the collector does, ignores the request to stop, and
  // goes only when the process that started it has gone.
  await writeFile(
    path.join(from, "collector", "server.mjs"),
    'process.on("SIGTERM", () => {});\nprocess.on("disconnect", () => process.exit());\nprocess.send("listening");\n',
  );
  const started = await start(t, { port: await freePort(), collectorPort: await freePort(), from });
  await shown(started, "Press Ctrl-C");
  started.child.kill("SIGINT");
  assert.equal(await started.exited, 0);
});

test("a collector that cannot start is a failure, with no double-error and no address shown", { timeout: 30_000 }, async (t) => {
  const port = await freePort();
  // Something that is not a collector holds the port, so ours has to start.
  const collectorPort = await hold(t);
  const { exited, output } = await start(t, { port, collectorPort });
  assert.equal(await exited, 1);
  assert.match(output.stderr, new RegExp(`Port ${collectorPort} is already in use`));
  assert.doesNotMatch(output.stderr, /collector exited unexpectedly/);
  assert.doesNotMatch(output.stdout, /BurnRings:/);
  await assert.rejects(readFile(opened), { code: "ENOENT" });
});

test("after ready, a crashed collector is auto-restarted with bounded backoff and clean SIGINT cancel", { timeout: 30_000 }, async (t) => {
  const from = await copyOfPackage();
  const counterFile = path.join(from, "starts.txt");
  // First start reaches ready then crashes once; second start stays alive.
  await writeFile(
    path.join(from, "collector", "server.mjs"),
    `import { appendFileSync, readFileSync } from "node:fs";
appendFileSync(${JSON.stringify(counterFile)}, "1\\n");
const count = readFileSync(${JSON.stringify(counterFile)}, "utf8").trim().split("\\n").length;
process.send("listening");
if (count === 1) setTimeout(() => process.exit(1), 50);
else {
  process.on("SIGTERM", () => process.exit(0));
  setInterval(() => {}, 60_000);
}
`,
  );
  const port = await freePort();
  const started = await start(t, { port, collectorPort: await freePort(), from, args: ["--no-open"] });
  await shown(started, "collector restarted and ready.");
  assert.equal((await ask(port, "/")).status, 200, "dashboard remained up across collector restart");
  started.child.kill("SIGINT");
  assert.equal(await started.exited, 0);

  // Bounded backoff: crashes 4 times in a row (initial + 3 restarts) -> gives up and exits 1.
  const crashLoop = await copyOfPackage();
  await writeFile(
    path.join(crashLoop, "collector", "server.mjs"),
    'process.send("listening");\nsetTimeout(() => process.exit(1), 40);\n',
  );
  const looped = await start(t, { port: await freePort(), collectorPort: await freePort(), from: crashLoop, args: ["--no-open"] });
  assert.equal(await looped.exited, 1);
  assert.match(looped.output.stderr, /after 3 restarts in 60s; shutting down/);

  // SIGINT received while waiting on restart backoff cancels timer and exits 0 cleanly.
  const waitStop = await copyOfPackage();
  await writeFile(
    path.join(waitStop, "collector", "server.mjs"),
    'process.send("listening");\nsetTimeout(() => process.exit(1), 30);\n',
  );
  const cancelling = await start(t, { port: await freePort(), collectorPort: await freePort(), from: waitStop, args: ["--no-open"] });
  while (!cancelling.output.stderr.includes("restarting in")) {
    await delay(25);
  }
  cancelling.child.kill("SIGINT");
  assert.equal(await cancelling.exited, 0);
});

test("a browser the system refuses to start leaves the dashboard up", { timeout: 30_000 }, async (t) => {
  // A link to itself: asking the system to run it fails at once, as a
  // sandbox's refusal does, where a missing command is only reported later.
  const refused = await mkdtemp(path.join(scratch, "refused-"));
  for (const name of ["open", "xdg-open"]) await symlink(name, path.join(refused, name));
  const port = await freePort();
  const started = await start(t, { port, collectorPort: await freePort(), PATH: refused });
  await shown(started, `Could not open a browser automatically; visit http://localhost:${port}`);
  assert.equal((await ask(port, "/")).status, 200);
  started.child.kill("SIGINT");
  assert.equal(await started.exited, 0);
});

test("a collector that is already running is used, and outlives this command", { timeout: 30_000 }, async (t) => {
  const port = await freePort();
  const collectorPort = await freePort();
  // As the macOS app keeps one: started by something else, for a page here.
  const first = spawn(process.execPath, [path.join(installed, "collector", "server.mjs")], {
    env: {
      HOME: await mkdtemp(path.join(scratch, "home-")),
      PORT: String(port),
      USAGE_HUB_PORT: String(collectorPort),
      USAGE_HUB_OWNER_PID: String(process.pid),
      USAGE_HUB_PROVIDERS: "muse",
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  ours.push(first);
  await once(first.stdout, "data");

  const started = await start(t, { port, collectorPort });
  await shown(started, "Press Ctrl-C");
  assert.match(started.output.stdout, new RegExp(`^Using the collector already running on port ${collectorPort} \\(version \\d`));
  assert.equal((await ask(port, "/")).status, 200);
  started.child.kill("SIGINT");
  assert.equal(await started.exited, 0);
  assert.equal(await listening(collectorPort), true, "it was not ours to stop");

  // The same collector answers a page on that one port only, and a page it
  // does not answer would show no usage.
  const elsewhere = await start(t, { port: await freePort(), collectorPort });
  assert.equal(await elsewhere.exited, 1);
  assert.match(elsewhere.output.stderr, new RegExp(`^A collector is already running on port ${collectorPort}, .*\\n$`));
  assert.equal(elsewhere.output.stdout, "");
});

test("the collector stops immediately when this command is killed outright", { timeout: 30_000 }, async (t) => {
  const collectorPort = await freePort();
  const started = await start(t, { port: await freePort(), collectorPort });
  await shown(started, "Press Ctrl-C");
  const killedAt = performance.now();
  started.child.kill("SIGKILL");
  await started.exited;
  // IPC disconnect reaps the collector right away without waiting for the 5s ownerInterval poll.
  for (let attempt = 0; attempt < 40 && (await listening(collectorPort)); attempt++) await delay(50);
  assert.equal(await listening(collectorPort), false);
  assert.ok(performance.now() - killedAt < 2_500, "collector should exit via IPC disconnect before 5s fallback");
});

test("closing the terminal stops the collector too", { timeout: 30_000 }, async (t) => {
  const collectorPort = await freePort();
  const started = await start(t, { port: await freePort(), collectorPort });
  await shown(started, "Press Ctrl-C");
  started.child.kill("SIGHUP");
  assert.equal(await started.exited, 0);
  assert.equal(await listening(collectorPort), false);
});

test("the page is not shown on a port another program holds as localhost", { timeout: 30_000 }, async (t) => {
  // Free on 127.0.0.1, taken on the other address "localhost" can mean.
  const port = await freePort();
  const neighbour = createServer();
  try {
    await new Promise((resolve, reject) => neighbour.once("error", reject).listen(port, "::1", resolve));
  } catch {
    t.skip("this computer has no IPv6 loopback address");
    return;
  }
  t.after(() => neighbour.close());
  const collectorPort = await freePort();
  const { exited, output } = await start(t, { port, collectorPort });
  assert.equal(await exited, 1);
  assert.match(output.stderr, new RegExp(`^Port ${port} is already in use\\.`));
  assert.equal(output.stdout, "");
  await assert.rejects(readFile(opened), { code: "ENOENT" });
});

test("--no-open shows the address and opens nothing; every line of the collector carries its name", { timeout: 30_000 }, async (t) => {
  const port = await freePort();
  const started = await start(t, { port, collectorPort: await freePort(), args: ["--no-open"] });
  await shown(started, "Press Ctrl-C");
  assert.match(started.output.stdout, new RegExp(`BurnRings: http://localhost:${port}\\n`));
  for (const line of started.output.stdout.split("\n")) {
    if (/collector|\[source\]/.test(line) && !line.startsWith("  ")) assert.match(line, /^\[collector\] /);
  }
  started.child.kill("SIGINT");
  assert.equal(await started.exited, 0);
  await assert.rejects(readFile(opened), { code: "ENOENT" });
});

test("a page served for other computers says where it shows usage", { timeout: 30_000 }, async (t) => {
  const port = await freePort();
  const started = await start(t, { port, collectorPort: await freePort(), HOST: "0.0.0.0" });
  await shown(started, "Press Ctrl-C");
  assert.match(started.output.stdout, /only when a browser on this computer opens it as\n {2}localhost or 127\.0\.0\.1/);
  assert.equal(await browserAddress(), `http://localhost:${port}\n`);
  started.child.kill("SIGINT");
  assert.equal(await started.exited, 0);
});

test("a collector port that is not a port is refused in one line", { timeout: 30_000 }, async (t) => {
  for (const args of [[], ["collector"]]) {
    const { exited, output } = await start(t, { port: await freePort(), collectorPort: "abc", args });
    assert.equal(await exited, 1);
    assert.equal(output.stderr, 'USAGE_HUB_PORT must be a whole number from 1 to 65535, not "abc".\n');
    assert.equal(output.stdout, "");
  }
});
