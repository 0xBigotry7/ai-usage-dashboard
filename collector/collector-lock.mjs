/**
 * Kernel-enforced zero-data SQLite single-collector lock.
 *
 * Coordinates exclusive ownership between the primary BurnRings desktop app
 * (`BEGIN EXCLUSIVE`) and a headless CLI agent (`BEGIN IMMEDIATE`) on the same
 * machine using the OS kernel's advisory locks via Node's built-in `node:sqlite`.
 *
 * CRITICAL INVARIANT: The lock file is NEVER unlinked. Unlinking a POSIX lock
 * file creates a fresh inode on next open, allowing a second process to lock a
 * different inode concurrently while the first process still holds the old one.
 * The OS kernel automatically releases the lock if the owning process crashes
 * or receives SIGKILL, eliminating stale PID files.
 */
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const COLLECTOR_LOCK_FILENAME = "collector-lock.sqlite";
export const COLLECTOR_BUSY_CODE = "COLLECTOR_BUSY";

const SQLITE_BUSY = 5;
const VALID_ROLES = new Set(["agent", "desktop"]);

export function defaultCollectorLockDir(env = process.env) {
  const custom = env?.USAGE_HUB_DATA_DIR?.trim();
  if (custom) return resolve(custom);
  const home = env?.HOME?.trim() || homedir();
  return join(home, ".usage-hub");
}

function isSqliteBusyError(error) {
  if (!error) return false;
  if (typeof error.errcode === "number" && (error.errcode === SQLITE_BUSY || (error.errcode & 0xff) === SQLITE_BUSY)) {
    return true;
  }
  const message = typeof error.message === "string" ? error.message.toLowerCase() : "";
  return message.includes("database is locked") || message.includes("sqlite_busy");
}

function probeLockOwner(db) {
  try {
    // Under rollback journal mode (SQLite's default DELETE mode):
    // - `BEGIN IMMEDIATE` holds a RESERVED lock, so read probes succeed -> "agent".
    // - `BEGIN EXCLUSIVE` holds an EXCLUSIVE lock, so read probes fail with
    //   SQLITE_BUSY -> "desktop".
    db.prepare("SELECT count(*) AS count FROM sqlite_schema").get();
    return "agent";
  } catch (probeError) {
    if (isSqliteBusyError(probeError)) {
      return "desktop";
    }
    return "unknown";
  }
}

function formatBusyMessage(owner, role, lockPath) {
  const ownerLabel =
    owner === "desktop"
      ? "BurnRings desktop app"
      : owner === "agent"
        ? "another BurnRings headless agent"
        : "another BurnRings collector process";
  return `Collector lock at ${lockPath} is held by ${ownerLabel} (requested by ${role}).`;
}

/**
 * Acquire the kernel-enforced SQLite collector lock.
 *
 * @param {{ dir?: string, role?: "agent" | "desktop" }} [options]
 * @returns {{
 *   acquired: boolean,
 *   owner: "agent" | "desktop" | "unknown",
 *   path: string,
 *   release: () => void,
 *   code?: "COLLECTOR_BUSY",
 *   message?: string,
 * }}
 */
export function acquireCollectorLock({ dir = defaultCollectorLockDir(), role = "agent" } = {}) {
  if (!VALID_ROLES.has(role)) {
    throw new RangeError(`Invalid collector lock role "${role}". Expected "agent" or "desktop".`);
  }

  const resolvedDir = resolve(dir);
  mkdirSync(resolvedDir, { recursive: true, mode: 0o700 });
  const lockPath = join(resolvedDir, COLLECTOR_LOCK_FILENAME);

  const db = new DatabaseSync(lockPath);
  const beginSql = role === "desktop" ? "BEGIN EXCLUSIVE" : "BEGIN IMMEDIATE";

  try {
    db.exec("PRAGMA busy_timeout = 0;");
    db.exec(beginSql);
  } catch (error) {
    if (isSqliteBusyError(error)) {
      const owner = probeLockOwner(db);
      try {
        db.close();
      } catch {
        // Ignore close errors after busy conflict; never unlink lockPath.
      }
      return {
        acquired: false,
        code: COLLECTOR_BUSY_CODE,
        owner,
        path: lockPath,
        message: formatBusyMessage(owner, role, lockPath),
        release() {},
      };
    }
    try {
      db.close();
    } catch {
      // Ignore secondary close errors.
    }
    throw error;
  }

  let released = false;
  function release() {
    if (released) return;
    released = true;
    try {
      db.exec("ROLLBACK");
    } catch {
      // Transaction may already be inactive if closed abnormally.
    }
    try {
      db.close();
    } catch {
      // Ignore double-close errors.
    }
    // NEVER unlink lockPath: keeping the inode intact preserves kernel lock semantics.
  }

  return {
    acquired: true,
    owner: role,
    path: lockPath,
    release,
  };
}
