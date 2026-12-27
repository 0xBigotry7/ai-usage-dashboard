import { createReadStream, lstatSync, readdirSync } from "node:fs";
import { lstat, open, readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import { pathToFileURL } from "node:url";

/**
 * Pure read-only local CLI token log parsers for Wave 2 tools:
 *   - OpenCode (`opencode`)
 *   - Gemini CLI (`gemini-cli`)
 *   - Qwen Code CLI (`qwen-code`)
 *   - Command Code (`command-code`)
 *
 * Privacy & security guarantees:
 *   - Strictly read-only: never modifies, creates, or checkpoints user files or SQLite sidecars.
 *   - Symlink-hostile: `lstat` / `Dirent.isSymbolicLink()` rejects symlinked roots, dirs, and files
 *     and marks the scan `partial = true` so callers surface an approximate coverage note.
 *   - Bounded I/O: streams JSONL with a 4 MiB per-line ceiling and bounds JSON file reads.
 *   - Zero prompt/response text read or stored: only numeric token counters, model identifiers,
 *     timestamps, durations, tree IDs, and provider-reported costs are extracted.
 *
 * BurnRings token accounting convention (matching `local-token-logs.mjs` & `TokenViews.swift`):
 *   - `inputTokens = uncachedInputTokens + cachedInputTokens + cacheWriteTokens`
 *     (`cachedInputTokens` and `cacheWriteTokens` are subsets of `inputTokens`).
 *   - `outputTokens = nonReasoningOutputTokens + reasoningOutputTokens`
 *     (`reasoningOutputTokens` is a subset of `outputTokens`, matching BurnBoard `league` & Swift views).
 *   - `totalTokens = inputTokens + outputTokens`.
 *   - Every model entry and period summary ALSO preserves lossless fields for downstream Module 3
 *     (exact pricing & cache savings) and Module 4 (live tok/s & tok/min burn rate):
 *       - `uncachedInputTokens`: net non-cached input tokens (`inputTokens - cachedInputTokens - cacheWriteTokens`)
 *       - `cacheWriteTokens`: cache creation tokens (`>= 0`)
 *       - `durationMs`: summed finite positive message generation duration in ms (omitted when 0)
 *       - `timedTokens`: summed `totalTokens` across timed messages (omitted when `durationMs` is 0)
 *       - `timedOutputTokens`: summed `outputTokens` across timed messages (omitted when `durationMs` is 0)
 *       - `providerReportedCostUsd`: authoritative provider-reported USD cost (`>= 0`, preserving
 *         explicit `0` for Command Code free models!) or `null` when unreported
 *       - `providerReportedCostComplete`: `true` iff every message in this bucket had an authoritative
 *         provider-reported cost (prevents mixing reported + catalog costs incorrectly)
 *       - `providerHint`: optional sanitized upstream provider/org hint (e.g. `"minimax"`, `"anthropic"`)
 */

const DAY_MS = 86_400_000;
const WEEK_SECONDS = 7 * 24 * 60 * 60;
const SCAN_WINDOW_MS = 8 * DAY_MS;
const CACHE_TTL_MS = 60_000;
const MAX_CACHE_ENTRIES = 32;
const MAX_DIR_DEPTH = 12;

const MAX_LINE_LENGTH = 4 * 1024 * 1024;
const KEPT_START_LENGTH = 4096;
const MAX_SESSION_JSON_BYTES = 16 * 1024 * 1024;
const MAX_SMALL_JSON_BYTES = 1 * 1024 * 1024;

const MAX_RECORD_TOKENS = 1e12;
const MAX_COST_USD = 1_000_000;
const MIN_EPOCH_MS = 1e12;

const OPENCODE_DB_NAME = /^opencode(?:-[a-zA-Z0-9._-]+)?\.db$/;
const GEMINI_LEGACY_SESSION_NAME = /^session-.*\.json$/;

// Control and bidi formatting characters that must never enter model labels.
// eslint-disable-next-line no-control-regex -- intentionally stripping control/bidi characters
const UNSAFE_LABEL_CHARS = /[\u0000-\u001f\u007f-\u009f\u200b\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;

const scanCache = new Map();

export const EXTRA_CLI_SOURCE_IDS = Object.freeze([
  "opencode",
  "gemini-cli",
  "qwen-code",
  "command-code",
]);

export function _clearCliLogParserCache() {
  scanCache.clear();
}

function isDisabled(env, key) {
  return /^(?:0|false|off|no)$/i.test(String(env?.[key] ?? "").trim());
}

function normalizedEnv(env) {
  const source = env ?? {};
  const result = { ...source };
  for (const key of [
    "HOME",
    "XDG_DATA_HOME",
    "GEMINI_CLI_HOME",
    "QWEN_HOME",
    "COMMANDCODE_HOME",
  ]) {
    if (typeof source[key] === "string") {
      result[key] = source[key].trim();
    }
  }
  return result;
}

function resolveHome(env) {
  return env.HOME || homedir();
}

export function opencodePrimaryDataDir(env = process.env) {
  const clean = normalizedEnv(env);
  if (clean.XDG_DATA_HOME) {
    return join(clean.XDG_DATA_HOME, "opencode");
  }
  return join(resolveHome(clean), ".local", "share", "opencode");
}

function discoverOrcaOpencodeDirsSync(home) {
  const base = join(home, ".config", "orca", "managed-data-accounts", "opencode");
  const results = [];
  let baseInfo;
  try {
    baseInfo = lstatSync(base);
  } catch {
    return results;
  }
  if (baseInfo.isSymbolicLink() || !baseInfo.isDirectory()) return results;
  let entries;
  try {
    entries = readdirSync(base, { withFileTypes: true });
  } catch {
    return results;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    const candidate = join(base, entry.name, "data", "opencode");
    try {
      const dataInfo = lstatSync(join(base, entry.name, "data"));
      if (dataInfo.isSymbolicLink() || !dataInfo.isDirectory()) continue;
      const ocInfo = lstatSync(candidate);
      if (ocInfo.isSymbolicLink() || !ocInfo.isDirectory()) continue;
      results.push(candidate);
    } catch {
      // Absent or inaccessible; ignore silently.
    }
  }
  return results;
}

export function opencodeDataDirs(env = process.env) {
  const clean = normalizedEnv(env);
  const primary = opencodePrimaryDataDir(clean);
  const dirs = [primary];
  const seen = new Set([primary]);
  for (const dir of discoverOrcaOpencodeDirsSync(resolveHome(clean))) {
    if (!seen.has(dir)) {
      seen.add(dir);
      dirs.push(dir);
    }
  }
  return dirs;
}

/**
 * Gemini CLI log root: strictly `${GEMINI_CLI_HOME:-~/.gemini}/tmp`.
 * Never watches or scans `~/.gemini` root because Antigravity lives in sibling folders.
 */
export function geminiCliTmpDir(env = process.env) {
  const clean = normalizedEnv(env);
  const root = clean.GEMINI_CLI_HOME || join(resolveHome(clean), ".gemini");
  return join(root, "tmp");
}

export function qwenCodeProjectsDir(env = process.env) {
  const clean = normalizedEnv(env);
  const root = clean.QWEN_HOME || join(resolveHome(clean), ".qwen");
  return join(root, "projects");
}

/**
 * Command Code log root: strictly `${COMMANDCODE_HOME:-~/.commandcode}/projects` (NO HYPHEN).
 */
export function commandCodeProjectsDir(env = process.env) {
  const clean = normalizedEnv(env);
  const root = clean.COMMANDCODE_HOME || join(resolveHome(clean), ".commandcode");
  return join(root, "projects");
}

function nonEmptyString(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function sanitizeModelLabel(raw, fallback) {
  if (typeof raw !== "string") return fallback;
  const cleaned = raw.replace(UNSAFE_LABEL_CHARS, "").trim().slice(0, 60);
  return cleaned || fallback;
}

function sanitizeProviderHint(raw) {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(UNSAFE_LABEL_CHARS, "").trim().toLowerCase().slice(0, 40);
  return cleaned && /^[a-z0-9._-]+$/.test(cleaned) ? cleaned : null;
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

function parseNonNegInt(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  if (value < 0 || value > MAX_RECORD_TOKENS) return null;
  const floored = Math.floor(value);
  if (floored !== value) return null;
  return Number.isSafeInteger(floored) ? floored : null;
}

function parseEpochMs(value) {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < MIN_EPOCH_MS) return null;
    const ms = Math.floor(value);
    return Number.isSafeInteger(ms) ? ms : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = Date.parse(trimmed);
    if (!Number.isFinite(parsed) || parsed < MIN_EPOCH_MS) return null;
    const ms = Math.floor(parsed);
    return Number.isSafeInteger(ms) ? ms : null;
  }
  return null;
}

function roundUsd(value) {
  return Math.round(value * 1e9) / 1e9;
}

function toPosixRelative(root, filePath) {
  return relative(root, filePath).split("\\").join("/");
}

/**
 * Streams a file line-by-line while keeping at most one 4 MiB line in memory.
 */
async function* boundedLines(filePath, onOversizedLine) {
  const input = createReadStream(filePath, {
    encoding: "utf8",
    highWaterMark: 256 * 1024,
  });
  let tail = "";
  let dropped = null;
  try {
    for await (const chunk of input) {
      const pieces = (tail + chunk).split("\n");
      tail = pieces.pop();
      for (const piece of pieces) {
        if (dropped !== null) {
          onOversizedLine(dropped);
          dropped = null;
        } else if (piece.length > MAX_LINE_LENGTH) {
          onOversizedLine(piece.slice(0, KEPT_START_LENGTH));
        } else {
          yield piece.endsWith("\r") ? piece.slice(0, -1) : piece;
        }
      }
      if (dropped !== null) {
        tail = "";
      } else if (tail.length > MAX_LINE_LENGTH) {
        dropped = tail.slice(0, KEPT_START_LENGTH);
        tail = "";
      }
    }
  } finally {
    input.destroy();
  }
  if (dropped !== null) {
    onOversizedLine(dropped);
  } else if (tail) {
    yield tail.endsWith("\r") ? tail.slice(0, -1) : tail;
  }
}

async function readBoundedJsonFile(filePath, maxBytes, league) {
  let info;
  try {
    info = await lstat(filePath);
  } catch (error) {
    if (error?.code !== "ENOENT") league.partial = true;
    return null;
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    league.partial = true;
    return null;
  }
  if (info.size > maxBytes) {
    league.partial = true;
    return null;
  }
  try {
    const raw = await readFile(filePath, "utf8");
    return { data: JSON.parse(raw), mtimeMs: Math.floor(info.mtimeMs) };
  } catch {
    league.partial = true;
    return null;
  }
}

/**
 * Opens a SQLite database strictly read-only without creating WAL/SHM sidecars.
 * Matches `collector/league/local-logs.mjs` including the Node 22.13 rollback-journal-only fallback.
 */
async function openReadOnlyDb(dbPath) {
  const options = { readOnly: true, enableDoubleQuotedStringLiterals: false };
  try {
    return new DatabaseSync(
      pathToFileURL(dbPath).href + "?mode=ro&immutable=1",
      options,
    );
  } catch (error) {
    // Node 22.13 treats file: URIs as literal paths (SQLITE_CANTOPEN = 14).
    // Only fall back for rollback-journal databases: opening a WAL database
    // without immutable=1 could create shared-memory files beside the log.
    if (error?.errcode !== 14) throw error;
    const file = await open(dbPath, "r");
    try {
      const header = Buffer.alloc(20);
      const { bytesRead } = await file.read(header, 0, header.length, 0);
      if (bytesRead !== 20 || header[18] !== 1 || header[19] !== 1) throw error;
    } finally {
      await file.close();
    }
    return new DatabaseSync(dbPath, options);
  }
}

function isMissingTableOrColumnError(error) {
  const message = String(error?.message || "");
  return /no such table|no such column/i.test(message);
}

/**
 * Emits a validated normalized turn into a BurnBoard `league` or rich BurnRings collector.
 *
 * Invariants enforced:
 *   - `inputTokens = uncachedInput + cacheRead + cacheWrite`
 *   - `outputTokens = nonReasoningOutput + reasoning`
 *   - `totalTokens = inputTokens + outputTokens`
 *   - `reasoning <= outputTokens` and `cacheRead + cacheWrite + outputTokens <= totalTokens`
 */
function emitNormalizedRecord(
  league,
  now,
  {
    key,
    ms,
    model,
    uncachedInput,
    cacheRead,
    cacheWrite,
    outputInclusive,
    reasoning = 0,
    durationMs = null,
    providerReportedCostUsd = null,
    providerHint = null,
  },
) {
  if (
    !Number.isSafeInteger(ms) ||
    ms < MIN_EPOCH_MS ||
    !Number.isSafeInteger(uncachedInput) ||
    !Number.isSafeInteger(cacheRead) ||
    !Number.isSafeInteger(cacheWrite) ||
    !Number.isSafeInteger(outputInclusive) ||
    !Number.isSafeInteger(reasoning) ||
    uncachedInput < 0 ||
    cacheRead < 0 ||
    cacheWrite < 0 ||
    outputInclusive < 0 ||
    reasoning < 0 ||
    reasoning > outputInclusive ||
    uncachedInput > MAX_RECORD_TOKENS ||
    cacheRead > MAX_RECORD_TOKENS ||
    cacheWrite > MAX_RECORD_TOKENS ||
    outputInclusive > MAX_RECORD_TOKENS
  ) {
    league.partial = true;
    return;
  }

  const total = uncachedInput + cacheRead + cacheWrite + outputInclusive;
  if (!Number.isSafeInteger(total)) {
    league.partial = true;
    return;
  }

  const hasPositiveCost =
    typeof providerReportedCostUsd === "number" &&
    Number.isFinite(providerReportedCostUsd) &&
    providerReportedCostUsd > 0;

  if (total === 0 && !hasPositiveCost) return;
  if (ms < league.since || ms > now) return;

  // Standard BurnBoard league validators forbid `total === 0`. Only pass a
  // zero-token per-request-billed turn to rich collectors that opt in.
  if (total === 0 && !league.acceptsZeroTokenCost) return;

  const safeModel = typeof model === "string" ? model : "";
  const safeReasoning = reasoning > 0 ? reasoning : undefined;
  const safeDuration =
    typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs > 0
      ? Math.round(durationMs)
      : null;
  const safeCost =
    typeof providerReportedCostUsd === "number" &&
    Number.isFinite(providerReportedCostUsd) &&
    providerReportedCostUsd >= 0 &&
    providerReportedCostUsd <= MAX_COST_USD
      ? providerReportedCostUsd
      : null;

  league.add(
    key,
    ms,
    safeModel,
    total,
    cacheRead,
    outputInclusive,
    cacheWrite,
    safeReasoning,
    {
      uncachedInput,
      durationMs: safeDuration,
      providerReportedCostUsd: safeCost,
      providerHint: sanitizeProviderHint(providerHint),
    },
  );
}

/* ============================================================================
 * 1. OpenCode Parser (`opencode`)
 * ========================================================================== */

const OPENCODE_V2_QUERIES = [
  `SELECT
    sm.id AS row_id,
    sm.session_id AS session_id,
    json_valid(sm.data) AS valid_json,
    CASE WHEN json_valid(sm.data) THEN json_extract(sm.data, '$.id') END AS data_id,
    CASE WHEN json_valid(sm.data) THEN json_extract(sm.data, '$.sessionID') END AS data_session_id,
    CASE WHEN json_valid(sm.data) THEN json_extract(sm.data, '$.modelID') END AS model_id,
    CASE WHEN json_valid(sm.data) THEN json_extract(sm.data, '$.providerID') END AS provider_id,
    CASE WHEN json_valid(sm.data) THEN json_extract(sm.data, '$.model.id') END AS nested_model_id,
    CASE WHEN json_valid(sm.data) THEN json_extract(sm.data, '$.model.providerID') END AS nested_provider_id,
    CASE WHEN json_valid(sm.data) THEN json_extract(sm.data, '$.tokens.input') END AS tok_input,
    CASE WHEN json_valid(sm.data) THEN json_extract(sm.data, '$.tokens.output') END AS tok_output,
    CASE WHEN json_valid(sm.data) THEN json_extract(sm.data, '$.tokens.reasoning') END AS tok_reasoning,
    CASE WHEN json_valid(sm.data) THEN json_extract(sm.data, '$.tokens.cache.read') END AS tok_cache_read,
    CASE WHEN json_valid(sm.data) THEN json_extract(sm.data, '$.tokens.cache.write') END AS tok_cache_write,
    CASE WHEN json_valid(sm.data) THEN json_extract(sm.data, '$.time.created') END AS time_created,
    CASE WHEN json_valid(sm.data) THEN json_extract(sm.data, '$.time.completed') END AS time_completed,
    CASE WHEN json_valid(sm.data) THEN json_extract(sm.data, '$.cost') END AS cost
  FROM session_message sm
  LEFT JOIN session_v2 s ON s.id = sm.session_id
  WHERE sm.type = 'assistant'
    AND sm.data IS NOT NULL
    AND (NOT json_valid(sm.data) OR json_extract(sm.data, '$.tokens') IS NOT NULL)
  ORDER BY sm.id, sm.session_id`,
  `SELECT
    sm.id AS row_id,
    sm.session_id AS session_id,
    json_valid(sm.data) AS valid_json,
    CASE WHEN json_valid(sm.data) THEN json_extract(sm.data, '$.id') END AS data_id,
    CASE WHEN json_valid(sm.data) THEN json_extract(sm.data, '$.sessionID') END AS data_session_id,
    CASE WHEN json_valid(sm.data) THEN json_extract(sm.data, '$.modelID') END AS model_id,
    CASE WHEN json_valid(sm.data) THEN json_extract(sm.data, '$.providerID') END AS provider_id,
    CASE WHEN json_valid(sm.data) THEN json_extract(sm.data, '$.model.id') END AS nested_model_id,
    CASE WHEN json_valid(sm.data) THEN json_extract(sm.data, '$.model.providerID') END AS nested_provider_id,
    CASE WHEN json_valid(sm.data) THEN json_extract(sm.data, '$.tokens.input') END AS tok_input,
    CASE WHEN json_valid(sm.data) THEN json_extract(sm.data, '$.tokens.output') END AS tok_output,
    CASE WHEN json_valid(sm.data) THEN json_extract(sm.data, '$.tokens.reasoning') END AS tok_reasoning,
    CASE WHEN json_valid(sm.data) THEN json_extract(sm.data, '$.tokens.cache.read') END AS tok_cache_read,
    CASE WHEN json_valid(sm.data) THEN json_extract(sm.data, '$.tokens.cache.write') END AS tok_cache_write,
    CASE WHEN json_valid(sm.data) THEN json_extract(sm.data, '$.time.created') END AS time_created,
    CASE WHEN json_valid(sm.data) THEN json_extract(sm.data, '$.time.completed') END AS time_completed,
    CASE WHEN json_valid(sm.data) THEN json_extract(sm.data, '$.cost') END AS cost
  FROM session_message sm
  LEFT JOIN session s ON s.id = sm.session_id
  WHERE sm.type = 'assistant'
    AND sm.data IS NOT NULL
    AND (NOT json_valid(sm.data) OR json_extract(sm.data, '$.tokens') IS NOT NULL)
  ORDER BY sm.id, sm.session_id`,
  `SELECT
    sm.id AS row_id,
    sm.session_id AS session_id,
    json_valid(sm.data) AS valid_json,
    CASE WHEN json_valid(sm.data) THEN json_extract(sm.data, '$.id') END AS data_id,
    CASE WHEN json_valid(sm.data) THEN json_extract(sm.data, '$.sessionID') END AS data_session_id,
    CASE WHEN json_valid(sm.data) THEN json_extract(sm.data, '$.modelID') END AS model_id,
    CASE WHEN json_valid(sm.data) THEN json_extract(sm.data, '$.providerID') END AS provider_id,
    CASE WHEN json_valid(sm.data) THEN json_extract(sm.data, '$.model.id') END AS nested_model_id,
    CASE WHEN json_valid(sm.data) THEN json_extract(sm.data, '$.model.providerID') END AS nested_provider_id,
    CASE WHEN json_valid(sm.data) THEN json_extract(sm.data, '$.tokens.input') END AS tok_input,
    CASE WHEN json_valid(sm.data) THEN json_extract(sm.data, '$.tokens.output') END AS tok_output,
    CASE WHEN json_valid(sm.data) THEN json_extract(sm.data, '$.tokens.reasoning') END AS tok_reasoning,
    CASE WHEN json_valid(sm.data) THEN json_extract(sm.data, '$.tokens.cache.read') END AS tok_cache_read,
    CASE WHEN json_valid(sm.data) THEN json_extract(sm.data, '$.tokens.cache.write') END AS tok_cache_write,
    CASE WHEN json_valid(sm.data) THEN json_extract(sm.data, '$.time.created') END AS time_created,
    CASE WHEN json_valid(sm.data) THEN json_extract(sm.data, '$.time.completed') END AS time_completed,
    CASE WHEN json_valid(sm.data) THEN json_extract(sm.data, '$.cost') END AS cost
  FROM session_message sm
  WHERE sm.type = 'assistant'
    AND sm.data IS NOT NULL
    AND (NOT json_valid(sm.data) OR json_extract(sm.data, '$.tokens') IS NOT NULL)
  ORDER BY sm.id, sm.session_id`,
];

const OPENCODE_V1_QUERIES = [
  `SELECT
    m.id AS row_id,
    m.session_id AS session_id,
    json_valid(m.data) AS valid_json,
    CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.id') END AS data_id,
    CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.sessionID') END AS data_session_id,
    CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.modelID') END AS model_id,
    CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.providerID') END AS provider_id,
    CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.model.id') END AS nested_model_id,
    CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.model.providerID') END AS nested_provider_id,
    CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.tokens.input') END AS tok_input,
    CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.tokens.output') END AS tok_output,
    CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.tokens.reasoning') END AS tok_reasoning,
    CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.tokens.cache.read') END AS tok_cache_read,
    CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.tokens.cache.write') END AS tok_cache_write,
    CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.time.created') END AS time_created,
    CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.time.completed') END AS time_completed,
    CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.cost') END AS cost
  FROM message m
  LEFT JOIN session s ON s.id = m.session_id
  WHERE m.data IS NOT NULL
    AND (
      NOT json_valid(m.data)
      OR (json_extract(m.data, '$.role') = 'assistant' AND json_extract(m.data, '$.tokens') IS NOT NULL)
    )
  ORDER BY m.id, m.session_id`,
  `SELECT
    m.id AS row_id,
    m.session_id AS session_id,
    json_valid(m.data) AS valid_json,
    CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.id') END AS data_id,
    CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.sessionID') END AS data_session_id,
    CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.modelID') END AS model_id,
    CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.providerID') END AS provider_id,
    CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.model.id') END AS nested_model_id,
    CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.model.providerID') END AS nested_provider_id,
    CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.tokens.input') END AS tok_input,
    CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.tokens.output') END AS tok_output,
    CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.tokens.reasoning') END AS tok_reasoning,
    CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.tokens.cache.read') END AS tok_cache_read,
    CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.tokens.cache.write') END AS tok_cache_write,
    CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.time.created') END AS time_created,
    CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.time.completed') END AS time_completed,
    CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.cost') END AS cost
  FROM message m
  WHERE m.data IS NOT NULL
    AND (
      NOT json_valid(m.data)
      OR (json_extract(m.data, '$.role') = 'assistant' AND json_extract(m.data, '$.tokens') IS NOT NULL)
    )
  ORDER BY m.id, m.session_id`,
];

function prepareFirstValidQuery(db, candidates) {
  for (const sql of candidates) {
    try {
      return db.prepare(sql);
    } catch (error) {
      if (isMissingTableOrColumnError(error)) continue;
      throw error;
    }
  }
  return null;
}

function processOpenCodeRow(row, fallbackDedupId, seenIds, league, now) {
  if (row.valid_json === 0) {
    league.partial = true;
    return;
  }
  const dedupId =
    nonEmptyString(row.data_id) ??
    nonEmptyString(row.row_id) ??
    fallbackDedupId;
  if (!dedupId || seenIds.has(dedupId)) return;

  // OpenCode strictly requires both cache.read and cache.write to be non-null.
  if (
    row.tok_cache_read === null ||
    row.tok_cache_read === undefined ||
    row.tok_cache_write === null ||
    row.tok_cache_write === undefined
  ) {
    return;
  }

  const uncachedInput = parseNonNegInt(row.tok_input);
  const nonReasoningOutput = parseNonNegInt(row.tok_output);
  const cacheRead = parseNonNegInt(row.tok_cache_read);
  const cacheWrite = parseNonNegInt(row.tok_cache_write);
  const reasoning =
    row.tok_reasoning === null || row.tok_reasoning === undefined
      ? 0
      : parseNonNegInt(row.tok_reasoning);

  if (
    uncachedInput === null ||
    nonReasoningOutput === null ||
    cacheRead === null ||
    cacheWrite === null ||
    reasoning === null
  ) {
    league.partial = true;
    return;
  }

  const createdMs = parseEpochMs(row.time_created);
  const completedMs = parseEpochMs(row.time_completed);
  const ms = createdMs ?? completedMs;
  if (ms === null) {
    league.partial = true;
    return;
  }
  const rawDiff =
    typeof row.time_created === "number" &&
    typeof row.time_completed === "number" &&
    Number.isFinite(row.time_created) &&
    Number.isFinite(row.time_completed)
      ? row.time_completed - row.time_created
      : createdMs !== null && completedMs !== null
        ? completedMs - createdMs
        : 0;
  const durationMs =
    Number.isFinite(rawDiff) && rawDiff > 0 ? Math.max(1, Math.round(rawDiff)) : null;

  const model = nonEmptyString(row.model_id) ?? nonEmptyString(row.nested_model_id) ?? "";
  const providerHint =
    nonEmptyString(row.provider_id) ?? nonEmptyString(row.nested_provider_id) ?? null;

  // OpenCode cost is authoritative ONLY when strictly > 0.
  const providerReportedCostUsd =
    typeof row.cost === "number" &&
    Number.isFinite(row.cost) &&
    row.cost > 0 &&
    row.cost <= MAX_COST_USD
      ? row.cost
      : null;

  const sessionKey =
    nonEmptyString(row.session_id) ?? nonEmptyString(row.data_session_id) ?? dedupId;

  seenIds.add(dedupId);

  emitNormalizedRecord(league, now, {
    key: sessionKey,
    ms,
    model,
    uncachedInput,
    cacheRead,
    cacheWrite,
    outputInclusive: nonReasoningOutput + reasoning,
    reasoning,
    durationMs,
    providerReportedCostUsd,
    providerHint,
  });
}

async function discoverOpencodeFiles(dataDir, league) {
  const dbPaths = [];
  const legacyJsonFiles = [];

  let rootInfo;
  try {
    rootInfo = await lstat(dataDir);
  } catch (error) {
    if (error?.code !== "ENOENT") league.partial = true;
    return { dbPaths, legacyJsonFiles };
  }
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    league.partial = true;
    return { dbPaths, legacyJsonFiles };
  }

  let rootEntries;
  try {
    rootEntries = await readdir(dataDir, { withFileTypes: true });
  } catch (error) {
    if (error?.code !== "ENOENT") league.partial = true;
    return { dbPaths, legacyJsonFiles };
  }

  for (const entry of rootEntries) {
    if (!OPENCODE_DB_NAME.test(entry.name)) continue;
    if (entry.isSymbolicLink()) {
      league.partial = true;
      continue;
    }
    if (entry.isFile()) {
      dbPaths.push(join(dataDir, entry.name));
    }
  }
  dbPaths.sort((a, b) => {
    const aPrimary = basename(a) === "opencode.db" ? 0 : 1;
    const bPrimary = basename(b) === "opencode.db" ? 0 : 1;
    return aPrimary - bPrimary || a.localeCompare(b);
  });

  // Legacy pre-1.2 JSON storage: <dataDir>/storage/message/*/*.json
  const storageDir = join(dataDir, "storage");
  const messageDir = join(storageDir, "message");
  try {
    const sInfo = await lstat(storageDir);
    if (sInfo.isSymbolicLink()) {
      league.partial = true;
      return { dbPaths, legacyJsonFiles };
    }
    if (!sInfo.isDirectory()) return { dbPaths, legacyJsonFiles };
    const mInfo = await lstat(messageDir);
    if (mInfo.isSymbolicLink()) {
      league.partial = true;
      return { dbPaths, legacyJsonFiles };
    }
    if (!mInfo.isDirectory()) return { dbPaths, legacyJsonFiles };

    const sessionDirs = await readdir(messageDir, { withFileTypes: true });
    sessionDirs.sort((a, b) => a.name.localeCompare(b.name));
    for (const sessionEntry of sessionDirs) {
      if (sessionEntry.isSymbolicLink()) {
        league.partial = true;
        continue;
      }
      if (!sessionEntry.isDirectory()) continue;
      const sessionPath = join(messageDir, sessionEntry.name);
      let msgEntries;
      try {
        msgEntries = await readdir(sessionPath, { withFileTypes: true });
      } catch (error) {
        if (error?.code !== "ENOENT") league.partial = true;
        continue;
      }
      msgEntries.sort((a, b) => a.name.localeCompare(b.name));
      for (const msgEntry of msgEntries) {
        if (!msgEntry.name.endsWith(".json")) continue;
        if (msgEntry.isSymbolicLink()) {
          league.partial = true;
          continue;
        }
        if (msgEntry.isFile()) {
          legacyJsonFiles.push(join(sessionPath, msgEntry.name));
        }
      }
    }
  } catch (error) {
    if (error?.code !== "ENOENT") league.partial = true;
  }

  return { dbPaths, legacyJsonFiles };
}

/**
 * BurnBoard-compatible collector for OpenCode (`opencode.db`, `opencode-<channel>.db`,
 * and pre-1.2 legacy `storage/message/<session>/<message>.json`).
 */
export async function opencode(env, now, league) {
  const clean = normalizedEnv(env);
  const dirs = opencodeDataDirs(clean);
  const filterByMtime = league.since > 0 && Math.abs(now - Date.now()) < DAY_MS;
  const seenIds = new Set();

  for (const dataDir of dirs) {
    const { dbPaths, legacyJsonFiles } = await discoverOpencodeFiles(dataDir, league);

    // 1) Scan SQLite databases first (v2 + v1 schemas) so SQLite wins on ID conflicts.
    for (const dbPath of dbPaths) {
      let db;
      try {
        if (filterByMtime) {
          const info = await stat(dbPath);
          const walInfo = await stat(`${dbPath}-wal`).catch(() => null);
          const latestMtime = Math.max(info.mtimeMs, walInfo?.mtimeMs ?? 0);
          if (latestMtime < league.since - DAY_MS) continue;
        }
        db = await openReadOnlyDb(dbPath);
        db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON");

        let count = 0;
        for (const queryGroup of [OPENCODE_V2_QUERIES, OPENCODE_V1_QUERIES]) {
          const stmt = prepareFirstValidQuery(db, queryGroup);
          if (!stmt) continue;
          for (const row of stmt.iterate()) {
            if (++count % 200 === 0) await setImmediate();
            processOpenCodeRow(row, null, seenIds, league, now);
          }
        }
      } catch {
        league.partial = true;
      } finally {
        db?.close();
      }
    }

    // 2) Scan legacy pre-1.2 JSON files (deduped via MergeUnlessIdConflict against SQLite).
    const storageMessageRoot = join(dataDir, "storage", "message");
    let jsonCount = 0;
    for (const filePath of legacyJsonFiles) {
      if (++jsonCount % 200 === 0) await setImmediate();
      if (filterByMtime) {
        try {
          const info = await stat(filePath);
          if (info.mtimeMs < league.since - DAY_MS) continue;
        } catch {
          league.partial = true;
          continue;
        }
      }
      const parsed = await readBoundedJsonFile(filePath, MAX_SMALL_JSON_BYTES, league);
      if (!parsed || !parsed.data || typeof parsed.data !== "object" || Array.isArray(parsed.data)) {
        if (parsed) league.partial = true;
        continue;
      }
      const d = parsed.data;
      if (d.role !== "assistant" || !d.tokens || typeof d.tokens !== "object") {
        continue;
      }
      const rel = toPosixRelative(storageMessageRoot, filePath);
      const fallbackId = `legacy-json-path:${rel}`;
      processOpenCodeRow(
        {
          valid_json: 1,
          row_id: null,
          session_id: null,
          data_id: d.id,
          data_session_id: d.sessionID,
          model_id: d.modelID,
          provider_id: d.providerID,
          nested_model_id: d.model?.id,
          nested_provider_id: d.model?.providerID,
          tok_input: d.tokens?.input,
          tok_output: d.tokens?.output,
          tok_reasoning: d.tokens?.reasoning,
          tok_cache_read: d.tokens?.cache?.read,
          tok_cache_write: d.tokens?.cache?.write,
          time_created: d.time?.created,
          time_completed: d.time?.completed,
          cost: d.cost,
        },
        fallbackId,
        seenIds,
        league,
        now,
      );
    }
  }
}

/* ============================================================================
 * 2. Gemini CLI Parser (`gemini-cli`)
 * ========================================================================== */

const GEMINI_INPUT_ALIASES = [
  "input",
  "prompt",
  "input_tokens",
  "prompt_tokens",
  "promptTokenCount",
];
const GEMINI_OUTPUT_ALIASES = [
  "output",
  "candidates",
  "output_tokens",
  "completion_tokens",
  "candidatesTokenCount",
];
const GEMINI_CACHED_ALIASES = [
  "cached",
  "cached_tokens",
  "cachedContentTokenCount",
];
const GEMINI_THOUGHTS_ALIASES = ["thoughts", "reasoning", "thoughts_tokens"];
const GEMINI_TOOL_ALIASES = ["tool", "tool_tokens"];
const GEMINI_TOTAL_ALIASES = ["total", "totalTokenCount", "total_tokens"];

const GEMINI_STATS_INCLUSIVE_INPUT_ALIASES = new Set([
  "prompt",
  "input_tokens",
  "prompt_tokens",
]);

function pickAliasInt(obj, aliases) {
  for (const key of aliases) {
    if (Object.hasOwn(obj, key) && obj[key] !== null && obj[key] !== undefined) {
      const value = parseNonNegInt(obj[key]);
      return { key, value, invalid: value === null };
    }
  }
  return { key: null, value: null, invalid: false };
}

/**
 * Normalizes Gemini CLI token counters with exact cache-overlap subtraction and
 * `tool` token addition onto net uncached input.
 */
export function normalizeGeminiSessionTokens(rawTokens, { headlessStats = false, inTokensWrapper = false } = {}) {
  if (!rawTokens || typeof rawTokens !== "object" || Array.isArray(rawTokens)) {
    return null;
  }
  const inputPick = pickAliasInt(rawTokens, GEMINI_INPUT_ALIASES);
  const outputPick = pickAliasInt(rawTokens, GEMINI_OUTPUT_ALIASES);
  const cachedPick = pickAliasInt(rawTokens, GEMINI_CACHED_ALIASES);
  const thoughtsPick = pickAliasInt(rawTokens, GEMINI_THOUGHTS_ALIASES);
  const toolPick = pickAliasInt(rawTokens, GEMINI_TOOL_ALIASES);
  const totalPick = pickAliasInt(rawTokens, GEMINI_TOTAL_ALIASES);

  if (
    inputPick.invalid ||
    outputPick.invalid ||
    cachedPick.invalid ||
    thoughtsPick.invalid ||
    toolPick.invalid ||
    totalPick.invalid
  ) {
    return { invalid: true };
  }

  if (
    inputPick.key === null &&
    outputPick.key === null &&
    cachedPick.key === null &&
    thoughtsPick.key === null &&
    toolPick.key === null
  ) {
    return null;
  }

  const input = inputPick.value ?? 0;
  const output = outputPick.value ?? 0;
  const cached = cachedPick.value ?? 0;
  const thoughts = thoughtsPick.value ?? 0;
  const tool = toolPick.value ?? 0;
  const total = totalPick.value;

  let normalizedInput = input;
  if (
    headlessStats &&
    (inTokensWrapper || GEMINI_STATS_INCLUSIVE_INPUT_ALIASES.has(inputPick.key))
  ) {
    normalizedInput = input - Math.min(cached, input);
  } else {
    const inclusiveTotal = input + output + thoughts + tool;
    const exclusiveTotal = inclusiveTotal + cached;
    if (
      cached > 0 &&
      total !== null &&
      total === inclusiveTotal &&
      total !== exclusiveTotal
    ) {
      normalizedInput = input - Math.min(cached, input);
    }
  }

  const uncachedInput = normalizedInput + Math.max(0, tool);
  const outputInclusive = output + thoughts;

  return {
    invalid: false,
    uncachedInput,
    cacheRead: cached,
    cacheWrite: 0,
    outputInclusive,
    reasoning: thoughts,
    totalTokens: uncachedInput + cached + outputInclusive,
  };
}

async function* walkGeminiTmpFiles(root, dir, league, depth = 0) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error?.code !== "ENOENT") league.partial = true;
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      league.partial = true;
      continue;
    }
    if (entry.isDirectory()) {
      if (depth < MAX_DIR_DEPTH) {
        yield* walkGeminiTmpFiles(root, fullPath, league, depth + 1);
      } else {
        league.partial = true;
      }
      continue;
    }
    if (!entry.isFile()) continue;
    const rel = toPosixRelative(root, fullPath);
    if (entry.name.endsWith(".jsonl")) {
      yield { path: fullPath, rel, kind: "jsonl" };
      continue;
    }
    if (GEMINI_LEGACY_SESSION_NAME.test(entry.name)) {
      yield { path: fullPath, rel, kind: "json" };
      continue;
    }
    // Modern chats JSON: strictly 3 path segments after tmp (`<projectHash>/chats/<uuid>.json`).
    const parts = rel.split("/");
    if (parts.length === 3 && parts[1] === "chats" && parts[2].endsWith(".json")) {
      yield { path: fullPath, rel, kind: "json" };
    }
  }
}

async function scanGeminiSessionJson(filePath, rel, league, now) {
  const parsed = await readBoundedJsonFile(filePath, MAX_SESSION_JSON_BYTES, league);
  if (!parsed) return;
  const { data, mtimeMs } = parsed;
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    league.partial = true;
    return;
  }
  const sessionKey = nonEmptyString(data.sessionId) ?? rel;
  const fallbackMs =
    parseEpochMs(data.lastUpdated) ?? parseEpochMs(data.startTime) ?? mtimeMs;
  if (!Array.isArray(data.messages)) return;

  for (const message of data.messages) {
    if (!message || typeof message !== "object" || Array.isArray(message)) continue;
    const model = nonEmptyString(message.model);
    if (!model || !message.tokens || typeof message.tokens !== "object") continue;
    const normalized = normalizeGeminiSessionTokens(message.tokens);
    if (!normalized) continue;
    if (normalized.invalid) {
      league.partial = true;
      continue;
    }
    const ms = parseEpochMs(message.timestamp) ?? fallbackMs;
    if (ms === null) {
      league.partial = true;
      continue;
    }
    emitNormalizedRecord(league, now, {
      key: sessionKey,
      ms,
      model,
      uncachedInput: normalized.uncachedInput,
      cacheRead: normalized.cacheRead,
      cacheWrite: 0,
      outputInclusive: normalized.outputInclusive,
      reasoning: normalized.reasoning,
      providerHint: "google",
    });
  }
}

async function scanGeminiHeadlessJsonl(filePath, rel, mtimeMs, league, now) {
  let sessionKey = rel;
  let defaultModel = "";
  let initMs = null;

  const directMessages = [];
  const directMessageIndices = new Map();
  const statsByModel = new Map();

  let lineCount = 0;
  for await (const line of boundedLines(filePath, (start) => {
    if (/"(?:tokens|stats|gemini|init)"/.test(start)) {
      league.partial = true;
    }
  })) {
    if (++lineCount % 2000 === 0) await setImmediate();
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      league.partial = true;
      continue;
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;

    if (entry.type === "init") {
      const sid = nonEmptyString(entry.session_id) ?? nonEmptyString(entry.sessionId);
      if (sid) sessionKey = sid;
      const initModel = nonEmptyString(entry.model);
      if (initModel) defaultModel = initModel;
      const parsedInitTs = parseEpochMs(entry.timestamp);
      if (parsedInitTs !== null) initMs = parsedInitTs;
      continue;
    }

    const entryMs = parseEpochMs(entry.timestamp) ?? initMs ?? mtimeMs;
    const hasTokensObj =
      entry.tokens && typeof entry.tokens === "object" && !Array.isArray(entry.tokens);

    if (entry.type === "gemini" || hasTokensObj) {
      const tokenSource = hasTokensObj ? entry.tokens : entry;
      const normalized = normalizeGeminiSessionTokens(tokenSource);
      if (normalized?.invalid) {
        league.partial = true;
      } else if (normalized && normalized.totalTokens > 0) {
        const model = nonEmptyString(entry.model) ?? defaultModel;
        const record = {
          ms: entryMs,
          model,
          normalized,
        };
        const msgId = nonEmptyString(entry.id);
        if (msgId) {
          if (directMessageIndices.has(msgId)) {
            directMessages[directMessageIndices.get(msgId)] = record;
          } else {
            directMessageIndices.set(msgId, directMessages.length);
            directMessages.push(record);
          }
        } else {
          directMessages.push(record);
        }
      }
    }

    const stats =
      entry.stats && typeof entry.stats === "object" && !Array.isArray(entry.stats)
        ? entry.stats
        : entry.result?.stats &&
            typeof entry.result.stats === "object" &&
            !Array.isArray(entry.result.stats)
          ? entry.result.stats
          : null;

    if (stats) {
      if (stats.models && typeof stats.models === "object" && !Array.isArray(stats.models)) {
        for (const [modelName, modelStats] of Object.entries(stats.models)) {
          if (!modelStats || typeof modelStats !== "object" || Array.isArray(modelStats)) {
            continue;
          }
          const hasWrapper =
            modelStats.tokens &&
            typeof modelStats.tokens === "object" &&
            !Array.isArray(modelStats.tokens);
          const normalized = normalizeGeminiSessionTokens(
            hasWrapper ? modelStats.tokens : modelStats,
            { headlessStats: true, inTokensWrapper: hasWrapper },
          );
          if (normalized?.invalid) {
            league.partial = true;
            continue;
          }
          if (normalized && normalized.totalTokens > 0) {
            statsByModel.set(modelName, {
              ms: entryMs,
              model: nonEmptyString(modelName) ?? defaultModel,
              normalized,
            });
          }
        }
      } else {
        const normalized = normalizeGeminiSessionTokens(stats, {
          headlessStats: true,
          inTokensWrapper: false,
        });
        if (normalized?.invalid) {
          league.partial = true;
        } else if (normalized && normalized.totalTokens > 0 && defaultModel) {
          statsByModel.set(defaultModel, {
            ms: entryMs,
            model: defaultModel,
            normalized,
          });
        }
      }
    }
  }

  const emitted =
    directMessages.length > 0 ? directMessages : Array.from(statsByModel.values());

  for (const item of emitted) {
    if (item.ms === null) {
      league.partial = true;
      continue;
    }
    emitNormalizedRecord(league, now, {
      key: sessionKey,
      ms: item.ms,
      model: item.model,
      uncachedInput: item.normalized.uncachedInput,
      cacheRead: item.normalized.cacheRead,
      cacheWrite: 0,
      outputInclusive: item.normalized.outputInclusive,
      reasoning: item.normalized.reasoning,
      providerHint: "google",
    });
  }
}

/**
 * BurnBoard-compatible collector for Gemini CLI (`${GEMINI_CLI_HOME:-~/.gemini}/tmp/` ONLY).
 */
export async function geminiCli(env, now, league) {
  const clean = normalizedEnv(env);
  const root = geminiCliTmpDir(clean);
  const filterByMtime = league.since > 0 && Math.abs(now - Date.now()) < DAY_MS;

  let rootInfo;
  try {
    rootInfo = await lstat(root);
  } catch (error) {
    if (error?.code !== "ENOENT") league.partial = true;
    return;
  }
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    league.partial = true;
    return;
  }

  for await (const file of walkGeminiTmpFiles(root, root, league)) {
    try {
      const info = await lstat(file.path);
      if (info.isSymbolicLink() || !info.isFile()) {
        league.partial = true;
        continue;
      }
      if (filterByMtime && info.mtimeMs < league.since - DAY_MS) continue;
      if (file.kind === "json") {
        await scanGeminiSessionJson(file.path, file.rel, league, now);
      } else {
        await scanGeminiHeadlessJsonl(
          file.path,
          file.rel,
          Math.floor(info.mtimeMs),
          league,
          now,
        );
      }
    } catch {
      league.partial = true;
    }
  }
}

/* ============================================================================
 * 3. Qwen Code CLI Parser (`qwen-code`)
 * ========================================================================== */

/**
 * Normalizes Qwen Code `usageMetadata` with exact cache subtraction and the
 * OpenAI-compat vs Gemini-native `thoughts_in_candidates` discriminator.
 */
export function normalizeQwenUsageMetadata(usageMetadata) {
  if (
    !usageMetadata ||
    typeof usageMetadata !== "object" ||
    Array.isArray(usageMetadata)
  ) {
    return null;
  }

  const readOptInt = (key) => {
    if (!Object.hasOwn(usageMetadata, key) || usageMetadata[key] == null) {
      return { present: false, value: null, invalid: false };
    }
    const parsed = parseNonNegInt(usageMetadata[key]);
    return { present: true, value: parsed, invalid: parsed === null };
  };

  const promptPick = readOptInt("promptTokenCount");
  const candidatesPick = readOptInt("candidatesTokenCount");
  const thoughtsPick = readOptInt("thoughtsTokenCount");
  const cachedPick = readOptInt("cachedContentTokenCount");
  const totalPick = readOptInt("totalTokenCount");

  if (
    promptPick.invalid ||
    candidatesPick.invalid ||
    thoughtsPick.invalid ||
    cachedPick.invalid ||
    totalPick.invalid
  ) {
    return { invalid: true };
  }

  const prompt = promptPick.value ?? 0;
  const candidates = candidatesPick.value ?? 0;
  const thoughts = thoughtsPick.value ?? 0;
  const cacheRead = cachedPick.value ?? 0;
  const totalMeta = totalPick.present ? totalPick.value : null;

  const uncachedInput = cacheRead <= prompt ? prompt - cacheRead : prompt;

  const thoughtsInCandidates =
    thoughts > 0 &&
    ((totalMeta === 0 && candidates > 0) ||
      (totalMeta !== null && totalMeta > 0 && totalMeta === prompt + candidates));

  const nonReasoningOutput = thoughtsInCandidates
    ? candidates - Math.min(thoughts, candidates)
    : candidates;
  const reasoning = thoughtsInCandidates
    ? Math.min(thoughts, candidates)
    : thoughts;

  const outputInclusive = nonReasoningOutput + reasoning;
  const totalTokens = uncachedInput + cacheRead + outputInclusive;

  return {
    invalid: false,
    uncachedInput,
    cacheRead,
    cacheWrite: 0,
    outputInclusive,
    reasoning,
    thoughtsInCandidates,
    totalTokens,
  };
}

async function* walkQwenChatFiles(projectsRoot, league) {
  let rootInfo;
  try {
    rootInfo = await lstat(projectsRoot);
  } catch (error) {
    if (error?.code !== "ENOENT") league.partial = true;
    return;
  }
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    league.partial = true;
    return;
  }

  let projectEntries;
  try {
    projectEntries = await readdir(projectsRoot, { withFileTypes: true });
  } catch (error) {
    if (error?.code !== "ENOENT") league.partial = true;
    return;
  }
  projectEntries.sort((a, b) => a.name.localeCompare(b.name));

  for (const projectEntry of projectEntries) {
    if (projectEntry.isSymbolicLink()) {
      league.partial = true;
      continue;
    }
    if (!projectEntry.isDirectory()) continue;
    const chatsDir = join(projectsRoot, projectEntry.name, "chats");
    let chatsInfo;
    try {
      chatsInfo = await lstat(chatsDir);
    } catch (error) {
      if (error?.code !== "ENOENT") league.partial = true;
      continue;
    }
    if (chatsInfo.isSymbolicLink()) {
      league.partial = true;
      continue;
    }
    if (!chatsInfo.isDirectory()) continue;

    let chatEntries;
    try {
      chatEntries = await readdir(chatsDir, { withFileTypes: true });
    } catch (error) {
      if (error?.code !== "ENOENT") league.partial = true;
      continue;
    }
    chatEntries.sort((a, b) => a.name.localeCompare(b.name));
    for (const chatEntry of chatEntries) {
      if (!chatEntry.name.endsWith(".jsonl")) continue;
      if (chatEntry.isSymbolicLink()) {
        league.partial = true;
        continue;
      }
      if (chatEntry.isFile()) {
        yield {
          path: join(chatsDir, chatEntry.name),
          projectName: projectEntry.name,
          fileStem: basename(chatEntry.name, ".jsonl"),
        };
      }
    }
  }
}

/**
 * BurnBoard-compatible collector for Qwen Code CLI (`${QWEN_HOME:-~/.qwen}/projects/<project>/chats/*.jsonl`).
 */
export async function qwenCode(env, now, league) {
  const clean = normalizedEnv(env);
  const projectsRoot = qwenCodeProjectsDir(clean);
  const filterByMtime = league.since > 0 && Math.abs(now - Date.now()) < DAY_MS;
  const seenPositionalKeys = new Set();

  let lineCount = 0;
  for await (const file of walkQwenChatFiles(projectsRoot, league)) {
    try {
      const info = await lstat(file.path);
      if (info.isSymbolicLink() || !info.isFile()) {
        league.partial = true;
        continue;
      }
      if (filterByMtime && info.mtimeMs < league.since - DAY_MS) continue;
      const fileMtimeMs = Math.floor(info.mtimeMs);
      let emittedIndex = 0;

      for await (const line of boundedLines(file.path, (start) => {
        if (/"usageMetadata"/.test(start) || /"assistant"/.test(start)) {
          league.partial = true;
        }
      })) {
        if (++lineCount % 2000 === 0) await setImmediate();
        if (!line.includes('"usageMetadata"')) continue;

        let entry;
        try {
          entry = JSON.parse(line);
        } catch {
          league.partial = true;
          continue;
        }
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
        if (entry.type !== "assistant" || entry.usageMetadata == null) continue;

        const normalized = normalizeQwenUsageMetadata(entry.usageMetadata);
        if (!normalized) continue;
        if (normalized.invalid) {
          league.partial = true;
          continue;
        }
        if (normalized.totalTokens <= 0) continue;

        const sessionId =
          nonEmptyString(entry.sessionId) ?? `${file.projectName}-${file.fileStem}`;
        const dedupKey = `qwen:${sessionId}:${emittedIndex}`;
        emittedIndex += 1;
        if (seenPositionalKeys.has(dedupKey)) continue;
        seenPositionalKeys.add(dedupKey);

        const model = nonEmptyString(entry.model) ?? "unknown";
        const ms = parseEpochMs(entry.timestamp) ?? fileMtimeMs;

        emitNormalizedRecord(league, now, {
          key: sessionId,
          ms,
          model,
          uncachedInput: normalized.uncachedInput,
          cacheRead: normalized.cacheRead,
          cacheWrite: 0,
          outputInclusive: normalized.outputInclusive,
          reasoning: normalized.reasoning,
          providerHint: "qwen",
        });
      }
    } catch {
      league.partial = true;
    }
  }
}

/* ============================================================================
 * 4. Command Code Parser (`command-code`)
 * ========================================================================== */

/**
 * Extracts upstream provider hint from raw `org/model` BEFORE stripping org,
 * and NEVER strips `-free` suffixes (e.g. `laguna-s-2.1-free`, `MiniMax-M3-Free`).
 */
export function canonicalizeCommandCodeModel(rawModel) {
  const trimmed = nonEmptyString(rawModel);
  if (!trimmed) return { model: "", providerHint: null };
  const slashIndex = trimmed.indexOf("/");
  if (slashIndex === -1) {
    return { model: trimmed, providerHint: null };
  }
  const providerHint = sanitizeProviderHint(trimmed.slice(0, slashIndex));
  const lastSlash = trimmed.lastIndexOf("/");
  const stripped = trimmed.slice(lastSlash + 1).trim();
  return {
    model: stripped || trimmed,
    providerHint,
  };
}

function resolveActiveBranchIds(parentMap, lastEntryId) {
  if (!lastEntryId || parentMap.size === 0) return null;
  const active = new Set();
  let cursor = lastEntryId;
  const maxSteps = parentMap.size + 1;
  let steps = 0;

  while (cursor !== null) {
    if (active.has(cursor) || steps > maxSteps) {
      // Cycle detected -> fail-open so billed history is never truncated.
      return null;
    }
    if (!parentMap.has(cursor)) {
      // Missing ancestor (corrupt/dropped line) -> fail-open.
      return null;
    }
    active.add(cursor);
    cursor = parentMap.get(cursor);
    steps += 1;
  }
  return active;
}

async function readCommandCodeConfigModel(projectsRoot, league) {
  const configPath = join(dirname(projectsRoot), "config.json");
  let info;
  try {
    info = await lstat(configPath);
  } catch (error) {
    if (error?.code !== "ENOENT") league.partial = true;
    return "";
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    league.partial = true;
    return "";
  }
  if (info.size > MAX_SMALL_JSON_BYTES) {
    league.partial = true;
    return "";
  }
  try {
    const parsed = JSON.parse(await readFile(configPath, "utf8"));
    return nonEmptyString(parsed?.model) ?? "";
  } catch {
    league.partial = true;
    return "";
  }
}

async function* walkCommandCodeSessionFiles(projectsRoot, dir, league, depth = 0) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error?.code !== "ENOENT") league.partial = true;
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      league.partial = true;
      continue;
    }
    if (entry.isDirectory()) {
      if (depth < MAX_DIR_DEPTH) {
        yield* walkCommandCodeSessionFiles(projectsRoot, fullPath, league, depth + 1);
      } else {
        league.partial = true;
      }
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
    // Explicitly skip snapshot streams (`*.checkpoints.jsonl`).
    if (entry.name.endsWith(".checkpoints.jsonl")) continue;
    yield {
      path: fullPath,
      rel: toPosixRelative(projectsRoot, fullPath),
    };
  }
}

const COMMAND_CODE_USAGE_KEYS = [
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
];

/**
 * BurnBoard-compatible collector for Command Code (`${COMMANDCODE_HOME:-~/.commandcode}/projects/<slug>/<session>.jsonl`).
 */
export async function commandCode(env, now, league) {
  const clean = normalizedEnv(env);
  const projectsRoot = commandCodeProjectsDir(clean);
  const homeRoot = dirname(projectsRoot);
  const filterByMtime = league.since > 0 && Math.abs(now - Date.now()) < DAY_MS;

  try {
    const homeInfo = await lstat(homeRoot);
    if (homeInfo.isSymbolicLink() || !homeInfo.isDirectory()) {
      league.partial = true;
      return;
    }
    const rootInfo = await lstat(projectsRoot);
    if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
      league.partial = true;
      return;
    }
  } catch (error) {
    if (error?.code !== "ENOENT") league.partial = true;
    return;
  }

  const configDefaultModel = await readCommandCodeConfigModel(projectsRoot, league);
  const seenForkKeys = new Set();

  let lineCount = 0;
  for await (const file of walkCommandCodeSessionFiles(projectsRoot, projectsRoot, league)) {
    try {
      const info = await lstat(file.path);
      if (info.isSymbolicLink() || !info.isFile()) {
        league.partial = true;
        continue;
      }
      if (filterByMtime && info.mtimeMs < league.since - DAY_MS) continue;
      const fileMtimeMs = Math.floor(info.mtimeMs);

      let sessionId = null;
      let currentModel = configDefaultModel;
      const parentMap = new Map();
      let lastEntryId = null;
      let treeBroken = false;
      const candidates = [];

      for await (const line of boundedLines(file.path, () => {
        league.partial = true;
        treeBroken = true;
      })) {
        if (++lineCount % 2000 === 0) await setImmediate();
        if (!line.trim()) continue;

        let entry;
        try {
          entry = JSON.parse(line);
        } catch {
          league.partial = true;
          treeBroken = true;
          continue;
        }
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;

        const entryId = nonEmptyString(entry.id);
        const normalizedParentId = nonEmptyString(entry.parentId);

        if (entry.type === "session") {
          // Authoritative session ID (never fall back to a message's `id`).
          if (entryId) {
            sessionId = entryId;
            if (!parentMap.has(entryId)) parentMap.set(entryId, null);
          }
          continue;
        }

        if (entryId && (entry.type === "message" || Object.hasOwn(entry, "parentId"))) {
          parentMap.set(entryId, normalizedParentId);
          lastEntryId = entryId;
        }

        if (entry.type === "model_change") {
          const changedModel = nonEmptyString(entry.model);
          if (changedModel) currentModel = changedModel;
          continue;
        }

        if (entry.type !== "message") continue;
        if (entry.message?.role !== "assistant") continue;

        const usage =
          entry.usage && typeof entry.usage === "object" && !Array.isArray(entry.usage)
            ? entry.usage
            : entry.message?.usage &&
                typeof entry.message.usage === "object" &&
                !Array.isArray(entry.message.usage)
              ? entry.message.usage
              : null;

        if (!usage) continue;

        // Reported-zero vs absent usage guard: at least one of the 4 token buckets
        // must be explicitly present (even if all 0).
        const hasAnyBucket = COMMAND_CODE_USAGE_KEYS.some(
          (key) => Object.hasOwn(usage, key) && usage[key] !== null && usage[key] !== undefined,
        );
        if (!hasAnyBucket) continue;

        const readBucket = (key) => {
          if (!Object.hasOwn(usage, key) || usage[key] == null) {
            return { value: 0, invalid: false };
          }
          const parsed = parseNonNegInt(usage[key]);
          return { value: parsed ?? 0, invalid: parsed === null };
        };

        const rawInput = readBucket("inputTokens");
        const rawOutput = readBucket("outputTokens");
        const rawCacheRead = readBucket("cacheReadTokens");
        const rawCacheWrite = readBucket("cacheWriteTokens");
        if (
          rawInput.invalid ||
          rawOutput.invalid ||
          rawCacheRead.invalid ||
          rawCacheWrite.invalid
        ) {
          league.partial = true;
          continue;
        }

        // Prompt-total subtraction: `inputTokens` includes cache reads & writes.
        const uncachedInput = Math.min(
          MAX_RECORD_TOKENS,
          Math.max(0, rawInput.value - rawCacheRead.value - rawCacheWrite.value),
        );
        const cacheRead = rawCacheRead.value;
        const cacheWrite = rawCacheWrite.value;
        const outputInclusive = rawOutput.value;
        const totalTokens = uncachedInput + cacheRead + cacheWrite + outputInclusive;

        // Explicit `costUsd: 0.0` MUST remain authoritative ProviderReported (0, not null).
        const hasValidCost =
          typeof usage.costUsd === "number" &&
          Number.isFinite(usage.costUsd) &&
          usage.costUsd >= 0 &&
          usage.costUsd <= MAX_COST_USD;
        const providerReportedCostUsd = hasValidCost ? usage.costUsd : null;

        // Drop all-zero turns UNLESS per-request billed (`costUsd > 0`).
        if (
          totalTokens === 0 &&
          !(providerReportedCostUsd !== null && providerReportedCostUsd > 0)
        ) {
          continue;
        }

        // Fork dedup key MUST use the entry's own parsed timestamp (or -1), NEVER file mtime.
        const entryTimestampMs = parseEpochMs(entry.timestamp);
        const forkDedupKey = entryId ? `${entryId}:${entryTimestampMs ?? -1}` : null;
        const effectiveMs = entryTimestampMs ?? fileMtimeMs;

        const rawModel =
          nonEmptyString(entry.model) ??
          nonEmptyString(entry.message?.model) ??
          currentModel;
        const { model, providerHint } = canonicalizeCommandCodeModel(rawModel);

        candidates.push({
          entryId,
          forkDedupKey,
          ms: effectiveMs,
          model,
          providerHint,
          uncachedInput,
          cacheRead,
          cacheWrite,
          outputInclusive,
          providerReportedCostUsd,
        });
      }

      // Active-branch /rewind pruning with fail-open on broken/incomplete trees.
      const activeIds = treeBroken
        ? null
        : resolveActiveBranchIds(parentMap, lastEntryId);
      const effectiveSessionKey = sessionId ?? file.rel;

      for (const item of candidates) {
        if (activeIds && item.entryId && !activeIds.has(item.entryId)) {
          continue;
        }
        if (item.forkDedupKey) {
          if (seenForkKeys.has(item.forkDedupKey)) continue;
          seenForkKeys.add(item.forkDedupKey);
        }
        emitNormalizedRecord(league, now, {
          key: effectiveSessionKey,
          ms: item.ms,
          model: item.model,
          uncachedInput: item.uncachedInput,
          cacheRead: item.cacheRead,
          cacheWrite: item.cacheWrite,
          outputInclusive: item.outputInclusive,
          reasoning: 0,
          providerReportedCostUsd: item.providerReportedCostUsd,
          providerHint: item.providerHint,
        });
      }
    } catch {
      league.partial = true;
    }
  }
}

/* ============================================================================
 * Unified Dispatcher, Fingerprinting, Caching & Structured Period Summaries
 * ========================================================================== */

export async function scanExtraCliLogs(sourceId, env, now, league) {
  switch (sourceId) {
    case "opencode":
      return opencode(env, now, league);
    case "gemini-cli":
      return geminiCli(env, now, league);
    case "qwen-code":
      return qwenCode(env, now, league);
    case "command-code":
      return commandCode(env, now, league);
    default:
      throw new Error(`Unsupported extra CLI source: ${String(sourceId)}`);
  }
}

async function statToken(filePath, label) {
  const info = await stat(filePath, { bigint: true });
  return `${label}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
}

async function fingerprintOpencode(env) {
  const dirs = opencodeDataDirs(env);
  const parts = [];
  let sawAnyDir = false;

  for (const dataDir of dirs) {
    let rootInfo;
    try {
      rootInfo = await lstat(dataDir);
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      return { status: "bypass" };
    }
    if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
      return { status: "bypass" };
    }
    sawAnyDir = true;
    let entries;
    try {
      entries = await readdir(dataDir, { withFileTypes: true });
    } catch {
      return { status: "bypass" };
    }
    for (const entry of entries) {
      if (!OPENCODE_DB_NAME.test(entry.name)) continue;
      if (entry.isSymbolicLink()) return { status: "bypass" };
      if (!entry.isFile()) continue;
      const dbPath = join(dataDir, entry.name);
      try {
        parts.push(await statToken(dbPath, `db:${dbPath}`));
        const walToken = await statToken(`${dbPath}-wal`, `wal:${dbPath}`).catch(() => null);
        if (walToken) parts.push(walToken);
      } catch {
        return { status: "bypass" };
      }
    }

    const storageDir = join(dataDir, "storage");
    const msgDir = join(storageDir, "message");
    try {
      const sInfo = await lstat(storageDir);
      if (sInfo.isSymbolicLink()) return { status: "bypass" };
      if (sInfo.isDirectory()) {
        const mInfo = await lstat(msgDir);
        if (mInfo.isSymbolicLink()) return { status: "bypass" };
        if (mInfo.isDirectory()) {
          const sessions = await readdir(msgDir, { withFileTypes: true });
          for (const session of sessions) {
            if (session.isSymbolicLink()) return { status: "bypass" };
            if (!session.isDirectory()) continue;
            const sessionPath = join(msgDir, session.name);
            const files = await readdir(sessionPath, { withFileTypes: true });
            for (const f of files) {
              if (!f.name.endsWith(".json")) continue;
              if (f.isSymbolicLink()) return { status: "bypass" };
              if (!f.isFile()) continue;
              parts.push(await statToken(join(sessionPath, f.name), `json:${join(sessionPath, f.name)}`));
            }
          }
        }
      }
    } catch (error) {
      if (error?.code !== "ENOENT") return { status: "bypass" };
    }
  }

  if (!sawAnyDir) return { status: "missing" };
  if (!parts.length) return { status: "empty" };
  parts.sort();
  return { status: "ok", fingerprint: parts.join("\n") };
}

async function collectGeminiFingerprint(root, dir, depth, parts) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return true;
    return false;
  }
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isSymbolicLink()) return false;
    if (entry.isDirectory()) {
      if (depth >= MAX_DIR_DEPTH) return false;
      if (!(await collectGeminiFingerprint(root, fullPath, depth + 1, parts))) return false;
    } else if (entry.isFile()) {
      const rel = toPosixRelative(root, fullPath);
      const segs = rel.split("/");
      const accepted =
        entry.name.endsWith(".jsonl") ||
        GEMINI_LEGACY_SESSION_NAME.test(entry.name) ||
        (segs.length === 3 && segs[1] === "chats" && segs[2].endsWith(".json"));
      if (!accepted) continue;
      try {
        parts.push(await statToken(fullPath, rel));
      } catch {
        return false;
      }
    }
  }
  return true;
}

async function fingerprintGemini(env) {
  const root = geminiCliTmpDir(env);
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
  if (!(await collectGeminiFingerprint(root, root, 0, parts))) {
    return { status: "bypass" };
  }
  if (!parts.length) return { status: "empty" };
  parts.sort();
  return { status: "ok", fingerprint: parts.join("\n") };
}

async function fingerprintQwen(env) {
  const projectsRoot = qwenCodeProjectsDir(env);
  let rootInfo;
  try {
    rootInfo = await lstat(projectsRoot);
  } catch (error) {
    if (error?.code === "ENOENT") return { status: "missing" };
    return { status: "bypass" };
  }
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    return { status: "bypass" };
  }
  const parts = [];
  let projects;
  try {
    projects = await readdir(projectsRoot, { withFileTypes: true });
  } catch {
    return { status: "bypass" };
  }
  for (const project of projects) {
    if (project.isSymbolicLink()) return { status: "bypass" };
    if (!project.isDirectory()) continue;
    const chatsDir = join(projectsRoot, project.name, "chats");
    let chatsInfo;
    try {
      chatsInfo = await lstat(chatsDir);
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      return { status: "bypass" };
    }
    if (chatsInfo.isSymbolicLink()) return { status: "bypass" };
    if (!chatsInfo.isDirectory()) continue;
    let chats;
    try {
      chats = await readdir(chatsDir, { withFileTypes: true });
    } catch {
      return { status: "bypass" };
    }
    for (const chat of chats) {
      if (!chat.name.endsWith(".jsonl")) continue;
      if (chat.isSymbolicLink()) return { status: "bypass" };
      if (!chat.isFile()) continue;
      const fullPath = join(chatsDir, chat.name);
      try {
        parts.push(await statToken(fullPath, `${project.name}/chats/${chat.name}`));
      } catch {
        return { status: "bypass" };
      }
    }
  }
  if (!parts.length) return { status: "empty" };
  parts.sort();
  return { status: "ok", fingerprint: parts.join("\n") };
}

async function collectCommandCodeFingerprint(projectsRoot, dir, depth, parts) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return true;
    return false;
  }
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isSymbolicLink()) return false;
    if (entry.isDirectory()) {
      if (depth >= MAX_DIR_DEPTH) return false;
      if (!(await collectCommandCodeFingerprint(projectsRoot, fullPath, depth + 1, parts))) {
        return false;
      }
    } else if (
      entry.isFile() &&
      entry.name.endsWith(".jsonl") &&
      !entry.name.endsWith(".checkpoints.jsonl")
    ) {
      try {
        parts.push(await statToken(fullPath, toPosixRelative(projectsRoot, fullPath)));
      } catch {
        return false;
      }
    }
  }
  return true;
}

async function fingerprintCommandCode(env) {
  const projectsRoot = commandCodeProjectsDir(env);
  const homeRoot = dirname(projectsRoot);
  let homeInfo;
  let rootInfo;
  try {
    homeInfo = await lstat(homeRoot);
    if (homeInfo.isSymbolicLink() || !homeInfo.isDirectory()) {
      return { status: "bypass" };
    }
    rootInfo = await lstat(projectsRoot);
  } catch (error) {
    if (error?.code === "ENOENT") return { status: "missing" };
    return { status: "bypass" };
  }
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    return { status: "bypass" };
  }
  const parts = [];
  if (!(await collectCommandCodeFingerprint(projectsRoot, projectsRoot, 0, parts))) {
    return { status: "bypass" };
  }
  if (!parts.length) return { status: "empty" };

  // Include optional config.json in fingerprint so default model changes invalidate cache.
  const configPath = join(homeRoot, "config.json");
  try {
    const cfgInfo = await lstat(configPath);
    if (cfgInfo.isSymbolicLink()) return { status: "bypass" };
    if (cfgInfo.isFile()) {
      parts.push(await statToken(configPath, "config.json"));
    }
  } catch (error) {
    if (error?.code !== "ENOENT") return { status: "bypass" };
  }

  parts.sort();
  return { status: "ok", fingerprint: parts.join("\n") };
}

/**
 * Synchronous, symlink-safe check for whether local logs exist on disk for an extra CLI source.
 * Safe to call directly inside BurnRings' synchronous `adapter.configured(env)` predicate.
 */
export function hasLocalCliSourceLogs(sourceId, env = process.env) {
  const spec = EXTRA_CLI_SPECS[sourceId];
  if (!spec || isDisabled(env, spec.disableEnv)) return false;
  const clean = normalizedEnv(env);

  if (sourceId === "opencode") {
    for (const dataDir of opencodeDataDirs(clean)) {
      let info;
      try {
        info = lstatSync(dataDir);
      } catch {
        continue;
      }
      if (info.isSymbolicLink() || !info.isDirectory()) continue;
      try {
        const entries = readdirSync(dataDir, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.isFile() && !entry.isSymbolicLink() && OPENCODE_DB_NAME.test(entry.name)) {
            return true;
          }
        }
        const storageInfo = lstatSync(join(dataDir, "storage"));
        if (!storageInfo.isSymbolicLink() && storageInfo.isDirectory()) {
          const msgInfo = lstatSync(join(dataDir, "storage", "message"));
          if (!msgInfo.isSymbolicLink() && msgInfo.isDirectory()) {
            if (readdirSync(join(dataDir, "storage", "message")).length > 0) {
              return true;
            }
          }
        }
      } catch {
        // Absent or unreadable; continue checking remaining dirs.
      }
    }
    return false;
  }

  const root =
    sourceId === "gemini-cli"
      ? geminiCliTmpDir(clean)
      : sourceId === "qwen-code"
        ? qwenCodeProjectsDir(clean)
        : commandCodeProjectsDir(clean);

  try {
    if (sourceId === "command-code") {
      const parentInfo = lstatSync(dirname(root));
      if (parentInfo.isSymbolicLink() || !parentInfo.isDirectory()) return false;
    }
    const info = lstatSync(root);
    if (info.isSymbolicLink() || !info.isDirectory()) return false;
    return readdirSync(root).length > 0;
  } catch {
    return false;
  }
}

const EXTRA_CLI_SPECS = {
  opencode: {
    idPrefix: "opencode",
    displayName: "OpenCode",
    fallbackModel: "OpenCode",
    disableEnv: "USAGE_HUB_OPENCODE_LOG_ESTIMATE",
    cacheKeyRoot: (env) => opencodeDataDirs(env).join("\0"),
    fingerprint: fingerprintOpencode,
    scan: opencode,
    coverageNote:
      "Some OpenCode databases or session log files could not be read, so this total is approximate.",
    assumptions: {
      today:
        "Counts deduplicated usage from this machine's OpenCode SQLite and legacy session logs since local midnight; total = input (incl. cache read & write) + output (incl. reasoning); prompts are never read.",
      weekly_cycle:
        "Counts deduplicated usage from this machine's OpenCode session logs over the subscription cycle window; total = input (incl. cache) + output; other devices excluded.",
      rolling_7d:
        "Counts deduplicated usage from this machine's OpenCode session logs over the trailing 7 days; total = input (incl. cache) + output; other devices excluded.",
    },
  },
  "gemini-cli": {
    idPrefix: "gemini-cli",
    displayName: "Gemini CLI",
    fallbackModel: "Gemini CLI",
    disableEnv: "USAGE_HUB_GEMINI_CLI_LOG_ESTIMATE",
    cacheKeyRoot: (env) => geminiCliTmpDir(env),
    fingerprint: fingerprintGemini,
    scan: geminiCli,
    coverageNote:
      "Some session log files or records could not be read, so this total is approximate.",
    assumptions: {
      today:
        "Counts normalized usage from this machine's Gemini CLI session logs since local midnight; total = input (incl. cached & tool tokens) + output (incl. thoughts); prompts are never read.",
      weekly_cycle:
        "Counts normalized usage from this machine's Gemini CLI session logs over the subscription cycle window; total = input (incl. cached) + output; other devices excluded.",
      rolling_7d:
        "Counts normalized usage from this machine's Gemini CLI session logs over the trailing 7 days; total = input (incl. cached) + output; other devices excluded.",
    },
  },
  "qwen-code": {
    idPrefix: "qwen-code",
    displayName: "Qwen Code",
    fallbackModel: "Qwen Code",
    disableEnv: "USAGE_HUB_QWEN_CODE_LOG_ESTIMATE",
    cacheKeyRoot: (env) => qwenCodeProjectsDir(env),
    fingerprint: fingerprintQwen,
    scan: qwenCode,
    coverageNote:
      "Some session log files or records could not be read, so this total is approximate.",
    assumptions: {
      today:
        "Counts normalized assistant usage from this machine's Qwen Code session logs since local midnight; total = input (incl. cached) + output (incl. thoughts); prompts are never read.",
      weekly_cycle:
        "Counts normalized assistant usage from this machine's Qwen Code session logs over the subscription cycle window; total = input (incl. cached) + output; other devices excluded.",
      rolling_7d:
        "Counts normalized assistant usage from this machine's Qwen Code session logs over the trailing 7 days; total = input (incl. cached) + output; other devices excluded.",
    },
  },
  "command-code": {
    idPrefix: "command-code",
    displayName: "Command Code",
    fallbackModel: "Command Code",
    disableEnv: "USAGE_HUB_COMMAND_CODE_LOG_ESTIMATE",
    cacheKeyRoot: (env) => commandCodeProjectsDir(env),
    fingerprint: fingerprintCommandCode,
    scan: commandCode,
    coverageNote:
      "Some session log files or records could not be read, so this total is approximate.",
    assumptions: {
      today:
        "Counts active-branch usage from this machine's Command Code session logs since local midnight; total = input (incl. cache read & write) + output; prompts are never read.",
      weekly_cycle:
        "Counts active-branch usage from this machine's Command Code session logs over the subscription cycle window; total = input (incl. cache) + output; other devices excluded.",
      rolling_7d:
        "Counts active-branch usage from this machine's Command Code session logs over the trailing 7 days; total = input (incl. cache) + output; other devices excluded.",
    },
  },
};

function localDayStartMs(now) {
  const date = new Date(now);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

function parseOptions(options) {
  if (typeof options === "number") {
    return { now: options, windows: [] };
  }
  const now = Number.isFinite(options?.now) ? options.now : Date.now();
  const windows = Array.isArray(options?.windows) ? options.windows : [];
  return { now, windows };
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

function createTotalsBucket() {
  return {
    uncachedInputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    reasoningOutputTokens: 0,
    hasReasoning: false,
    durationMs: 0,
    timedTokens: 0,
    timedOutputTokens: 0,
    providerReportedCostUsd: 0,
    providerReportedCount: 0,
    messageCount: 0,
    providerHint: null,
  };
}

function addRecordToBucket(bucket, record) {
  bucket.uncachedInputTokens += record.uncachedInputTokens;
  bucket.cachedInputTokens += record.cachedInputTokens;
  bucket.cacheWriteTokens += record.cacheWriteTokens;
  bucket.inputTokens += record.inputTokens;
  bucket.outputTokens += record.outputTokens;
  if (record.reasoningOutputTokens !== null) {
    bucket.reasoningOutputTokens += record.reasoningOutputTokens;
    bucket.hasReasoning = true;
  }
  if (record.durationMs !== null && record.durationMs > 0) {
    bucket.durationMs += record.durationMs;
    bucket.timedTokens += record.inputTokens + record.outputTokens;
    bucket.timedOutputTokens += record.outputTokens;
  }
  if (record.providerReportedCostUsd !== null) {
    bucket.providerReportedCostUsd += record.providerReportedCostUsd;
    bucket.providerReportedCount += 1;
  }
  if (!bucket.providerHint && record.providerHint) {
    bucket.providerHint = record.providerHint;
  }
  bucket.messageCount += 1;
}

function formatBucketExtras(bucket) {
  const hasReportedCost = bucket.providerReportedCount > 0;
  const costComplete =
    bucket.messageCount > 0 && bucket.providerReportedCount === bucket.messageCount;
  return {
    uncachedInputTokens: bucket.uncachedInputTokens,
    cacheWriteTokens: bucket.cacheWriteTokens,
    ...(bucket.durationMs > 0
      ? {
          durationMs: bucket.durationMs,
          timedTokens: bucket.timedTokens,
          timedOutputTokens: bucket.timedOutputTokens,
        }
      : {}),
    providerReportedCostUsd: hasReportedCost
      ? roundUsd(bucket.providerReportedCostUsd)
      : null,
    providerReportedCostComplete: costComplete,
  };
}

function summarizeRecords(records, sinceMs, untilMs, spec) {
  const modelTotals = new Map();
  const countedSessions = new Set();
  const overall = createTotalsBucket();

  for (const record of records) {
    if (record.ms < sinceMs || record.ms > untilMs) continue;
    addRecordToBucket(overall, record);
    countedSessions.add(record.key);

    const label = sanitizeModelLabel(record.model, spec.fallbackModel);
    let entry = modelTotals.get(label);
    if (!entry) {
      entry = createTotalsBucket();
      modelTotals.set(label, entry);
    }
    addRecordToBucket(entry, record);
  }

  const usedIds = new Set();
  const models = Array.from(modelTotals, ([label, entry]) => ({
    label,
    entry,
    estimatedTokens: entry.inputTokens + entry.outputTokens,
  }))
    .sort(
      (left, right) =>
        right.estimatedTokens - left.estimatedTokens ||
        left.label.localeCompare(right.label),
    )
    .map(({ label, entry, estimatedTokens }) => ({
      id: modelId(spec.idPrefix, label, usedIds),
      label,
      estimatedTokens,
      inputTokens: entry.inputTokens,
      cachedInputTokens: entry.cachedInputTokens,
      outputTokens: entry.outputTokens,
      ...(entry.hasReasoning && entry.reasoningOutputTokens <= entry.outputTokens
        ? { reasoningOutputTokens: entry.reasoningOutputTokens }
        : {}),
      ...formatBucketExtras(entry),
      ...(entry.providerHint ? { providerHint: entry.providerHint } : {}),
      countedInTotal: true,
    }));

  return {
    totalTokens: overall.inputTokens + overall.outputTokens,
    inputTokens: overall.inputTokens,
    cachedInputTokens: overall.cachedInputTokens,
    outputTokens: overall.outputTokens,
    ...(overall.hasReasoning && overall.reasoningOutputTokens <= overall.outputTokens
      ? { reasoningOutputTokens: overall.reasoningOutputTokens }
      : {}),
    ...formatBucketExtras(overall),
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
  const hasPositiveCost =
    summary.providerReportedCostUsd !== null && summary.providerReportedCostUsd > 0;
  if (summary.totalTokens === 0 && !hasPositiveCost && !zeroIsAReading) return null;
  return {
    basis: "session_logs",
    periodId,
    scope: "local_device",
    estimated: Boolean(coverageNote),
    totalTokens: summary.totalTokens,
    inputTokens: summary.inputTokens,
    uncachedInputTokens: summary.uncachedInputTokens,
    cachedInputTokens: summary.cachedInputTokens,
    cacheWriteTokens: summary.cacheWriteTokens,
    outputTokens: summary.outputTokens,
    ...(summary.reasoningOutputTokens !== undefined
      ? { reasoningOutputTokens: summary.reasoningOutputTokens }
      : {}),
    ...(summary.durationMs !== undefined
      ? {
          durationMs: summary.durationMs,
          timedTokens: summary.timedTokens,
          timedOutputTokens: summary.timedOutputTokens,
        }
      : {}),
    providerReportedCostUsd: summary.providerReportedCostUsd,
    providerReportedCostComplete: summary.providerReportedCostComplete,
    periodSeconds,
    periodStartAt: new Date(sinceMs).toISOString(),
    sessionCount: summary.sessionCount,
    models: summary.models,
    assumption: coverageNote ? `${assumption} ${coverageNote}` : assumption,
    ...(coverageNote ? { coverageNote } : {}),
  };
}

async function scanExtraCliRecords(sourceId, env, now) {
  const spec = EXTRA_CLI_SPECS[sourceId];
  const clean = normalizedEnv(env);
  const scanSince = Math.max(0, now - SCAN_WINDOW_MS);

  const fp = await spec.fingerprint(clean);
  if (fp.status === "missing" || fp.status === "empty") {
    return { records: [], partial: false };
  }

  const cacheKey = `${sourceId}\0${spec.cacheKeyRoot(clean)}`;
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
    acceptsZeroTokenCost: true,
    add(key, ms, model, total, cache, output, write, reasoning, meta) {
      if (!Number.isSafeInteger(ms) || !Number.isSafeInteger(total) || total < 0) return;
      const safeOutput =
        Number.isSafeInteger(output) && output >= 0 && output <= total ? output : 0;
      const safeInput = total - safeOutput;
      const safeCached =
        Number.isSafeInteger(cache) && cache >= 0 && cache <= safeInput ? cache : 0;
      const safeWrite =
        Number.isSafeInteger(write) && write >= 0 && safeCached + write <= safeInput
          ? write
          : 0;
      const safeUncached = Math.max(0, safeInput - safeCached - safeWrite);
      const safeReasoning =
        Number.isSafeInteger(reasoning) && reasoning > 0 && reasoning <= safeOutput
          ? reasoning
          : null;
      const safeDuration =
        typeof meta?.durationMs === "number" &&
        Number.isFinite(meta.durationMs) &&
        meta.durationMs > 0
          ? Math.round(meta.durationMs)
          : null;
      const safeCost =
        typeof meta?.providerReportedCostUsd === "number" &&
        Number.isFinite(meta.providerReportedCostUsd) &&
        meta.providerReportedCostUsd >= 0 &&
        meta.providerReportedCostUsd <= MAX_COST_USD
          ? meta.providerReportedCostUsd
          : null;

      if (total === 0 && !(safeCost !== null && safeCost > 0)) return;

      records.push({
        key: typeof key === "string" ? key : "",
        ms,
        model: typeof model === "string" ? model : "",
        uncachedInputTokens: safeUncached,
        cachedInputTokens: safeCached,
        cacheWriteTokens: safeWrite,
        inputTokens: safeInput,
        outputTokens: safeOutput,
        reasoningOutputTokens: safeReasoning,
        durationMs: safeDuration,
        providerReportedCostUsd: safeCost,
        providerHint: sanitizeProviderHint(meta?.providerHint),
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

export async function estimateExtraCliTokenEstimates(
  sourceId,
  env = process.env,
  options = {},
) {
  const spec = EXTRA_CLI_SPECS[sourceId];
  if (!spec || isDisabled(env, spec.disableEnv)) return [];
  const { now, windows } = parseOptions(options);
  if (!Number.isFinite(now)) return [];

  let scanned;
  try {
    scanned = await scanExtraCliRecords(sourceId, env, now);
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
    Boolean(week),
  );

  return [today, week].filter(Boolean);
}

export function estimateOpenCodeTokenEstimates(env = process.env, options = {}) {
  return estimateExtraCliTokenEstimates("opencode", env, options);
}

export function estimateGeminiCliTokenEstimates(env = process.env, options = {}) {
  return estimateExtraCliTokenEstimates("gemini-cli", env, options);
}

export function estimateQwenCodeTokenEstimates(env = process.env, options = {}) {
  return estimateExtraCliTokenEstimates("qwen-code", env, options);
}

export function estimateCommandCodeTokenEstimates(env = process.env, options = {}) {
  return estimateExtraCliTokenEstimates("command-code", env, options);
}

export function preferredCliTokenUsage(estimates) {
  if (!Array.isArray(estimates) || !estimates.length) return null;
  return (
    estimates.find((estimate) => estimate?.periodId === "today") ||
    estimates.find((estimate) => estimate?.periodId === "weekly_cycle") ||
    estimates.find((estimate) => estimate?.periodId === "rolling_7d") ||
    estimates[0] ||
    null
  );
}

/**
 * Scans all 4 Wave 2 local CLI log sources in parallel and returns structured
 * summaries for every source with recorded local token usage in the trailing window.
 */
export async function listExtraCliTokenSummaries(env = process.env, now = Date.now()) {
  const options = typeof now === "number" ? { now } : (now ?? {});
  const results = await Promise.all(
    EXTRA_CLI_SOURCE_IDS.map(async (sourceId) => {
      const estimates = await estimateExtraCliTokenEstimates(sourceId, env, options);
      if (!estimates.length) return null;
      return {
        id: sourceId,
        sourceId,
        name: EXTRA_CLI_SPECS[sourceId].displayName,
        tokenUsage: preferredCliTokenUsage(estimates),
        tokenEstimates: estimates,
        partial: estimates.some((entry) => entry.estimated === true),
      };
    }),
  );
  return results.filter(Boolean);
}
