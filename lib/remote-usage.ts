import pkg from "../package.json" with { type: "json" };

/**
 * The gate in front of the hosted dashboard. Everything a collector uploads is
 * rebuilt here field by field: what is not listed is dropped, what is listed
 * is checked and bounded, and a value that is missing stays missing. Stored
 * rows go through the same gate again on the way out.
 */
const PROVIDER_ORDER = [
  "codex",
  "claude",
  "claude-fable",
  "kimi",
  "openai-api",
  "openrouter",
  "github-copilot",
  "deepseek",
  "opencode-go",
  "grok",
  "antigravity",
];

// `codex--w` is one of Codex's accounts. Same rule as sourceOf in
// provider-selectors, which is not imported: the collector's tests load this
// file on plain Node, where it must stand alone.
function sourceOf(id: string) {
  return id.split("--")[0];
}

function sourceRank(source: string) {
  const rank = PROVIDER_ORDER.indexOf(source);
  return rank === -1 ? PROVIDER_ORDER.length : rank;
}

// Room for every built-in source with a few accounts each. The ingest route's
// body limit is what really bounds an upload; this only stops a flood of
// tiny entries.
const MAX_PROVIDERS = 32;
const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const PROVIDER_STATES = new Set([
  "ready",
  "needs_configuration",
  "auth_error",
  "error",
]);
const COLLECTOR_STATES = new Set([
  "online",
  "attention",
  "starting",
  "error",
]);
const WINDOW_ID_PATTERN = /^[a-z0-9_]+$/;
const TOKEN_PERIOD_IDS = new Set([
  "today",
  "weekly_cycle",
  "rolling_7d",
  "weekly_quota",
]);
const TOKEN_SCOPES = new Set([
  "local_device",
  "account",
  "calibrated_quota",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function boundedString(value: unknown, maxLength: number) {
  return typeof value === "string" ? value.slice(0, maxLength) : null;
}

// Strips line breaks and invisible control/bidi characters without applying
// credential heuristics (so long identifiers or unit names stay intact).
function cleanBoundedString(value: unknown, maxLength: number) {
  if (typeof value !== "string") return null;
  return value.replace(LINE_BREAKS, " ").replace(UNSEEN, "").slice(0, maxLength);
}

// What free text must not carry to a page other people can open: something
// shaped like a credential, a place on the sender's machine or network, or a
// person's address. The collector removes paths and addresses before it sends;
// this is the gate for whatever else arrives. Characters that draw nothing or
// reorder the line go too, but not the two joiners (U+200C, U+200D): Persian
// and Indic words and many emoji are spelled with them.
const LINE_BREAKS = /\s*[\n\r]\s*|\t+/g;
const UNSEEN = /[\u0000-\u001f\u007f-\u009f\u200b\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;
const SCRUBBED: [RegExp, string][] = [
  [/\bBearer\s+\S+/gi, "[credential]"],
  [/\b(?:sk|pk|rk)-[\w-]{8,}|\bgh[opsur]_\w{20,}|\bgithub_pat_\w{20,}/g, "[credential]"],
  [/\beyJ[\w-]{8,}\.[\w-]{8,}(?:\.[\w-]+)?/g, "[credential]"],
  [/\b[0-9a-f]{32,}\b|[\w-]{40,}/gi, "[credential]"],
  [/(?:file:\/\/|(?<![\w./~-]))(?:~|\/(?:Users|home|root|private|var|tmp|opt|usr|mnt|Volumes|Applications|Library|System))\/[^\s"'`,;:)]*|\b[A-Za-z]:\\[^\s"'`,;)]*/g, "[path]"],
  [/[^\s"'<>(=:/]+@[^\s"'<>)=:/]+\.[A-Za-z]{2,}/g, "[account]"],
  [/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "[host]"],
  [/\b[\w-]+(?:\.[\w-]+)*\.(?:local|localdomain|internal|lan|corp|home)\b/gi, "[host]"],
];

// For text a person or a program wrote freely. Ids and model names are checked
// against their own patterns instead: a long model name is not a key.
function freeText(value: unknown, maxLength: number) {
  if (typeof value !== "string") return null;
  return SCRUBBED.reduce(
    (text, [pattern, word]) => text.replace(pattern, word),
    // A message of two lines stays two phrases.
    value.replace(LINE_BREAKS, " ").replace(UNSEEN, ""),
  ).slice(0, maxLength);
}

// Only real numbers count: Number("") and Number([]) are 0, which would turn
// a missing reading into "nothing used".
function boundedNumber(value: unknown, minimum: number, maximum: number) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.max(minimum, Math.min(maximum, value));
}

// An id is a key, so it is taken whole or refused. Cutting a long one short
// could merge two providers into one card.
function providerId(value: unknown) {
  return typeof value === "string" && PROVIDER_ID_PATTERN.test(value)
    ? value
    : null;
}

function safeIso(value: unknown) {
  if (typeof value !== "string") return null;
  const date = new Date(value);
  const time = date.getTime();
  if (!Number.isFinite(time)) return null;
  // Require 4-digit UTC years so canonical ISO strings always sort
  // chronologically in SQLite/D1 TEXT columns.
  const year = date.getUTCFullYear();
  if (year < 1970 || year > 9999) return null;
  return date.toISOString();
}

function safeCalendarDate(value: unknown) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return null;
  }
  const iso = safeIso(`${value}T00:00:00.000Z`);
  return iso && iso.slice(0, 10) === value ? value : null;
}

// null when the sender gave no count. Callers leave the field out or drop the
// whole estimate; a made-up 0 would read as "nothing used".
function boundedToken(value: unknown) {
  const number = boundedNumber(value, 0, Number.MAX_SAFE_INTEGER);
  return number === null ? null : Math.floor(number);
}

function sanitizeTokenModel(value: unknown, basis: string) {
  if (!isPlainObject(value)) return null;
  const input = value;
  const id = boundedString(input.id, 80);
  const label = boundedString(input.label, 60);
  const rawWindowId = boundedString(input.windowId, 40);
  const windowId =
    rawWindowId && WINDOW_ID_PATTERN.test(rawWindowId) ? rawWindowId : null;
  const estimatedTokens = boundedToken(input.estimatedTokens);
  const inputTokens = boundedToken(input.inputTokens);
  const outputTokens = boundedToken(input.outputTokens);
  const reasoningOutputTokens = boundedToken(input.reasoningOutputTokens);
  const cachedInputTokens = boundedToken(input.cachedInputTokens);
  const requestCount = boundedToken(input.requestCount);
  const usedPercent = boundedNumber(input.usedPercent, 0, 100);
  const capacityTokens = boundedToken(input.capacityTokens);
  if (
    !id ||
    !label ||
    estimatedTokens === null ||
    !/^[a-zA-Z0-9._:/-]+$/.test(id) ||
    (basis === "quota_percentage" &&
      (!windowId ||
        usedPercent === null ||
        capacityTokens === null)) ||
    /[\u0000-\u001f\u007f-\u009f\u200b\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/.test(label)
  ) {
    return null;
  }
  return {
    id,
    label,
    ...(windowId ? { windowId } : {}),
    ...(basis === "quota_percentage" &&
    usedPercent !== null &&
    capacityTokens !== null
      ? { usedPercent, capacityTokens }
      : {}),
    estimatedTokens,
    ...(basis === "session_logs" || basis === "api_usage"
      ? {
          ...(inputTokens !== null ? { inputTokens } : {}),
          ...(outputTokens !== null ? { outputTokens } : {}),
          ...(reasoningOutputTokens !== null
            ? { reasoningOutputTokens }
            : {}),
        }
      : {}),
    ...(basis === "api_usage" && requestCount !== null
      ? { requestCount }
      : {}),
    ...(basis === "session_logs"
      ? {
          ...(cachedInputTokens !== null ? { cachedInputTokens } : {}),
        }
      : {}),
    countedInTotal: input.countedInTotal === true,
  };
}

function sanitizeTokenUsage(value: unknown) {
  if (!isPlainObject(value)) return null;
  const input = value;
  const basis = boundedString(input.basis, 40);
  const rawPeriodId = boundedString(input.periodId, 40);
  const rawScope = boundedString(input.scope, 40);
  const totalTokens = boundedToken(input.totalTokens);
  const inputTokens = boundedToken(input.inputTokens);
  const outputTokens = boundedToken(input.outputTokens);
  const reasoningOutputTokens = boundedToken(input.reasoningOutputTokens);
  const cachedInputTokens = boundedToken(input.cachedInputTokens);
  // The total is the estimate; without it there is nothing to show.
  if (totalTokens === null) return null;
  if (
    basis !== "quota_percentage" &&
    basis !== "session_logs" &&
    basis !== "api_usage"
  ) {
    return null;
  }
  const seenModels = new Set<string>();
  const models = (Array.isArray(input.models) ? input.models : [])
    .slice(0, 24)
    .map((model) => sanitizeTokenModel(model, basis))
    .filter((model): model is NonNullable<typeof model> => Boolean(model))
    .sort((left, right) => right.estimatedTokens - left.estimatedTokens)
    .filter((model) => {
      if (seenModels.has(model.id)) return false;
      seenModels.add(model.id);
      return true;
    });
  if (models.length === 0) return null;
  if (basis === "quota_percentage") {
    const usedPercent = boundedNumber(input.usedPercent, 0, 100);
    const capacityTokens = boundedToken(input.capacityTokens);
    // This kind is percentage × capacity, so it needs both.
    if (usedPercent === null || capacityTokens === null) return null;
    const rawWindowId = boundedString(input.windowId, 40);
    return {
      basis,
      periodId:
        rawPeriodId && TOKEN_PERIOD_IDS.has(rawPeriodId)
          ? rawPeriodId
          : "weekly_quota",
      scope:
        rawScope && TOKEN_SCOPES.has(rawScope)
          ? rawScope
          : "calibrated_quota",
      estimated: true,
      totalTokens,
      capacityTokens,
      usedPercent,
      windowId:
        rawWindowId && WINDOW_ID_PATTERN.test(rawWindowId)
          ? rawWindowId
          : "weekly",
      models,
      assumption:
        freeText(input.assumption, 240) ||
        "Estimated as weekly quota percentage × subscription capacity.",
    };
  }
  if (basis === "api_usage") {
    const rawRequestCount = boundedNumber(input.requestCount, 0, 1_000_000_000);
    const requestCount =
      rawRequestCount === null ? null : Math.floor(rawRequestCount);
    return {
      basis,
      periodId:
        rawPeriodId && TOKEN_PERIOD_IDS.has(rawPeriodId)
          ? rawPeriodId
          : "rolling_7d",
      scope:
        rawScope && TOKEN_SCOPES.has(rawScope) ? rawScope : "account",
      estimated: false,
      totalTokens,
      ...(inputTokens !== null ? { inputTokens } : {}),
      ...(outputTokens !== null ? { outputTokens } : {}),
      ...(reasoningOutputTokens !== null ? { reasoningOutputTokens } : {}),
      periodSeconds:
        boundedNumber(input.periodSeconds, 60, 31_536_000) || 604_800,
      ...(requestCount !== null ? { requestCount } : {}),
      models,
      assumption:
        freeText(input.assumption, 240) ||
        "Per-model usage from the provider's official usage API.",
    };
  }
  const rawSessionCount = boundedNumber(input.sessionCount, 0, 1_000_000);
  const sessionCount =
    rawSessionCount === null ? null : Math.floor(rawSessionCount);
  const coverageNote = freeText(input.coverageNote, 240);
  return {
    basis,
    periodId:
      rawPeriodId && TOKEN_PERIOD_IDS.has(rawPeriodId)
        ? rawPeriodId
        : "weekly_cycle",
    scope:
      rawScope && TOKEN_SCOPES.has(rawScope) ? rawScope : "local_device",
    estimated: input.estimated === true,
    totalTokens,
    ...(inputTokens !== null ? { inputTokens } : {}),
    ...(cachedInputTokens !== null ? { cachedInputTokens } : {}),
    ...(outputTokens !== null ? { outputTokens } : {}),
    ...(reasoningOutputTokens !== null ? { reasoningOutputTokens } : {}),
    periodSeconds: boundedNumber(input.periodSeconds, 60, 31_536_000) || 604_800,
    periodStartAt: safeIso(input.periodStartAt),
    ...(sessionCount !== null ? { sessionCount } : {}),
    models,
    assumption:
      freeText(input.assumption, 240) ||
      "Estimated from token_count deltas in local session logs.",
    ...(coverageNote ? { coverageNote } : {}),
  };
}

function sanitizeWindow(value: unknown) {
  if (!isPlainObject(value)) return null;
  const input = value;
  const id = boundedString(input.id, 40);
  const label = freeText(input.label, 40);
  if (!id || !label || !WINDOW_ID_PATTERN.test(id)) return null;
  // The pool a limit belongs to, where one card holds more than one: the
  // rings on a Mac that reads this copy are grouped by it.
  const group = freeText(input.group, 40);
  const groupRank = boundedNumber(input.groupRank, 0, 99);
  const resetDate = safeCalendarDate(input.resetDate);
  return {
    id,
    label,
    durationSeconds: boundedNumber(input.durationSeconds, 1, 31_536_000),
    usedPercent: boundedNumber(input.usedPercent, 0, 100),
    used: boundedNumber(input.used, 0, Number.MAX_SAFE_INTEGER),
    limit: boundedNumber(input.limit, 0, Number.MAX_SAFE_INTEGER),
    remaining: boundedNumber(input.remaining, 0, Number.MAX_SAFE_INTEGER),
    resetsAt: safeIso(input.resetsAt),
    ...(resetDate ? { resetDate } : {}),
    ...(group ? { group } : {}),
    ...(typeof input.groupBrand === "string" && PROVIDER_ID_PATTERN.test(input.groupBrand)
      ? { groupBrand: input.groupBrand } : {}),
    ...(groupRank !== null ? { groupRank } : {}),
  };
}

function sanitizeWindows(value: unknown) {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const windows: NonNullable<ReturnType<typeof sanitizeWindow>>[] = [];
  for (const item of value) {
    if (windows.length >= 8) break;
    const window = sanitizeWindow(item);
    if (!window || seen.has(window.id)) continue;
    seen.add(window.id);
    windows.push(window);
  }
  return windows;
}

function sanitizeUsageDetails(value: unknown) {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const details: { label: string; value: string }[] = [];
  for (const detail of value) {
    if (details.length >= 8) break;
    if (!isPlainObject(detail)) continue;
    const label = freeText(detail.label, 55);
    const text = freeText(detail.value, 80);
    if (!label || !text || seen.has(label)) continue;
    seen.add(label);
    details.push({ label, value: text });
  }
  return details;
}

function sanitizeReadings(value: unknown) {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const readings = [];
  for (const reading of value) {
    if (readings.length >= 3) break;
    if (!isPlainObject(reading)) continue;
    const id = providerId(reading.id);
    const name = freeText(reading.name, 40);
    const scope = freeText(reading.scope, 55);
    if (!id || !name || !scope || seen.has(id)) continue;
    seen.add(id);
    readings.push({
      id,
      name,
      scope,
      windows: sanitizeWindows(reading.windows),
      updatedAt: safeIso(reading.updatedAt),
      details: sanitizeUsageDetails(reading.details),
      message: freeText(reading.message, 240),
    });
  }
  return readings;
}

const DAY_SECONDS = 86_400;

// Unlike a clamped reading, an out-of-range spend figure is dropped: pulling
// a negative amount up to zero would report "nothing spent".
function numberWithin(value: unknown, minimum: number, maximum: number) {
  const bounded = boundedNumber(value, minimum, maximum);
  return bounded === value ? bounded : null;
}

// The amount, its unit and its starting time are the reading; without any of
// them there is nothing honest to show, so the whole field is dropped.
function sanitizeSpend(value: unknown) {
  if (!isPlainObject(value)) return null;
  const input = value;
  const amount = numberWithin(input.amount, 0, Number.MAX_SAFE_INTEGER);
  const periodSeconds = numberWithin(input.periodSeconds, 0, 31_536_000);
  const since = safeIso(input.since);
  const unit = cleanBoundedString(input.unit, 20);
  if (amount === null || periodSeconds === null || !since || unit === null) {
    return null;
  }
  // Under a day of readings makes no pace. If the sender put one in anyway,
  // it goes.
  const projected = periodSeconds >= DAY_SECONDS;
  return {
    amount,
    unit,
    since,
    periodSeconds,
    perDay: projected
      ? numberWithin(input.perDay, 0, Number.MAX_SAFE_INTEGER)
      : null,
    runwayDays: projected
      ? numberWithin(input.runwayDays, 0, Number.MAX_SAFE_INTEGER)
      : null,
    estimated: true as const,
  };
}

function sanitizeProvider(value: unknown) {
  if (!isPlainObject(value)) return null;
  const input = value;
  const id = providerId(input.id);
  const state = boundedString(input.state, 40);
  if (
    !id ||
    !state ||
    !PROVIDER_STATES.has(state)
  ) {
    return null;
  }
  const windows = sanitizeWindows(input.windows);
  const balanceInput = isPlainObject(input.balance) ? input.balance : null;
  // An overdrawn account reports a negative balance; pulling it up to zero
  // would hide the debt.
  const balanceValue = balanceInput
    ? boundedNumber(
        balanceInput.value,
        -Number.MAX_SAFE_INTEGER,
        Number.MAX_SAFE_INTEGER,
      )
    : null;
  const balance =
    balanceInput && balanceValue !== null
      ? {
          label: freeText(balanceInput.label, 40) || "Balance",
          value: balanceValue,
          unit: cleanBoundedString(balanceInput.unit, 20) || "",
          ...(balanceInput.approximate === true ? { approximate: true } : {}),
        }
      : null;

  return {
    id,
    name: freeText(input.name, 60) || id,
    // As long as the logo tile is wide, counted in characters: half an emoji
    // is not one.
    shortName: [
      ...(freeText(input.shortName, 8)?.trim() || id.slice(0, 2).toUpperCase()),
    ]
      .slice(0, 3)
      .join(""),
    accent:
      typeof input.accent === "string" &&
      /^#[0-9a-fA-F]{6}$/.test(input.accent)
        ? input.accent
        : "#7bf1a8",
    state,
    ...(input.billing === "prepaid"
      ? { billing: "prepaid" as const, spend: sanitizeSpend(input.spend) }
      : {}),
    plan: freeText(input.plan, 80),
    source: freeText(input.source, 80) || "Remote collector",
    sourceKind: cleanBoundedString(input.sourceKind, 40),
    // Never stamp the current time on a reading that came without one: an
    // empty value is shown as stale, which is the honest answer.
    updatedAt: safeIso(input.updatedAt) || "",
    windows,
    balance,
    usageDetails: sanitizeUsageDetails(input.usageDetails),
    ...(Array.isArray(input.readings) ? { readings: sanitizeReadings(input.readings) } : {}),
    message: freeText(input.message, 240),
    tokenUsage: sanitizeTokenUsage(input.tokenUsage),
    tokenEstimates: (Array.isArray(input.tokenEstimates)
      ? input.tokenEstimates
      : input.tokenUsage
        ? [input.tokenUsage]
        : []
    )
      .slice(0, 4)
      .map(sanitizeTokenUsage)
      .filter(
        (estimate): estimate is NonNullable<typeof estimate> =>
          Boolean(estimate),
      ),
  };
}

export function sanitizeRemoteSnapshot(value: unknown) {
  if (!isPlainObject(value)) {
    throw new Error("Snapshot must be an object");
  }
  const input = value;
  // Validate first, cut after: an entry that is refused or duplicated must
  // not take the place of a good one further down the list.
  const seenIds = new Set<string>();
  const providers: NonNullable<ReturnType<typeof sanitizeProvider>>[] = [];
  if (Array.isArray(input.providers)) {
    for (const candidate of input.providers) {
      if (providers.length >= MAX_PROVIDERS) break;
      const provider = sanitizeProvider(candidate);
      if (!provider || seenIds.has(provider.id)) continue;
      seenIds.add(provider.id);
      providers.push(provider);
    }
  }
  if (providers.length === 0) {
    throw new Error("Snapshot has no valid providers");
  }
  const collector = isPlainObject(input.collector) ? input.collector : {};
  const rawCollectorState = cleanBoundedString(collector.state, 20);
  return {
    generatedAt: safeIso(input.generatedAt) || new Date().toISOString(),
    collector: {
      version: cleanBoundedString(collector.version, 20) || "unknown",
      state:
        rawCollectorState && COLLECTOR_STATES.has(rawCollectorState)
          ? rawCollectorState
          : "online",
      startedAt: safeIso(collector.startedAt),
      syncMode: "sanitized-push",
    },
    providers,
  };
}

type RemoteSnapshotRow = {
  id: string;
  payload: string;
  generatedAt: string;
  receivedAt: string;
};

export function mergeRemoteProviderRows(rows: RemoteSnapshotRow[]) {
  const byId = new Map<
    string,
    {
      provider: NonNullable<ReturnType<typeof sanitizeProvider>>;
      generatedAt: string | null;
    }
  >();
  for (const row of rows) {
    if (!PROVIDER_ID_PATTERN.test(row.id)) continue;
    try {
      const provider = sanitizeProvider(JSON.parse(row.payload));
      if (provider?.id !== row.id) continue;
      const rowGeneratedAt = safeIso(row.generatedAt);
      const existing = byId.get(row.id);
      if (
        !existing ||
        (rowGeneratedAt &&
          (!existing.generatedAt || rowGeneratedAt >= existing.generatedAt))
      ) {
        byId.set(row.id, { provider, generatedAt: rowGeneratedAt });
      }
    } catch {
      // Ignore malformed rows; never let them poison valid cards or generatedAt.
    }
  }

  const entries = [...byId.values()];
  const providers = entries
    .map(({ provider }) => provider)
    // By source, as on the local page: `codex--w` is one of Codex's accounts
    // and follows it, the first account leading. Sources this list does not
    // know come last, by id.
    .sort((left, right) => {
      const leftSource = sourceOf(left.id);
      const rightSource = sourceOf(right.id);
      return (
        sourceRank(leftSource) - sourceRank(rightSource) ||
        leftSource.localeCompare(rightSource) ||
        left.id.localeCompare(right.id)
      );
    });

  if (providers.length > 0) {
    const generatedAt = entries
      .map((entry) => entry.generatedAt)
      .filter((value): value is string => Boolean(value))
      .sort()
      .at(-1);
    return {
      generatedAt: generatedAt || new Date().toISOString(),
      collector: {
        version: pkg.version,
        state: providers.some((provider) => provider.state === "ready")
          ? "online"
          : "attention",
        startedAt: null,
        syncMode: "multi-host-sanitized-push",
      },
      providers,
    };
  }

  const legacy = rows.find((row) => row.id === "latest");
  if (!legacy) return null;
  try {
    return sanitizeRemoteSnapshot(JSON.parse(legacy.payload));
  } catch {
    return null;
  }
}
