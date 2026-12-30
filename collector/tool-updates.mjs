import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { networkPolicy } from "./network-policy.mjs";
import { readBoundedText } from "./provider-refresh.mjs";
import { clientEnvironment, HUB_VERSION } from "./shared.mjs";

// Whether a newer version of a vendor's command line is out, and the command
// that installs it. Nothing is ever installed from here: the app shows the
// command and the user runs it.
//
// The newest version is the one the way it was installed offers. Homebrew can
// be days behind the vendor, and its command would then do nothing. For a
// program installed in a way that is not known here, nothing is said.

const DAY = 24 * 60 * 60_000;
// After a question that got no answer.
const HOUR = 60 * 60_000;
const TIMEOUT_MS = 5_000;
const MAX_BYTES = 512 * 1024;
const BREW_API = "https://formulae.brew.sh/api";
const NPM = "https://registry.npmjs.org";

const homeOf = (env) => env.HOME || homedir();
const isSet = (value) => /^(1|true|yes|on)$/i.test(String(value ?? "").trim());

async function readJson(path) {
  try {
    const value = JSON.parse(await readFile(path, "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

// The settings and the state of the Claude Code the user works with. A folder
// that is only there for this app's sign-in has none of the user's settings.
function claudeFiles(env) {
  const usual = join(homeOf(env), ".claude");
  const folder = env.CLAUDE_CONFIG_DIR?.trim();
  return !folder || resolve(folder) === usual || folder === env.USAGE_HUB_CLAUDE_SIGNIN_DIR?.trim()
    ? [join(usual, "settings.json"), join(homeOf(env), ".claude.json")]
    : [join(folder, "settings.json"), join(folder, ".claude.json")];
}

// Claude Code's own rules. With DISABLE_UPDATES set, `claude update` refuses.
async function claudeInstall(real, env) {
  const [settings, state] = await Promise.all(claudeFiles(env).map(readJson));
  const set = (key) => isSet(settings.env?.[key]) || isSet(env[key]);
  if (set("DISABLE_UPDATES")) return null;
  const channel = settings.autoUpdatesChannel ?? "latest";
  if (!["latest", "stable"].includes(channel)) return null;
  // A native install writes `autoUpdates: false` itself, to keep an older
  // updater away. It marks that, and goes on updating.
  const refused = state.autoUpdates === false &&
    !(state.installMethod === "native" && state.autoUpdatesProtectedForNative === true);
  const auto = !refused && !set("DISABLE_AUTOUPDATER") && !set("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC");
  return {
    auto,
    tag: channel,
    ...(real.includes("/.local/share/claude/versions/")
      ? { url: `https://downloads.claude.ai/claude-code-releases/${channel}`, read: (text) => text, command: "claude update" }
      : {}),
  };
}

// It only tells about a new version unless its settings say "auto".
async function openCodeInstall(real, env) {
  if (!real.includes("/.opencode/bin/")) return {};
  const folder = join(env.XDG_CONFIG_HOME?.trim() || join(homeOf(env), ".config"), "opencode");
  const texts = await Promise.all(["opencode.json", "opencode.jsonc"].map((name) => readFile(join(folder, name), "utf8").catch(() => "")));
  return {
    auto: texts.some((text) => /(^|[{,])\s*"update"\s*:\s*"auto"/m.test(text)),
    url: "https://opencode.ai/update/api/latest/cli/npm",
    read: (text) => JSON.parse(text).version,
    command: "opencode upgrade",
  };
}

// `brew` and `npm` are the names its packages go by there, `tap` the vendor's
// own Homebrew list. `own` is the vendor's installer: nothing back when it was
// not used, null when no update should be offered at all.
const TOOLS = {
  claude: {
    name: "Claude Code",
    brew: ["claude-code", "claude-code@latest"],
    npm: ["@anthropic-ai/claude-code"],
    own: claudeInstall,
  },
  codex: {
    name: "Codex",
    brew: ["codex"],
    npm: ["@openai/codex"],
    own: (real) => real.includes("/.codex/packages/standalone/")
      ? { url: `${NPM}/@openai%2fcodex/latest`, read: (text) => JSON.parse(text).version, command: "codex update" }
      : {},
  },
  grok: {
    name: "Grok Build",
    brew: ["grok-build"],
    npm: [],
    // It answers for itself, and says whether it updates on its own.
    own: (real) => real.includes("/.grok/")
      ? { ask: ["update", "--check", "--json"], read: (text) => JSON.parse(text).latestVersion,
          readAuto: (text) => JSON.parse(text).autoUpdate === true, command: "grok update" }
      : {},
  },
  antigravity: {
    name: "Antigravity",
    brew: ["antigravity-cli"],
    npm: [],
    own: (real, env) => real.endsWith("/.local/bin/agy")
      ? {
          auto: !isSet(env.AGY_CLI_DISABLE_AUTO_UPDATE),
          url: "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/" +
            `${process.platform}_${process.arch === "x64" ? "amd64" : process.arch}.json`,
          read: (text) => JSON.parse(text).version,
          command: "agy update",
        }
      : {},
  },
  "opencode-local": {
    name: "OpenCode",
    brew: ["opencode", "opencode-v2"],
    tap: "anomalyco/tap",
    npm: ["opencode-ai", "@opencode/cli"],
    own: openCodeInstall,
  },
};
TOOLS["claude-fable"] = TOOLS.claude;

async function brewInstall(tool, folder, kind, name) {
  if (!tool.brew.includes(name)) return null;
  const cask = kind === "Caskroom";
  const receipt = await readJson(cask
    ? join(dirname(folder), ".metadata", "INSTALL_RECEIPT.json")
    : join(folder, "INSTALL_RECEIPT.json"));
  const tap = receipt.source?.tap;
  if (cask) {
    // "1.6.5,6320729260687360": the vendor's build number follows the comma.
    return tap === "homebrew/cask"
      ? { url: `${BREW_API}/cask/${name}.json`, read: (text) => JSON.parse(text).version.split(",")[0], command: `brew upgrade --cask ${name}` }
      : null;
  }
  const command = `brew upgrade ${name}`;
  if (tap === "homebrew/core") {
    return { url: `${BREW_API}/formula/${name}.json`, read: (text) => JSON.parse(text).versions.stable, command };
  }
  if (tap && tap === tool.tap) {
    const [owner, list] = tap.split("/");
    return {
      url: `https://raw.githubusercontent.com/${owner}/homebrew-${list}/HEAD/${name}.rb`,
      read: (text) => /^\s*version "([^"]+)"/m.exec(text)?.[1],
      command,
    };
  }
  return null;
}

// How the program at `path` was installed: where its newest version is asked
// and the command that updates it. Null when that is not known.
export async function installation(id, path, env = process.env) {
  const tool = TOOLS[id];
  if (!tool) return null;
  let real;
  try {
    real = await realpath(path);
  } catch {
    return null;
  }
  const brewed = /^(.*\/(Cellar|Caskroom)\/([^/]+)\/[^/]+)\//.exec(real);
  if (brewed) return brewInstall(tool, brewed[1], brewed[2], brewed[3]);
  const own = await tool.own(real, env);
  if (!own) return null;
  // Volta and mise keep npm packages too, and update them their own way.
  const packaged = /\/lib\/node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(real)?.[1];
  if (packaged && !/\/(\.volta|mise)\//.test(real)) {
    const tag = own.tag ?? "latest";
    return tool.npm.includes(packaged)
      ? { auto: own.auto, url: `${NPM}/${packaged.replace("/", "%2f")}/${tag}`,
          read: (text) => JSON.parse(text).version, command: `npm install -g ${packaged}@${tag}` }
      : null;
  }
  return own.command ? own : null;
}

// OpenCode has no setting that says where its program is. Two different ones
// leave open which is used, so neither is taken.
export async function findOpenCode(env = process.env) {
  const home = homeOf(env);
  const folders = [join(home, ".opencode", "bin"), join(home, ".local", "bin"), ...(env.PATH ?? "").split(delimiter)];
  const found = new Map();
  for (const folder of new Set(folders.filter((folder) => folder.startsWith("/")))) {
    const path = join(folder, "opencode");
    try {
      const real = await realpath(path);
      if ((await stat(real)).isFile() && !found.has(real)) found.set(real, path);
    } catch {
      // Not in this folder.
    }
  }
  return found.size === 1 ? [...found.values()][0] : null;
}

// Released versions only. A preview is ahead of them, or comes with another
// app that updates it.
function numbers(version) {
  const match = /^v?(\d+)\.(\d+)(?:\.(\d+))?$/.exec(String(version ?? "").trim());
  return match ? match.slice(1).map((part) => Number(part ?? 0)) : null;
}

export function isNewer(latest, installed) {
  const [a, b] = [numbers(latest), numbers(installed)];
  if (!a || !b) return false;
  const at = a.findIndex((part, index) => part !== b[index]);
  return at >= 0 && a[at] > b[at];
}

async function fetchText(url, fetchImpl) {
  const response = await fetchImpl(url, {
    redirect: "error",
    cache: "no-store",
    headers: { "User-Agent": `AI-Usage-Dashboard/${HUB_VERSION}` },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) {
    await response.body?.cancel?.().catch(() => {});
    throw new Error(`HTTP ${response.status}`);
  }
  return readBoundedText(response, MAX_BYTES);
}

function askTool(path, args, env) {
  return new Promise((resolve, reject) => {
    execFile(path, args, { env, timeout: TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: MAX_BYTES }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

// Remembers the answers in ~/.usage-hub/tool-updates.json, so that starting
// the collector again does not ask again on the same day.
export function createToolUpdates({
  env = process.env,
  now = Date.now,
  allowed = () => networkPolicy().vendors,
  fetchImpl = fetch,
  run = askTool,
} = {}) {
  const file = join(homeOf(env), ".usage-hub", "tool-updates.json");
  const pending = new Map();
  let known = null;
  let saving = Promise.resolve();

  async function save() {
    const staging = `${file}.tmp-${randomUUID()}`;
    try {
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      await writeFile(staging, JSON.stringify(known), { flag: "wx", mode: 0o600 });
      await rename(staging, file);
    } catch {
      // Asked again after the next start, no more than that.
      await rm(staging, { force: true }).catch(() => {});
    }
  }

  async function ask(key, install, path, sourceEnv) {
    const entry = { ...known[key], askedAt: now(), answered: false };
    try {
      const text = install.url
        ? await fetchText(install.url, fetchImpl)
        : await run(path, install.ask, clientEnvironment(sourceEnv));
      const latest = String(install.read(text) ?? "").trim();
      if (!numbers(latest)) throw new Error("not a released version");
      Object.assign(entry, { latest, answered: true }, install.readAuto ? { auto: install.readAuto(text) } : {});
    } catch {
      // No answer, or not one this knows how to read. What was known stands.
    }
    known[key] = entry;
    saving = saving.then(save);
    await saving;
  }

  async function newest(id, install, path, sourceEnv) {
    known ??= readJson(file).then((saved) => (known = saved));
    await known;
    const key = install.url ?? [id, ...install.ask].join(" ");
    const entry = known[key];
    const age = now() - (entry?.askedAt ?? 0);
    const due = !(age >= 0 && age < (entry?.answered ? DAY : HOUR));
    if (due && allowed()) {
      if (!pending.has(key)) {
        pending.set(key, ask(key, install, path, sourceEnv).finally(() => pending.delete(key)));
      }
      await pending.get(key);
    }
    return known[key];
  }

  // `auto` is a tool that will update itself: the app then leaves its cards
  // alone and says it in Sources only.
  return async function toolUpdate(id, path, installed, sourceEnv = env) {
    if (!numbers(installed)) return null;
    const install = await installation(id, path, sourceEnv);
    if (!install) return null;
    const answer = await newest(id, install, path, sourceEnv);
    if (!isNewer(answer?.latest, installed)) return null;
    return {
      name: TOOLS[id].name,
      installed,
      latest: answer.latest,
      command: install.command,
      auto: (install.readAuto ? answer.auto : install.auto) === true,
    };
  };
}
