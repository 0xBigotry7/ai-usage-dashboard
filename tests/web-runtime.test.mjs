import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { resolveConfig } from "vite";
import {
  HOSTED_CONTENT_SECURITY_POLICY,
  HSTS_HEADER_VALUE,
  SECURITY_HEADERS,
  SVG_CONTENT_SECURITY_POLICY,
} from "../bin/security-headers.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("built Workers runtime renders both views and rejects unauthorized requests", { timeout: 60_000 }, async (t) => {
  // Use an ephemeral loopback port; never attach to the user's dashboard or
  // collector. No provider sessions or actual account data are used.
  const reservation = net.createServer();
  reservation.listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const port = reservation.address().port;
  await new Promise((resolve) => reservation.close(resolve));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(?:USAGE_HUB_|CLOUDFLARE_|CF_|VIEW_TOKEN$|INGEST_TOKEN$)/.test(key),
  ));
  const child = spawn(process.execPath, [
    path.join(root, "node_modules/vite/bin/vite.js"), "preview",
    "--host", "127.0.0.1", "--port", String(port), "--strictPort",
  ], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", (chunk) => { output = (output + chunk).slice(-8_000); });
  }
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const closed = once(child, "close");
    child.kill("SIGTERM");
    const force = setTimeout(() => child.kill("SIGKILL"), 5_000);
    try { await closed; } finally { clearTimeout(force); }
  });
  const origin = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let attempt = 0; attempt < 60; attempt++) {
    if (child.exitCode !== null) throw new Error(`Preview exited: ${output}`);
    try {
      const response = await fetch(`${origin}/api/session`, { signal: AbortSignal.timeout(1_000) });
      ready = response.ok;
      await response.arrayBuffer();
      if (ready) break;
    } catch { /* wait for the isolated runtime */ }
    await delay(250);
  }
  assert.ok(ready, `Preview failed to start: ${output}`);
  // A page comes from the Worker and a picture from the assets layer, which
  // does not ask it: both carry the same base headers plus Content-Security-Policy.
  for (const [route, content] of [["/", /AI Usage Dashboard/], ["/display", /AI Usage Dashboard/], ["/favicon.svg", /<svg/]]) {
    const response = await fetch(origin + route);
    assert.equal(response.status, 200, route);
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
      assert.equal(response.headers.get(name), value, `${route} ${name}`);
    }
    const csp = response.headers.get("content-security-policy");
    assert.ok(csp, `${route} must set Content-Security-Policy`);
    assert.match(csp, /default-src 'self'/, route);
    assert.match(csp, /frame-ancestors 'none'/, route);
    assert.match(await response.text(), content);
  }
  // An address with no page behind it shows the way back to both.
  const missing = await fetch(`${origin}/Display`);
  assert.equal(missing.status, 404);
  const missingPage = await missing.text();
  assert.match(missingPage, /href="\/"/);
  assert.match(missingPage, /href="\/display"/);
  // The app draws no optimized image; the framework's route for them must
  // still not hand anyone a crash.
  const image = await fetch(`${origin}/_vinext/image?url=%2Fog.png&w=640&q=75`, { redirect: "manual" });
  assert.ok(image.status < 500, `image route answered ${image.status}`);
  await image.arrayBuffer();
  for (const route of ["/api/usage", "/api/history"]) {
    const response = await fetch(origin + route);
    assert.equal(response.status, 401, route);
    assert.match(response.headers.get("cache-control"), /no-store/);
    await response.arrayBuffer();
  }
  // No secret is set here, so neither side opens; the sign-in says so rather
  // than calling the code wrong.
  for (const [route, body, status] of [
    ["/api/ingest", {}, 401],
    ["/api/session", { code: "synthetic-invalid-code" }, 503],
  ]) {
    const response = await fetch(origin + route, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    assert.equal(response.status, status, route);
    assert.match(response.headers.get("cache-control") || "", /no-store/, route);
    await response.arrayBuffer();
  }
  const crossSiteLogout = await fetch(`${origin}/api/session`, {
    method: "DELETE",
    headers: { Origin: "https://evil.invalid" },
  });
  assert.equal(crossSiteLogout.status, 403);
  await crossSiteLogout.arrayBuffer();
});

test("the development server uses the port the collector answers, or none", async (t) => {
  const before = process.env.PORT;
  t.after(() => {
    if (before === undefined) delete process.env.PORT;
    else process.env.PORT = before;
  });
  for (const [value, port] of [[undefined, 3000], ["3120", 3120]]) {
    if (value === undefined) delete process.env.PORT;
    else process.env.PORT = value;
    const { server } = await resolveConfig({ root }, "serve");
    assert.equal(server.port, port);
    assert.equal(server.strictPort, true);
  }
});

test("Worker security headers set hosted CSP and HTTPS-only HSTS", async () => {
  // Check the built Worker helper expectations directly against public/_headers.
  const { readFile } = await import("node:fs/promises");
  const headersFile = await readFile(path.join(root, "public", "_headers"), "utf8");
  assert.ok(headersFile.includes(`Content-Security-Policy: ${HOSTED_CONTENT_SECURITY_POLICY}`));
  assert.ok(headersFile.includes(`Strict-Transport-Security: ${HSTS_HEADER_VALUE}`));
  assert.match(SVG_CONTENT_SECURITY_POLICY, /default-src 'none'.*sandbox/);
});
