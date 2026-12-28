import { lstat, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import { antigravity, kimi } from "./league/local-logs.mjs";

const DAY_MS = 86_400_000;
const WEEK_SECONDS = 7 * 24 * 60 * 60;
const SCAN_WINDOW_MS = 8 * DAY_MS;
const CACHE_TTL_MS = 60_000;
const MAX_CACHE_ENTRIES = 16;

// Control and bidi formatting characters that must never enter model labels.
// eslint-disable-next-line no-control-regex -- intentionally stripping control/bidi characters
const UNSAFE_LABEL_CHARS = /[\u0000-\u001f\u007f-\u009f\u200b\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;

const scanCache = new Map();

export function _clearLocalTokenLogCache() {
  scanCache.clear();
}

function isDisabled(env, key) {
  return /^(?:0|false|off|no)$/i.test(String(env?.[key] ?? "").trim());
}

function normalizedEnv(env) {
  const source = env ?? {};
  const result = { ...source };
  if (typeof source.HOME === "string") result.HOME = source.HOME.trim();
  if (typeof source.KIMI_CODE_HOME === "string") {
    result.KIMI_CODE_HOME = source.KIMI_CODE_HOME.trim();
  }
  return result;
}

export function kimiSessionsDir(env = process.env) {
  const clean = normalizedEnv(env);
  const root = clean.KIMI_CODE_HOME || join(clean.HOME || homedir(), ".kimi-code");
  return join(root, "sessions");
}

export function antigravityConversationsDir(env = process.env) {
  const clean = normalizedEnv(env);
  return join(clean.HOME || homedir(), ".gemini", "antigravity-cli", "conversations");
}

function localDayStartMs(now) {
  const date = new Date(now);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

function sanitizeModelLabel(raw, fallback) {
  if (typeof raw !== "string") return fallback;
  const cleaned = raw.replace(UNSAFE_LABEL_CHARS, "").trim().slice(0, 60);
  return cleaned || fallback;
}

function modelId(prefix, label, usedIds) {
  const slug =
    label
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "unknown";
  const base = `${prefix}-log-${slug}`.slice(0, 74);
  let candidate = base;
  let suffix = 2;
  while (usedIds.has(candidate)) {
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }
  usedIds.add(candidate);
  return candidate;
}

function resolveWeeklyPeriod(windows, now) {
  const fallback = {
    periodId: "rolling_7d",
    sinceMs: now - WEEK_SECONDS * 1000,
    periodSeconds: WEEK_SECONDS,
  };
  if (!Array.isArray(windows) || !windows.length) return fallback;
  const candidates = windows.filter((window) => {
    if (!window || window.durationSeconds !== WEEK_SECONDS || !window.resetsAt) {
      return false;
    }
    const resetsAtMs = Date.parse(window.resetsAt);
    if (!Number.isFinite(resetsAtMs)) return false;
    const startMs = resetsAtMs - window.durationSeconds * 1000;
    return startMs <= now && resetsAtMs > now;
  });
  if (!candidates.length) return fallback;
  // Exact "weekly" id wins (Kimi); otherwise use the headline (last) weekly
  // pool (Antigravity sorts the tightest weekly pool last).
  const chosen =
    candidates.find((window) => window.id === "weekly") ||
    candidates[candidates.length - 1];
  const resetsAtMs = Date.parse(chosen.resetsAt);
  const startMs = resetsAtMs - chosen.durationSeconds * 1000;
  return {
    periodId: "weekly_cycle",
    sinceMs: startMs,
    periodSeconds: chosen.durationSeconds,
  };
}

async function fingerprintFlatDbDir(root) {
  let rootInfo;
  try {
    rootInfo = await lstat(root);
  } catch (error) {
    if (error?.code === "ENOENT") return { status: "missing" };
    return { status: "bypass" };
  }
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    return { status: "bypass" };
  }
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return { status: "missing" };
    return { status: "bypass" };
  }
  const dbNames = [];
  for (const entry of entries) {
    if (!entry.name.endsWith(".db")) continue;
    if (entry.isSymbolicLink()) return { status: "bypass" };
    if (entry.isFile()) dbNames.push(entry.name);
  }
  if (!dbNames.length) return { status: "empty" };
  dbNames.sort();
  const parts = [];
  for (const name of dbNames) {
    try {
      const info = await stat(join(root, name), { bigint: true });
      parts.push(`${name}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`);
    } catch {
      return { status: "bypass" };
    }
  }
  return { status: "ok", fingerprint: parts.join("\n") };
}

async function collectKimiFingerprintEntries(root, dir, depth, parts) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return true;
    return false;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isSymbolicLink()) return false;
    if (entry.isDirectory()) {
      if (depth >= 12) return false;
      const ok = await collectKimiFingerprintEntries(root, path, depth + 1, parts);
      if (!ok) return false;
    } else if (entry.isFile() && entry.name === "wire.jsonl") {
      try {
        const info = await stat(path, { bigint: true });
        const rel = relative(root, path).split("\\").join("/");
        parts.push(`${rel}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`);
      } catch {
        return false;
      }
    }
  }
  return true;
}

async function fingerprintKimiSessionsDir(root) {
  let rootInfo;
  try {
    rootInfo = await lstat(root);
  } catch (error) {
    if (error?.code === "ENOENT") return { status: "missing" };
    return { status: "bypass" };
  }
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    return { status: "bypass" };
  }
  const parts = [];
  const ok = await collectKimiFingerprintEntries(root, root, 0, parts);
  if (!ok) return { status: "bypass" };
  if (!parts.length) return { status: "empty" };
  parts.sort();
  return { status: "ok", fingerprint: parts.join("\n") };
}

function summarizeRecords(records, sinceMs, untilMs, { idPrefix, fallbackModel, normalizeSessionKey }) {
  const modelTotals = new Map();
  const countedSessions = new Set();
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let outputTokens = 0;
  let reasoningOutputTokens = 0;
  let hasReasoning = false;

  for (const record of records) {
    if (record.ms < sinceMs || record.ms > untilMs) continue;
    inputTokens += record.inputTokens;
    cachedInputTokens += record.cachedInputTokens;
    outputTokens += record.outputTokens;
    if (record.reasoningOutputTokens !== null) {
      reasoningOutputTokens += record.reasoningOutputTokens;
      hasReasoning = true;
    }
    countedSessions.add(normalizeSessionKey(record.key));

    const label = sanitizeModelLabel(record.model, fallbackModel);
    const entry = modelTotals.get(label) || {
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
      hasReasoning: false,
    };
    entry.inputTokens += record.inputTokens;
    entry.cachedInputTokens += record.cachedInputTokens;
    entry.outputTokens += record.outputTokens;
    if (record.reasoningOutputTokens !== null) {
      entry.reasoningOutputTokens += record.reasoningOutputTokens;
      entry.hasReasoning = true;
    }
    modelTotals.set(label, entry);
  }

  const usedIds = new Set();
  const models = Array.from(modelTotals, ([label, entry]) => ({
    label,
    entry,
    estimatedTokens: entry.inputTokens + entry.outputTokens,
  }))
    .sort((left, right) => right.estimatedTokens - left.estimatedTokens || left.label.localeCompare(right.label))
    .map(({ label, entry, estimatedTokens }) => ({
      id: modelId(idPrefix, label, usedIds),
      label,
      estimatedTokens,
      inputTokens: entry.inputTokens,
      cachedInputTokens: entry.cachedInputTokens,
      outputTokens: entry.outputTokens,
      ...(entry.hasReasoning && entry.reasoningOutputTokens <= entry.outputTokens
        ? { reasoningOutputTokens: entry.reasoningOutputTokens }
        : {}),
      countedInTotal: true,
    }));

  return {
    totalTokens: inputTokens + outputTokens,
    inputTokens,
    cachedInputTokens,
    outputTokens,
    ...(hasReasoning && reasoningOutputTokens <= outputTokens
      ? { reasoningOutputTokens }
      : {}),
    sessionCount: countedSessions.size,
    models,
  };
}

function sessionLogEstimate(
  summary,
  sinceMs,
  periodSeconds,
  periodId,
  assumption,
  coverageNote,
  zeroIsAReading = false,
) {
  if (summary.totalTokens === 0 && !zeroIsAReading) return null;
  return {
    basis: "session_logs",
    periodId,
    scope: "local_device",
    estimated: Boolean(coverageNote),
    totalTokens: summary.totalTokens,
    inputTokens: summary.inputTokens,
    cachedInputTokens: summary.cachedInputTokens,
    outputTokens: summary.outputTokens,
    ...(summary.reasoningOutputTokens !== undefined
      ? { reasoningOutputTokens: summary.reasoningOutputTokens }
      : {}),
    periodSeconds,
    periodStartAt: new Date(sinceMs).toISOString(),
    sessionCount: summary.sessionCount,
    models: summary.models,
    assumption: coverageNote ? `${assumption} ${coverageNote}` : assumption,
    ...(coverageNote ? { coverageNote } : {}),
  };
}

const PROVIDERS = {
  kimi: {
    idPrefix: "kimi",
    fallbackModel: "Kimi Code",
    disableEnv: "USAGE_HUB_KIMI_LOG_ESTIMATE",
    rootDir: kimiSessionsDir,
    fingerprint: fingerprintKimiSessionsDir,
    scan: kimi,
    normalizeSessionKey: (key) => String(key ?? ""),
    coverageNote: "Some session log files or records could not be read, so this total is approximate.",
    assumptions: {
      today:
        "Counts per-turn usage from this machine's Kimi Code session logs since local midnight; total = input (incl. cached input) + output; prompts are never read.",
      weekly_cycle:
        "Counts per-turn usage from this machine's Kimi Code session logs over the subscription cycle window; total = input (incl. cached input) + output; other devices excluded.",
      rolling_7d:
        "Counts per-turn usage from this machine's Kimi Code session logs over the trailing 7 days; total = input (incl. cached input) + output; other devices excluded.",
    },
  },
  antigravity: {
    idPrefix: "antigravity",
    fallbackModel: "Antigravity",
    disableEnv: "USAGE_HUB_ANTIGRAVITY_LOG_ESTIMATE",
    rootDir: antigravityConversationsDir,
    fingerprint: fingerprintFlatDbDir,
    scan: antigravity,
    normalizeSessionKey: (key) => String(key ?? "").replace(/(\.db)\/\d+$/, "$1"),
    coverageNote: "Some conversation databases or records could not be read, so this total is approximate.",
    assumptions: {
      today:
        "Counts deduplicated usage from this machine's Antigravity CLI logs since local midnight; total = input (incl. cached) + output (incl. reasoning); prompts are never read.",
      weekly_cycle:
        "Counts deduplicated usage from this machine's Antigravity CLI logs over the subscription cycle window; total = input (incl. cached) + output; other devices excluded.",
      rolling_7d:
        "Counts deduplicated usage from this machine's Antigravity CLI logs over the trailing 7 days; total = input (incl. cached) + output; other devices excluded.",
    },
  },
};

function parseOptions(options) {
  if (typeof options === "number") {
    return { now: options, windows: [] };
  }
  const now = Number.isFinite(options?.now) ? options.now : Date.now();
  const windows = Array.isArray(options?.windows) ? options.windows : [];
  return { now, windows };
}

async function scanProviderRecords(providerId, env, now) {
  const spec = PROVIDERS[providerId];
  const clean = normalizedEnv(env);
  const root = spec.rootDir(clean);
  const scanSince = Math.max(0, now - SCAN_WINDOW_MS);

  const fp = await spec.fingerprint(root);
  if (fp.status === "missing" || fp.status === "empty") {
    return { records: [], partial: false };
  }

  const cacheKey = `${providerId}\0${root}`;
  if (fp.status === "ok") {
    const cached = scanCache.get(cacheKey);
    if (
      cached &&
      !cached.partial &&
      cached.fingerprint === fp.fingerprint &&
      scanSince >= cached.since &&
      now >= cached.until &&
      now - cached.until <= CACHE_TTL_MS &&
      Date.now() - cached.wallTime <= CACHE_TTL_MS
    ) {
      return { records: cached.records, partial: false };
    }
  }

  const records = [];
  const collector = {
    since: scanSince,
    partial: false,
    add(key, ms, model, total, cache, output, _write, reasoning) {
      if (!Number.isSafeInteger(ms) || !Number.isSafeInteger(total) || total <= 0) return;
      const safeOutput = Number.isSafeInteger(output) && output >= 0 && output <= total ? output : 0;
      const safeInput = total - safeOutput;
      const safeCached =
        Number.isSafeInteger(cache) && cache >= 0 && cache <= safeInput ? cache : 0;
      const safeReasoning =
        Number.isSafeInteger(reasoning) && reasoning >= 0 && reasoning <= safeOutput
          ? reasoning
          : null;
      records.push({
        key: typeof key === "string" ? key : "",
        ms,
        model: typeof model === "string" ? model : "",
        inputTokens: safeInput,
        cachedInputTokens: safeCached,
        outputTokens: safeOutput,
        reasoningOutputTokens: safeReasoning,
      });
    },
  };

  await spec.scan(clean, now, collector);

  if (!collector.partial && fp.status === "ok") {
    scanCache.delete(cacheKey);
    scanCache.set(cacheKey, {
      records,
      partial: false,
      since: scanSince,
      until: now,
      wallTime: Date.now(),
      fingerprint: fp.fingerprint,
    });
    while (scanCache.size > MAX_CACHE_ENTRIES) {
      scanCache.delete(scanCache.keys().next().value);
    }
  } else {
    scanCache.delete(cacheKey);
  }

  return { records, partial: collector.partial };
}

export async function estimateLocalCliTokenEstimates(providerId, env = process.env, options = {}) {
  const spec = PROVIDERS[providerId];
  if (!spec || isDisabled(env, spec.disableEnv)) return [];
  const { now, windows } = parseOptions(options);
  if (!Number.isFinite(now)) return [];

  let scanned;
  try {
    scanned = await scanProviderRecords(providerId, env, now);
  } catch {
    return [];
  }

  const coverageNote = scanned.partial ? spec.coverageNote : null;
  const weekPeriod = resolveWeeklyPeriod(windows, now);
  const weekSummary = summarizeRecords(scanned.records, weekPeriod.sinceMs, now, spec);
  const week = sessionLogEstimate(
    weekSummary,
    weekPeriod.sinceMs,
    weekPeriod.periodSeconds,
    weekPeriod.periodId,
    spec.assumptions[weekPeriod.periodId],
    coverageNote,
  );

  // Also emit a trailing 7-day layer when aligned to weekly_cycle so 7-day cost
  // summaries never drop below today's spend right after a quota reset.
  let rolling7d = null;
  if (weekPeriod.periodId === "weekly_cycle") {
    const rollingSinceMs = now - WEEK_SECONDS * 1000;
    const rollingSummary = summarizeRecords(scanned.records, rollingSinceMs, now, spec);
    rolling7d = sessionLogEstimate(
      rollingSummary,
      rollingSinceMs,
      WEEK_SECONDS,
      "rolling_7d",
      spec.assumptions.rolling_7d,
      coverageNote,
    );
  }

  const todaySinceMs = localDayStartMs(now);
  const todaySeconds = Math.max(60, Math.round((now - todaySinceMs) / 1000));
  const todaySummary = summarizeRecords(scanned.records, todaySinceMs, now, spec);
  const today = sessionLogEstimate(
    todaySummary,
    todaySinceMs,
    todaySeconds,
    "today",
    spec.assumptions.today,
    coverageNote,
    Boolean(week || rolling7d),
  );

  return [today, week, rolling7d].filter(Boolean);
}

export function estimateKimiSessionLogTokenEstimates(env = process.env, options = {}) {
  return estimateLocalCliTokenEstimates("kimi", env, options);
}

export function estimateAntigravitySessionLogTokenEstimates(env = process.env, options = {}) {
  return estimateLocalCliTokenEstimates("antigravity", env, options);
}

export function preferredLocalTokenUsage(estimates) {
  if (!Array.isArray(estimates) || !estimates.length) return null;
  return (
    estimates.find((estimate) => estimate?.periodId === "today") ||
    estimates.find((estimate) => estimate?.periodId === "weekly_cycle") ||
    estimates.find((estimate) => estimate?.periodId === "rolling_7d") ||
    estimates[0] ||
    null
  );
}
