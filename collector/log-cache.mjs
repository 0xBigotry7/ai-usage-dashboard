// Disposable, per-profile parse results. Retained BurnBoard scans use a separate namespace.
// A missing, damaged or inaccessible cache must never lose a reading.
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";

const MiB = 1024 * 1024;
const MAX_ENTRY = 2 * MiB;
const MAX_DECODED = 16 * MiB;
const SAMPLE = 4096;
export const digest = value => createHash("sha256").update(value).digest("hex");
export const owns = info => typeof process.getuid !== "function" || info.uid === process.getuid();

// Device and inode detect replacements even when the file name and size
// survive a rotation. Keep native timestamp precision through serialization.
export async function rolloutMetadata(path, inspect = stat) {
  const info = await inspect(path, { bigint: true });
  if (!info.isFile()) return null;
  return {
    ino: String(info.ino),
    identity: [info.dev, info.ino, info.birthtimeNs].join(":"),
    modified: [info.mtimeNs, info.ctimeNs].join(":"),
    mtimeMs: Number(info.mtimeNs) / 1e6,
    size: Number(info.size),
  };
}

export function unchanged(entry, metadata) {
  return !!entry && !!metadata && entry.identity === metadata.identity &&
    entry.modified === metadata.modified && entry.size === metadata.size;
}

// For append-only JSONL logs, check bounded samples of the old prefix before
// resuming, including its last newline. A changed sample, partial line,
// replaced file or compressed stream requires a fresh parse of that file.
async function prefixStamp(path, size) {
  if (!size || path.endsWith(".zst")) return null;
  const file = await open(path, "r");
  try {
    const hash = createHash("sha256");
    const block = Buffer.allocUnsafe(SAMPLE);
    const last = Math.max(0, size - SAMPLE);
    for (const offset of new Set([0, Math.floor(last / 2), last])) {
      const length = Math.min(size, SAMPLE);
      const { bytesRead } = await file.read(block, 0, length, offset);
      if (bytesRead !== length) return null;
      hash.update(block.subarray(0, length));
    }
    return block[Math.min(size, SAMPLE) - 1] === 10 ? hash.digest("hex") : null;
  } finally {
    await file.close();
  }
}

export async function canResume(path, metadata, entry) {
  if (!entry?.stamp || entry.identity !== metadata.identity ||
      metadata.size <= entry.size || metadata.mtimeMs < entry.mtimeMs) return false;
  return await prefixStamp(path, entry.size).catch(() => null) === entry.stamp;
}

export async function checkpoint(path, metadata, result) {
  const stamp = await prefixStamp(path, metadata.size).catch(() => null);
  const after = await rolloutMetadata(path).catch(() => null);
  return unchanged(metadata, after) ? { ...metadata, stamp, result } : null;
}

// Only coalesce concurrent readers of the same file version. A writer
// appending while the first parse runs must not hide data from a later read.
export function sharedFileReader() {
  const pending = new Map();
  return async function readOnce(id, info, read) {
    let active = pending.get(id);
    if (!unchanged(active, info)) {
      active = { ...info, read: read() };
      pending.set(id, active);
    }
    try { return await active.read; }
    finally { if (pending.get(id) === active) pending.delete(id); }
  };
}

async function privateDirectory(path, create, privateOnly) {
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    if (!create || error.code !== "ENOENT") return false;
    try { await mkdir(path, { mode: 0o700 }); }
    catch (failure) { if (failure.code !== "EEXIST") throw failure; }
    info = await lstat(path);
  }
  return info.isDirectory() && owns(info) && !(info.mode & (privateOnly ? 0o077 : 0o022));
}

// Reject free-form labels for persistence. The live parser can still use
// them without writing them, a source path, or a raw session ID to disk.
export function safeLabel(value) {
  return value == null || (/^[a-z0-9][a-z0-9.+_:-]{0,79}$/i.test(value) &&
    !/^(?:sk-|gh[opusr]_|eyJ)/i.test(value));
}

function encode(key, entry, serialize) {
  const text = serialize(key, entry);
  if (!text) return null;
  if (Buffer.byteLength(text) > MAX_DECODED) return null;
  const data = gzipSync(digest(text) + "\n" + text, { level: 1 });
  return data.length <= MAX_ENTRY ? data : null;
}

async function decode(path, key) {
  const info = await lstat(path);
  if (!info.isFile() || !owns(info) || (info.mode & 0o077) || info.size > MAX_ENTRY) return null;
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const bytes = Buffer.allocUnsafe(info.size);
    const { bytesRead } = await file.read(bytes, 0, info.size, 0);
    if (bytesRead !== info.size) return null;
    const decoded = gunzipSync(bytes, { maxOutputLength: MAX_DECODED + 65 }).toString();
    const text = decoded.slice(65);
    if (decoded.slice(0, 64) !== digest(text)) return null;
    const data = JSON.parse(text);
    if (data.key !== key) return null;
    const entry = data.entry;
    if (typeof entry?.identity !== "string" || typeof entry.modified !== "string" ||
        !Number.isSafeInteger(entry.size) || entry.size < 0 || !Number.isFinite(entry.mtimeMs) ||
        (entry.stamp != null && !/^[0-9a-f]{64}$/.test(entry.stamp))) return null;
    return data;
  } finally {
    await file.close();
  }
}

async function prepareDirectory(base, profile, namespace, create) {
  let dir = resolve(base);
  for (const part of ["", "cache", namespace, profile]) {
    dir = join(dir, part);
    if (!await privateDirectory(dir, create, part === namespace || part === profile)) return null;
  }
  return dir;
}

// Bump the directory version for incompatible parser or checkpoint changes.
// Separate files allow an interrupted first scan to resume on the next launch.
export function logCache(env, root, namespace, {
  readOnly = false,
  serialize = (key, entry) => JSON.stringify({ key, entry }),
  restore = data => data.entry,
} = {}) {
  if (!/^[a-z0-9-]+-v\d+$/.test(namespace)) throw new Error("Invalid log cache namespace");
  const base = env.USAGE_HUB_DATA_DIR?.trim() || (env.HOME && join(env.HOME, ".usage-hub"));
  const profile = digest(resolve(root));
  let existing, created;
  function directory(create = false) {
    if (!base) return null;
    const prepare = () => prepareDirectory(base, profile, namespace, create).catch(() => null);
    if (create) created ??= prepare();
    return created ?? (existing ??= prepare());
  }
  const name = id => digest(profile + "\0" + id) + ".gz";
  return {
    async load(id, ...args) {
      const dir = await directory();
      if (!dir) return null;
      const key = name(id);
      try {
        const data = await decode(join(dir, key), key);
        return data ? restore(data, id, ...args) : null;
      } catch {
        return null;
      }
    },
    // Answers whether the entry is now on disk, where another process finds it.
    async save(id, entry) {
      if (readOnly) return false;
      const dir = await directory(true);
      if (!dir) return false;
      const key = name(id);
      const temp = join(dir, randomUUID() + ".tmp");
      try {
        const bytes = encode(key, entry, serialize);
        if (!bytes) return false;
        await writeFile(temp, bytes, { mode: 0o600, flag: "wx" });
        await rename(temp, join(dir, key));
        return true;
      } catch {
        await unlink(temp).catch(() => {});
        return false;
      }
    },
    async prune(ids) {
      if (readOnly) return;
      const dir = await directory();
      if (!dir) return;
      const keep = new Set(Array.from(ids, name));
      const files = await readdir(dir).catch(() => []);
      for (const file of files) {
        if (/^[0-9a-f]{64}\.gz$/.test(file) && !keep.has(file)) {
          await unlink(join(dir, file)).catch(() => {});
        } else if (/^[a-f0-9-]{36}\.tmp$/.test(file)) {
          const path = join(dir, file);
          const info = await lstat(path).catch(() => null);
          if (info?.isFile() && Date.now() - info.mtimeMs > 86_400_000) {
            await unlink(path).catch(() => {});
          }
        }
      }
    },
  };
}
