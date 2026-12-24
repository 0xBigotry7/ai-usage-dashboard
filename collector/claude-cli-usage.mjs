import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import { resetTime, weeklyWindow } from "./claude-oauth-usage.mjs";
import { clampPercent, clientEnvironment, killTool, notAProgram, numberOrNull, TOOL_PROCESS } from "./shared.mjs";

// The preferred route to Claude's plan usage: Claude Code fetches it. The
// collector starts the CLI in its stream mode and sends one control request,
// `get_usage`, the structured data behind the /usage command (5-hour, weekly
// and per-model limits). No prompt is sent, so no model is called and no
// quota is spent, and it still answers when the plan is used up. The CLI
// owns the sign-in and renews it; the collector never sees a token.
//
// Claude Code marks this request experimental. If it changes, the card
// reports that the CLI could not return usage, and the log says why.
const CACHE_MS = 60_000;
// A session that can only answer: no tools, no MCP servers, none of the user's
// customizations (hooks, plugins, CLAUDE.md), nothing saved to their history.
const ARGUMENTS = [
  "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
  "--safe-mode", "--strict-mcp-config", "--tools", "", "--no-session-persistence",
];

// The directory of the Claude Code sign-in used for usage, when it is not the
// CLI's default. A sign-in of its own is the sturdier choice: the default one
// is shared with every other Claude Code process on the machine, and any of
// them rewriting it can leave a stale token behind and end the session.
export function claudeSignInDir(env = process.env) {
  return env.USAGE_HUB_CLAUDE_SIGNIN_DIR?.trim() || null;
}

export function claudeCliUsageEnabled(env = process.env) {
  const binary = env.USAGE_HUB_CLAUDE_BIN?.trim();
  return Boolean(binary) && isAbsolute(binary);
}

function signInCommand(env) {
  const dir = claudeSignInDir(env);
  return dir ? `CLAUDE_CONFIG_DIR="${dir}" claude` : "claude";
}

export function requestClaudeUsage(binary, env = process.env, timeoutMs = 20_000) {
  return new Promise((resolve, reject) => {
    const signInDir = claudeSignInDir(env);
    const child = spawn(binary, ARGUMENTS, {
      cwd: tmpdir(),
      env: { ...clientEnvironment(env), ...(signInDir ? { CLAUDE_CONFIG_DIR: signInDir } : {}) },
      stdio: ["pipe", "pipe", "pipe"],
      ...TOOL_PROCESS,
    });
    const lines = createInterface({ input: child.stdout });
    // What the CLI says on its way out is the only clue to why it left: an
    // older Claude Code, for one, names the option it does not know.
    let complaint = "";
    child.stderr.setEncoding("utf8").on("data", (text) => {
      if (complaint.length < 2_000) complaint += text;
    });
    const timeout = setTimeout(() => finish(new Error("Claude Code did not answer in time.")), timeoutMs);
    let settled = false;

    function finish(error, result) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      lines.close();
      child.stdin.destroy();
      killTool(child);
      if (error) reject(error);
      else resolve(result);
    }

    child.on("error", finish);
    child.stdin.on("error", () => finish(new Error("Claude Code stopped before answering.")));
    child.on("close", () => {
      const said = complaint.trim().split("\n")[0].slice(0, 160);
      finish(new Error(said ? `Claude Code exited before answering: ${said}` : "Claude Code exited before answering."));
    });
    lines.on("line", (line) => {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      const reply = message?.type === "control_response" ? message.response : null;
      if (reply?.request_id !== "usage") return;
      if (reply.subtype !== "success") {
        const said = typeof reply.error === "string" ? reply.error : reply.error?.message;
        finish(new Error(String(said || "Claude Code rejected the usage request.").slice(0, 160)));
      } else {
        finish(null, reply.response ?? {});
      }
    });
    child.stdin.write(JSON.stringify({
      type: "control_request",
      request_id: "usage",
      request: { subtype: "get_usage", skip_behaviors: true },
    }) + "\n");
  });
}

// `utilization_precise` is the display figure, but a blocked account can read
// just under 100 there; the whole-number `utilization` says whether the limit
// is reached, so 100 there wins.
function planWindow(id, label, durationSeconds, entry) {
  const whole = numberOrNull(entry?.utilization);
  const usedPercent = clampPercent(whole !== null && whole >= 100 ? 100 : numberOrNull(entry?.utilization_precise) ?? whole);
  if (usedPercent === null) return null;
  return { ...weeklyWindow(id, label, usedPercent, resetTime(entry.resets_at)), durationSeconds };
}

export function normalizeClaudeCliUsage(response, env = process.env) {
  const limits = response?.rate_limits;
  const subscriptionType = typeof response?.subscription_type === "string" ? response.subscription_type : null;
  if (!limits) {
    return subscriptionType
      ? {
          ok: false,
          reason: "no_plan_usage",
          subscriptionType,
          message: "This Claude Code sign-in cannot read plan usage. Sign in again with /login rather than a setup token.",
        }
      : {
          ok: false,
          reason: "signed_out",
          message: `Claude Code is not signed in for usage. Run ${signInCommand(env)} in a terminal and use /login.`,
        };
  }
  const windows = [
    planWindow("five_hour", "5-hour", 18_000, limits.five_hour),
    planWindow("weekly", "Weekly", 604_800, limits.seven_day),
  ].filter(Boolean);
  const scoped = [];
  for (const entry of Array.isArray(limits.model_scoped) ? limits.model_scoped : []) {
    const window = planWindow("weekly", "Weekly", 604_800, entry);
    const model = typeof entry?.display_name === "string" ? entry.display_name.trim() : "";
    if (window && model) scoped.push({ model, window });
  }
  return { ok: true, subscriptionType, windows, scoped };
}

const readings = new Map();

export function resetClaudeCliUsageCache() {
  readings.clear();
}

// Shared by the Claude and Claude-per-model cards: one CLI run per cache
// period no matter how many cards read it.
export async function getClaudeCliUsage(
  env = process.env,
  { request = requestClaudeUsage, now = Date.now() } = {},
) {
  const binary = env.USAGE_HUB_CLAUDE_BIN.trim();
  const key = JSON.stringify([binary, claudeSignInDir(env)]);
  const previous = readings.get(key);
  if (previous && (previous.pending || previous.until > now)) return previous.pending ?? previous.result;
  const record = {};
  readings.set(key, record);
  record.pending = (async () => {
    let result;
    try {
      result = normalizeClaudeCliUsage(await request(binary, env), env);
    } catch (error) {
      const wrongPath = notAProgram(error, "USAGE_HUB_CLAUDE_BIN");
      result = wrongPath
        ? { ok: false, reason: "not_a_program", message: wrongPath }
        : {
            ok: false,
            reason: "cli_failed",
            message: `Claude Code could not return usage: ${error?.message || "no answer"}`,
          };
    }
    result.route = "cli";
    result.fetchedAt = new Date().toISOString();
    record.result = result;
    record.until = now + CACHE_MS;
    record.pending = null;
    return result;
  })();
  return record.pending;
}
