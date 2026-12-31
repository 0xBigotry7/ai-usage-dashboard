// Discovery is a local, read-only inventory. It returns tool IDs only.
// No CLI, credential, vendor request, transcript parse or directory creation.
import { lstat, opendir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { openReadOnlyDb } from '../cli-log-parsers.mjs';
import { withLocalCodexProfiles } from '../codex-profiles.mjs';
import {
  canSaveReport, enabledHistorySources, hasSavedCounters,
  reportRoots, sourceLogDirs,
} from './history.mjs';
import { hasZcodeUsage } from './zcode.mjs';

const patterns = {
  codex: /\.jsonl(?:\.zst)?$/,
  claude: /\.jsonl$/,
  kimi: /(?:^|\/)wire\.jsonl$/,
  antigravity: /^[^/]+\.db$/,
  'command-code': /^(?!.*\.checkpoints\.jsonl$).*\.jsonl$/,
  'qwen-code': /^[^/]+\/chats\/[^/]+\.jsonl$/,
  'gemini-cli': /(?:\.jsonl$|(?:^|\/)session-[^/]*\.json$|^[^/]+\/chats\/[^/]+\.json$)/,
  grok: /^[^/]+\/[^/]+\/usage\.json$/,
  mcode: /^runtime-state\.sqlite$/,
  opencode: /^storage\/message\/[^/]+\/[^/]+\.json$/,
};

// Skip linked roots as well as linked entries. A configured external path
// can be read explicitly but should not be followed through an alias here.
async function directory(root, home) {
  if (!isAbsolute(root)) return false;
  let path = resolve(root);
  while (path !== dirname(path)) {
    if (!(await lstat(path)).isDirectory()) return false;
    if (path === home) break;
    path = dirname(path);
  }
  return true;
}

async function openCodeHasMessages(path) {
  const db = await openReadOnlyDb(path);
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON');
    for (const [table, role] of [['session_message', "type='assistant'"], ['message', "json_extract(data, '$.role')='assistant'"]]) {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) continue;
      try {
        if (db.prepare("SELECT 1 FROM " + table + " WHERE json_valid(data) AND " + role +
          " AND json_type(data, '$.tokens')='object' LIMIT 1").get()) return true;
      } catch { /* Other schema versions may still have usable rows. */ }
    }
    return false;
  } finally { db.close(); }
}

// The database exists from the first launch. Only a reply adds a row.
async function mcodeHasReplies(path) {
  const db = await openReadOnlyDb(path);
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON');
    return Boolean(db.prepare('SELECT 1 FROM local_runtime_token_usage LIMIT 1').get());
  } finally { db.close(); }
}

async function hasSession(source, root, home) {
  if (!patterns[source] || !await directory(root, home)) return false;
  // Grok's agent host keeps its sessions without a folder per project.
  const pattern = source === 'grok' && basename(dirname(root)) === 'agent-host'
    ? /^[^/]+\/usage\.json$/ : patterns[source];
  const pending = [root];
  let remaining = 4096;
  while (pending.length && remaining > 0) {
    const dir = pending.pop();
    try {
      for await (const entry of await opendir(dir)) {
        if (--remaining < 0) break;
        const path = join(dir, entry.name);
        const parts = relative(root, path).split(sep);
        const name = parts.join('/');
        if (entry.isDirectory()) {
          if (source === 'antigravity' || source === 'mcode' || parts.length > 12) continue;
          if (source === 'opencode' && !/^storage(?:\/message(?:\/[^/]+)?)?$/.test(name)) continue;
          if (source === 'grok' && parts.length > 2) continue;
          if (source === 'qwen-code' && (parts.length > 2 || (parts.length === 2 && parts[1] !== 'chats'))) continue;
          pending.push(path);
        } else if (entry.isFile()) {
          if (source === 'opencode' && /^opencode(?:-[a-zA-Z0-9._-]+)?\.db$/.test(name)) {
            if (await openCodeHasMessages(path).catch(() => false)) return true;
          } else if (pattern.test(name)) {
            if (source === 'mcode') return await mcodeHasReplies(path).catch(() => false);
            const info = await lstat(path).catch(() => null);
            if (info?.isFile() && info.size > 0) return true;
          }
        }
      }
    } catch { /* Check the next directory. */ }
  }
  return false;
}

async function evidence(source, env, retained) {
  const home = resolve(env.HOME || homedir());
  if (source === 'zcode') {
    if (await hasZcodeUsage(env).catch(() => false)) return true;
  } else {
    for (const root of sourceLogDirs(source, env)) {
      if (await hasSession(source, root, home).catch(() => false)) return true;
    }
  }
  return retained && await hasSavedCounters(source, env);
}

export async function discoverLogSources(env, settings) {
  const desktop = await withLocalCodexProfiles(settings, env);
  const home = resolve(env.HOME || homedir());
  const retained = await directory(join(home, '.usage-hub', 'league-history'), home).catch(() => false) &&
    await canSaveReport(env);
  const checks = [...enabledHistorySources(env, desktop)].map(async ({ source, configSource, settings }) => {
    for (const root of reportRoots(configSource, settings, desktop, env)) {
      if (await evidence(source, root, retained)) return source;
    }
  });
  return (await Promise.all(checks)).filter(Boolean);
}
