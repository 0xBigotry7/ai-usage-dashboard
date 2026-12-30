import * as zlib from "node:zlib";
import { createReadStream } from "node:fs";
import { lstat, opendir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { discoveredCodex } from "./accounts.mjs";
import { claimCodexRollouts } from "./codex-profiles.mjs";
import { boardCodexLogCache, codexLogCache } from "./codex-log-cache.mjs";
import { canResume, checkpoint, rolloutMetadata, sharedFileReader, unchanged } from "./log-cache.mjs";
import { scanOutside, scansRunOutside } from "./scan-child.mjs";
import { keepLeagueCacheWhileUsed } from "./shared.mjs";

const WEEK_SECONDS = 7 * 24 * 60 * 60;

// A corrupted file without a newline would otherwise be buffered into memory
// as one enormous "line" before it could be rejected. Longer lines are
// discarded while streaming. The start of each is kept, to tell a long tool
// output from an event that could have carried usage.
const MAX_LINE_LENGTH = 4 * 1024 * 1024;
const KEPT_START_LENGTH = 4096;

// Rollouts do hold lines this long: messages and tool output. A token_count
// event names itself within its first few hundred characters. Any other
// dropped line of a known kind carried no usage; one whose kind cannot be told
// may have, and makes the total approximate.
function mayCarryUsage(start) {
  return !/"type"\s*:\s*"(?:response_item|event_msg|compacted)"/.test(start) || start.includes("token_count");
}

// No turn uses a billion tokens and no session a thousand times that. A
// larger figure is a damaged line, and one of them would otherwise be the
// whole total.
const MAX_TURN_TOKENS = 1e9;
const MAX_SESSION_TOKENS = 1e12;

function beyond(counters, limit) {
  return Object.values(counters ?? {}).some((count) => Number(count) > limit);
}

// A per-profile memory cache avoids disk lookups while the collector is
// running. Keep the wider BurnBoard scan separate from the normal week.
const fileCaches = new Map();
const readOnce = sharedFileReader();
const savedMonthly = new WeakSet();
// Weekly results that are also in the disk cache. One that is only in memory
// is parsed again in full by every process that starts without it.
const onDisk = new WeakSet();
let lastScanFiles = 0;
let lastScanHits = 0;
let lastScanMisses = 0;

// Test hook: cache occupancy plus hit/miss counters for the most recent scan.
export function _cacheStats() {
  return { files: lastScanFiles, hits: lastScanHits, misses: lastScanMisses };
}

// Cheap pre-filter before JSON.parse; JSON allows whitespace around the
// colon, so a bare '"type":"token_count"' substring match misses pretty
// printed variants such as '"type": "token_count"'.
const TOKEN_EVENT_PATTERN =
  /"type"\s*:\s*"(?:session_meta|token_count|turn_context)"/;

// Older rollout files may not expose relationship metadata. Keep a
// conservative fallback for those files, but prefer session_meta's explicit
// fork/resume fields whenever they are available.
const INHERITED_COUNTER_RATIO = 3;

// Session subfolders can be symlinks; resolve realpath so symlink cycles never
// loop forever, and report unreadable directories instead of aborting the scan.
async function* jsonlFiles(directory, onError, seen = new Set(), device) {
  let entries;
  try {
    if (device !== undefined) {
      const info = await lstat(directory);
      if (!info.isDirectory() || info.dev !== device) return;
    }
    const real = await realpath(directory);
    if (device !== undefined && real !== directory) return;
    if (seen.has(real)) return;
    seen.add(real);
    entries = await opendir(directory);
  } catch (error) {
    if (error?.code !== "ENOENT") onError?.(error);
    return;
  }

  for await (const entry of entries) {
    const path = join(directory, entry.name);
    if (device !== undefined && entry.isSymbolicLink()) continue;
    const isRolloutName = /\.jsonl(?:\.zst)?$/.test(entry.name);
    const linkedFolder =
      entry.isSymbolicLink() &&
      !isRolloutName &&
      (await stat(path).catch(() => null))?.isDirectory();
    if (entry.isDirectory() || linkedFolder) {
      yield* jsonlFiles(path, onError, seen, device);
    } else if ((entry.isFile() || entry.isSymbolicLink()) && isRolloutName) {
      yield path;
    }
  }
}

function finiteTokenCount(value) {
  if (value == null) return null;
  const count = Number(value);
  if (!Number.isFinite(count) || count < 0) return null;
  return Math.floor(count);
}

function epochToMs(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return null;
  // Codex writes resets_at in seconds; tolerate millisecond input too.
  return Math.round(number < 10_000_000_000 ? number * 1000 : number);
}

function normalizedRateLimitWindow(value) {
  const windowMinutes = Number(value?.window_minutes);
  const resetsAtMs = epochToMs(value?.resets_at);
  if (!Number.isFinite(windowMinutes) || windowMinutes <= 0 || !resetsAtMs) {
    return null;
  }
  return { windowSeconds: Math.round(windowMinutes * 60), resetsAtMs };
}

function rateLimitWindow(payload) {
  // Codex has emitted the weekly quota as either primary or secondary across
  // versions. This estimator is explicitly weekly, so choose the 10,080-minute
  // candidate instead of assuming a fixed slot or accidentally aligning to a
  // shorter session window.
  return [
    payload?.rate_limits?.primary,
    payload?.rate_limits?.secondary,
  ]
    .map(normalizedRateLimitWindow)
    .find((window) => window?.windowSeconds === WEEK_SECONDS) || null;
}

// Compression changes the filename, never the session or its deduplication key.
function sessionName(path) {
  return basename(path).replace(/\.jsonl(?:\.zst)?$/, "");
}

function rolloutIdForPath(path) {
  const fileId = sessionName(path);
  return (
    fileId.match(
      /([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i,
    )?.[1] || fileId
  );
}

// Streams a JSONL file line by line while never holding more than one
// bounded line in memory. Lines longer than MAX_LINE_LENGTH are dropped as
// they stream past and reported once each, by their start, through
// onOversizedLine.
async function* boundedJsonlLines(path, onOversizedLine, start, size) {
  if (size === 0) return;
  const compressed = path.endsWith(".zst");
  if (compressed && !zlib.createZstdDecompress) throw Error("Zstandard unavailable");
  let decoded = 0;
  const source = createReadStream(path, { start, end: size - 1, highWaterMark: 256 * 1024 });
  const input = compressed ? source.compose(zlib.createZstdDecompress({ chunkSize: 256 * 1024 })) : source;
  input.setEncoding("utf8");
  let tail = "";
  // The start of a line that already blew the limit, until its end passes.
  let dropped = null;
  try {
    for await (const chunk of input) {
      // A tiny corrupt archive must not monopolize the local reader indefinitely.
      if (compressed && (decoded += Buffer.byteLength(chunk)) > 2 ** 31)
        throw Error("Rollout exceeds 2 GiB");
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
    source.destroy();
  }
  if (dropped !== null) {
    onOversizedLine(dropped);
  } else if (tail) {
    yield tail.endsWith("\r") ? tail.slice(0, -1) : tail;
  }
}

async function readTokenCountRecords(path, size, previous) {
  // A suffix can start halfway through a model's turn. Copy the arrays so
  // an interrupted read cannot mutate the last committed checkpoint.
  const prefix = previous?.result;
  const records = prefix?.records.slice() ?? [];
  const rolloutId = rolloutIdForPath(path);
  let model = prefix?.model ?? "Codex";
  let inheritedCounter = prefix?.inheritedCounter ?? null;
  let parentRolloutId = prefix?.parentRolloutId ?? null;
  // Lines dropped for their length that may have carried usage, and events
  // dropped for an impossible count.
  let lostRecords = prefix?.lostRecords ?? 0;
  const quotaReadings = prefix?.quotaReadings.slice() ?? [];

  for await (const line of boundedJsonlLines(path, (start) => {
    if (mayCarryUsage(start)) lostRecords += 1;
  }, previous?.size ?? 0, size)) {
    if (!TOKEN_EVENT_PATTERN.test(line)) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }

    if (event.type === "session_meta") {
      const metadata = event.payload;
      // A forked rollout can embed the parent's session_meta after its own.
      // Only the metadata whose id belongs to this file describes whether
      // this file inherited a counter.
      if (
        inheritedCounter !== null ||
        typeof metadata?.id !== "string" ||
        metadata.id !== rolloutId
      ) {
        continue;
      }
      const sessionId =
        typeof metadata?.session_id === "string"
          ? metadata.session_id
          : null;
      parentRolloutId =
        (typeof metadata?.forked_from_id === "string" &&
          metadata.forked_from_id) ||
        (typeof metadata?.parent_thread_id === "string" &&
          metadata.parent_thread_id) ||
        (sessionId && rolloutId !== sessionId ? sessionId : null);
      inheritedCounter = Boolean(parentRolloutId);
      continue;
    }
    if (
      event.type === "turn_context" &&
      typeof event.payload?.model === "string" &&
      event.payload.model.length <= 80
    ) {
      model = event.payload.model;
      continue;
    }
    if (event.payload?.type !== "token_count") continue;

    const timestamp = new Date(event.timestamp).getTime();
    // Some quota-only events have no token counters. Keep all valid quota
    // readings without comparing against wall-clock Date.now() so cached files
    // stay deterministic across synthetic clocks and minor clock skew.
    const limits = event.payload.rate_limits;
    if (event.type === "event_msg" && limits && (limits.limit_id == null || limits.limit_id === "codex") &&
        Number.isFinite(timestamp)) {
      const windows = [limits.primary, limits.secondary].flatMap((entry) => {
        const window = normalizedRateLimitWindow(entry);
        const used = entry?.used_percent;
        if (!window || !Number.isFinite(used) || used < 0 || used > 100 ||
            window.windowSeconds > 31 * 86400 || window.resetsAtMs <= timestamp ||
            window.resetsAtMs > timestamp + window.windowSeconds * 1000 + 300000) return [];
        return [{ ...window, usedPercent: used }];
      });
      const rawBalance = limits.credits?.balance;
      const balanceNum = rawBalance === null || rawBalance === undefined || rawBalance === "" ? NaN : Number(rawBalance);
      const credits = limits.credits && typeof limits.credits === "object" && Number.isFinite(balanceNum)
        ? {
            balance: balanceNum,
            has_credits: Boolean(limits.credits.has_credits),
            unlimited: Boolean(limits.credits.unlimited),
          }
        : null;
      const planType = typeof limits.plan_type === "string" && limits.plan_type.trim() ? limits.plan_type.trim() : null;
      if (windows.length) {
        const reading = { timestamp, windows, credits, planType };
        const previous = quotaReadings.at(-1);
        if (previous && previous.timestamp === timestamp) {
          quotaReadings[quotaReadings.length - 1] = reading;
        } else {
          quotaReadings.push(reading);
        }
      }
    }
    // Left out, the running total simply continues from the event before.
    if (beyond(event.payload.info?.total_token_usage, MAX_SESSION_TOKENS) ||
        beyond(event.payload.info?.last_token_usage, MAX_TURN_TOKENS)) {
      lostRecords += 1;
      continue;
    }
    const totalTokens = finiteTokenCount(
      event.payload?.info?.total_token_usage?.total_tokens,
    );
    const lastTokens = finiteTokenCount(
      event.payload?.info?.last_token_usage?.total_tokens,
    );
    if (!Number.isFinite(timestamp) || totalTokens === null) continue;
    records.push({
      sessionId: sessionName(path),
      rolloutId,
      parentRolloutId,
      timestamp,
      totalTokens,
      lastTokens,
      inputTokens: finiteTokenCount(
        event.payload?.info?.total_token_usage?.input_tokens,
      ),
      inputLastTokens: finiteTokenCount(
        event.payload?.info?.last_token_usage?.input_tokens,
      ),
      cachedTokens: finiteTokenCount(
        event.payload?.info?.total_token_usage?.cached_input_tokens,
      ),
      cachedLastTokens: finiteTokenCount(
        event.payload?.info?.last_token_usage?.cached_input_tokens,
      ),
      cacheWriteLastTokens: finiteTokenCount(
        event.payload?.info?.last_token_usage?.cache_write_input_tokens,
      ),
      cacheWriteTokens: finiteTokenCount(
        event.payload?.info?.total_token_usage?.cache_write_input_tokens,
      ),
      outputTokens: finiteTokenCount(
        event.payload?.info?.total_token_usage?.output_tokens,
      ),
      outputLastTokens: finiteTokenCount(
        event.payload?.info?.last_token_usage?.output_tokens,
      ),
      reasoningOutputTokens: finiteTokenCount(
        event.payload?.info?.total_token_usage?.reasoning_output_tokens,
      ),
      reasoningOutputLastTokens: finiteTokenCount(
        event.payload?.info?.last_token_usage?.reasoning_output_tokens,
      ),
      inheritedCounter,
      rateLimitWindow: rateLimitWindow(event.payload),
      model,
    });
  }
  return { rolloutId, parentRolloutId, inheritedCounter, model, records, lostRecords, quotaReadings };
}

function cumulativeStateKey(record) {
  const total = finiteTokenCount(record?.totalTokens);
  if (total === null) return null;
  return JSON.stringify([
    total,
    finiteTokenCount(record.inputTokens),
    finiteTokenCount(record.cachedTokens),
    finiteTokenCount(record.cacheWriteTokens),
    finiteTokenCount(record.outputTokens),
    finiteTokenCount(record.reasoningOutputTokens),
  ]);
}

function removeAncestorReplayRecords(records) {
  const recordsByRollout = new Map();
  const parentByRollout = new Map();

  for (const record of records) {
    const rolloutId = record?.rolloutId || record?.sessionId;
    if (!rolloutId) continue;
    if (record.parentRolloutId) {
      parentByRollout.set(rolloutId, record.parentRolloutId);
    }
    const rolloutRecords = recordsByRollout.get(rolloutId) || [];
    rolloutRecords.push(record);
    recordsByRollout.set(rolloutId, rolloutRecords);
  }

  const longestAncestorPrefix = (childRecords, ancestorRecords) => {
    if (!childRecords.length || !ancestorRecords.length) return 0;
    const childKeys = childRecords.map(cumulativeStateKey);
    const ancestorKeys = ancestorRecords.map(cumulativeStateKey);
    const positions = new Map();
    for (let index = 0; index < ancestorKeys.length; index += 1) {
      const key = ancestorKeys[index];
      if (!key) continue;
      const matches = positions.get(key) || [];
      matches.push(index);
      positions.set(key, matches);
    }
    let longest = 0;
    for (const start of positions.get(childKeys[0]) || []) {
      let length = 0;
      while (
        length < childKeys.length &&
        start + length < ancestorKeys.length &&
        childKeys[length] === ancestorKeys[start + length]
      ) {
        length += 1;
      }
      longest = Math.max(longest, length);
    }
    return longest;
  };

  const replayedRecords = new Set();
  const recordOverrides = new Map();
  const markReplayPrefix = (rolloutRecords, replayLength) => {
    if (replayLength <= 0) return;
    for (const record of rolloutRecords.slice(0, replayLength - 1)) {
      replayedRecords.add(record);
    }
    const baseline = rolloutRecords[replayLength - 1];
    recordOverrides.set(baseline, {
      ...baseline,
      replayedAncestorBaseline: true,
    });
  };

  for (const [rolloutId, childRecords] of recordsByRollout) {
    const visited = new Set([rolloutId]);
    let ancestorId = parentByRollout.get(rolloutId);
    while (ancestorId && !visited.has(ancestorId)) {
      const ancestorRecords = recordsByRollout.get(ancestorId);
      if (ancestorRecords?.length) {
        const replayLength = longestAncestorPrefix(
          childRecords,
          ancestorRecords,
        );
        if (replayLength > 0) {
          markReplayPrefix(childRecords, replayLength);
          break;
        }
      }
      visited.add(ancestorId);
      ancestorId = parentByRollout.get(ancestorId);
    }
  }

  // An ancestor file may have been deleted while two or more children still
  // contain the same inherited prefix. Keep one copy of that shared history,
  // and turn the other copies' final matching state into delta baselines.
  const missingParentGroups = new Map();
  for (const [rolloutId, parentRolloutId] of parentByRollout) {
    if (recordsByRollout.has(parentRolloutId)) continue;
    const siblings = missingParentGroups.get(parentRolloutId) || [];
    siblings.push(recordsByRollout.get(rolloutId) || []);
    missingParentGroups.set(parentRolloutId, siblings);
  }
  for (const siblings of missingParentGroups.values()) {
    if (siblings.length < 2 || siblings.some((records) => !records.length)) {
      continue;
    }
    const siblingKeys = siblings.map((rolloutRecords) =>
      rolloutRecords.map(cumulativeStateKey),
    );
    const maxPrefix = Math.min(...siblingKeys.map((keys) => keys.length));
    let sharedLength = 0;
    while (
      sharedLength < maxPrefix &&
      siblingKeys[0][sharedLength] &&
      siblingKeys.every(
        (keys) => keys[sharedLength] === siblingKeys[0][sharedLength],
      )
    ) {
      sharedLength += 1;
    }
    if (sharedLength === 0) continue;

    const ownerFirstRecord = siblings[0][0];
    recordOverrides.set(ownerFirstRecord, {
      ...ownerFirstRecord,
      countSharedReplayBaseline: true,
    });
    for (const siblingRecords of siblings.slice(1)) {
      markReplayPrefix(siblingRecords, sharedLength);
    }
  }

  return records
    .filter((record) => !replayedRecords.has(record))
    .map((record) => recordOverrides.get(record) || record);
}

// Audit only turns that also contributed to the primary total. Share replay
// filtering, but never synthesize missing last-turn values from the primary.
export function recordTurnCheck(check, increment, last, reset) {
  check ??= { base: 0, turns: 0, compared: 0, missing: 0, different: 0, resets: 0 };
  if (reset) check.resets++;
  if (!Number.isSafeInteger(last) || last < 0 || !Number.isSafeInteger(check.turns + last)) {
    check.missing++;
  } else {
    check.base += increment;
    check.turns += last;
    check.compared++;
    if (increment !== last) check.different++;
  }
  return check;
}

export function summarizeTokenCountRecords(
  records,
  sinceMs,
  untilMs = Number.POSITIVE_INFINITY,
  onDelta = null,
) {
  const sessions = new Map();
  for (const record of removeAncestorReplayRecords(records)) {
    if (!record || !Number.isFinite(record.timestamp)) continue;
    const session = sessions.get(record.sessionId) || [];
    session.push(record);
    sessions.set(record.sessionId, session);
  }

  const modelTotals = new Map();
  const countedSessions = new Set();
  let totalTokens = 0;
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let outputTokens = 0;
  let reasoningOutputTokens = 0;
  let inputOutputComplete = true;
  let cachedInputComplete = true;
  let reasoningOutputComplete = true;

  for (const [sessionId, sessionRecords] of sessions) {
    sessionRecords.sort((left, right) => left.timestamp - right.timestamp);
    let previousTotal = null;
    let previousInput = null;
    let previousCached = null;
    let previousWrite = null;
    let previousOutput = null;
    let previousReasoningOutput = null;
    for (const record of sessionRecords) {
      if (record.timestamp > untilMs) break;
      const currentTotal = finiteTokenCount(record.totalTokens);
      if (currentTotal === null) continue;
      const lastTokens = finiteTokenCount(record.lastTokens);

      const reset = previousTotal !== null && currentTotal < previousTotal;
      let increment;
      let inheritedCounter = false;
      if (previousTotal === null) {
        // First event of a file: a resume/fork rollout inherits the parent
        // session's cumulative counter, so counting the full total would
        // double-count usage already attributed to the parent file. Only
        // the last turn is new in that case; a fresh file (total within
        // 3x of last, or no last to compare against) is counted in full.
        inheritedCounter =
          record.countSharedReplayBaseline !== true &&
          (record.inheritedCounter === true ||
            (record.inheritedCounter !== false &&
              lastTokens !== null &&
              currentTotal > lastTokens * INHERITED_COUNTER_RATIO));
        increment =
          inheritedCounter ? (lastTokens ?? currentTotal) : currentTotal;
      } else {
        // Counter deltas are the source of truth: last_token_usage only
        // covers a single turn, so preferring it undercounts whenever an
        // event is lost between two observed ones. When the counter regresses,
        // the new cumulative epoch is the only complete baseline available.
        const delta = currentTotal - previousTotal;
        increment =
          delta > 0
            ? delta
            : delta < 0
              ? currentTotal
              : 0;
      }
      previousTotal = currentTotal;

      const componentIncrement = (currentValue, previousValue, lastValue) => {
        const current = finiteTokenCount(currentValue);
        if (current === null) {
          return { increment: 0, previous: previousValue };
        }
        const last = finiteTokenCount(lastValue);
        if (previousValue === null) {
          return {
            increment: inheritedCounter ? (last ?? 0) : current,
            previous: current,
          };
        }
        const delta = current - previousValue;
        return {
          increment: delta > 0 ? delta : delta < 0 ? current : 0,
          previous: current,
        };
      };

      const inputCounter = componentIncrement(
        record.inputTokens,
        previousInput,
        record.inputLastTokens,
      );
      previousInput = inputCounter.previous;
      const cachedCounter = componentIncrement(
        record.cachedTokens,
        previousCached,
        record.cachedLastTokens,
      );
      previousCached = cachedCounter.previous;
      const writeCounter = componentIncrement(record.cacheWriteTokens, previousWrite, record.cacheWriteLastTokens);
      previousWrite = writeCounter.previous;
      const outputCounter = componentIncrement(
        record.outputTokens,
        previousOutput,
        record.outputLastTokens,
      );
      previousOutput = outputCounter.previous;
      const reasoningCounter = componentIncrement(
        record.reasoningOutputTokens,
        previousReasoningOutput,
        record.reasoningOutputLastTokens,
      );
      previousReasoningOutput = reasoningCounter.previous;

      if (record.replayedAncestorBaseline === true) continue;
      if (record.timestamp < sinceMs) continue;
      if (
        increment <= 0 &&
        inputCounter.increment <= 0 &&
        cachedCounter.increment <= 0 &&
        outputCounter.increment <= 0 &&
        reasoningCounter.increment <= 0
      ) {
        continue;
      }

      const hasInput = finiteTokenCount(record.inputTokens) !== null;
      const hasOutput = finiteTokenCount(record.outputTokens) !== null;
      const hasCachedInput = finiteTokenCount(record.cachedTokens) !== null;
      const hasReasoningOutput =
        finiteTokenCount(record.reasoningOutputTokens) !== null;
      inputOutputComplete = inputOutputComplete && hasInput && hasOutput;
      cachedInputComplete = cachedInputComplete && hasCachedInput;
      reasoningOutputComplete =
        reasoningOutputComplete && hasReasoningOutput;

      totalTokens += increment;
      inputTokens += inputCounter.increment;
      cachedInputTokens += cachedCounter.increment;
      outputTokens += outputCounter.increment;
      reasoningOutputTokens += reasoningCounter.increment;
      countedSessions.add(sessionId);
      const model = record.model || "Codex";
      if (onDelta && increment > 0) {
        onDelta(sessionId, record.timestamp, model, increment, hasCachedInput ? cachedCounter.increment : null,
          hasOutput ? outputCounter.increment : null, writeCounter.increment, hasReasoningOutput ? reasoningCounter.increment : null, lastTokens, reset);
      }
      const entry = modelTotals.get(model) || {
        totalTokens: 0,
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        reasoningOutputTokens: 0,
        inputOutputComplete: true,
        cachedInputComplete: true,
        reasoningOutputComplete: true,
      };
      entry.totalTokens += increment;
      entry.inputTokens += inputCounter.increment;
      entry.cachedInputTokens += cachedCounter.increment;
      entry.outputTokens += outputCounter.increment;
      entry.reasoningOutputTokens += reasoningCounter.increment;
      entry.inputOutputComplete =
        entry.inputOutputComplete && hasInput && hasOutput;
      entry.cachedInputComplete =
        entry.cachedInputComplete && hasCachedInput;
      entry.reasoningOutputComplete =
        entry.reasoningOutputComplete && hasReasoningOutput;
      modelTotals.set(model, entry);
    }
  }

  const hasInputOutput =
    inputOutputComplete && inputTokens + outputTokens === totalTokens;
  const hasCachedInput =
    hasInputOutput &&
    cachedInputComplete &&
    cachedInputTokens <= inputTokens;
  const hasReasoningOutput =
    hasInputOutput &&
    reasoningOutputComplete &&
    reasoningOutputTokens <= outputTokens;
  return {
    totalTokens,
    ...(hasInputOutput ? { inputTokens, outputTokens } : {}),
    ...(hasCachedInput ? { cachedInputTokens } : {}),
    ...(hasReasoningOutput ? { reasoningOutputTokens } : {}),
    sessionCount: countedSessions.size,
    models: Array.from(modelTotals, ([label, entry]) => {
      const modelHasInputOutput =
        entry.inputOutputComplete &&
        entry.inputTokens + entry.outputTokens === entry.totalTokens;
      const modelHasCachedInput =
        modelHasInputOutput &&
        entry.cachedInputComplete &&
        entry.cachedInputTokens <= entry.inputTokens;
      const modelHasReasoningOutput =
        modelHasInputOutput &&
        entry.reasoningOutputComplete &&
        entry.reasoningOutputTokens <= entry.outputTokens;
      return {
        id: `codex-log-${label.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
        label,
        estimatedTokens: entry.totalTokens,
        ...(modelHasInputOutput
          ? {
              inputTokens: entry.inputTokens,
              outputTokens: entry.outputTokens,
            }
          : {}),
        ...(modelHasCachedInput
          ? { cachedInputTokens: entry.cachedInputTokens }
          : {}),
        ...(modelHasReasoningOutput
          ? { reasoningOutputTokens: entry.reasoningOutputTokens }
          : {}),
        countedInTotal: true,
      };
    }).sort((left, right) => right.estimatedTokens - left.estimatedTokens),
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
    outputTokens: summary.outputTokens,
    reasoningOutputTokens: summary.reasoningOutputTokens,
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

export async function estimateCodexSessionLogTokenEstimates(
  env = process.env,
  now = Date.now(),
  quota = null,
  league = null,
  // Filled with unsavedBytes: the size of the logs read whose result is in
  // memory only, which a new process would have to parse again. A scan given
  // stopAbove ends without a result once it passes that much, and sets stopped.
  report = null,
) {
  const skipEstimates = /^(?:0|false|off|no)$/i.test((env.USAGE_HUB_CODEX_LOG_ESTIMATE || "").trim());
  if (!quota && skipEstimates) return [];
  // The collector's weekly scan runs in a process of its own. A quota reading
  // found on the way, and the sessions another profile has already counted,
  // pass between the two as the scan goes.
  if (!league && scansRunOutside()) {
    const here = async () => {
      const seen = {};
      return { estimates: await scanProfile(env, now, quota, league, skipEstimates, seen), ...seen };
    };
    const claim = env[claimCodexRollouts];
    const result = await scanOutside("codex", env, {
      now,
      quota: quota && { preview: Boolean(quota.onReading) },
      discovered: Boolean(env[discoveredCodex]),
      claims: Boolean(claim),
    }, {
      here,
      events: {
        reading: (reading) => quota?.onReading?.(reading),
        async claim(ids) {
          const paths = new Map(ids.map((id) => [id, true]));
          await claim(paths);
          return [...paths.keys()];
        },
      },
    });
    if (quota && result.latest) quota.latest = result.latest;
    return result.estimates;
  }
  return scanProfile(env, now, quota, league, skipEstimates, report);
}

async function scanProfile(env, now, quota, league, skipEstimates, report) {
  const fallbackSinceMs = league?.since ?? now - WEEK_SECONDS * 1000;
  const codexHome = env.CODEX_HOME?.trim() || join(env.HOME || homedir(), ".codex");
  const records = [];
  const pathsByRollout = new Map();
  const statByPath = new Map();
  const recentPaths = [];
  let coverageIncomplete = false;
  let lostRecordCount = 0;

  // Reports may reuse a quota parse, never the reverse. Older report
  // entries have no quota data and expire independently of the weekly scan.
  const weekly = league && fileCaches.get(codexHome);
  const cacheKey = league ? `${codexHome}\0league` : codexHome;
  const fileCache = fileCaches.get(cacheKey) ?? new Map();
  fileCaches.set(cacheKey, fileCache);
  if (league) keepLeagueCacheWhileUsed(fileCaches, cacheKey);

  // Archiving a thread moves its rollout; the usage in it was still used.
  // Prefer the newest copy of a moved rollout, active on a tie.
  const markUnreadableDir = () => {
    coverageIncomplete = true;
  };
  const seenDirs = new Set();
  // Only explicitly configured roots can opt into following linked logs.
  let device;
  if (env[discoveredCodex]) {
    const root = await lstat(codexHome).catch(() => null);
    if (!root?.isDirectory() || await realpath(codexHome).catch(() => null) !== codexHome) return [];
    device = root.dev;
  }
  for (const folder of ["sessions", "archived_sessions"]) for await (const path of jsonlFiles(join(codexHome, folder), markUnreadableDir, seenDirs, device)) {
    try {
      const metadata = await rolloutMetadata(path);
      if (!metadata) continue;
      const id = rolloutIdForPath(path);
      const existing = pathsByRollout.get(id);
      if (existing) {
        const previous = statByPath.get(existing).mtimeMs;
        if (previous > metadata.mtimeMs || (previous === metadata.mtimeMs &&
            (!existing.endsWith(".zst") || path.endsWith(".zst")))) continue;
      }
      pathsByRollout.set(id, path);
      statByPath.set(path, metadata);
      if (metadata.mtimeMs >= fallbackSinceMs) recentPaths.push(path);
    } catch (error) {
      coverageIncomplete = true;
      if (error?.code !== "ENOENT") {
        console.warn(
          `Skipping unreadable Codex session log: ${basename(path)}`,
        );
      }
    }
  }

  if (!league && env[claimCodexRollouts]) await env[claimCodexRollouts](pathsByRollout);

  // Recent fork files can replay an ancestor's token history with rewritten
  // timestamps. Load referenced ancestors even when their file mtime is older
  // than the reporting window so those states can be removed before daily or
  // weekly aggregation.
  lastScanHits = 0;
  lastScanMisses = 0;
  const pendingPaths = recentPaths.filter(path => pathsByRollout.get(rolloutIdForPath(path)) === path);
  // pop() visits the newest file first. The original full scan still owns
  // token totals, fork accounting and the final quota, including archives.
  if (quota?.onReading) pendingPaths.sort((a, b) => statByPath.get(a).mtimeMs - statByPath.get(b).mtimeMs);
  // An unchanged warm scan needs neither a directory listing nor hashes
  // for the profiles it already holds in memory.
  const disk = skipEstimates ? null : codexLogCache(env, codexHome, pathsByRollout, { readOnly: !!league });
  const month = league ? codexLogCache(env, codexHome, pathsByRollout, {
    month: true, readOnly: !league.dashboardMonth,
  }) : null;
  const board = league?.retainedBoard === true && !league.dashboardMonth && !quota && !skipEstimates
    ? await boardCodexLogCache(env, codexHome, pathsByRollout) : null;
  const monthKeys = new Set();
  let prune = !fileCache.size;
  let unsavedBytes = 0;
  const readRollouts = new Set();
  const visitedPaths = new Set();
  while (pendingPaths.length) {
    const path = pendingPaths.pop();
    const rolloutId = rolloutIdForPath(path);
    if (readRollouts.has(rolloutId)) continue;
    readRollouts.add(rolloutId);
    try {
      const metadata = statByPath.get(path);
      const name = sessionName(path);
      const recent = weekly && weekly.get(path);
      let cached = unchanged(recent, metadata) ? recent : fileCache.get(path);
      // Counts-only caches never resume an active log. If an archive becomes
      // active again, recover the model name and quota events from the source.
      const older = month && metadata.mtimeMs < now - WEEK_SECONDS * 1000;
      if (!cached && older && board) cached = await board.load(name, rolloutId);
      if (!cached) {
        cached = await disk?.load(name, rolloutId);
        if (cached) onDisk.add(cached);
      }
      if (!cached && older) {
        cached = await month.load(name, rolloutId);
        if (cached) {
          cached.reportOnly = true;
          savedMonthly.add(cached);
        }
      }
      let result;
      if (unchanged(cached, metadata)) {
        lastScanHits += 1;
        result = cached.result;
      } else {
        lastScanMisses += 1;
        // A report may start while the dashboard is still reading the very
        // same file. Only the parser is shared, not history or window logic.
        const readKey = older ? path + "\0counts" : path;
        const parsed = await readOnce(readKey, metadata, async () => {
          const canUseCounts = older || !cached?.reportOnly;
          const prefix = canUseCounts && await canResume(path, metadata, cached) ? cached : null;
          const result = await readTokenCountRecords(path, metadata.size, prefix);
          const entry = await checkpoint(path, metadata, result);
          // Appends based on a month entry inherit its reduced model and
          // missing quota history, even if this was a read-only Board scan.
          if (entry && prefix?.reportOnly) entry.reportOnly = true;
          return { result, entry };
        });
        result = parsed.result;
        cached = parsed.entry;
        if (cached && !league && await disk?.save(name, cached)) onDisk.add(cached);
      }
      if (cached) {
        fileCache.set(path, cached);
        if (!onDisk.has(cached)) unsavedBytes += metadata.size;
        if (unsavedBytes > report?.stopAbove) {
          report.unsavedBytes = unsavedBytes;
          report.stopped = true;
          return [];
        }
        if (older && board) await board.save(name, cached);
        if (older && league.dashboardMonth) {
          monthKeys.add(name);
          if (!savedMonthly.has(cached)) {
            await month.save(name, cached);
            savedMonthly.add(cached);
          }
        }
      } else {
        // The source changed during the read. Do not checkpoint this version.
        fileCache.delete(path);
      }
      visitedPaths.add(path);
      if (quota && result.quotaReadings?.length) {
        let best = null;
        for (let index = result.quotaReadings.length - 1; index >= 0; index -= 1) {
          const candidate = result.quotaReadings[index];
          if (candidate.timestamp <= now && (!best || candidate.timestamp > best.timestamp)) {
            best = candidate;
          }
        }
        if (best && (!quota.latest || best.timestamp > quota.latest.timestamp)) {
          quota.latest = best;
          if (best.timestamp >= now - 10 * 60_000) quota.onReading?.(best);
        }
      }
      for (const record of result.records) records.push(record);
      lostRecordCount += result.lostRecords;
      if (
        result.parentRolloutId &&
        !readRollouts.has(result.parentRolloutId) &&
        pathsByRollout.has(result.parentRolloutId)
      ) {
        pendingPaths.push(pathsByRollout.get(result.parentRolloutId));
      } else if (
        result.parentRolloutId &&
        !pathsByRollout.has(result.parentRolloutId)
      ) {
        coverageIncomplete = true;
      }
    } catch (error) {
      fileCache.delete(path);
      coverageIncomplete = true;
      if (error?.code !== "ENOENT") {
        console.warn(
          `Skipping unreadable Codex session log: ${basename(path)}`,
        );
      }
    }
  }

  // Drop cache entries for files this scan did not visit (aged out of the
  // window without a fork child referencing them, or deleted) so cache
  // memory stays bounded by the reporting window.
  for (const path of fileCache.keys()) {
    // A local month may follow a wider BurnBoard read. Retain those
    // existing entries until idle, while still excluding them from totals.
    if (!visitedPaths.has(path) && !(league && statByPath.has(path))) {
      prune = true;
      fileCache.delete(path);
    }
  }
  if (prune && !league && !coverageIncomplete) await disk?.prune([...visitedPaths].map(sessionName));
  if (league?.dashboardMonth && !coverageIncomplete) await month.prune(monthKeys);
  if (board && !coverageIncomplete) {
    // A narrower scan still sees older files during enumeration. Preserve
    // their checkpoints so switching back to all history stays incremental.
    const keep = [...pathsByRollout.values()].filter(path => statByPath.get(path).mtimeMs < now - WEEK_SECONDS * 1000);
    await board.prune(keep.map(sessionName));
  }
  lastScanFiles = fileCache.size;
  if (report) report.unsavedBytes = unsavedBytes;
  if (skipEstimates) return [];
  const firstRecordByRollout = new Map();
  for (const record of records) {
    const rolloutId = record.rolloutId || record.sessionId;
    if (!firstRecordByRollout.has(rolloutId)) {
      firstRecordByRollout.set(rolloutId, record);
    }
  }
  coverageIncomplete =
    coverageIncomplete ||
    Array.from(firstRecordByRollout.values()).some((record) => {
      const total = finiteTokenCount(record.totalTokens);
      const last = finiteTokenCount(record.lastTokens);
      return (
        record.inheritedCounter === null &&
        total !== null &&
        last !== null &&
        total > last * INHERITED_COUNTER_RATIO
      );
    });

  // Align the window with the subscription quota cycle: token_count events
  // embed the current weekly rate-limit window (the provider has used both
  // primary and secondary slots across versions), so the latest one pins the
  // subscription cycle. Reject an already-ended window, then fall back to
  // now-7d.
  let alignedWindow = null;
  for (const record of records) {
    if (
      record.rateLimitWindow &&
      (!alignedWindow || record.timestamp > alignedWindow.timestamp)
    ) {
      alignedWindow = { timestamp: record.timestamp, ...record.rateLimitWindow };
    }
  }
  // Without a current window the sum is over the past 7 days, and is named
  // so: clients label "weekly_cycle" as the subscription cycle.
  let sinceMs = fallbackSinceMs;
  let periodSeconds = WEEK_SECONDS;
  let periodId = "rolling_7d";
  if (alignedWindow) {
    const startMs = alignedWindow.resetsAtMs - alignedWindow.windowSeconds * 1000;
    if (startMs <= now && alignedWindow.resetsAtMs > now) {
      sinceMs = startMs;
      periodSeconds = alignedWindow.windowSeconds;
      periodId = "weekly_cycle";
    }
  }

  const coverageNote =
    [
      coverageIncomplete
        ? "Some logs or ancestor rollouts could not be fully read, so this is marked as approximate."
        : "",
      lostRecordCount > 0
        ? "Some log records were skipped, for a line over 4 MB or an impossible token count, so this is marked as approximate."
        : "",
    ]
      .filter(Boolean)
      .join(" ") || null;

  if (league) {
    summarizeTokenCountRecords(records, league.since, now, league.add);
    league.partial = Boolean(coverageNote);
    return [];
  }
  const todaySinceMs = localDayStartMs(now);
  const todaySeconds = Math.max(
    60,
    Math.round((now - todaySinceMs) / 1000),
  );
  const week = sessionLogEstimate(
    summarizeTokenCountRecords(records, sinceMs, now),
    sinceMs,
    periodSeconds,
    periodId,
    periodId === "weekly_cycle"
      ? "Counts only this machine's Codex session logs, accumulating token_count deltas over the subscription cycle window (aligned with the quota API's weekly window); total = input (incl. cached input) + output; usage from other devices is not included."
      : "Counts only this machine's Codex session logs, accumulating token_count deltas over the past 7 days, because the logs name no current subscription cycle; total = input (incl. cached input) + output; usage from other devices is not included.",
    coverageNote,
  );
  // Always include a true trailing 7-day layer alongside weekly_cycle so 7-day
  // API cost summaries never drop below today's spend right after a quota reset.
  const rolling7d =
    periodId === "weekly_cycle"
      ? sessionLogEstimate(
          summarizeTokenCountRecords(records, fallbackSinceMs, now),
          fallbackSinceMs,
          WEEK_SECONDS,
          "rolling_7d",
          "Counts only this machine's Codex session logs, accumulating token_count deltas over the past 7 days; total = input (incl. cached input) + output; usage from other devices is not included.",
          coverageNote,
        )
      : null;
  // Logs that hold this week's usage and nothing since midnight say that
  // nothing was used today: 0, which is not the same as no logs to read.
  const today = sessionLogEstimate(
    summarizeTokenCountRecords(records, todaySinceMs, now),
    todaySinceMs,
    todaySeconds,
    "today",
    "Counts only this machine's Codex token_count deltas since local midnight; total = input (incl. cached input) + output, where cached input and reasoning output are subsets of input and output and are not added twice; prompts and response bodies are never read or uploaded.",
    coverageNote,
    Boolean(week || rolling7d),
  );
  return [today, week, rolling7d].filter(Boolean);
}

export async function estimateCodexSessionLogTokens(
  env = process.env,
  now = Date.now(),
) {
  const estimates = await estimateCodexSessionLogTokenEstimates(env, now);
  if (!estimates.length) return null;
  return (
    estimates.find((estimate) => estimate.periodId === "weekly_cycle") ||
    estimates.find((estimate) => estimate.periodId !== "today") ||
    estimates[0] ||
    null
  );
}
