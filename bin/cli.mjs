#!/usr/bin/env node
/**
 * ai-usage-hub CLI.
 *
 * Commands:
 *   start (default)  Run the local collector and the prebuilt web dashboard.
 *   collector        Run only the local collector.
 *   menubar          macOS: install and launch the bundled menu bar app.
 *   configure        Save optional provider credentials or a token-capacity
 *                    calibration to ~/.usage-hub/env.
 *
 * Dependency-free by design: node builtins only.
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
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
    `ai-usage-hub requires Node.js >= ${MINIMUM_NODE_VERSION}, ` +
      `but this is Node.js ${process.versions.node}.\n` +
      "Install a newer Node.js from https://nodejs.org and try again.",
  );
  process.exit(1);
}

const HELP = `ai-usage-hub ${pkg.version}
A local-first AI quota, API usage, and token dashboard.

Usage:
  ai-usage-hub [command] [options]

Commands:
  start        Run the local collector and the web dashboard, then open the
               browser. This is the default when no command is given.
  collector    Run only the local usage collector (HTTP API on port 4317).
  menubar      Apple silicon Macs only: install the bundled macOS app into
               ~/Applications (first run or version upgrade) and open it.
  configure    Save optional provider credentials to ~/.usage-hub/env
               (mode 0600, secrets prompted without echo):
                 ai-usage-hub configure kimi
                 ai-usage-hub configure openai-api   (or openrouter, deepseek,
                                             opencode-go, github-copilot)
                 ai-usage-hub configure capacity <codex|kimi> <tokens|clear>
               Without a terminal, each answer is read as a line of input.

Options:
  -h, --help       Show this help.
  -v, --version    Print the package version.

Environment:
  PORT                    Dashboard HTTP port (default 3000).
  HOST                    Dashboard bind address (default 127.0.0.1).
  USAGE_HUB_PORT          Collector HTTP port (default 4317). The dashboard
                          and the macOS app look for it on 4317; change it
                          only for a client of your own.
  USAGE_HUB_HOST          Collector bind address (default 127.0.0.1).

Credentials never leave this machine; the collector and dashboard bind to
localhost by default.`;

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

async function runStart() {
  const dashboardHost = process.env.HOST || "127.0.0.1";
  const dashboardPort = Number(process.env.PORT || 3000);
  const collectorPort = Number(process.env.USAGE_HUB_PORT || 4317);

  // Port 0 asks the system for any free port, and the address shown below
  // would then be one nothing answers on.
  if (!Number.isInteger(dashboardPort) || dashboardPort < 1 || dashboardPort > 65535) {
    console.error(
      `PORT must be a whole number from 1 to 65535, not "${process.env.PORT}".`,
    );
    process.exit(1);
  }

  // The page is served from this process, so whether it can be is known here,
  // before a collector is started or an address is shown.
  try {
    await serveDashboard({ host: dashboardHost, port: dashboardPort });
  } catch (error) {
    console.error(
      error.code === "EADDRINUSE"
        ? `Port ${dashboardPort} is already in use. Stop the program that ` +
            "holds it, or set PORT to a free port and retry."
        : error.code === "ENOENT"
          ? `The web dashboard's pages are missing (${error.path}). In a ` +
            'source checkout, run "npm run build"; otherwise install ' +
            "ai-usage-hub again."
          : `Cannot serve the dashboard on ${dashboardHost}:${dashboardPort}: ${error.message}`,
    );
    process.exit(1);
  }

  const collector = spawn(
    process.execPath,
    ["--enable-source-maps", path.join(packageRoot, "collector", "server.mjs")],
    { cwd: packageRoot, env: process.env, stdio: ["ignore", "pipe", "pipe", "ipc"] },
  );
  collector.stdout.on("data", (chunk) => process.stdout.write(`[collector] ${chunk}`));
  collector.stderr.on("data", (chunk) => process.stderr.write(`[collector] ${chunk}`));

  let stopping = false;
  const stop = () => {
    stopping = true;
    collector.kill("SIGTERM");
    // Half a second for the collector to close its database; a slow one must
    // not keep the terminal.
    setTimeout(() => process.exit(0), 500);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  // The page is of no use without its collector, so this process ends with it,
  // and not with success unless it was asked to stop.
  collector.on("close", (code, signal) => {
    if (stopping) process.exit(0);
    console.error(
      `[ai-usage-hub] collector exited unexpectedly (${signal || code}); shutting down.`,
    );
    process.exit(code || 1);
  });

  collector.once("message", () => {
    const url = `http://localhost:${dashboardPort}`;
    console.log(`\n  AI Usage Dashboard: ${url}`);
    console.log(`  Collector API:      http://127.0.0.1:${collectorPort}\n`);
    console.log("  Press Ctrl-C to stop.\n");
    openBrowser(url);
  });
}

function runCollectorOnly() {
  const child = spawn(
    process.execPath,
    ["--enable-source-maps", path.join(packageRoot, "collector", "server.mjs")],
    { cwd: packageRoot, env: process.env, stdio: "inherit" },
  );
  // Forward termination signals so the collector also dies when only the
  // CLI process is signalled (Ctrl-C additionally reaches the child via the
  // shared process group).
  process.on("SIGINT", () => child.kill("SIGINT"));
  process.on("SIGTERM", () => child.kill("SIGTERM"));
  // Mirror the child's exit so scripted callers observe its status. Being
  // asked to stop is a clean end; killed by anything else is not.
  child.on("exit", (code, signal) => {
    process.exit(signal ? Number(signal !== "SIGINT" && signal !== "SIGTERM") : (code ?? 0));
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
        'On this platform, run "ai-usage-hub" to use the web dashboard.',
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
    "The app is open. Its window lists your sources; menu bar icons are a " +
      "setting under Other places.",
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
      "Usage: ai-usage-hub configure <kimi|openai-api|openrouter|deepseek|opencode-go|github-copilot>",
    );
    console.error(
      "       ai-usage-hub configure capacity <codex|kimi> <weekly token capacity|clear>",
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
            "ai-usage-hub configure capacity <codex|kimi> <weekly token capacity|clear>",
        })
      : await runConfigureProvider(normalized, {
          exampleCommand: "ai-usage-hub configure openrouter",
        }),
  );
}

const args = parseCliArgs(process.argv.slice(2));
if (args.error) {
  console.error(`ai-usage-hub: ${args.error}`);
  console.error('Run "ai-usage-hub --help" for usage.');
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
  await runStart();
} else if (args.command === "collector") {
  runCollectorOnly();
} else if (args.command === "menubar") {
  runMenubar();
} else if (args.command === "configure") {
  await runConfigure(args.commandArgs);
}
