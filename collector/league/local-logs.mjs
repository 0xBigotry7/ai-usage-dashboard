import { createReadStream } from 'node:fs';
import { readdir, lstat, open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { setImmediate } from 'node:timers/promises';
import { reportModel } from './stats.mjs';
import { keepLeagueCacheWhileUsed } from '../shared.mjs';
import { canResume, checkpoint, digest, logCache, rolloutMetadata, sharedFileReader, unchanged } from '../log-cache.mjs';

const MAX_LINE_LENGTH = 4 * 1024 * 1024;
const KEPT_START_LENGTH = 4096;

async function* boundedLines(path, start, size, onOversizedLine) {
  if (!size) return;
  const input = createReadStream(path, { start, end: size - 1, encoding: 'utf8', highWaterMark: 256 * 1024 });
  let tail = '';
  let dropped = null;
  try {
    for await (const chunk of input) {
      const pieces = (tail + chunk).split('\n');
      tail = pieces.pop();
      for (const piece of pieces) {
        if (dropped !== null) {
          onOversizedLine(dropped);
          dropped = null;
        } else if (piece.length > MAX_LINE_LENGTH) {
          onOversizedLine(piece.slice(0, KEPT_START_LENGTH));
        } else {
          yield piece.endsWith('\r') ? piece.slice(0, -1) : piece;
        }
      }
      if (dropped !== null) {
        tail = '';
      } else if (tail.length > MAX_LINE_LENGTH) {
        dropped = tail.slice(0, KEPT_START_LENGTH);
        tail = '';
      }
    }
  } finally {
    input.destroy();
  }
  if (dropped !== null) onOversizedLine(dropped);
  else if (tail) yield tail;
}

async function* files(root, league, recursive = false, depth = 0) {
  try {
    // A linked folder is not followed, and the report says that something is missing.
    if ((await lstat(root)).isSymbolicLink()) {
      league.partial = true;
      return;
    }
    for (const entry of await readdir(root, { withFileTypes: true })) {
      const path = join(root, entry.name);
      if (entry.isSymbolicLink()) {
        if (recursive || entry.name.endsWith('.db')) league.partial = true;
        continue;
      }
      if (recursive && entry.isDirectory()) {
        if (depth < 12) yield* files(path, league, true, depth + 1);
        else league.partial = true;
      } else if (entry.isFile() && (recursive ? entry.name === 'wire.jsonl' : entry.name.endsWith('.db')))
        yield path;
    }
  } catch (error) {
    if (error.code !== 'ENOENT') league.partial = true;
  }
}

// Parse each file independently of the caller's moving time window. Reapply
// filters and cross-database deduplication on every read, even on cache hits.
const fileCaches = new Map();
const readOnce = sharedFileReader();
export function _clearLocalTokenLogCache() {
  fileCaches.clear();
}

function validCounters(ms, counts) {
  return Number.isSafeInteger(ms) && ms >= 1e12 && ms <= 8.64e15 &&
    Array.isArray(counts) && counts.length === 4 &&
    counts.every(n => Number.isSafeInteger(n) && n >= 0 && n <= 1e9);
}

function record(result, ms, model, counts, extra) {
  if (!validCounters(ms, counts)) {
    result.partial = true;
    return;
  }
  if (counts.some(Boolean)) result.records.push({ ms, model: typeof model === 'string' ? model : '', counts, ...extra });
}

// CLI labels can be product names rather than model IDs. Permit known
// display forms without widening the cache to arbitrary free-form text.
const productLabel = /^(?:Gemini \d+(?:\.\d+)? (?:Flash|Pro)(?: Lite)?|Claude (?:Sonnet|Opus|Haiku) \d+(?:\.\d+)?|Kimi K\d+(?:\.\d+)?(?: (?:Pro|Flash))?)(?: \((?:Thinking|High|Medium|Low)\))?$/i;
function safeModel(model) {
  return typeof model === 'string' && model.length <= 90 &&
    (!model || reportModel(model) !== 'other' || productLabel.test(model));
}

function safeResult(result, db) {
  return result?.partial === false && Array.isArray(result.records) && result.records.every(row => {
    if (!validCounters(row?.ms, row?.counts) || !row.counts.some(Boolean) || !safeModel(row.model)) return false;
    if (!db) return row.id == null && row.idx == null && row.utcKey == null && row.reasoning == null;
    if (row.reasoning != null && (!Number.isSafeInteger(row.reasoning) || row.reasoning < 0 || row.reasoning > row.counts[3]))
      return false;
    if (row.id == null) return Number.isSafeInteger(row.idx) && row.utcKey == null;
    return typeof row.id === 'string' && /^[a-f0-9]{64}$/.test(row.id) &&
      typeof row.utcKey === 'string' && /^[a-f0-9]{32}$/.test(row.utcKey);
  });
}

function replay(result, key, league, now, seen) {
  if (result.partial) league.partial = true;
  for (const { id, idx, utcKey, ms, model, counts, reasoning } of result.records) {
    if (id && seen.has(id)) continue;
    if (id) seen.add(id);
    if (ms < league.since || ms > now) continue;
    const [input, cache, write, output] = counts;
    const session = seen ? id || key + '/' + idx : key;
    league.add(session, ms, model, input + cache + write + output, cache, output, write, reasoning, undefined, undefined, utcKey);
  }
}

async function readKimi(path, info, prior) {
  const resume = await canResume(path, info, prior);
  const result = { records: resume ? prior.result.records.slice() : [], partial: false };
  let lineCount = 0;
  for await (const line of boundedLines(path, resume ? prior.size : 0, info.size, start => {
    if (start.includes('"usage.record"')) result.partial = true;
  })) {
    if (++lineCount % 2000 === 0) await setImmediate();
    if (!line.includes('"usage.record"')) continue;
    try {
      const e = JSON.parse(line);
      if (e?.type !== 'usage.record') continue;
      const u = e.usage;
      if (!u || typeof u !== 'object' || !['inputOther','inputCacheRead','inputCacheCreation','output'].some(k => k in u))
        throw Error();
      record(result, e.time, e.model,
        [u.inputOther ?? 0, u.inputCacheRead ?? 0, u.inputCacheCreation ?? 0, u.output ?? 0]);
    } catch { result.partial = true; }
  }
  return result;
}

// Read only the protobuf fields needed for counters and time attribution.
// Skip fixed-width fields and never interpret a truncated record as a count.
function fields(buf = new Uint8Array()) {
  if (!(buf instanceof Uint8Array)) throw Error();
  let pos = 0;
  function variable() {
    let n = 0;
    for (let j = 0; j < 10 && pos < buf.length; j++) {
      const byte = buf[pos++];
      n += (byte & 127) * 128 ** j;
      if (byte < 128) return n;
    }
    throw Error();
  }
  const result = {};
  while (pos < buf.length) {
    const tag = variable(), key = Math.floor(tag/8);
    if (!key || key > 536870911) throw Error();
    switch (tag % 8) {
      case 0: result[key] = variable(); break;
      case 1: pos += 8; break;
      case 2: {
        const size = variable();
        if (!Number.isSafeInteger(size) || size < 0 || size > buf.length - pos) throw Error();
        result[key] = buf.subarray(pos, pos + size);
        pos += size;
        break;
      }
      case 5: pos += 4; break;
      default: throw Error();
    }
    if (pos > buf.length) throw Error();
  }
  return result;
}
const responseID = v => v instanceof Uint8Array && v.length ? Buffer.from(v).toString('hex') : undefined;

async function openConversation(path) {
  const options = { readOnly: true, enableDoubleQuotedStringLiterals: false };
  try {
    return new DatabaseSync(pathToFileURL(path).href + '?mode=ro&immutable=1', options);
  } catch (error) {
    // Node 22.13 treats file: URIs as literal paths (SQLITE_CANTOPEN).
    // Only fall back for rollback-journal databases: opening a WAL database
    // without immutable=1 could create shared-memory files beside the log.
    if (error.errcode !== 14) throw error;
    const file = await open(path, 'r');
    try {
      const header = Buffer.alloc(20);
      const { bytesRead } = await file.read(header, 0, header.length, 0);
      if (bytesRead !== 20 || header[18] !== 1 || header[19] !== 1) throw error;
    } finally {
      await file.close();
    }
    return new DatabaseSync(path, options);
  }
}

async function readConversation(path) {
  const db = await openConversation(path);
  const decoder = new TextDecoder();
  const result = { partial: false, records: [] };
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON');
    const times = new Map(), indices = new Map(), seen = new Set();
    let count = 0;
    for (const {metadata} of db.prepare('SELECT metadata FROM steps WHERE step_type=15 AND metadata IS NOT NULL').iterate()) {
      if (++count % 200 === 0) await setImmediate();
      try {
        const step = fields(metadata), at = fields(step[1])[1];
        const id = responseID(fields(step[9])[11]), idx = fields(step[20])[3];
        if (id && at) times.set(id, at);
        if (Number.isInteger(idx) && at) indices.set(idx, at);
      } catch { result.partial = true; }
    }
    for (const {idx,data} of db.prepare('SELECT idx,data FROM gen_metadata WHERE data IS NOT NULL').iterate()) {
      if (++count % 200 === 0) await setImmediate();
      try {
        const chat = fields(fields(data)[1]);
        if (!chat[4]) continue;
        const u = fields(chat[4]), id = responseID(u[11]);
        if (id && seen.has(id)) continue;
        if (u[11] != null && !(u[11] instanceof Uint8Array)) result.partial = true;
        const at = fields(fields(chat[9])[4])[1] || times.get(id) || indices.get(idx);
        const output = u[3] || ((u[9] ?? 0) + (u[10] ?? 0));
        if (!u[2] && !u[5] && !u[4] && !output) continue;
        // Thinking is a subset of output. Only split it when all
        // available component counters agree with the inclusive total.
        let reasoning;
        if (u[9] != null) {
          if (Number.isSafeInteger(u[9]) && u[9] >= 0 && u[9] <= output &&
              (u[10] == null || (Number.isSafeInteger(u[10]) && u[10] >= 0 && u[9] + u[10] === output))) {
            reasoning = u[9];
          } else {
            result.partial = true;
          }
        }
        const model = decoder.decode(chat[19]);
        const ms = at * 1000;
        // Keep the pre-cache UTC history key while discarding the raw
        // response ID. Its separate digest deduplicates across databases.
        const identity = id ? {
          id: digest(id),
          utcKey: digest('antigravity/' + new Date(ms).toISOString().slice(0, 10) + '/' + id).slice(0, 32),
        } : { idx };
        record(result, ms, model, [u[2] ?? 0, u[5] ?? 0, u[4] ?? 0, output], { ...identity, reasoning });
        if (id && at) seen.add(id);
      } catch { result.partial = true; }
    }
    return result;
  } finally {
    db.close();
  }
}

// A WAL can change while the main SQLite file remains untouched. Re-read
// the database on either change; never checkpoint or write its sidecars.
async function metadata(path, db) {
  if (!db) return rolloutMetadata(path, lstat);
  const [info, wal] = await Promise.all([
    rolloutMetadata(path, lstat),
    rolloutMetadata(path + '-wal', lstat).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    }),
  ]);
  if (info && wal) {
    info.modified += '/' + [wal.identity, wal.size, wal.modified].join('/');
    info.mtimeMs = Math.max(info.mtimeMs, wal.mtimeMs);
    info.activeWal = wal.size > 0;
  }
  return info;
}

async function readFile(path, db, info, previous, disk, key) {
  // immutable=1 can only see checkpointed pages. Do not cache a snapshot
  // while the CLI may have newer generations waiting in its WAL.
  if (info.activeWal) return { result: await readConversation(path) };
  if (!previous) {
    const cached = await disk.load(key);
    if (safeResult(cached?.result, db)) {
      if (unchanged(cached, info)) return { entry: cached, saved: true };
      previous = cached;
    }
  }
  const result = db ? await readConversation(path) : await readKimi(path, info, previous);
  let entry;
  if (!result.partial) {
    if (!db) entry = await checkpoint(path, info, result);
    else if (unchanged(info, await metadata(path, true).catch(() => null))) entry = { ...info, result };
  }
  return entry ? { entry } : { result };
}

async function scanFiles(env, root, db, now, league, persist) {
  const namespace = db ? 'antigravity-v1' : 'kimi-v1';
  const scope = [namespace, resolve(root), env.USAGE_HUB_DATA_DIR || env.HOME || ''].join('\0');
  const board = scope + '\0board';
  const cacheKey = persist ? scope : board;
  const cache = fileCaches.get(cacheKey) ?? new Map();
  fileCaches.set(cacheKey, cache);
  if (!persist) keepLeagueCacheWhileUsed(fileCaches, cacheKey);
  if (fileCaches.size > 32) fileCaches.delete(fileCaches.keys().next().value);
  const disk = logCache(env, root, namespace, { readOnly: !persist });
  const filterByMtime = league.since > 0 && Math.abs(now - Date.now()) < 86_400_000;
  const seen = db ? new Set() : null;
  const visited = new Set();
  let prune = !cache.size;
  for await (const path of files(root, league, !db)) {
    const key = relative(root, path).split('\\').join('/');
    try {
      const info = await metadata(path, db);
      if (!info) throw Error();
      if (filterByMtime && info.mtimeMs < league.since - 86_400_000) {
        // A narrower board view may be followed by all history again.
        if (!persist) visited.add(key);
        continue;
      }
      let item = cache.get(key);
      if (!unchanged(item?.entry, info)) {
        const other = fileCaches.get(persist ? board : scope)?.get(key);
        item = unchanged(other?.entry, info) ? other : await readOnce(scope + '\0' + key, info,
          () => readFile(path, db, info, item?.entry ?? other?.entry, disk, key));
        if (item.entry) cache.set(key, item);
        else if (cache.delete(key)) prune = true;
      }
      if (item.entry) visited.add(key);
      if (persist && item.entry && !item.saved) {
        // Tried once. `kept` says whether another process will find it.
        item.kept = safeResult(item.entry.result, db) && await disk.save(key, item.entry);
        item.saved = true;
      }
      // Read, and in memory only: a new process parses this file again.
      if (persist && item.entry && item.kept === false) league.unsavedBytes = (league.unsavedBytes ?? 0) + info.size;
      // Asked to stop there: the rest is left to a process that stays.
      if (league.unsavedBytes > league.stopAbove) {
        league.stopped = true;
        return;
      }
      replay(item.entry?.result ?? item.result, key, league, now, seen);
    } catch { league.partial = true; }
  }
  if (league.partial) return;
  for (const key of cache.keys()) {
    if (!visited.has(key)) {
      cache.delete(key);
      prune = true;
    }
  }
  if (persist && prune) await disk.prune(visited);
}

export function kimi(env, now, league, { persist = false } = {}) {
  const root = join(env.KIMI_CODE_HOME || join(env.HOME || homedir(), '.kimi-code'), 'sessions');
  return scanFiles(env, root, false, now, league, persist);
}

export function antigravity(env, now, league, { persist = false } = {}) {
  const root = join(env.HOME || homedir(), '.gemini', 'antigravity-cli', 'conversations');
  return scanFiles(env, root, true, now, league, persist);
}
