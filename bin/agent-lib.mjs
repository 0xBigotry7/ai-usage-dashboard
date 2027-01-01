/**
 * Headless Multi-Machine Agent (`burnrings agent`) library.
 *
 * Allows secondary Macs and Linux servers to passively collect local CLI token
 * logs and quota readings and push them to a primary BurnRings Hub.
 * Active provider requests require an explicit opt-in.
 *
 * Subcommands:
 *   setup    Interactive TTY wizard that verifies Hub reachability and saves
 *            ~/.usage-hub/agent-config.json (mode 0600).
 *   doctor   Read-only check of local log directories, passive safety, and Hub
 *            auth/connectivity without uploading or acquiring the collector lock.
 *   run      Continuous foreground daemon (FS watcher + periodic fallback scan;
 *            graceful SIGINT/SIGTERM/SIGHUP exit 0).
 *   once     Single scan + upload + exit (ideal for cron).
 *   preview  Dry-run JSON snapshot to stdout only (diagnostics to stderr),
 *            zero uploads, zero lock or disk writes.
 */
import { randomUUID } from "node:crypto";
import { existsSync, watch as fsWatch } from "node:fs";
import { mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { acquireCollectorLock, defaultCollectorLockDir } from "../collector/collector-lock.mjs";
import {
  createLimitsUploadBatcher,
  DEFAULT_LIMITS_MAX_WAIT_MS,
  DEFAULT_LIMITS_QUIET_MS,
  validateAndSanitizeLimits,
} from "../collector/fleet-merge.mjs";
import { claudeProjectsDir } from "../collector/claude-session-log.mjs";
import { scan as scanLeagueClient } from "../collector/league/route.mjs";
import { firstSyncSources, pieces, priceRow } from "../collector/league/stats.mjs";
import { commandCodeProjectsDir, geminiCliTmpDir, opencodePrimaryDataDir, qwenCodeProjectsDir } from "../collector/cli-log-parsers.mjs";
import { antigravityConversationsDir, kimiSessionsDir } from "../collector/local-token-logs.mjs";
import { withoutLocalDetails } from "../collector/outbound-snapshot.mjs";
import { collectLocalProviders } from "../collector/providers/index.mjs";
import { HUB_VERSION, resolveHomePath } from "../collector/shared.mjs";

export const AGENT_SUBCOMMANDS = ["setup", "doctor", "run", "once", "preview"];
export const DEFAULT_AGENT_CLIENTS = ["codex", "claude", "kimi", "antigravity"];
export const DEFAULT_AGENT_INTERVAL_MS = 300_000;
export const DEFAULT_AGENT_WATCH_DEBOUNCE_MS = 1_500;
export const DEFAULT_AGENT_LIMITS_REFRESH_MS = 300_000;
export const AGENT_UPLOAD_TIMEOUT_MS = 15_000;
export const AGENT_CONFIG_FILENAME = "agent-config.json";

const MIN_INTERVAL_MS = 1_000;
const MAX_CONFIG_FILE_BYTES = 256 * 1024;
const SUPPORTED_CLIENTS = new Set(firstSyncSources);
const MAX_TIMER_MS = 2_147_483_647;
const DEVICE_ID_SANITIZE_RE = /[^A-Za-z0-9._-]+/g;

const VALUE_OPTIONS = new Set([
  "hub",
  "secret",
  "device",
  "clients",
  "interval",
  "limit-providers",
  "limits-refresh-ms",
  "config",
  "data-dir",
]);

const OPTIONAL_BOOL_OPTIONS = new Set([
  "watch",
  "limits",
  "passive-only",
  "sync-session-titles",
]);

const FLAG_ONLY_OPTIONS = new Set(["once", "dry-run", "help"]);

function parseBooleanLiteral(raw) {
  if (typeof raw === "boolean") return raw;
  const value = String(raw ?? "").trim().toLowerCase();
  if (value === "1" || value === "true" || value === "yes" || value === "on") return true;
  if (value === "0" || value === "false" || value === "no" || value === "off") return false;
  return null;
}

function parsePositiveInt(raw, flagName) {
  const trimmed = String(raw ?? "").trim();
  if (!/^\d+$/.test(trimmed)) {
    return { error: `${flagName} must be a whole number of milliseconds, not "${raw}".` };
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < MIN_INTERVAL_MS || value > MAX_TIMER_MS) {
    return { error: `${flagName} must be between ${MIN_INTERVAL_MS} and ${MAX_TIMER_MS}ms.` };
  }
  return { value };
}

function parseCsvList(raw) {
  if (Array.isArray(raw)) {
    return [...new Set(raw.map((item) => String(item).trim().toLowerCase()).filter(Boolean))];
  }
  if (typeof raw !== "string") return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];
  return [...new Set(trimmed.split(/[,;\s]+/).map((item) => item.trim().toLowerCase()).filter(Boolean))];
}

function appendCsvTokens(existing, additions) {
  const seen = new Set();
  const out = [];
  for (const part of String(existing ?? "").split(/[,;\s]+/)) {
    const token = part.trim().toLowerCase();
    if (!token || seen.has(token)) continue;
    seen.add(token);
    out.push(token);
  }
  for (const addition of additions) {
    const token = String(addition).trim().toLowerCase();
    if (!token || seen.has(token)) continue;
    seen.add(token);
    out.push(token);
  }
  return out.join(",");
}

export function defaultDeviceId(rawHost = hostname()) {
  const cleaned = String(rawHost || "machine")
    .trim()
    .replace(/\.local$/i, "")
    .replace(DEVICE_ID_SANITIZE_RE, "-")
    .replace(/^[-._]+|[-._]+$/g, "")
    .slice(0, 64);
  return cleaned || "machine";
}

export function formatAgentHelp() {
  return `BurnRings Headless Agent (${HUB_VERSION})

Usage:
  burnrings agent <subcommand> [options]

Subcommands:
  setup      Interactive TTY wizard to verify Hub connectivity and save
             ~/.usage-hub/agent-config.json (mode 0600).
  doctor     Read-only check of local log sources, passive safety, and Hub auth.
  run        Continuous foreground daemon (FS watcher + periodic fallback scan).
  once       Single scan + upload + exit (for cron).
  preview    Print a file-only JSON snapshot (no network access or disk writes).

Options:
  --hub <url>                 Primary BurnRings Hub base URL.
  --secret <token>            Shared Bearer token for Hub ingest/summary.
  --device <id>               Unique device ID (defaults to sanitized hostname).
  --clients <csv>             Local CLI log sources (default: codex,claude,kimi,antigravity).
  --interval <ms>             Fallback scan interval in ms (default: 300000).
  --watch [bool]              Enable FS watcher (default: true, debounce 1500ms).
  --limits [bool]             Collect local/API quota limits (default: true).
  --limit-providers <csv>     Allowlist of quota providers ("" disables limits).
  --limits-refresh-ms <ms>    Expected limits refresh period in ms (default: 300000).
  --passive-only [bool]       Read local files only (default: true). Use false to
                              allow active provider requests in run/once.
  --sync-session-titles [b]   Opt in to syncing session titles (default: false).
  --config <path>             Path to agent-config.json.
  --data-dir <path>           Directory for collector lock and config.
  --once                      Run one cycle and exit (alias for subcommand "once").
  --dry-run                   Dry-run JSON preview (alias for subcommand "preview").
  -h, --help                  Show this help.

Precedence:
  CLI flag > ENV (BURNRINGS_AGENT_*) > ~/.usage-hub/agent-config.json > defaults`;
}

/**
 * Parse CLI arguments following `burnrings agent ...`.
 * Only explicitly passed flags are populated; omitted flags stay `undefined` so
 * config resolution can enforce `CLI > ENV > config file > defaults`.
 */
export function parseAgentArgs(argv = []) {
  const args = Array.isArray(argv) ? argv : [];
  const flags = {
    hubUrl: undefined,
    secret: undefined,
    deviceId: undefined,
    clients: undefined,
    intervalMs: undefined,
    watch: undefined,
    limits: undefined,
    limitProviders: undefined,
    limitsRefreshMs: undefined,
    passiveOnly: undefined,
    syncSessionTitles: undefined,
    configPath: undefined,
    dataDir: undefined,
    once: false,
    dryRun: false,
  };
  let subcommand = null;
  let help = false;

  const fail = (error) => ({
    subcommand: null,
    help: false,
    flags,
    error,
  });

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (typeof token !== "string") continue;

    if (token === "-h" || token === "--help") {
      help = true;
      continue;
    }

    if (token === "--no-watch") {
      flags.watch = false;
      continue;
    }
    if (token === "--no-limits") {
      flags.limits = false;
      continue;
    }

    if (token.startsWith("--")) {
      const eqIndex = token.indexOf("=");
      const name = eqIndex >= 0 ? token.slice(2, eqIndex) : token.slice(2);
      const inlineValue = eqIndex >= 0 ? token.slice(eqIndex + 1) : undefined;

      if (FLAG_ONLY_OPTIONS.has(name)) {
        if (inlineValue !== undefined) {
          return fail(`Option --${name} does not accept a value.`);
        }
        if (name === "once") flags.once = true;
        else if (name === "dry-run") flags.dryRun = true;
        else if (name === "help") help = true;
        continue;
      }

      if (OPTIONAL_BOOL_OPTIONS.has(name)) {
        let boolVal;
        if (inlineValue !== undefined) {
          boolVal = parseBooleanLiteral(inlineValue);
          if (boolVal === null) {
            return fail(`Option --${name} expects a boolean value (true/false), not "${inlineValue}".`);
          }
        } else if (i + 1 < args.length && parseBooleanLiteral(args[i + 1]) !== null) {
          boolVal = parseBooleanLiteral(args[i + 1]);
          i += 1;
        } else {
          boolVal = true;
        }
        if (name === "watch") flags.watch = boolVal;
        else if (name === "limits") flags.limits = boolVal;
        else if (name === "passive-only") flags.passiveOnly = boolVal;
        else if (name === "sync-session-titles") flags.syncSessionTitles = boolVal;
        continue;
      }

      if (VALUE_OPTIONS.has(name)) {
        let rawValue = inlineValue;
        if (rawValue === undefined) {
          if (i + 1 >= args.length || args[i + 1].startsWith("--")) {
            return fail(`Option --${name} requires a value.`);
          }
          rawValue = args[i + 1];
          i += 1;
        }

        if (name === "hub") {
          flags.hubUrl = rawValue.trim();
        } else if (name === "secret") {
          flags.secret = rawValue;
        } else if (name === "device") {
          flags.deviceId = rawValue.trim();
        } else if (name === "clients") {
          flags.clients = parseCsvList(rawValue);
        } else if (name === "limit-providers") {
          flags.limitProviders = parseCsvList(rawValue);
        } else if (name === "config") {
          flags.configPath = rawValue.trim();
        } else if (name === "data-dir") {
          flags.dataDir = rawValue.trim();
        } else if (name === "interval") {
          const parsed = parsePositiveInt(rawValue, "--interval");
          if (parsed.error) return fail(parsed.error);
          flags.intervalMs = parsed.value;
        } else if (name === "limits-refresh-ms") {
          const parsed = parsePositiveInt(rawValue, "--limits-refresh-ms");
          if (parsed.error) return fail(parsed.error);
          flags.limitsRefreshMs = parsed.value;
        }
        continue;
      }

      return fail(`Unknown option: --${name}`);
    }

    if (token.startsWith("-")) {
      return fail(`Unknown option: ${token}`);
    }

    if (subcommand === null) {
      if (token === "help") {
        help = true;
        continue;
      }
      if (!AGENT_SUBCOMMANDS.includes(token)) {
        return fail(
          `Unknown agent subcommand "${token}". Expected one of: ${AGENT_SUBCOMMANDS.join(", ")}.`,
        );
      }
      subcommand = token;
      continue;
    }

    return fail(`Unexpected extra argument: ${token}`);
  }

  let resolvedSubcommand = subcommand;
  if (flags.dryRun) {
    resolvedSubcommand = "preview";
  } else if (!resolvedSubcommand) {
    resolvedSubcommand = flags.once ? "once" : "run";
  }

  return {
    subcommand: resolvedSubcommand,
    help,
    flags,
    error: null,
  };
}

/**
 * Hard safety guard for `--passive-only` (and whenever `limits === false`).
 *
 * Guarantees a headless secondary machine NEVER triggers active Claude Code
 * CLI/PTY/OAuth probes, Claude Web cookie scraping, Volcengine billable probes,
 * or Minimax mcode renewal — while still allowing purely local read-only
 * `USAGE_HUB_CLAUDE_QUOTA_FILE` snapshots and local CLI session log scans.
 */
export function buildPassiveSafeEnv(baseEnv = process.env, options = {}) {
  const env = { ...(baseEnv ?? {}) };
  const enforcePassive = Boolean(options?.passiveOnly) || options?.limits === false;

  if (!enforcePassive) {
    return env;
  }

  env.USAGE_HUB_CLAUDE_OAUTH_USAGE = "0";
  delete env.USAGE_HUB_CLAUDE_BIN;
  delete env.USAGE_HUB_CLAUDE_SIGNIN_DIR;
  delete env.CLAUDE_WEB_COOKIE;

  env.USAGE_HUB_DISABLE_ACTIVE_PROBES = "1";
  env.VOLCENGINE_ALLOW_ACTIVE_PROBE = "0";
  env.MINIMAX_ALLOW_MCODE_RENEW = "0";

  const hasPassiveClaudeQuotaFile = Boolean(env.USAGE_HUB_CLAUDE_QUOTA_FILE?.trim());
  if (!hasPassiveClaudeQuotaFile) {
    env.USAGE_HUB_DISABLE_PROVIDERS = appendCsvTokens(env.USAGE_HUB_DISABLE_PROVIDERS, [
      "claude",
      "claude-fable",
    ]);
  }

  return env;
}

export async function loadAgentConfigFile(configPath) {
  try {
    const info = await stat(configPath);
    if (!info.isFile()) {
      throw new Error(`Agent config path ${configPath} is not a regular file.`);
    }
    if (info.size > MAX_CONFIG_FILE_BYTES) {
      throw new Error(`Agent config file ${configPath} exceeds maximum supported size.`);
    }
    const raw = await readFile(configPath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`Agent config file ${configPath} must contain a JSON object.`);
    }
    return parsed;
  } catch (error) {
    if (error?.code === "ENOENT") return {};
    throw error;
  }
}

export async function saveAgentConfigFile(configPath, configData) {
  const resolved = resolve(configPath);
  const dir = dirname(resolved);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tempPath = join(dir, `.${AGENT_CONFIG_FILENAME}.${process.pid}.${randomUUID()}.tmp`);
  const payload = `${JSON.stringify(configData, null, 2)}\n`;
  let handle;
  try {
    handle = await open(tempPath, "wx", 0o600);
    await handle.writeFile(payload, "utf8");
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(tempPath, resolved);
  } catch (error) {
    if (handle) await handle.close().catch(() => {});
    await rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
  return resolved;
}

function envBoolean(env, key) {
  if (env?.[key] === undefined || String(env[key]).trim() === "") return undefined;
  return parseBooleanLiteral(env[key]);
}

function envPositiveInt(env, key) {
  const raw = env?.[key];
  if (raw === undefined || String(raw).trim() === "") return undefined;
  const parsed = parsePositiveInt(raw, key);
  return parsed.error ? undefined : parsed.value;
}

function envCsv(env, key) {
  if (env?.[key] === undefined) return undefined;
  return parseCsvList(env[key]);
}

/**
 * Resolve effective agent configuration with strict precedence:
 *   CLI flag > ENV (BURNRINGS_AGENT_*) > ~/.usage-hub/agent-config.json > defaults
 */
export async function resolveAgentConfig(flags = {}, env = process.env, fileConfigOverride = null) {
  const dataDirRaw =
    flags.dataDir ??
    env?.BURNRINGS_AGENT_DATA_DIR?.trim() ??
    defaultCollectorLockDir(env);
  const dataDir = resolveHomePath(dataDirRaw);

  const configPathRaw =
    flags.configPath ??
    env?.BURNRINGS_AGENT_CONFIG?.trim() ??
    join(dataDir, AGENT_CONFIG_FILENAME);
  const configPath = resolveHomePath(configPathRaw);

  const saved = fileConfigOverride ?? (await loadAgentConfigFile(configPath));

  const savedHub = typeof saved.hubUrl === "string" ? saved.hubUrl.trim() : "";
  const envHub = env?.BURNRINGS_AGENT_HUB?.trim() || env?.BURNRINGS_AGENT_HUB_URL?.trim();
  const hubUrl = flags.hubUrl ?? (envHub || savedHub || null);
  // Never take a saved credential to a different destination. A command
  // that changes the Hub must also supply a secret for that Hub.
  const savedSecret = savedHub === hubUrl && typeof saved.secret === "string" ? saved.secret : "";
  const envSecret = !envHub || envHub === hubUrl ? env?.BURNRINGS_AGENT_SECRET : undefined;
  const secret = flags.secret ?? envSecret ?? savedSecret;

  const deviceId =
    flags.deviceId ??
    (env?.BURNRINGS_AGENT_DEVICE?.trim() || env?.BURNRINGS_AGENT_DEVICE_ID?.trim() || undefined) ??
    (typeof saved.deviceId === "string" && saved.deviceId.trim() ? saved.deviceId.trim() : undefined) ??
    defaultDeviceId();

  const clients =
    flags.clients ??
    envCsv(env, "BURNRINGS_AGENT_CLIENTS") ??
    (Array.isArray(saved.clients) ? parseCsvList(saved.clients) : undefined) ??
    [...DEFAULT_AGENT_CLIENTS];

  const intervalMs =
    flags.intervalMs ??
    envPositiveInt(env, "BURNRINGS_AGENT_INTERVAL_MS") ??
    envPositiveInt(env, "BURNRINGS_AGENT_INTERVAL") ??
    (typeof saved.intervalMs === "number" && saved.intervalMs >= MIN_INTERVAL_MS && saved.intervalMs <= MAX_TIMER_MS
      ? Math.round(saved.intervalMs)
      : undefined) ??
    DEFAULT_AGENT_INTERVAL_MS;

  const watch =
    flags.watch ??
    envBoolean(env, "BURNRINGS_AGENT_WATCH") ??
    (typeof saved.watch === "boolean" ? saved.watch : undefined) ??
    true;

  const limits =
    flags.limits ??
    envBoolean(env, "BURNRINGS_AGENT_LIMITS") ??
    (typeof saved.limits === "boolean" ? saved.limits : undefined) ??
    true;

  const limitProviders =
    flags.limitProviders ??
    envCsv(env, "BURNRINGS_AGENT_LIMIT_PROVIDERS") ??
    (Array.isArray(saved.limitProviders) ? parseCsvList(saved.limitProviders) : undefined) ??
    null;

  const limitsRefreshMs =
    flags.limitsRefreshMs ??
    envPositiveInt(env, "BURNRINGS_AGENT_LIMITS_REFRESH_MS") ??
    (typeof saved.limitsRefreshMs === "number" && saved.limitsRefreshMs >= MIN_INTERVAL_MS && saved.limitsRefreshMs <= MAX_TIMER_MS
      ? Math.round(saved.limitsRefreshMs)
      : undefined) ??
    DEFAULT_AGENT_LIMITS_REFRESH_MS;

  const passiveOnly =
    flags.passiveOnly ??
    envBoolean(env, "BURNRINGS_AGENT_PASSIVE_ONLY") ??
    (typeof saved.passiveOnly === "boolean" ? saved.passiveOnly : undefined) ??
    true;

  const syncSessionTitles =
    flags.syncSessionTitles ??
    envBoolean(env, "BURNRINGS_AGENT_SYNC_SESSION_TITLES") ??
    (typeof saved.syncSessionTitles === "boolean" ? saved.syncSessionTitles : undefined) ??
    false;

  return {
    dataDir,
    configPath,
    hubUrl,
    secret,
    deviceId,
    clients: clients.filter((client) => SUPPORTED_CLIENTS.has(client)),
    intervalMs,
    watch,
    limits,
    limitProviders,
    limitsRefreshMs,
    passiveOnly,
    syncSessionTitles,
  };
}

function formatDeviceCalendarDate(ms, timezone) {
  const date = new Date(ms);
  if (timezone) {
    try {
      const parts = new Intl.DateTimeFormat("en-US", {
        timeZone: timezone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).formatToParts(date);
      const y = parts.find((p) => p.type === "year")?.value;
      const m = parts.find((p) => p.type === "month")?.value;
      const d = parts.find((p) => p.type === "day")?.value;
      if (y && m && d) return `${y}-${m}-${d}`;
    } catch {
      // Fallback to UTC.
    }
  }
  return date.toISOString().slice(0, 10);
}

function emptyPeriod(meta = {}) {
  return {
    ...meta,
    totalTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    costUsd: 0,
    clients: {},
    clientCosts: {},
    models: {},
    modelCosts: {},
    timedTokens: 0,
    timedOutputTokens: 0,
    timedDurationMs: 0,
    burnRateTpm: 0,
    outputTokPerSec: 0,
    sessions: 0,
  };
}

function addRowToPeriod(period, row, costUsd, sessionSet) {
  const cache = row.cache ?? 0;
  const output = row.output ?? 0;
  const write = row.write ?? 0;
  const input = Math.max(0, row.total - cache - output - write);

  period.totalTokens += row.total;
  period.inputTokens += input;
  period.outputTokens += output;
  period.cacheReadTokens += cache;
  period.cacheWriteTokens += write;
  period.reasoningTokens += row.reasoning ?? 0;
  period.costUsd = Math.round((period.costUsd + costUsd) * 1e8) / 1e8;

  period.clients[row.source] = (period.clients[row.source] ?? 0) + row.total;
  period.clientCosts[row.source] = Math.round(((period.clientCosts[row.source] ?? 0) + costUsd) * 1e8) / 1e8;
  period.models[row.model] = (period.models[row.model] ?? 0) + row.total;
  period.modelCosts[row.model] = Math.round(((period.modelCosts[row.model] ?? 0) + costUsd) * 1e8) / 1e8;

  if (row.key) {
    sessionSet.add(`${row.source}:${row.date}:${row.key}`);
    period.sessions = sessionSet.size;
  }
}

function normalizeProviderCardToLimitRow(card, limitsRefreshMs) {
  const provider = String(card?.provider ?? card?.id ?? "").trim().toLowerCase();
  if (!provider) return null;
  const split = provider.includes("--")
    ? { base: provider.slice(0, provider.indexOf("--")), key: provider.slice(provider.indexOf("--") + 2) }
    : { base: provider, key: null };
  return {
    provider: split.base,
    accountKey: card.accountKey ?? split.key ?? null,
    status: card.status ?? card.state ?? "needs_configuration",
    shortName: card.shortName,
    accent: card.accent,
    billing: card.billing,
    plan: typeof card.plan === "string" ? card.plan : null,
    source: typeof card.source === "string" ? withoutLocalDetails(card.source) : null,
    sourceKind: typeof card.sourceKind === "string" ? card.sourceKind : null,
    updatedAt: card.updatedAt ?? null,
    windows: Array.isArray(card.windows) ? card.windows : [],
    balance: card.balance ?? null,
    refreshMs: limitsRefreshMs,
  };
}

/**
 * Build a complete fleet ingest snapshot from local CLI token logs and optional
 * passive/read-only quota providers.
 */
export async function buildAgentSnapshot(options = {}) {
  const nowMs = typeof options.now === "number" && Number.isFinite(options.now)
    ? options.now
    : Date.now();
  const deviceHost = typeof options.hostname === "string" && options.hostname.trim()
    ? options.hostname.trim()
    : options.deviceId?.trim() || hostname();
  const deviceId = typeof options.deviceId === "string" && options.deviceId.trim()
    ? options.deviceId.trim()
    : defaultDeviceId(deviceHost);
  const platform = options.platform ?? process.platform;
  // BurnRings' local log scanners (`collector/league/route.mjs`) bucket rows by
  // UTC calendar date (`YYYY-MM-DD`). Default to "UTC" so `periods.today` and
  // `periods.month` align deterministically across host timezones unless an
  // explicit timezone is supplied.
  const timezone =
    typeof options.timezone === "string" && options.timezone.trim()
      ? options.timezone.trim()
      : "UTC";
  const clients = Array.isArray(options.clients)
    ? parseCsvList(options.clients).filter((c) => SUPPORTED_CLIENTS.has(c))
    : [...DEFAULT_AGENT_CLIENTS];
  const limitsEnabled =
    options.limits !== false &&
    !(Array.isArray(options.limitProviders) && options.limitProviders.length === 0);
  const passiveOnly = options.passiveOnly !== false || !limitsEnabled;
  const limitsRefreshMs = options.limitsRefreshMs ?? DEFAULT_AGENT_LIMITS_REFRESH_MS;
  const intervalMs = options.intervalMs ?? options.syncUploadIntervalMs ?? DEFAULT_AGENT_INTERVAL_MS;
  const syncSessionTitles = Boolean(options.syncSessionTitles);

  const safeEnv = buildPassiveSafeEnv(options.env ?? process.env, {
    passiveOnly,
    limits: limitsEnabled,
  });

  const scanClient = options.scanClient ?? ((client, env, ts) => scanLeagueClient(client, env, ts, true));
  const collectLimits = options.collectLimits ?? collectLocalProviders;
  const logWarn = options.onWarn ?? (() => {});

  const todayDate = formatDeviceCalendarDate(nowMs, timezone);
  const currentMonth = todayDate.slice(0, 7);

  const today = emptyPeriod({ periodDate: todayDate });
  const month = emptyPeriod({ periodMonth: currentMonth });
  const allTime = emptyPeriod();
  const todaySessions = new Set();
  const monthSessions = new Set();
  const allTimeSessions = new Set();
  const dailyMap = new Map();

  for (const client of clients) {
    try {
      const result = await scanClient(client, safeEnv, nowMs);
      const rows = Array.isArray(result?.rows) ? result.rows : [];
      for (const row of rows.flatMap(pieces)) {
        if (!row || typeof row !== "object" || typeof row.date !== "string") continue;
        const costUsd = priceRow(row)?.costUsd ?? 0;
        addRowToPeriod(allTime, row, costUsd, allTimeSessions);
        if (row.date.slice(0, 7) === currentMonth) {
          addRowToPeriod(month, row, costUsd, monthSessions);
        }
        if (row.date === todayDate) {
          addRowToPeriod(today, row, costUsd, todaySessions);
        }

        let daily = dailyMap.get(row.date);
        if (!daily) {
          daily = {
            date: row.date,
            totalTokens: 0,
            costUsd: 0,
            clients: {},
            models: {},
          };
          dailyMap.set(row.date, daily);
        }
        daily.totalTokens += row.total;
        daily.costUsd = Math.round((daily.costUsd + costUsd) * 1e8) / 1e8;
        daily.clients[row.source] = (daily.clients[row.source] ?? 0) + row.total;
        daily.models[row.model] = (daily.models[row.model] ?? 0) + row.total;
      }
    } catch (error) {
      logWarn(`Skipping client "${client}" during log scan: ${error?.message || "unknown error"}`);
    }
  }

  let limitRows = [];
  if (limitsEnabled) {
    try {
      const providers = Array.isArray(options.limitProviders) ? parseCsvList(options.limitProviders) : null;
      const allowlist = providers && new Set(providers);
      // The selected token logs were already scanned above. Do not open
      // additional logs for estimates that would never go into a quota row.
      const rawCards = await collectLimits({
        ...safeEnv,
        USAGE_HUB_CODEX_LOG_ESTIMATE: "0",
        USAGE_HUB_CLAUDE_LOG_ESTIMATE: "0",
        USAGE_HUB_KIMI_LOG_ESTIMATE: "0",
        USAGE_HUB_ANTIGRAVITY_LOG_ESTIMATE: "0",
        USAGE_HUB_GROK_LOG_ESTIMATE: "0",
      }, {
        passiveOnly,
        quotaOnly: true,
        limitProviders: providers,
        quiet: true,
        now: nowMs,
      });
      const readable = (Array.isArray(rawCards) ? rawCards : [])
        .map((card) => normalizeProviderCardToLimitRow(card, limitsRefreshMs))
        .filter(row => row && (!allowlist || allowlist.has(row.provider)) &&
          (row.windows.length || row.balance != null));
      limitRows = validateAndSanitizeLimits(readable);
    } catch (error) {
      logWarn(`Quota limits collection failed: ${error?.message || "unknown error"}`);
      limitRows = [];
    }
  }

  const dailyTotals = [...dailyMap.values()].sort((a, b) => a.date.localeCompare(b.date));
  const generatedAt = new Date(nowMs).toISOString();

  return {
    schemaVersion: 1,
    deviceId,
    hostname: deviceHost,
    platform,
    timezone,
    generatedAt,
    updatedAt: generatedAt,
    syncUploadIntervalMs: intervalMs,
    limitsRefreshMs,
    passiveOnly,
    syncSessionTitles,
    agentRuntime: {
      version: HUB_VERSION,
      nodeVersion: process.version,
      passiveOnly,
      watch: options.watch !== false,
      limitsEnabled,
    },
    periods: {
      today,
      month,
      allTime,
    },
    limits: limitRows,
    dailyTotals,
  };
}

export function resolveHubEndpoint(hubUrl, routePath) {
  let parsed;
  try {
    parsed = new URL(String(hubUrl ?? "").trim());
  } catch {
    throw new Error("Invalid Hub URL. Expected a loopback HTTP or HTTPS URL.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Hub URL must use http:// or https://, got "${parsed.protocol}".`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("Hub URL must not embed credentials; pass --secret or BURNRINGS_AGENT_SECRET.");
  }
  if (parsed.protocol === "http:" && !["127.0.0.1", "[::1]", "localhost"].includes(parsed.hostname)) {
    throw new Error("Use HTTPS or a loopback tunnel for remote Hub connections.");
  }
  const basePath = parsed.pathname.replace(/\/+$/, "");
  const fullPath = basePath.endsWith(routePath) ? basePath : `${basePath}${routePath}`;
  parsed.pathname = fullPath;
  parsed.search = "";
  parsed.hash = "";
  return parsed;
}

export async function uploadAgentSnapshot(
  snapshot,
  { hubUrl, secret = "", fetchImpl = fetch, timeoutMs = AGENT_UPLOAD_TIMEOUT_MS } = {},
) {
  const endpoint = resolveHubEndpoint(hubUrl, "/api/fleet/ingest");
  const headers = {
    "Content-Type": "application/json",
    "User-Agent": `BurnRings-Agent/${HUB_VERSION}`,
    "X-BurnRings-Response": "minimal",
  };
  if (typeof secret === "string" && secret.trim()) {
    headers.Authorization = `Bearer ${secret.trim()}`;
  }

  const response = await fetchImpl(endpoint.toString(), {
    method: "POST",
    redirect: "error",
    headers,
    body: JSON.stringify(snapshot),
    signal: AbortSignal.timeout(timeoutMs),
  });

  const text = await response.text().catch(() => "");
  let payload = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = null;
  }

  if (!response.ok) {
    const detail = payload?.message || payload?.error || `HTTP ${response.status}`;
    const error = new Error(`Hub upload failed (HTTP ${response.status}): ${detail}`);
    error.status = response.status;
    throw error;
  }

  return payload ?? { ok: true };
}

async function probeHubSummary({ hubUrl, secret = "", fetchImpl = fetch, timeoutMs = AGENT_UPLOAD_TIMEOUT_MS }) {
  const endpoint = resolveHubEndpoint(hubUrl, "/api/fleet/summary");
  const headers = {
    Accept: "application/json",
    "X-BurnRings-Agent": "probe",
    "User-Agent": `BurnRings-Agent/${HUB_VERSION}`,
  };
  if (typeof secret === "string" && secret.trim()) {
    headers.Authorization = `Bearer ${secret.trim()}`;
  }

  const response = await fetchImpl(endpoint.toString(), {
    method: "GET",
    redirect: "error",
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  });

  const text = await response.text().catch(() => "");
  let payload = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = null;
  }

  if (!response.ok) {
    const detail = payload?.message || payload?.error || `HTTP ${response.status}`;
    return {
      ok: false,
      status: response.status,
      message: detail,
    };
  }
  return {
    ok: true,
    status: response.status,
    deviceCount: Array.isArray(payload?.devices) ? payload.devices.length : 0,
  };
}

function localLogDirectories(env) {
  const home = env?.HOME?.trim() || homedir();
  const codexHome = env?.CODEX_HOME?.trim() || join(home, ".codex");
  return {
    claude: claudeProjectsDir(env),
    codex: join(codexHome, "sessions"),
    kimi: kimiSessionsDir(env),
    antigravity: antigravityConversationsDir(env),
    opencode: opencodePrimaryDataDir(env),
    "gemini-cli": geminiCliTmpDir(env),
    "qwen-code": qwenCodeProjectsDir(env),
    "command-code": commandCodeProjectsDir(env),
  };
}

function promptQuestion(rl, promptText) {
  return new Promise((resolveAnswer) => {
    rl.question(promptText, (answer) => resolveAnswer(answer));
  });
}

function promptSecret(stdin, stdout, promptText) {
  return new Promise((resolveAnswer) => {
    let muted = false;
    const silentOutput = new Writable({
      write(chunk, encoding, callback) {
        if (!muted) stdout.write(chunk, encoding);
        callback();
      },
    });
    const rl = createInterface({
      input: stdin,
      output: silentOutput,
      terminal: Boolean(stdin.isTTY),
    });
    stdout.write(promptText);
    muted = true;
    rl.question("", (answer) => {
      muted = false;
      stdout.write("\n");
      rl.close();
      resolveAnswer(answer);
    });
  });
}

async function runSetupSubcommand(config, deps) {
  const { stdin, stdout, stderr, fetchImpl } = deps;
  if (!stdin?.isTTY || !stdout?.isTTY) {
    stderr.write(
      "burnrings agent setup requires an interactive TTY.\n" +
        "For non-interactive hosts, pass --hub/--secret flags or BURNRINGS_AGENT_* environment variables.\n",
    );
    return 1;
  }

  const rl = createInterface({ input: stdin, output: stdout });
  let hubUrl;
  let deviceId;
  let clients;
  let passiveOnly;
  try {
    const defaultHub = config.hubUrl || "http://127.0.0.1:4317";
    const hubAnswer = (await promptQuestion(rl, `BurnRings Hub URL [${defaultHub}]: `)).trim();
    hubUrl = hubAnswer || defaultHub;

    const defaultDevice = config.deviceId || defaultDeviceId();
    const deviceAnswer = (await promptQuestion(rl, `Unique device ID [${defaultDevice}]: `)).trim();
    deviceId = deviceAnswer || defaultDevice;

    const defaultClients = config.clients.join(",");
    const clientsAnswer = (await promptQuestion(rl, `Local CLI clients [${defaultClients}]: `)).trim();
    clients = parseCsvList(clientsAnswer || defaultClients).filter((c) => SUPPORTED_CLIENTS.has(c));

    const passiveAnswer = (await promptQuestion(rl, "Enable --passive-only safety mode? [Y/n]: ")).trim();
    passiveOnly = passiveAnswer === "" ? true : parseBooleanLiteral(passiveAnswer) !== false;
  } finally {
    rl.close();
  }

  const secretAnswer = (await promptSecret(stdin, stdout, "Shared secret (leave blank for localhost-only): ")).trim();
  const secret = secretAnswer || (hubUrl === config.hubUrl ? config.secret : "");

  try {
    const probe = await probeHubSummary({ hubUrl, secret, fetchImpl });
    if (!probe.ok) {
      stderr.write(`Hub check failed (HTTP ${probe.status}): ${probe.message}\nConfig was not written.\n`);
      return 1;
    }
  } catch (error) {
    stderr.write(`Could not reach Hub: ${error?.message || "unknown error"}\nConfig was not written.\n`);
    return 1;
  }

  const saved = {
    hubUrl,
    ...(secret ? { secret } : {}),
    deviceId,
    clients,
    intervalMs: config.intervalMs,
    watch: config.watch,
    limits: config.limits,
    ...(config.limitProviders ? { limitProviders: config.limitProviders } : {}),
    limitsRefreshMs: config.limitsRefreshMs,
    passiveOnly,
    syncSessionTitles: config.syncSessionTitles,
  };

  await saveAgentConfigFile(config.configPath, saved);
  stdout.write(`Verified Hub connectivity and saved agent configuration (0600) to ${config.configPath}\n`);
  return 0;
}

async function runDoctorSubcommand(config, deps) {
  const { stdout, stderr, env, fetchImpl } = deps;
  const safeEnv = buildPassiveSafeEnv(env, {
    passiveOnly: config.passiveOnly,
    limits: config.limits,
  });
  const dirs = localLogDirectories(safeEnv);
  const sources = config.clients.map((client) => ({
    client,
    path: dirs[client],
    present: Boolean(dirs[client] && existsSync(dirs[client])),
  }));

  const report = {
    ok: true,
    version: HUB_VERSION,
    deviceId: config.deviceId,
    configPath: config.configPath,
    configExists: existsSync(config.configPath),
    passiveOnly: config.passiveOnly,
    limitsEnabled:
      config.limits !== false &&
      !(Array.isArray(config.limitProviders) && config.limitProviders.length === 0),
    activeProbesDisabled:
      safeEnv.USAGE_HUB_DISABLE_ACTIVE_PROBES === "1" &&
      safeEnv.USAGE_HUB_CLAUDE_OAUTH_USAGE === "0" &&
      !safeEnv.USAGE_HUB_CLAUDE_BIN,
    sources,
    hub: {
      configured: Boolean(config.hubUrl),
      url: config.hubUrl ? resolveHubEndpoint(config.hubUrl, "/api/fleet/summary").origin : null,
      authConfigured: Boolean(config.secret),
      reachable: null,
      status: null,
    },
  };

  if (config.hubUrl) {
    try {
      const probe = await probeHubSummary({
        hubUrl: config.hubUrl,
        secret: config.secret,
        fetchImpl,
      });
      report.hub.reachable = probe.ok;
      report.hub.status = probe.status;
      if (!probe.ok) {
        report.ok = false;
        report.hub.error = probe.message;
      }
    } catch (error) {
      report.ok = false;
      report.hub.reachable = false;
      report.hub.error = error?.message || "Hub unreachable";
    }
  }

  stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (!report.ok) {
    stderr.write(`Agent doctor detected Hub connectivity/auth issues.\n`);
    return 1;
  }
  return 0;
}

async function runPreviewSubcommand(config, deps) {
  const { stdout, stderr, env, buildSnapshot, now } = deps;
  const snapshot = await buildSnapshot({
    ...config,
    passiveOnly: true,
    env,
    now: now(),
    onWarn: (message) => stderr.write(`[agent preview] ${message}\n`),
  });
  // Contract: `preview` outputs ONLY valid JSON to stdout; diagnostics go to stderr.
  stdout.write(`${JSON.stringify(snapshot, null, 2)}\n`);
  return 0;
}

async function runOnceSubcommand(config, deps) {
  const { stderr, env, fetchImpl, acquireLock, buildSnapshot, uploadSnapshot, now } = deps;
  if (!config.hubUrl) {
    stderr.write(
      "Missing Hub URL. Pass --hub <url>, set BURNRINGS_AGENT_HUB, or run `burnrings agent setup`.\n",
    );
    return 1;
  }

  const lock = acquireLock({ dir: config.dataDir, role: "agent" });
  if (!lock.acquired) {
    stderr.write(`[${lock.code || "COLLECTOR_BUSY"}] ${lock.message}\n`);
    return 1;
  }

  try {
    const snapshot = await buildSnapshot({
      ...config,
      env,
      now: now(),
      onWarn: (message) => stderr.write(`[agent] ${message}\n`),
    });
    const ack = await uploadSnapshot(snapshot, {
      hubUrl: config.hubUrl,
      secret: config.secret,
      fetchImpl,
    });
    stderr.write(
      `[agent] uploaded snapshot for "${config.deviceId}" ` +
        `(today=${snapshot.periods.today.totalTokens} tokens, fleetDevices=${ack?.fleetDevices ?? "?"})\n`,
    );
    return 0;
  } catch (error) {
    stderr.write(`[agent] once failed: ${error?.message || "unknown error"}\n`);
    return 1;
  } finally {
    lock.release();
  }
}

async function runDaemonSubcommand(config, deps) {
  const {
    stderr,
    env,
    fetchImpl,
    acquireLock,
    buildSnapshot,
    uploadSnapshot,
    watchFactory,
    signalTarget,
    now,
    onReady,
  } = deps;

  if (!config.hubUrl) {
    stderr.write(
      "Missing Hub URL. Pass --hub <url>, set BURNRINGS_AGENT_HUB, or run `burnrings agent setup`.\n",
    );
    return 1;
  }

  const lock = acquireLock({ dir: config.dataDir, role: "agent" });
  if (!lock.acquired) {
    stderr.write(`[${lock.code || "COLLECTOR_BUSY"}] ${lock.message}\n`);
    return 1;
  }

  let stopped = false;
  let inFlight = Promise.resolve();
  let intervalTimer = null;
  let watchDebounceTimer = null;
  const watchers = [];

  const batcher = createLimitsUploadBatcher({
    quietMs: DEFAULT_LIMITS_QUIET_MS,
    maxWaitMs: DEFAULT_LIMITS_MAX_WAIT_MS,
    onFlush(snapshot) {
      return uploadSnapshot(snapshot, {
        hubUrl: config.hubUrl,
        secret: config.secret,
        fetchImpl,
      });
    },
  });

  function enqueueCycle(reason) {
    if (stopped) return inFlight;
    const runCycle = async () => {
      if (stopped) return;
      try {
        const snapshot = await buildSnapshot({
          ...config,
          env,
          now: now(),
          onWarn: (message) => stderr.write(`[agent] ${message}\n`),
        });
        if (stopped) return;
        await batcher.flushNow(snapshot);
        stderr.write(
          `[agent] synced "${config.deviceId}" (${reason}, today=${snapshot.periods.today.totalTokens} tokens)\n`,
        );
      } catch (error) {
        stderr.write(`[agent] sync error (${reason}): ${error?.message || "unknown error"}\n`);
      }
    };
    inFlight = inFlight.then(runCycle, runCycle);
    return inFlight;
  }

  function scheduleWatchTrigger() {
    if (stopped) return;
    if (watchDebounceTimer !== null) clearTimeout(watchDebounceTimer);
    watchDebounceTimer = setTimeout(() => {
      watchDebounceTimer = null;
      void enqueueCycle("watch");
    }, DEFAULT_AGENT_WATCH_DEBOUNCE_MS);
    watchDebounceTimer.unref?.();
  }

  if (config.watch) {
    const dirs = localLogDirectories(env);
    for (const client of config.clients) {
      const targetDir = dirs[client];
      if (!targetDir || !existsSync(targetDir)) continue;
      try {
        const watcher = watchFactory(targetDir, { persistent: false }, () => {
          scheduleWatchTrigger();
        });
        watcher.on?.("error", () => {});
        watchers.push(watcher);
      } catch {
        // Unsupported watch path or platform limit; periodic fallback scan remains active.
      }
    }
  }

  intervalTimer = setInterval(() => {
    void enqueueCycle("interval");
  }, config.intervalMs);
  // This interval owns the foreground daemon's lifetime, including --no-watch.

  let resolveShutdown;
  const shutdownDone = new Promise((resolvePromise) => {
    resolveShutdown = resolvePromise;
  });

  function stop() {
    if (stopped) return;
    stopped = true;
    if (intervalTimer !== null) {
      clearInterval(intervalTimer);
      intervalTimer = null;
    }
    if (watchDebounceTimer !== null) {
      clearTimeout(watchDebounceTimer);
      watchDebounceTimer = null;
    }
    batcher.cancel();
    for (const watcher of watchers) {
      try {
        watcher.close?.();
      } catch {
        // Ignore watcher close errors.
      }
    }
    watchers.length = 0;
  }

  async function whenIdle() {
    await inFlight.catch(() => {});
  }

  let shuttingDown = false;
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  const handlers = new Map();

  async function handleSignal(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    stderr.write(`[agent] received ${signal}; stopping gracefully...\n`);
    stop();
    await whenIdle();
    lock.release();
    for (const [sig, fn] of handlers) {
      signalTarget?.off?.(sig, fn);
      signalTarget?.removeListener?.(sig, fn);
    }
    resolveShutdown(0);
  }

  for (const sig of signals) {
    const fn = () => {
      void handleSignal(sig);
    };
    handlers.set(sig, fn);
    signalTarget?.on?.(sig, fn);
  }

  await enqueueCycle("startup");
  onReady?.({
    stop: () => handleSignal("SIGTERM"),
    whenIdle,
    triggerScan: () => enqueueCycle("manual"),
    lock,
  });

  return shutdownDone;
}

/**
 * Execute `burnrings agent ...`. Returns a numeric exit code (0 or 1).
 */
export async function runAgentCommand(argv = [], deps = {}) {
  const runtimeDeps = {
    env: deps.env ?? process.env,
    stdin: deps.stdin ?? process.stdin,
    stdout: deps.stdout ?? process.stdout,
    stderr: deps.stderr ?? process.stderr,
    fetchImpl: deps.fetchImpl ?? fetch,
    acquireLock: deps.acquireLock ?? acquireCollectorLock,
    buildSnapshot: deps.buildSnapshot ?? buildAgentSnapshot,
    uploadSnapshot: deps.uploadSnapshot ?? uploadAgentSnapshot,
    watchFactory: deps.watchFactory ?? fsWatch,
    signalTarget: deps.signalTarget ?? process,
    now: deps.now ?? (() => Date.now()),
    onReady: deps.onReady ?? null,
    fileConfig: deps.fileConfig ?? null,
  };

  const parsed = parseAgentArgs(argv);
  if (parsed.error) {
    runtimeDeps.stderr.write(`${parsed.error}\nRun \`burnrings agent --help\` for usage.\n`);
    return 1;
  }

  if (parsed.help) {
    runtimeDeps.stdout.write(`${formatAgentHelp()}\n`);
    return 0;
  }

  let config;
  try {
    config = await resolveAgentConfig(parsed.flags, runtimeDeps.env, runtimeDeps.fileConfig);
  } catch (error) {
    runtimeDeps.stderr.write(`Failed to load agent config: ${error?.message || "unknown error"}\n`);
    return 1;
  }

  if (parsed.subcommand === "setup") {
    return runSetupSubcommand(config, runtimeDeps);
  }
  if (parsed.subcommand !== "preview" && config.hubUrl) {
    try {
      resolveHubEndpoint(config.hubUrl, "/api/fleet/ingest");
    } catch (error) {
      runtimeDeps.stderr.write(`${error.message}\n`);
      return 1;
    }
  }
  if (parsed.subcommand === "doctor") {
    return runDoctorSubcommand(config, runtimeDeps);
  }
  if (parsed.subcommand === "preview") {
    return runPreviewSubcommand(config, runtimeDeps);
  }
  if (parsed.subcommand === "once") {
    return runOnceSubcommand(config, runtimeDeps);
  }
  return runDaemonSubcommand(config, runtimeDeps);
}
