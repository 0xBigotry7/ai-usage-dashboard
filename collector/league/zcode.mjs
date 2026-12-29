// ZCode v2 keeps completed requests in a local SQLite ledger. No session
// content, provider metadata, sign-in data or application process is needed.
import { lstat } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { openReadOnlyDb } from '../cli-log-parsers.mjs';
import { reportModel } from './stats.mjs';

const required = ['id', 'session_id', 'model_id', 'status', 'started_at', 'input_tokens', 'output_tokens'];
const maxTokens = 1e12;

async function ledger(home, league) {
  if (!home || !isAbsolute(home)) return;
  let path = resolve(home);
  for (const part of ['', '.zcode', 'cli', 'db', 'db.sqlite']) {
    path = join(path, part);
    const info = await lstat(path);
    if (part === 'db.sqlite' ? !info.isFile() : !info.isDirectory()) throw Error('Invalid ledger path');
  }
  // An immutable connection sees only checkpointed pages. Never replay a
  // journal or create WAL sidecars to make an in-progress update visible.
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const info = await lstat(path + suffix).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (info && !info.isFile()) throw Error('Invalid ledger sidecar');
    if (league && info?.size && suffix !== '-shm') league.partial = true;
  }
  return openReadOnlyDb(path);
}

function usageQuery(db, probe) {
  db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON');
  if (!db.prepare("SELECT 1 FROM pragma_table_list WHERE schema='main' AND name='model_usage' AND type='table'").get())
    throw Error('Missing usage ledger');
  const columns = new Set(db.prepare("SELECT name FROM pragma_table_xinfo('model_usage') WHERE hidden=0")
    .all().map(row => row.name));
  if (!required.every(name => columns.has(name))) throw Error('Unsupported usage ledger');
  // Column names always come from the fixed allowlist below.
  // Keep out-of-range SQLite int64s and nonnumeric metadata from aborting a
  // scan. The sentinel marks only this breakdown as incomplete.
  const optional = name => columns.has(name)
    ? `CASE WHEN ${name} IS NULL THEN NULL WHEN typeof(${name})='integer' AND ${name} BETWEEN 0 AND ${maxTokens}
       THEN ${name} ELSE -1 END` : 'NULL';
  const fields = probe ? '1' : `
    CAST(id AS TEXT) AS id, CAST(session_id AS TEXT) AS session, model_id, started_at,
    input_tokens, output_tokens, ${optional('cache_read_input_tokens')} AS reads,
    ${optional('cache_creation_input_tokens')} AS writes,
    ${optional('reasoning_tokens')} AS reasoning,
    ${optional('computed_total_tokens')} AS computed`;
  // Node 22 treats a reused numbered parameter as a named argument.
  // Bind both bounds by name, including the optional completion check.
  return db.prepare(`SELECT ${fields} FROM main.model_usage
    WHERE status COLLATE BINARY = 'completed'
      AND typeof(started_at)='integer' AND started_at BETWEEN :since AND :until
      AND typeof(id) IN ('integer','text') AND length(id) <= 512 AND length(trim(id)) > 0
      AND typeof(session_id) IN ('integer','text') AND length(session_id) <= 512 AND length(trim(session_id)) > 0
      AND typeof(model_id)='text' AND length(model_id) <= 256 AND length(trim(model_id)) > 0
      AND typeof(input_tokens)='integer' AND input_tokens BETWEEN 0 AND ${maxTokens}
      AND typeof(output_tokens)='integer' AND output_tokens BETWEEN 0 AND ${maxTokens}
      AND input_tokens + output_tokens > 0
      ${columns.has('completed_at') ? 'AND (completed_at IS NULL OR completed_at=0 OR completed_at BETWEEN started_at AND :until)' : ''}
      ${probe ? 'LIMIT 1' : ''}`);
}

function add(row, league) {
  const counter = value => {
    if (value == null) return 0;
    if (Number.isSafeInteger(value) && value >= 0 && value <= maxTokens) return value;
    league.partial = true;
    return 0;
  };
  const cache = counter(row.reads), write = counter(row.writes), reasoning = counter(row.reasoning);
  const computed = counter(row.computed);
  let input = row.input_tokens, output = row.output_tokens;
  // Most versions already include both cache buckets in input and reasoning
  // in output. Accept an additive layout only if its total proves the split.
  if (computed && computed !== input + output) {
    if (computed === input + output + cache + write + reasoning) {
      input += cache + write;
      output += reasoning;
    } else league.partial = true;
  }
  if (cache + write > input || reasoning > output) league.partial = true;
  const read = Math.min(input, cache);
  league.add(row.session, row.started_at, reportModel(row.model_id), input + output,
    read, output, Math.min(input - read, write), Math.min(output, reasoning));
}

async function read(env, now, league) {
  let db;
  try {
    db = await ledger(env.HOME, league);
    if (!db) return false;
    const statement = usageQuery(db, !league);
    const since = Math.max(1e12, league?.since ?? 0);
    const bounds = { ':since': since, ':until': now };
    if (!league) return Boolean(statement.get(bounds));
    const seen = new Set();
    let count = 0;
    for (const row of statement.iterate(bounds)) {
      if (++count % 200 === 0) await setImmediate();
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      add(row, league);
    }
  } catch (error) {
    if (league && error.code !== 'ENOENT') league.partial = true;
    return false;
  } finally {
    db?.close();
  }
}

export async function hasZcodeUsage(env) {
  return read(env, Date.now());
}

export async function zcode(env, now, league) {
  await read(env, now, league);
}
