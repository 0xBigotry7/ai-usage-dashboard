import { readFile, stat } from "node:fs/promises";
import { claudeAccountFile, normalizeClaudeOAuthUsage } from "./claude-oauth-usage.mjs";

// The plan usage Claude Code last loaded for itself, which it keeps in its own
// ~/.claude.json to draw the bars of /usage at once. Reading it asks nobody
// anything: no program is started, no request is sent, and the sign-in, which
// is stored elsewhere, is not touched. It is as old as the last time Claude
// Code looked, so the card carries that time.
//
// The entry is not documented. Anything that is not exactly as expected counts
// as no reading.

// The file also holds the user's projects, so it can be large.
const MAX_ACCOUNT_FILE_BYTES = 64 * 1024 * 1024;
const MAX_REMEMBERED = 16;

// By path: the wanted part of the last file read, so that a large file is not
// parsed on every round, and one caught half-written does not cost the card.
const remembered = new Map();

async function savedEntry(path) {
  const info = await stat(path);
  if (!info.isFile() || info.size > MAX_ACCOUNT_FILE_BYTES) return null;
  const version = `${info.ino}:${info.size}:${info.mtimeMs}`;
  const known = remembered.get(path);
  if (known?.version === version) return known.entry;
  let account;
  try {
    account = JSON.parse(await readFile(path, "utf8"));
  } catch {
    return known?.entry ?? null;
  }
  const saved = account?.cachedUsageUtilization;
  const signedIn = account?.oauthAccount?.accountUuid;
  // Claude Code's own rule: another account's figures are not shown. Signed
  // out, there is no account they could belong to.
  const belongs = saved && typeof signedIn === "string" && signedIn &&
    (saved.accountUuid === undefined || saved.accountUuid === signedIn);
  const entry = belongs && Number.isFinite(saved.fetchedAtMs)
    ? { fetchedAt: saved.fetchedAtMs, ...normalizeClaudeOAuthUsage(saved.utilization) }
    : null;
  if (remembered.size >= MAX_REMEMBERED && !remembered.has(path)) remembered.delete(remembered.keys().next().value);
  remembered.set(path, { version, entry });
  return entry;
}

// A window without a reset time was untouched when it was read. That says
// nothing any more once a whole window has gone by.
function running(window, fetchedAt, now) {
  return window.resetsAt
    ? Date.parse(window.resetsAt) > now
    : now - fetchedAt < window.durationSeconds * 1000;
}

export async function readClaudeSavedUsage(env = process.env, now = Date.now()) {
  let entry;
  try {
    entry = await savedEntry(claudeAccountFile(env));
  } catch {
    return null;
  }
  if (!entry || entry.fetchedAt <= 0 || entry.fetchedAt > now) return null;
  const windows = entry.windows.filter(window => running(window, entry.fetchedAt, now));
  const scoped = entry.scoped.filter(({ window }) => running(window, entry.fetchedAt, now));
  return windows.length || scoped.length
    ? { fetchedAt: new Date(entry.fetchedAt).toISOString(), windows, scoped }
    : null;
}
