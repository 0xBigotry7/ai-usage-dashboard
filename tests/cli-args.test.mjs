import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
  CLI_COMMANDS,
  MINIMUM_NODE_VERSION,
  compareVersions,
  meetsNodeRequirement,
  parseCliArgs,
} from "../bin/cli-args.mjs";
import {
  injectCollectorPortMeta,
  isAllowedHostHeader,
} from "../bin/dashboard-server.mjs";
import { formatDoctorReport, runDoctor } from "../bin/doctor.mjs";
import {
  HOSTED_CONTENT_SECURITY_POLICY,
  HSTS_HEADER_VALUE,
  SVG_CONTENT_SECURITY_POLICY,
  applyWorkerSecurityHeaders,
  buildLocalContentSecurityPolicy,
  validatePort,
} from "../bin/security-headers.mjs";
import {
  collectorNotRunningMessage,
  computeWindowPace,
  formatStatusReport,
  runStatus,
  summarizeUsagePayload,
} from "../bin/status.mjs";
import { cloudChannel, redactCloudError } from "../collector/cloud-channel.mjs";

test("no arguments defaults to the start command", () => {
  assert.deepEqual(parseCliArgs([]), {
    command: "start",
    commandArgs: [],
    help: false,
    version: false,
    open: true,
    json: false,
    port: null,
    error: null,
  });
});

test("--no-open is recognized", () => {
  assert.equal(parseCliArgs(["--no-open"]).open, false);
  assert.equal(parseCliArgs(["start", "--no-open"]).open, false);
});

test("help and version written as commands mean the flags", () => {
  assert.equal(parseCliArgs(["help"]).help, true);
  assert.equal(parseCliArgs(["version"]).version, true);
  assert.equal(parseCliArgs(["help"]).error, null);
});

test("every documented command parses", () => {
  for (const command of CLI_COMMANDS) {
    const parsed = parseCliArgs([command]);
    assert.equal(parsed.command, command);
    assert.equal(parsed.error, null);
    assert.deepEqual(parsed.commandArgs, []);
  }
});

test("claude-statusline takes on, off or nothing", () => {
  assert.deepEqual(parseCliArgs(["claude-statusline"]).commandArgs, []);
  for (const word of ["on", "off"]) assert.deepEqual(parseCliArgs(["claude-statusline", word]).commandArgs, [word]);
  for (const words of [["maybe"], ["on", "off"]]) assert.match(parseCliArgs(["claude-statusline", ...words]).error, /Unexpected/);
});

test("agy-statusline takes stdin only and accepts the standard help flag", () => {
  const command = "agy-statusline";
  assert.equal(parseCliArgs([command]).command, command);
  assert.equal(parseCliArgs([command, "--help"]).help, true);
  assert.match(parseCliArgs([command, "extra"]).error, /Unexpected extra argument/);
  for (const flag of ["--json", "--no-open", "--port=4417"]) {
    assert.match(parseCliArgs([command, flag]).error, /only supported/);
  }
});

test("configure keeps its extra positionals as commandArgs", () => {
  const provider = parseCliArgs(["configure", "kimi"]);
  assert.equal(provider.command, "configure");
  assert.deepEqual(provider.commandArgs, ["kimi"]);
  assert.equal(provider.error, null);

  const capacity = parseCliArgs(["configure", "capacity", "codex", "15000000"]);
  assert.equal(capacity.command, "configure");
  assert.deepEqual(capacity.commandArgs, ["capacity", "codex", "15000000"]);
  assert.equal(capacity.error, null);

  // Negative numbers reach domain validation instead of failing as unknown short flags.
  for (const neg of ["-100", "-0.5", "-10M"]) {
    const negative = parseCliArgs(["configure", "capacity", "codex", neg]);
    assert.equal(negative.command, "configure", neg);
    assert.deepEqual(negative.commandArgs, ["capacity", "codex", neg], neg);
    assert.equal(negative.error, null, neg);
  }
  assert.equal(parseCliArgs(["configure", "capacity", "codex", "-100", "--help"]).help, true);
  assert.match(parseCliArgs(["configure", "-x"]).error, /Unknown option '-x'/);
  assert.match(parseCliArgs(["-100"]).error, /Unknown option '-1'/);

  const bare = parseCliArgs(["configure"]);
  assert.equal(bare.command, "configure");
  assert.deepEqual(bare.commandArgs, []);
  assert.equal(bare.error, null);
});

test("--help and -h are recognized, alone and with a command", () => {
  assert.equal(parseCliArgs(["--help"]).help, true);
  assert.equal(parseCliArgs(["-h"]).help, true);
  const withCommand = parseCliArgs(["menubar", "--help"]);
  assert.equal(withCommand.command, "menubar");
  assert.equal(withCommand.help, true);
});

test("--version and -v are recognized", () => {
  assert.equal(parseCliArgs(["--version"]).version, true);
  assert.equal(parseCliArgs(["-v"]).version, true);
});

test("an unknown command is an error, not a silent default", () => {
  const parsed = parseCliArgs(["dashboard"]);
  assert.equal(parsed.command, null);
  assert.match(parsed.error, /Unknown command: dashboard/);
});

test("an unknown flag is an error", () => {
  const parsed = parseCliArgs(["--port=1234"]);
  assert.equal(parsed.command, null);
  assert.match(parsed.error, /--port/);
  // Only what was wrong, without Node's advice about "--".
  assert.doesNotMatch(parsed.error, /positional/);

  const unknown = parseCliArgs(["--bogus=1"]);
  assert.equal(unknown.command, null);
  assert.match(unknown.error, /--bogus/);
  assert.doesNotMatch(unknown.error, /positional/);
});

test("extra positional arguments are an error outside configure", () => {
  const parsed = parseCliArgs(["start", "now"]);
  assert.equal(parsed.command, null);
  assert.match(parsed.error, /Unexpected extra argument: now/);
});

test("compareVersions orders dotted numeric versions", () => {
  assert.ok(compareVersions("22.13.0", "22.13.0") === 0);
  assert.ok(compareVersions("22.12.9", "22.13.0") < 0);
  assert.ok(compareVersions("23.0.0", "22.13.0") > 0);
  assert.ok(compareVersions("0.10.0", "0.9.1") > 0);
  assert.ok(compareVersions("22.13", "22.13.1") < 0);
});

test("meetsNodeRequirement enforces the documented floor", () => {
  assert.equal(MINIMUM_NODE_VERSION, "22.13.0");
  assert.equal(meetsNodeRequirement("22.13.0"), true);
  assert.equal(meetsNodeRequirement("22.13.1"), true);
  assert.equal(meetsNodeRequirement("23.1.0"), true);
  assert.equal(meetsNodeRequirement("22.12.0"), false);
  assert.equal(meetsNodeRequirement("20.19.0"), false);
});

test("doctor, status, and command-specific flags validate cleanly", () => {
  const plain = parseCliArgs(["doctor"]);
  assert.equal(plain.command, "doctor");
  assert.equal(plain.json, false);
  assert.equal(plain.error, null);

  const asJson = parseCliArgs(["doctor", "--json"]);
  assert.equal(asJson.command, "doctor");
  assert.equal(asJson.json, true);
  assert.equal(asJson.error, null);

  const statusPlain = parseCliArgs(["status"]);
  assert.equal(statusPlain.command, "status");
  assert.equal(statusPlain.json, false);
  assert.equal(statusPlain.error, null);

  const statusJson = parseCliArgs(["status", "--json"]);
  assert.equal(statusJson.command, "status");
  assert.equal(statusJson.json, true);
  assert.equal(statusJson.error, null);

  assert.match(parseCliArgs(["start", "--json"]).error, /--json is only supported with the status, doctor, and inspect-outbound commands/);
  assert.match(parseCliArgs(["--json"]).error, /--json is only supported with the status, doctor, and inspect-outbound commands/);
  assert.match(parseCliArgs(["collector", "--no-open"]).error, /--no-open is only supported with the start command/);
  assert.match(parseCliArgs(["doctor", "extra"]).error, /Unexpected extra argument: extra/);
  assert.match(parseCliArgs(["status", "extra"]).error, /Unexpected extra argument: extra/);
  assert.equal(parseCliArgs(["doctor", "--help"]).help, true);
  assert.equal(parseCliArgs(["doctor", "--help"]).error, null);
  assert.equal(parseCliArgs(["status", "--help"]).help, true);
  assert.equal(parseCliArgs(["status", "--help"]).error, null);

  // inspect-outbound flags and validation.
  const inspectPlain = parseCliArgs(["inspect-outbound"]);
  assert.equal(inspectPlain.command, "inspect-outbound");
  assert.equal(inspectPlain.json, false);
  assert.equal(inspectPlain.port, null);
  assert.equal(inspectPlain.error, null);

  const inspectJsonPort = parseCliArgs(["inspect-outbound", "--json", "--port", "4417"]);
  assert.equal(inspectJsonPort.command, "inspect-outbound");
  assert.equal(inspectJsonPort.json, true);
  assert.equal(inspectJsonPort.port, 4417);
  assert.equal(inspectJsonPort.error, null);

  const inspectPortEq = parseCliArgs(["inspect-outbound", "--port=4517"]);
  assert.equal(inspectPortEq.command, "inspect-outbound");
  assert.equal(inspectPortEq.port, 4517);
  assert.equal(inspectPortEq.error, null);

  assert.equal(parseCliArgs(["inspect-outbound", "--help"]).help, true);
  assert.equal(parseCliArgs(["inspect-outbound", "--help"]).error, null);
  assert.match(parseCliArgs(["inspect-outbound", "extra"]).error, /Unexpected extra argument: extra/);
  assert.match(parseCliArgs(["inspect-outbound", "--no-open"]).error, /--no-open is only supported with the start command/);
  assert.match(parseCliArgs(["inspect-outbound", "--port", "0"]).error, /--port must be a whole number/);
  assert.match(parseCliArgs(["inspect-outbound", "--port", "abc"]).error, /--port must be a whole number/);
  assert.match(parseCliArgs(["status", "--port", "4417"]).error, /--port is only supported with the inspect-outbound command/);
});

test("collector port validation, dynamic CSP, and HTML meta injection work end-to-end", () => {
  assert.equal(validatePort(undefined), 4317);
  assert.equal(validatePort(""), 4317);
  assert.equal(validatePort(4417), 4417);
  assert.equal(validatePort("4417"), 4417);
  for (const bad of [0, -1, 65536, 4317.5, Infinity, "0x10", "1e3", "abc"]) {
    assert.throws(() => validatePort(bad), RangeError, String(bad));
  }

  const csp = buildLocalContentSecurityPolicy(4417);
  assert.match(csp, /connect-src 'self' http:\/\/127\.0\.0\.1:4417 http:\/\/localhost:4417/);
  assert.match(csp, /frame-src 'self' http:\/\/127\.0\.0\.1:4417 http:\/\/localhost:4417/);
  assert.doesNotMatch(csp, /4317/);

  const html = '<!DOCTYPE html><html lang="en"><head><meta charSet="utf-8"/></head><body></body></html>';
  const injected = injectCollectorPortMeta(html, 4417);
  assert.equal(
    injected,
    '<!DOCTYPE html><html lang="en"><head><meta name="usage-hub-collector-port" content="4417"><meta charSet="utf-8"/></head><body></body></html>',
  );
  // Re-injecting replaces rather than duplicates.
  assert.equal(
    injectCollectorPortMeta(injected, 5555).match(/usage-hub-collector-port/g)?.length,
    1,
  );

  // Hosted HTTPS Worker responses get strict CSP + HSTS; HTTP loopback gets local CSP + no HSTS.
  const httpsHeaders = new Headers({ "Content-Type": "text/html; charset=utf-8" });
  applyWorkerSecurityHeaders(httpsHeaders, { requestUrl: "https://dash.example/" });
  assert.equal(httpsHeaders.get("Content-Security-Policy"), HOSTED_CONTENT_SECURITY_POLICY);
  assert.equal(httpsHeaders.get("Strict-Transport-Security"), HSTS_HEADER_VALUE);

  const localHeaders = new Headers({ "Content-Type": "text/html; charset=utf-8" });
  applyWorkerSecurityHeaders(localHeaders, { requestUrl: "http://127.0.0.1:3000/", collectorPort: 4417 });
  assert.equal(localHeaders.get("Content-Security-Policy"), buildLocalContentSecurityPolicy(4417));
  assert.equal(localHeaders.get("Strict-Transport-Security"), null);

  const svgHeaders = new Headers({ "Content-Type": "image/svg+xml" });
  applyWorkerSecurityHeaders(svgHeaders, { requestUrl: "https://dash.example/icon.svg" });
  assert.equal(svgHeaders.get("Content-Security-Policy"), SVG_CONTENT_SECURITY_POLICY);
  assert.equal(svgHeaders.get("Strict-Transport-Security"), HSTS_HEADER_VALUE);
});

test("burnrings status formats quotas, pace, countdowns, balances, today tokens, and redacts secrets/paths", async () => {
  const now = Date.parse("2030-05-01T12:00:00.000Z");

  // Offline / unreachable collector returns exact actionable hint.
  const offline = await runStatus({
    collectorPort: 4417,
    fetchImpl: async () => { throw new Error("ECONNREFUSED"); },
    now,
  });
  assert.equal(offline.ok, false);
  assert.equal(offline.error, "collector_not_running");
  assert.equal(offline.message, collectorNotRunningMessage(4417));
  assert.equal(
    formatStatusReport(offline, { now }),
    'Collector is not running on 127.0.0.1:4417. Run "burnrings" or open the macOS app.\n',
  );

  // Non-collector HTTP 200 payload is treated as not running.
  const nonCollector = await runStatus({
    collectorPort: 4417,
    fetchImpl: async () => new Response(JSON.stringify({ hello: "world" }), { status: 200 }),
    now,
  });
  assert.equal(nonCollector.ok, false);

  // Pace calculation sanity check.
  const paceOver = computeWindowPace({
    id: "weekly",
    durationSeconds: 7 * 86_400,
    usedPercent: 80, // 20% left
    resetsAt: new Date(now + 3.5 * 86_400_000).toISOString(), // 50% time left -> +30pt fast
  }, now);
  assert.equal(paceOver.status, "over");
  assert.equal(paceOver.deltaPercent, 30);

  const secret = "sk-proj-statussecret1234567890";
  const payload = {
    generatedAt: new Date(now - 60_000).toISOString(),
    collector: {
      host: "secret-workstation.local",
      version: "0.12.0",
      state: "online",
      pollIntervalMs: 60_000,
    },
    providers: [
      {
        id: "codex",
        name: "Codex",
        state: "ready",
        plan: "Pro",
        updatedAt: new Date(now - 60_000).toISOString(),
        windows: [
          {
            id: "five_hour",
            label: "5-hour",
            durationSeconds: 18_000,
            usedPercent: 20,
            resetsAt: new Date(now + 2 * 3_600_000).toISOString(),
          },
          {
            id: "weekly",
            label: "Weekly",
            durationSeconds: 604_800,
            usedPercent: 45,
            resetsAt: new Date(now + 3.5 * 86_400_000).toISOString(),
          },
        ],
        balance: null,
        message: null,
        tokenEstimates: [
          { basis: "session_logs", periodId: "today", totalTokens: 1_250_000, models: [] },
          { basis: "quota_percentage", periodId: "weekly_quota", totalTokens: 99_000_000, models: [] },
        ],
      },
      {
        id: "claude",
        name: "Claude Code",
        state: "ready",
        plan: "Max",
        updatedAt: new Date(now - 2 * 3_600_000).toISOString(), // stale (>45m)
        windows: [
          {
            id: "weekly",
            label: "Weekly",
            durationSeconds: 604_800,
            usedPercent: 80,
            resetsAt: new Date(now + 3.5 * 86_400_000).toISOString(),
          },
        ],
        balance: null,
        message: null,
        tokenEstimates: [
          { basis: "session_logs", periodId: "today", totalTokens: 450_000, models: [] },
        ],
      },
      {
        id: "claude-fable",
        name: "Claude Fable",
        state: "ready",
        mergedInto: "claude",
        updatedAt: new Date(now).toISOString(),
        windows: [{ id: "weekly", label: "Weekly", usedPercent: 10, resetsAt: null }],
        balance: null,
      },
      {
        id: "deepseek",
        name: "DeepSeek",
        state: "ready",
        billing: "prepaid",
        updatedAt: new Date(now - 60_000).toISOString(),
        windows: [],
        balance: { label: "Balance", value: 12.4, unit: "USD" },
        spend: { amount: 1.8, unit: "USD", runwayDays: 48 },
        message: null,
      },
      {
        id: "kimi",
        name: "Kimi Code",
        state: "error",
        updatedAt: "",
        windows: [],
        balance: null,
        message: `Failed Bearer ${secret} at /Users/alice/.usage-hub/env`,
      },
    ],
  };

  const report = await runStatus({
    collectorPort: 4417,
    fetchImpl: async (url) => {
      assert.equal(url, "http://127.0.0.1:4417/api/usage");
      return new Response(JSON.stringify(payload), { status: 200 });
    },
    now,
  });

  assert.equal(report.ok, true);
  assert.equal(report.collectorPort, 4417);
  assert.equal(report.providers.length, 4, "mergedInto provider is omitted");
  assert.equal(report.summary.readyCount, 3);
  assert.equal(report.summary.attentionCount, 1);
  assert.equal(report.summary.lowestRemainingPercent, 20);
  assert.equal(report.summary.lowestProviderId, "claude");
  assert.equal(report.summary.todayTokens, 1_700_000, "sums only observed today tokens, never quota estimates");
  assert.equal(report.providers.find((p) => p.id === "claude").stale, true);

  const jsonText = JSON.stringify(report);
  const rendered = formatStatusReport(report, { now, color: false });
  for (const leak of [secret, "/Users/alice", "secret-workstation"]) {
    assert.equal(jsonText.includes(leak), false, `JSON must never leak ${leak}`);
    assert.equal(rendered.includes(leak), false, `text must never leak ${leak}`);
  }
  assert.match(rendered, /Codex\s+55%\s+on pace\s+in 3d 12h\s+1\.25M tok/);
  assert.match(rendered, /5-hour: 80% left/);
  assert.match(rendered, /Claude Code\s+20% \(stale\)\s+\+30pt fast/);
  assert.match(rendered, /DeepSeek\s+\$12\.40\s+7d \$1\.80\s+≈48d left/);
  assert.match(rendered, /Summary: 3\/4 ready · lowest 20% \(Claude Code\) · today 1\.7M tokens/);

  // Starting state with empty providers renders cleanly.
  const starting = summarizeUsagePayload(
    { generatedAt: null, collector: { version: "0.12.0", state: "starting" }, providers: [] },
    { collectorPort: 4317, now },
  );
  assert.match(formatStatusReport(starting, { now }), /Collector is starting/);
});

test("isAllowedHostHeader blocks DNS rebinding, trailing dots, and malformed hosts", () => {
  for (const allowed of ["127.0.0.1:3000", "localhost:3000", "LOCALHOST:3000", "[::1]:3000"]) {
    assert.equal(isAllowedHostHeader(allowed, 3000, { loopbackOnly: true }), true, allowed);
  }
  for (const allowedPort80 of ["127.0.0.1", "localhost", "[::1]", "LOCALHOST:80"]) {
    assert.equal(isAllowedHostHeader(allowedPort80, 80, { loopbackOnly: true }), true, allowedPort80);
  }
  for (const blocked of [
    "",
    null,
    undefined,
    "localhost",
    "127.0.0.1",
    "[::1]",
    "localhost:3001",
    "localhost.:3000",
    "localhost.evil.com:3000",
    "127.0.0.1.evil.com:3000",
    "[::1].evil.com:3000",
    "::1:3000",
    "evil.com:3000",
    "user@localhost:3000",
    "localhost:3000/path",
    "localhost:3000\r\nX-Inject: 1",
  ]) {
    assert.equal(isAllowedHostHeader(blocked, 3000, { loopbackOnly: true }), false, String(blocked));
  }
  assert.equal(isAllowedHostHeader("192.168.1.25:3000", 3000, { loopbackOnly: false }), true);
  assert.equal(isAllowedHostHeader("dash.internal:3000", 3000, { loopbackOnly: false }), true);
  assert.equal(isAllowedHostHeader("evil.com/path", 3000, { loopbackOnly: false }), false);
  assert.equal(isAllowedHostHeader("user@evil.com:3000", 3000, { loopbackOnly: false }), false);
});

test("redactCloudError scrubs credentials, cookies, URLs, paths, and newlines", async () => {
  const sampleSecret = "sk-proj-synthetic1234567890";
  const hexSecret = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  const raw = new Error(
    `POST https://alice:supersecret@dash.example/api/ingest?token=mysecret&key=k1 ` +
      `failed with Bearer ${sampleSecret} cookie ai_usage_dashboard_session=deadbeef ` +
      `hex ${hexSecret} open '/Users/alice/.usage-hub/view-code'\r\nForged: line`,
  );
  const redacted = redactCloudError(raw);
  for (const leak of ["supersecret", "mysecret", "k1", sampleSecret, "deadbeef", hexSecret, "/Users/alice", "\n", "\r"]) {
    assert.equal(redacted.includes(leak), false, `must redact ${leak}: ${redacted}`);
  }
  assert.match(redacted, /https:\/\/\[redacted\]@dash\.example/);
  assert.match(redacted, /\[path\]/);

  const netErr = Object.assign(new TypeError("fetch failed"), { cause: { code: "econnrefused" } });
  assert.equal(redactCloudError(netErr), "fetch failed (ECONNREFUSED)");

  const warnings = [];
  const channel = cloudChannel("Cloud sync", async () => {
    throw new Error(`Bearer ${sampleSecret} at /Users/alice/.usage-hub/env`);
  }, { warn: (line) => warnings.push(line) });
  await channel.run();
  assert.equal(channel.status.error.includes(sampleSecret), false);
  assert.equal(channel.status.error.includes("/Users/alice"), false);
  assert.equal(warnings[0].includes(sampleSecret), false);
});

test("runDoctor checks permissions, collector, tools, and never leaks secrets or writes files", async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), "usage-doctor-home-"));
  const fakePkg = await mkdtemp(path.join(tmpdir(), "usage-doctor-pkg-"));
  const fakeBin = path.join(home, "bin");
  t.after(() => Promise.all([
    rm(home, { recursive: true, force: true }),
    rm(fakePkg, { recursive: true, force: true }),
  ]));

  // Read-only guarantee on an empty home directory.
  const emptyReport = await runDoctor({
    env: { PATH: "" },
    homeDir: home,
    packageRoot: fakePkg,
    packageVersion: "0.12.0",
    platform: "linux",
    arch: "x64",
    fetchImpl: async () => { throw new Error("offline"); },
    probePortImpl: async () => false,
  });
  assert.equal(emptyReport.ok, false, "missing built pages fails doctor");
  assert.equal(emptyReport.checks.find((c) => c.id === "dashboard").status, "fail");
  assert.equal(emptyReport.checks.find((c) => c.id === "collector").status, "warn");
  await assert.rejects(stat(path.join(home, ".usage-hub")), { code: "ENOENT" }, "doctor must remain strictly read-only");

  // Populate valid bundle, 0600 env file with secret, and a fake codex executable.
  await mkdir(path.join(fakePkg, "dist", "server", "prerendered-routes"), { recursive: true });
  await writeFile(path.join(fakePkg, "dist", "server", "prerendered-routes", "index.html"), "<html></html>");
  await writeFile(path.join(fakePkg, "dist", "server", "prerendered-routes", "display.html"), "<html></html>");
  await mkdir(path.join(home, ".usage-hub"), { mode: 0o700 });
  const envFile = path.join(home, ".usage-hub", "env");
  const secretValue = "sk-synthetic-doctor-must-never-print-99999";
  await writeFile(envFile, `OPENROUTER_API_KEY=${secretValue}\n`, { mode: 0o600 });
  await chmod(envFile, 0o600);
  await mkdir(fakeBin, { recursive: true });
  await writeFile(path.join(fakeBin, "codex"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });

  const healthy = await runDoctor({
    env: { PATH: fakeBin },
    homeDir: home,
    packageRoot: fakePkg,
    packageVersion: "0.12.0",
    platform: "darwin",
    arch: "arm64",
    fetchImpl: async () => new Response(JSON.stringify({ ok: true, version: "0.12.0", state: "online" }), { status: 200 }),
    probePortImpl: async () => true,
    readAppVersionImpl: (appPath) => (appPath.startsWith(home) ? "0.11.0" : null),
  });
  assert.equal(healthy.ok, true);
  assert.equal(healthy.checks.find((c) => c.id === "collector").status, "ok");
  assert.equal(healthy.checks.find((c) => c.id === "private-env").status, "ok");
  assert.match(healthy.checks.find((c) => c.id === "sources").summary, /codex \(CLI\)/);
  assert.match(healthy.checks.find((c) => c.id === "sources").summary, /API keys set: openrouter/);
  assert.equal(healthy.checks.find((c) => c.id === "menubar").status, "warn");
  assert.equal(healthy.checks.find((c) => c.id === "menubar").fix, "burnrings menubar");

  const rendered = formatDoctorReport(healthy);
  const serialized = JSON.stringify(healthy);
  assert.equal(rendered.includes(secretValue), false, "text output must never print secrets");
  assert.equal(serialized.includes(secretValue), false, "JSON output must never print secrets");

  // Loose permissions on env & cloud-secrets + occupied port by non-collector.
  await chmod(envFile, 0o644);
  const cloudSecrets = path.join(home, ".usage-hub", "cloud-secrets.json");
  await writeFile(cloudSecrets, '{"INGEST_TOKEN":"synthetic"}\n', { mode: 0o644 });
  await chmod(cloudSecrets, 0o644);

  const degraded = await runDoctor({
    env: { PATH: fakeBin },
    homeDir: home,
    packageRoot: fakePkg,
    packageVersion: "0.12.0",
    nodeVersion: "20.10.0",
    platform: "darwin",
    arch: "arm64",
    fetchImpl: async () => new Response("not a collector", { status: 404 }),
    probePortImpl: async () => true,
    readAppVersionImpl: () => null,
  });
  assert.equal(degraded.ok, false);
  assert.equal(degraded.checks.find((c) => c.id === "node").status, "fail");
  assert.equal(degraded.checks.find((c) => c.id === "collector").status, "fail");
  assert.match(degraded.checks.find((c) => c.id === "private-env").fix, /^chmod 600 /);
  assert.match(degraded.checks.find((c) => c.id === "cloud-files").fix, /^chmod 600 /);

  // Broken symlink env file is a hard failure.
  const brokenLink = path.join(home, "broken.env");
  await symlink(path.join(home, "does-not-exist"), brokenLink);
  const broken = await runDoctor({
    env: { PATH: "", USAGE_HUB_ENV_FILE: brokenLink },
    homeDir: home,
    packageRoot: fakePkg,
    packageVersion: "0.12.0",
    platform: "linux",
    arch: "x64",
    fetchImpl: async () => { throw new Error("offline"); },
    probePortImpl: async () => false,
  });
  assert.equal(broken.ok, false);
  assert.equal(broken.checks.find((c) => c.id === "private-env").status, "fail");
});

test("burnrings inspect-outbound exposes help, human-readable audit output, and clean --json output", async (t) => {
  const execFileAsync = promisify(execFile);
  const cliPath = fileURLToPath(new URL("../bin/cli.mjs", import.meta.url));
  const home = await mkdtemp(path.join(tmpdir(), "usage-cli-inspect-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  const probe = createNetServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const unusedPort = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));

  // --help documents inspect-outbound and its flags.
  const { stdout: helpOut } = await execFileAsync(process.execPath, [cliPath, "--help"], {
    env: { HOME: home, PATH: process.env.PATH },
  });
  assert.match(helpOut, /\binspect-outbound\b/);
  assert.match(helpOut, /--port/);

  // Human-readable output prints header, checklist, destination, sync state, and JSON preview.
  const { stdout: textOut } = await execFileAsync(
    process.execPath,
    [cliPath, "inspect-outbound", "--port", String(unusedPort)],
    { env: { HOME: home, PATH: process.env.PATH } },
  );
  assert.match(textOut, /BurnRings — Outbound Data Inspector \(Dry-Run & Audit\)/);
  assert.match(textOut, /✓ 0 prompts\s+✓ 0 API keys\s+✓ 0 file paths\s+✓ 0 hostnames\s+✓ 0 raw session IDs/);
  assert.match(textOut, /https:\/\/league-api\.sailinglabs\.ai\/v1\/sync\/push/);
  assert.match(textOut, /OFF \(nothing is sent; this is what signing in would send\)/);
  assert.match(textOut, /"dailyUsage": \[\]/);

  // --json prints pure machine-parseable JSON with passing audit.
  const { stdout: jsonOut } = await execFileAsync(
    process.execPath,
    [cliPath, "inspect-outbound", "--port", String(unusedPort), "--json"],
    { env: { HOME: home, PATH: process.env.PATH } },
  );
  const parsed = JSON.parse(jsonOut);
  assert.equal(parsed.cliCommand, "npx burnrings inspect-outbound");
  assert.equal(parsed.cloudSync.connected, false);
  assert.equal(parsed.audit.passed, true);
  assert.equal(parsed.audit.prompts, 0);
  assert.equal(parsed.audit.apiKeys, 0);
  assert.equal(parsed.audit.filePaths, 0);
  assert.equal(parsed.audit.hostnames, 0);
  assert.equal(parsed.audit.rawSessionIds, 0);
  assert.equal(parsed.dryRunPayload.destination, "https://league-api.sailinglabs.ai/v1/sync/push");
  const deviceLabel = { darwin: "macOS Device", linux: "Linux Device", win32: "Windows Device" }[process.platform] ?? "My Device";
  assert.deepEqual(parsed.dryRunPayload.body, { dailyUsage: [], quotaHourly: [], deviceLabel });
  assert.deepEqual(parsed.recentUploads, []);
});
