/**
 * Read-only local environment diagnostics for `burnrings doctor`.
 *
 * Strictly read-only: never modifies files, never executes external binaries,
 * and never prints or returns credential values.
 */
import { constants as fsConstants } from "node:fs";
import { access, lstat, open, readFile, readdir, realpath, stat } from "node:fs/promises";
import { connect } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import {
  MINIMUM_NODE_VERSION,
  compareVersions,
  meetsNodeRequirement,
} from "./cli-args.mjs";
import { readAppVersion } from "./menubar-install.mjs";
import { redactCloudError } from "../collector/cloud-channel.mjs";
import { parseEnvAssignment } from "../collector/shared.mjs";
import { readClaudeLocal } from "../collector/providers/claude-code.mjs";
import { readDesktopPreferences } from "../collector/desktop-preferences.mjs";
import { discoveryEnabled, findTools, withDiscovered, wasDiscovered } from "../collector/discovery.mjs";
import { createPolicyReader } from "../collector/network-policy.mjs";

const MAX_ENV_FILE_BYTES = 1_048_576;

const LOCAL_TOOLS = [
  { id: "codex", binKey: "USAGE_HUB_CODEX_BIN", binary: "codex", dirKey: "CODEX_HOME", defaultDir: ".codex" },
  { id: "claude", binKey: "USAGE_HUB_CLAUDE_BIN", binary: "claude", dirKey: "CLAUDE_CONFIG_DIR", defaultDir: ".claude" },
  { id: "antigravity", binKey: "USAGE_HUB_AGY_BIN", binary: "agy", dirKey: null, defaultDir: null },
  { id: "grok", binKey: "USAGE_HUB_GROK_BIN", binary: "grok", dirKey: "GROK_HOME", defaultDir: ".grok" },
  { id: "kimi", binKey: null, binary: "kimi", dirKey: "KIMI_CODE_HOME", defaultDir: ".kimi-code" },
];

// What brings the ring of a tool that is here but shows none.
const RING_FIXES = {
  codex: "codex login",
  claude: "Open /usage once in Claude Code. If nothing changes, update Claude Code and open it again. To keep the ring current: burnrings claude-statusline on",
  antigravity: "Open agy once and sign in",
  grok: "grok login",
  kimi: "Open kimi once. If it asks for a sign-in, use /login",
  "opencode-go": "burnrings configure opencode-go",
};

const API_PROVIDER_KEYS = [
  ["kimi", "KIMI_CODE_API_KEY"],
  ["openai-api", "OPENAI_ADMIN_KEY"],
  ["openrouter", "OPENROUTER_API_KEY"],
  ["deepseek", "DEEPSEEK_API_KEY"],
  ["opencode-go", "OPENCODE_GO_API_KEY"],
  ["github-copilot", "GITHUB_COPILOT_TOKEN"],
];

function homeRelative(targetPath, home) {
  if (!targetPath) return "";
  const normalizedHome = path.resolve(home);
  const normalizedTarget = path.resolve(targetPath);
  if (normalizedTarget === normalizedHome) return "~";
  if (normalizedTarget.startsWith(`${normalizedHome}${path.sep}`)) {
    return `~/${normalizedTarget.slice(normalizedHome.length + 1).replaceAll(path.sep, "/")}`;
  }
  return normalizedTarget;
}

function shellQuote(value) {
  if (/^[~A-Za-z0-9_./:-]+$/.test(value)) return value;
  return `'${value.replaceAll("'", "'\\''")}'`;
}

async function isExecutableFile(filePath) {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return false;
    await access(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function isExistingDirectory(dirPath) {
  try {
    return (await stat(dirPath)).isDirectory();
  } catch {
    return false;
  }
}

async function findExecutable(name, pathEnv, platform) {
  const dirs = String(pathEnv || "")
    .split(path.delimiter)
    .filter(Boolean);
  const extensions =
    platform === "win32"
      ? String(process.env.PATHEXT || ".EXE;.CMD;.BAT")
          .split(";")
          .filter(Boolean)
      : [""];
  for (const dir of dirs) {
    for (const ext of extensions) {
      const candidate = path.join(dir, `${name}${ext}`);
      if (await isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

function probeTcpPort(port) {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    const done = (open) => {
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(1_000, () => done(false));
    socket.once("error", () => done(false));
    socket.once("connect", () => done(true));
  });
}

function resolveEnvTarget(raw, home, fallback) {
  const trimmed = raw?.trim();
  if (!trimmed) return fallback;
  if (trimmed === "~") return home;
  if (trimmed.startsWith("~/")) return path.resolve(home, trimmed.slice(2));
  return path.resolve(trimmed);
}

async function inspectPrivateEnv(envPath, { home, platform, currentUid }) {
  const display = homeRelative(envPath, home);
  const keyNames = new Set();
  const pathOverrides = new Map();
  const trackedPaths = new Set([
    ...LOCAL_TOOLS.map((tool) => tool.binKey).filter(Boolean),
    ...LOCAL_TOOLS.map((tool) => tool.dirKey).filter(Boolean),
    "USAGE_HUB_DB",
    "USAGE_HUB_VIEW_CODE_FILE",
    "USAGE_HUB_PROVIDERS",
    "USAGE_HUB_DISABLE_PROVIDERS",
    "USAGE_HUB_AUTO_DISCOVERY",
  ]);

  let linkStat;
  try {
    linkStat = await lstat(envPath);
  } catch (error) {
    if (error?.code === "ENOENT") {
      return {
        check: {
          id: "private-env",
          label: "Private env file",
          status: "info",
          summary: `${display} does not exist yet (optional; needed only for API-key providers)`,
          fix: "burnrings configure <provider>",
        },
        keyNames,
        pathOverrides,
      };
    }
    return {
      check: {
        id: "private-env",
        label: "Private env file",
        status: "fail",
        summary: `Cannot inspect ${display}: ${error.code || error.message}`,
        fix: `ls -la ${shellQuote(display)}`,
      },
      keyNames,
      pathOverrides,
    };
  }

  if (typeof currentUid === "number" && linkStat.uid !== currentUid) {
    return {
      check: {
        id: "private-env",
        label: "Private env file",
        status: "fail",
        summary: `${display} is not owned by the current user`,
        fix: `Replace ${display} with a regular file owned by you (chmod 600)`,
      },
      keyNames,
      pathOverrides,
    };
  }

  let targetPath = envPath;
  let targetStat = linkStat;
  if (linkStat.isSymbolicLink()) {
    try {
      targetPath = await realpath(envPath);
      targetStat = await stat(targetPath);
    } catch {
      return {
        check: {
          id: "private-env",
          label: "Private env file",
          status: "fail",
          summary: `${display} is a broken symlink`,
          fix: `rm ${shellQuote(display)} && burnrings configure <provider>`,
        },
        keyNames,
        pathOverrides,
      };
    }
  }

  if (!targetStat.isFile()) {
    return {
      check: {
        id: "private-env",
        label: "Private env file",
        status: "fail",
        summary: `${display} is not a regular file`,
        fix: `Replace ${display} with a regular 0600 file`,
      },
      keyNames,
      pathOverrides,
    };
  }

  if (typeof currentUid === "number" && targetStat.uid !== currentUid) {
    return {
      check: {
        id: "private-env",
        label: "Private env file",
        status: "fail",
        summary: `${display} points to a file not owned by the current user`,
        fix: `Replace ${display} with a regular file owned by you (chmod 600)`,
      },
      keyNames,
      pathOverrides,
    };
  }

  if (targetStat.size > MAX_ENV_FILE_BYTES) {
    return {
      check: {
        id: "private-env",
        label: "Private env file",
        status: "fail",
        summary: `${display} exceeds the 1 MB limit and will not be loaded by the collector`,
        fix: `Trim ${shellQuote(display)} to keep only valid KEY=VALUE lines`,
      },
      keyNames,
      pathOverrides,
    };
  }

  let badControlLines = 0;
  try {
    const text = await readFile(targetPath, "utf8");
    for (const rawLine of text.split(/\r\n|\n|\r/)) {
      const parsed = parseEnvAssignment(rawLine);
      if (!parsed) continue;
      if (/\p{Cc}/u.test(parsed.value)) {
        badControlLines += 1;
        continue;
      }
      if (parsed.value) {
        keyNames.add(parsed.key);
        if (trackedPaths.has(parsed.key)) {
          pathOverrides.set(parsed.key, parsed.value);
        }
      }
    }
  } catch (error) {
    return {
      check: {
        id: "private-env",
        label: "Private env file",
        status: "fail",
        summary: `Cannot read ${display}: ${error.code || error.message}`,
        fix: `chmod 600 ${shellQuote(display)}`,
      },
      keyNames,
      pathOverrides,
    };
  }

  const mode = targetStat.mode & 0o777;
  const octal = mode.toString(8).padStart(4, "0");
  if (platform !== "win32" && (mode & 0o077) !== 0) {
    return {
      check: {
        id: "private-env",
        label: "Private env file",
        status: "warn",
        summary: `${display} permissions are ${octal} (accessible to group/others; should be 0600)`,
        fix: `chmod 600 ${shellQuote(homeRelative(targetPath, home))}`,
      },
      keyNames,
      pathOverrides,
    };
  }

  if (badControlLines > 0) {
    return {
      check: {
        id: "private-env",
        label: "Private env file",
        status: "warn",
        summary: `${display} has ${badControlLines} line(s) with control characters that the collector will ignore`,
        fix: "burnrings configure <provider>",
      },
      keyNames,
      pathOverrides,
    };
  }

  const permSummary = platform === "win32" ? "" : `mode ${octal}, `;
  return {
    check: {
      id: "private-env",
      label: "Private env file",
      status: "ok",
      summary: `${display} (${permSummary}${keyNames.size} setting${keyNames.size === 1 ? "" : "s"} configured)`,
      fix: null,
    },
    keyNames,
    pathOverrides,
  };
}

async function checkHistoryDatabase(dbPath, home) {
  const display = homeRelative(dbPath, home);
  try {
    const info = await stat(dbPath);
    if (!info.isFile()) {
      return {
        id: "history-db",
        label: "History database",
        status: "fail",
        summary: `${display} exists but is not a regular file`,
        fix: `Set USAGE_HUB_DB to a valid file path or remove ${shellQuote(display)}`,
      };
    }
    await access(dbPath, fsConstants.R_OK | fsConstants.W_OK);
    const kb = Math.max(1, Math.round(info.size / 1024));
    return {
      id: "history-db",
      label: "History database",
      status: "ok",
      summary: `${display} (readable/writable, ${kb} KB)`,
      fix: null,
    };
  } catch (error) {
    if (error?.code !== "ENOENT") {
      return {
        id: "history-db",
        label: "History database",
        status: "fail",
        summary: `${display} is not accessible (${error.code || error.message})`,
        fix: `chmod 600 ${shellQuote(display)}`,
      };
    }
  }

  // Not created yet: find the nearest existing ancestor directory and verify writability.
  let ancestor = path.dirname(dbPath);
  while (true) {
    try {
      const info = await stat(ancestor);
      if (!info.isDirectory()) {
        return {
          id: "history-db",
          label: "History database",
          status: "fail",
          summary: `${homeRelative(ancestor, home)} is not a directory`,
          fix: "Set USAGE_HUB_DB to a path inside a writable directory",
        };
      }
      await access(ancestor, fsConstants.W_OK);
      return {
        id: "history-db",
        label: "History database",
        status: "info",
        summary: `${display} not created yet (will be initialized when the collector starts)`,
        fix: null,
      };
    } catch (error) {
      if (error?.code === "ENOENT") {
        const parent = path.dirname(ancestor);
        if (parent === ancestor) break;
        ancestor = parent;
        continue;
      }
      return {
        id: "history-db",
        label: "History database",
        status: "fail",
        summary: `Directory ${homeRelative(ancestor, home)} is not writable (${error.code || error.message})`,
        fix: `chmod 700 ${shellQuote(homeRelative(ancestor, home))}`,
      };
    }
  }
  return {
    id: "history-db",
    label: "History database",
    status: "fail",
    summary: `Cannot verify parent directory for ${display}`,
    fix: "Set USAGE_HUB_DB to a path inside a writable directory",
  };
}

const MAGPIE_ARCHIVE_PART = /^usage-(\d+)\.jsonl(?:\.gz)?$/;

function formatByteSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1_048_576) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / 1_048_576).toFixed(1)} MB`;
}

/**
 * Detection-only probe for a Magpie gateway (github.com/yetone/magpie).
 *
 * Magpie keeps one usage log line per request beside files that hold keys
 * and sign-ins. This probe touches three paths and nothing else in that
 * folder: the folder itself (stat), `usage.jsonl` (lstat, then newline bytes
 * are counted without decoding or keeping any of them) and `usage-archive`
 * (file names only). It never lists the main folder, follows no link at the
 * log, calls no port and runs no program. Returns null when Magpie is absent.
 */
export async function detectMagpie({
  env = process.env,
  homeDir = homedir(),
  fsImpl = { lstat, open, readdir, stat },
} = {}) {
  const xdg = env.XDG_CONFIG_HOME?.trim();
  const dir = resolveEnvTarget(
    env.USAGE_HUB_MAGPIE_DIR,
    homeDir,
    path.join(xdg && path.isAbsolute(xdg) ? xdg : path.join(homeDir, ".config"), "magpie"),
  );
  try {
    if (!(await fsImpl.stat(dir)).isDirectory()) return null;
  } catch {
    return null;
  }

  const result = {
    dir,
    log: "missing",
    lines: null,
    bytes: null,
    archivedParts: 0,
    error: null,
  };

  try {
    const names = await fsImpl.readdir(path.join(dir, "usage-archive"));
    // A rotated part exists as plain text and gzip for a while: one part.
    result.archivedParts = new Set(
      names.map((name) => MAGPIE_ARCHIVE_PART.exec(name)?.[1]).filter(Boolean),
    ).size;
  } catch {
    // No archive yet, or not listable.
  }

  const logPath = path.join(dir, "usage.jsonl");
  let handle;
  try {
    const info = await fsImpl.lstat(logPath);
    if (!info.isFile()) {
      // A link or special file could lead anywhere, so it is never opened.
      result.log = "unreadable";
      result.error = "not a regular file";
      return result;
    }
    handle = await fsImpl.open(logPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    const buffer = Buffer.allocUnsafe(65_536);
    let lines = 0;
    let position = 0;
    while (position < info.size) {
      const { bytesRead } = await handle.read(
        buffer,
        0,
        Math.min(buffer.length, info.size - position),
        position,
      );
      if (bytesRead === 0) break;
      for (let index = 0; index < bytesRead; index += 1) {
        if (buffer[index] === 0x0a) lines += 1;
      }
      position += bytesRead;
    }
    buffer.fill(0);
    result.log = "counted";
    result.lines = lines;
    result.bytes = info.size;
  } catch (error) {
    if (error?.code !== "ENOENT") {
      result.log = "unreadable";
      result.error = error?.code || "read error";
    }
  } finally {
    await handle?.close().catch(() => {});
  }
  return result;
}

function magpieCheck(found, home) {
  const where = homeRelative(found.dir, home);
  const archived = found.archivedParts
    ? `, ${found.archivedParts} archived part${found.archivedParts === 1 ? "" : "s"}`
    : "";
  const summary =
    found.log === "counted"
      ? `detected at ${where}: ${found.lines} usage log line${found.lines === 1 ? "" : "s"} (${formatByteSize(found.bytes)}${archived}; counted only, not read yet; support planned)`
      : found.log === "unreadable"
        ? `detected at ${where}: usage log cannot be counted (${found.error}${archived}; support planned)`
        : `detected at ${where}: no usage log yet (${archived ? `${archived.slice(2)}; ` : ""}support planned)`;
  return { id: "magpie", label: "Magpie", status: "info", summary, fix: null };
}

async function readCards(fetchImpl, port) {
  try {
    const response = await fetchImpl(`http://127.0.0.1:${port}/api/usage`, { signal: AbortSignal.timeout(2_000) });
    const body = response.ok ? await response.json() : null;
    return Array.isArray(body?.providers) ? body.providers : null;
  } catch {
    return null;
  }
}

// Which of the tools found here show a remaining quota. The running collector
// knows. Without one, only what a tool left on the disk can be judged, and
// nothing is started or asked to find out more.
async function checkRings(ids, { cards, env, homeDir }) {
  const result = { shown: [], missing: [], unknown: [], off: [], refused: [] };
  const list = (key) => (env[key] ?? "").toLowerCase().split(/[,;\s]+/).filter(Boolean);
  const selected = list("USAGE_HUB_PROVIDERS");
  const disabled = list("USAGE_HUB_DISABLE_PROVIDERS");
  const asking = createPolicyReader(env)().vendors;
  // A setting that keeps the tool from being asked is the thing to change.
  // Claude is asked only where the user chose that, and what went wrong then
  // is in the card's own words.
  const fix = (id, said) =>
    id === "claude" ? (said && !said.includes("/usage") ? null : RING_FIXES.claude)
      : !asking ? "Turn on Allow provider queries in the app's Sync & Privacy page"
        : sources[id]?.method === "passive" ? "Choose another collection method on the app's Sources page"
          : !discoveryEnabled(env) && ["antigravity", "grok"].includes(id) ? "Remove USAGE_HUB_AUTO_DISCOVERY, or set the program's path yourself"
            : RING_FIXES[id] ?? null;
  let sources = {};
  try {
    ({ sources } = await readDesktopPreferences(path.join(homeDir, ".usage-hub", "desktop-connections.json")));
  } catch {
    // The collector check above reports a damaged settings file.
  }
  for (const id of ids) {
    if (sources[id]?.mode === "off" || disabled.includes(id) || (selected.length && !selected.includes(id))) {
      result.off.push(id);
      continue;
    }
    const own = cards?.filter((card) => card?.id === id || String(card?.id).startsWith(`${id}--`)) ?? [];
    if (own.some((card) => card.state === "ready" && card.windows?.some((window) => Number.isFinite(window?.usedPercent)))) {
      result.shown.push(id);
    } else if (own.some((card) => card.state === "waiting")) {
      result.unknown.push(id);
    } else if (id === "opencode-go" && cards && !own.length && asking) {
      // The collector leaves this card out once OpenCode's own key is refused.
      result.refused.push(id);
    } else if (cards) {
      const said = own.find((card) => typeof card.message === "string" && card.message)?.message;
      result.missing.push({
        id,
        why: said ? redactCloudError(new Error(said)) : "It is installed here, but BurnRings has no quota reading from it",
        fix: fix(id, said),
      });
    } else if (id === "claude" && !(await readClaudeLocal(env))) {
      result.missing.push({ id, why: "Claude Code has saved no current usage figures on this machine", fix: fix(id) });
    } else {
      result.unknown.push(id);
    }
  }
  return result;
}

/**
 * Runs read-only diagnostics on the local installation and environment.
 */
export async function runDoctor({
  env = process.env,
  homeDir = homedir(),
  packageRoot,
  packageVersion = "unknown",
  nodeVersion = process.versions.node,
  platform = process.platform,
  arch = process.arch,
  currentUid = typeof process.getuid === "function" ? process.getuid() : null,
  fetchImpl = globalThis.fetch,
  probePortImpl = probeTcpPort,
  readAppVersionImpl = readAppVersion,
} = {}) {
  const checks = [];

  // 1. Node.js version
  if (meetsNodeRequirement(nodeVersion, MINIMUM_NODE_VERSION)) {
    checks.push({
      id: "node",
      label: "Node.js",
      status: "ok",
      summary: `v${nodeVersion} (requires >= ${MINIMUM_NODE_VERSION})`,
      fix: null,
    });
  } else {
    checks.push({
      id: "node",
      label: "Node.js",
      status: "fail",
      summary: `v${nodeVersion} is below minimum ${MINIMUM_NODE_VERSION}`,
      fix: `Install Node.js >= ${MINIMUM_NODE_VERSION} from https://nodejs.org`,
    });
  }

  // 2. Dashboard prebuilt pages
  if (packageRoot) {
    const pages = ["index.html", "display.html"];
    const missing = [];
    for (const page of pages) {
      try {
        await access(
          path.join(packageRoot, "dist", "server", "prerendered-routes", page),
          fsConstants.R_OK,
        );
      } catch {
        missing.push(page);
      }
    }
    if (missing.length === 0) {
      checks.push({
        id: "dashboard",
        label: "Dashboard bundle",
        status: "ok",
        summary: "Prebuilt web pages present (/, /display)",
        fix: null,
      });
    } else {
      checks.push({
        id: "dashboard",
        label: "Dashboard bundle",
        status: "fail",
        summary: `Missing prebuilt page(s): ${missing.join(", ")}`,
        fix: "npm run build",
      });
    }
  }

  // 3. Collector health on USAGE_HUB_PORT (default 4317)
  const rawCollectorPort = env.USAGE_HUB_PORT?.trim() || "";
  let healthy = null;
  const collectorPort =
    rawCollectorPort === ""
      ? 4317
      : /^\d+$/.test(rawCollectorPort)
        ? Number(rawCollectorPort)
        : NaN;
  if (!Number.isInteger(collectorPort) || collectorPort < 1 || collectorPort > 65_535) {
    checks.push({
      id: "collector",
      label: "Collector",
      status: "fail",
      summary: `Invalid USAGE_HUB_PORT "${env.USAGE_HUB_PORT}"`,
      fix: "Unset USAGE_HUB_PORT or set a whole number from 1 to 65535",
    });
  } else {
    try {
      const response = await fetchImpl(`http://127.0.0.1:${collectorPort}/healthz`, {
        signal: AbortSignal.timeout(1_500),
      });
      if (response.ok) {
        const body = await response.json();
        if (body?.ok === true) healthy = body;
      }
    } catch {
      // Handled below via port probe.
    }

    if (healthy) {
      if (healthy.state === "error") {
        const detail = redactCloudError(new Error(healthy.message || "collector reported an error"));
        checks.push({
          id: "collector",
          label: "Collector",
          status: "warn",
          summary: `Running on 127.0.0.1:${collectorPort} (v${healthy.version || "?"}) with error: ${detail}`,
          fix: "Check ~/.usage-hub/desktop-connections.json and restart the collector",
        });
      } else {
        checks.push({
          id: "collector",
          label: "Collector",
          status: "ok",
          summary: `Running on http://127.0.0.1:${collectorPort} (v${healthy.version || "?"}, state: ${healthy.state || "online"})`,
          fix: null,
        });
      }
    } else if (await probePortImpl(collectorPort)) {
      checks.push({
        id: "collector",
        label: "Collector",
        status: "fail",
        summary: `Port ${collectorPort} is held by another program (not burnrings)`,
        fix:
          platform === "darwin"
            ? `lsof -nP -iTCP:${collectorPort} -sTCP:LISTEN`
            : `Stop the program listening on port ${collectorPort} or set USAGE_HUB_PORT`,
      });
    } else {
      checks.push({
        id: "collector",
        label: "Collector",
        status: "warn",
        summary: `Not running on port ${collectorPort}`,
        fix: "burnrings",
      });
    }
  }

  // 4. ~/.usage-hub directory permissions & private env file
  const stateDir = path.join(homeDir, ".usage-hub");
  if (platform !== "win32") {
    try {
      const dirStat = await stat(stateDir);
      const dirMode = dirStat.mode & 0o777;
      if (dirStat.isDirectory() && (dirMode & 0o077) !== 0) {
        checks.push({
          id: "state-dir",
          label: "Config directory",
          status: "warn",
          summary: `${homeRelative(stateDir, homeDir)} permissions are ${dirMode.toString(8).padStart(4, "0")} (should be 0700)`,
          fix: `chmod 700 ${shellQuote(homeRelative(stateDir, homeDir))}`,
        });
      }
    } catch {
      // Directory may not exist yet.
    }
  }

  const envPath = resolveEnvTarget(
    env.USAGE_HUB_ENV_FILE,
    homeDir,
    path.join(stateDir, "env"),
  );
  const envResult = await inspectPrivateEnv(envPath, {
    home: homeDir,
    platform,
    currentUid,
  });
  checks.push(envResult.check);

  // 5. Optional cloud credential file permissions (only if present)
  if (platform !== "win32") {
    const viewCodePath = resolveEnvTarget(
      env.USAGE_HUB_VIEW_CODE_FILE || envResult.pathOverrides.get("USAGE_HUB_VIEW_CODE_FILE"),
      homeDir,
      path.join(stateDir, "view-code"),
    );
    const cloudCandidates = [
      path.join(stateDir, "cloud-secrets.json"),
      viewCodePath,
    ];
    const looseCloudFiles = [];
    for (const candidate of cloudCandidates) {
      try {
        const info = await stat(candidate);
        if (info.isFile() && (info.mode & 0o077) !== 0) {
          looseCloudFiles.push({
            display: homeRelative(candidate, homeDir),
            octal: (info.mode & 0o777).toString(8).padStart(4, "0"),
          });
        }
      } catch {
        // Not present.
      }
    }
    if (looseCloudFiles.length > 0) {
      checks.push({
        id: "cloud-files",
        label: "Cloud credentials",
        status: "warn",
        summary: looseCloudFiles
          .map((item) => `${item.display} has mode ${item.octal} (should be 0600)`)
          .join("; "),
        fix: `chmod 600 ${looseCloudFiles.map((item) => shellQuote(item.display)).join(" ")}`,
      });
    }
  }

  // 6. History DB check
  const dbPath = resolveEnvTarget(
    env.USAGE_HUB_DB || envResult.pathOverrides.get("USAGE_HUB_DB"),
    homeDir,
    path.join(stateDir, "usage.db"),
  );
  checks.push(await checkHistoryDatabase(dbPath, homeDir));

  // 7. Local AI tools & configured API providers (zero secrets!)
  const detectedTools = [];
  const foundIds = [];
  // As the collector sees it: what the private env file sets comes last.
  const effectiveEnv = { ...env, HOME: homeDir };
  for (const [key, value] of envResult.pathOverrides) {
    effectiveEnv[key] = value.startsWith("~") ? resolveEnvTarget(value, homeDir, value) : value;
  }
  const discovered = findTools(effectiveEnv);
  for (const tool of LOCAL_TOOLS) {
    const configuredBin =
      tool.binKey && (env[tool.binKey]?.trim() || envResult.pathOverrides.get(tool.binKey)?.trim());
    const binPath = configuredBin
      ? (await isExecutableFile(resolveEnvTarget(configuredBin, homeDir, configuredBin)))
        ? configuredBin
        : null
      : discovered.find(({ id }) => id === tool.id)?.path ?? await findExecutable(tool.binary, env.PATH, platform);
    const dirCandidate = tool.defaultDir
      ? resolveEnvTarget(
          env[tool.dirKey] || envResult.pathOverrides.get(tool.dirKey),
          homeDir,
          path.join(homeDir, tool.defaultDir),
        )
      : null;
    const hasDir = dirCandidate ? await isExistingDirectory(dirCandidate) : false;
    if (binPath || hasDir) {
      const how = binPath && hasDir ? "CLI + data" : binPath ? "CLI" : "data";
      detectedTools.push(`${tool.id} (${how})`);
      foundIds.push(tool.id);
    }
  }

  const configuredApis = [];
  for (const [providerId, keyName] of API_PROVIDER_KEYS) {
    const presentInEnv = typeof env[keyName] === "string" && env[keyName].trim().length > 0;
    if (presentInEnv || envResult.keyNames.has(keyName)) {
      configuredApis.push(providerId);
    }
  }

  if (!configuredApis.includes("opencode-go") &&
      wasDiscovered(await withDiscovered(effectiveEnv), "OPENCODE_GO_API_KEY")) {
    detectedTools.push("opencode-go (saved key)");
    foundIds.push("opencode-go");
  }

  if (detectedTools.length === 0 && configuredApis.length === 0) {
    checks.push({
      id: "sources",
      label: "AI sources",
      status: "warn",
      summary: "No local AI tools (codex/claude/agy/grok) or API keys detected",
      fix: "burnrings configure openrouter",
    });
  } else {
    const parts = [];
    if (detectedTools.length) parts.push(`local: ${detectedTools.join(", ")}`);
    if (configuredApis.length) parts.push(`API keys set: ${configuredApis.join(", ")}`);
    const rings = await checkRings(foundIds, {
      cards: healthy ? await readCards(fetchImpl, collectorPort) : null,
      env: effectiveEnv,
      homeDir,
    });
    // Finding a tool is not the same as reading its quota, so this is only
    // "ok" once every tool that is switched on has a ring.
    checks.push({
      id: "sources",
      label: "AI sources",
      status: rings.missing.length ? "warn" : rings.unknown.length ? "info" : "ok",
      summary: [
        ...parts,
        ...(rings.shown.length ? [`rings: ${rings.shown.join(", ")}`] : []),
        ...(rings.off.length ? [`switched off: ${rings.off.join(", ")}`] : []),
        // Nothing to repair, mostly: OpenCode keeps the key of a plan that has ended.
        ...(rings.refused.length ? [`saved key not accepted, the plan may have ended: ${rings.refused.join(", ")}`] : []),
        ...(rings.unknown.length ? [`not read yet: ${rings.unknown.join(", ")}`] : []),
      ].join(" | "),
      fix: rings.unknown.length && !healthy ? "burnrings" : null,
    });
    for (const { id, why, fix } of rings.missing) {
      checks.push({
        id: `ring-${id}`,
        label: `No ring for ${id}`,
        status: "warn",
        summary: why,
        fix,
      });
    }
  }

  // 8. Magpie gateway: detection only, one line, nothing when absent.
  const magpie = await detectMagpie({ env, homeDir });
  if (magpie) checks.push(magpieCheck(magpie, homeDir));

  // 9. macOS menu bar app status
  if (platform === "darwin") {
    const appName = "AI Usage Dashboard Menu Bar.app";
    const systemApp = path.join("/Applications", appName);
    const userApp = path.join(homeDir, "Applications", appName);
    const systemVersion = readAppVersionImpl(systemApp);
    const userVersion = readAppVersionImpl(userApp);
    const installedPath = systemVersion ? systemApp : userVersion ? userApp : null;
    const installedVersion = systemVersion || userVersion;

    if (installedVersion) {
      if (
        packageVersion !== "unknown" &&
        installedPath === userApp &&
        compareVersions(installedVersion, packageVersion) < 0
      ) {
        checks.push({
          id: "menubar",
          label: "macOS menu bar",
          status: "warn",
          summary: `v${installedVersion} installed at ${homeRelative(installedPath, homeDir)} (v${packageVersion} bundled)`,
          fix: "burnrings menubar",
        });
      } else {
        checks.push({
          id: "menubar",
          label: "macOS menu bar",
          status: "ok",
          summary: `v${installedVersion} installed at ${homeRelative(installedPath, homeDir)}`,
          fix: null,
        });
      }
    } else if (arch === "arm64") {
      checks.push({
        id: "menubar",
        label: "macOS menu bar",
        status: "info",
        summary: "Not installed yet (optional native menu bar app)",
        fix: "burnrings menubar",
      });
    }
  }

  return {
    version: packageVersion,
    ok: checks.every((check) => check.status !== "fail"),
    checks,
  };
}

const BADGE = {
  ok: "[OK]  ",
  warn: "[WARN]",
  fail: "[FAIL]",
  info: "[INFO]",
};

export function formatDoctorReport(report) {
  const lines = [`burnrings doctor (v${report.version})`, ""];
  for (const check of report.checks) {
    const badge = BADGE[check.status] || "[INFO]";
    lines.push(`${badge} ${check.label}: ${check.summary}`);
    if (check.fix) {
      const prefix = check.status === "info" ? "Hint" : "Fix";
      lines.push(`       ${prefix}: ${check.fix}`);
    }
  }
  const fails = report.checks.filter((check) => check.status === "fail").length;
  const warns = report.checks.filter((check) => check.status === "warn").length;
  lines.push("");
  if (fails > 0) {
    lines.push(
      `Summary: ${fails} failure(s), ${warns} warning(s). Address the failures above before starting.`,
    );
  } else if (warns > 0) {
    lines.push(
      `Summary: 0 failures, ${warns} warning(s). Everything essential is ready.`,
    );
  } else {
    lines.push("Summary: All checks passed.");
  }
  return `${lines.join("\n")}\n`;
}
