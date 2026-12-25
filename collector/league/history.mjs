// Only validated local counters enter this store. Never persist imported reports,
// public profiles, raw session IDs or paths. The route serializes writes.
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { unread } from './titles.mjs';
import { day, merge, periods, rates, sources } from './stats.mjs';

const directory = join(homedir(), '.usage-hub', 'league-history');
const DAY = 86400000;
// Tools that delete their own logs, and for how many days they keep them: Claude
// Code removes a transcript 30 days after its last entry unless told otherwise.
const kept = { claude: 30 };
/** The first day a read of the logs alone is sure to hold in full, or '' for all. */
export function completeFrom(source, now, all) {
  const asked = all ? '' : periods(now)[2] + '-01';
  const left = kept[source] ? day(now - (kept[source] - 1) * DAY) : '';
  return left > asked ? left : asked;
}
// Marks a file whose rows were named by the present modelBucket().
const nameSet = 2;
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

// The names a model kept in history saved before more of them were recognised.
// Every other model was saved as 'other'.
const formerly = /^(?:gpt-\d+(?:\.\d+)?(?:-codex|-sol|-astra)?|claude-(?:sonnet|opus|haiku|fable)-\d+(?:-\d+)?|gemini-\d+(?:\.\d+)?-(?:flash|pro|neon|hydrogen)(?:-n|-r|-tiered-high)?|kimi-k\d+(?:\.\d+)?(?:-pro)?)$/;
const wasOther = row => !rates.has(row.model) && !formerly.test(row.model);
// A saved 'other' row and the scan's rows for the same session and day that
// were 'other' then are two readings of the same turns. Side by side they
// would count twice, so the larger reading stands, as it does for any row
// read twice. Returns what remains of the saved history and of the scan.
function reconcile(saved, scan) {
  const read = new Map();
  for (const row of scan.rows) if (wasOther(row)) read.set(row.key, (read.get(row.key) ?? 0) + row.total);
  const larger = new Set(saved.rows.filter(row => row.model === 'other' && row.total > (read.get(row.key) ?? 0)).map(row => row.key));
  return [
    { ...saved, rows: saved.rows.filter(row => row.model !== 'other' || larger.has(row.key)) },
    { ...scan, rows: scan.rows.filter(row => !wasOther(row) || !larger.has(row.key)) },
  ];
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
  let previous, damage, names, reach;
  for (const path of paths) {
    try {
      const { report, checksum, names: saved, reach: known } = JSON.parse(await readFile(path, 'utf8'));
      if (checksum !== digest(JSON.stringify(report)) || report.rows.some(x => x.source !== source))
        throw Error('Invalid history');
      previous = merge([report], now);
      names = saved;
      reach = known;
      break;
    } catch (error) {
      if (error.code !== 'ENOENT') damage = error;
    }
  }
  if (!previous && damage) throw damage;
  let current = merge([scan], now);
  if (current.rows.some(x => x.source !== source)) throw Error('Mixed sources');
  if (previous && names !== nameSet) [previous, current] = reconcile(previous, current);
  const merged = previous ? merge([current, previous], now) : current;
  // From `from` to `read`, the days this history holds in full. It goes on as long
  // as each read reaches back to the one before, and starts again after a gap.
  const reads = completeFrom(source, now, all);
  const joined = reach && [reach.from, reach.read].every((date) => /^\d{4}-\d\d-\d\d$|^$/.test(date)) && reads <= reach.read && reach.from < reads;
  const from = joined ? reach.from : reads;
  const since = all ? '' : periods(now)[2] + '-01';
  const visible = merged.rows.filter(row => row.date >= since);
  const totals = new Map(current.rows.map(x => [x.key + x.model, x.total]));
  const retainedDates = [...new Set(visible.filter(x =>
    (totals.get(x.key + x.model) ?? 0) < x.total).map(x => x.date))].sort();
  if (merged.rows.length) {
    // Never write a checkpoint that the validator cannot reopen.
    const report = merge([{ ...merged, partial: false }], now);
    const body = JSON.stringify({ report, checksum: digest(JSON.stringify(report)), names: nameSet,
      reach: current.partial ? reach : { from, read: day(now) } });
    await mkdir(dir, { recursive: true, mode: 0o700 });
    for (const path of paths) await replace(path, body);
  }
  return { ...merged, rows: visible, retainedDates,
    completeSince: current.partial ? unread : from > since ? from : since,
    partial: current.partial || retainedDates.length > 0 };
}
