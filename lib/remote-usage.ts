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

function boundedString(value: unknown, maxLength: number) {
  return typeof value === "string" ? value.slice(0, maxLength) : null;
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
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

// null when the sender gave no count. Callers leave the field out or drop the
// whole estimate; a made-up 0 would read as "nothing used".
function boundedToken(value: unknown) {
  const number = boundedNumber(value, 0, Number.MAX_SAFE_INTEGER);
  return number === null ? null : Math.floor(number);
}

function sanitizeTokenModel(value: unknown, basis: string) {
  if (!value || typeof value !== "object") return null;
  const input = value as Record<string, unknown>;
  const id = boundedString(input.id, 80);
  const label = boundedString(input.label, 60);
  const windowId = boundedString(input.windowId, 40);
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
        !/^[a-z0-9_]+$/.test(windowId) ||
        usedPercent === null ||
        capacityTokens === null)) ||
    /[\u0000-\u001f\u007f]/.test(label)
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
  if (!value || typeof value !== "object") return null;
  const input = value as Record<string, unknown>;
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
  const models = (Array.isArray(input.models) ? input.models : [])
    .slice(0, 24)
    .map((model) => sanitizeTokenModel(model, basis))
    .filter((model): model is NonNullable<typeof model> => Boolean(model))
    .sort((left, right) => right.estimatedTokens - left.estimatedTokens);
  if (models.length === 0) return null;
  if (basis === "quota_percentage") {
    const usedPercent = boundedNumber(input.usedPercent, 0, 100);
    const capacityTokens = boundedToken(input.capacityTokens);
    // This kind is percentage × capacity, so it needs both.
    if (usedPercent === null || capacityTokens === null) return null;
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
      windowId: boundedString(input.windowId, 40) || "weekly",
      models,
      assumption:
        freeText(input.assumption, 240) ||
        "Estimated as weekly quota percentage × subscription capacity.",
    };
  }
  if (basis === "api_usage") {
    const requestCount = boundedNumber(input.requestCount, 0, 1_000_000_000);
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
  const sessionCount = boundedNumber(input.sessionCount, 0, 1_000_000);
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
  if (!value || typeof value !== "object") return null;
  const input = value as Record<string, unknown>;
  const id = boundedString(input.id, 40);
  const label = freeText(input.label, 40);
  if (!id || !label || !/^[a-z0-9_]+$/.test(id)) return null;
  // The pool a limit belongs to, where one card holds more than one: the
  // rings on a Mac that reads this copy are grouped by it.
  const group = freeText(input.group, 40);
  const groupRank = boundedNumber(input.groupRank, 0, 99);
  return {
    id,
    label,
    durationSeconds: boundedNumber(input.durationSeconds, 1, 31_536_000),
    usedPercent: boundedNumber(input.usedPercent, 0, 100),
    used: boundedNumber(input.used, 0, Number.MAX_SAFE_INTEGER),
    limit: boundedNumber(input.limit, 0, Number.MAX_SAFE_INTEGER),
    remaining: boundedNumber(input.remaining, 0, Number.MAX_SAFE_INTEGER),
    resetsAt: safeIso(input.resetsAt),
    ...(typeof input.resetDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(input.resetDate)
      && safeIso(input.resetDate) ? { resetDate: input.resetDate } : {}),
    ...(group ? { group } : {}),
    ...(typeof input.groupBrand === "string" && PROVIDER_ID_PATTERN.test(input.groupBrand)
      ? { groupBrand: input.groupBrand } : {}),
    ...(groupRank !== null ? { groupRank } : {}),
  };
}

function sanitizeUsageDetails(value: unknown) {
  return (Array.isArray(value) ? value : []).slice(0, 8).flatMap((detail) => {
    const label = freeText(detail?.label, 55);
    const value = freeText(detail?.value, 80);
    return label && value ? [{ label, value }] : [];
  });
}

function sanitizeReadings(value: unknown) {
  return (Array.isArray(value) ? value : []).slice(0, 3).flatMap((reading) => {
    const id = providerId(reading?.id);
    const name = freeText(reading?.name, 40);
    const scope = freeText(reading?.scope, 55);
    if (!id || !name || !scope) return [];
    const rawWindows: unknown[] = Array.isArray(reading.windows) ? reading.windows : [];
    const windows = rawWindows.slice(0, 8)
      .map(sanitizeWindow)
      .filter((window): window is NonNullable<typeof window> => Boolean(window));
    return [{
      id, name, scope, windows,
      updatedAt: safeIso(reading.updatedAt),
      details: sanitizeUsageDetails(reading.details),
      message: freeText(reading.message, 240),
    }];
  });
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
  if (!value || typeof value !== "object") return null;
  const input = value as Record<string, unknown>;
  const amount = numberWithin(input.amount, 0, Number.MAX_SAFE_INTEGER);
  const periodSeconds = numberWithin(input.periodSeconds, 0, 31_536_000);
  const since = safeIso(input.since);
  const unit = boundedString(input.unit, 20);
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
  if (!value || typeof value !== "object") return null;
  const input = value as Record<string, unknown>;
  const id = providerId(input.id);
  const state = boundedString(input.state, 40);
  if (
    !id ||
    !state ||
    !PROVIDER_STATES.has(state)
  ) {
    return null;
  }
  const rawWindows = Array.isArray(input.windows) ? input.windows.slice(0, 8) : [];
  const windows = rawWindows
    .map(sanitizeWindow)
    .filter((window): window is NonNullable<typeof window> => Boolean(window));
  const balanceInput =
    input.balance && typeof input.balance === "object"
      ? (input.balance as Record<string, unknown>)
      : null;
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
          unit: boundedString(balanceInput.unit, 20) || "",
          ...(balanceInput.approximate === true ? { approximate: true } : {}),
        }
      : null;

  return {
    id,
    name: freeText(input.name, 60) || id,
    // As long as the logo tile is wide, counted in characters: half an emoji
    // is not one.
    shortName: [
      ...(freeText(input.shortName, 8) || id.slice(0, 2).toUpperCase()),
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
    sourceKind: boundedString(input.sourceKind, 40),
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
  if (!value || typeof value !== "object") {
    throw new Error("Snapshot must be an object");
  }
  const input = value as Record<string, unknown>;
  // Validate first, cut after: an entry that is refused must not take the
  // place of a good one further down the list.
  const providers = (Array.isArray(input.providers) ? input.providers : [])
    .map(sanitizeProvider)
    .filter(
      (provider): provider is NonNullable<typeof provider> => Boolean(provider),
    )
    .slice(0, MAX_PROVIDERS);
  if (providers.length === 0) {
    throw new Error("Snapshot has no valid providers");
  }
  const collector =
    input.collector && typeof input.collector === "object"
      ? (input.collector as Record<string, unknown>)
      : {};
  return {
    generatedAt: safeIso(input.generatedAt) || new Date().toISOString(),
    collector: {
      version: boundedString(collector.version, 20) || "unknown",
      state: boundedString(collector.state, 20) || "online",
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
  const providers = rows
    .filter((row) => PROVIDER_ID_PATTERN.test(row.id))
    .map((row) => {
      try {
        const provider = sanitizeProvider(JSON.parse(row.payload));
        return provider?.id === row.id ? provider : null;
      } catch {
        return null;
      }
    })
    .filter(
      (provider): provider is NonNullable<typeof provider> => Boolean(provider),
    )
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
    const generatedAt = rows
      .filter((row) => PROVIDER_ID_PATTERN.test(row.id))
      .map((row) => safeIso(row.generatedAt))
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
