/**
 * Pure argument-parsing helpers for the burnrings CLI.
 *
 * Kept free of side effects and of any imports beyond node:util so the
 * logic can be unit-tested without spawning processes.
 */
import { parseArgs } from "node:util";

export const MINIMUM_NODE_VERSION = "22.13.0";

export const CLI_COMMANDS = [
  "start",
  "collector",
  "menubar",
  "configure",
  "status",
  "agy-statusline",
  "claude-statusline",
  "doctor",
  "inspect-outbound",
  "agent",
];

/**
 * Configure targets accepted by `burnrings configure <target>`.
 * Aliases (openai, copilot) are resolved by the shared configure flows.
 */
export const CONFIGURE_TARGETS = [
  "kimi",
  "openai-api",
  "openai",
  "openrouter",
  "deepseek",
  "opencode-go",
  "opencode",
  "github-copilot",
  "copilot",
  "zai",
  "minimax",
  "volcengine",
  "alibaba",
  "relay",
  "capacity",
];

/**
 * Compare two dotted numeric versions ("22.13.0"). Returns a negative
 * number, zero, or a positive number like a comparator.
 */
export function compareVersions(a, b) {
  const left = String(a).split(".").map((part) => Number.parseInt(part, 10) || 0);
  const right = String(b).split(".").map((part) => Number.parseInt(part, 10) || 0);
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    const difference = (left[i] ?? 0) - (right[i] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

export function meetsNodeRequirement(actual, minimum = MINIMUM_NODE_VERSION) {
  return compareVersions(actual, minimum) >= 0;
}

/**
 * Parse CLI argv (already stripped of the node binary and script path).
 *
 * Returns `{ command, commandArgs, help, version, open, json, port, error }` where
 * `error` is a message string when the input is invalid, and `command`
 * defaults to "start". Only `configure` and `claude-statusline` accept extra
 * positional arguments; they are returned untouched in `commandArgs`.
 */
export function parseCliArgs(argv) {
  // Pass all `burnrings agent ...` flags and subcommands straight through to
  // `bin/agent-lib.mjs` without top-level parseArgs rejecting agent options.
  if (Array.isArray(argv) && argv[0] === "agent") {
    return {
      command: "agent",
      commandArgs: argv.slice(1),
      help: false,
      version: false,
      open: true,
      json: false,
      port: null,
      error: null,
    };
  }

  // Allow negative numeric arguments for `configure capacity <provider> <value>`
  // (e.g. `-100`, `-0.5`, `-10M`) to reach domain validation instead of failing
  // parseArgs as unknown short flags like `-1`.
  let parseInput = argv;
  let restoredNegativeArgs = null;
  if (Array.isArray(argv) && argv[0] === "configure") {
    const placeholders = new Map();
    let counter = 0;
    parseInput = argv.map((arg, index) => {
      if (index > 0 && typeof arg === "string" && /^-(?:\d|\.\d)/.test(arg)) {
        let token = `__USAGE_HUB_NEG_${counter++}__`;
        while (argv.includes(token)) {
          token = `__USAGE_HUB_NEG_${counter++}__`;
        }
        placeholders.set(token, arg);
        return token;
      }
      return arg;
    });
    if (placeholders.size > 0) restoredNegativeArgs = placeholders;
  }

  let parsed;
  try {
    parsed = parseArgs({
      args: parseInput,
      options: {
        help: { type: "boolean", short: "h", default: false },
        version: { type: "boolean", short: "v", default: false },
        "no-open": { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        port: { type: "string" },
      },
      allowPositionals: true,
      strict: true,
    });
  } catch (error) {
    return {
      command: null,
      commandArgs: [],
      help: false,
      version: false,
      open: true,
      json: false,
      port: null,
      // Node's own sentence for this goes on to explain "--", which no
      // command here takes.
      error:
        error.code === "ERR_PARSE_ARGS_UNKNOWN_OPTION"
          ? error.message.split(". ")[0]
          : error.message,
    };
  }

  const { values } = parsed;
  const positionals = restoredNegativeArgs
    ? parsed.positionals.map((arg) => restoredNegativeArgs.get(arg) ?? arg)
    : parsed.positionals;
  const result = {
    command: "start",
    commandArgs: [],
    help: Boolean(values.help),
    version: Boolean(values.version),
    open: !values["no-open"],
    json: Boolean(values.json),
    port: null,
    error: null,
  };
  if (positionals.length > 0) {
    // Written as a command, the two flags are what was meant.
    if (positionals.length === 1 && ["help", "version"].includes(positionals[0])) {
      result[positionals[0]] = true;
      return result;
    }
    if (!CLI_COMMANDS.includes(positionals[0])) {
      result.command = null;
      result.error = `Unknown command: ${positionals[0]}`;
      return result;
    }
    result.command = positionals[0];
    if (result.command === "configure") {
      result.commandArgs = positionals.slice(1);
    } else if (result.command === "claude-statusline" && positionals.length === 2 && ["on", "off"].includes(positionals[1])) {
      result.commandArgs = [positionals[1]];
    } else if (positionals.length > 1) {
      result.command = null;
      result.error = `Unexpected extra argument: ${positionals[1]}`;
      return result;
    }
  }

  if (!result.help && !result.version) {
    if (values["no-open"] && result.command !== "start") {
      result.command = null;
      result.error = "--no-open is only supported with the start command";
      return result;
    }
    if (
      values.json &&
      result.command !== "doctor" &&
      result.command !== "status" &&
      result.command !== "inspect-outbound"
    ) {
      result.command = null;
      result.error = "--json is only supported with the status, doctor, and inspect-outbound commands";
      return result;
    }
    if (values.port !== undefined) {
      if (result.command !== "inspect-outbound") {
        result.command = null;
        result.error = "--port is only supported with the inspect-outbound command";
        return result;
      }
      const trimmedPort = values.port.trim();
      const parsedPort = /^\d+$/.test(trimmedPort) ? Number(trimmedPort) : NaN;
      if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
        result.command = null;
        result.error = `--port must be a whole number from 1 to 65535, not "${values.port}"`;
        return result;
      }
      result.port = parsedPort;
    }
  }

  return result;
}
