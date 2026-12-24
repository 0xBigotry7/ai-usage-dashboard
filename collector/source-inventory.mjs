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

export function versionFromOutput(text) {
  const match = String(text ?? "").match(/\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.]+)?/);
  return match ? match[0] : null;
}

// `env` is spelled out because the collector's own holds the keys of every
// source: left out, a vendor's binary would inherit all of them. SIGKILL, so
// that one that ignores a polite request can't hold up the Sources page.
export function askVersion(path, env, timeout = 5_000) {
  return new Promise((resolve, reject) => {
    execFile(path, ["--version"], { env, timeout, killSignal: "SIGKILL", maxBuffer: 64 * 1024 }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

async function executableVersion(path, ask, env) {
  let modified;
  try {
    modified = (await stat(path)).mtimeMs;
  } catch {
    return null;
  }
  const cached = versionCache.get(path);
  if (cached?.modified === modified) return cached.version;
  // Claude and Claude Fable share one binary; both wait on the same answer.
  const version = ask(path, clientEnvironment(env)).then(versionFromOutput, () => null);
  versionCache.set(path, { modified, version });
  return version;
}

export async function describeSources(desktop, env, { ask = askVersion } = {}) {
  return Promise.all(sources.map(async (source) => {
    const { mode, method, env: resolved, problem } = sourceConfiguration(source.id, desktop, env);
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
    const version = executable && mode !== "off" && method !== "passive" && method !== "hybrid" ? await executableVersion(executable, ask, env) : null;
    // What the Sources page needs to explain why a source is off.
    return { id: source.id, mode, fields, version, ...(problem ? { problem } : {}) };
  }));
}
