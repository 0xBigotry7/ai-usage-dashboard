// Only validated local counters enter this store. Never persist imported reports,
// public profiles, raw session IDs or paths. The route serializes writes.
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { accountEnvironment, accountSettings, extraAccounts } from '../accounts.mjs';
import {
  commandCodeProjectsDir,
  geminiCliTmpDir,
  opencodeDataDirs,
  qwenCodeProjectsDir,
} from '../cli-log-parsers.mjs';
import { readDesktopPreferences, sourceConfiguration } from '../desktop-preferences.mjs';
import { unread } from './titles.mjs';
import { day, merge, periods, rates, sources } from './stats.mjs';

const directory = join(homedir(), '.usage-hub', 'league-history');
const DAY = 86400000;
export const AUTO_CHECKPOINT_INITIAL_DELAY_MS = 45_000;
export const AUTO_CHECKPOINT_POLL_MS = 12 * 3_600_000;
export const AUTO_CHECKPOINT_STALE_MS = DAY;
// Per-checkpoint-file queue so a background auto-checkpoint and a manual League
// scan never interleave read-modify-write on the same file.
const fileLocks = new Map();

function withPathLock(key, task) {
  const previous = fileLocks.get(key) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(task);
  const tail = next.catch(() => {});
  fileLocks.set(key, tail);
  tail.finally(() => {
    if (fileLocks.get(key) === tail) fileLocks.delete(key);
  });
  return next;
}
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
    : source === 'opencode' && env.XDG_DATA_HOME?.trim() ? join(env.XDG_DATA_HOME.trim(), 'opencode')
    : source === 'gemini-cli' && env.GEMINI_CLI_HOME?.trim() ? env.GEMINI_CLI_HOME.trim()
    : source === 'qwen-code' && env.QWEN_HOME?.trim() ? env.QWEN_HOME.trim()
    : source === 'command-code' && env.COMMANDCODE_HOME?.trim() ? env.COMMANDCODE_HOME.trim()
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
  const paths = files(source, env, dir);
  return withPathLock(paths[0], async () => {
    for (const file of paths)
      await unlink(file).catch(e => { if (e.code !== 'ENOENT') throw e; });
  });
}

export async function retainHistory(source, env, scan, now, all, dir = directory) {
  const paths = files(source, env, dir);
  return withPathLock(paths[0], async () => {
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
  });
}

// Local log directories inspected strictly on disk (read-only) before running a
// quiet daily checkpoint. Never spawns CLIs or contacts the network.
export function sourceLogDirs(source, env = process.env) {
  if (!Object.hasOwn(sources, source)) return [];
  const home = env?.HOME || homedir();
  if (source === 'codex') {
    const root = env?.CODEX_HOME?.trim() || join(home, '.codex');
    return [join(root, 'sessions'), join(root, 'archived_sessions')];
  }
  if (source === 'claude') {
    const root = env?.CLAUDE_CONFIG_DIR?.trim() || join(home, '.claude');
    return [join(root, 'projects')];
  }
  if (source === 'kimi') {
    const root = env?.KIMI_CODE_HOME?.trim() || join(home, '.kimi-code');
    return [join(root, 'sessions')];
  }
  if (source === 'antigravity') {
    return [join(home, '.gemini', 'antigravity-cli', 'conversations')];
  }
  if (source === 'opencode') {
    return opencodeDataDirs(env);
  }
  if (source === 'gemini-cli') {
    return [geminiCliTmpDir(env)];
  }
  if (source === 'qwen-code') {
    return [qwenCodeProjectsDir(env)];
  }
  if (source === 'command-code') {
    return [commandCodeProjectsDir(env)];
  }
  return [];
}

export async function hasLocalLogs(source, env = process.env) {
  for (const dirPath of sourceLogDirs(source, env)) {
    try {
      if ((await stat(dirPath)).isDirectory()) return true;
    } catch {
      // Directory absent or inaccessible; never create it.
    }
  }
  return false;
}

async function isLeagueRetainDisabled(env, settingsPath) {
  const envFlag = typeof env?.USAGE_HUB_LEAGUE_RETAIN === 'string'
    ? env.USAGE_HUB_LEAGUE_RETAIN.trim().toLowerCase()
    : '';
  if (envFlag === '0' || envFlag === 'false' || envFlag === 'off') return true;
  try {
    const data = JSON.parse(await readFile(settingsPath, 'utf8'));
    if (data?.league?.retain === false || data?.['league.retain'] === false) return true;
    return false;
  } catch (error) {
    // Missing settings file means defaults (retain enabled); corrupt settings fail closed.
    return error?.code !== 'ENOENT';
  }
}

export async function needsCheckpoint(
  source,
  env,
  now = Date.now(),
  dir = directory,
  maxAgeMs = AUTO_CHECKPOINT_STALE_MS,
) {
  const [primaryPath] = files(source, env, dir);
  let info;
  try {
    info = await stat(primaryPath);
  } catch (error) {
    return error?.code === 'ENOENT';
  }
  if (!info.isFile()) return false;
  const age = now - info.mtimeMs;
  if (age >= 0 && age < maxAgeMs) return false;
  if (age < 0 && -age <= 5 * 60_000) return false;
  // Clock jump or simulated historical `now`: fall back to the saved `reach.read` day.
  if (age < 0) {
    try {
      const saved = JSON.parse(await readFile(primaryPath, 'utf8'));
      if (typeof saved?.reach?.read === 'string' && saved.reach.read >= day(now)) return false;
    } catch {
      return true;
    }
  }
  return true;
}

function isolateAccountEnv(source, accountEnv) {
  if (!accountEnv?.HOME || accountEnv.HOME === homedir()) return accountEnv;
  if (source === 'codex' && !accountEnv.CODEX_HOME) {
    return { ...accountEnv, CODEX_HOME: join(accountEnv.HOME, '.codex') };
  }
  if (source === 'claude' && !accountEnv.CLAUDE_CONFIG_DIR) {
    return { ...accountEnv, CLAUDE_CONFIG_DIR: join(accountEnv.HOME, '.claude') };
  }
  return accountEnv;
}

// Quiet, local-only daily checkpoint so tools that prune their own logs
// (e.g. Claude Code's 30-day transcript cleanup) never leave gaps in retained
// daily token counters even if the user rarely opens the League tab.
export async function runLeagueHistoryCheckpoint({
  scan,
  env = process.env,
  dir,
  desktopPath,
  now = () => Date.now(),
  maxAgeMs = AUTO_CHECKPOINT_STALE_MS,
  lastChecked = null,
} = {}) {
  if (env?.USAGE_HUB_DISABLE_AUTO_CHECKPOINT === '1') {
    return { skipped: 'disabled', checkpointed: [], errors: [] };
  }
  if (typeof scan !== 'function') {
    return { skipped: 'no_scanner', checkpointed: [], errors: [] };
  }
  const home = env?.HOME || homedir();
  const targetDir = dir ?? join(home, '.usage-hub', 'league-history');
  const settingsPath = desktopPath ?? join(home, '.usage-hub', 'desktop-connections.json');
  if (await isLeagueRetainDisabled(env, settingsPath)) {
    return { skipped: 'retain_disabled', checkpointed: [], errors: [] };
  }
  let desktop;
  try {
    desktop = await readDesktopPreferences(settingsPath);
  } catch {
    return { skipped: 'invalid_settings', checkpointed: [], errors: [] };
  }

  const disabledProviders = new Set(
    (env?.USAGE_HUB_DISABLE_PROVIDERS || '')
      .split(',')
      .map((id) => id.trim().toLowerCase())
      .filter(Boolean),
  );
  const ts = typeof now === 'function' ? now() : now;
  const checkpointed = [];
  const errors = [];

  for (const source of Object.keys(sources)) {
    const configSource = source === 'opencode' ? 'opencode-local' : source;
    if (disabledProviders.has(source) || disabledProviders.has(configSource)) continue;
    const settings = sourceConfiguration(configSource, desktop, env);
    if (settings.mode === 'off') continue;
    const accounts = [
      settings.env,
      ...extraAccounts(configSource, desktop).map((account) =>
        sourceConfiguration(
          configSource,
          accountSettings(configSource, account, desktop),
          accountEnvironment(configSource, env, account),
        ).env,
      ),
    ];
    for (const accountEnv of accounts) {
      const scanEnv = isolateAccountEnv(source, accountEnv);
      if (!(await hasLocalLogs(source, scanEnv))) continue;
      const scopeKey = files(source, scanEnv, targetDir)[0];
      const previousCheck = lastChecked?.get(scopeKey);
      if (Number.isFinite(previousCheck) && ts - previousCheck >= 0 && ts - previousCheck < maxAgeMs) {
        continue;
      }
      if (!(await needsCheckpoint(source, scanEnv, ts, targetDir, maxAgeMs))) {
        lastChecked?.set(scopeKey, ts);
        continue;
      }
      try {
        const current = await scan(source, scanEnv, ts, false);
        const retained = await retainHistory(source, scanEnv, current, ts, false, targetDir);
        lastChecked?.set(scopeKey, ts);
        checkpointed.push({ source, rows: retained.rows.length });
      } catch (error) {
        errors.push({ source, message: error?.message || 'checkpoint_failed' });
      }
    }
  }
  return { skipped: null, checkpointed, errors };
}

export function scheduleLeagueHistoryCheckpoint({
  scan,
  env = process.env,
  dir,
  desktopPath,
  now = () => Date.now(),
  initialDelayMs = AUTO_CHECKPOINT_INITIAL_DELAY_MS,
  pollIntervalMs = AUTO_CHECKPOINT_POLL_MS,
  maxAgeMs = AUTO_CHECKPOINT_STALE_MS,
} = {}) {
  if (env?.USAGE_HUB_DISABLE_AUTO_CHECKPOINT === '1') {
    return {
      runNow: () => Promise.resolve({ skipped: 'disabled', checkpointed: [], errors: [] }),
      stop() {},
    };
  }
  let stopped = false;
  let inFlight = null;
  const lastChecked = new Map();
  const runNow = () => {
    if (stopped) return Promise.resolve({ skipped: 'stopped', checkpointed: [], errors: [] });
    if (inFlight) return inFlight;
    inFlight = runLeagueHistoryCheckpoint({
      scan,
      env,
      dir,
      desktopPath,
      now,
      maxAgeMs,
      lastChecked,
    })
      .catch(() => ({ skipped: 'error', checkpointed: [], errors: [] }))
      .finally(() => {
        inFlight = null;
      });
    return inFlight;
  };
  let intervalTimer = null;
  const startTimer = setTimeout(() => {
    if (stopped) return;
    void runNow();
    intervalTimer = setInterval(() => {
      if (!stopped) void runNow();
    }, pollIntervalMs);
    intervalTimer.unref?.();
  }, initialDelayMs);
  startTimer.unref?.();
  return {
    runNow,
    stop() {
      stopped = true;
      clearTimeout(startTimer);
      if (intervalTimer) clearInterval(intervalTimer);
    },
  };
}
