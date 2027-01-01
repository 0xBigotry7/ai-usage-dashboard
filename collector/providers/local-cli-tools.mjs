import { hostname } from "node:os";
import {
  estimateCommandCodeTokenEstimates,
  estimateGeminiCliTokenEstimates,
  estimateMcodeTokenEstimates,
  estimateOpenCodeByPlan,
  estimateOpenCodeTokenEstimates,
  estimateQwenCodeTokenEstimates,
  hasLocalCliSourceLogs,
  preferredCliTokenUsage,
} from "../cli-log-parsers.mjs";
import { sanitizeErrorText } from "../provider-refresh.mjs";
import { EMPTY_LOCAL_READING, NOT_ON_THIS_ACCOUNT, OPENCODE_ALL_TOKENS, OPENCODE_GO_TOKENS } from "../shared.mjs";

const LOCAL_CLI_TOOLS = {
  "gemini-cli": {
    id: "gemini-cli",
    name: "Gemini CLI",
    shortName: "GM",
    accent: "#3186FF",
    source: "Local Gemini CLI session logs",
    envHint: "GEMINI_CLI_HOME",
    estimate: estimateGeminiCliTokenEstimates,
  },
  "qwen-code": {
    id: "qwen-code",
    name: "Qwen Code",
    shortName: "QW",
    accent: "#615CED",
    source: "Local Qwen Code session logs",
    envHint: "QWEN_HOME",
    estimate: estimateQwenCodeTokenEstimates,
  },
  "command-code": {
    id: "command-code",
    name: "Command Code",
    shortName: "CC",
    accent: "#10B981",
    source: "Local Command Code session logs",
    envHint: "COMMANDCODE_HOME",
    estimate: estimateCommandCodeTokenEstimates,
  },
  mcode: {
    id: "mcode",
    name: "MiniMax Code",
    shortName: "MC",
    accent: "#F43F5E",
    source: "Local MiniMax Code session logs",
    envHint: "MINIMAX_DATA_DIR",
    estimate: estimateMcodeTokenEstimates,
  },
  opencode: {
    id: "opencode",
    name: "OpenCode",
    shortName: "OC",
    accent: "#EEEEEE",
    source: "Local OpenCode session logs",
    envHint: "XDG_DATA_HOME",
    estimate: estimateOpenCodeTokenEstimates,
  },
};

function baseLocalProvider(spec, updatedAt) {
  return {
    id: spec.id,
    name: spec.name,
    shortName: spec.shortName,
    accent: spec.accent,
    plan: null,
    source: spec.source,
    sourceKind: "session_logs",
    host: hostname(),
    updatedAt,
    windows: [],
    balance: null,
    tokenUsage: null,
    tokenEstimates: [],
  };
}

/**
 * Synchronous, strictly read-only check for whether local CLI logs exist on disk.
 * Safe for use in `providerAdapters[].configured(env)` without network calls or API keys.
 */
export function hasLocalCliLogs(id, env = process.env) {
  const key = id === "opencode-local" ? "opencode" : id;
  if (!Object.hasOwn(LOCAL_CLI_TOOLS, key)) return false;
  return hasLocalCliSourceLogs(key, env);
}

async function collectLocalCliTool(id, env = process.env, options = {}) {
  const spec = LOCAL_CLI_TOOLS[id];
  const cardSpec =
    typeof options?.cardId === "string" && options.cardId.trim()
      ? { ...spec, id: options.cardId.trim() }
      : spec;
  const now = Number.isFinite(options?.now) ? options.now : Date.now();
  const updatedAt = new Date(now).toISOString();
  const base = baseLocalProvider(cardSpec, updatedAt);
  const hasLogs = hasLocalCliSourceLogs(id, env);

  if (!hasLogs) {
    return {
      ...base,
      [EMPTY_LOCAL_READING]: true,
      state: "needs_configuration",
      message: `${spec.name} session logs not found on this machine. Run ${spec.name} once to create them, or set ${spec.envHint} if its data directory is elsewhere.`,
    };
  }

  try {
    let partial = false;
    const estimates = await (options.estimate ?? spec.estimate)(env, { now, onPartial: () => { partial = true; } });
    const tokenUsage = preferredCliTokenUsage(estimates);
    return {
      ...base,
      [EMPTY_LOCAL_READING]: !partial && estimates.length === 0,
      state: tokenUsage ? "ready" : "needs_configuration",
      message:
        estimates.length > 0
          ? null
          : partial
            ? `Could not read the ${spec.name} session logs on this machine.`
            : `No ${spec.name} token usage recorded on this machine in the last 7 days.`,
      tokenUsage,
      tokenEstimates: estimates,
    };
  } catch (error) {
    console.warn(
      `${spec.name} session-log token estimate failed: ${sanitizeErrorText(error?.message) || "unknown error"}`,
    );
    return {
      ...base,
      state: "error",
      retryable: true,
      message: `Could not read the ${spec.name} session logs on this machine.`,
    };
  }
}

export function collectGeminiCliUsage(env = process.env, options = {}) {
  return collectLocalCliTool("gemini-cli", env, options);
}

export function collectQwenCodeUsage(env = process.env, options = {}) {
  return collectLocalCliTool("qwen-code", env, options);
}

export function collectCommandCodeUsage(env = process.env, options = {}) {
  return collectLocalCliTool("command-code", env, options);
}

export function collectMcodeUsage(env = process.env, options = {}) {
  return collectLocalCliTool("mcode", env, options);
}

export function collectOpenCodeLocalUsage(env = process.env, options = {}) {
  return collectLocalCliTool("opencode", env, options);
}

// The same reading for two cards, once OpenCode Go has one of its own.
export async function collectOpenCodeBesideGo(env = process.env, options = {}) {
  let totals = null;
  const card = await collectLocalCliTool("opencode", env, {
    ...options,
    estimate: async (...args) => {
      totals = await estimateOpenCodeByPlan(...args);
      return totals.rest;
    },
  });
  if (!totals) return card;
  const beside = { ...card, [OPENCODE_GO_TOKENS]: totals.go };
  if (!totals.go([]).length) return beside;
  const whole = await collectLocalCliTool("opencode", env, { ...options, estimate: async () => totals.all() });
  return {
    ...beside,
    [OPENCODE_ALL_TOKENS]: whole,
    // With every recent reply on the plan, an empty card would only ask to be set up.
    ...(card.tokenEstimates.length ? {} : { [EMPTY_LOCAL_READING]: false, [NOT_ON_THIS_ACCOUNT]: true }),
  };
}

// The limits card with the tokens from that reading. The limits cover the
// account wherever it is used, so a failed query keeps the tokens.
export function withOpenCodeGoTokens(card, openCode) {
  const estimates = openCode?.[OPENCODE_GO_TOKENS]?.(card.windows) ?? [];
  return {
    ...card,
    [OPENCODE_GO_TOKENS]: true,
    tokenUsage: preferredCliTokenUsage(estimates),
    tokenEstimates: estimates,
  };
}

export const localCliProviderAdapters = Object.freeze([
  {
    id: "gemini-cli",
    name: "Gemini CLI",
    configured: (env) => hasLocalCliLogs("gemini-cli", env),
    collect: collectGeminiCliUsage,
  },
  {
    id: "qwen-code",
    name: "Qwen Code",
    configured: (env) => hasLocalCliLogs("qwen-code", env),
    collect: collectQwenCodeUsage,
  },
  {
    id: "command-code",
    name: "Command Code",
    configured: (env) => hasLocalCliLogs("command-code", env),
    collect: collectCommandCodeUsage,
  },
  {
    id: "mcode",
    name: "MiniMax Code",
    configured: (env) => hasLocalCliLogs("mcode", env),
    collect: collectMcodeUsage,
  },
  {
    id: "opencode",
    name: "OpenCode",
    configured: (env) => hasLocalCliLogs("opencode", env),
    collect: collectOpenCodeLocalUsage,
  },
]);
