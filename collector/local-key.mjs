// Every program on this computer can reach the collector's port, also one of
// another user or in a sandbox. So the sync, the plan costs and Claude Code's
// settings are changed only for a program that can read a key in the user's own
// folder, as the Mac app can.
import { createHmac, randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { writeAtomicText } from "./exporter.mjs";
import { timingSafeTokenMatch } from "./fleet-merge.mjs";
import { owns } from "./log-cache.mjs";

// Not in USAGE_HUB_DATA_DIR, which the app does not know.
export const localKeyFile = (env = process.env) => join(env.HOME || homedir(), ".usage-hub", "local-key");

// Null if it is damaged, or if others could have read or written it.
async function savedKey(env) {
  const path = localKeyFile(env);
  const info = await lstat(path).catch(() => null);
  // Windows has no such bits.
  if (!info?.isFile() || !owns(info) || (process.platform !== "win32" && info.mode & 0o077)) return null;
  const text = await readFile(path, "utf8").catch(() => "");
  return /^[0-9a-f]{64}$/.test(text) ? text : null;
}

// Made if there is none, otherwise always the same. Null if it cannot be saved.
// Nobody keeps it in memory: the app and all collectors of one user read the file
// each time, and so agree even after two of them made one at the same moment.
export async function localKey(env = process.env) {
  const path = localKeyFile(env);
  try {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await chmod(dirname(path), 0o700);
    if (!await savedKey(env)) await writeAtomicText(path, randomBytes(32).toString("hex"));
    return await savedKey(env);
  } catch {
    return null;
  }
}

// Sent in place of the key, which a program that had the port before us could
// keep and use later. This fits one request only, for a minute.
export const signature = (key, { method, url }, body, at = Math.floor(Date.now() / 1000)) =>
  `${at}.${createHmac("sha256", key).update(`${at} ${method} ${url}\n`).update(body).digest("hex")}`;

// Why a request that is to change something may not, or null if it may.
export async function keyRefusal(request, body, env = process.env) {
  const given = request.headers["x-usage-hub-signature"];
  // The app sends something in any case, unless it is from before there was a key.
  if (!given) {
    return { status: 403, code: "local_key_missing", message: "This app is older than the local collector. Update the app, then try again." };
  }
  const key = await savedKey(env);
  if (!key) {
    // Somebody deleted it. The next try finds a new one.
    await localKey(env);
    return { status: 503, code: "local_key_unavailable", message: "The local collector could not read a file it needs in ~/.usage-hub. " +
      "Nothing was changed. Try again. If it happens again, check that the folder belongs to you and that the disk is not full." };
  }
  const at = Number.parseInt(given, 10);
  if (Math.abs(Date.now() / 1000 - at) <= 60 && timingSafeTokenMatch(given, signature(key, request, body, at))) return null;
  return { status: 403, code: "local_key_wrong", message: "The local collector belongs to another user of this Mac or to another home folder. " +
    "Nothing was changed. Quit BurnRings there, then try again." };
}
