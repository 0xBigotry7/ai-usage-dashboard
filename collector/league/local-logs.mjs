import { createReadStream } from 'node:fs';
import { readdir, lstat, open, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { setImmediate } from 'node:timers/promises';

const MAX_LINE_LENGTH = 4 * 1024 * 1024;
const KEPT_START_LENGTH = 4096;

async function* boundedLines(path, onOversizedLine) {
  const input = createReadStream(path, { encoding: 'utf8', highWaterMark: 256 * 1024 });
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

function record(league, now, key, ms, model, counts, reasoning) {
  if (!Number.isSafeInteger(ms) || ms < 1e12 ||
      counts.some(n => !Number.isSafeInteger(n) || n < 0 || n > 1e9)) {
    league.partial = true;
    return;
  }
  const total = counts.reduce((a,b) => a+b, 0);
  if (!total || ms < league.since || ms > now) return;
  const [, cache, write, output] = counts;
  league.add(key, ms, typeof model === 'string' ? model : '', total, cache, output, write, reasoning);
}

export async function kimi(env, now, league) {
  const root = join(
    env.KIMI_CODE_HOME || join(env.HOME || homedir(), '.kimi-code'), 'sessions');
  const filterByMtime = league.since > 0 && Math.abs(now - Date.now()) < 86_400_000;
  let lineCount = 0;
  for await (const path of files(root, league, true)) {
    try {
      if (filterByMtime) {
        const info = await stat(path);
        if (info.mtimeMs < league.since - 86_400_000) continue;
      }
      for await (const line of boundedLines(path, (start) => {
        if (start.includes('"usage.record"')) league.partial = true;
      })) {
        if (++lineCount % 2000 === 0) await setImmediate();
        if (!line.includes('"usage.record"')) continue;
        try {
          const e = JSON.parse(line);
          if (e?.type !== 'usage.record') continue;
          const u = e.usage;
          if (!u || typeof u !== 'object' || !['inputOther','inputCacheRead','inputCacheCreation','output'].some(k => k in u))
            throw Error();
          record(league, now, relative(root,path).split('\\').join('/'), e.time, e.model,
            [u.inputOther ?? 0, u.inputCacheRead ?? 0, u.inputCacheCreation ?? 0, u.output ?? 0]);
        } catch { league.partial = true; }
      }
    } catch { league.partial = true; }
  }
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

export async function antigravity(env, now, league) {
  const root = join(env.HOME || homedir(), '.gemini', 'antigravity-cli', 'conversations');
  const filterByMtime = league.since > 0 && Math.abs(now - Date.now()) < 86_400_000;
  const seen = new Set();
  const decoder = new TextDecoder();
  for await (const path of files(root, league)) {
    let db;
    try {
      if (filterByMtime) {
        const info = await stat(path);
        const walInfo = await stat(`${path}-wal`).catch(() => null);
        const latestMtime = Math.max(info.mtimeMs, walInfo?.mtimeMs ?? 0);
        if (latestMtime < league.since - 86_400_000) continue;
      }
      db = await openConversation(path);
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON');
      const times = new Map(), indices = new Map();
      let count = 0;
      for (const {metadata} of db.prepare('SELECT metadata FROM steps WHERE step_type=15 AND metadata IS NOT NULL').iterate()) {
        if (++count % 200 === 0) await setImmediate();
        try {
          const step = fields(metadata), at = fields(step[1])[1];
          const id = responseID(fields(step[9])[11]), idx = fields(step[20])[3];
          if (id && at) times.set(id, at);
          if (Number.isInteger(idx) && at) indices.set(idx, at);
        } catch { league.partial = true; }
      }
      for (const {idx,data} of db.prepare('SELECT idx,data FROM gen_metadata WHERE data IS NOT NULL').iterate()) {
        if (++count % 200 === 0) await setImmediate();
        try {
          const chat = fields(fields(data)[1]);
          if (!chat[4]) continue;
          const u = fields(chat[4]), id = responseID(u[11]);
          if (id && seen.has(id)) continue;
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
              league.partial = true;
            }
          }
          const model = decoder.decode(chat[19]);
          record(league, now, id || path.split(/[\\/]/).pop() + '/' + idx, at*1000,
            model, [u[2] ?? 0, u[5] ?? 0, u[4] ?? 0, output], reasoning);
          if (id && at) seen.add(id);
        } catch { league.partial = true; }
      }
    } catch { league.partial = true; }
    finally { db?.close(); }
  }
}
