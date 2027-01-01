import { accessSync, closeSync, constants, existsSync, lstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { openReadOnlyDb } from "./cli-log-parsers.mjs";

// Finds what a tool's own installer and sign-in left behind, so that a ring
// can appear without a path being typed. Limits, on purpose:
//  - fixed folders and files only, never a search of the disk;
//  - nothing is started, written or sent from here;
//  - a program counts only if it really lies where the vendor's installer puts
//    it. Other programs are called "grok" too, and a user's own wrapper may
//    do more than report a quota;
//  - Claude Code is deliberately absent: asking it can renew the user's
//    sign-in, so that stays a choice (see docs/security.md).
// Any value the user set wins, and USAGE_HUB_AUTO_DISCOVERY=0 turns it all off.

// Values that were found and not set, by key: { KEY: value }.
export const DISCOVERED = Symbol("discovered");

const homeOf = env => env.HOME || homedir();

// A compiled program (Mach-O, or ELF on Linux), as opposed to a script.
function compiled(path) {
  const start = Buffer.alloc(4);
  const file = openSync(path, "r");
  try {
    readSync(file, start, 0, 4, 0);
  } finally {
    closeSync(file);
  }
  return ["cffaedfe", "cafebabe", "7f454c46"].includes(start.toString("hex"));
}

const TOOLS = [
  {
    id: "antigravity",
    name: "agy",
    key: "USAGE_HUB_AGY_BIN",
    folders: [],
    // Its installer takes another folder with --dir. In a shared one a script
    // of that name is somebody's wrapper.
    official: (real, shared) => real.endsWith("/.local/bin/agy") ||
      /\/(Cellar|Caskroom)\/antigravity-cli\//.test(real) || (shared && compiled(real)),
    // Made when agy is first used. Before that, asking could open a sign-in.
    used: env => existsSync(join(homeOf(env), ".gemini", "antigravity-cli")),
  },
  {
    id: "grok",
    name: "grok",
    key: "USAGE_HUB_GROK_BIN",
    folders: [".grok/bin"],
    official: real => real.includes("/.grok/") || real.includes("/node_modules/@xai-official/") ||
      /\/(Cellar|Caskroom)\/grok-build\//.test(real),
    used: env => existsSync(join(env.GROK_HOME?.trim() || join(homeOf(env), ".grok"), "auth.json")),
  },
];

// An app opened from the Finder has a short PATH, so the usual places are
// named here: the vendors' own, Homebrew, and where npm puts programs.
const SYSTEM_FOLDERS = ["/opt/homebrew/bin", "/usr/local/bin"];

function programFolders(env, own, system) {
  const home = homeOf(env);
  const nvm = join(home, ".nvm", "versions", "node");
  let nodes = [];
  try {
    nodes = readdirSync(nvm).slice(0, 50).map(version => join(nvm, version, "bin"));
  } catch {
    // nvm is not used here.
  }
  return new Set([
    ...own.map(folder => join(home, folder)),
    join(home, ".local", "bin"),
    ...String(env.PATH ?? "").split(delimiter).filter(isAbsolute),
    ...system,
    ...[".npm-global/bin", ".bun/bin"].map(folder => join(home, folder)),
    ...nodes,
  ]);
}

function findProgram(tool, env, system) {
  for (const folder of programFolders(env, tool.folders, system)) {
    const path = join(folder, tool.name);
    try {
      const real = realpathSync(path);
      if (!statSync(real).isFile() || !tool.official(real, system.includes(folder))) continue;
      accessSync(path, constants.X_OK);
      return path;
    } catch {
      // Not in this folder.
    }
  }
  return null;
}

// The tools that are installed, signed in or not. For `doctor` as well.
export function findTools(env = process.env, { system = SYSTEM_FOLDERS } = {}) {
  return TOOLS.flatMap(tool => {
    const path = findProgram(tool, env, system);
    return path ? [{ id: tool.id, key: tool.key, path, used: tool.used(env) }] : [];
  });
}

const MAX_KEY_FILE_BYTES = 256 * 1024;

// The key OpenCode keeps for its Go plan: in its database, or in auth.json
// for a version from before the database. An account sign-in is not a key and
// is left alone.
async function openCodeGoKey(env) {
  const folder = join(env.XDG_DATA_HOME?.trim() || join(homeOf(env), ".local", "share"), "opencode");
  const usable = key => typeof key === "string" && key.trim() ? key.trim() : null;
  let db;
  try {
    const path = join(folder, "opencode.db");
    if (statSync(path, { throwIfNoEntry: false })?.isFile()) {
      db = await openReadOnlyDb(path);
      // Once this table exists it is the only place OpenCode itself looks.
      const rows = db.prepare("SELECT * FROM credential WHERE integration_id = 'opencode-go'").all();
      rows.sort((a, b) => Number(b.active ?? 0) - Number(a.active ?? 0) || Number(b.time_updated ?? 0) - Number(a.time_updated ?? 0));
      const value = rows.length ? JSON.parse(rows[0].value) : null;
      return value?.type === "key" ? usable(value.key) : null;
    }
  } catch {
    // An older database without the table, or one that is busy.
  } finally {
    db?.close();
  }
  try {
    const path = join(folder, "auth.json");
    const info = lstatSync(path);
    if (!info.isFile() || info.size > MAX_KEY_FILE_BYTES) return null;
    const entry = JSON.parse(readFileSync(path, "utf8"))?.["opencode-go"];
    return entry?.type === "api" ? usable(entry.key) : null;
  } catch {
    return null;
  }
}

export function discoveryEnabled(env = process.env) {
  return !/^(0|off|false|no)$/i.test(env.USAGE_HUB_AUTO_DISCOVERY?.trim() ?? "");
}

// The environment with what was found filled in where the user set nothing.
// Read again on every round: a tool installed a minute ago counts.
export async function withDiscovered(env = process.env, options) {
  if (!discoveryEnabled(env)) return env;
  const found = {};
  for (const tool of findTools(env, options)) {
    if (tool.used && !env[tool.key]?.trim()) found[tool.key] = tool.path;
  }
  if (!env.OPENCODE_GO_API_KEY?.trim()) {
    const key = await openCodeGoKey(env);
    if (key) found.OPENCODE_GO_API_KEY = key;
  }
  return { ...env, ...found, [DISCOVERED]: found };
}

export function wasDiscovered(env, key) {
  const found = env?.[DISCOVERED];
  return Boolean(found && Object.hasOwn(found, key) && found[key] === env[key]);
}
