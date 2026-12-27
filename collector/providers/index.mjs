import { existsSync } from "node:fs";
import { claudeProjectsDir } from "../claude-session-log.mjs";
import { collectAlibabaUsage, isAlibabaConfigured } from "./alibaba.mjs";
import { collectAntigravityUsage } from "./antigravity.mjs";
import {
  claudeAccountUsageEnabled,
  collectClaudeCodeUsage,
  collectClaudeFableUsage,
} from "./claude-code.mjs";
import { collectCodexUsage } from "./codex.mjs";
import { collectDeepSeekBalance } from "./deepseek.mjs";
import { collectGitHubCopilotUsage } from "./github-copilot.mjs";
import { collectGrokUsage } from "./grok.mjs";
import { collectKimiUsage } from "./kimi.mjs";
import {
  collectCommandCodeUsage,
  collectGeminiCliUsage,
  collectOpenCodeLocalUsage,
  collectQwenCodeUsage,
  hasLocalCliLogs,
} from "./local-cli-tools.mjs";
import { collectMiniMaxUsage, isMiniMaxConfigured } from "./minimax.mjs";
import { collectMuseUsage } from "./muse.mjs";
import { collectOpenAIAdminUsage } from "./openai-api.mjs";
import { collectOpenRouterUsage } from "./openrouter.mjs";
import { collectOpenCodeGoUsage } from "./opencode-go.mjs";
import { collectRelayUsage, isRelayConfigured } from "./relay.mjs";
import { collectVolcengineUsage, isVolcengineConfigured } from "./volcengine.mjs";
import { collectZaiUsage, isZaiConfigured } from "./zai.mjs";
import { createProviderRefreshCoordinator } from "../provider-refresh.mjs";
import { sleepWatch } from "../sleep-watch.mjs";
import { sourceConfiguration } from "../desktop-preferences.mjs";
import { collectByMethod } from "../collection-method.mjs";
import { NOT_ON_THIS_ACCOUNT } from "../shared.mjs";
import {
  accountEnvironment, accountOwner, accountSettings, asAccountCard, defaultAlias, extraAccounts, withAccount,
} from "../accounts.mjs";

// One refresh clock per source and per extra account: when to ask next, how long
// to back off, the last good reading. New settings replace it, so a corrected
// key or path is tried at once instead of waiting out the old one's back-off.
const coordinators = new Map();

// What each source looked like on the previous cycle. A change is written to
// the collector log, one line per change, so an outage can be traced to the
// moment it began and the reason the source gave. Nothing is logged while a
// source stays as it is.
const lastSeen = new Map();

function logTransitions(providers) {
  const present = new Set();
  for (const provider of providers) {
    present.add(provider.id);
    // A prepaid source has a balance and no window; that is its reading.
    const reading = provider.state !== "ready" ? "no reading"
      : provider.windows?.length ? "reading"
        : provider.balance ? "balance" : "no reading";
    const signature = `${provider.state}|${reading}|${provider.source}`;
    if (lastSeen.get(provider.id) === signature) continue;
    const first = !lastSeen.has(provider.id);
    lastSeen.set(provider.id, signature);
    const why = provider.state !== "ready" || reading === "no reading" ? provider.message : null;
    console.log(
      `[source] ${new Date().toISOString()} ${provider.id}: ${first ? "started as" : "now"} ` +
        `${provider.state}, ${reading}, via ${provider.source}${why ? ` (${why})` : ""}`,
    );
  }
  for (const id of lastSeen.keys()) {
    if (!present.has(id)) lastSeen.delete(id);
  }
}

export const providerAdapters = [
  {
    id: "codex",
    name: "OpenAI Codex",
    defaultEnabled: true,
    collect: collectCodexUsage,
  },
  {
    id: "muse",
    name: "Meta Muse",
    configured: (env) => Boolean(env.USAGE_HUB_MUSE_FILE?.trim()),
    // A local file the user edits by hand: re-read it on every cycle.
    pollIntervalMs: 1,
    collect: collectMuseUsage,
  },
  {
    id: "claude",
    name: "Claude Code",
    defaultEnabled: false,
    configured: (env) =>
      Boolean(env.USAGE_HUB_CLAUDE_QUOTA_FILE?.trim()) ||
      claudeAccountUsageEnabled(env) ||
      existsSync(claudeProjectsDir(env)),
    collect: collectClaudeCodeUsage,
  },
  {
    id: "claude-fable",
    name: "Claude Fable",
    configured: (env) => claudeAccountUsageEnabled(env),
    collect: collectClaudeFableUsage,
  },
  {
    id: "kimi",
    name: "Kimi Code",
    defaultEnabled: true,
    collect: collectKimiUsage,
  },
  {
    id: "openai-api",
    name: "OpenAI API",
    configured: (env) => Boolean(env.OPENAI_ADMIN_KEY?.trim()),
    collect: collectOpenAIAdminUsage,
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    configured: (env) => Boolean(env.OPENROUTER_API_KEY?.trim()),
    collect: collectOpenRouterUsage,
  },
  {
    id: "deepseek",
    name: "DeepSeek API",
    configured: (env) => Boolean(env.DEEPSEEK_API_KEY?.trim()),
    collect: collectDeepSeekBalance,
  },
  {
    id: "opencode-go",
    name: "OpenCode Go",
    configured: (env) => Boolean(env.OPENCODE_GO_API_KEY?.trim()),
    collect: collectOpenCodeGoUsage,
  },
  {
    id: "github-copilot",
    name: "GitHub Copilot",
    configured: (env) =>
      Boolean(
        env.GITHUB_COPILOT_TOKEN?.trim() &&
          env.GITHUB_COPILOT_USERNAME?.trim(),
      ),
    collect: collectGitHubCopilotUsage,
  },
  {
    id: "grok",
    name: "Grok Build",
    configured: (env) => Boolean(env.USAGE_HUB_GROK_BIN?.trim()),
    collect: collectGrokUsage,
  },
  {
    id: "antigravity",
    name: "Antigravity",
    configured: (env) => Boolean(env.USAGE_HUB_AGY_BIN?.trim()),
    collect: collectAntigravityUsage,
  },
  {
    id: "zai",
    name: "Z.AI / GLM",
    configured: isZaiConfigured,
    collect: collectZaiUsage,
  },
  {
    id: "minimax",
    name: "MiniMax",
    configured: isMiniMaxConfigured,
    collect: collectMiniMaxUsage,
  },
  {
    id: "volcengine",
    name: "Volcengine Ark",
    configured: isVolcengineConfigured,
    collect: collectVolcengineUsage,
  },
  {
    id: "alibaba",
    name: "Alibaba Bailian",
    configured: isAlibabaConfigured,
    collect: collectAlibabaUsage,
  },
  {
    id: "relay",
    name: "API Relay",
    configured: isRelayConfigured,
    collect: collectRelayUsage,
  },
  {
    id: "opencode-local",
    name: "OpenCode",
    defaultEnabled: false,
    configured: (env) => hasLocalCliLogs("opencode-local", env),
    collect: (env, options) => collectOpenCodeLocalUsage(env, { ...options, cardId: "opencode-local" }),
  },
  {
    id: "gemini-cli",
    name: "Gemini CLI",
    defaultEnabled: false,
    configured: (env) => hasLocalCliLogs("gemini-cli", env),
    collect: collectGeminiCliUsage,
  },
  {
    id: "qwen-code",
    name: "Qwen Code",
    defaultEnabled: false,
    configured: (env) => hasLocalCliLogs("qwen-code", env),
    collect: collectQwenCodeUsage,
  },
  {
    id: "command-code",
    name: "Command Code",
    defaultEnabled: false,
    configured: (env) => hasLocalCliLogs("command-code", env),
    collect: collectCommandCodeUsage,
  },
];

// The lists are read on every cycle; a misspelt one is reported once.
const reportedLists = new Set();

function parseProviderList(env, variable) {
  const value = env[variable];
  const ids = value?.split(/[,;\s]+/)
    .map((entry) => entry.toLowerCase())
    .filter(Boolean);
  if (!ids?.length) return null;
  // A name that is no source's would otherwise only show as a card that is
  // missing, or one that was meant to be off and is still there.
  const unknown = ids.filter((id) => !providerAdapters.some((adapter) => adapter.id === id));
  if (unknown.length && !reportedLists.has(`${variable}=${value}`) && reportedLists.size < 50) {
    reportedLists.add(`${variable}=${value}`);
    console.warn(
      `${variable} names no source called ${unknown.map((id) => `"${id}"`).join(" or ")}. ` +
        `The ids are: ${providerAdapters.map((adapter) => adapter.id).join(", ")}.`,
    );
  }
  return new Set(ids);
}

function enabledAdapters(env) {
  const selected = parseProviderList(env, "USAGE_HUB_PROVIDERS");
  // Subtractive override: keep the default/auto-detected set but pin
  // specific providers off (e.g. a laptop whose Claude usage is already
  // reported by another machine via cloud sync).
  const disabled = parseProviderList(env, "USAGE_HUB_DISABLE_PROVIDERS");
  return providerAdapters.filter((adapter) => {
    // Fable is asked for through Claude Code, so it goes with it: off with
    // Claude, and in a list that names Claude wherever its account can be asked.
    const owner = accountOwner(adapter.id);
    if (disabled?.has(adapter.id) || disabled?.has(owner)) return false;
    if (selected) {
      return selected.has(adapter.id) || (owner !== adapter.id && selected.has(owner) && Boolean(adapter.configured?.(env)));
    }
    return adapter.defaultEnabled || adapter.configured?.(env);
  });
}

export function providerCatalog(env = process.env) {
  const enabled = new Set(enabledAdapters(env).map((adapter) => adapter.id));
  return providerAdapters.map((adapter) => ({
    id: adapter.id,
    name: adapter.name,
    enabled: enabled.has(adapter.id),
    configured: adapter.defaultEnabled || Boolean(adapter.configured?.(env)),
  }));
}

// In place of a reading, for a source whose entry in the settings file cannot
// be followed. It is not read, and the card is where the user will look.
function settingsProblem(adapter, problem) {
  return {
    id: adapter.id, name: adapter.name, shortName: adapter.id.slice(0, 2).toUpperCase(),
    accent: "#888888", updatedAt: null, state: "needs_configuration", windows: [],
    source: "Connection settings", balance: null, plan: null, message: problem,
    ...(adapter.id === "deepseek" || adapter.id === "openrouter" || adapter.id === "relay" ? { billing: "prepaid" } : {}),
    tokenUsage: null, tokenEstimates: [],
  };
}

// What each run answered last, in the order of the newest round. The
// collector publishes a round before its slowest source has answered; that
// source then still shows the reading it gave before.
const shown = new Map();
let order = [];

export function shownLocalProviders() {
  return order.flatMap((clockId) => shown.get(clockId) ?? []).filter((card) => !card[NOT_ON_THIS_ACCOUNT]);
}

// Resolves once every source has answered. `onProgress` is called as each
// one does, for a caller that will not wait that long.
export async function collectLocalProviders(env = process.env, options = {}) {
  const automatic = new Set(enabledAdapters(env).map(adapter => adapter.id));
  // Each run has its own refresh clock, so one account backing off never
  // delays another.
  function run(adapter, clockId, { method, env: sourceEnv, revision }) {
    let cache = coordinators.get(clockId);
    if (cache?.revision !== revision) {
      cache = { revision, coordinator: createProviderRefreshCoordinator({ sleptSince: sleepWatch.sleptSince }) };
      coordinators.set(clockId, cache);
      // Read with other settings, perhaps from another account.
      shown.delete(clockId);
    }
    // Only active attempts use the retry/backoff clock. A new local reading
    // must be visible on the next cycle, including during an outage.
    return collectByMethod(adapter, method, sourceEnv, (activeEnv) =>
      cache.coordinator.collect([adapter], activeEnv, options), Date.now(), clockId !== adapter.id);
  }
  const runs = new Map();
  for (const adapter of providerAdapters) {
    const source = sourceConfiguration(adapter.id, options.desktop, env);
    const { mode } = source;
    const ownerOff = sourceConfiguration(accountOwner(adapter.id), options.desktop, env).mode === "off";
    const extras = mode === "off" || ownerOff ? [] : extraAccounts(adapter.id, options.desktop);
    if (source.problem) {
      coordinators.delete(adapter.id);
      runs.set(adapter.id, Promise.resolve([settingsProblem(adapter, source.problem)]));
    } else if (mode !== "off" && (mode === "on" || automatic.has(adapter.id))) {
      const alias = defaultAlias(adapter.id, options.desktop);
      runs.set(adapter.id, run(adapter, adapter.id, source).then(cards =>
        extras.length ? cards.map(card => withAccount(card, 1, alias)) : cards));
    }
    for (const account of extras) {
      const clockId = `${adapter.id}--${account.key}`;
      const own = sourceConfiguration(adapter.id, accountSettings(adapter.id, account, options.desktop),
        accountEnvironment(adapter.id, env, account));
      // An account's method is its owner's to report: Fable only follows it.
      if (own.problem && accountOwner(adapter.id) === adapter.id) {
        coordinators.delete(clockId);
        runs.set(clockId, Promise.resolve([asAccountCard(settingsProblem(adapter, own.problem), account)]));
      } else if (own.mode !== "off") {
        runs.set(clockId, run(adapter, clockId, own).then(cards => cards.map(card => asAccountCard(card, account))));
      }
    }
  }
  for (const id of coordinators.keys()) {
    if (!runs.has(id)) coordinators.delete(id);
  }
  for (const id of shown.keys()) {
    if (!runs.has(id)) shown.delete(id);
  }
  order = [...runs.keys()];
  await Promise.all([...runs].map(async ([clockId, answer]) => {
    const clock = coordinators.get(clockId);
    const cards = await answer;
    // The settings changed while this was on its way: it answers the old ones.
    if (coordinators.get(clockId) !== clock) return;
    shown.set(clockId, cards);
    options.onProgress?.();
  }));
  const providers = shownLocalProviders();
  if (!options.quiet) logTransitions(providers);
  return providers;
}
