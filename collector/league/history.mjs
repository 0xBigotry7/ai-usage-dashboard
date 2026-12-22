// Only validated local counters enter this store. Never persist imported reports,
// public profiles, raw session IDs or paths. The route serializes writes.
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { merge, periods, sources } from './stats.mjs';

const directory = join(homedir(), '.usage-hub', 'league-history');
const digest = value => createHash('sha256').update(value).digest('hex');
function files(source, env, dir) {
  if (!Object.hasOwn(sources, source)) throw Error('Unknown source');
  const home = env.HOME || homedir();
  const scope = source === 'codex' ? env.CODEX_HOME || join(homedir(), '.codex')
    : source === 'claude' ? env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), '.claude')
    // Naming the usual folder keeps the history saved before it was named.
    : source === 'kimi' && env.KIMI_CODE_HOME && env.KIMI_CODE_HOME !== join(home, '.kimi-code') ? env.KIMI_CODE_HOME
    : home;
  const path = join(dir, source + '-' + digest(scope).slice(0, 24) + '.json');
  return [path, path + '.bak'];
}

async function replace(path, body) {
  const temp = path + '.' + randomUUID();
  try {
    await writeFile(temp, body, { mode: 0o600, flag: 'wx', flush: true });
    await rename(temp, path);
  } finally {
    await unlink(temp).catch(() => {});
  }
}

export async function clearHistory(source, env, dir = directory) {
  for (const file of files(source, env, dir))
    await unlink(file).catch(e => { if (e.code !== 'ENOENT') throw e; });
}

export async function retainHistory(source, env, scan, now, all, dir = directory) {
  const paths = files(source, env, dir);
  let previous, damage;
  for (const path of paths) {
    try {
      const { report, checksum } = JSON.parse(await readFile(path, 'utf8'));
      if (checksum !== digest(JSON.stringify(report)) || report.rows.some(x => x.source !== source))
        throw Error('Invalid history');
      previous = merge([report], now);
      break;
    } catch (error) {
      if (error.code !== 'ENOENT') damage = error;
    }
  }
  if (!previous && damage) throw damage;
  const current = merge([scan], now);
  if (current.rows.some(x => x.source !== source)) throw Error('Mixed sources');
  const merged = previous ? merge([current, previous], now) : current;
  const since = all ? '' : periods(now)[2] + '-01';
  const visible = merged.rows.filter(row => row.date >= since);
  const totals = new Map(current.rows.map(x => [x.key + x.model, x.total]));
  const retainedDates = [...new Set(visible.filter(x =>
    (totals.get(x.key + x.model) ?? 0) < x.total).map(x => x.date))].sort();
  if (merged.rows.length) {
    // Never write a checkpoint that the validator cannot reopen.
    const report = merge([{ ...merged, partial: false }], now);
    const body = JSON.stringify({ report, checksum: digest(JSON.stringify(report)) });
    await mkdir(dir, { recursive: true, mode: 0o700 });
    for (const path of paths) await replace(path, body);
  }
  return { ...merged, rows: visible, retainedDates,
    partial: current.partial || retainedDates.length > 0 };
}
