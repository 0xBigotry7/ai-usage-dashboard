// Keeps the Claude ring current: puts one line into Claude Code's own settings,
// or takes it out again. Claude Code then hands its remaining limits to a
// command of ours (claude-statusline.sh) while it is used in a terminal. See
// https://code.claude.com/docs/en/statusline
//
// The settings file belongs to the user and to Claude Code. It is only ever
// written from turnOn and turnOff: after a press, on the command line, or once
// by itself (turnOnByItself), which only the app asks for, with its note about
// it on the screen. The collector never does it on its own.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  access, link, lstat, mkdir, open, readdir, readFile, realpath, rename, rm, rmdir, stat, writeFile,
} from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import { extraAccounts, accountEnvironment, accountSettings } from "./accounts.mjs";
import { claudeAccountEnvironment, claudeConfigDir } from "./claude-oauth-usage.mjs";
import { claudeLimitsFile } from "./claude-quota.mjs";
import { sourceConfiguration } from "./desktop-preferences.mjs";
import { discoveryEnabled } from "./discovery.mjs";
import { claudeAccountUsageEnabled, claudeFound } from "./providers/claude-code.mjs";

const HELPER = "claude-statusline.sh";
// An empty file, there from the first time the line of the usual folder was put
// in or taken out. Whatever becomes of it then, it never comes back by itself.
const TOUCHED = "claude-line-touched";
const MAX_SETTINGS_BYTES = 8 * 1024 * 1024;
// A save takes milliseconds. One that left its file behind was cut off.
const ABANDONED_AFTER_MS = 30_000;
const WAIT_FOR_ANOTHER_MS = 5_000;

const NOT_JSON = "Claude Code’s settings file is not valid JSON. Nothing was changed; correct it first.";
const NOT_OURS_TO_WRITE = "Claude Code’s settings file cannot be changed from here. It is as it was.";
const UNKNOWN_LINE = "The status line in Claude Code’s settings has a form BurnRings does not know. Nothing was changed.";
const COMPANY = "Your organization decides about Claude Code’s status line. Nothing was changed.";
const SWITCHED_OFF = "Claude Code’s settings switch off hooks, and status lines with them. Nothing was changed.";
const DISK_FULL = "The disk is full. Claude Code’s settings are as they were.";
const NOT_SAVED = "The change could not be saved. Claude Code’s settings are as they were.";
const MEANWHILE = "Claude Code’s settings were being changed at the same moment. Try again.";
const CHANGED = "The line in Claude Code’s settings was changed since. BurnRings leaves it alone.";
// Said of a line that is on.
const STOPPED = "On, but nothing arrives: Claude Code’s settings or your organization switch status lines off.";
export const NOT_USED = "On, but not used: Claude is switched off here or asked directly.";

// A reason not to write, in words for the user.
class Refusal extends Error {}

// --- The command ------------------------------------------------------------

// Everything a user's own line needs stands in the settings themselves. Without
// our file their input comes from `cat`, and no fault of ours is ever printed.
const PASS = `if [ -r ~/.usage-hub/${HELPER} ]; then sh ~/.usage-hub/${HELPER}; else cat; fi 2>/dev/null`;
const ALONE = `${PASS} >/dev/null`;
// With `eval` the shell reads their command as it did before, whatever it ends
// in; the parentheses let it tidy up after itself (trap … EXIT).
const BEFORE = `${PASS} | (eval '`;
const AFTER = "')";

const wrapped = own => own === null ? ALONE : BEFORE + own.replaceAll("'", "'\\''") + AFTER;

// The user's own command inside ours; null without one, undefined when the
// command is not ours, or no longer as we wrote it.
function ownCommand(command) {
  if (command === ALONE) return null;
  const own = String(command).slice(BEFORE.length, -AFTER.length).replaceAll("'\\''", "'");
  return wrapped(own) === command ? own : undefined;
}

// --- The text of the settings -----------------------------------------------

// Where the members of the object at `start` stand in `text`, which has been
// parsed before and so is known to be sound.
function members(text, start) {
  const found = [];
  const space = at => { while (/\s/.test(text[at])) at += 1; return at; };
  const string = at => { for (at += 1; text[at] !== '"'; at += 1) if (text[at] === "\\") at += 1; return at + 1; };
  const value = at => {
    if (text[at] === '"') return string(at);
    if (text[at] !== "{" && text[at] !== "[") { while (!/[\s,\]}]/.test(text[at])) at += 1; return at; }
    let depth = 0;
    do {
      if (text[at] === '"') { at = string(at); continue; }
      if ("{[".includes(text[at])) depth += 1;
      if ("}]".includes(text[at])) depth -= 1;
      at += 1;
    } while (depth);
    return at;
  };
  let at = start;
  while (text[at] !== "}") {
    const from = at + 1;
    const key = space(from);
    if (text[key] === "}") return { found, end: key };
    const keyEnd = string(key);
    const begins = space(space(keyEnd) + 1);
    const ends = value(begins);
    found.push({ name: JSON.parse(text.slice(key, keyEnd)), from, key, keyEnd, begins, ends });
    at = space(ends);
  }
  return { found, end: at };
}

// JSON keeps the last of two members with one name, and so do we.
function outline(text) {
  const start = text.search(/\S/);
  const { found, end } = members(text, start);
  return { start, found, end, line: found.findLastIndex(({ name }) => name === "statusLine") };
}

function commandToken(text) {
  const { found, line } = outline(text);
  const entry = members(text, found[line].begins).found.findLast(({ name }) => name === "command");
  return { from: entry.begins, to: entry.ends };
}

const replace = (text, from, to, by) => text.slice(0, from) + by + text.slice(to);

function parse(text) {
  let settings;
  try {
    settings = JSON.parse(text);
  } catch {
    throw new Refusal(NOT_JSON);
  }
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) throw new Refusal(NOT_JSON);
  return settings;
}

// The settings with our line, in the file's own layout; null for no file.
function withLine(text) {
  const entry = { type: "command", command: ALONE };
  if (text === null) return `${JSON.stringify({ statusLine: entry }, null, 2)}\n`;
  const settings = parse(text);
  let changed;
  if (settings.statusLine === undefined) {
    const { start, found, end } = outline(text);
    const last = found.at(-1);
    const gap = last ? text.slice(last.from, last.key) : text.includes("\r\n") ? "\r\n  " : "\n  ";
    const [, lineEnd = "", indent = ""] = gap.match(/(\r?\n)([ \t]*)$/) ?? [];
    const colon = last ? text.slice(last.keyEnd, last.begins) : ": ";
    const value = lineEnd
      ? JSON.stringify(entry, null, indent.slice(0, 10)).replaceAll("\n", lineEnd + indent)
      : JSON.stringify(entry);
    const member = `${gap}"statusLine"${colon}${value}`;
    changed = last ? replace(text, last.ends, last.ends, `,${member}`)
      : replace(text, start, end + 1, `{${member}${lineEnd}}`);
  } else {
    const line = settings.statusLine;
    if (line?.type !== "command" || typeof line.command !== "string" || !line.command.trim()) throw new Refusal(UNKNOWN_LINE);
    const { from, to } = commandToken(text);
    entry.command = wrapped(line.command);
    changed = replace(text, from, to, JSON.stringify(entry.command));
    Object.assign(entry, { ...line, command: entry.command });
  }
  return checked(changed, { ...settings, statusLine: entry });
}

// The settings without our line. `before` is the text from before it was added,
// if that is still there: untouched since, it comes back to the letter.
function withoutLine(text, before) {
  const settings = parse(text);
  const own = ownCommand(settings.statusLine.command);
  let earlier;
  try {
    earlier = before === null ? null : parse(before);
    if (withLine(before) === text) return before;
  } catch { /* Not the text our line was added to. */ }
  if (own !== null) {
    const { from, to } = commandToken(text);
    let token = JSON.stringify(own);
    if (earlier?.statusLine?.command === own) {
      const place = commandToken(before);
      token = before.slice(place.from, place.to);
    }
    return checked(replace(text, from, to, token), { ...settings, statusLine: { ...settings.statusLine, command: own } });
  }
  const { start, found, end, line } = outline(text);
  const rest = { ...settings };
  delete rest.statusLine;
  return checked(
    line > 0 ? replace(text, found[line - 1].ends, found[line].ends, "")
      : found[1] ? replace(text, found[0].key, found[1].key, "")
        : replace(text, start, end + 1, "{}"),
    rest);
}

// The last word before anything is written: every other setting is the same.
function checked(text, expected) {
  let result;
  try { result = JSON.parse(text); } catch { /* Said below. */ }
  if (!isDeepStrictEqual(result, expected)) throw new Refusal(UNKNOWN_LINE);
  return text;
}

// --- The files --------------------------------------------------------------

const present = path => stat(path).then(() => true, () => false);
const ours = env => join(env.HOME || homedir(), ".usage-hub");
const limitsFolder = env => join(ours(env), "claude-limits");
const usual = env => join(env.HOME || homedir(), ".claude");
const usualFolder = env => resolve(claudeConfigDir(env)) === usual(env);

async function readText(path) {
  const bytes = await readFile(path);
  // What cannot be written back to the letter is not touched.
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
}

// The settings file, with a link followed to where it leads.
async function settingsFile(env) {
  const named = join(claudeConfigDir(env), "settings.json");
  const backup = `${named}.burnrings-backup`;
  const there = await lstat(named).catch(error => {
    if (error.code === "ENOENT") return null;
    throw new Refusal(NOT_OURS_TO_WRITE);
  });
  if (!there) return { env, path: named, backup, info: null, text: null };
  try {
    const path = await realpath(named);
    const info = await stat(path);
    if (!info.isFile() || info.size > MAX_SETTINGS_BYTES) throw new Refusal(NOT_OURS_TO_WRITE);
    return { env, path, backup, info, linked: there.isSymbolicLink(), text: await readText(path) };
  } catch (error) {
    throw error instanceof Refusal ? error : new Refusal(error instanceof TypeError ? NOT_JSON : NOT_OURS_TO_WRITE);
  }
}

async function mayWrite({ path, info }) {
  try {
    if (info) await access(path, constants.W_OK);
    // In another user's file the line would also be theirs to run.
    if (info && process.getuid && info.uid !== process.getuid()) throw new Error();
    // A missing folder is made; the nearest one that is there has to allow it.
    let folder = dirname(path);
    while (!info && !(await stat(folder).catch(() => null)) && dirname(folder) !== folder) folder = dirname(folder);
    await access(folder, constants.W_OK);
  } catch {
    throw new Refusal(NOT_OURS_TO_WRITE);
  }
}

// What an organization has put on this computer.
const SYSTEM = process.platform === "darwin" ? {
  folder: "/Library/Application Support/ClaudeCode",
  profiles: ["", `${userInfo().username}/`].map(user => `/Library/Managed Preferences/${user}com.anthropic.claudecode.plist`),
} : { folder: "/etc/claude-code" };

// Each document with rules; null when one cannot be read. Those an organization
// sends from Anthropic's servers are kept by Claude Code beside its settings, {}
// for none: https://code.claude.com/docs/en/claude-directory
async function companyRules(env, { folder, profiles = [] } = SYSTEM) {
  const extra = join(folder, "managed-settings.d");
  const files = [join(folder, "managed-settings.json"), join(claudeConfigDir(env), "remote-settings.json"),
    ...(await readdir(extra).catch(() => [])).filter(name => /^[^.].*\.json$/.test(name)).map(name => join(extra, name))];
  const read = async path => {
    if (!(await present(path))) return {};
    return JSON.parse(path.endsWith(".plist")
      ? (await promisify(execFile)("/usr/bin/plutil", ["-convert", "json", "-o", "-", path])).stdout
      : await readFile(path, "utf8"));
  };
  try {
    return (await Promise.all([...files, ...profiles].map(read))).filter(rules => !isDeepStrictEqual(rules, {}));
  } catch {
    return null;
  }
}

// Rules that cannot be read are still rules.
const companyDecides = async (env, system) => (await companyRules(env, system))?.some(rules =>
  rules?.statusLine !== undefined || rules?.allowManagedHooksOnly === true || rules?.disableAllHooks === true) ?? true;

// One process at a time. What it holds is only a name, so one cut off in the
// middle costs the next a short wait and nothing else.
async function locked(env, work) {
  const lock = join(ours(env), "claude-line.lock");
  await mkdir(ours(env), { recursive: true, mode: 0o700 });
  for (const until = Date.now() + WAIT_FOR_ANOTHER_MS; ;) {
    try {
      await (await open(lock, "wx", 0o600)).close();
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      const since = await stat(lock).then(info => info.mtimeMs, () => Date.now());
      if (Date.now() - since > ABANDONED_AFTER_MS) await rm(lock, { force: true });
      else if (Date.now() > until) throw new Refusal(MEANWHILE);
      else await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
  try {
    return await work();
  } finally {
    await rm(lock, { force: true }).catch(() => {});
  }
}

// Puts `text` in the place of the settings `file` names, all of it or nothing.
// null takes the file away.
async function put(file, text, write) {
  const folder = dirname(file.path);
  const ownFiles = `${basename(file.path)}.burnrings-`;
  const staging = join(folder, `${ownFiles}${randomUUID()}.tmp`);
  try {
    // It could not be read again, and so not be undone.
    if (text !== null && Buffer.byteLength(text) > MAX_SETTINGS_BYTES) throw new Refusal(NOT_OURS_TO_WRITE);
    // Left by a process that was cut off.
    for (const name of await readdir(folder).catch(() => [])) {
      if (name.startsWith(ownFiles) && name.endsWith(".tmp")) await rm(join(folder, name), { force: true });
    }
    if (text !== null) {
      const handle = await open(staging, "wx", 0o600);
      try {
        await write(handle, text);
        if (file.info) {
          if ((await handle.stat()).gid !== file.info.gid) await handle.chown(file.info.uid, file.info.gid);
          await handle.chmod(file.info.mode & 0o7777);
        }
        await handle.sync();
      } finally {
        await handle.close();
      }
    }
    // Claude Code writes this file too, and knows nothing of our lock.
    const still = await settingsFile(file.env);
    if (still.text !== file.text || still.path !== file.path) throw new Refusal(MEANWHILE);
    if (text === null) await rm(file.path);
    else if (file.info) await rename(staging, file.path);
    // Unlike a rename, this does not replace a file made in the meantime.
    else await link(staging, file.path);
  } catch (error) {
    throw error.code === "EEXIST" ? new Refusal(MEANWHILE) : error;
  } finally {
    await rm(staging, { force: true }).catch(() => {});
  }
}

function inWords(error) {
  if (error instanceof Refusal) return error.message;
  return ["ENOSPC", "EDQUOT"].includes(error.code) ? DISK_FULL
    : ["EACCES", "EPERM", "EROFS"].includes(error.code) ? NOT_OURS_TO_WRITE : NOT_SAVED;
}

// --- What the app and the command line use ----------------------------------

async function current(env) {
  const file = await settingsFile(env);
  const settings = file.text === null ? {} : parse(file.text);
  return { file, settings, own: ownCommand(settings.statusLine?.command) };
}

const namesHelper = settings => String(settings.statusLine?.command).includes(`.usage-hub/${HELPER}`);

// Why Claude Code does not run a status line of the user's, if it does not.
async function prevented(env, settings, system) {
  if (await companyDecides(env, system)) return COMPANY;
  return settings.disableAllHooks === true ? SWITCHED_OFF : null;
}

// Whether Claude Code hands its limits over as things stand.
export async function claudeLineIsOn(env = process.env, { system } = {}) {
  const { own, settings } = await current(env).catch(() => ({}));
  return own !== undefined && await present(join(ours(env), HELPER)) && !(await prevented(env, settings, system));
}

// `state` is "on", "off" (can be switched on), "changed" (ours, but edited by
// hand since) or "blocked", with the reason in `message`. `own` says that the
// user has a status line besides ours, `heard` that limits have arrived, and
// `idle` why a line that is on is of no use.
export async function claudeLine(env = process.env, { system } = {}) {
  try {
    const { file, settings, own } = await current(env);
    if (own !== undefined) {
      // Our file gone, nothing is handed over any more. Pressing again puts it back.
      if (!(await present(join(ours(env), HELPER)))) return { state: "off", own: own !== null };
      const size = await claudeLimitsFile(env).then(stat).then(info => info.size, () => 0);
      const line = { state: "on", own: own !== null, heard: size > 0 };
      return await prevented(env, settings, system) ? { ...line, idle: STOPPED } : line;
    }
    if (namesHelper(settings)) return { state: "changed", message: CHANGED };
    const reason = await prevented(env, settings, system);
    if (reason) throw new Refusal(reason);
    withLine(file.text);
    await mayWrite(file);
    return { state: "off", own: settings.statusLine !== undefined };
  } catch (error) {
    return { state: "blocked", message: inWords(error) };
  }
}

// Whether the line was never there. The copy in Claude Code's folder outlives
// our own, so it still tells after ~/.usage-hub was removed.
const untouched = async (env, file) => !(await present(join(ours(env), TOUCHED))) && !(await present(file.backup));
async function remember(env, write) {
  const path = join(ours(env), TOUCHED);
  // Also when it goes by another name, which a terminal may have for it.
  const [used, own] = await Promise.all([claudeConfigDir(env), usual(env)].map(folder => realpath(folder).catch(() => resolve(folder))));
  if (used === own && !(await present(path))) await write(path, "", { mode: 0o600, flag: "a" });
}

// Both answer with the state afterwards, and with a `message` when it is not
// the one that was asked for. `stillDue` is for a line nobody has pressed for,
// and is asked once nobody else of ours can write any more.
export async function turnOn(env = process.env, options = {}) {
  const { write = writeFile, stillDue = () => true } = options;
  const before = await claudeLine(env, options);
  if (before.state !== "off") return before;
  const helper = join(ours(env), HELPER);
  const undo = [];
  const made = async (path, remove = () => rm(path, { force: true })) => {
    if (!(await present(path))) undo.unshift(remove);
  };
  try {
    await locked(env, async () => {
      try {
        await mkdir(claudeConfigDir(env), { recursive: true, mode: 0o700 });
        const { file, own } = await current(env);
        if (!(await stillDue())) throw new Refusal(MEANWHILE);
        await mayWrite(file);
        const limits = await claudeLimitsFile(env);
        await made(join(ours(env), TOUCHED));
        await remember(env, write);
        await made(limitsFolder(env), () => rmdir(limitsFolder(env)));
        await mkdir(limitsFolder(env), { recursive: true, mode: 0o700 });
        await made(limits);
        await write(limits, "", { mode: 0o600, flag: "a" });
        await made(helper);
        await write(`${helper}.new`, await readFile(new URL(HELPER, import.meta.url)), { mode: 0o600 });
        await rename(`${helper}.new`, helper);
        if (own !== undefined) return;
        // One left from an earlier time says nothing about this one.
        await rm(file.backup, { force: true });
        await made(file.backup);
        if (file.text !== null) await write(file.backup, file.text, { mode: 0o600, flag: "wx" });
        await put(file, withLine(file.text), write);
      } catch (error) {
        for (const step of undo) await step().catch(() => {});
        await rm(`${helper}.new`, { force: true }).catch(() => {});
        throw error;
      }
    });
  } catch (error) {
    return { ...before, message: inWords(error) };
  }
  return claudeLine(env, options);
}

// Takes the limits of one account away, and our script with the last of them.
// A reply of a moment ago may still be being saved, so it looks more than once.
async function cleared(env, limits) {
  const folder = limitsFolder(env);
  for (let tries = 0; tries < 5; tries += 1) {
    if (tries) await new Promise(resolve => setTimeout(resolve, 50));
    const names = await readdir(folder).catch(() => []);
    for (const name of limits ? names.filter(name => name.startsWith(basename(limits))) : []) {
      await rm(join(folder, name), { force: true }).catch(() => {});
    }
    // Fails while another account still uses it.
    if (await rmdir(folder).then(() => true, error => error.code === "ENOENT")) {
      return rm(join(ours(env), HELPER), { force: true }).catch(() => {});
    }
  }
}

export async function turnOff(env = process.env, options = {}) {
  const { write = writeFile } = options;
  try {
    await locked(env, async () => {
      const { file, settings, own } = await current(env);
      const limits = await claudeLimitsFile(env).catch(() => null);
      if (own !== undefined) {
        await mayWrite(file);
        await remember(env, write);
        const text = withoutLine(file.text, await readText(file.backup).catch(() => null));
        await put(file, text === null && file.linked ? "{}\n" : text, write);
        await rm(file.backup, { force: true }).catch(() => {});
      } else if (namesHelper(settings)) {
        throw new Refusal(CHANGED);
      } else if (!limits || !(await present(limits))) {
        return;
      }
      await cleared(env, limits);
      // Somebody took the line out, or put another in its place.
      if (own === undefined) throw new Refusal(CHANGED);
    });
  } catch (error) {
    return { ...await claudeLine(env, options), message: inWords(error) };
  }
  return claudeLine(env, options);
}

// The settings folder behind each Claude card of this computer, by card. One
// that is switched off or asked directly has no use for the line (`used`), but
// what was put in before has to come out again.
export function claudeCards(desktop, env = process.env) {
  const card = (settings, base) => {
    const { mode, method } = sourceConfiguration("claude", settings, base);
    // A source that is off is given none of its settings, and so not its folder.
    const on = mode === "off" && settings?.sources?.claude
      ? { ...settings, sources: { ...settings.sources, claude: { ...settings.sources.claude, mode: "on" } } } : settings;
    return { env: sourceConfiguration("claude", on, base).env, used: mode !== "off" && method !== "active", passive: method === "passive" };
  };
  const cards = new Map([["claude", card(desktop, env)]]);
  for (const account of extraAccounts("claude", desktop)) {
    const own = card(accountSettings("claude", account, desktop), accountEnvironment("claude", env, account));
    if (own.env.CLAUDE_CONFIG_DIR?.trim()) cards.set(`claude--${account.key}`, { ...own, env: claudeAccountEnvironment(own.env) });
  }
  return cards;
}

// A card that asks Claude, or has a status line set up by hand, is current
// without this.
const currentWithout = env => claudeAccountUsageEnabled(env) || Boolean(env.USAGE_HUB_CLAUDE_QUOTA_FILE?.trim());

// Whether the line may be put in without a press. Only where Claude Code is in
// use in its usual folder, nobody has a say about its settings but the user,
// who has no status line, and our line was never there. `collected` comes from
// the collector: without it, as on the command line, it is never due.
async function isDue({ env, used, passive }, options = {}) {
  if (!options.collected || !used || passive || currentWithout(env) || !discoveryEnabled(env) || !usualFolder(env) || !claudeFound(env)) return false;
  const { file, settings } = await current(env);
  return settings.statusLine === undefined && await untouched(env, file) &&
    (await companyRules(env, options.system))?.length === 0 && (await claudeLine(env, options)).state === "off";
}

// For the app, which has its note about this on the screen by now. Everything is
// looked at again: the settings are not those of when the note was put up.
export async function turnOnByItself(desktop, env = process.env, options = {}) {
  const card = claudeCards(desktop, env).get("claude");
  const stillDue = () => isDue(card, options).catch(() => false);
  return await stillDue() ? turnOn(card.env, { ...options, stillDue }) : claudeLine(card.env, options);
}

// How it stands with each of them, for the app. One without Claude Code has
// nothing to change. `byItself` says that the line is due without a press.
export async function claudeLines(desktop, env = process.env, options = {}) {
  const lines = {};
  for (const [card, settings] of claudeCards(desktop, env)) {
    const own = settings.env;
    if (!claudeFound(own)) continue;
    const line = await claudeLine(own, options);
    if (!settings.used) {
      if (line.state === "on") lines[card] = { ...line, idle: NOT_USED };
    } else if (line.state === "on" || line.state === "changed" || !currentWithout(own)) lines[card] = line;
  }
  if (lines.claude && await isDue(claudeCards(desktop, env).get("claude"), options).catch(() => false)) lines.claude.byItself = true;
  return lines;
}
