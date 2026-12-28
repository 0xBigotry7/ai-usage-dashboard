/**
 * Shared implementation of the interactive provider-configuration flows.
 *
 * Lives in bin/ (not scripts/) so the published npm package ships it: the
 * `burnrings configure` subcommand (bin/cli.mjs) and the source-checkout
 * scripts (scripts/configure-*.mjs) both import these helpers, so npx users
 * and repo users run exactly the same logic.
 *
 * Invariants shared by every flow:
 * - a secret typed on a terminal is not echoed;
 * - values are written only to ~/.usage-hub/env, or to the file named by
 *   USAGE_HUB_ENV_FILE, with file mode 0600 via an atomic rename;
 * - everything else in that file, comments included, is kept;
 * - each flow returns a process exit code instead of exiting, so callers
 *   decide how to terminate.
 */
import { constants as fsConstants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { BAILIAN_CLI_PATH } from "../collector/private-env.mjs";
import { parseEnvAssignment, resolveHomePath } from "../collector/shared.mjs";

const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_PRIVATE_FILE_BYTES = 1_048_576;

export const PROVIDER_ALIASES = {
  openai: "openai-api",
  opencode: "opencode-go",
  copilot: "github-copilot",
};

export const PROVIDER_CONFIGS = {
  kimi: {
    name: "Kimi Code",
    fields: [
      {
        key: "KIMI_CODE_API_KEY",
        label: "Kimi Code API key",
        secret: true,
      },
    ],
  },
  "openai-api": {
    name: "OpenAI API",
    fields: [
      {
        key: "OPENAI_ADMIN_KEY",
        label: "OpenAI Admin API Key",
        secret: true,
      },
    ],
  },
  openrouter: {
    name: "OpenRouter",
    fields: [
      {
        key: "OPENROUTER_API_KEY",
        label: "OpenRouter API Key",
        secret: true,
      },
    ],
  },
  deepseek: {
    name: "DeepSeek API",
    fields: [
      {
        key: "DEEPSEEK_API_KEY",
        label: "DeepSeek API Key",
        secret: true,
      },
    ],
  },
  "opencode-go": {
    name: "OpenCode Go",
    fields: [
      {
        key: "OPENCODE_GO_API_KEY",
        label: "OpenCode Go API Key",
        secret: true,
      },
    ],
  },
  "github-copilot": {
    name: "GitHub Copilot",
    fields: [
      {
        key: "GITHUB_COPILOT_USERNAME",
        label: "GitHub username",
        secret: false,
        // An account an enterprise manages ends in "_" and its short code.
        accepts: /^[a-z\d](?:[a-z\d_-]{0,37}[a-z\d])?$/i,
        expects: "a GitHub user name: letters, digits, hyphens and underscores",
      },
      {
        key: "GITHUB_COPILOT_TOKEN",
        label: "Fine-grained token (Plan: read)",
        secret: true,
      },
      {
        key: "GITHUB_COPILOT_MONTHLY_CREDIT_LIMIT",
        label: "Monthly AI credits limit",
        secret: false,
        optional: true,
        accepts: /^(?:\d+\.?\d*|\.\d+)$/,
        expects: "a number, such as 300",
      },
    ],
  },
  zai: {
    name: "Z.AI / GLM",
    fields: [
      {
        key: "ZAI_API_KEY",
        label: "Z.AI / BigModel API key",
        secret: true,
      },
      {
        key: "ZAI_API_REGION",
        label: "Region (global or bigmodel-cn)",
        secret: false,
        optional: true,
        accepts: /^(?:global|bigmodel-cn|bigmodel|cn)$/i,
        expects: "global or bigmodel-cn",
      },
    ],
  },
  minimax: {
    name: "MiniMax",
    fields: [
      {
        key: "MINIMAX_CODING_API_KEY",
        label: "MiniMax API key",
        secret: true,
      },
      {
        key: "MINIMAX_API_REGION",
        label: "Region (auto, en, or cn)",
        secret: false,
        optional: true,
        accepts: /^(?:auto|en|cn|global|china)$/i,
        expects: "auto, en, or cn",
      },
      {
        key: "MINIMAX_BILLING_MODE",
        label: "Billing mode (plan or api)",
        secret: false,
        optional: true,
        accepts: /^(?:plan|api)$/i,
        expects: "plan or api",
      },
    ],
  },
  volcengine: {
    name: "Volcengine Ark",
    fields: [
      {
        key: "VOLCENGINE_ACCESS_KEY_ID",
        label: "Volcengine Access Key ID (AKLT...)",
        secret: false,
        accepts: /^AKLT[A-Za-z0-9_-]{4,}$/i,
        expects: "a Volcengine Access Key ID starting with AKLT",
      },
      {
        key: "VOLCENGINE_SECRET_ACCESS_KEY",
        label: "Volcengine Secret Access Key",
        secret: true,
      },
    ],
  },
  alibaba: {
    name: "Alibaba Bailian",
    fields: [
      {
        key: "USAGE_HUB_BL_BIN",
        label: "Alibaba Bailian CLI (bl) path",
        secret: false,
        optional: true,
        accepts: BAILIAN_CLI_PATH,
        expects: "an absolute path to bl, such as ~/.local/bin/bl",
      },
      {
        key: "ALIBABA_BAILIAN_MODE",
        label: "Mode (cn-personal, intl-personal, cn, or intl)",
        secret: false,
        accepts: /^(?:cn-personal|intl-personal|cn|intl)$/i,
        expects: "cn-personal, intl-personal, cn, or intl",
      },
    ],
  },
  relay: {
    name: "API Relay",
    fields: [
      {
        key: "RELAY_ADAPTER",
        label: "Adapter (newapi-account, newapi-token, oneapi-billing, sub2api, or custom)",
        secret: false,
        accepts: /^(?:newapi-account|newapi-token|oneapi-billing|sub2api|custom)$/i,
        expects: "newapi-account, newapi-token, oneapi-billing, sub2api, or custom",
      },
      {
        key: "RELAY_BASE_URL",
        label: "Relay base URL (https://...)",
        secret: false,
        accepts: /^https?:\/\/[^\s/?#]+(?:\/[^\s?#]*)?$/i,
        expects: "an http(s):// base URL without query string or fragment",
      },
      {
        key: "RELAY_API_KEY",
        label: "Relay API key / token",
        secret: true,
      },
      {
        key: "RELAY_USER_ID",
        label: "Relay user ID (New-Api-User)",
        secret: false,
        optional: true,
      },
      {
        key: "RELAY_NAME",
        label: "Display name",
        secret: false,
        optional: true,
      },
    ],
  },
};

export const CAPACITY_KEYS = {
  codex: "USAGE_HUB_CODEX_WEEKLY_TOKEN_CAPACITY",
  kimi: "USAGE_HUB_KIMI_WEEKLY_TOKEN_CAPACITY",
};

/**
 * Asks its questions on the terminal, where the line editor takes care of
 * arrow keys, Ctrl-U and pasted text, so that none of them ends up in a saved
 * key, and where a secret is not echoed. Without a terminal each answer is one
 * line of input. Ctrl-C exits the process with the conventional 130.
 */
export function openPrompt({ input = stdin, output = stdout } = {}) {
  const terminal = Boolean(input.isTTY);
  let hidden = false;
  const screen = new Writable({
    write(chunk, _encoding, done) {
      if (!hidden) output.write(chunk);
      done();
    },
  });
  const reader = createInterface({
    input,
    output: screen,
    terminal,
    // The up arrow must not bring an earlier answer back into a later one.
    historySize: 0,
  });
  // Answers that come before their question, pasted or piped together, wait
  // here for it.
  const lines = reader[Symbol.asyncIterator]();
  // What is typed ahead of the next question may be the secret it asks for.
  reader.on("line", () => {
    hidden = true;
  });
  reader.on("SIGINT", () => {
    reader.close();
    output.write("\n");
    process.exit(130);
  });

  return {
    /** The answer, trimmed; empty when there is none or the input has ended. */
    async ask(label, { secret = false } = {}) {
      const question = `${label}${secret && terminal ? " (input hidden)" : ""}: `;
      // prompt() redraws any partial line a paste has already supplied,
      // including a hidden answer, and can reset the cursor to the start.
      // Write just the label and leave editing and the cursor to readline.
      hidden = secret;
      reader.setPrompt(question);
      output.write(question);
      reader.resume();
      const { value = "" } = await lines.next();
      // The Enter that ended the answer was not shown.
      if (secret || !terminal) output.write("\n");
      return value.trim();
    },
    close() {
      reader.close();
    },
  };
}

// The file the collector reads, so what is saved here is what it finds.
export function privateEnvPath(env = process.env) {
  const path = env.USAGE_HUB_ENV_FILE?.trim();
  return path ? resolveHomePath(path) : join(homedir(), ".usage-hub", "env");
}

function assertOwnedByCurrentUser(fileStat) {
  if (
    typeof process.getuid === "function" &&
    fileStat.uid !== process.getuid()
  ) {
    throw new Error("Refusing to access a file not owned by the current user");
  }
}

async function resolvePrivateTarget(filePath) {
  let linkStat;
  try {
    linkStat = await lstat(filePath);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  assertOwnedByCurrentUser(linkStat);
  if (linkStat.isSymbolicLink()) {
    let resolved;
    try {
      resolved = await realpath(filePath);
    } catch (error) {
      if (error?.code === "ENOENT") {
        // Dangling symlink: never follow it to create a file elsewhere.
        return { target: filePath, stat: null, danglingSymlink: true };
      }
      throw error;
    }
    const targetStat = await stat(resolved);
    if (!targetStat.isFile()) {
      throw new Error("Refusing to follow a symlink that does not point to a regular file");
    }
    assertOwnedByCurrentUser(targetStat);
    return { target: resolved, stat: targetStat, danglingSymlink: false };
  }
  if (!linkStat.isFile()) {
    throw new Error("Target path is not a regular file");
  }
  return { target: filePath, stat: linkStat, danglingSymlink: false };
}

export async function readPrivateFile(path) {
  const info = await resolvePrivateTarget(path);
  if (!info || info.danglingSymlink) return "";
  if (info.stat.size > MAX_PRIVATE_FILE_BYTES) {
    throw new Error("Private configuration file exceeds maximum supported size");
  }
  return readFile(info.target, "utf8");
}

/**
 * The env file's text with some keys changed, or removed where the new value
 * is null. Comments, blank lines and every other key stay as they were. A key
 * set twice ends up on one line, so a replaced secret is really gone.
 *
 * Refuses invalid keys and control characters (newlines, CR, NUL) so no caller
 * can inject extra assignments into ~/.usage-hub/env.
 */
export function withEnvValues(contents, changes) {
  for (const [key, value] of Object.entries(changes)) {
    if (!ENV_KEY_PATTERN.test(key)) {
      throw new RangeError(`Invalid environment variable name: ${key}`);
    }
    if (value !== null) {
      if (typeof value !== "string" || /\p{Cc}/u.test(value)) {
        throw new RangeError(
          `Invalid value for ${key}: control characters are not allowed.`,
        );
      }
    }
  }
  const pending = new Map(Object.entries(changes));
  const lines = [];
  for (const line of String(contents ?? "").split(/\r\n|\n|\r/)) {
    const key = parseEnvAssignment(line)?.key;
    if (key === undefined || !Object.hasOwn(changes, key)) {
      lines.push(line);
    } else if (pending.has(key)) {
      const exported = /^\s*export\s/.test(line) ? "export " : "";
      if (pending.get(key) !== null) lines.push(`${exported}${key}=${pending.get(key)}`);
      pending.delete(key);
    }
  }
  while (lines.at(-1) === "") lines.pop();
  for (const [key, value] of pending) {
    if (value !== null) lines.push(`${key}=${value}`);
  }
  return lines.length ? `${lines.join("\n")}\n` : "";
}

/**
 * Write a private file with owner-only permissions via an exclusively created
 * 0600 temp file (O_EXCL | O_NOFOLLOW) + fchmod + atomic rename, so neither a
 * crash nor a symlink race can leave a partially written or world-readable
 * credential file.
 */
export async function writePrivateFile(path, contents) {
  // A user-owned symlink to a user-owned regular file is followed so that the
  // target file changes and the link stays intact; unsafe or dangling symlinks
  // are never followed.
  const info = await resolvePrivateTarget(path);
  const destination = info ? info.target : path;
  const directory = dirname(destination);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const tempPath = join(directory, `.env.${process.pid}.${randomUUID()}.tmp`);
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    (fsConstants.O_NOFOLLOW ?? 0);
  let handle = null;
  try {
    handle = await open(tempPath, flags, 0o600);
    await handle.chmod(0o600);
    await handle.writeFile(contents, "utf8");
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(tempPath, destination);
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // Ignore close failure on cleanup.
      }
    }
    // Gone already when the rename went through.
    await rm(tempPath, { force: true });
  }
}

// True when the file was written. A folder that cannot be written to, or a path
// that is a folder, is the user's to put right: one line says which.
export async function saveEnvValues(envPath, changes) {
  try {
    await writePrivateFile(envPath, withEnvValues(await readPrivateFile(envPath), changes));
    return true;
  } catch (error) {
    console.error(`Could not save ${envPath}: ${error.message}`);
    return false;
  }
}

/**
 * Asks for a provider's key and the like (kimi, openai-api, openrouter,
 * deepseek, opencode-go, github-copilot, plus aliases) and saves the answers.
 * Returns a process exit code.
 */
export async function runConfigureProvider(
  rawProvider,
  { exampleCommand = "npm run configure:provider -- openrouter", prompt = openPrompt() } = {},
) {
  const normalized = rawProvider?.trim().toLowerCase();
  const providerId = PROVIDER_ALIASES[normalized] || normalized;
  const config = PROVIDER_CONFIGS[providerId];

  try {
    if (!config) {
      console.error(
        "Choose a provider: kimi, openai-api, openrouter, deepseek, opencode-go, github-copilot, zai, minimax, volcengine, alibaba, or relay.",
      );
      console.error(`Example: ${exampleCommand}`);
      return 2;
    }

    const envPath = privateEnvPath();
    const values = {};

    console.log(
      `Configuring ${config.name}. Credentials are written only to ${envPath}.`,
    );
    for (const field of config.fields) {
      const value = await prompt.ask(
        field.optional
          ? `${field.label} (optional: leave blank to keep what is saved, "none" removes it)`
          : field.label,
        field,
      );
      if (/\p{Cc}/u.test(value)) {
        console.error("Unexpected control character in input. Configuration unchanged.");
        return 1;
      }
      const emptySecretQuotes =
        field.secret && (value === '""' || value === "''");
      if ((!value || emptySecretQuotes) && !field.optional) {
        console.error(`${field.label} cannot be empty; configuration unchanged.`);
        return 1;
      }
      if (field.optional && value.toLowerCase() === "none") {
        values[field.key] = null;
      } else if (value && field.accepts && !field.accepts.test(value)) {
        console.error(`${field.label} must be ${field.expects}; configuration unchanged.`);
        return 1;
      } else if (value) {
        values[field.key] = value;
      }
    }

    if (!(await saveEnvValues(envPath, values))) return 1;
    console.log(
      `${config.name} configured. A running collector picks it up within a minute, and its card appears on its own.`,
    );
    return 0;
  } finally {
    prompt.close();
  }
}

const TOKEN_UNITS = { k: 1e3, m: 1e6, b: 1e9 };

/**
 * A count of tokens as people write one: digits, with "," or "_" between
 * groups if they like, and K, M or B for thousands, millions or billions.
 * Null for anything else, and for what JavaScript cannot count exactly.
 */
export function parseTokenCount(text) {
  const match = /^(\d[\d,_]*)([kmb]?)$/i.exec(text);
  if (!match) return null;
  const count =
    Number(match[1].replace(/[,_]/g, "")) * (TOKEN_UNITS[match[2].toLowerCase()] ?? 1);
  return Number.isSafeInteger(count) && count > 0 ? count : null;
}

/**
 * Non-interactive flow recording a weekly token-capacity calibration.
 * Preserves comments and unrelated lines in the env file. Returns a process
 * exit code.
 */
export async function runConfigureCapacity(
  rawProvider,
  rawCapacity,
  {
    usageCommand = "npm run configure:capacity -- <codex|kimi> <weekly token capacity|clear>",
    env = process.env,
  } = {},
) {
  const provider = rawProvider?.trim().toLowerCase();
  const capacityValue = rawCapacity?.trim();
  const capacityKey = CAPACITY_KEYS[provider];

  if (!capacityKey || !capacityValue) {
    console.error(`Usage: ${usageCommand}`);
    return 2;
  }

  const shouldClear = capacityValue.toLowerCase() === "clear";
  const capacity = parseTokenCount(capacityValue);
  if (!shouldClear && capacity === null) {
    console.error(
      "Weekly token capacity must be a whole number above zero, such as 10000000, 10,000,000 or 10M; or use clear to remove the calibration.",
    );
    return 2;
  }

  const saved = await saveEnvValues(privateEnvPath(env), {
    [capacityKey]: shouldClear ? null : String(capacity),
  });
  if (!saved) return 1;

  if (shouldClear) {
    console.log(`Weekly token capacity calibration cleared for ${provider}.`);
  } else {
    console.log(
      `Weekly token capacity calibration for ${provider} set to ${capacity.toLocaleString("en-US")}.`,
    );
  }
  console.log(
    "A running collector shows it within five minutes. This value is a display calibration, not an official subscription limit.",
  );
  return 0;
}
