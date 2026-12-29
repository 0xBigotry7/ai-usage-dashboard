import { createHash } from "node:crypto";
import { lstat, opendir, readlink, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { discoveredCodex, extraAccounts } from "./accounts.mjs";
import { sourceConfiguration } from "./desktop-preferences.mjs";

const PARENTS = ["", ".codex/profiles", ".codex/accounts", ".codex-homes"];
const LOGS = ["sessions", "archived_sessions"];
const MAX_CANDIDATES = 32;
const MAX_PROFILES = 8;
const off = value => /^(0|false|off|no)$/i.test(value?.trim());
const providers = value => (value || "").toLowerCase().split(/[,;\s]+/).filter(Boolean);

function primaryForDiscovery(desktop, env) {
  if (off(env.USAGE_HUB_CODEX_DISCOVER_PROFILES) || off(env.USAGE_HUB_CODEX_LOG_ESTIMATE)) return null;
  const selected = providers(env.USAGE_HUB_PROVIDERS);
  if ((selected.length && !selected.includes("codex")) || providers(env.USAGE_HUB_DISABLE_PROVIDERS).includes("codex")) return null;
  const config = sourceConfiguration("codex", desktop, env);
  if (config.mode === "off") return null;
  return config.env.CODEX_HOME?.trim() || join(env.HOME, ".codex");
}

function profileName(name, topLevel) {
  if (topLevel && (!/^\.codex[-_]/.test(name) || name === ".codex-homes")) return false;
  const label = topLevel ? name.slice(7) : name;
  return /^[\p{L}\p{N}][\p{L}\p{N}._@+-]{0,95}$/u.test(label) &&
    !/(?:^|[._+-])(?:bak|backups?|old|cop(?:y|ies)|clones?|temp(?:orary)?|tmp|cache|snapshots?|archives?|disabled|20\d{2}[-_.]?\d{2}[-_.]?\d{2})\d*(?:[._+-]|$)/i.test(label) &&
    !/副本|备份|備份|临时|臨時/.test(label);
}

// HOME itself must be a directory. An ancestor can be an OS alias such
// as /tmp on macOS. Use canonical paths for account keys and log readers.
async function userHome(raw) {
  const root = resolve(raw);
  const info = await lstat(root).catch(() => null);
  if (!info?.isDirectory() || (process.getuid && info.uid !== process.getuid())) return null;
  const path = await realpath(root).catch(() => null);
  if (!path || path === sep) return null;
  const aliases = new Set([root, path]);
  if (process.platform === "darwin" && /^\/private\/(?:tmp|var)\//.test(path)) {
    const alias = path.slice("/private".length);
    if (!aliases.has(alias) && await realpath(alias).catch(() => null) === path) aliases.add(alias);
  }
  return { path, info, aliases };
}

function relativeToHome(home, path) {
  for (const root of home.aliases) {
    const child = relative(root, path);
    if (!isAbsolute(child) && child !== ".." && !child.startsWith(".." + sep)) return child;
  }
  return null;
}

// Restrict every component to the user's device. Only resolve aliases for
// *existing* accounts, to avoid reading a shared log directory a second time.
async function localDirectory(home, path, links = 0) {
  const parts = relativeToHome(home, path)?.split(sep).filter(Boolean);
  if (!parts || parts.length > 16) return null;
  let current = home.path;
  let info = home.info;
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    info = await lstat(current).catch(() => null);
    if (!info || info.uid !== home.info.uid || info.dev !== home.info.dev) return null;
    if (links && info.isSymbolicLink()) {
      const target = await readlink(current).catch(() => null);
      return target && localDirectory(home, resolve(dirname(current), target, ...parts.slice(index + 1)), links - 1);
    }
    if (!info.isDirectory()) return null;
  }
  return { path: current, id: info.ino, info };
}

// An opening BurnBoard batch can ask once per tool. Reuse just the names
// from unchanged directories. Always check profile markers, ownership,
// links, selected roots and opt-outs again before reading any counters.
const listings = new Map();
async function candidateNames(parent, directory) {
  const { path, info } = directory;
  const cached = listings.get(parent);
  if (cached?.path === path && cached.dev === info.dev && cached.ino === info.ino &&
      cached.ctimeMs === info.ctimeMs && cached.mtimeMs === info.mtimeMs &&
      Date.now() - cached.at < 5000) return cached.names;
  const names = [];
  let count = 0;
  try {
    for await (const entry of await opendir(path)) {
      if (++count > (parent ? 128 : 1024)) break;
      if (!entry.isDirectory() || !profileName(entry.name, !parent)) continue;
      names.push(join(path, entry.name));
      if (names.length === MAX_CANDIDATES) break;
    }
    listings.set(parent, { path, dev: info.dev, ino: info.ino, ctimeMs: info.ctimeMs,
      mtimeMs: info.mtimeMs, names, at: Date.now() });
    return names;
  } catch {
    return [];
  }
}

async function candidates(home) {
  const found = [];
  for (const parent of PARENTS) {
    const directory = await localDirectory(home, join(home.path, parent));
    if (!directory) continue;
    found.push(...await candidateNames(parent, directory));
    if (found.length >= MAX_CANDIDATES) break;
  }
  return found.slice(0, MAX_CANDIDATES).sort();
}

// Never open either file. A profile also needs a local log directory. Reject
// the whole profile if even one of its log roots could redirect the reader.
async function inspectProfile(home, path) {
  const folder = await localDirectory(home, path);
  if (!folder) return null;
  const ids = [folder.id];
  let marker = false;
  for (const name of ["auth.json", "config.toml", ...LOGS]) {
    let info;
    try {
      info = await lstat(join(path, name));
    } catch (error) {
      if (error.code === "ENOENT") continue;
      return null;
    }
    if (info.uid !== home.info.uid || info.dev !== home.info.dev) return null;
    if (LOGS.includes(name) && info.isDirectory()) ids.push(info.ino);
    else if (!LOGS.includes(name) && info.isFile()) marker = true;
    else return null;
  }
  return marker && ids.length > 1 ? ids : null;
}

function profileKey(path, taken) {
  for (let attempt = 0; ; attempt++) {
    const digest = createHash("sha256").update(path + "\0" + attempt).digest();
    const key = (digest.readUInt32BE(0) % 36 ** 4).toString(36).padStart(4, "0");
    if (!taken.has(key)) return key;
  }
}

// A transient extension of the current preferences. Never save discovered
// accounts or use profile folder names as aliases, IDs or public labels.
export async function withLocalCodexProfiles(desktop, env = process.env) {
  const source = desktop?.sources?.codex;
  const existing = source?.accounts ?? [];
  if (!Array.isArray(existing)) return desktop;
  const manual = existing.filter(entry => !entry?.[discoveredCodex]);
  const copy = accounts => ({
    ...desktop, sources: { ...desktop?.sources, codex: { ...source, accounts } },
  });
  if (manual.length !== existing.length) desktop = copy(manual);
  if (!env.HOME || !isAbsolute(env.HOME)) return desktop;
  const primary = primaryForDiscovery(desktop, env);
  if (!primary || !isAbsolute(primary) || basename(primary) !== ".codex") return desktop;
  const home = await userHome(env.HOME);
  // A dedicated CODEX_HOME can be an isolation boundary for a project or agent.
  if (!home || relativeToHome(home, primary) !== ".codex") return desktop;
  const paths = await candidates(home);
  if (!paths.length) return desktop;

  const taken = new Set(manual.map(entry => entry?.key));
  const seen = new Set();
  const roots = extraAccounts("codex", desktop).map(account => account.values.CODEX_HOME?.trim());
  for (const root of [primary, ...roots]) {
    if (!root || !isAbsolute(root)) continue;
    const folder = await localDirectory(home, root, 4);
    if (!folder) continue;
    seen.add(folder.id);
    for (const name of LOGS) {
      const log = await localDirectory(home, join(folder.path, name), 4);
      if (log) seen.add(log.id);
    }
  }
  const added = [];
  for (const candidate of paths) {
    const ids = await inspectProfile(home, candidate);
    if (!ids || ids.some(id => seen.has(id))) continue;
    const key = profileKey(candidate, taken);
    added.push({ key, method: "passive", publish: false, values: { CODEX_HOME: candidate }, [discoveredCodex]: true });
    taken.add(key);
    for (const id of ids) seen.add(id);
    if (added.length === MAX_PROFILES) break;
  }
  return added.length ? copy([...manual, ...added]) : desktop;
}

// Only the overview needs this index. BurnBoard and the month reader
// already merge matching session fingerprints. Claim rollout IDs in card
// order after enumeration, without waiting for parsing or a vendor reply.
export const claimCodexRollouts = Symbol("claimCodexRollouts");
export function createRolloutIndex() {
  const claimed = new Set();
  let tail = Promise.resolve();
  return (env, cache) => {
    const previous = tail;
    const { promise, resolve } = Promise.withResolvers();
    tail = previous.then(() => promise).then(ids => {
      for (const id of ids) claimed.add(id);
    });
    env[claimCodexRollouts] = async paths => {
      if (env[discoveredCodex]) {
        await previous;
        for (const id of paths.keys()) if (claimed.has(id)) paths.delete(id);
      }
      const ids = [...paths.keys()];
      if (!env[discoveredCodex]) cache.rolloutIds = ids;
      resolve(ids);
    };
    // A configured active provider can reuse a previous result without
    // opening its logs. A failed scan must also release the next profile.
    return () => resolve(cache.rolloutIds ?? []);
  };
}
