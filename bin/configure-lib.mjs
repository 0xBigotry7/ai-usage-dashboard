/**
 * Shared implementation of the interactive provider-configuration flows.
 *
 * Lives in bin/ (not scripts/) so the published npm package ships it: the
 * `ai-usage-hub configure` subcommand (bin/cli.mjs) and the source-checkout
 * scripts (scripts/configure-*.mjs) both import these helpers, so npx users
 * and repo users run exactly the same logic.
 *
 * Invariants shared by every flow:
 * - secrets are read through a non-echoing prompt;
 * - values are written only to ~/.usage-hub/env, or to the file named by
 *   USAGE_HUB_ENV_FILE, with file mode 0600 via an atomic rename;
 * - everything else in that file, comments included, is kept;
 * - each flow returns a process exit code instead of exiting, so callers
 *   decide how to terminate.
 */
import {
  chmod,
  mkdir,
  readFile,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { stdin, stdout } from "node:process";
import { parseEnvAssignment } from "../collector/shared.mjs";

export const PROVIDER_ALIASES = {
  openai: "openai-api",
  opencode: "opencode-go",
  copilot: "github-copilot",
};

export const PROVIDER_CONFIGS = {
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
      },
      {
        key: "GITHUB_COPILOT_TOKEN",
        label: "Fine-grained token (Plan: read)",
        secret: true,
      },
      {
        key: "GITHUB_COPILOT_MONTHLY_CREDIT_LIMIT",
        label: "Monthly AI credits limit (optional)",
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

export function stdinIsInteractive() {
  return Boolean(stdin.isTTY) && typeof stdin.setRawMode === "function";
}

/**
 * Prompt on the controlling terminal. Secret fields are never echoed;
 * non-secret fields echo per keystroke and support backspace. Ctrl-C exits
 * the process with the conventional 130.
 */
export function readInput(label, { secret = false, optional = false } = {}) {
  stdout.write(
    `${label}${optional ? " (optional)" : ""}${secret ? " (input hidden)" : ""}: `,
  );
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding("utf8");

  return new Promise((resolvePromise) => {
    let value = "";

    function finish() {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off("data", onData);
      stdout.write("\n");
      resolvePromise(value.trim());
    }

    function onData(chunk) {
      for (const character of chunk) {
        if (character === "\u0003") {
          stdin.setRawMode(false);
          stdout.write("\n");
          process.exit(130);
        }
        if (character === "\r" || character === "\n") {
          finish();
          return;
        }
        if (character === "\u007f" || character === "\b") {
          if (value) {
            value = value.slice(0, -1);
            if (!secret) stdout.write("\b \b");
          }
          continue;
        }
        if (character < " ") continue;
        value += character;
        if (!secret) stdout.write(character);
      }
    }

    stdin.on("data", onData);
  });
}

// The file the collector reads, so what is saved here is what it finds.
export function privateEnvPath(env = process.env) {
  const path = env.USAGE_HUB_ENV_FILE?.trim();
  return path ? resolve(path) : join(homedir(), ".usage-hub", "env");
}

export async function readPrivateFile(path) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    return "";
  }
}

/**
 * The env file's text with some keys changed, or removed where the new value
 * is null. Comments, blank lines and every other key stay as they were. A key
 * set twice ends up on one line, so a replaced secret is really gone.
 */
export function withEnvValues(contents, changes) {
  const pending = new Map(Object.entries(changes));
  const lines = [];
  for (const line of String(contents ?? "").split(/\r?\n/)) {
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
 * Write a private file with owner-only permissions via temp file + atomic
 * rename, so a crash can never leave a partially written credential file.
 */
export async function writePrivateFile(path, contents) {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const tempPath = join(directory, `.env.${process.pid}.${randomUUID()}.tmp`);
  try {
    await writeFile(tempPath, contents, { encoding: "utf8", mode: 0o600 });
    await chmod(tempPath, 0o600);
    await rename(tempPath, path);
  } finally {
    try {
      await unlink(tempPath);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
  await chmod(path, 0o600);
}

export async function saveEnvValues(envPath, changes) {
  await writePrivateFile(envPath, withEnvValues(await readPrivateFile(envPath), changes));
}

/**
 * Interactive flow for the Kimi Code API key. Returns a process exit code.
 */
export async function runConfigureKimi({
  commandHint = "this configuration command",
} = {}) {
  if (!stdinIsInteractive()) {
    console.error(`Run ${commandHint} in an interactive terminal.`);
    return 1;
  }

  const key = await readInput("Paste your Kimi Code API key", { secret: true });
  if (!key) {
    console.error("No API key received; configuration unchanged.");
    return 1;
  }

  await saveEnvValues(privateEnvPath(), { KIMI_CODE_API_KEY: key });
  console.log(
    "Kimi Code API key saved. Wait for the next automatic refresh, or click Refresh on the dashboard.",
  );
  return 0;
}

/**
 * Interactive flow for API-key providers (openai-api, openrouter, deepseek,
 * github-copilot, plus aliases). Returns a process exit code.
 */
export async function runConfigureProvider(
  rawProvider,
  { exampleCommand = "npm run configure:provider -- openrouter" } = {},
) {
  const normalized = rawProvider?.trim().toLowerCase();
  const providerId = PROVIDER_ALIASES[normalized] || normalized;
  const config = PROVIDER_CONFIGS[providerId];

  if (!config) {
    console.error(
      "Choose a provider: openai-api, openrouter, deepseek, opencode-go, or github-copilot.",
    );
    console.error(`Example: ${exampleCommand}`);
    return 1;
  }

  if (!stdinIsInteractive()) {
    console.error("Run this configuration command in an interactive terminal.");
    return 1;
  }

  const envPath = privateEnvPath();
  const values = {};

  console.log(
    `Configuring ${config.name}. Credentials are written only to ${envPath}.`,
  );
  for (const field of config.fields) {
    const value = await readInput(field.label, field);
    if (!value && !field.optional) {
      console.error(`${field.label} cannot be empty; configuration unchanged.`);
      return 1;
    }
    if (value) values[field.key] = value;
  }

  await saveEnvValues(envPath, values);
  console.log(
    `${config.name} configured. A running collector picks it up within a minute, and its card appears on its own.`,
  );
  return 0;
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
    return 1;
  }

  const shouldClear = capacityValue.toLowerCase() === "clear";
  const capacity = Number(capacityValue);
  if (!shouldClear && (!Number.isSafeInteger(capacity) || capacity <= 0)) {
    console.error(
      "Weekly token capacity must be a positive integer, or use clear to remove the calibration.",
    );
    return 1;
  }

  await saveEnvValues(privateEnvPath(env), {
    [capacityKey]: shouldClear ? null : String(capacity),
  });

  if (shouldClear) {
    console.log(`Weekly token capacity calibration cleared for ${provider}.`);
  } else {
    console.log(
      `Weekly token capacity calibration for ${provider} set to ${capacity.toLocaleString("en-US")}.`,
    );
  }
  console.log(
    "Takes effect with the next reading. This value is a display calibration, not an official subscription limit.",
  );
  return 0;
}
