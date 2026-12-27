import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { homedir, hostname, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { providerMonth } from "../billing-cycle.mjs";
import {
  clampPercent,
  expectAnswer,
  killTool,
  notAProgram,
  numberOrNull,
  providerError,
  toIsoTime,
  TOOL_PROCESS,
} from "../shared.mjs";
import { sanitizeErrorText, stripTerminalStyling } from "../provider-refresh.mjs";

const ALIBABA = {
  id: "alibaba",
  name: "Alibaba Bailian",
  shortName: "AL",
  accent: "#ff6a00",
  authMessage: "Alibaba Bailian CLI is not signed in. Run bl auth login.",
};

const VALID_MODES = new Set(["cn-personal", "intl-personal", "cn", "intl"]);
const SHARED_BUDGET_MS = 15_000;
const MAX_OUTPUT_BYTES = 64 * 1024;
const PAGE_SIZE = 10;
const MAX_PAGES = 100;
const MAX_SEATS = 1_000;
const MAX_EXPAND_DEPTH = 12;

const WHITELISTED_ENV_KEYS = [
  "PATH",
  "HOME",
  "XDG_CONFIG_HOME",
  "BAILIAN_CONFIG_DIR",
  "DO_NOT_TRACK",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
];

const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", "constructor"]);

function resolveMode(env) {
  const raw = env?.ALIBABA_BAILIAN_MODE?.trim().toLowerCase() || "";
  if (!raw) return "cn-personal";
  return VALID_MODES.has(raw) ? raw : "invalid";
}

function isExecutableFile(filePath, accessFn = accessSync) {
  try {
    accessFn(filePath, constants.X_OK);
    return true;
  } catch {
    // Missing or not executable.
    return false;
  }
}

function discoverBlBinary(env, { accessFn = accessSync } = {}) {
  const explicit = env?.USAGE_HUB_BL_BIN?.trim();
  if (explicit) return { path: explicit, explicit: true };

  const pathDirs = String(env?.PATH || "")
    .split(delimiter)
    .filter(Boolean);
  const safeDirs = [
    ...pathDirs,
    join(homedir(), ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
  ];
  const seen = new Set();
  for (const dir of safeDirs) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    const candidate = join(dir, "bl");
    if (isExecutableFile(candidate, accessFn)) {
      return { path: candidate, explicit: false };
    }
  }
  return null;
}

export function isAlibabaConfigured(env = process.env, options = {}) {
  if (env?.USAGE_HUB_BL_BIN?.trim() || env?.ALIBABA_BAILIAN_MODE?.trim()) {
    return true;
  }
  if (options?.probeBinary === true) {
    return Boolean(discoverBlBinary(env, options));
  }
  return false;
}

function buildBlEnv(env, mode) {
  const source = env ?? {};
  const result = {
    HOME: source.HOME?.trim() || homedir(),
    PATH: source.PATH || "/usr/bin:/bin",
    NO_UPDATE_NOTIFIER: "1",
  };
  for (const key of WHITELISTED_ENV_KEYS) {
    if (typeof source[key] === "string" && source[key].trim()) {
      result[key] = source[key];
    }
  }
  if (mode === "cn") {
    result.BAILIAN_BASE_URL = "https://dashscope.aliyuncs.com";
    result.DASHSCOPE_BASE_URL = "https://dashscope.aliyuncs.com";
  } else if (mode === "intl") {
    result.BAILIAN_BASE_URL = "https://dashscope-intl.aliyuncs.com";
    result.DASHSCOPE_BASE_URL = "https://dashscope-intl.aliyuncs.com";
  }
  return result;
}

function expandEmbeddedJson(value, depth = 0) {
  if (depth >= MAX_EXPAND_DEPTH || value === null || value === undefined) {
    return value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (
      (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
      (trimmed.startsWith("[") && trimmed.endsWith("]"))
    ) {
      try {
        const parsed = JSON.parse(trimmed);
        return expandEmbeddedJson(parsed, depth + 1);
      } catch {
        // Plain string that merely looks JSON-like; keep untouched.
        return value;
      }
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => expandEmbeddedJson(item, depth + 1));
  }
  if (typeof value === "object") {
    const out = Object.create(null);
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(k)) continue;
      out[k] = expandEmbeddedJson(v, depth + 1);
    }
    return out;
  }
  return value;
}

function findFieldsCaseInsensitive(root, targetKeys) {
  const wanted = new Map(targetKeys.map((k) => [k.toLowerCase(), k]));
  const found = Object.create(null);
  const visited = new Set();

  function walk(node, depth) {
    if (depth > 20 || !node || typeof node !== "object") return;
    if (visited.has(node)) return;
    visited.add(node);

    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }

    for (const [k, v] of Object.entries(node)) {
      const canonical = wanted.get(k.toLowerCase());
      if (canonical && !Object.hasOwn(found, canonical)) {
        found[canonical] = v;
      }
      if (v && typeof v === "object") {
        walk(v, depth + 1);
      }
    }
  }

  walk(root, 0);
  return found;
}

// Parses epoch ms/s, ISO timestamps with explicit timezone, and Alibaba's
// bare "yyyy-MM-dd HH:mm[:ss]" console timestamps pinned to UTC+8 (+08:00).
function parseAlibabaTimestampIso(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return null;
    const ms = value < 1_000_000_000_000 ? value * 1000 : value;
    return toIsoTime(ms);
  }
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const numeric = Number(trimmed);
    if (!Number.isFinite(numeric) || numeric <= 0) return null;
    const ms = numeric < 1_000_000_000_000 ? numeric * 1000 : numeric;
    return toIsoTime(ms);
  }
  const bareMatch = trimmed.match(
    /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(?::(\d{2}))?$/,
  );
  if (bareMatch) {
    const [, datePart, hmPart, secPart] = bareMatch;
    const pinned = `${datePart}T${hmPart}:${secPart ?? "00"}+08:00`;
    return toIsoTime(pinned);
  }
  return toIsoTime(trimmed);
}

function parseTimestampMs(value) {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return null;
    return value < 1_000_000_000_000 ? value * 1000 : value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const numeric = Number(trimmed);
      if (!Number.isFinite(numeric) || numeric <= 0) return null;
      return numeric < 1_000_000_000_000 ? numeric * 1000 : numeric;
    }
    const iso = parseAlibabaTimestampIso(trimmed);
    return iso ? Date.parse(iso) : null;
  }
  return null;
}

const PERSONAL_SPECS = [
  {
    percentKey: "per5HourPercentage",
    resetKey: "per5HourResetTime",
    id: "five_hour",
    label: "5-hour",
    durationSeconds: 18_000,
  },
  {
    percentKey: "per1WeekPercentage",
    resetKey: "per1WeekResetTime",
    id: "weekly",
    label: "Weekly",
    durationSeconds: 604_800,
  },
  {
    percentKey: "per1MonthPercentage",
    resetKey: "per1MonthResetTime",
    id: "monthly",
    label: "Monthly",
    durationSeconds: 2_592_000,
  },
];

export function parseAlibabaPersonalUsage(
  rawPayload,
  {
    mode = "cn-personal",
    updatedAt = new Date().toISOString(),
    source = null,
  } = {},
) {
  const expanded = expandEmbeddedJson(rawPayload);
  expectAnswer(expanded && typeof expanded === "object");

  const targetKeys = PERSONAL_SPECS.flatMap((s) => [s.percentKey, s.resetKey]);
  const fields = findFieldsCaseInsensitive(expanded, targetKeys);

  const presentRatioKeys = PERSONAL_SPECS.filter(
    (s) => Object.hasOwn(fields, s.percentKey) && fields[s.percentKey] !== null && fields[s.percentKey] !== undefined,
  );
  expectAnswer(presentRatioKeys.length > 0);

  const windows = [];
  for (const spec of presentRatioKeys) {
    const rawRatio = fields[spec.percentKey];
    // Personal CLI returns strict [0.0, 1.0] numeric ratios.
    if (
      typeof rawRatio !== "number" ||
      !Number.isFinite(rawRatio) ||
      rawRatio < 0 ||
      rawRatio > 1
    ) {
      throw new Error(
        `Alibaba Bailian returned an invalid ratio for ${spec.percentKey}.`,
      );
    }
    const usedPercent = clampPercent(rawRatio * 100);
    const resetsAt = parseAlibabaTimestampIso(fields[spec.resetKey]);
    windows.push({
      id: spec.id,
      label: spec.label,
      durationSeconds: spec.durationSeconds,
      usedPercent,
      used: null,
      limit: null,
      remaining: null,
      resetsAt,
    });
  }

  const regionLabel = mode === "intl-personal" ? "Intl" : "CN";
  return {
    id: ALIBABA.id,
    name: ALIBABA.name,
    shortName: ALIBABA.shortName,
    accent: ALIBABA.accent,
    state: "ready",
    plan: `Personal Token Plan (${regionLabel})`,
    source: source || `Alibaba Bailian CLI (${mode})`,
    sourceKind: "cli",
    host: hostname(),
    updatedAt,
    windows,
    balance: null,
    message: null,
    tokenUsage: null,
    tokenEstimates: [],
  };
}

function extractSeatList(pagesOrSeats) {
  if (Array.isArray(pagesOrSeats)) {
    // Distinguish array of page envelopes vs flat array of seat items.
    const isPages = pagesOrSeats.every(
      (entry) =>
        entry &&
        typeof entry === "object" &&
        (Object.hasOwn(entry, "Data") || Object.hasOwn(entry, "Success")),
    );
    if (!isPages) return pagesOrSeats;
    const all = [];
    for (const page of pagesOrSeats) {
      expectAnswer(page.Success !== false);
      const items = page?.Data?.Items;
      expectAnswer(Array.isArray(items));
      all.push(...items);
    }
    return all;
  }
  expectAnswer(pagesOrSeats && typeof pagesOrSeats === "object");
  expectAnswer(pagesOrSeats.Success !== false);
  const items = pagesOrSeats?.Data?.Items;
  expectAnswer(Array.isArray(items));
  return items;
}

export function parseAlibabaTeamSeats(
  pagesOrSeats,
  {
    mode = "cn",
    nowMs = Date.now(),
    updatedAt = new Date().toISOString(),
    source = null,
  } = {},
) {
  const rawSeats = extractSeatList(pagesOrSeats);
  const uniqueBySeatId = new Map();
  for (const seat of rawSeats) {
    if (!seat || typeof seat !== "object") continue;
    const seatId = typeof seat.SeatId === "string" ? seat.SeatId.trim() : "";
    if (!seatId) continue;
    if (!uniqueBySeatId.has(seatId)) {
      uniqueBySeatId.set(seatId, seat);
    }
  }

  let activeSeats = 0;
  let total = 0;
  let remaining = 0;
  const starts = new Set();
  const ends = new Set();

  for (const seat of uniqueBySeatId.values()) {
    if (seat.Status !== "NORMAL") continue;
    const seatStart = parseTimestampMs(seat.StartTime);
    const seatEnd = parseTimestampMs(seat.EndTime);
    if (seatStart === null || seatEnd === null) continue;
    if (!(seatStart <= nowMs && nowMs < seatEnd)) continue;

    const equities = Array.isArray(seat.EquityList) ? seat.EquityList : [];
    const activeCredits = equities.filter((eq) => {
      if (!eq || typeof eq !== "object") return false;
      if (eq.EquityType !== "CREDITS") return false;
      const cycleStart = parseTimestampMs(eq.CycleStartTime);
      const cycleEnd = parseTimestampMs(eq.CycleEndTime);
      if (cycleStart === null || cycleEnd === null) return false;
      return cycleStart <= nowMs && nowMs < cycleEnd;
    });

    // Require exactly 1 active CREDITS equity per seat with valid bounds.
    if (activeCredits.length !== 1) continue;
    const credit = activeCredits[0];
    const limit = numberOrNull(credit.CycleTotalValue);
    const left = numberOrNull(credit.CycleSurplusValue);
    if (limit === null || left === null || limit <= 0 || left < 0 || left > limit) {
      continue;
    }

    activeSeats += 1;
    total += limit;
    remaining += left;
    const cStart = parseTimestampMs(credit.CycleStartTime);
    const cEnd = parseTimestampMs(credit.CycleEndTime);
    if (cStart !== null) starts.add(cStart);
    if (cEnd !== null) ends.add(cEnd);
  }

  const regionLabel = mode === "intl" ? "Intl" : "CN";
  const resolvedSource = source || `Alibaba Bailian CLI (${mode})`;

  if (activeSeats === 0) {
    return {
      id: ALIBABA.id,
      name: ALIBABA.name,
      shortName: ALIBABA.shortName,
      accent: ALIBABA.accent,
      state: "ready",
      plan: `Team Token Plan (${regionLabel})`,
      source: resolvedSource,
      sourceKind: "cli",
      host: hostname(),
      updatedAt,
      windows: [],
      balance: null,
      message: "No active Alibaba Bailian team seats in the current cycle.",
      tokenUsage: null,
      tokenEstimates: [],
    };
  }

  const used = total - remaining;
  const usedPercent = clampPercent((used / total) * 100);
  // Publish resetsAt ONLY when every active seat shares the exact same CycleEndTime.
  const resetsAt = ends.size === 1 ? toIsoTime([...ends][0]) : null;
  const monthMeta =
    starts.size === 1 && ends.size === 1
      ? providerMonth([...starts][0], [...ends][0], updatedAt)
      : null;

  return {
    id: ALIBABA.id,
    name: ALIBABA.name,
    shortName: ALIBABA.shortName,
    accent: ALIBABA.accent,
    state: "ready",
    plan: `Team Token Plan (${regionLabel})`,
    source: resolvedSource,
    sourceKind: "cli",
    host: hostname(),
    updatedAt,
    windows: [
      {
        id: "monthly",
        label: "Team Credits",
        durationSeconds: 2_592_000,
        ...(monthMeta ?? null),
        usedPercent,
        used,
        limit: total,
        remaining,
        resetsAt,
      },
    ],
    balance: null,
    message:
      ends.size > 1
        ? `Aggregated across ${activeSeats} active team seats with staggered billing cycles.`
        : `Aggregated across ${activeSeats} active team ${activeSeats === 1 ? "seat" : "seats"}.`,
    tokenUsage: null,
    tokenEstimates: [],
  };
}

function runBlCommand(binary, args, env, { execFileImpl = null, timeoutMs = SHARED_BUDGET_MS } = {}) {
  if (timeoutMs <= 0) {
    return Promise.reject(new Error("Alibaba Bailian CLI request timed out."));
  }

  if (typeof execFileImpl === "function") {
    return execFileImpl(binary, args, {
      cwd: tmpdir(),
      env,
      shell: false,
      timeout: timeoutMs,
      maxBuffer: MAX_OUTPUT_BYTES,
    })
      .then((result) => {
        const stdout = typeof result === "string" ? result : String(result?.stdout ?? "");
        if (Buffer.byteLength(stdout, "utf8") > MAX_OUTPUT_BYTES) {
          throw new Error("bl produced more output than the 64 KiB limit.");
        }
        return stdout;
      })
      .catch((err) => {
        if (err?.code === 3 || err?.exitCode === 3) {
          const authErr = new Error("Alibaba Bailian CLI is not signed in. Run bl auth login.");
          authErr.exitCode = 3;
          throw authErr;
        }
        throw err;
      });
  }

  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      cwd: tmpdir(),
      env,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      ...TOOL_PROCESS,
    });
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;

    function finish(error, output) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(output);
    }

    function abort(reason) {
      if (child.pid) killTool(child);
      child.stdout.destroy();
      child.stderr.destroy();
      finish(new Error(`Alibaba Bailian CLI failed: ${reason}`));
    }

    const timer = setTimeout(
      abort,
      timeoutMs,
      `no answer within ${Math.ceil(timeoutMs / 1000)} seconds`,
    );

    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      if (settled) return;
      stdoutBytes += Buffer.byteLength(chunk, "utf8");
      if (stdoutBytes > MAX_OUTPUT_BYTES) {
        abort("output exceeded 64 KiB limit");
        return;
      }
      stdout += chunk;
    });

    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      if (settled) return;
      stderrBytes += Buffer.byteLength(chunk, "utf8");
      if (stderrBytes > MAX_OUTPUT_BYTES) {
        abort("stderr exceeded 64 KiB limit");
        return;
      }
      stderr += chunk;
    });

    child.on("error", (err) => {
      child.stdout.destroy();
      child.stderr.destroy();
      finish(
        Object.assign(
          new Error(`Alibaba Bailian CLI failed: ${sanitizeErrorText(err.message)}`),
          err,
        ),
      );
    });

    child.on("close", (code, signal) => {
      // ExitCode.AUTH === 3 => missing or expired CLI login.
      if (code === 3) {
        const authErr = new Error("Alibaba Bailian CLI is not signed in. Run bl auth login.");
        authErr.exitCode = 3;
        return finish(authErr);
      }
      if (code === 0) return finish(null, stdout);
      const detail =
        sanitizeErrorText(stripTerminalStyling(stderr || stdout), 160) ||
        (signal ? `ended by ${signal}` : `exit code ${code}`);
      finish(new Error(`Alibaba Bailian CLI failed: ${detail}`));
    });
  });
}

function needsSetup(message, source, updatedAt) {
  return {
    ...providerError(ALIBABA, new Error(message), source, updatedAt),
    state: "needs_configuration",
    retryable: false,
    tokenUsage: null,
    tokenEstimates: [],
  };
}

export async function collectAlibabaUsage(env = process.env, options = {}) {
  const updatedAt = options.updatedAt || new Date().toISOString();
  const mode = resolveMode(env);
  if (mode === "invalid") {
    return needsSetup(
      "ALIBABA_BAILIAN_MODE must be one of: cn-personal, intl-personal, cn, intl.",
      "Alibaba Bailian CLI",
      updatedAt,
    );
  }

  const source = `Alibaba Bailian CLI (${mode})`;
  const discovered = options.execFileImpl
    ? { path: env?.USAGE_HUB_BL_BIN?.trim() || "bl", explicit: Boolean(env?.USAGE_HUB_BL_BIN?.trim()) }
    : discoverBlBinary(env, options);

  if (!discovered) {
    return needsSetup(
      "Alibaba Bailian CLI (bl) was not found. Install bl and run bl auth login, or set USAGE_HUB_BL_BIN.",
      "Waiting for Alibaba Bailian CLI",
      updatedAt,
    );
  }

  const blEnv = buildBlEnv(env, mode);
  const budgetMs = options.timeoutMs ?? SHARED_BUDGET_MS;
  const deadline = Date.now() + budgetMs;

  try {
    if (mode === "cn-personal" || mode === "intl-personal") {
      const consoleRegion = mode === "intl-personal" ? "ap-southeast-1" : "cn-beijing";
      const consoleSite = mode === "intl-personal" ? "international" : "domestic";
      const args = [
        "console",
        "call",
        "--api",
        "zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/usage",
        "--data",
        "{}",
        "--console-region",
        consoleRegion,
        "--console-site",
        consoleSite,
        "--output",
        "json",
      ];
      const raw = await runBlCommand(discovered.path, args, blEnv, {
        execFileImpl: options.execFileImpl,
        timeoutMs: Math.max(1, deadline - Date.now()),
      });
      let parsed;
      try {
        parsed = JSON.parse(stripTerminalStyling(raw));
      } catch {
        throw new Error("Alibaba Bailian CLI returned output that could not be parsed as JSON.");
      }
      return parseAlibabaPersonalUsage(parsed, { mode, updatedAt, source });
    }

    // Variant 2: Team (cn / intl) with paginated list-seats up to MAX_SEATS (1000).
    const pages = [];
    const seenSeatIds = new Set();
    for (let pageNo = 1; pageNo <= MAX_PAGES; pageNo += 1) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        throw new Error("Alibaba Bailian CLI timed out while paginating team seats.");
      }
      const args = [
        "token-plan",
        "list-seats",
        "--page-no",
        String(pageNo),
        "--page-size",
        String(PAGE_SIZE),
        "--output",
        "json",
      ];
      const raw = await runBlCommand(discovered.path, args, blEnv, {
        execFileImpl: options.execFileImpl,
        timeoutMs: remainingMs,
      });
      let page;
      try {
        page = JSON.parse(stripTerminalStyling(raw));
      } catch {
        throw new Error("Alibaba Bailian CLI returned invalid JSON for team seats.");
      }
      expectAnswer(page && typeof page === "object" && page.Success !== false);
      const items = page?.Data?.Items;
      expectAnswer(Array.isArray(items));
      pages.push(page);

      for (const item of items) {
        const seatId = typeof item?.SeatId === "string" ? item.SeatId.trim() : "";
        if (seatId) seenSeatIds.add(seatId);
      }

      const total = numberOrNull(page?.Data?.Total);
      if (
        items.length === 0 ||
        items.length < PAGE_SIZE ||
        seenSeatIds.size >= MAX_SEATS ||
        (total !== null && pageNo * PAGE_SIZE >= total)
      ) {
        break;
      }
    }

    return parseAlibabaTeamSeats(pages, {
      mode,
      nowMs: options.nowMs ?? Date.now(),
      updatedAt,
      source,
    });
  } catch (error) {
    if (error?.exitCode === 3 || error?.code === 3) {
      return needsSetup(
        "Alibaba Bailian CLI is not signed in. Run bl auth login.",
        source,
        updatedAt,
      );
    }
    const wrongPath = discovered.explicit
      ? notAProgram(error, "USAGE_HUB_BL_BIN")
      : null;
    if (wrongPath) {
      return needsSetup(wrongPath, source, updatedAt);
    }
    const safeError = Object.assign(
      new Error(sanitizeErrorText(error?.message) || "Alibaba Bailian CLI request failed"),
      error,
    );
    return {
      ...providerError(ALIBABA, safeError, source, updatedAt),
      tokenUsage: null,
      tokenEstimates: [],
    };
  }
}
