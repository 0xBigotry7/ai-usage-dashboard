#!/usr/bin/env node
/**
 * burnrings CLI.
 *
 * Commands:
 *   start (default)  Run the local collector and the prebuilt web dashboard.
 *   collector        Run only the local collector.
 *   menubar          macOS: install and launch the bundled menu bar app.
 *   configure        Save optional provider credentials or a token-capacity
 *                    calibration to ~/.usage-hub/env.
 *   status           Print live AI quotas, pace, reset times, balances, and
 *                    today's tokens from the running local collector.
 *   agy-statusline   Save Gemini quota readings from AGY status line input.
 *   claude-statusline  Have Claude Code hand over its remaining limits, or stop it.
 *   doctor           Run read-only local health and security checks.
 *   inspect-outbound Show the exact dry-run JSON payload and privacy audit
 *                    for Cloud Sync without sending any network request.
 *   agent            Run the headless multi-machine agent (setup, doctor, run,
 *                    once, preview).
 *
 * Dependency-free by design: node builtins only.
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
  CONFIGURE_TARGETS,
  MINIMUM_NODE_VERSION,
  compareVersions,
  meetsNodeRequirement,
  parseCliArgs,
} from "./cli-args.mjs";
import { serveDashboard } from "./dashboard-server.mjs";
import { installApp, readAppVersion } from "./menubar-install.mjs";

const packageRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const pkg = JSON.parse(
  readFileSync(path.join(packageRoot, "package.json"), "utf8"),
);

if (!meetsNodeRequirement(process.versions.node, MINIMUM_NODE_VERSION)) {
  console.error(
    `burnrings requires Node.js >= ${MINIMUM_NODE_VERSION}, ` +
      `but this is Node.js ${process.versions.node}.\n` +
      "Install a newer Node.js from https://nodejs.org and try again.",
  );
  process.exit(1);
}

const HELP = `BurnRings ${pkg.version}
Local-first AI quota rings, BurnBoard rankings, NextReset calendar, and macOS menu bar app.

Usage:
  burnrings [command] [options]
  burnrings [command] [options]

Commands:
  start        Run the local collector and the web dashboard, then open the
               browser. This is the default when no command is given.
  collector    Run only the local usage collector (HTTP API on port 4317).
  menubar      Apple silicon Macs only: install the bundled macOS app into
               ~/Applications (first run or version upgrade) and open it.
  configure    Save optional provider credentials to ~/.usage-hub/env
               (mode 0600, secrets prompted without echo):
                 burnrings configure kimi
                 burnrings configure openai-api   (or openrouter, deepseek,
                                                     opencode-go, github-copilot,
                                                     zai, minimax, volcengine,
                                                     alibaba, relay)
                 burnrings configure capacity <codex|kimi> <tokens|clear>
               Without a terminal, each answer is read as a line of input.
  status       Show live AI quotas, pace, reset countdowns, balances, and
               today's tokens from the running local collector (read-only).
  agy-statusline
               Read Antigravity CLI status line JSON from stdin and save
               Gemini quota readings locally without printing anything.
  claude-statusline [on|off]
               Keep the Claude ring current. "on" adds one line to Claude
               Code's settings, which then hands over its remaining limits
               while you use it in a terminal; no sign-in is read. "off"
               takes the line out again. Without either: how it stands.
  doctor       Check Node.js, collector port 4317, ~/.usage-hub/env permissions,
               which tools found here have no ring and why, and whether a
               Magpie usage log exists (read-only, prints no secrets).
  inspect-outbound
               Inspect and privacy-audit the exact JSON payload Cloud Sync
               would upload (live dry-run preview + recent uploads; works
               offline even when the collector is not running).
  agent        Run the headless multi-machine agent (setup, doctor, run, once,
               preview). Run "burnrings agent --help" for agent options.

Options:
  -h, --help       Show this help.
  -v, --version    Print the package version.
      --no-open    start: do not open the browser.
      --json       status/doctor/inspect-outbound: output machine-readable JSON.
      --port <n>   inspect-outbound: collector loopback port (default 4317).

Environment:
  PORT                    Dashboard HTTP port (default 3000).
  HOST                    Dashboard bind address (default: this computer
                          only). The page shows usage only when it is opened
                          as localhost or 127.0.0.1, on this computer.
  USAGE_HUB_PORT          Collector HTTP port (default 4317). Moves the
                          collector, local web dashboard, status, and doctor
                          together (useful if OpenTelemetry uses 4317).
  USAGE_HUB_HOST          Collector bind address (default 127.0.0.1). Requests
                          that name another host are refused.
  USAGE_HUB_ENV_FILE      File that holds your keys (default ~/.usage-hub/env).
  USAGE_HUB_DB            History database (default ~/.usage-hub/usage.db).

Credentials are never uploaded to BurnRings. A key or sign-in goes only to the
provider it belongs to. The collector and dashboard bind to localhost by default.`;

function openBrowser(url) {
  const [command, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["cmd", ["/c", "start", "", url]]
        : ["xdg-open", [url]];
  const failed = () => {
    console.log(`Could not open a browser automatically; visit ${url}`);
  };
  // A missing command is reported later, as an event. One the system refuses
  // to run (a sandbox, a broken link) is thrown here, and the dashboard that
  // is already up must outlive it.
  try {
    const child = spawn(command, args, { stdio: "ignore", detached: true });
    child.on("error", failed);
    child.unref();
  } catch {
    failed();
  }
}

function portFromEnvironment(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const trimmed = raw.trim();
  const port = /^\d+$/.test(trimmed) ? Number(trimmed) : NaN;
  if (Number.isInteger(port) && port >= 1 && port <= 65535) return port;
  console.error(
    `${name} must be a whole number from 1 to 65535, not "${raw}".`,
  );
  process.exit(1);
}

// The collector goes when this process does, however that happens: it is told
// who started it and stops by itself once that process is gone.
function spawnCollector(stdio) {
  return spawn(
    process.execPath,
    ["--enable-source-maps", path.join(packageRoot, "collector", "server.mjs")],
    {
      cwd: packageRoot,
      env: { ...process.env, USAGE_HUB_OWNER_PID: String(process.pid) },
      stdio,
    },
  );
}

// The page is served where "localhost" can lead, so that the address shown
// cannot be another program's: one that holds the port on either loopback
// address makes the port taken. A computer without IPv6 has no second one.
async function serveOnLocalhost(port, collectorPort) {
  const ipv4 = await serveDashboard({ host: "127.0.0.1", port, collectorPort });
  try {
    const ipv6 = await serveDashboard({ host: "::1", port, collectorPort });
    return [ipv4, ipv6];
  } catch (error) {
    if (error.code === "EADDRNOTAVAIL" || error.code === "EAFNOSUPPORT") {
      return [ipv4];
    }
    ipv4.close();
    throw error;
  }
}

function closeServers(servers) {
  for (const server of servers) {
    try {
      server.close();
    } catch {
      // Already closed.
    }
  }
}

// The macOS app keeps a collector of its own on the same port. One that is
// already there is used as it is; "page" says whether it answers this page.
async function collectorAlreadyRunning(port, origin) {
  try {
    const answer = await fetch(`http://127.0.0.1:${port}/healthz`, {
      headers: { Origin: origin },
      signal: AbortSignal.timeout(2_000),
    });
    if (!answer.ok) return null;
    const { ok, version } = await answer.json();
    if (ok !== true) return null;
    return {
      version,
      page: answer.headers.get("access-control-allow-origin") === origin,
    };
  } catch {
    // Nothing on the port, or something that is not a collector.
    return null;
  }
}

async function runStart({ open }) {
  // Port 0 asks the system for any free port, and the address shown below
  // would then be one nothing answers on.
  const dashboardPort = portFromEnvironment("PORT", 3000);
  const collectorPort = portFromEnvironment("USAGE_HUB_PORT", 4317);
  const rawHost = process.env.HOST?.trim();
  const host = rawHost ? rawHost.replace(/^\[(.*)\]$/, "$1") : undefined;
  // An address that means "every interface" is not one a browser can open.
  const shownHost =
    !host || host === "0.0.0.0" || host === "::"
      ? "localhost"
      : host.includes(":")
        ? `[${host}]`
        : host;
  const url = `http://${shownHost}:${dashboardPort}`;

  // The page is served from this process, so whether it can be is known here,
  // before a collector is started or an address is shown.
  let servers;
  try {
    servers = host
      ? [await serveDashboard({ host, port: dashboardPort, collectorPort })]
      : await serveOnLocalhost(dashboardPort, collectorPort);
  } catch (error) {
    console.error(
      error.code === "EADDRINUSE"
        ? `Port ${dashboardPort} is already in use. Stop the program that ` +
            "holds it, or set PORT to a free port and retry."
        : error.code === "EACCES"
          ? `Port ${dashboardPort} is reserved for the system. Set PORT to a ` +
              "port above 1023 and retry."
          : error.code === "ENOENT"
            ? `The web dashboard's pages are missing (${error.path}). In a ` +
              'source checkout, run "npm run build"; otherwise install ' +
              "burnrings again."
            : `Cannot serve the dashboard on ${host || "localhost"}:${dashboardPort}: ${error.message}`,
    );
    process.exit(1);
  }

  const ready = () => {
    console.log(`\n  BurnRings: ${url}`);
    console.log(`  Collector API:      http://127.0.0.1:${collectorPort}\n`);
    if (host && host !== "127.0.0.1" && host !== "localhost") {
      console.log(
        "  The page shows usage only when a browser on this computer opens it as\n" +
          "  localhost or 127.0.0.1. Under any other address it asks for a view code,\n" +
          "  which only a hosted dashboard has.\n",
      );
    }
    console.log("  Press Ctrl-C to stop.\n");
    if (open) openBrowser(url);
  };

  const running = await collectorAlreadyRunning(collectorPort, url);
  if (running) {
    if (!running.page) {
      closeServers(servers);
      console.error(
        `A collector is already running on port ${collectorPort}, and it answers only ` +
          "the dashboard it was started for. Stop it, or run without PORT and HOST.",
      );
      process.exit(1);
    }
    console.log(
      `Using the collector already running on port ${collectorPort} (version ${running.version}).`,
    );
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
      process.on(signal, () => {
        closeServers(servers);
        process.exit(0);
      });
    }
    ready();
    return;
  }

  const RESTART_WINDOW_MS = 60_000;
  const MAX_RESTARTS_IN_WINDOW = 3;
  const RESTART_BACKOFF_MS = [500, 1_500, 3_000];

  let collector = null;
  let collectorEverReady = false;
  let restartTimer = null;
  let forceExitTimer = null;
  const restartTimestamps = [];
  let stopping = false;

  const stop = () => {
    if (stopping) return;
    stopping = true;
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
    closeServers(servers);
    if (!collector || collector.exitCode !== null || collector.signalCode !== null) {
      process.exit(0);
    }
    try {
      collector.kill("SIGTERM");
    } catch {
      process.exit(0);
    }
    // Half a second for the collector to close its database; a slow one must
    // not keep the terminal.
    forceExitTimer = setTimeout(() => process.exit(0), 500);
    forceExitTimer.unref();
  };
  // SIGHUP: the terminal was closed, or the service manager is done with us.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, stop);

  function launchCollector({ isRestart = false } = {}) {
    if (stopping) return;
    const child = spawnCollector(["ignore", "pipe", "pipe", "ipc"]);
    collector = child;
    let loggedError = false;
    let settled = false;

    // A burst of output holds several lines, and each one is the collector's.
    for (const [from, to, isErr] of [
      [child.stdout, process.stdout, false],
      [child.stderr, process.stderr, true],
    ]) {
      createInterface({ input: from }).on("line", (line) => {
        if (isErr && line.trim()) loggedError = true;
        if (!to.destroyed) to.write(`[collector] ${line}\n`);
      });
    }

    child.once("message", () => {
      if (stopping || collector !== child) return;
      if (!collectorEverReady) {
        collectorEverReady = true;
        ready();
      } else if (isRestart) {
        console.log("[burnrings] collector restarted and ready.");
      }
    });

    const handleExit = (code, signal, spawnError = null) => {
      if (settled) return;
      settled = true;
      if (collector === child) collector = null;
      if (stopping) {
        if (forceExitTimer) clearTimeout(forceExitTimer);
        closeServers(servers);
        process.exit(0);
      }
      if (!collectorEverReady) {
        closeServers(servers);
        if (spawnError) {
          console.error(`[burnrings] could not start collector: ${spawnError.message}`);
        } else if (!loggedError) {
          console.error(
            `[burnrings] collector failed to start (${signal || code}); shutting down.`,
          );
        }
        process.exit(code || 1);
      }

      // After initial startup succeeds, supervise unexpected collector crashes
      // with bounded backoff (up to 3 restarts in 60s) so the dashboard stays up.
      const now = Date.now();
      while (
        restartTimestamps.length &&
        now - restartTimestamps[0] >= RESTART_WINDOW_MS
      ) {
        restartTimestamps.shift();
      }
      if (restartTimestamps.length >= MAX_RESTARTS_IN_WINDOW) {
        closeServers(servers);
        console.error(
          `[burnrings] collector exited unexpectedly (${signal || code}) after ${MAX_RESTARTS_IN_WINDOW} restarts in 60s; shutting down.`,
        );
        process.exit(code || 1);
      }

      const attempt = restartTimestamps.length;
      restartTimestamps.push(now);
      const delayMs =
        RESTART_BACKOFF_MS[Math.min(attempt, RESTART_BACKOFF_MS.length - 1)];
      console.error(
        `[burnrings] collector exited unexpectedly (${signal || code}); restarting in ${delayMs}ms (attempt ${attempt + 1}/${MAX_RESTARTS_IN_WINDOW})...`,
      );
      restartTimer = setTimeout(() => {
        restartTimer = null;
        launchCollector({ isRestart: true });
      }, delayMs);
    };

    child.on("error", (error) => handleExit(1, null, error));
    child.on("close", (code, signal) => handleExit(code, signal));
  }

  launchCollector();
}

function runCollectorOnly() {
  portFromEnvironment("USAGE_HUB_PORT", 4317);
  const child = spawnCollector("inherit");
  // Forward termination signals so the collector also dies when only the
  // CLI process is signalled (Ctrl-C additionally reaches the child via the
  // shared process group).
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, () => child.kill(signal));
  }
  // Mirror the child's exit so scripted callers observe its status. Being
  // asked to stop is a clean end; killed by anything else is not.
  child.on("exit", (code, signal) => {
    const cleanSignal =
      signal === "SIGINT" || signal === "SIGTERM" || signal === "SIGHUP";
    process.exit(signal ? Number(!cleanSignal) : (code ?? 0));
  });
}

// An Intel build of Node runs on Apple silicon too, under Rosetta, and then
// calls itself x64; the system still knows.
function onAppleSilicon() {
  if (process.arch === "arm64") return true;
  try {
    return execFileSync("/usr/sbin/sysctl", ["-n", "hw.optional.arm64"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim() === "1";
  } catch {
    return false;
  }
}

function runMenubar() {
  if (process.platform !== "darwin") {
    console.error(
      "The menu bar app is macOS-only (prebuilt for Apple Silicon).\n" +
        'On this platform, run "burnrings" to use the web dashboard.',
    );
    process.exit(1);
  }
  if (!onAppleSilicon()) {
    console.error(
      "The bundled menu bar app is built for Apple Silicon and does not run on an Intel Mac.\n" +
        "From a source checkout, build one for this Mac with: npm run build:menubar",
    );
    process.exit(1);
  }
  const zipPath = path.join(packageRoot, "prebuilt", "menubar.zip");
  if (!existsSync(zipPath)) {
    console.error(
      "This install does not bundle the prebuilt menu bar app " +
        `(missing ${zipPath}).\n` +
        "From a source checkout, build it with: npm run prebuilt:menubar",
    );
    process.exit(1);
  }

  const appName = "AI Usage Dashboard Menu Bar.app";
  // A copy from a release download lives in /Applications and updates itself;
  // a second one beside it would be a second icon and a second collector.
  const systemCopy = path.join("/Applications", appName);
  const applicationsDir = path.join(homedir(), "Applications");
  const appPath = existsSync(systemCopy)
    ? systemCopy
    : path.join(applicationsDir, appName);
  const installedVersion = readAppVersion(appPath);

  try {
    if (
      appPath === systemCopy ||
      (installedVersion && compareVersions(installedVersion, pkg.version) >= 0)
    ) {
      console.log(
        `Menu bar app${installedVersion ? ` ${installedVersion}` : ""} is already installed at ${appPath}.`,
      );
    } else {
      console.log(
        installedVersion
          ? `Upgrading menu bar app ${installedVersion} -> ${pkg.version} in ${applicationsDir}...`
          : `Installing menu bar app ${pkg.version} into ${applicationsDir}...`,
      );
      installApp({ zipPath, appPath });
      if (installedVersion) {
        console.log(
          "If the app was open, quit it and open it again to run the new version.",
        );
      }
    }
    execFileSync("/usr/bin/open", [appPath], { stdio: "inherit" });
  } catch (error) {
    console.error(`Could not install or open the menu bar app: ${error.message}`);
    process.exit(1);
  }
  console.log(
    "The app is open. Check Settings › Sources for detected logs and quotas. " +
      "Enable menu bar icons under Settings › Display. To allow provider queries, " +
      "select a network mode with live feeds under Settings › Sync & Privacy, then enable Allow provider queries.",
  );
}

async function runConfigure(commandArgs) {
  const [target, ...rest] = commandArgs;
  const normalized = target?.trim().toLowerCase();
  const capacity = normalized === "capacity";
  if (
    !CONFIGURE_TARGETS.includes(normalized) ||
    rest.length > (capacity ? 2 : 0)
  ) {
    console.error(
      "Usage: burnrings configure <kimi|openai-api|openrouter|deepseek|opencode-go|github-copilot|zai|minimax|volcengine|alibaba|relay>",
    );
    console.error(
      "       burnrings configure capacity <codex|kimi> <weekly token capacity|clear>",
    );
    process.exit(2);
  }
  // Loaded only here: it reaches into the collector's sources, which an older
  // Node.js cannot parse, and the version check above has to run there too.
  const { runConfigureCapacity, runConfigureProvider } = await import(
    "./configure-lib.mjs"
  );
  process.exit(
    capacity
      ? await runConfigureCapacity(rest[0], rest[1], {
          usageCommand:
            "burnrings configure capacity <codex|kimi> <weekly token capacity|clear>",
        })
      : await runConfigureProvider(normalized, {
          exampleCommand: "burnrings configure openrouter",
        }),
  );
}

async function runStatusCommand({ json }) {
  const collectorPort = portFromEnvironment("USAGE_HUB_PORT", 4317);
  const { formatStatusReport, runStatus } = await import("./status.mjs");
  const report = await runStatus({ collectorPort });
  if (json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else if (report.ok) {
    const color = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
    process.stdout.write(formatStatusReport(report, { color }));
  } else {
    console.error(report.message);
  }
  process.exit(report.ok ? 0 : 1);
}

async function runDoctorCommand({ json }) {
  const { formatDoctorReport, runDoctor } = await import("./doctor.mjs");
  const report = await runDoctor({
    packageRoot,
    packageVersion: pkg.version,
  });
  if (json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(formatDoctorReport(report));
  }
  process.exit(report.ok ? 0 : 1);
}

async function runInspectOutboundCommand({ json, port }) {
  const collectorPort = port ?? portFromEnvironment("USAGE_HUB_PORT", 4317);
  const { formatOutboundInspection, runInspectOutbound } = await import(
    "../collector/outbound-inspector.mjs"
  );
  const { report, source, collectorUrl } = await runInspectOutbound({
    collectorPort,
    env: process.env,
  });
  if (json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(
      formatOutboundInspection(report, { source, collectorUrl }),
    );
  }
  process.exit(report?.audit?.passed ? 0 : 1);
}

async function runAgent(commandArgs) {
  const { runAgentCommand } = await import("./agent-lib.mjs");
  // A large preview may still be draining into a pipe when the command resolves.
  process.exitCode = await runAgentCommand(commandArgs);
}

const args = parseCliArgs(process.argv.slice(2));
if (args.error) {
  console.error(`burnrings: ${args.error}`);
  console.error('Run "burnrings --help" for usage.');
  process.exit(2);
}
if (args.version) {
  console.log(pkg.version);
  process.exit(0);
}
if (args.help) {
  console.log(HELP);
  process.exit(0);
}

if (args.command === "start") {
  await runStart(args);
} else if (args.command === "collector") {
  runCollectorOnly();
} else if (args.command === "menubar") {
  runMenubar();
} else if (args.command === "configure") {
  await runConfigure(args.commandArgs);
} else if (args.command === "status") {
  await runStatusCommand(args);
} else if (args.command === "agy-statusline") {
  const { captureStatusLine } = await import("../collector/agy-statusline.mjs");
  await captureStatusLine();
} else if (args.command === "claude-statusline") {
  const { runClaudeStatusline } = await import("./claude-statusline.mjs");
  process.exitCode = await runClaudeStatusline(args.commandArgs[0]);
} else if (args.command === "doctor") {
  await runDoctorCommand(args);
} else if (args.command === "inspect-outbound") {
  await runInspectOutboundCommand(args);
} else if (args.command === "agent") {
  await runAgent(args.commandArgs);
}
