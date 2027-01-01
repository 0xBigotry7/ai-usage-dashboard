// Read-only cross-device views. No rendered rows, previews or imports ever
// enter a checkpoint, sync push or the collector's private circle snapshot.
import { createHash } from 'node:crypto';
import { boardSources, merge, partMark, partsOf } from './stats.mjs';

// Use the identical daily digest for a scan and for the UTC circle counters.
// The AGY cache remembers an existing UTC digest instead of a raw reply ID.
export function dailySessionKey(source, date, session, utcKey) {
  if (source === 'antigravity' && typeof utcKey === 'string' && /^[a-f0-9]{32}$/.test(utcKey)) return utcKey;
  return createHash('sha256').update([source, date, session].join('/')).digest('hex').slice(0, 32);
}

// The counts of a synced row as a report has them. Some devices know only the total.
export function reportCounts(row) {
  const known = row.inputTokens + row.cachedTokens + row.cacheWriteTokens + row.outputTokens === row.totalTokens;
  return {
    total: row.totalTokens, cache: known ? row.cachedTokens : null, output: known ? row.outputTokens : null,
    write: known ? row.cacheWriteTokens : 0,
    ...(known && row.reasoningTokens > 0 ? { reasoning: row.reasoningTokens } : {}),
  };
}

const rowId = (source, date, model, key) => [source, date, model, key].join('/');
// The names that other apps sent for parts of a row 'other', by that row.
export function namedParts(namedRows) {
  const parts = new Map();
  for (const row of namedRows) {
    const id = rowId(row.source, row.utcDate, 'other', row.sessionHash);
    const part = { model: row.model.slice(partMark.length), ...reportCounts(row) };
    parts.set(id, [...(parts.get(id) ?? []), part]);
  }
  return row => parts.get(rowId(row.source, row.utcDate, row.model, row.sessionHash));
}

// Normalized remote rows have already been filtered to linked devices and
// enabled sources. Do not normalize the local rows through the upload schema:
// this would lose local-only tools and Codex checks. Prefer local on a tie.
export function combineReportRows(localRows, remoteRows, hash, namedRows = []) {
  const remote = new Map();
  const sources = new Set();
  for (const row of remoteRows) {
    const key = rowId(row.source, row.utcDate, row.model, row.sessionHash);
    if ((remote.get(key)?.totalTokens ?? 0) < row.totalTokens) remote.set(key, row);
    sources.add(row.source);
  }
  if (!remote.size) return;
  // Of a session that is here too, either reading can know names. They stay with the larger one.
  const named = namedParts(namedRows);
  const withNames = (row, ...readings) => {
    const parts = row.model === 'other' ? partsOf(row, ...readings) : [];
    return parts.length ? { ...row, parts } : row;
  };
  const local = new Map();
  const rows = [];
  for (const row of localRows) {
    const key = sources.has(row.source) && rowId(row.source, row.date, row.model, hash(row.source, row.date, row.key));
    const other = remote.get(key);
    if (!other) rows.push(row);
    else if (other.totalTokens > row.total) local.set(key, row.parts);
    else {
      remote.delete(key);
      rows.push(withNames(row, row.parts, named(other)));
    }
  }
  if (!remote.size) return;
  for (const [key, row] of remote) {
    const shown = { date: row.utcDate, source: row.source, model: row.model, ...reportCounts(row), device: 'cloud' };
    rows.push(withNames(shown, named(row), local.get(key)));
  }
  return rows;
}

const maxInputBytes = 32 * 1024 * 1024;
const fields = new Set(['date','source','model','key','total','cache','output','write','reasoning','check','parts']);

// This endpoint is strictly a projection of the caller's own local report.
// It has no effect on any other reader (especially the live circle score).
export async function readCombinedInput(req) {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json' ||
      Number(req.headers['content-length']) > maxInputBytes) return;
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    size += buf.length;
    if (size > maxInputBytes) return;
    chunks.push(buf);
  }
  const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!data || !Array.isArray(data.rows) || data.rows.length > 100000 ||
      Object.keys(data).some(key => !['rows', 'all', 'sources'].includes(key)) ||
      (data.all !== undefined && typeof data.all !== 'boolean') ||
      (data.sources !== undefined && (!Array.isArray(data.sources) || data.sources.length > Object.keys(boardSources).length ||
        !data.sources.every(id => typeof id === 'string' && Object.hasOwn(boardSources, id))))) return;
  const local = [];
  for (const row of data.rows) {
    if (!row || Object.keys(row).some(key => !fields.has(key))) return;
    const { date, source, model, key, total, cache, output, write, reasoning, check, parts } = row;
    local.push({
      date, source, model, key, total, cache: cache ?? null, output: output ?? null, write: write ?? 0,
      ...(check != null ? { check } : {}), ...(reasoning != null ? { reasoning } : {}), ...(parts != null ? { parts } : {}),
    });
  }
  const { rows } = merge([{ version: 1, rows: local }]);
  return { rows, all: data.all === true, sources: data.sources };
}
