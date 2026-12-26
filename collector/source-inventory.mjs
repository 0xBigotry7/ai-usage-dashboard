import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import sources from "./desktop-sources.json" with { type: "json" };
import { sourceConfiguration } from "./desktop-preferences.mjs";
import { clientEnvironment } from "./shared.mjs";

// What the desktop app's Sources page shows for each source: whether it is
// on, which local command line or file it reads, and that command line's
// version. Paths are shown back to the app; a key, a token or an account
// name only ever comes back as "set" or "not set".
const PATH_KINDS = new Set(["executable", "directory", "file", "snapshot"]);

// Keyed by path; a binary that is replaced (an update) is asked again.
const versionCache = new Map();
const MAX_VERSION_CACHE_ENTRIES = 64;

export function versionFromOutput(text) {
  const match = String(text ?? "").match(/\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?/);
  return match ? match[0] : null;
}

// `env` is spelled out because the collector's own holds the keys of every
// source: left out, a vendor's binary would inherit all of them. SIGKILL, so
// that one that ignores a polite request can't hold up the Sources page.
export function askVersion(path, env, timeout = 5_000) {
  return new Promise((resolve, reject) => {
    execFile(path, ["--version"], { env, timeout, killSignal: "SIGKILL", maxBuffer: 64 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(error);
      else resolve(stdout || stderr || "");
    });
  });
}

async function executableVersion(path, ask, env) {
  let info;
  try {
    info = await stat(path);
  } catch {
    return null;
  }
  if (!info.isFile()) return null;
  const cached = versionCache.get(path);
  if (
    cached &&
    cached.modified === info.mtimeMs &&
    cached.size === info.size &&
    cached.ino === info.ino &&
    cached.ask === ask
  ) {
    return cached.version;
  }
  // Claude and Claude Fable share one binary; both wait on the same answer.
  // Do not permanently cache transient timeouts or failures.
  let entry;
  const version = Promise.resolve()
    .then(() => ask(path, clientEnvironment(env)))
    .then(versionFromOutput, () => null)
    .then((parsed) => {
      if (parsed === null && versionCache.get(path) === entry) {
        versionCache.delete(path);
      }
      return parsed;
    });
  entry = { modified: info.mtimeMs, size: info.size, ino: info.ino, ask, version };
  if (versionCache.size >= MAX_VERSION_CACHE_ENTRIES && !versionCache.has(path)) {
    versionCache.delete(versionCache.keys().next().value);
  }
  versionCache.set(path, entry);
  return version;
}

export async function describeSources(desktop, env = process.env, { ask = askVersion } = {}) {
  const sourceEnv = env ?? {};
  // Coalesce concurrent probes of the same executable within one inventory
  // pass (such as Claude and Claude Fable) so both see one stat and one result.
  const inCall = new Map();
  const versionOf = (path) => {
    if (!inCall.has(path)) inCall.set(path, executableVersion(path, ask, sourceEnv));
    return inCall.get(path);
  };
  return Promise.all(sources.map(async (source) => {
    const { mode, method, env: resolved, problem } = sourceConfiguration(source.id, desktop, sourceEnv);
    const own = mode === "on" ? desktop?.sources?.[source.id]?.values ?? {} : {};
    let executable = null;
    const fields = source.fields.map(({ key, kind }) => {
      const value = typeof resolved[key] === "string" ? resolved[key].trim() : "";
      const field = {
        key,
        set: kind === "toggle" ? value === "1" : Boolean(value),
        // "app" when the value comes from the app's own connection settings,
        // "env" when it comes from ~/.usage-hub/env or the launch environment.
        from: value ? (typeof own[key] === "string" && own[key].trim() ? "app" : "env") : null,
      };
      if (PATH_KINDS.has(kind) && value) field.value = value;
      if (kind === "executable" && value) executable ??= value;
      return field;
    });
    const version = executable && mode !== "off" && method !== "passive" && method !== "hybrid" ? await versionOf(executable) : null;
    // What the Sources page needs to explain why a source is off.
    return { id: source.id, mode, fields, version, ...(problem ? { problem } : {}) };
  }));
}
