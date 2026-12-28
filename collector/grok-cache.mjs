import { createHash } from "node:crypto";
import { constants, readSync } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { clampPercent, durationToWindow, toIsoTime } from "./shared.mjs";

const weeklyKey = /^sand\.client\.slice\.account\..+\.weekly-usage\.cache$/;
const maxBytes = 256 * 1024;

function decodeBase32(text) {
  const bytes = [];
  let bits = 0, buffer = 0;
  for (const char of text) {
    buffer = (buffer << 5) | "abcdefghijklmnopqrstuvwxyz234567".indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >>> bits) & 255);
    }
  }
  if (bits >= 5 || (buffer & ((1 << bits) - 1))) return null;
  return Buffer.from(bytes);
}

// Grok Bot 1.15.1 uses a digest filename for long keys. Inspect just the
// bounded first line so other entries' values never enter the collector.
function framedKey(file, digest) {
  const line = Buffer.alloc(512);
  for (let i = 0; i < line.length; i++) {
    if (!readSync(file.fd, line, i, 1, null)) return null;
    if (line[i] !== 10) continue;
    let key;
    try { key = JSON.parse(line.toString("utf8", 0, i)); } catch { return null; }
    if (typeof key !== "string" || !weeklyKey.test(key)) return null;
    return createHash("sha256").update(key).digest().equals(digest) ? key : null;
  }
  return null;
}

async function weeklyBlob(directory, name) {
  const match = /^([a-z2-7]+)\.(k?blob)$/.exec(name);
  if (!match) return null;
  const framed = match[2] === "kblob";
  const bytes = decodeBase32(match[1]);
  if (!bytes || (framed ? bytes.length !== 32 : !weeklyKey.test(bytes.toString()))) return null;

  let file;
  try {
    file = await open(join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === "ENOENT") return null; // A cache entry rotated during the scan.
    throw error;
  }
  try {
    const stat = await file.stat();
    if (!stat.isFile()) return null;
    const key = framed ? framedKey(file, bytes) : bytes.toString();
    if (!key) return null;
    if (stat.size > maxBytes) return { key, framed, data: null };
    // Continue on the same descriptor, immediately after the key if present.
    const buffer = Buffer.alloc(stat.size);
    const { bytesRead } = await file.read(buffer);
    return { key, framed, data: buffer.toString("utf8", 0, bytesRead) };
  } finally {
    await file.close();
  }
}

export async function readGrokCache(directory, now = Date.now()) {
  if (!Number.isFinite(now)) return null;
  let found, cache;
  try {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const blob = await weeklyBlob(directory, entry.name);
      if (!blob) continue;
      // A migration may leave both formats. Never revive the older copy
      // after the new one expires, or guess between different profiles.
      if (found && found.key !== blob.key) return null;
      if (!found || blob.framed) found = blob;
    }
    if (!found?.data) return null;
    cache = JSON.parse(found.data)?.value;
  } catch {
    return null;
  }
  const reading = cache?.reading;
  const usage = reading?.usage;
  const end = usage?.nextResetMs;
  const at = reading?.readAtMs;
  const percent = usage?.percentUsed;
  if (cache?.kind !== "present" || !Number.isSafeInteger(at) || at <= 0 || at > now ||
      !Number.isSafeInteger(cache.expiresAtMs) || cache.expiresAtMs <= now ||
      !Number.isSafeInteger(end) || end <= now || end > at + 605100000 ||
      !Number.isFinite(percent) || percent < 0 || percent > 100 ||
      usage.isTeamSeat || (cache.selectedTeamId ?? null) !== (usage.readForTeamId ?? null)) return null;
  return {
    id: "grok", name: "Grok Build", shortName: "GB", accent: "#d7d9e0",
    source: "Grok Bot desktop cache", sourceKind: "local_cache", state: "ready",
    updatedAt: toIsoTime(at), plan: null, balance: null, message: null,
    windows: [{ ...durationToWindow(604800), usedPercent: clampPercent(percent), used: null, limit: null, remaining: null, resetsAt: toIsoTime(end) }],
  };
}
