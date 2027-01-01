// This cache is a view of one finished local read. It never supplies input to
// a scan, history merge, device sync, score or export.
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { digest } from '../log-cache.mjs';
import { merge, pieces } from './stats.mjs';

const file = dir => join(dir, 'last-report-v1.cache');
const limit = 32 * 1024 * 1024;
const batches = new Map();
let sequence = 0;
const lifetime = 15 * 60_000;

// Every incoming part has already passed merge(). Preserve each row for
// pricing, coverage and diagnostics, but discard session fingerprints.
export function displayRow({ date, source, model, total, cache, output, write, reasoning, check, parts }) {
  return { date, source, model, total, cache, output, write, reasoning, check, parts };
}

export async function forgetReport(dir) {
  for (const [id, batch] of batches) if (batch.dir === dir) discard(id);
  try {
    if ((await lstat(dir)).isDirectory()) await unlink(file(dir));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

function discard(id) {
  clearTimeout(batches.get(id)?.timer);
  batches.delete(id);
}

// The scan route serializes writes. Never wait on a preview, and never let
// a cancelled read or an interleaved client publish half of a new report.
export async function recordPart({ dir, scope, sources }, id, source, report, now) {
  if (!sources.includes(source)) return;
  let batch = batches.get(id);
  if (!batch) {
    while (batches.size >= 3) discard(batches.keys().next().value);
    batch = { dir, scope, order: ++sequence, parts: new Map(), count: 0,
      timer: setTimeout(() => discard(id), lifetime).unref() };
    batches.set(id, batch);
  }
  if (batch.scope !== scope || batch.dir !== dir || batch.parts.has(source)) {
    discard(id);
    return;
  }
  batch.count += report.rows.length;
  if (batch.count > 100_000) {
    discard(id);
    return;
  }
  batch.parts.set(source, {
    rows: report.rows.map(displayRow), retainedDates: report.retainedDates, partial: report.partial,
  });
  if (batch.parts.size !== sources.length) return;
  discard(id);
  // A newer completed scan takes precedence even if an older one ends later.
  for (const [other, value] of batches) {
    if (value.dir === dir && value.scope === scope && value.order < batch.order) discard(other);
  }
  if (!batch.count || !(await lstat(dir)).isDirectory()) return;
  const parts = sources.map(key => batch.parts.get(key));
  const data = { scope, at: now, rows: parts.flatMap(part => part.rows),
    retainedDates: [...new Set(parts.flatMap(part => part.retainedDates))].sort(),
    partial: parts.some(part => part.partial) };
  const json = JSON.stringify(data);
  if (Buffer.byteLength(json) + 65 > limit) return;
  const path = file(dir), temp = path + '.' + randomUUID();
  try {
    await writeFile(temp, digest(json) + '\n' + json, { flag: 'wx', mode: 0o600, flush: true });
    await rename(temp, path);
  } finally {
    await unlink(temp).catch(() => {});
  }
}

export async function lastReport({ dir, scope, sources }, now) {
  let handle;
  try {
    const path = file(dir);
    if (!(await lstat(path)).isFile()) return;
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const info = await handle.stat();
    if (!info.isFile() || info.size > limit || (info.mode & 0o077) ||
        (process.getuid && info.uid !== process.getuid())) return;
    const bytes = await handle.readFile('utf8');
    const json = bytes.slice(65);
    if (bytes.slice(0, 64) !== digest(json)) return;
    const data = JSON.parse(json);
    if (data.scope !== scope || !Number.isSafeInteger(data.at) || data.at > now ||
        !Array.isArray(data.rows) || !data.rows.length || data.rows.length > 100_000 ||
        !Array.isArray(data.retainedDates) || data.rows.some(row => !sources.includes(row.source))) return;
    // Revalidate all counters and nested diagnostic fields. These display
    // rows are already deduplicated, so assign a distinct temporary key.
    const fileRows = data.rows.map((row, i) => ({ ...row, key: i.toString(16).padStart(32, '0') }));
    const { rows } = merge([{ version: 1, rows: fileRows }], data.at);
    const dates = new Set(rows.map(row => row.date));
    return { rows: rows.flatMap(pieces).map(displayRow), partial: true, savedPartial: data.partial === true,
      retainedDates: data.retainedDates.filter(date => dates.has(date)), savedAt: data.at };
  } catch {
    // A missing or damaged cache falls back to the source checkpoints.
  } finally {
    await handle?.close();
  }
}
