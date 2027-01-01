import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseEnvAssignment, resolveHomePath } from "./shared.mjs";

const MAX_ENV_FILE_BYTES = 1_048_576;

// The private env file may set only these keys; anything else in it is
// ignored so a stray line cannot change PATH, HOME or Node behaviour.
const PRIVATE_ENV_KEYS = new Set([
  // Only the fields written by the five new configure flows.
  "ZAI_API_KEY",
  "ZAI_API_REGION",
  "MINIMAX_CODING_API_KEY",
  "MINIMAX_API_REGION",
  "MINIMAX_BILLING_MODE",
  "VOLCENGINE_ACCESS_KEY_ID",
  "VOLCENGINE_SECRET_ACCESS_KEY",
  "USAGE_HUB_BL_BIN",
  "ALIBABA_BAILIAN_MODE",
  "RELAY_ADAPTER",
  "RELAY_BASE_URL",
  "RELAY_API_KEY",
  "RELAY_USER_ID",
  "RELAY_NAME",
  "USAGE_HUB_MUSE_FILE",
  "DEEPSEEK_API_KEY",
  "GITHUB_COPILOT_MONTHLY_CREDIT_LIMIT",
  "GITHUB_COPILOT_TOKEN",
  "GITHUB_COPILOT_USERNAME",
  "KIMI_CODE_API_KEY",
  "KIMI_CODE_BASE_URL",
  "KIMI_CODE_HOME",
  "OPENAI_ADMIN_KEY",
  "OPENROUTER_API_KEY",
  "OPENCODE_GO_API_KEY",
  "USAGE_HUB_DISABLE_PROVIDERS",
  "USAGE_HUB_AUTO_DISCOVERY",
  "USAGE_HUB_PROVIDERS",
  "USAGE_HUB_FLEET_SECRET",
  "USAGE_HUB_LEAGUE_RETAIN",
  "USAGE_HUB_PUSH_TOKEN",
  "USAGE_HUB_PUSH_URL",
  "USAGE_HUB_CLOUD_URL",
  "USAGE_HUB_VIEW_CODE_FILE",
  "USAGE_HUB_CODEX_WEEKLY_TOKEN_CAPACITY",
  "USAGE_HUB_KIMI_WEEKLY_TOKEN_CAPACITY",
  "USAGE_HUB_CODEX_LOG_ESTIMATE",
  "USAGE_HUB_CODEX_DISCOVER_PROFILES",
  "USAGE_HUB_CLAUDE_LOG_ESTIMATE",
  "USAGE_HUB_GROK_LOG_ESTIMATE",
  "USAGE_HUB_MCODE_LOG_ESTIMATE",
  "USAGE_HUB_SCAN_IN_PROCESS",
  "USAGE_HUB_ANTIGRAVITY_QUOTA_FILE",
  "USAGE_HUB_KIMI_QUOTA_FILE",
  "USAGE_HUB_CLAUDE_QUOTA_FILE",
  "USAGE_HUB_CLAUDE_OAUTH_USAGE",
  "USAGE_HUB_CLAUDE_BIN",
  "USAGE_HUB_CLAUDE_SIGNIN_DIR",
  "USAGE_HUB_CODEX_BIN",
  "USAGE_HUB_GROK_BIN",
  "USAGE_HUB_AGY_BIN",
  "USAGE_HUB_ANTIGRAVITY_PLAN",
  "USAGE_HUB_BRAND_NAME",
  "USAGE_HUB_BRAND_MARK",
  "USAGE_HUB_DB",
]);

// An omitted command uses the adapter's normal bl lookup. A supplied path
// must name bl explicitly, never an unrelated program or a relative path.
export const BAILIAN_CLI_PATH = /^~?\/(?:[^/]+\/)*bl$/;

// A relay can point at a user-selected server. Keep its address and credentials
// together when layering the private file over launch values or desktop settings
// over the file. A partial connection must not inherit another account's token.
export function isolateRelayOverrides(values) {
  if (!Object.hasOwn(values, "RELAY_BASE_URL") && !Object.hasOwn(values, "RELAY_API_KEY")) return;
  values.RELAY_BASE_URL ??= "";
  values.RELAY_API_KEY ??= "";
  values.RELAY_USER_ID ??= "";
  values.RELAY_REFRESH_TOKEN = "";
}

// Per environment object: the values it held before the file overrode them,
// so a line removed from the file takes effect on the next reload instead of
// at the next restart.
const overriddenValues = new WeakMap();
const warnedPushMismatch = new WeakSet();
// Why the file could not be read last time, per env object. It is read on
// every cycle, and a fault that stays is worth one line, not one a minute.
const readFailures = new WeakMap();

function pushConfiguration(env, overridden) {
  const url = env.USAGE_HUB_PUSH_URL?.trim();
  const token = env.USAGE_HUB_PUSH_TOKEN?.trim();
  const fileUrl = overridden.has("USAGE_HUB_PUSH_URL");
  const fileToken = overridden.has("USAGE_HUB_PUSH_TOKEN");
  if (url && token && fileUrl !== fileToken) {
    if (!warnedPushMismatch.has(env)) {
      console.warn("Cloud sync skipped: USAGE_HUB_PUSH_URL and USAGE_HUB_PUSH_TOKEN must come from the same source.");
      warnedPushMismatch.add(env);
    }
    return null;
  }
  warnedPushMismatch.delete(env);
  if (!url || !token || /\p{Cc}/u.test(url) || /\p{Cc}/u.test(token)) {
    return null;
  }
  return { url, token };
}

// Shared by the collector and the Claude status-line helper so both resolve
// the same settings from the same file.
export async function loadPrivateEnvironment(env = process.env) {
  const overridden = overriddenValues.get(env) ?? new Map();
  const rawPath = env.USAGE_HUB_ENV_FILE?.trim();
  const path = rawPath
    ? resolveHomePath(rawPath)
    : join(homedir(), ".usage-hub", "env");
  let contents;
  try {
    const info = await stat(path);
    if (!info.isFile()) {
      throw new Error("Private env path is not a regular file");
    }
    if (info.size > MAX_ENV_FILE_BYTES) {
      throw new Error("Private env file exceeds maximum supported size");
    }
    if (typeof process.getuid === "function" && info.uid !== process.getuid()) {
      throw new Error("Private env file is not owned by the current user");
    }
    contents = await readFile(path, "utf8");
    readFailures.delete(env);
  } catch (error) {
    if (error?.code !== "ENOENT") {
      if (error.message !== readFailures.get(env)) {
        console.warn(`Cannot read private env file: ${error.message}`);
      }
      readFailures.set(env, error.message);
      return pushConfiguration(env, overridden);
    }
    readFailures.delete(env);
    contents = "";
  }
  overriddenValues.set(env, overridden);
  const values = Object.create(null);
  for (const rawLine of contents.split(/\r\n|\n|\r/)) {
    const assignment = parseEnvAssignment(rawLine);
    if (!assignment || !PRIVATE_ENV_KEYS.has(assignment.key)) continue;
    if (/\p{Cc}/u.test(assignment.value)) continue;
    values[assignment.key] = assignment.value;
  }
  if (values.USAGE_HUB_BL_BIN && !BAILIAN_CLI_PATH.test(values.USAGE_HUB_BL_BIN)) {
    // Do not silently switch to another bl on PATH on a bad override.
    delete values.USAGE_HUB_BL_BIN;
    delete values.ALIBABA_BAILIAN_MODE;
  }
  isolateRelayOverrides(values);
  for (const [key, value] of Object.entries(values)) {
    if (!overridden.has(key)) overridden.set(key, env[key]);
    // No shell reads this file, so nothing else would expand "~" or "~/".
    env[key] = value === "~" || value.startsWith("~/") ? resolveHomePath(value) : value;
  }
  for (const [key, original] of overridden) {
    if (Object.hasOwn(values, key)) continue;
    if (original === undefined) delete env[key];
    else env[key] = original;
    overridden.delete(key);
  }
  return pushConfiguration(env, overridden);
}
