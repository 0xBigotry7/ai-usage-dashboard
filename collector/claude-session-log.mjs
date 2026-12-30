import { createReadStream } from "node:fs";
import { opendir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { canResume, checkpoint, digest, logCache, rolloutMetadata, safeLabel, unchanged } from "./log-cache.mjs";
import { scanOutside, scansRunOutside } from "./scan-child.mjs";
import { keepLeagueCacheWhileUsed } from "./shared.mjs";

const DAY_MS = 86_400_000;
const WEEK_SECONDS = 7 * 24 * 60 * 60;

// The reporting window is 7 days. Real installs can hold thousands of session
// files, so files are pre-filtered by mtime before any line is read; the one
// extra day of margin covers records written just before a day boundary.
const FILE_MTIME_WINDOW_MS = 8 * DAY_MS;

// A corrupted file without a newline would otherwise be buffered into memory
// as one enormous "line" before it could be rejected. Longer lines are
// discarded while streaming. The start of each is kept, to tell a pasted
// image from a record that could have carried usage.
const MAX_LINE_LENGTH = 4 * 1024 * 1024;
const KEPT_START_LENGTH = 4096;

// Transcripts do hold lines this long: images, documents and tool results, all
// in "user" records, which carry no usage. Any other dropped line, and one
// whose kind cannot be told, may have been an answer and makes the total
// approximate.
function mayCarryUsage(start) {
  return !/"type"\s*:\s*"user"/.test(start) || /"type"\s*:\s*"assistant"/.test(start);
}

// No single answer uses a billion tokens. A larger figure is a damaged line,
// and one of them would otherwise be the whole total.
const MAX_RECORD_TOKENS = 1e9;

// BurnBoard needs original session IDs and a longer window. Keep those reads
// separate from the quota scan, where IDs are hashed before caching.
const fileCaches = new Map();
const scans = new Map();
// Results that are also in the disk cache. A file whose result is only in
// memory is parsed again in full by every process that starts without it.
const onDisk = new WeakSet();
let lastScan = { files: 0, hits: 0, misses: 0 };

// Test hook: cache occupancy plus hit/miss counters for the most recent scan.
export function _cacheStats() {
  return { ...lastScan };
}

export function claudeProjectsDir(env = process.env) {
  const configDir = env.CLAUDE_CONFIG_DIR?.trim() || env.USAGE_HUB_CLAUDE_SIGNIN_DIR?.trim() ||
    join(env.HOME || homedir(), ".claude");
  return join(configDir, "projects");
}

// A project folder can be a link to one kept elsewhere, and its logs count
// like any other's. Each real folder is read once, so a link that leads back
// to a folder above it ends there.
async function* jsonlFiles(directory, onError, seen = new Set()) {
  let entries;
  try {
    const real = await realpath(directory);
    if (seen.has(real)) return;
    seen.add(real);
    entries = await opendir(directory);
  } catch (error) {
    if (error?.code !== "ENOENT") onError(error);
    return;
  }

  for await (const entry of entries) {
    const path = join(directory, entry.name);
    const linkedFolder = entry.isSymbolicLink() && !entry.name.endsWith(".jsonl") &&
      (await stat(path).catch(() => null))?.isDirectory();
    if (entry.isDirectory() || linkedFolder) {
      yield* jsonlFiles(path, onError, seen);
    } else if (
      (entry.isFile() || entry.isSymbolicLink()) &&
      entry.name.endsWith(".jsonl")
    ) {
      yield path;
    }
  }
}

function finiteTokenCount(value) {
  const count = Number(value);
  if (!Number.isFinite(count) || count < 0) return null;
  return Math.floor(count);
}

// Streams a JSONL file line by line while never holding more than one
// bounded line in memory. Lines longer than MAX_LINE_LENGTH are dropped as
// they stream past and reported once each, by their start, through
// onOversizedLine.
async function* boundedJsonlLines(path, start, size, onOversizedLine) {
  if (start >= size) return;
  const input = createReadStream(path, {
    start,
    end: size - 1,
    encoding: "utf8",
    highWaterMark: 256 * 1024,
  });
  let tail = "";
  // The start of a line that already blew the limit, until its end passes.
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

async function readAssistantUsageRecords(path, size, previous, league) {
  // A read interrupted partway through an append cannot change the last
  // stable checkpoint. The parser consumes no bytes beyond the initial stat.
  const entries = previous?.result.entries.slice() ?? [];
  // Lines dropped for their length that may have carried usage, and records
  // dropped for an impossible count.
  let lostRecords = previous?.result.lostRecords ?? 0;
  let localTime = false;

  for await (const line of boundedJsonlLines(path, previous?.size ?? 0, size, (start) => {
    if (mayCarryUsage(start)) lostRecords += 1;
  })) {
    // Cheap pre-filter before JSON.parse: only records that carry a
    // message.usage block are interesting, and all of them contain the
    // literal key "usage" somewhere in the line.
    if (!line.includes('"usage"')) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (record?.type !== "assistant") continue;
    const message = record.message;
    const usage = message?.usage;
    if (!usage || typeof usage !== "object") continue;
    const model = typeof message.model === "string" ? message.model : null;
    // "<synthetic>" marks locally generated error/placeholder turns that
    // never reached the API.
    if (!model || model === "<synthetic>") continue;
    const timestamp = new Date(record.timestamp).getTime();
    if (!Number.isFinite(timestamp)) continue;
    // Offset-free date strings depend on the machine's time zone at parse
    // time. Re-read such a file after a move instead of reusing a stale instant.
    if (typeof record.timestamp !== "number" &&
        !(typeof record.timestamp === "string" && /(?:Z|[+-]\d\d:?\d\d)$/i.test(record.timestamp))) {
      localTime = true;
    }

    const rawCounts = [
      usage.input_tokens,
      usage.cache_creation_input_tokens,
      usage.cache_read_input_tokens,
      usage.output_tokens,
    ];
    if (rawCounts.some((raw) => raw != null && raw !== "" && Number(raw) > MAX_RECORD_TOKENS)) {
      lostRecords += 1;
      continue;
    }
    const inputTokens = finiteTokenCount(usage.input_tokens);
    const cacheCreationTokens = finiteTokenCount(
      usage.cache_creation_input_tokens,
    );
    const cacheReadTokens = finiteTokenCount(usage.cache_read_input_tokens);
    const outputTokens = finiteTokenCount(usage.output_tokens);
    if (
      inputTokens === null &&
      cacheCreationTokens === null &&
      cacheReadTokens === null &&
      outputTokens === null
    ) {
      continue;
    }

    // The same logical API call can be logged more than once (streaming
    // rewrites, retries, and resumed sessions that replay the transcript
    // into a new file). Dedupe on requestId plus the message/record id; the
    // last occurrence carries the final usage numbers.
    const messageKey =
      (typeof message.id === "string" && message.id) ||
      (typeof record.uuid === "string" && record.uuid) ||
      null;
    const requestKey =
      typeof record.requestId === "string" ? record.requestId : "";
    const key = messageKey ? digest(`${requestKey}:${messageKey}`) : null;
    const sessionId = typeof record.sessionId === "string" && record.sessionId
      ? record.sessionId : basename(path, ".jsonl");
    // Subagent (isSidechain) turns consume real tokens and are included.
    // Entries stay in file order so replaying them into the shared dedupe
    // map reproduces exactly what a direct scan produced.
    entries.push([
      key,
      {
        timestamp,
        model,
        sessionId: league ? sessionId : digest(sessionId),
        inputTokens: inputTokens ?? 0,
        cacheCreationTokens: cacheCreationTokens ?? 0,
        cacheReadTokens: cacheReadTokens ?? 0,
        outputTokens: outputTokens ?? 0,
      },
    ]);
  }
  return { entries, lostRecords, localTime };
}

const isDigest = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const isCount = value => Number.isSafeInteger(value) && value >= 0 && value <= MAX_RECORD_TOKENS;
// The live parser also accepts private aliases. Only persist a published
// Claude model name, optionally including a date suffix.
const modelName = /^claude-(?:(?:opus|sonnet|haiku|fable)-\d{1,2}(?:-\d{1,2})?|\d{1,2}(?:-\d{1,2})?-(?:opus|sonnet|haiku))(?:-20\d{6})?$/i;

function cacheable(result) {
  return result?.localTime === false && Object.keys(result).length === 3 &&
    Number.isSafeInteger(result.lostRecords) && result.lostRecords >= 0 &&
    Array.isArray(result.entries) && result.entries.length > 0 &&
    result.entries.every(pair => {
      if (!Array.isArray(pair) || pair.length !== 2) return false;
      const [key, row] = pair;
      return (key === null || isDigest(key)) && isDigest(row?.sessionId) && Object.keys(row).length === 7 &&
        Number.isSafeInteger(row.timestamp) && Math.abs(row.timestamp) <= 8.64e15 &&
        typeof row.model === "string" && safeLabel(row.model) && modelName.test(row.model) &&
        isCount(row.inputTokens) && isCount(row.cacheCreationTokens) &&
        isCount(row.cacheReadTokens) && isCount(row.outputTokens);
    });
}

export function summarizeClaudeUsageRecords(records, sinceMs, untilMs) {
  const modelTotals = new Map();
  const countedSessions = new Set();
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let cacheWriteTokens = 0;
  let outputTokens = 0;

  for (const record of records) {
    if (record.timestamp < sinceMs || record.timestamp > untilMs) continue;
    // Claude Code logs uncached input, cache creation, and cache reads as
    // separate counters. All three are billed input, so the reported input
    // total includes all three. Keep both cache subsets for pricing
    // without adding either one to the total a second time.
    const recordInput =
      record.inputTokens + record.cacheCreationTokens + record.cacheReadTokens;
    inputTokens += recordInput;
    cachedInputTokens += record.cacheReadTokens;
    cacheWriteTokens += record.cacheCreationTokens;
    outputTokens += record.outputTokens;
    countedSessions.add(record.sessionId);

    const entry = modelTotals.get(record.model) || {
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
    };
    entry.inputTokens += recordInput;
    entry.cachedInputTokens += record.cacheReadTokens;
    entry.cacheWriteTokens += record.cacheCreationTokens;
    entry.outputTokens += record.outputTokens;
    modelTotals.set(record.model, entry);
  }

  return {
    totalTokens: inputTokens + outputTokens,
    inputTokens,
    cachedInputTokens,
    cacheWriteTokens,
    outputTokens,
    sessionCount: countedSessions.size,
    models: Array.from(modelTotals, ([label, entry]) => ({
      id: `claude-log-${label.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
      label,
      estimatedTokens: entry.inputTokens + entry.outputTokens,
      inputTokens: entry.inputTokens,
      cachedInputTokens: entry.cachedInputTokens,
      cacheWriteTokens: entry.cacheWriteTokens,
      outputTokens: entry.outputTokens,
      countedInTotal: true,
    })).sort((left, right) => right.estimatedTokens - left.estimatedTokens),
  };
}

function localDayStartMs(now) {
  const date = new Date(now);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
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
    cacheWriteTokens: summary.cacheWriteTokens,
    outputTokens: summary.outputTokens,
    periodSeconds,
    periodStartAt: new Date(sinceMs).toISOString(),
    sessionCount: summary.sessionCount,
    models: summary.models,
    assumption: coverageNote ? `${assumption} ${coverageNote}` : assumption,
    // By itself as well: the reason for the "≈", short enough to show beside
    // the figure, where the assumption is a paragraph.
    ...(coverageNote ? { coverageNote } : {}),
  };
}

export async function estimateClaudeSessionLogTokenEstimates(
  env = process.env,
  now = Date.now(),
  league = null,
  // Filled with unsavedBytes: the size of the logs read that a new process
  // would have to parse again, because their result is in memory only. A
  // scan given stopAbove ends without a result once it passes that much, and
  // sets stopped: reading the rest in a process that then exits is wasted.
  report = null,
) {
  if (/^(?:0|false|off|no)$/i.test((env.USAGE_HUB_CLAUDE_LOG_ESTIMATE || "").trim())) {
    return [];
  }
  // The collector's weekly scan runs in a process of its own. BurnBoard reads
  // keep session names in memory only, and stay here.
  if (!league && scansRunOutside()) {
    const here = async () => {
      const seen = {};
      return { estimates: await scanProfile(env, now, league, seen), ...seen };
    };
    return (await scanOutside("claude", env, { now }, { here })).estimates;
  }
  return scanProfile(env, now, league, report);
}

async function scanProfile(env, now, league, report) {
  // A manual refresh can overlap a scheduled scan. Serialize updates only
  // within that profile and window so the older scan cannot prune newer work.
  const folder = claudeProjectsDir(env);
  const scope = env.USAGE_HUB_DATA_DIR?.trim() || env.HOME || "";
  const cacheKey = `${folder}\0${scope}\0${league ? "league" : "quota"}`;
  const prior = scans.get(cacheKey) ?? Promise.resolve();
  const scan = prior.catch(() => {}).then(() => scanFolder(env, now, league, folder, cacheKey, report));
  scans.set(cacheKey, scan);
  try {
    return await scan;
  } finally {
    if (scans.get(cacheKey) === scan) scans.delete(cacheKey);
  }
}

async function scanFolder(env, now, league, folder, cacheKey, report) {
  const dedupedRecords = new Map();
  const recentFiles = [];
  let unreadableEntries = 0;
  let lostRecordCount = 0;
  const countUnreadable = () => {
    unreadableEntries += 1;
  };
  const mtimeCutoffMs = league?.since ?? now - FILE_MTIME_WINDOW_MS;
  const fileCache = fileCaches.get(cacheKey) ?? new Map();
  fileCaches.set(cacheKey, fileCache);
  keepLeagueCacheWhileUsed(fileCaches, cacheKey);
  const disk = league || !env.HOME ? null : logCache(env, folder, "claude-v1");
  let prune = !fileCache.size;

  const seenInodes = new Set();
  const visitedPaths = new Set();
  const discard = new Set();
  for await (const path of jsonlFiles(folder, countUnreadable)) {
    try {
      const metadata = await rolloutMetadata(path);
      if (!metadata) continue;
      if (metadata.ino !== "0") {
        if (seenInodes.has(metadata.identity)) continue;
        seenInodes.add(metadata.identity);
      }
      if (metadata.mtimeMs >= mtimeCutoffMs) {
        visitedPaths.add(path);
        recentFiles.push({ path, metadata });
      } else if (league && unchanged(fileCache.get(path), metadata)) {
        // A month view should neither count nor evict older BurnBoard files.
        visitedPaths.add(path);
      }
    } catch {
      unreadableEntries += 1;
    }
  }

  // Oldest first, and not in the order the folder lists them: a resumed
  // session repeats its earlier answers in a new file, and each answer belongs
  // to the session that logged it first.
  recentFiles.sort((left, right) => left.metadata.mtimeMs - right.metadata.mtimeMs || (left.path < right.path ? -1 : 1));

  let hits = 0;
  let misses = 0;
  let unsavedBytes = 0;
  for (const { path, metadata } of recentFiles) {
    let cached = fileCache.get(path);
    if (!cached && disk) {
      const saved = await disk.load(path);
      if (cacheable(saved?.result)) {
        cached = saved;
        onDisk.add(saved);
      }
    }
    let result;
    if (unchanged(cached, metadata)) {
      hits += 1;
      fileCache.set(path, cached);
      result = cached.result;
    } else {
      misses += 1;
      try {
        const prefix = await canResume(path, metadata, cached) ? cached : null;
        result = await readAssistantUsageRecords(path, metadata.size, prefix, league);
      } catch (error) {
        fileCache.delete(path);
        unreadableEntries += 1;
        if (error?.code !== "ENOENT") console.warn(`Skipping unreadable Claude Code session log: ${basename(path)}`);
        continue;
      }
      const next = result.localTime ? null : await checkpoint(path, metadata, result);
      if (next) fileCache.set(path, next);
      else fileCache.delete(path);
      if (disk) {
        if (next && cacheable(result)) {
          if (await disk.save(path, next)) onDisk.add(next);
        }
        // A truncated or private replacement supersedes its old checkpoint.
        // A growing file, however, can still reuse its last stable prefix.
        else if (next || result.localTime) discard.add(path);
      }
    }
    // The last copy has the final numbers; the first has the session. League
    // history is saved per session, so an answer that moved to the session
    // resumed from it would be counted under both.
    for (const [key, record] of result.entries) {
      // No message or UUID means there is no safe way to deduplicate. A
      // fresh key per occurrence also avoids suffix ordinals starting over.
      const id = key ?? record;
      const first = dedupedRecords.get(id);
      dedupedRecords.set(id, first ? { ...record, sessionId: first.sessionId } : record);
    }
    lostRecordCount += result.lostRecords;
    const kept = fileCache.get(path);
    if (kept && !onDisk.has(kept)) unsavedBytes += metadata.size;
    if (unsavedBytes > report?.stopAbove) {
      report.unsavedBytes = unsavedBytes;
      report.stopped = true;
      return [];
    }
  }
  if (report) report.unsavedBytes = unsavedBytes;

  // Drop cache entries for files this scan did not visit (aged out of the
  // mtime window or deleted) so cache memory stays bounded by the window.
  for (const path of fileCache.keys()) {
    if (!visitedPaths.has(path)) {
      prune = true;
      fileCache.delete(path);
    }
  }
  if (disk && (prune || discard.size) && !unreadableEntries) {
    for (const path of discard) visitedPaths.delete(path);
    await disk.prune(visitedPaths);
  }
  lastScan = { files: fileCache.size, hits, misses };

  const coverageNote =
    [
      unreadableEntries > 0
        ? "Some session log files could not be read, so this total is approximate."
        : "",
      lostRecordCount > 0
        ? "Some log records were skipped, for a line over 4 MB or an impossible token count, so this total is approximate."
        : "",
    ]
      .filter(Boolean)
      .join(" ") || null;
  const records = Array.from(dedupedRecords.values());

  if (league) {
    league.partial = Boolean(coverageNote);
    for (const r of records) {
      if (r.timestamp < league.since || r.timestamp > now) continue;
      league.add(r.sessionId, r.timestamp, r.model,
        r.inputTokens + r.cacheCreationTokens + r.cacheReadTokens + r.outputTokens,
        r.cacheReadTokens, r.outputTokens, r.cacheCreationTokens);
    }
    return [];
  }
  const todaySinceMs = localDayStartMs(now);
  const todaySeconds = Math.max(60, Math.round((now - todaySinceMs) / 1000));
  const rollingSinceMs = now - WEEK_SECONDS * 1000;
  const rolling7d = sessionLogEstimate(
    summarizeClaudeUsageRecords(records, rollingSinceMs, now),
    rollingSinceMs,
    WEEK_SECONDS,
    "rolling_7d",
    "Counts deduplicated per-message usage from this machine's Claude Code session logs over the trailing 7 days; usage on other devices is not included.",
    coverageNote,
  );
  // Logs that hold this week's usage and nothing since midnight say that
  // nothing was used today: 0, which is not the same as no logs to read.
  const today = sessionLogEstimate(
    summarizeClaudeUsageRecords(records, todaySinceMs, now),
    todaySinceMs,
    todaySeconds,
    "today",
    "Counts deduplicated per-message usage from this machine's Claude Code session logs since local midnight; total = input (including cache creation and cache reads) + output. Message content is never read.",
    coverageNote,
    Boolean(rolling7d),
  );
  return [today, rolling7d].filter(Boolean);
}
