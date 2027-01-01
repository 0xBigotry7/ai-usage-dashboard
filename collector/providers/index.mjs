import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { defaultAgyQuotaPath } from "../agy-statusline.mjs";
import { antigravityConversationsDir, kimiSessionsDir } from "../local-token-logs.mjs";
import { claudeSignInDir } from "../claude-cli-usage.mjs";
import { collectAlibabaUsage, isAlibabaConfigured } from "./alibaba.mjs";
import { collectAntigravityUsage } from "./antigravity.mjs";
import {
  claudeAccountUsageEnabled,
  claudeFound,
  collectClaudeCodeUsage,
  collectClaudeFableUsage,
  fableFromClaude,
} from "./claude-code.mjs";
import { createRolloutIndex, withLocalCodexProfiles } from "../codex-profiles.mjs";
import { collectCodexUsage } from "./codex.mjs";
import { collectDeepSeekBalance } from "./deepseek.mjs";
import { collectGitHubCopilotUsage } from "./github-copilot.mjs";
import { collectGrokUsage } from "./grok.mjs";
import { collectKimiUsage, hasKimiSignIn } from "./kimi.mjs";
import {
  collectCommandCodeUsage,
  collectMcodeUsage,
  collectGeminiCliUsage,
  collectOpenCodeBesideGo,
  collectOpenCodeLocalUsage,
  collectQwenCodeUsage,
  hasLocalCliLogs,
  withOpenCodeGoTokens,
} from "./local-cli-tools.mjs";
import { collectMiniMaxUsage, isMiniMaxConfigured } from "./minimax.mjs";
import { collectMuseUsage } from "./muse.mjs";
import { collectOpenAIAdminUsage } from "./openai-api.mjs";
import { collectOpenRouterUsage } from "./openrouter.mjs";
import { collectDetectedOpenCodeGo, collectOpenCodeGoUsage, collectOpenCodeGoWithKey } from "./opencode-go.mjs";
import { collectRelayUsage, isRelayConfigured } from "./relay.mjs";
import { collectVolcengineUsage, isVolcengineConfigured } from "./volcengine.mjs";
import { collectZaiUsage, isZaiConfigured } from "./zai.mjs";
import { discoveryEnabled, wasDiscovered } from "../discovery.mjs";
import { createProviderRefreshCoordinator } from "../provider-refresh.mjs";
import { sleepWatch } from "../sleep-watch.mjs";
import { sourceConfiguration } from "../desktop-preferences.mjs";
import { hasLocalCliSourceLogs } from "../cli-log-parsers.mjs";
import { collectByMethod, grokCacheDirectory } from "../collection-method.mjs";
import { EMPTY_LOCAL_READING, NOT_ON_THIS_ACCOUNT, OPENCODE_ALL_TOKENS, OPENCODE_GO_TOKENS } from "../shared.mjs";
import {
  accountEnvironment, accountOwner, accountSettings, asAccountCard, defaultAlias, discoveredCodex, extraAccounts, withAccount,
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

// File discovery does not execute a binary or inspect a credential's contents.
const codexHome = env => env.CODEX_HOME?.trim() || join(env.HOME || homedir(), ".codex");
const codexAccount = env => Boolean(env.USAGE_HUB_CODEX_BIN?.trim()) || existsSync(join(codexHome(env), "auth.json"));
const kimiAccount = env => Boolean(env.KIMI_CODE_API_KEY?.trim()) || hasKimiSignIn(env);

export const providerAdapters = [
  {
    id: "codex",
    name: "OpenAI Codex",
    configured: env => codexAccount(env) || ["sessions", "archived_sessions"].some(dir => existsSync(join(codexHome(env), dir))),
    canQuery: codexAccount,
    collect: collectCodexUsage,
  },
  {
    id: "muse",
    localOnly: true,
    name: "Meta Muse",
    configured: (env) => Boolean(env.USAGE_HUB_MUSE_FILE?.trim()),
    // A local file the user edits by hand: re-read it on every cycle.
    pollIntervalMs: 1,
    collect: collectMuseUsage,
  },
  {
    id: "claude",
    name: "Claude Code",
    shortName: "CL", accent: "#D97757",
    canQuery: claudeAccountUsageEnabled,
    configured: (env) =>
      Boolean(env.USAGE_HUB_CLAUDE_QUOTA_FILE?.trim()) ||
      claudeAccountUsageEnabled(env) ||
      claudeFound(env),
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
    shortName: "KM", accent: "#b7c8ff",
    configured: env => Boolean(env.USAGE_HUB_KIMI_QUOTA_FILE?.trim()) || kimiAccount(env) || existsSync(kimiSessionsDir(env)),
    canQuery: kimiAccount,
    collect: collectKimiUsage,
    collectExtra: env => collectKimiUsage(env, { extraAccount: true }),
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
    // OpenCode reports the plan it is signed in to, so its records are enough to ask.
    configured: (env) => Boolean(env.OPENCODE_GO_API_KEY?.trim()) || hasLocalCliLogs("opencode", env),
    collect: collectOpenCodeGoUsage,
    collectDetected: collectDetectedOpenCodeGo,
    // OpenCode has one sign-in. Another account needs a key of its own.
    collectExtra: collectOpenCodeGoWithKey,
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
    configured: env => Boolean(env.USAGE_HUB_GROK_BIN?.trim()) || existsSync(grokCacheDirectory(env)) ||
      hasLocalCliSourceLogs("grok", env),
    canQuery: env => Boolean(env.USAGE_HUB_GROK_BIN?.trim()),
    collect: collectGrokUsage,
  },
  {
    id: "antigravity",
    name: "Antigravity",
    shortName: "AG", accent: "#94b9ff",
    configured: env => Boolean(env.USAGE_HUB_AGY_BIN?.trim() || env.USAGE_HUB_ANTIGRAVITY_QUOTA_FILE?.trim()) ||
      existsSync(defaultAgyQuotaPath(env.HOME || homedir())) || existsSync(antigravityConversationsDir(env)),
    canQuery: env => Boolean(env.USAGE_HUB_AGY_BIN?.trim()),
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
    localOnly: true,
    logsOnly: true,
    name: "OpenCode",
    defaultEnabled: false,
    configured: (env) => hasLocalCliLogs("opencode-local", env),
    collect: (env, options) => collectOpenCodeLocalUsage(env, { ...options, cardId: "opencode-local" }),
    collectBesideGo: (env, options) => collectOpenCodeBesideGo(env, { ...options, cardId: "opencode-local" }),
  },
  {
    id: "gemini-cli",
    localOnly: true,
    logsOnly: true,
    name: "Gemini CLI",
    defaultEnabled: false,
    configured: (env) => hasLocalCliLogs("gemini-cli", env),
    collect: collectGeminiCliUsage,
  },
  {
    id: "qwen-code",
    localOnly: true,
    logsOnly: true,
    name: "Qwen Code",
    defaultEnabled: false,
    configured: (env) => hasLocalCliLogs("qwen-code", env),
    collect: collectQwenCodeUsage,
  },
  {
    id: "command-code",
    localOnly: true,
    logsOnly: true,
    name: "Command Code",
    defaultEnabled: false,
    configured: (env) => hasLocalCliLogs("command-code", env),
    collect: collectCommandCodeUsage,
  },
  {
    id: "mcode",
    localOnly: true,
    logsOnly: true,
    name: "MiniMax Code",
    defaultEnabled: false,
    configured: (env) => hasLocalCliLogs("mcode", env),
    collect: collectMcodeUsage,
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

function enabledAdapters(env, adapters = providerAdapters) {
  const selected = parseProviderList(env, "USAGE_HUB_PROVIDERS");
  // Subtractive override: keep the default/auto-detected set but pin
  // specific providers off (e.g. a laptop whose Claude usage is already
  // reported by another machine via cloud sync).
  const disabled = parseProviderList(env, "USAGE_HUB_DISABLE_PROVIDERS");
  return adapters.filter((adapter) => {
    // Fable is asked for through Claude Code, so it goes with it: off with
    // Claude, and in a list that names Claude wherever its account can be asked.
    const owner = accountOwner(adapter.id);
    if (disabled?.has(adapter.id) || disabled?.has(owner)) return false;
    if (selected) {
      return selected.has(adapter.id) || (owner !== adapter.id && selected.has(owner) && Boolean(adapter.configured?.(env)));
    }
    return adapter.configured?.(env);
  });
}

export function providerCatalog(env = process.env) {
  const enabled = new Set(enabledAdapters(env).map((adapter) => adapter.id));
  return providerAdapters.map((adapter) => ({
    id: adapter.id,
    name: adapter.name,
    enabled: enabled.has(adapter.id),
    configured: Boolean(adapter.configured?.(env)),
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
let collectionRound = 0;

export function shownLocalProviders() {
  const cards = order.flatMap((clockId) => shown.get(clockId) ?? []);
  // OpenCode gives up what its Go plan paid for only to a card that shows it.
  const goHasTokens = cards.some((card) => card.id === "opencode-go" && card[OPENCODE_GO_TOKENS]);
  return cards.map((card) => (goHasTokens ? card : card[OPENCODE_ALL_TOKENS] ?? card))
    .filter((card) => !card[NOT_ON_THIS_ACCOUNT]);
}

// An empty answer is still an answer. Only reserve the default slot while
// its first local read is pending, never for an absent tool.
export function awaitingLocalReading(id) {
  return order.includes(id) && !shown.has(id);
}

// A card for every source that is being read for the first time, so that a
// slow one is seen to be on its way. For loopback clients only, like the
// preview below: history, exports and uploads never contain it.
export function firstReadings(desktop) {
  return order.filter(id => !shown.has(id)).flatMap(id => {
    const adapter = providerAdapters.find(entry => entry.id === id);
    if (!adapter || adapter.logsOnly || accountOwner(id) !== id || desktop?.sources?.[id]?.mode === "off") return [];
    const card = {
      id, name: adapter.name, shortName: adapter.shortName ?? id.slice(0, 2).toUpperCase(),
      accent: adapter.accent ?? "#888888", state: "waiting", updatedAt: null, windows: [],
      source: "First reading", sourceKind: "first_reading", balance: null, plan: null,
      message: "Taking the first reading…", tokenUsage: null, tokenEstimates: [],
    };
    return [extraAccounts(id, desktop).length ? withAccount(card, 1, defaultAlias(id, desktop)) : card];
  });
}

// Unless a key was entered, OpenCode is asked about the Go plan. It is not
// started when it is switched off or to be read from its files alone, or when
// nothing is to be looked for.
export function mayAskOpenCode(desktop, env) {
  const { mode, method } = sourceConfiguration("opencode-local", desktop, env);
  return discoveryEnabled(env) && mode !== "off" && method === "default" &&
    !parseProviderList(env, "USAGE_HUB_DISABLE_PROVIDERS")?.has("opencode-local");
}

const isDetectedOnly = (id, env) =>
  id === "opencode-go" && !env.OPENCODE_GO_API_KEY?.trim() && !parseProviderList(env, "USAGE_HUB_PROVIDERS");
// Whether a source is read, by its own switch, the lists above or an
// extra account, which is read even when the default one is not there.
export function isCollected(id, desktop, env = process.env) {
  const { mode } = sourceConfiguration(id, desktop, env);
  const disabled = parseProviderList(env, "USAGE_HUB_DISABLE_PROVIDERS");
  if (mode === "off" || disabled?.has(id) || disabled?.has(accountOwner(id))) return false;
  return mode === "on" || extraAccounts(id, desktop).length > 0 ||
    (enabledAdapters(env).some((adapter) => adapter.id === id) &&
      (!isDetectedOnly(id, env) || mayAskOpenCode(desktop, env)));
}

// This view is only for loopback clients. History, exports and uploads use
// shownLocalProviders(), which never contains a partially scanned result.
export function pendingCodexQuota(desktop) {
  const card = coordinators.get("codex")?.pendingQuota;
  if (!card || shown.has("codex")) return null;
  return extraAccounts("codex", desktop).length || order.some(id => id.startsWith("codex--"))
    ? withAccount(card, 1, defaultAlias("codex", desktop)) : card;
}

// Resolves once every source has answered. `onProgress` is called as each
// one does, for a caller that will not wait that long.
export async function collectLocalProviders(env = process.env, options = {}) {
  const round = ++collectionRound;
  // Apply restrictions before discovery, extra accounts and refresh scheduling.
  // Passive mode is closed to new network adapters by default.
  const allow = Array.isArray(options.limitProviders) ? new Set(options.limitProviders) : null;
  const disabled = parseProviderList(env, "USAGE_HUB_DISABLE_PROVIDERS");
  const adapters = providerAdapters.filter(adapter =>
    (!allow || allow.has(adapter.id)) &&
    !disabled?.has(adapter.id) && !disabled?.has(accountOwner(adapter.id)) &&
    (!options.quotaOnly || !adapter.logsOnly) &&
    (!options.passiveOnly || adapter.localOnly || adapter.canQuery));
  const selected = parseProviderList(env, "USAGE_HUB_PROVIDERS");
  if (!options.quotaOnly && (!selected || selected.has("codex")) && adapters.some(adapter => adapter.id === "codex")) {
    options = { ...options, desktop: await withLocalCodexProfiles(options.desktop, env) };
    // A newer round can disable a source while directories are being listed.
    if (round !== collectionRound) return [];
  }
  const registerRollouts = extraAccounts("codex", options.desktop).some(account => account[discoveredCodex])
    ? createRolloutIndex() : null;
  const automatic = new Set(enabledAdapters(env, adapters).map(adapter => adapter.id));
  if (isDetectedOnly("opencode-go", env) && !mayAskOpenCode(options.desktop, env)) automatic.delete("opencode-go");
  const runs = new Map();
  const implicit = new Set();
  // A projects directory or an empty database is enough to keep checking,
  // but only an explicitly selected source needs a setup card.
  const isImplicit = (id, { mode, method, env: own }) => mode === "auto" && method === "default" && !selected &&
    !defaultAlias(id, options.desktop) && !own[`USAGE_HUB_${id.toUpperCase()}_QUOTA_FILE`]?.trim();
  // OpenCode is a tool, and its Go plan pays for some of what it does. With both
  // sources on, those tokens belong beside the plan's limits. With more than one
  // Go key the records do not say which paid, so everything stays on OpenCode,
  // and so it does until a plan that nobody set up has a card to put them on.
  const goPlanApart = ["opencode-go", "opencode-local"].every((id) => {
    const source = sourceConfiguration(id, options.desktop, env);
    const { mode, method } = source;
    if (isDetectedOnly(id, source.env) && isImplicit(id, source) && !shown.get(id)?.length) return false;
    return adapters.some(adapter => adapter.id === id) && mode !== "off" && (mode === "on" || automatic.has(id)) &&
      (id !== "opencode-go" || method !== "passive");
  }) && !extraAccounts("opencode-go", options.desktop).length;
  // Each run has its own refresh clock, so one account backing off never
  // delays another.
  function run(adapter, clockId, { method, env: sourceEnv, revision }) {
    if (adapter.localOnly) method = "default";
    else if (options.passiveOnly) method = "passive";
    const extra = clockId !== adapter.id;
    if (extra && adapter.collectExtra) adapter = { ...adapter, collect: adapter.collectExtra };
    if (adapter.id === "claude-fable") {
      const owner = clockId.replace("claude-fable", "claude");
      if (method === "passive") return Promise.resolve([]);
      // Fable is a view of this exact account's reply. Starting another
      // query here would bypass both local-first reads and Claude's backoff.
      if (runs.has(owner)) {
        // Older settings let the main Fable row name its own sign-in.
        // Never merge a different login into the Claude card.
        const fable = options.desktop?.sources?.["claude-fable"];
        const requested = fable?.values?.USAGE_HUB_CLAUDE_SIGNIN_DIR;
        if (!extra && fable?.mode === "on" && typeof requested === "string" && requested.trim()) {
          const profile = claudeSignInDir(sourceConfiguration("claude", options.desktop, env).env);
          if (resolve(requested.trim()) !== resolve(profile || join(env.HOME || homedir(), ".claude"))) {
            coordinators.delete(clockId);
            shown.delete(clockId);
            return Promise.resolve([]);
          }
        }
        const clock = coordinators.get(owner);
        if (coordinators.get(clockId) !== clock) shown.delete(clockId);
        coordinators.set(clockId, clock);
        return runs.get(owner).then(cards => cards.flatMap(fableFromClaude));
      }
      // Standalone Fable is possible only with its own configured route.
      if (extra || method === "hybrid") return Promise.resolve([]);
    }
    revision = `${revision}:${method}`;
    // The default AGY and Grok caches live under HOME even with no
    // explicit profile path in the desktop settings.
    const home = !extra && (adapter.id === "antigravity" || adapter.id === "grok") ? sourceEnv.HOME : undefined;
    let cache = coordinators.get(clockId);
    if (cache?.revision !== revision || cache.home !== home) {
      cache = { revision, home, coordinator: createProviderRefreshCoordinator({ sleptSince: sleepWatch.sleptSince }) };
      coordinators.set(clockId, cache);
      // Read with other settings, perhaps from another account.
      shown.delete(clockId);
    }
    if (clockId === "codex" && !shown.has(clockId) && options.previewQuota) {
      cache.preview = card => { cache.pendingQuota = card; };
    }
    // Only active attempts use the retry/backoff clock. A new local reading
    // must be visible on the next cycle, including during an outage.
    const finish = adapter.id === "codex" && registerRollouts ? registerRollouts(sourceEnv, cache) : null;
    return collectByMethod(adapter, method, sourceEnv, (activeEnv) => {
      // The user may have switched the account off or replaced its profile
      // while a local file was being read. Never start the old query then.
      if (round !== collectionRound || coordinators.get(clockId) !== cache) return [];
      return cache.coordinator.collect([adapter], activeEnv, options);
    }, options.now ?? Date.now(), extra, cache).finally(finish);
  }
  for (const adapter of adapters) {
    const source = sourceConfiguration(adapter.id, options.desktop, env);
    const { mode } = source;
    const ownerOff = sourceConfiguration(accountOwner(adapter.id), options.desktop, env).mode === "off";
    const extras = mode === "off" || ownerOff ? [] : extraAccounts(adapter.id, options.desktop);
    if (source.problem) {
      coordinators.delete(adapter.id);
      runs.set(adapter.id, Promise.resolve([settingsProblem(adapter, source.problem)]));
    } else if (mode !== "off" && (mode === "on" || automatic.has(adapter.id) ||
        (adapter.id === "claude-fable" && runs.has("claude")))) {
      const alias = defaultAlias(adapter.id, options.desktop);
      if (isImplicit(adapter.id, source)) implicit.add(adapter.id);
      // A card read the other way must not be shown again from the cache.
      let reader = adapter;
      let { revision } = source;
      if (goPlanApart && adapter.collectBesideGo) {
        reader = { ...adapter, collect: adapter.collectBesideGo };
        revision += ":beside-go";
      } else if (adapter.collectDetected) {
        const askOpenCode = mayAskOpenCode(options.desktop, env);
        const collect = implicit.has(adapter.id) ? adapter.collectDetected : adapter.collect;
        // A refresh asks again at once only for somebody who wants this card.
        const again = Boolean(options.force) && !implicit.has(adapter.id);
        reader = { ...adapter, collect: own => {
          const clock = coordinators.get(adapter.id);
          return collect(own, { askOpenCode, again, wanted: () => clock !== undefined && coordinators.get(adapter.id) === clock });
        } };
        const entered = source.env.OPENCODE_GO_API_KEY?.trim() && !wasDiscovered(source.env, "OPENCODE_GO_API_KEY");
        if (!askOpenCode && !entered) revision += ":without-opencode";
      }
      runs.set(adapter.id, run(reader, adapter.id, { ...source, revision }).then(cards =>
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
        runs.set(clockId, run(adapter, clockId, own).then(cards => cards
          .filter(card => !account[discoveredCodex] || card.state === "ready")
          .map(card => asAccountCard(card, account))));
      }
    }
  }
  if (goPlanApart) {
    runs.set("opencode-go", Promise.all([runs.get("opencode-go"), runs.get("opencode-local")])
      .then(([cards, [openCode]]) => cards.map(card => withOpenCodeGoTokens(card, openCode))));
  }
  for (const id of coordinators.keys()) {
    if (!runs.has(id)) coordinators.delete(id);
  }
  for (const id of shown.keys()) {
    if (!runs.has(id)) shown.delete(id);
  }
  // Tokens read under other settings go at once, not when the limits are back.
  if (!shown.has("opencode-local") && shown.has("opencode-go")) {
    shown.set("opencode-go", shown.get("opencode-go").map(({ [OPENCODE_GO_TOKENS]: moved, ...card }) =>
      moved ? { ...card, tokenUsage: null, tokenEstimates: [] } : card));
  }
  order = [...runs.keys()];
  // What the OpenCode Go card shows also follows from OpenCode's settings.
  const clocksOf = (id) => [id, ...(id === "opencode-go" ? ["opencode-local"] : [])].map((key) => coordinators.get(key));
  await Promise.all([...runs].map(async ([clockId, answer]) => {
    const clocks = clocksOf(clockId);
    const [clock] = clocks;
    const cards = await answer;
    // The settings changed while this was on its way: it answers the old ones.
    if (clocksOf(clockId).some((now, index) => now !== clocks[index])) return;
    if (clock?.preview) {
      delete clock.preview;
      delete clock.pendingQuota;
    }
    // Filter at publication, after OpenCode Go can use the same log reading.
    // A key that was found and is refused mostly means a plan that has ended.
    // Nobody asked for that card, so it is not shown as something to repair,
    // and OpenCode keeps the tokens it would have had.
    const refused = card => clockId === "opencode-go" && ["auth_error", "needs_configuration"].includes(card.state) &&
      wasDiscovered(env, "OPENCODE_GO_API_KEY");
    shown.set(clockId, implicit.has(clockId)
      ? cards.filter(card => !card[EMPTY_LOCAL_READING] && !refused(card))
      : cards);
    options.onProgress?.();
  }));
  const providers = shownLocalProviders();
  if (!options.quiet) logTransitions(providers);
  return providers;
}
