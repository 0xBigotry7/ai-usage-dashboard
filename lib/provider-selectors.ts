/**
 * Pure read-model helpers over the sanitized usage payload: staleness and
 * risk classification, window/token-estimate selection, and reset resolution.
 */
import { formatAge } from "./format";
import { estimateNextResetAt } from "./reset-estimate";
import type {
  HistoryPoint,
  Provider,
  TokenUsage,
  WindowUsage,
} from "./usage-types";

const PROVIDER_STALE_AFTER_MS = 10 * 60 * 1000;
const CLAUDE_STALE_AFTER_MS = 45 * 60 * 1000;

/** Past its reset time, or past the end of a day-only reset date. */
export function isWindowExpired(window: WindowUsage, now = Date.now()) {
  if (!Number.isFinite(now)) return false;
  if (window.resetDate) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(window.resetDate);
    if (!match) return false;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const dayStart = new Date(year, month - 1, day);
    if (
      dayStart.getFullYear() !== year ||
      dayStart.getMonth() !== month - 1 ||
      dayStart.getDate() !== day
    ) {
      return false;
    }
    const dayAfter = new Date(year, month - 1, day + 1);
    return dayAfter.getTime() <= now;
  }
  return window.resetsAt ? Date.parse(window.resetsAt) <= now : false;
}

/**
 * Why a reading no longer describes the present, if it does not: its headline
 * limit has reset since, or it is simply old.
 */
function staleCause(provider: Provider, now: number): "reset" | "age" | null {
  // A reading taken before its window reset describes the last cycle.
  const primary = getPrimaryWindow(provider);
  if (primary && isWindowExpired(primary, now)) return "reset";
  if (provider.historyOnly) return "age";
  // A manual snapshot stays valid until its window ends.
  if (provider.sourceKind === "manual") return null;
  const updatedAt = new Date(provider.updatedAt).getTime();
  const staleAfterMs = provider.attentionAfterSeconds && provider.attentionAfterSeconds > 0
    ? provider.attentionAfterSeconds * 1000
    : provider.id.startsWith("claude")
    ? CLAUDE_STALE_AFTER_MS
    : PROVIDER_STALE_AFTER_MS;
  return !Number.isFinite(updatedAt) || now - updatedAt > staleAfterMs
    ? "age"
    : null;
}

/**
 * Same rule as the menu bar app (UsageMenuBarApp.swift) and the widget feed
 * (collector/desktop-preferences.mjs); keep the three in step. Callers pass
 * a ticking `now` so a card turns stale even when no new data arrives.
 */
export function isProviderStale(provider: Provider, now = Date.now()) {
  return staleCause(provider, now) !== null;
}

/**
 * The state pill of a stale source. A reading from a minute ago whose limit
 * has reset since is not old, so it does not say "Stale · just now".
 */
export function staleLabel(provider: Provider, now = Date.now()) {
  return staleCause(provider, now) === "reset"
    ? "Reset passed"
    : `Stale · ${formatAge(provider.updatedAt, now)}`;
}

export type ProviderHealth = "live" | "stale" | "unavailable";

/** A source that is not ready is never live, however recent its timestamp. */
export function providerHealth(
  provider: Provider,
  now = Date.now(),
): ProviderHealth {
  if (provider.state !== "ready") return "unavailable";
  return isProviderStale(provider, now) ? "stale" : "live";
}

/**
 * No reading yet, and nothing wrong: the first one is on its way, or a tool
 * only has to be opened once. The card's message says which. Same rule as
 * `isAwaited` in the menu bar app.
 */
export function isAwaited(provider: Provider) {
  return (
    provider.state === "waiting" ||
    (provider.state === "needs_configuration" && provider.sourceKind === "local_cache")
  );
}

/**
 * Something to act on. That is no reading still on its way, nor the age of one
 * that only its own tool can renew. Same rule as `needsAttention` in the menu
 * bar app.
 */
export function needsAttention(provider: Provider, now = Date.now()) {
  if (isAwaited(provider)) return false;
  const health = providerHealth(provider, now);
  return health === "unavailable" || (health === "stale" && !provider.passive);
}

/** "4 live · 1 stale · 2 unavailable", leaving out the empty groups. */
export function healthSummary(providers: Provider[], now = Date.now()) {
  const counts = { live: 0, remote: 0, stale: 0, unavailable: 0 };
  for (const provider of providers) {
    if (isAwaited(provider)) continue;
    const health = providerHealth(provider, now);
    counts[health === "live" && isRelayed(provider) ? "remote" : health] += 1;
  }
  return {
    ...counts,
    attention: providers.filter((provider) => needsAttention(provider, now)).length,
    /** A slow tool's first reading can still be on its way after the others. */
    reading: providers.some((provider) => provider.state === "waiting"),
    text: (["live", "remote", "stale", "unavailable"] as const)
      .filter((health) => counts[health] > 0)
      .map((health) => `${counts[health]} ${health}`)
      .join(" · "),
  };
}

export function providerStateLabel(provider: Provider, now = Date.now()) {
  switch (provider.state) {
    case "ready":
      if (isProviderStale(provider, now)) return "Data stale";
      if (isRelayed(provider)) return "Remote snapshot";
      return provider.sourceKind === "manual" ? "Manual snapshot" : "Live";
    case "waiting":
      return "Reading…";
    case "needs_configuration":
      if (provider.sourceKind === "local_cache") return "No reading yet";
      return provider.sourceKind === "manual" ? "Awaiting entry" : "Needs setup";
    case "auth_error":
      return "Sign-in required";
    default:
      return "Connection error";
  }
}

/** Weekly when it has a reading, otherwise the last window that has one. */
export function getPrimaryWindow(provider: Provider) {
  const withReading = provider.windows.filter(
    (window) => typeof window.usedPercent === "number" && Number.isFinite(window.usedPercent),
  );
  return (
    withReading.find((window) => window.id === "weekly") ||
    withReading[withReading.length - 1] ||
    null
  );
}

/**
 * The limit closest to running out. One whose reset has passed is left out:
 * its figure belongs to the cycle before.
 */
export function getPeakWindow(provider: Provider, now = Date.now()) {
  return provider.windows
    .filter(
      (window): window is WindowUsage & { usedPercent: number } =>
        typeof window.usedPercent === "number" &&
        Number.isFinite(window.usedPercent) &&
        !isWindowExpired(window, now),
    )
    .sort((left, right) => right.usedPercent - left.usedPercent)[0] || null;
}

/**
 * The windows a small tile has room for: the ones closest to running out, in
 * the source's own order. Taking the first few instead could leave out the
 * very limit that is about to stop the user.
 */
export function getTightestWindows(provider: Provider, count: number) {
  if (!Number.isFinite(count) || count <= 0) return [];
  const withReading = provider.windows.filter(
    (window): window is WindowUsage & { usedPercent: number } =>
      typeof window.usedPercent === "number" &&
      Number.isFinite(window.usedPercent),
  );
  const kept = new Set(
    [...withReading]
      .sort((left, right) => right.usedPercent - left.usedPercent)
      .slice(0, Math.floor(count)),
  );
  return withReading.filter((window) => kept.has(window));
}

export function getTokenEstimates(provider: Provider) {
  if (provider.tokenEstimates?.length) return provider.tokenEstimates;
  return provider.tokenUsage ? [provider.tokenUsage] : [];
}

export function tokenBasisLabel(basis: TokenUsage["basis"]) {
  if (basis === "quota_percentage") return "quota percentage conversion";
  if (basis === "api_usage") return "official API usage";
  if (basis === "synced_logs") return "Cloud Sync, UTC days";
  return "local CLI logs";
}

export function tokenPeriodLabel(usage: TokenUsage) {
  if (usage.periodId === "today") return "Today";
  if (usage.periodId === "weekly_cycle") return "Subscription cycle";
  if (usage.periodId === "weekly_quota") return "Weekly quota";
  if (usage.periodId === "rolling_7d" || usage.periodId === "last_7_days") {
    return "Past 7 days";
  }
  return usage.basis === "quota_percentage" ? "Weekly quota" : "Reporting period";
}

/**
 * `relayed` is for a count taken on another machine: on a hosted copy, or on a
 * card a second collector passed on. "This device" would name the wrong one.
 */
export function tokenScopeLabel(usage: TokenUsage, relayed = false) {
  if (usage.scope === "account" || usage.basis === "api_usage") {
    return "account-wide";
  }
  if (
    usage.scope === "calibrated_quota" ||
    usage.basis === "quota_percentage"
  ) {
    return "calibrated capacity";
  }
  if (usage.scope === "synced_device") return "your other computers";
  return relayed ? "the collector's device only" : "this device only";
}

/** The card was read on another machine and passed on to this collector. */
export function isRelayed(provider: Provider) {
  return provider.sourceKind === "remote_snapshot";
}

type Risk = "normal" | "warning" | "critical";

export function windowRisk(
  window: WindowUsage | null,
  warningThreshold: number,
  now = Date.now(),
): Risk {
  const percent = window?.usedPercent;
  if (
    !window ||
    typeof percent !== "number" ||
    !Number.isFinite(percent) ||
    !Number.isFinite(warningThreshold)
  ) {
    return "normal";
  }
  // Past its reset, the figure belongs to the cycle before.
  if (isWindowExpired(window, now)) return "normal";
  if (percent >= Math.min(95, warningThreshold + 20)) return "critical";
  if (percent >= warningThreshold) return "warning";
  return "normal";
}

/** A provider is as low as the limit closest to running out. */
export function providerRisk(
  provider: Provider,
  warningThreshold: number,
  now = Date.now(),
) {
  return windowRisk(getPeakWindow(provider, now), warningThreshold, now);
}

/** What to call a limit that has reached the warning threshold. */
export function riskLabel(window: WindowUsage) {
  return (window.usedPercent ?? 0) >= 100 ? "used up" : "low quota";
}

const TREND_HOURS = 24;
const HOUR_MS = 3_600_000;

/** One figure per hour, oldest first; null for an hour without a reading. */
export type TrendBars = (number | null)[];

/**
 * The past 24 hours of every card's headline limit: the share used at the last
 * reading of each hour. An hour the machine slept through stays empty, so a
 * gap is drawn as a gap. Hours are counted back from the newest point held,
 * which makes the last bar the latest reading. A card with no reading in the
 * period has no entry.
 *
 * Built once per history answer for all cards: `history` is in time order and
 * holds a week of points for every source.
 */
export function buildTrendBars(
  providers: Provider[],
  history: HistoryPoint[],
): ReadonlyMap<Provider["id"], TrendBars> {
  const series = new Map<string, Provider["id"]>();
  for (const provider of providers) {
    const primary = getPrimaryWindow(provider);
    if (primary) series.set(`${provider.id}:${primary.id}`, provider.id);
  }
  const trends = new Map<Provider["id"], TrendBars>();
  if (!series.size || !history.length) return trends;
  const newest = Date.parse(history.at(-1)?.capturedAt ?? "");
  if (!Number.isFinite(newest)) return trends;
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const point = history[index];
    const capturedMs = Date.parse(point.capturedAt);
    if (!Number.isFinite(capturedMs)) continue;
    const hoursBack = Math.floor((newest - capturedMs) / HOUR_MS);
    if (hoursBack < 0) continue;
    if (hoursBack >= TREND_HOURS) break;
    const providerId = series.get(`${point.providerId}:${point.windowId}`);
    if (
      !providerId ||
      typeof point.usedPercent !== "number" ||
      !Number.isFinite(point.usedPercent)
    ) {
      continue;
    }
    let bars = trends.get(providerId);
    if (!bars) {
      bars = new Array<number | null>(TREND_HOURS).fill(null);
      trends.set(providerId, bars);
    }
    // Walking back in time, the first reading met in an hour is its last.
    bars[TREND_HOURS - 1 - hoursBack] ??= point.usedPercent;
  }
  return trends;
}

/** The trend in words, for a reader who cannot see the bars. */
export function describeTrend(bars: TrendBars) {
  const readings = bars.filter(
    (value): value is number =>
      typeof value === "number" && Number.isFinite(value),
  );
  if (!readings.length) {
    return "Share used over the past 24 hours, no readings yet";
  }
  return `Share used over the past 24 hours, one bar per hour: from ${Math.round(
    readings[0],
  )}% to ${Math.round(readings[readings.length - 1])}%`;
}

export function getPreferredTokenEstimate(estimates: TokenUsage[]) {
  return (
    estimates.find(
      (estimate) =>
        estimate.basis === "session_logs" && estimate.periodId === "today",
    ) ||
    estimates.find(
      (estimate) =>
        estimate.basis === "api_usage" && estimate.periodId === "today",
    ) ||
    estimates.find((estimate) => estimate.basis === "api_usage") ||
    estimates.find(
      (estimate) =>
        estimate.basis === "session_logs" &&
        estimate.periodId === "weekly_cycle",
    ) ||
    estimates.find((estimate) => estimate.basis === "session_logs") ||
    estimates.find((estimate) => estimate.basis === "quota_percentage") ||
    null
  );
}

export function getPreferredTokenUsage(provider: Provider) {
  return (
    provider.tokenUsage ||
    getPreferredTokenEstimate(getTokenEstimates(provider))
  );
}

export type ResolvedReset = {
  resetsAt: string | null;
  estimated: boolean;
};

/** Lookup of resolved resets built once per payload; see buildResetLookup. */
export type ResetLookup = ReadonlyMap<string, ResolvedReset>;

const NO_RESET: ResolvedReset = { resetsAt: null, estimated: false };

/** The source a card belongs to: `grok--k3f9` is one of Grok's accounts. */
export function sourceOf(providerId: Provider["id"]): string {
  return providerId.split("--")[0];
}

const CONFIGURABLE_CLI_SOURCES = new Set([
  "kimi",
  "openai-api",
  "openrouter",
  "deepseek",
  "opencode-go",
  "github-copilot",
]);

/**
 * Interactive CLI setup command for key-configured sources, or null when a
 * source is configured another way (local vendor CLI login or manual form).
 */
export function getConfigureCommand(providerId: Provider["id"]): string | null {
  if (typeof providerId !== "string" || !providerId) return null;
  const normalized = providerId.toLowerCase();
  const base = sourceOf(normalized);
  const target = CONFIGURABLE_CLI_SOURCES.has(normalized)
    ? normalized
    : CONFIGURABLE_CLI_SOURCES.has(base)
      ? base
      : null;
  return target ? `npx burnrings configure ${target}` : null;
}

function parseProviderListParam(
  params: URLSearchParams,
  key: string,
): Set<string> {
  const result = new Set<string>();
  for (const raw of params.getAll(key)) {
    for (const part of raw.split(",")) {
      const token = part.trim().toLowerCase();
      if (token) result.add(token);
    }
  }
  return result;
}

function matchesProviderSet(providerId: string, targets: ReadonlySet<string>) {
  const normalized = providerId.toLowerCase();
  return targets.has(normalized) || targets.has(sourceOf(normalized));
}

/**
 * Filters `/display` providers by kiosk URL parameters (`?only=codex,claude`
 * and `?hide=kimi,muse`), matching case-insensitively on provider or base
 * source ID. Without query filters, returns `providers` unchanged.
 */
export function filterDisplayProviders(
  providers: Provider[],
  search: string,
  allProviders?: Provider[],
): Provider[] {
  if (!search) return providers;
  const params = new URLSearchParams(
    search.startsWith("?") ? search.slice(1) : search,
  );
  const only = parseProviderListParam(params, "only");
  const hide = parseProviderListParam(params, "hide");
  if (!only.size && !hide.size) return providers;
  const base = only.size ? (allProviders ?? providers) : providers;
  return base.filter((provider) => {
    if (only.size && !matchesProviderSet(provider.id, only)) return false;
    if (hide.size && matchesProviderSet(provider.id, hide)) return false;
    return true;
  });
}

function resolveReset(
  providerId: Provider["id"],
  window: WindowUsage | undefined | null,
  history: HistoryPoint[],
): ResolvedReset {
  if (!window) return NO_RESET;
  if (window.resetsAt) {
    return { resetsAt: window.resetsAt, estimated: false };
  }
  if (sourceOf(providerId) === "antigravity" || window.resetDate || window.durationSeconds === null) {
    return NO_RESET;
  }
  const resetsAt = estimateNextResetAt({
    providerId,
    windowId: window.id,
    durationSeconds: window.durationSeconds,
    history,
  });
  return {
    resetsAt,
    estimated: resetsAt !== null,
  };
}

/**
 * Resolves the reset for every window of every provider exactly once, so
 * cards, the next-reset overview, and the copy summary all read the same
 * precomputed values instead of re-deriving them from history.
 */
export function buildResetLookup(
  providers: Provider[],
  history: HistoryPoint[],
): ResetLookup {
  const resets = new Map<string, ResolvedReset>();
  const needsEstimate: { key: string; providerId: Provider["id"]; window: WindowUsage }[] = [];
  for (const provider of providers) {
    for (const window of provider.windows) {
      const key = `${provider.id}:${window.id}`;
      if (window.resetsAt) {
        resets.set(key, { resetsAt: window.resetsAt, estimated: false });
      } else if (
        sourceOf(provider.id) === "antigravity" ||
        window.resetDate ||
        window.durationSeconds === null
      ) {
        resets.set(key, NO_RESET);
      } else {
        needsEstimate.push({ key, providerId: provider.id, window });
      }
    }
  }
  if (needsEstimate.length > 0) {
    // Partition history once across only the series that actually need an
    // estimate, avoiding an O(windows × history) rescan on every update.
    const grouped = new Map<string, HistoryPoint[]>();
    for (const entry of needsEstimate) grouped.set(entry.key, []);
    for (const point of history) {
      const bucket = grouped.get(`${point.providerId}:${point.windowId}`);
      if (bucket) bucket.push(point);
    }
    for (const entry of needsEstimate) {
      resets.set(
        entry.key,
        resolveReset(entry.providerId, entry.window, grouped.get(entry.key) || []),
      );
    }
  }
  return resets;
}

export function lookupReset(
  resets: ResetLookup,
  providerId: Provider["id"],
  window: WindowUsage | undefined | null,
): ResolvedReset {
  if (!window) return NO_RESET;
  return resets.get(`${providerId}:${window.id}`) || NO_RESET;
}

export function pickNextReset<T extends { resetsAt: string | null }>(
  resets: T[],
  now: number,
) {
  if (!Number.isFinite(now)) return undefined;
  let earliest: T | undefined;
  let earliestTime = Infinity;
  for (const reset of resets) {
    if (!reset.resetsAt) continue;
    const time = Date.parse(reset.resetsAt);
    if (Number.isFinite(time) && time > now && time < earliestTime) {
      earliest = reset;
      earliestTime = time;
    }
  }
  return earliest;
}
