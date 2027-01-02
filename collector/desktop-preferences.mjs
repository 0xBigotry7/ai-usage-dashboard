import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { isolateRelayOverrides } from "./private-env.mjs";
import { DISCOVERED } from "./shared.mjs";
import sources from "./desktop-sources.json" with { type: "json" };

const catalog = new Map(sources.map(source => [source.id, source]));
const defaults = { widgetEnabled: true, widgetHidden: [], language: null, shortcuts: {}, sources: {} };

const SETTINGS_FILE = join(".usage-hub", "desktop-connections.json");
const MAX_SETTINGS_BYTES = 2 * 1024 * 1024;

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export async function readDesktopPreferences(path = join(homedir(), SETTINGS_FILE)) {
  try {
    const info = await stat(path);
    if (!info.isFile()) throw new Error("it is not a regular file");
    if (info.size > MAX_SETTINGS_BYTES) throw new Error("the file is too large");
    const data = JSON.parse(await readFile(path, "utf8"));
    if (data?.version !== 1) throw new Error('it does not say "version": 1');
    if (data.sources !== undefined && !isPlainObject(data.sources)) {
      throw new Error('"sources" must be an object');
    }
    if (data.shortcuts !== undefined && !isPlainObject(data.shortcuts)) {
      throw new Error('"shortcuts" must be an object');
    }
    return {
      widgetEnabled: data.widgetEnabled !== false,
      // The ids of the cards the widget leaves out, picked in the macOS app.
      widgetHidden: Array.isArray(data.widgetHidden) ? data.widgetHidden.filter((id) => typeof id === "string") : [],
      // The language picked in the macOS app; null while it follows the system.
      language: typeof data.language === "string" ? data.language : null,
      shortcuts: data.shortcuts ?? {},
      sources: data.sources ?? {},
    };
  } catch (error) {
    if (error.code === "ENOENT") return defaults;
    // A broken file must not silently resume account access. The reason is
    // shown to the user, who may have edited the file by hand. The file is
    // named from the home folder: the message is part of the snapshot, which
    // the dashboard's page reads, and a full path starts with a login name.
    const reason = error instanceof SyntaxError ? "it is not valid JSON" : error.code ?? error.message;
    throw new Error(`Cannot read the connection settings in ~/${SETTINGS_FILE}: ${reason}. No source is read until this is fixed.`);
  }
}

const SETTINGS = { mode: ["auto", "on", "off"], method: ["default", "active", "passive", "hybrid"] };

// Extra env keys outside desktop-sources.json that affect a provider's output
// or endpoint, so editing ~/.usage-hub/env immediately resets its refresh clock.
const EXTRA_REVISION_KEYS = {
  alibaba: ["BAILIAN_CONFIG_DIR"],
  antigravity: ["USAGE_HUB_ANTIGRAVITY_PLAN", "USAGE_HUB_ANTIGRAVITY_LOG_ESTIMATE"],
  claude: ["USAGE_HUB_CLAUDE_LOG_ESTIMATE"],
  codex: ["USAGE_HUB_CODEX_LOG_ESTIMATE"],
  "command-code": ["USAGE_HUB_COMMAND_CODE_LOG_ESTIMATE"],
  "gemini-cli": ["USAGE_HUB_GEMINI_CLI_LOG_ESTIMATE"],
  "github-copilot": ["GITHUB_COPILOT_MONTHLY_CREDIT_LIMIT"],
  grok: ["USAGE_HUB_GROK_LOG_ESTIMATE"],
  kimi: ["KIMI_CODE_BASE_URL", "KIMI_CODE_HOME", "USAGE_HUB_KIMI_LOG_ESTIMATE"],
  mcode: ["USAGE_HUB_MCODE_LOG_ESTIMATE"],
  minimax: ["MINIMAX_API_KEY", "MINIMAX_API_HOST"],
  opencode: ["USAGE_HUB_OPENCODE_LOG_ESTIMATE"],
  "opencode-local": ["USAGE_HUB_OPENCODE_LOG_ESTIMATE"],
  "qwen-code": ["USAGE_HUB_QWEN_CODE_LOG_ESTIMATE"],
  relay: [
    "RELAY_REFRESH_TOKEN",
    "RELAY_CUSTOM_PATH",
    "RELAY_CUSTOM_AUTH",
    "RELAY_CUSTOM_REMAINING_PATH",
    "RELAY_CUSTOM_USED_PATH",
    "RELAY_CUSTOM_TOTAL_PATH",
    "RELAY_CUSTOM_CURRENCY",
    "RELAY_CUSTOM_DIVISOR",
  ],
  volcengine: [
    "VOLCENGINE_REGION",
    "VOLCENGINE_AGENT_ACCESS_KEY_ID",
    "VOLCENGINE_AGENT_SECRET_ACCESS_KEY",
    "ARKCLI_CONFIG_DIR",
  ],
  zai: [
    "Z_AI_API_KEY",
    "GLM_API_KEY",
    "ZHIPU_API_KEY",
    "Z_AI_API_REGION",
    "Z_AI_API_HOST",
    "BIGMODEL_TEAM_API_KEY",
    "ZAI_ZCODE_TOKEN",
    "ZAI_ZCODE_DEVICE_MID",
  ],
};

// What is wrong with a source's own entry, in words for its card.
function unknownSetting(record) {
  if (record !== undefined && !isPlainObject(record)) {
    return `This source entry must be an object in ~/${SETTINGS_FILE}. This source is off until that is corrected.`;
  }
  for (const [name, known] of Object.entries(SETTINGS)) {
    if (record?.[name] !== undefined && !known.includes(record[name])) {
      return `"${name}" must be ${known.slice(0, -1).join(", ")} or ${known.at(-1)} in ~/${SETTINGS_FILE}. This source is off until that is corrected.`;
    }
  }
  return null;
}

function ownSourceRecord(desktop, id) {
  const all = desktop?.sources;
  return isPlainObject(all) && Object.hasOwn(all, id) ? all[id] : undefined;
}

// An explicitly selected Claude profile must not inherit a different
// account's status line, sign-in or log directory. Keep separate directories
// when the user set both in the same configuration.
function isolateClaudeProfile(env, base, overrides) {
  const selected = overrides.USAGE_HUB_CLAUDE_SIGNIN_DIR || overrides.CLAUDE_CONFIG_DIR;
  const previous = base.USAGE_HUB_CLAUDE_SIGNIN_DIR?.trim() || base.CLAUDE_CONFIG_DIR?.trim() ||
    join(base.HOME || homedir(), ".claude");
  if (selected && selected !== previous) {
    if (!overrides.USAGE_HUB_CLAUDE_QUOTA_FILE) delete env.USAGE_HUB_CLAUDE_QUOTA_FILE;
    if (!overrides.USAGE_HUB_CLAUDE_SIGNIN_DIR) delete env.USAGE_HUB_CLAUDE_SIGNIN_DIR;
    if (!overrides.CLAUDE_CONFIG_DIR) env.CLAUDE_CONFIG_DIR = selected;
  }
  if (!env.CLAUDE_CONFIG_DIR?.trim() && env.USAGE_HUB_CLAUDE_SIGNIN_DIR?.trim()) {
    env.CLAUDE_CONFIG_DIR = env.USAGE_HUB_CLAUDE_SIGNIN_DIR.trim();
  }
}

export function sourceConfiguration(id, desktop, base = {}) {
  const record = ownSourceRecord(desktop, id);
  // A word this version does not know must never switch a source on or widen
  // what is asked of an account. That source is off and says why; the others
  // carry on.
  const problem = unknownSetting(record);
  const mode = problem ? "off" : record?.mode ?? "auto";
  const parent = id === "claude-fable" ? ownSourceRecord(desktop, "claude") : null;
  const fallback = parent?.method === "hybrid" ? "hybrid" : "default";
  const method = problem ? "default" : record?.method ?? fallback;
  const overrides = {};
  if (mode === "on") {
    for (const {key, kind} of catalog.get(id)?.fields ?? []) {
      const value = record?.values?.[key];
      if (kind === "toggle") overrides[key] = value === "1" ? "1" : "0";
      else if (typeof value === "string" && value.trim()) overrides[key] = value.trim();
    }
    if (id === "relay") isolateRelayOverrides(overrides);
  }
  // Fable is read with Claude's own account query, so it follows Claude: not
  // asked while Claude is off, or is read without asking.
  const blocked = id === "claude-fable" && (parent?.mode === "off" || Boolean(unknownSetting(parent)) ||
    parent?.method === "passive");
  // Hash only credential/configuration inputs. Never place these values in the public snapshot.
  // The token capacity is one of them: it is worked into a reading when the
  // reading is taken, so a new figure must not wait for the next one.
  const fields = catalog.get(id)?.fields ?? [];
  const env = { ...base, ...overrides };
  // What the user set is a choice, also where the same would have been found.
  if (base[DISCOVERED]) {
    env[DISCOVERED] = Object.fromEntries(Object.entries(base[DISCOVERED]).filter(([key]) => !Object.hasOwn(overrides, key)));
  }
  if (id === "claude" || id === "claude-fable") isolateClaudeProfile(env, base, overrides);
  const capacity = env[`USAGE_HUB_${String(id).toUpperCase()}_WEEKLY_TOKEN_CAPACITY`];
  const extras = (Object.hasOwn(EXTRA_REVISION_KEYS, id) ? EXTRA_REVISION_KEYS[id] : []).map((key) => env[key]);
  const revision = createHash("sha256").update(JSON.stringify([mode, method, ...fields.map(f => env[f.key]), capacity, ...extras])).digest("hex");
  return {mode: blocked ? "off" : mode, method, env, revision, problem};
}

const STALE_AFTER_MS = 10 * 60_000;
const CLAUDE_STALE_AFTER_MS = 45 * 60_000;

// When a window stops being valid: at its reset time, or for a manually
// entered day-only reset, at the end of that day. Returns -Infinity when a
// supplied resetsAt/resetDate is malformed so corrupt windows are rejected
// rather than kept alive forever (since NaN <= now is false).
function windowExpiry(window) {
  if (window.resetsAt != null && window.resetsAt !== "") {
    if (typeof window.resetsAt !== "string") return -Infinity;
    const parsed = Date.parse(window.resetsAt);
    return Number.isFinite(parsed) ? parsed : -Infinity;
  }
  if (window.resetDate != null && window.resetDate !== "") {
    if (typeof window.resetDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(window.resetDate)) {
      return -Infinity;
    }
    const [year, month, day] = window.resetDate.split("-").map(Number);
    if (month < 1 || month > 12 || day < 1 || day > new Date(Date.UTC(year, month, 0)).getUTCDate()) {
      return -Infinity;
    }
    const nextDay = new Date(`${window.resetDate}T00:00:00`);
    const end = nextDay.setDate(nextDay.getDate() + 1);
    return Number.isFinite(end) ? end : -Infinity;
  }
  return NaN;
}

// Same staleness rule as the menu bar and the web dashboard: a manual
// snapshot stays valid until its window ends; every other reading goes stale
// with age.
function staleAfter(provider) {
  const remoteTTL = provider.sourceKind === "remote_snapshot" && provider.attentionAfterSeconds;
  return Number.isFinite(remoteTTL) && remoteTTL > 0
    ? Math.min(7200, remoteTTL) * 1000
    : provider.id.startsWith("claude") ? CLAUDE_STALE_AFTER_MS : STALE_AFTER_MS;
}
const isStale = (provider, now) =>
  provider.sourceKind !== "manual" && !(now - Date.parse(provider.updatedAt) <= staleAfter(provider));

const isoTime = (value) => Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;

// A limit is as old as its own reading. One that another source reads, as
// Claude's Fable is, can be older than the plan it is a ring of.
function olderThanPlan(ring, provider, providers, now) {
  const source = ring.source !== provider.id && !isStale(provider, now) && providers.find((other) => other?.id === ring.source);
  return source && isStale(source, now) ? { stale: true, readAt: isoTime(source.updatedAt) } : {};
}

// Every limit of a plan as its card draws it (gauge.mjs), for the widget's
// rings and its line about pace: percentages, names of windows and times only.
function widgetLimits(provider, now, providers) {
  const pools = Array.isArray(provider.gauge?.pools) ? provider.gauge.pools : [];
  return pools.flatMap(({ name, rings }, pool) => rings.filter((ring) => !(windowExpiry(ring) <= now)).map((ring) => ({
    pool, ...(pools.length > 1 && name ? { allowance: name } : {}), ...(ring.scope ? { scope: ring.scope } : {}),
    caption: ring.caption, tag: ring.tag,
    remaining: Math.round(Math.max(0, Math.min(100, 100 - ring.usedPercent))),
    reset: ring.resetDate || ring.resetsAt || null, dayOnly: Boolean(ring.resetDate),
    ...(ring.durationSeconds ? { seconds: ring.durationSeconds } : {}),
    ...olderThanPlan(ring, provider, providers, now),
  })));
}

// The sandboxed widget can't read the app's settings, so the language comes
// along with the reading, also when readings are off: it still says so.
export function widgetSnapshot(snapshot, enabled, now = Date.now(), language = null, hidden = []) {
  if (!enabled) return {enabled: false, language, pools: []};
  const pools = [], balances = [];
  let plans = 0;
  for (const provider of Array.isArray(snapshot?.providers) ? snapshot.providers : []) {
    if (hidden.includes(provider?.id)) continue;
    // A prepaid source has no share left to show; a cap set on an OpenRouter key
    // is not what remains of the money.
    if (provider?.state === "ready" && provider.billing === "prepaid" && Number.isFinite(provider.balance?.value)) {
      balances.push({ id: provider.id, name: provider.name, value: provider.balance.value, unit: String(provider.balance.unit ?? "") });
    }
    // A limit that is a ring on another plan's card is not a plan of its own.
    if (provider?.state !== "ready" || provider.billing === "prepaid" || provider.mergedInto) continue;
    plans += 1;
    const withQuota = (Array.isArray(provider.windows) ? provider.windows : [])
      .filter(w => Number.isFinite(w?.usedPercent));
    const window = withQuota.find(w => w.id === "weekly") ?? withQuota.at(-1);
    if (!window) continue;
    const expiry = windowExpiry(window);
    if (expiry <= now) continue;
    const readAt = Date.parse(provider.updatedAt);
    const staleAt = Math.min(
      provider.sourceKind !== "manual" && Number.isFinite(readAt) ? readAt + staleAfter(provider) : Infinity,
      window.resetDate && Number.isFinite(expiry) ? expiry : Infinity,
    );
    pools.push({
      id: provider.id, name: provider.name,
      remaining: Math.round(Math.max(0, Math.min(100, 100 - window.usedPercent))),
      reset: window.resetDate || window.resetsAt || null, dayOnly: Boolean(window.resetDate),
      stale: isStale(provider, now),
      ...(provider.passive ? { passive: true } : {}),
      // WidgetKit may not ask again for a long time, so the widget is told
      // when this reading turns stale and can mark it by itself.
      staleAt: Number.isFinite(staleAt) ? new Date(staleAt).toISOString() : null,
      readAt: isoTime(provider.updatedAt),
      ...(typeof provider.plan === "string" ? { plan: provider.plan } : {}),
      ...(typeof provider.accent === "string" ? { accent: provider.accent } : {}),
      limits: widgetLimits(provider, now, snapshot.providers),
    });
  }
  pools.sort((a,b) => Number(a.stale) - Number(b.stale) || a.remaining - b.remaining || a.id.localeCompare(b.id));
  // The first readings after a start come in one by one. The widget asks again
  // only much later, so it is told when there may be more.
  return {enabled: true, language, pools, plans, balances, ...(snapshot?.collector?.initializing ? {initializing: true} : {})};
}
