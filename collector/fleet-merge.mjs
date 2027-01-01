/**
 * Multi-machine fleet aggregation, quota deduplication, limits upload batching,
 * and Hub ingest/summary HTTP handler for BurnRings headless agents.
 *
 * Design invariants:
 * - Local and remote machines are represented uniformly keyed by `deviceId`.
 * - Usage totals (`today`, `month`, `allTime`, `dailyTotals`) are SUMmed across
 *   non-expired devices while preserving each device's local TZ boundaries.
 * - Stale devices are NEVER deleted; expired stale `today`/`month` windows are
 *   excluded from fleet rollups while `allTime` and `dailyTotals` stay intact.
 * - Quota limits are NEVER summed across machines. Pass 1 deduplicates exact
 *   identities and carries cash balances; Pass 2 preserves distinct accounts
 *   for portable providers and collapses device-local providers to one best row.
 * - Hub Merge Safety Guarantee: an agent sending empty `limits: []` or
 *   `needs_configuration`/`notConfigured`/`disabled` with no windows NEVER
 *   overwrites or clears another device's live or retained quota row.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { accountOwner, splitAccountId } from "./accounts.mjs";
import { providerMonth } from "./billing-cycle.mjs";
import { sourceConfiguration } from "./desktop-preferences.mjs";
import sources from "./desktop-sources.json" with { type: "json" };
import { withGauges } from "./gauge.mjs";
import { withoutLocalDetails } from "./outbound-snapshot.mjs";
import { toIsoTime } from "./shared.mjs";

const sourceNames = new Map(sources.map(source => [source.id, source.name]));

export const DEFAULT_STALE_AFTER_MS = 600_000;
export const DEFAULT_LIMITS_QUIET_MS = 1_000;
export const DEFAULT_LIMITS_MAX_WAIT_MS = 3_000;
export const DEFAULT_MAX_DEVICES = 64;
export const MAX_FLEET_INGEST_BYTES = 2 * 1024 * 1024;

export const PORTABLE_ACCOUNT_KEY_PROVIDERS = new Set([
  "claude",
  "codex",
  "opencode",
  "zai",
  "zaiteam",
  "deepseek",
  "openrouter",
  "volcengine",
  "alibaba",
  "relay",
  "antigravity",
]);

const LOCAL_PEERS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const VALID_PLATFORMS = new Set([
  "darwin",
  "linux",
  "win32",
  "freebsd",
  "openbsd",
  "sunos",
  "aix",
  "unknown",
]);
const DEVICE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/;
const ACCOUNT_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_MONTH_RE = /^\d{4}-\d{2}$/;
const CONTROL_AND_BIDI_RE = /[\p{Cc}\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;
const SESSION_TITLE_KEYS = new Set([
  "title",
  "sessionTitle",
  "sessionTitles",
  "prompt",
  "prompts",
]);
const ROUTE_METHODS = {
  "/api/fleet/ingest": "POST",
  "/api/fleet/summary": "GET, HEAD",
};

export class FleetValidationError extends Error {
  constructor(message, status = 400, code = "invalid_payload") {
    super(message);
    this.name = "FleetValidationError";
    this.status = status;
    this.code = code;
  }
}

function isPlainObject(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function stripProto(key, value) {
  if (key === "__proto__" || key === "constructor" || key === "prototype") {
    return undefined;
  }
  return value;
}

function sanitizeText(value, maxLength = 128) {
  if (typeof value !== "string") return "";
  return value.replace(CONTROL_AND_BIDI_RE, "").trim().slice(0, maxLength);
}

function toEpochMs(value, fallback = Date.now()) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.getTime();
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function parseTimestampMs(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0 ? value : null;
  }
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  }
  if (typeof value === "string") {
    const ms = Date.parse(value);
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  }
  return null;
}

function nonNegativeNumber(value, fallback = 0) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function positiveNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function roundDecimal(value, places = 8) {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

function formatCalendarDate(ms, timezone = null) {
  if (!Number.isFinite(ms)) return null;
  const date = new Date(ms);
  if (typeof timezone === "string" && timezone.trim()) {
    try {
      const parts = new Intl.DateTimeFormat("en-US", {
        timeZone: timezone.trim(),
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).formatToParts(date);
      const year = parts.find((p) => p.type === "year")?.value;
      const month = parts.find((p) => p.type === "month")?.value;
      const day = parts.find((p) => p.type === "day")?.value;
      if (year && month && day) return `${year}-${month}-${day}`;
    } catch {
      // Fall back to UTC if the supplied IANA timezone is unrecognized.
    }
  }
  return date.toISOString().slice(0, 10);
}

function formatCalendarMonth(ms, timezone = null) {
  const day = formatCalendarDate(ms, timezone);
  return day ? day.slice(0, 7) : null;
}

function computeDeviceStaleAfterMs(device, baseStaleAfterMs) {
  const base = positiveNumber(baseStaleAfterMs) || DEFAULT_STALE_AFTER_MS;
  const syncInterval = positiveNumber(device?.syncUploadIntervalMs ?? device?.intervalMs);
  return syncInterval > 0 ? Math.max(base, syncInterval * 2) : base;
}

function resolveDeviceFreshness(device, nowMs, baseStaleAfterMs) {
  const staleAfterMs = computeDeviceStaleAfterMs(device, baseStaleAfterMs);
  const timestampMs = parseTimestampMs(device?.receivedAt ?? device?.updatedAt ?? device?.generatedAt);
  const ageMs = timestampMs !== null ? Math.max(0, nowMs - timestampMs) : null;
  const stale = timestampMs === null ? true : nowMs - timestampMs > staleAfterMs;
  return { timestampMs, ageMs, stale, staleAfterMs };
}

function normalizeDeviceCollection(devices) {
  const byId = new Map();
  let entries;
  if (devices instanceof Map) {
    entries = [...devices.values()];
  } else if (Array.isArray(devices)) {
    entries = devices;
  } else if (isPlainObject(devices)) {
    entries = Object.values(devices);
  } else {
    entries = [];
  }

  for (const device of entries) {
    if (!isPlainObject(device)) continue;
    const deviceId = sanitizeText(device.deviceId, 64);
    if (!deviceId) continue;
    const existing = byId.get(deviceId);
    if (!existing) {
      byId.set(deviceId, device);
      continue;
    }
    const existingMs = parseTimestampMs(existing.receivedAt ?? existing.updatedAt) ?? -1;
    const candidateMs = parseTimestampMs(device.receivedAt ?? device.updatedAt) ?? -1;
    if (candidateMs >= existingMs) {
      byId.set(deviceId, device);
    }
  }

  return [...byId.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, device]) => device);
}

function mergeNumericMap(target, source) {
  if (!isPlainObject(source)) return;
  for (const [key, rawValue] of Object.entries(source)) {
    const cleanKey = sanitizeText(key, 120);
    if (!cleanKey) continue;
    let amount = 0;
    if (typeof rawValue === "number" && Number.isFinite(rawValue) && rawValue >= 0) {
      amount = rawValue;
    } else if (isPlainObject(rawValue)) {
      amount = nonNegativeNumber(rawValue.tokens ?? rawValue.totalTokens ?? rawValue.costUsd ?? rawValue.cost);
    }
    if (amount === 0 && !(cleanKey in target)) {
      target[cleanKey] = 0;
    } else {
      target[cleanKey] = roundDecimal((target[cleanKey] ?? 0) + amount, 8);
    }
  }
}

function mergeCostMapFromNested(costTarget, source) {
  if (!isPlainObject(source)) return;
  for (const [key, rawValue] of Object.entries(source)) {
    if (!isPlainObject(rawValue)) continue;
    const cleanKey = sanitizeText(key, 120);
    if (!cleanKey) continue;
    const cost = nonNegativeNumber(rawValue.costUsd ?? rawValue.cost);
    if (cost > 0 || (cleanKey in costTarget)) {
      costTarget[cleanKey] = roundDecimal((costTarget[cleanKey] ?? 0) + cost, 8);
    }
  }
}

function createEmptyPeriodRollup() {
  return {
    totalTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    costUsd: 0,
    clients: {},
    clientCosts: {},
    models: {},
    modelCosts: {},
    timedTokens: 0,
    timedOutputTokens: 0,
    timedDurationMs: 0,
    burnRateTpm: 0,
    outputTokPerSec: 0,
    sessions: 0,
  };
}

/**
 * Determine whether a stale device's `today` or `month` period belongs to a
 * past calendar day/month and must be excluded from the fleet rollup.
 *
 * Fresh devices are never expired so each machine's own TZ day boundary is
 * preserved without rebucketing into the viewer's timezone. `allTime` never expires.
 */
export function isPeriodExpired(
  periodKey,
  period,
  { now = Date.now(), stale = true, timezone = null, referenceTimestamp = null } = {},
) {
  if (periodKey === "allTime") return false;
  if (!stale) return false;

  const nowMs = toEpochMs(now);
  const refMs = parseTimestampMs(referenceTimestamp);

  if (periodKey === "today") {
    const rawDate = typeof period?.periodDate === "string"
      ? period.periodDate.trim()
      : typeof period?.date === "string"
        ? period.date.trim()
        : null;
    const periodDate = rawDate && ISO_DATE_RE.test(rawDate)
      ? rawDate
      : refMs !== null
        ? formatCalendarDate(refMs, timezone)
        : null;
    const currentDate = formatCalendarDate(nowMs, timezone);
    return Boolean(periodDate && currentDate && periodDate < currentDate);
  }

  if (periodKey === "month") {
    const rawMonth = typeof period?.periodMonth === "string"
      ? period.periodMonth.trim()
      : typeof period?.month === "string"
        ? period.month.trim()
        : typeof period?.periodDate === "string" && ISO_DATE_RE.test(period.periodDate.trim())
          ? period.periodDate.trim().slice(0, 7)
          : null;
    const periodMonth = rawMonth && ISO_MONTH_RE.test(rawMonth)
      ? rawMonth
      : refMs !== null
        ? formatCalendarMonth(refMs, timezone)
        : null;
    const currentMonth = formatCalendarMonth(nowMs, timezone);
    return Boolean(periodMonth && currentMonth && periodMonth < currentMonth);
  }

  return false;
}

function accumulatePeriod(rollup, period, { isActiveDevice }) {
  if (!isPlainObject(period)) return;

  rollup.totalTokens += nonNegativeNumber(period.totalTokens ?? period.tokens);
  rollup.inputTokens += nonNegativeNumber(period.inputTokens);
  rollup.outputTokens += nonNegativeNumber(period.outputTokens);
  rollup.cacheReadTokens += nonNegativeNumber(period.cacheReadTokens);
  rollup.cacheWriteTokens += nonNegativeNumber(period.cacheWriteTokens);
  rollup.reasoningTokens += nonNegativeNumber(period.reasoningTokens);
  rollup.costUsd = roundDecimal(rollup.costUsd + nonNegativeNumber(period.costUsd ?? period.cost), 8);

  mergeNumericMap(rollup.clients, period.clients ?? period.perClient);
  mergeCostMapFromNested(rollup.clientCosts, period.clients ?? period.perClient);
  mergeNumericMap(rollup.clientCosts, period.clientCosts);

  mergeNumericMap(rollup.models, period.models ?? period.perModel);
  mergeCostMapFromNested(rollup.modelCosts, period.models ?? period.perModel);
  mergeNumericMap(rollup.modelCosts, period.modelCosts);

  const timedTokens = nonNegativeNumber(period.timedTokens);
  const timedOutputTokens = nonNegativeNumber(period.timedOutputTokens);
  const timedDurationMs = nonNegativeNumber(period.timedDurationMs);

  rollup.timedTokens += timedTokens;
  rollup.timedOutputTokens += timedOutputTokens;
  rollup.timedDurationMs += timedDurationMs;

  if (typeof period.sessions === "number" && Number.isFinite(period.sessions) && period.sessions >= 0) {
    rollup.sessions += Math.trunc(period.sessions);
  } else if (isPlainObject(period.sessions)) {
    rollup.sessions += Object.keys(period.sessions).length;
  } else if (Array.isArray(period.sessions)) {
    rollup.sessions += period.sessions.length;
  }

  if (isActiveDevice) {
    const deviceBurnRateTpm =
      typeof period.burnRateTpm === "number" && Number.isFinite(period.burnRateTpm) && period.burnRateTpm >= 0
        ? period.burnRateTpm
        : timedDurationMs > 0 && timedTokens > 0
          ? (timedTokens * 60_000) / timedDurationMs
          : 0;
    const deviceOutputTokPerSec =
      typeof period.outputTokPerSec === "number" && Number.isFinite(period.outputTokPerSec) && period.outputTokPerSec >= 0
        ? period.outputTokPerSec
        : timedDurationMs > 0 && timedOutputTokens > 0
          ? (timedOutputTokens * 1_000) / timedDurationMs
          : 0;
    rollup.burnRateTpm = roundDecimal(rollup.burnRateTpm + deviceBurnRateTpm, 4);
    rollup.outputTokPerSec = roundDecimal(rollup.outputTokPerSec + deviceOutputTokPerSec, 4);
  }
}

/**
 * Aggregate usage periods and daily totals across local and remote devices.
 */
export function aggregateDevices(
  devices,
  { now = Date.now(), staleAfterMs = DEFAULT_STALE_AFTER_MS } = {},
) {
  const nowMs = toEpochMs(now);
  const sorted = normalizeDeviceCollection(devices);

  const today = createEmptyPeriodRollup();
  const month = createEmptyPeriodRollup();
  const allTime = createEmptyPeriodRollup();
  const dailyMap = new Map();
  const deviceDates = {};
  const deviceSummaries = [];

  let activeDeviceCount = 0;
  let staleDeviceCount = 0;

  for (const device of sorted) {
    const { timestampMs, ageMs, stale, staleAfterMs: deviceStaleAfterMs } =
      resolveDeviceFreshness(device, nowMs, staleAfterMs);

    if (stale) staleDeviceCount += 1;
    else activeDeviceCount += 1;

    const timezone = typeof device.timezone === "string" && device.timezone.trim()
      ? device.timezone.trim()
      : null;

    const rawPeriods = isPlainObject(device.periods) ? device.periods : {};
    const deviceToday = isPlainObject(rawPeriods.today) ? rawPeriods.today : null;
    const deviceMonth = isPlainObject(rawPeriods.month) ? rawPeriods.month : null;
    const deviceAllTime = isPlainObject(rawPeriods.allTime) ? rawPeriods.allTime : null;

    const todayPeriodDate =
      (typeof deviceToday?.periodDate === "string" && ISO_DATE_RE.test(deviceToday.periodDate.trim())
        ? deviceToday.periodDate.trim()
        : null) ??
      (typeof device.periodWindows?.today === "string" && ISO_DATE_RE.test(device.periodWindows.today.trim())
        ? device.periodWindows.today.trim()
        : null) ??
      (timestampMs !== null ? formatCalendarDate(timestampMs, timezone) : null);

    const monthPeriodMonth =
      (typeof deviceMonth?.periodMonth === "string" && ISO_MONTH_RE.test(deviceMonth.periodMonth.trim())
        ? deviceMonth.periodMonth.trim()
        : null) ??
      (typeof device.periodWindows?.month === "string" && ISO_MONTH_RE.test(device.periodWindows.month.trim())
        ? device.periodWindows.month.trim()
        : null) ??
      (todayPeriodDate ? todayPeriodDate.slice(0, 7) : null) ??
      (timestampMs !== null ? formatCalendarMonth(timestampMs, timezone) : null);

    const todayExpired = isPeriodExpired(
      "today",
      deviceToday ? { ...deviceToday, periodDate: todayPeriodDate } : { periodDate: todayPeriodDate },
      { now: nowMs, stale, timezone, referenceTimestamp: timestampMs },
    );
    const monthExpired = isPeriodExpired(
      "month",
      deviceMonth ? { ...deviceMonth, periodMonth: monthPeriodMonth } : { periodMonth: monthPeriodMonth },
      { now: nowMs, stale, timezone, referenceTimestamp: timestampMs },
    );

    if (!todayExpired) {
      accumulatePeriod(today, deviceToday, { isActiveDevice: !stale });
    }
    if (!monthExpired) {
      accumulatePeriod(month, deviceMonth, { isActiveDevice: !stale });
    }
    accumulatePeriod(allTime, deviceAllTime, { isActiveDevice: !stale });

    // Union dailyTotals across all devices (including stale devices), preserving
    // each device's own calendar date strings without rebucketing.
    const rawDaily = Array.isArray(device.dailyTotals) ? device.dailyTotals : [];
    for (const row of rawDaily) {
      if (!isPlainObject(row) || typeof row.date !== "string" || !ISO_DATE_RE.test(row.date.trim())) {
        continue;
      }
      const date = row.date.trim();
      let bucket = dailyMap.get(date);
      if (!bucket) {
        bucket = {
          date,
          totalTokens: 0,
          costUsd: 0,
          clients: {},
          models: {},
          devices: new Set(),
        };
        dailyMap.set(date, bucket);
      }
      bucket.totalTokens += nonNegativeNumber(row.totalTokens ?? row.tokens);
      bucket.costUsd = roundDecimal(bucket.costUsd + nonNegativeNumber(row.costUsd ?? row.cost), 8);
      mergeNumericMap(bucket.clients, row.clients ?? row.perClient);
      mergeNumericMap(bucket.models, row.models ?? row.perModel);
      bucket.devices.add(device.deviceId);
    }

    deviceDates[device.deviceId] = {
      today: todayPeriodDate,
      month: monthPeriodMonth,
      timezone,
    };

    deviceSummaries.push({
      deviceId: device.deviceId,
      hostname: device.hostname ?? device.deviceId,
      platform: device.platform ?? "unknown",
      timezone,
      receivedAt: toIsoTime(device.receivedAt) ?? null,
      updatedAt: toIsoTime(device.updatedAt ?? device.generatedAt) ?? null,
      stale,
      ageMs,
      staleAfterMs: deviceStaleAfterMs,
      syncUploadIntervalMs: positiveNumber(device.syncUploadIntervalMs ?? device.intervalMs) || null,
      todayTokens: todayExpired ? 0 : nonNegativeNumber(deviceToday?.totalTokens ?? deviceToday?.tokens),
      periodDates: {
        today: todayPeriodDate,
        month: monthPeriodMonth,
      },
      expiredPeriods: {
        today: todayExpired,
        month: monthExpired,
      },
      periods: {
        today: deviceToday,
        month: deviceMonth,
        allTime: deviceAllTime,
      },
      agentRuntime: isPlainObject(device.agentRuntime) ? { ...device.agentRuntime } : null,
    });
  }

  const dailyTotals = [...dailyMap.values()]
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((entry) => ({
      date: entry.date,
      totalTokens: entry.totalTokens,
      costUsd: entry.costUsd,
      clients: entry.clients,
      models: entry.models,
      devices: [...entry.devices].sort((a, b) => a.localeCompare(b)),
    }));

  const periods = { today, month, allTime };
  return {
    generatedAt: new Date(nowMs).toISOString(),
    deviceCount: deviceSummaries.length,
    activeDeviceCount,
    staleDeviceCount,
    today,
    month,
    allTime,
    periods,
    dailyTotals,
    activeDays: dailyTotals.filter((entry) => entry.totalTokens > 0).length,
    deviceDates,
    devices: deviceSummaries,
  };
}

function normalizeLimitStatus(rawStatus) {
  const value = typeof rawStatus === "string" ? rawStatus.trim().toLowerCase() : "";
  if (value === "ready" || value === "ok") return "ready";
  if (value === "rate_limited" || value === "ratelimited" || value === "rate-limited") {
    return "rate_limited";
  }
  if (value === "error") return "error";
  if (value === "unavailable") return "unavailable";
  if (value === "unauthorized" || value === "unauth" || value === "auth_error") {
    return "unauthorized";
  }
  if (value === "disabled" || value === "off") return "disabled";
  if (value === "needs_configuration" || value === "notconfigured" || value === "not_configured") {
    return "needs_configuration";
  }
  return value || "needs_configuration";
}

function statusRank(status) {
  const normalized = normalizeLimitStatus(status);
  if (normalized === "ready") return 3;
  if (normalized === "rate_limited") return 2;
  if (normalized === "error" || normalized === "unavailable" || normalized === "unauthorized") {
    return 1;
  }
  return 0;
}

export function hasValidBalance(balance) {
  if (typeof balance === "number") return Number.isFinite(balance) && balance >= 0;
  if (!isPlainObject(balance)) return false;
  if (Number.isFinite(balance.value) && Math.abs(balance.value) <= Number.MAX_SAFE_INTEGER &&
      typeof balance.label === "string" && typeof balance.unit === "string") return true;
  for (const key of ["remaining", "amount", "available", "balance", "credits", "total"]) {
    const value = balance[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
      return true;
    }
  }
  return false;
}

function cloneBalance(balance) {
  if (!isPlainObject(balance)) return balance;
  // Accept current provider balances as well as the original fleet wire
  // format. Never forward arbitrary provider response fields to a peer.
  const clean = {};
  for (const name of ["value", "remaining", "amount", "available", "balance", "credits", "total"]) {
    if (Number.isFinite(balance[name]) && Math.abs(balance[name]) <= Number.MAX_SAFE_INTEGER) clean[name] = balance[name];
  }
  for (const name of ["label", "unit", "currency"]) {
    if (typeof balance[name] === "string") clean[name] = sanitizeText(withoutLocalDetails(balance[name]), 64);
  }
  if (typeof balance.approximate === "boolean") clean.approximate = balance.approximate;
  return clean;
}

function normalizeProviderKey(row) {
  if (typeof row?.provider === "string" && row.provider.trim()) {
    return row.provider.trim().toLowerCase();
  }
  if (typeof row?.providerId === "string" && row.providerId.trim()) {
    return row.providerId.trim().toLowerCase();
  }
  if (typeof row?.id === "string" && row.id.trim()) {
    return splitAccountId(row.id.trim().toLowerCase()).base;
  }
  return "";
}

function normalizeAccountKey(row) {
  if (typeof row?.accountKey === "string" && row.accountKey.trim()) {
    return row.accountKey.trim();
  }
  if (typeof row?.id === "string" && row.id.trim()) {
    const { key } = splitAccountId(row.id.trim());
    if (key) return key;
  }
  return null;
}

function isUnconfiguredEmpty(candidate) {
  const windowsLength = Array.isArray(candidate?.windows) ? candidate.windows.length : 0;
  return statusRank(candidate?.status) === 0 && windowsLength === 0 && !hasValidBalance(candidate?.balance);
}

/**
 * Preserve a valid cash `balance` from a losing candidate onto the winning
 * candidate when both represent the same provider account identity and the
 * winner lacks a balance reading. Never mutates inputs.
 */
export function carryProviderBalance(winner, loser) {
  if (!isPlainObject(winner)) return winner;
  if (!isPlainObject(loser)) return { ...winner };
  if (hasValidBalance(winner.balance) || !hasValidBalance(loser.balance)) {
    return { ...winner };
  }
  const winnerProvider = normalizeProviderKey(winner);
  const loserProvider = normalizeProviderKey(loser);
  if (!winnerProvider || winnerProvider !== loserProvider) {
    return { ...winner };
  }
  const winnerAccount = normalizeAccountKey(winner);
  const loserAccount = normalizeAccountKey(loser);
  if (winnerAccount && loserAccount && winnerAccount !== loserAccount) {
    return { ...winner };
  }
  if ((winnerAccount && !loserAccount) || (!winnerAccount && loserAccount)) {
    return { ...winner };
  }
  return {
    ...winner,
    balance: cloneBalance(loser.balance),
  };
}

function compareLimitCandidates(left, right) {
  // Hub Merge Safety Guarantee: configured/live/retained rows ALWAYS beat
  // unconfigured/disabled empty rows, even if the retained row is stale.
  const leftConfigured = isUnconfiguredEmpty(left) ? 0 : 1;
  const rightConfigured = isUnconfiguredEmpty(right) ? 0 : 1;
  if (leftConfigured !== rightConfigured) return rightConfigured - leftConfigured;

  // Strict election tuple: (!stale > stale) -> statusRank -> windowCount -> newer updatedAt.
  const leftFresh = left.stale ? 0 : 1;
  const rightFresh = right.stale ? 0 : 1;
  if (leftFresh !== rightFresh) return rightFresh - leftFresh;

  const leftStatus = statusRank(left.status);
  const rightStatus = statusRank(right.status);
  if (leftStatus !== rightStatus) return rightStatus - leftStatus;

  const leftWindows = Array.isArray(left.windows) ? left.windows.length : 0;
  const rightWindows = Array.isArray(right.windows) ? right.windows.length : 0;
  if (leftWindows !== rightWindows) return rightWindows - leftWindows;

  const leftUpdated = parseTimestampMs(left.updatedAt) ?? 0;
  const rightUpdated = parseTimestampMs(right.updatedAt) ?? 0;
  if (leftUpdated !== rightUpdated) return rightUpdated - leftUpdated;

  const leftBalance = hasValidBalance(left.balance) ? 1 : 0;
  const rightBalance = hasValidBalance(right.balance) ? 1 : 0;
  if (leftBalance !== rightBalance) return rightBalance - leftBalance;

  return String(left.deviceId ?? "").localeCompare(String(right.deviceId ?? ""));
}

function extractDeviceLimitRows(device) {
  if (Array.isArray(device?.limits)) return device.limits;
  if (isPlainObject(device?.limits) && Array.isArray(device.limits.providers)) {
    return device.limits.providers;
  }
  return [];
}

/**
 * Deduplicate and merge quota limits across local and remote devices.
 *
 * NEVER sums quotas across devices.
 * - Pass 1 deduplicates exact identities (`provider:accountKey` or `provider:status`)
 *   and carries cash `balance` from losers onto the winner when missing.
 * - Pass 2 preserves distinct `accountKey` rows for portable providers while
 *   collapsing non-portable device-local providers to one best row per provider.
 */
export function aggregateLimits(
  devices,
  { now = Date.now(), staleAfterMs = DEFAULT_STALE_AFTER_MS } = {},
) {
  const nowMs = toEpochMs(now);
  const sortedDevices = normalizeDeviceCollection(devices);
  const candidates = [];

  for (const device of sortedDevices) {
    const { stale: deviceStale, staleAfterMs: deviceStaleAfterMs } =
      resolveDeviceFreshness(device, nowMs, staleAfterMs);
    const defaultRefreshMs = positiveNumber(
      device?.limits?.refreshMs ?? device?.limitsRefreshMs,
    );
    const rows = extractDeviceLimitRows(device);

    for (const row of rows) {
      if (!isPlainObject(row)) continue;
      const provider = normalizeProviderKey(row);
      if (!provider) continue;

      const accountKey = normalizeAccountKey(row);
      const normalizedStatus = normalizeLimitStatus(row.status ?? row.state);
      const windows = Array.isArray(row.windows) ? row.windows.filter(isPlainObject) : [];
      const rowRefreshMs = positiveNumber(row.refreshMs) || defaultRefreshMs;
      const providerStaleAfterMs = rowRefreshMs > 0
        ? Math.max(rowRefreshMs * 2, deviceStaleAfterMs)
        : deviceStaleAfterMs;
      const updatedAtIso = toIsoTime(row.updatedAt) ?? null;
      const updatedAtMs = parseTimestampMs(updatedAtIso);
      const stale =
        row.stale === true ||
        deviceStale ||
        updatedAtMs === null || updatedAtMs > nowMs || nowMs - updatedAtMs > providerStaleAfterMs;

      candidates.push({
        ...row,
        provider,
        accountKey,
        status: normalizedStatus,
        state: normalizedStatus,
        windows,
        balance: hasValidBalance(row.balance) ? cloneBalance(row.balance) : null,
        updatedAt: updatedAtIso,
        stale,
        deviceId: device.deviceId,
        hostname: device.hostname ?? device.deviceId,
      });
    }
  }

  // Pass 1: exact identity deduplication (`provider:accountKey` or `provider:status`).
  const pass1Groups = new Map();
  for (const candidate of candidates) {
    const key = candidate.accountKey
      ? `${candidate.provider}:acct:${candidate.accountKey}`
      : `${candidate.provider}:status:${candidate.status}`;
    const list = pass1Groups.get(key) ?? [];
    list.push(candidate);
    pass1Groups.set(key, list);
  }

  const pass1Winners = [];
  for (const group of pass1Groups.values()) {
    group.sort(compareLimitCandidates);
    let winner = { ...group[0] };
    for (let i = 1; i < group.length; i += 1) {
      winner = carryProviderBalance(winner, group[i]);
    }
    pass1Winners.push(winner);
  }

  // Pass 2: cross-device collapse by provider portability.
  const byProvider = new Map();
  for (const row of pass1Winners) {
    const list = byProvider.get(row.provider) ?? [];
    list.push(row);
    byProvider.set(row.provider, list);
  }

  const merged = [];
  for (const [provider, rows] of byProvider.entries()) {
    if (PORTABLE_ACCOUNT_KEY_PROVIDERS.has(provider)) {
      const hasConfiguredAny = rows.some((row) => !isUnconfiguredEmpty(row));
      if (!hasConfiguredAny) {
        rows.sort(compareLimitCandidates);
        merged.push(rows[0]);
        continue;
      }

      const configuredKeyed = [];
      const configuredKeyless = [];
      for (const row of rows) {
        if (isUnconfiguredEmpty(row)) continue;
        if (row.accountKey) configuredKeyed.push(row);
        else configuredKeyless.push(row);
      }

      merged.push(...configuredKeyed);
      if (configuredKeyless.length > 0) {
        configuredKeyless.sort(compareLimitCandidates);
        merged.push(configuredKeyless[0]);
      }
    } else {
      rows.sort(compareLimitCandidates);
      let winner = { ...rows[0] };
      for (let i = 1; i < rows.length; i += 1) {
        winner = carryProviderBalance(winner, rows[i]);
      }
      merged.push(winner);
    }
  }

  merged.sort(
    (left, right) =>
      left.provider.localeCompare(right.provider) ||
      String(left.accountKey ?? "").localeCompare(String(right.accountKey ?? "")),
  );

  return merged;
}

/**
 * Coalesces bursty limit updates within `quietMs`, capped at `maxWaitMs` from
 * the first queued update. `flushNow()` flushes immediately and cancels any
 * pending timer.
 */
export function createLimitsUploadBatcher({
  quietMs = DEFAULT_LIMITS_QUIET_MS,
  maxWaitMs = DEFAULT_LIMITS_MAX_WAIT_MS,
  onFlush,
  now = () => Date.now(),
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
} = {}) {
  if (typeof onFlush !== "function") {
    throw new TypeError("createLimitsUploadBatcher requires an onFlush callback.");
  }

  const safeQuietMs = Math.max(0, Number.isFinite(quietMs) ? quietMs : DEFAULT_LIMITS_QUIET_MS);
  const safeMaxWaitMs = Math.max(
    safeQuietMs,
    Number.isFinite(maxWaitMs) ? maxWaitMs : DEFAULT_LIMITS_MAX_WAIT_MS,
  );

  let quietTimer = null;
  let maxWaitTimer = null;
  let firstQueuedAt = null;
  let hasPending = false;
  let pendingPayload = null;

  function clearTimers() {
    if (quietTimer !== null) {
      clearTimeoutImpl(quietTimer);
      quietTimer = null;
    }
    if (maxWaitTimer !== null) {
      clearTimeoutImpl(maxWaitTimer);
      maxWaitTimer = null;
    }
  }

  function flushNow(overridePayload) {
    clearTimers();
    firstQueuedAt = null;
    if (overridePayload !== undefined) {
      hasPending = false;
      pendingPayload = null;
      return onFlush(overridePayload);
    }
    if (!hasPending) return null;
    const payload = pendingPayload;
    hasPending = false;
    pendingPayload = null;
    return onFlush(payload);
  }

  function schedule(payload, { deferUpload = true } = {}) {
    if (!deferUpload) {
      return flushNow(payload);
    }

    pendingPayload = payload;
    hasPending = true;

    const currentMs = now();
    if (firstQueuedAt === null) {
      firstQueuedAt = currentMs;
      if (safeMaxWaitMs > 0) {
        maxWaitTimer = setTimeoutImpl(() => {
          flushNow();
        }, safeMaxWaitMs);
        maxWaitTimer?.unref?.();
      }
    }

    if (quietTimer !== null) {
      clearTimeoutImpl(quietTimer);
      quietTimer = null;
    }

    const elapsed = Math.max(0, currentMs - firstQueuedAt);
    const remaining = Math.max(0, safeMaxWaitMs - elapsed);
    const delay = Math.min(safeQuietMs, remaining);

    if (delay <= 0) {
      return flushNow();
    }

    quietTimer = setTimeoutImpl(() => {
      flushNow();
    }, delay);
    quietTimer?.unref?.();
    return null;
  }

  function cancel() {
    clearTimers();
    firstQueuedAt = null;
    hasPending = false;
    pendingPayload = null;
  }

  return {
    schedule,
    flushNow,
    cancel,
    isPending: () => hasPending,
  };
}

function sanitizeNumericRecord(record, fieldName) {
  if (record === undefined || record === null) return {};
  if (!isPlainObject(record)) {
    throw new FleetValidationError(`${fieldName} must be an object.`);
  }
  const out = {};
  for (const [key, value] of Object.entries(record).slice(0, 500)) {
    const cleanKey = sanitizeText(key, 120);
    if (!cleanKey) continue;
    if (typeof value === "number") {
      if (!Number.isFinite(value) || value < 0) {
        throw new FleetValidationError(`${fieldName}.${cleanKey} must be a non-negative finite number.`);
      }
      out[cleanKey] = value;
    } else if (isPlainObject(value)) {
      const tokens = value.tokens ?? value.totalTokens;
      if (tokens !== undefined && (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens < 0)) {
        throw new FleetValidationError(`${fieldName}.${cleanKey}.tokens must be a non-negative finite number.`);
      }
      out[cleanKey] = tokens ?? 0;
    } else {
      throw new FleetValidationError(`${fieldName}.${cleanKey} must be a non-negative number.`);
    }
  }
  return out;
}

function stripTitlesDeep(value, allowTitles) {
  if (Array.isArray(value)) {
    return value.map((entry) => stripTitlesDeep(entry, allowTitles));
  }
  if (!isPlainObject(value)) return value;
  const out = {};
  for (const [key, entry] of Object.entries(value)) {
    if (SESSION_TITLE_KEYS.has(key)) {
      if (!allowTitles) continue;
      if (typeof entry === "string") {
        out[key] = sanitizeText(entry, 120);
      } else if (isPlainObject(entry)) {
        const cleanMap = {};
        for (const [subKey, subVal] of Object.entries(entry).slice(0, 200)) {
          if (typeof subVal === "string") {
            cleanMap[sanitizeText(subKey, 64)] = sanitizeText(subVal, 120);
          }
        }
        out[key] = cleanMap;
      }
      continue;
    }
    out[key] = stripTitlesDeep(entry, allowTitles);
  }
  return out;
}

function validateAndSanitizePeriod(rawPeriod, periodName, allowTitles) {
  if (rawPeriod === undefined || rawPeriod === null) return null;
  if (!isPlainObject(rawPeriod)) {
    throw new FleetValidationError(`periods.${periodName} must be an object.`);
  }

  const numericFields = [
    "totalTokens",
    "inputTokens",
    "outputTokens",
    "cacheReadTokens",
    "cacheWriteTokens",
    "reasoningTokens",
    "costUsd",
    "timedTokens",
    "timedOutputTokens",
    "timedDurationMs",
    "burnRateTpm",
    "outputTokPerSec",
  ];
  const clean = {};
  for (const field of numericFields) {
    if (rawPeriod[field] === undefined || rawPeriod[field] === null) continue;
    if (typeof rawPeriod[field] !== "number" || !Number.isFinite(rawPeriod[field]) || rawPeriod[field] < 0) {
      throw new FleetValidationError(`periods.${periodName}.${field} must be a non-negative finite number.`);
    }
    clean[field] = rawPeriod[field];
  }

  if (rawPeriod.periodDate !== undefined && rawPeriod.periodDate !== null) {
    if (typeof rawPeriod.periodDate !== "string" || !ISO_DATE_RE.test(rawPeriod.periodDate.trim())) {
      throw new FleetValidationError(`periods.${periodName}.periodDate must be YYYY-MM-DD.`);
    }
    clean.periodDate = rawPeriod.periodDate.trim();
  }
  if (rawPeriod.periodMonth !== undefined && rawPeriod.periodMonth !== null) {
    if (typeof rawPeriod.periodMonth !== "string" || !ISO_MONTH_RE.test(rawPeriod.periodMonth.trim())) {
      throw new FleetValidationError(`periods.${periodName}.periodMonth must be YYYY-MM.`);
    }
    clean.periodMonth = rawPeriod.periodMonth.trim();
  }

  if (rawPeriod.clients !== undefined) {
    clean.clients = sanitizeNumericRecord(rawPeriod.clients, `periods.${periodName}.clients`);
  }
  if (rawPeriod.clientCosts !== undefined) {
    clean.clientCosts = sanitizeNumericRecord(rawPeriod.clientCosts, `periods.${periodName}.clientCosts`);
  }
  if (rawPeriod.models !== undefined) {
    clean.models = sanitizeNumericRecord(rawPeriod.models, `periods.${periodName}.models`);
  }
  if (rawPeriod.modelCosts !== undefined) {
    clean.modelCosts = sanitizeNumericRecord(rawPeriod.modelCosts, `periods.${periodName}.modelCosts`);
  }
  if (rawPeriod.sessions !== undefined && rawPeriod.sessions !== null) {
    if (typeof rawPeriod.sessions === "number") {
      if (!Number.isFinite(rawPeriod.sessions) || rawPeriod.sessions < 0) {
        throw new FleetValidationError(`periods.${periodName}.sessions must be non-negative.`);
      }
      clean.sessions = Math.trunc(rawPeriod.sessions);
    } else if (Array.isArray(rawPeriod.sessions) || isPlainObject(rawPeriod.sessions)) {
      clean.sessions = stripTitlesDeep(rawPeriod.sessions, allowTitles);
    } else {
      throw new FleetValidationError(`periods.${periodName}.sessions has an invalid type.`);
    }
  }

  return clean;
}

export function validateAndSanitizeLimits(rawLimits) {
  let list;
  if (Array.isArray(rawLimits)) {
    list = rawLimits;
  } else if (isPlainObject(rawLimits) && Array.isArray(rawLimits.providers)) {
    list = rawLimits.providers;
  } else {
    throw new FleetValidationError("limits must be an array (or { providers: [] }).");
  }

  if (list.length > 256) {
    throw new FleetValidationError("limits contains too many provider entries.");
  }

  const sanitized = [];
  for (const row of list) {
    if (!isPlainObject(row)) {
      throw new FleetValidationError("Each limit entry must be an object.");
    }
    const provider = normalizeProviderKey(row);
    if (!provider || !PROVIDER_ID_RE.test(provider)) {
      throw new FleetValidationError("Each limit entry must specify a valid provider identifier.");
    }
    const accountKey = normalizeAccountKey(row);
    if (accountKey && !ACCOUNT_KEY_RE.test(accountKey)) {
      throw new FleetValidationError(`Invalid accountKey for provider "${provider}".`);
    }
    const windows = row.windows === undefined ? [] : row.windows;
    if (!Array.isArray(windows)) {
      throw new FleetValidationError(`limits[${provider}].windows must be an array.`);
    }
    const cleanWindows = windows.slice(0, 32).map((win) => {
      if (!isPlainObject(win)) {
        throw new FleetValidationError(`limits[${provider}].windows entries must be objects.`);
      }
      if (win.resetsAt && !toIsoTime(win.resetsAt)) {
        throw new FleetValidationError(`limits[${provider}].windows contains an invalid reset.`);
      }
      for (const field of ["durationSeconds", "usedPercent", "used", "limit", "remaining"]) {
        const value = win[field];
        if (value != null && (!Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER)) {
          throw new FleetValidationError(`limits[${provider}].windows contains an invalid ${field}.`);
        }
      }
      const cycle = win.cycleSource === "provider" && providerMonth(win.cycleStartAt, win.resetsAt, row.updatedAt);
      return {
        ...(typeof win.id === "string" ? { id: sanitizeText(win.id, 64) } : {}),
        ...(typeof win.label === "string" ? { label: sanitizeText(withoutLocalDetails(win.label), 64) } : {}),
        ...(typeof win.group === "string" ? { group: sanitizeText(withoutLocalDetails(win.group), 64) } : {}),
        ...(win.groupBrand === "claude" ? { groupBrand: "claude" } : {}),
        ...(Number.isSafeInteger(win.groupRank) ? { groupRank: win.groupRank } : {}),
        ...(typeof win.durationSeconds === "number" && Number.isFinite(win.durationSeconds)
          ? { durationSeconds: win.durationSeconds }
          : {}),
        ...(typeof win.usedPercent === "number" && Number.isFinite(win.usedPercent)
          ? { usedPercent: win.usedPercent }
          : {}),
        ...(typeof win.used === "number" && Number.isFinite(win.used) ? { used: win.used } : {}),
        ...(typeof win.limit === "number" && Number.isFinite(win.limit) ? { limit: win.limit } : {}),
        ...(typeof win.remaining === "number" && Number.isFinite(win.remaining)
          ? { remaining: win.remaining }
          : {}),
        ...(win.resetsAt ? { resetsAt: toIsoTime(win.resetsAt) } : {}),
        ...(typeof win.resetDate === "string" && ISO_DATE_RE.test(win.resetDate) ? { resetDate: win.resetDate } : {}),
        ...(cycle || {}),
      };
    });

    const entry = {
      provider,
      accountKey,
      status: normalizeLimitStatus(row.status ?? row.state),
      windows: cleanWindows,
      balance: hasValidBalance(row.balance) ? cloneBalance(row.balance) : null,
      updatedAt: toIsoTime(row.updatedAt) ?? null,
    };
    if (typeof row.plan === "string" && row.plan.trim()) {
      entry.plan = sanitizeText(withoutLocalDetails(row.plan), 64);
    }
    if (row.billing === "prepaid") entry.billing = "prepaid";
    if (/^#[a-f0-9]{6}$/i.test(row.accent)) entry.accent = row.accent;
    if (typeof row.shortName === "string") entry.shortName = sanitizeText(row.shortName, 4);
    if (typeof row.source === "string" && row.source.trim()) {
      entry.source = sanitizeText(withoutLocalDetails(row.source), 120);
    }
    if (typeof row.sourceKind === "string" && row.sourceKind.trim()) {
      entry.sourceKind = sanitizeText(row.sourceKind, 48);
    }
    if (typeof row.message === "string" && row.message.trim()) {
      entry.message = sanitizeText(withoutLocalDetails(row.message), 240);
    }
    if (typeof row.refreshMs === "number" && Number.isFinite(row.refreshMs) && row.refreshMs > 0) {
      entry.refreshMs = Math.round(row.refreshMs);
    }
    sanitized.push(entry);
  }
  return sanitized;
}

function validateAndSanitizeDailyTotals(rawDailyTotals) {
  if (!Array.isArray(rawDailyTotals)) {
    throw new FleetValidationError("dailyTotals must be an array.");
  }
  if (rawDailyTotals.length > 2_000) {
    throw new FleetValidationError("dailyTotals exceeds maximum supported length.");
  }
  const out = [];
  for (const row of rawDailyTotals) {
    if (!isPlainObject(row)) {
      throw new FleetValidationError("Each dailyTotals entry must be an object.");
    }
    if (typeof row.date !== "string" || !ISO_DATE_RE.test(row.date.trim())) {
      throw new FleetValidationError("Each dailyTotals entry must have a valid YYYY-MM-DD date.");
    }
    const totalTokens = row.totalTokens ?? row.tokens ?? 0;
    const costUsd = row.costUsd ?? row.cost ?? 0;
    if (typeof totalTokens !== "number" || !Number.isFinite(totalTokens) || totalTokens < 0) {
      throw new FleetValidationError(`dailyTotals[${row.date}].totalTokens must be a non-negative finite number.`);
    }
    if (typeof costUsd !== "number" || !Number.isFinite(costUsd) || costUsd < 0) {
      throw new FleetValidationError(`dailyTotals[${row.date}].costUsd must be a non-negative finite number.`);
    }
    out.push({
      date: row.date.trim(),
      totalTokens,
      costUsd,
      clients: sanitizeNumericRecord(row.clients ?? row.perClient, `dailyTotals[${row.date}].clients`),
      models: sanitizeNumericRecord(row.models ?? row.perModel, `dailyTotals[${row.date}].models`),
    });
  }
  return out;
}

// This projection is for the desktop display only. A default account on one
// device need not belong to the same person as a default account on another.
// Use device-specific ids, never local ids, aliases, prices or token counters.
function agentQuotaCards(devices, now, staleAfterMs, desktop) {
  const cards = [];
  const providerSet = value => new Set((value || "").toLowerCase().split(/[,;\s]+/).filter(Boolean));
  const disabled = providerSet(process.env.USAGE_HUB_DISABLE_PROVIDERS);
  const selected = providerSet(process.env.USAGE_HUB_PROVIDERS);
  const hidden = id => disabled.has(id) || sourceConfiguration(id, desktop, {}).mode === "off";
  for (const device of devices) {
    for (const row of aggregateLimits([device], { now, staleAfterMs })) {
      const base = row.provider;
      if (selected.size && !selected.has(base) && !selected.has(accountOwner(base))) continue;
      const name = sourceNames.get(base);
      if (!name || row.stale || row.status !== "ready" || hidden(base) || hidden(accountOwner(base))) continue;
      const windows = row.windows.filter(window => window.id && Number.isFinite(window.usedPercent) &&
        window.usedPercent >= 0 && window.usedPercent <= 100 &&
        (!window.resetsAt || Date.parse(window.resetsAt) > now) &&
        (!window.resetDate || window.resetDate >= formatCalendarDate(now, device.timezone)))
        .map(window => ({ ...window, label: window.label || window.id }));
      const balance = Number.isFinite(row.balance?.value) && row.balance.label && row.balance.unit ? row.balance : null;
      if (!windows.length && !balance) continue;

      const key = createHash("sha256").update(JSON.stringify([device.deviceId, row.accountKey])).digest("hex").slice(0, 12);
      const alias = withoutLocalDetails(device.deviceId).slice(0, 24) + (row.accountKey ? ` · ${key.slice(-4)}` : "");
      cards.push({
        id: `${base}--agent${key}`, name: `${name} · ${alias}`,
        sourceName: name, accountAlias: alias,
        shortName: row.shortName || base.slice(0, 2).toUpperCase(), accent: row.accent || "#888888",
        state: "ready", source: `BurnRings Agent · ${alias}`, sourceKind: "remote_snapshot",
        updatedAt: row.updatedAt, windows, balance, plan: row.plan ?? null,
        ...(row.billing === "prepaid" ? { billing: "prepaid" } : {}),
        message: null, tokenUsage: null, tokenEstimates: [],
      });
    }
  }
  return withGauges(cards);
}

// Agent snapshots live in memory until the collector restarts.
export function createFleetHubStore({
  staleAfterMs = DEFAULT_STALE_AFTER_MS,
  maxDevices = DEFAULT_MAX_DEVICES,
  syncSessionTitles = false,
} = {}) {
  const devices = new Map();
  const deviceLimit = Math.max(1, Math.trunc(positiveNumber(maxDevices) || DEFAULT_MAX_DEVICES));
  const hubStaleAfterMs = positiveNumber(staleAfterMs) || DEFAULT_STALE_AFTER_MS;

  function ingest(payload, now = Date.now()) {
    if (!isPlainObject(payload)) {
      throw new FleetValidationError("Ingest payload must be a JSON object.");
    }

    const deviceId = typeof payload.deviceId === "string" ? payload.deviceId.trim() : "";
    if (!deviceId || !DEVICE_ID_RE.test(deviceId)) {
      throw new FleetValidationError(
        "deviceId is required and must be 1-64 alphanumeric, dot, underscore, or hyphen characters.",
      );
    }

    const rawHostname = typeof payload.hostname === "string" ? sanitizeText(payload.hostname, 128) : "";
    if (!rawHostname) {
      throw new FleetValidationError("hostname is required and must be a non-empty string.");
    }

    const platform = typeof payload.platform === "string" ? payload.platform.trim().toLowerCase() : "";
    if (!VALID_PLATFORMS.has(platform)) {
      throw new FleetValidationError(
        `platform is required and must be one of: ${[...VALID_PLATFORMS].join(", ")}.`,
      );
    }

    if (!isPlainObject(payload.periods)) {
      throw new FleetValidationError("periods is required and must be an object.");
    }

    if (payload.limits === undefined) {
      throw new FleetValidationError("limits is required.");
    }

    if (payload.dailyTotals === undefined) {
      throw new FleetValidationError("dailyTotals is required.");
    }

    if (!devices.has(deviceId) && devices.size >= deviceLimit) {
      throw new FleetValidationError(
        `Fleet device limit (${deviceLimit}) reached.`,
        429,
        "max_devices_exceeded",
      );
    }

    const allowTitles = Boolean(syncSessionTitles) && payload.syncSessionTitles === true;
    const nowMs = toEpochMs(now);
    const receivedAt = new Date(nowMs).toISOString();
    const updatedAt = toIsoTime(payload.updatedAt ?? payload.generatedAt) ?? receivedAt;

    const periods = {
      today: validateAndSanitizePeriod(payload.periods.today, "today", allowTitles),
      month: validateAndSanitizePeriod(payload.periods.month, "month", allowTitles),
      allTime: validateAndSanitizePeriod(payload.periods.allTime, "allTime", allowTitles),
    };
    const limits = validateAndSanitizeLimits(payload.limits);
    const dailyTotals = validateAndSanitizeDailyTotals(payload.dailyTotals);

    const record = {
      deviceId,
      hostname: rawHostname,
      platform,
      timezone: typeof payload.timezone === "string" ? sanitizeText(payload.timezone, 64) || null : null,
      receivedAt,
      updatedAt,
      syncUploadIntervalMs: positiveNumber(payload.syncUploadIntervalMs ?? payload.intervalMs) || null,
      limitsRefreshMs: positiveNumber(payload.limitsRefreshMs ?? payload.limits?.refreshMs) || null,
      syncSessionTitles: allowTitles,
      periods,
      limits,
      dailyTotals,
      ...(isPlainObject(payload.agentRuntime)
        ? {
            agentRuntime: {
              ...(typeof payload.agentRuntime.version === "string"
                ? { version: sanitizeText(payload.agentRuntime.version, 32) }
                : {}),
              ...(typeof payload.agentRuntime.nodeVersion === "string"
                ? { nodeVersion: sanitizeText(payload.agentRuntime.nodeVersion, 32) }
                : {}),
              passiveOnly: Boolean(payload.agentRuntime.passiveOnly),
              watch: Boolean(payload.agentRuntime.watch),
              limitsEnabled: Boolean(payload.agentRuntime.limitsEnabled),
            },
          }
        : {}),
      ...(payload.sessions !== undefined
        ? { sessions: stripTitlesDeep(payload.sessions, allowTitles) }
        : {}),
    };

    devices.set(deviceId, record);

    return {
      ok: true,
      deviceId,
      receivedAt,
      fleetDevices: devices.size,
    };
  }

  function getSummary(now = Date.now()) {
    const nowMs = toEpochMs(now);
    const list = [...devices.values()];
    const fleet = aggregateDevices(list, { now: nowMs, staleAfterMs: hubStaleAfterMs });
    const limits = aggregateLimits(list, { now: nowMs, staleAfterMs: hubStaleAfterMs });
    return {
      generatedAt: new Date(nowMs).toISOString(),
      fleet,
      limits,
      devices: fleet.devices,
    };
  }

  return {
    ingest,
    getSummary,
    withAgentQuotas(providers, now = Date.now(), desktop) {
      if (!devices.size) return providers;
      const cards = agentQuotaCards(devices.values(), toEpochMs(now), hubStaleAfterMs, desktop);
      return cards.length ? [...providers, ...cards] : providers;
    },
    getDevice: (deviceId) => devices.get(deviceId) ?? null,
    listDevices: () => [...devices.values()],
    removeDevice: (deviceId) => devices.delete(deviceId),
    get size() {
      return devices.size;
    },
  };
}

export function timingSafeTokenMatch(provided, expected) {
  if (typeof provided !== "string" || typeof expected !== "string" || !expected) {
    return false;
  }
  // Hash both sides to fixed 32-byte digests so timingSafeEqual never leaks length.
  const left = createHash("sha256").update(provided, "utf8").digest();
  const right = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(left, right);
}

function extractBearerToken(authorizationHeader) {
  if (typeof authorizationHeader !== "string") return null;
  const match = /^Bearer\s+(.+)$/i.exec(authorizationHeader.trim());
  return match ? match[1].trim() : null;
}

function isLocalPeer(request) {
  return LOCAL_PEERS.has(request?.socket?.remoteAddress);
}

function corsHeaders(origin, allowedOrigins) {
  if (origin && allowedOrigins?.has?.(origin)) {
    return {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Methods": "GET, HEAD, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      Vary: "Origin",
    };
  }
  return { Vary: "Origin" };
}

function sendJson(response, status, payload, { origin = "", allowedOrigins, extraHeaders = {} } = {}) {
  if (response.headersSent || response.writableEnded || response.destroyed) return;
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...corsHeaders(origin, allowedOrigins),
    ...extraHeaders,
  });
  response.end(JSON.stringify(payload));
}

function isAllowedBrowserRead(request, allowedOrigins) {
  const origin = request.headers?.origin || "";
  if (origin) return Boolean(allowedOrigins?.has?.(origin));
  const site = String(request.headers?.["sec-fetch-site"] || "").toLowerCase();
  return site !== "cross-site";
}

async function readBoundedBody(request, maxBytes = MAX_FLEET_INGEST_BYTES) {
  const declared = request.headers?.["content-length"];
  if (declared !== undefined) {
    const length = Number(declared);
    if (!Number.isFinite(length) || length < 0 || length > maxBytes) {
      throw new FleetValidationError(
        `Fleet ingest payload exceeds ${maxBytes} byte limit.`,
        413,
        "payload_too_large",
      );
    }
  }

  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of request) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    totalBytes += buffer.byteLength;
    if (totalBytes > maxBytes) {
      throw new FleetValidationError(
        `Fleet ingest payload exceeds ${maxBytes} byte limit.`,
        413,
        "payload_too_large",
      );
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * HTTP request handler for `/api/fleet/ingest` and `/api/fleet/summary`.
 * Returns `true` if the route was handled, `false` otherwise.
 */
export async function handleFleetHubRequest(
  request,
  response,
  {
    store,
    secret = "",
    allowedOrigins = new Set(),
    now = () => Date.now(),
    maxBodyBytes = MAX_FLEET_INGEST_BYTES,
  } = {},
) {
  const rawUrl = request?.url;
  if (typeof rawUrl !== "string" || !rawUrl.startsWith("/")) return false;

  let pathname;
  try {
    pathname = new URL(`http://localhost${rawUrl}`).pathname;
  } catch {
    return false;
  }

  if (!Object.hasOwn(ROUTE_METHODS, pathname)) {
    return false;
  }

  const origin = request.headers?.origin || "";
  const configuredSecret = typeof secret === "string" ? secret.trim() : "";
  const method = request.method === "HEAD" ? "GET" : request.method;

  if (request.method === "OPTIONS") {
    if (!isAllowedBrowserRead(request, allowedOrigins)) {
      sendJson(response, 403, { error: "origin_not_allowed" }, { origin, allowedOrigins });
      return true;
    }
    response.writeHead(204, corsHeaders(origin, allowedOrigins));
    response.end();
    return true;
  }

  if (pathname === "/api/fleet/ingest") {
    if (method !== "POST") {
      sendJson(
        response,
        405,
        { error: "method_not_allowed" },
        { origin, allowedOrigins, extraHeaders: { Allow: ROUTE_METHODS[pathname] } },
      );
      return true;
    }

    // This is an agent-only write. A browser may read a local summary, but
    // must never be able to inject cards, even via a simple cross-site POST.
    if (origin || request.headers?.["sec-fetch-site"]) {
      sendJson(response, 403, { error: "origin_not_allowed" }, { origin, allowedOrigins });
      return true;
    }
    if (configuredSecret) {
      const token = extractBearerToken(request.headers?.authorization);
      if (!token || !timingSafeTokenMatch(token, configuredSecret)) {
        sendJson(
          response,
          401,
          { error: "unauthorized", message: "Valid Bearer token required." },
          { origin, allowedOrigins, extraHeaders: { "WWW-Authenticate": "Bearer" } },
        );
        return true;
      }
    } else {
      if (!isLocalPeer(request)) {
        sendJson(
          response,
          401,
          { error: "unauthorized", message: "Remote fleet ingest requires a configured shared secret." },
          { origin, allowedOrigins, extraHeaders: { "WWW-Authenticate": "Bearer" } },
        );
        return true;
      }
    }

    if (!store || typeof store.ingest !== "function") {
      sendJson(response, 503, { error: "fleet_store_unavailable" }, { origin, allowedOrigins });
      return true;
    }

    let rawBody;
    try {
      rawBody = await readBoundedBody(request, maxBodyBytes);
    } catch (error) {
      if (error instanceof FleetValidationError && error.status === 413) {
        sendJson(
          response,
          413,
          { error: error.code, message: error.message },
          { origin, allowedOrigins, extraHeaders: { Connection: "close" } },
        );
        return true;
      }
      sendJson(
        response,
        400,
        { error: "bad_request", message: "Could not read request body." },
        { origin, allowedOrigins },
      );
      return true;
    }

    let parsed;
    try {
      parsed = JSON.parse(rawBody, stripProto);
    } catch {
      sendJson(
        response,
        400,
        { error: "invalid_json", message: "Request body must be valid JSON." },
        { origin, allowedOrigins },
      );
      return true;
    }

    try {
      const result = store.ingest(parsed, now());
      sendJson(response, 200, result, { origin, allowedOrigins });
    } catch (error) {
      if (error instanceof FleetValidationError) {
        sendJson(
          response,
          error.status,
          { error: error.code, message: error.message },
          { origin, allowedOrigins },
        );
      } else {
        sendJson(
          response,
          500,
          { error: "fleet_ingest_failed", message: "Failed to store fleet snapshot." },
          { origin, allowedOrigins },
        );
      }
    }
    return true;
  }

  // GET / HEAD /api/fleet/summary
  if (method !== "GET") {
    sendJson(
      response,
      405,
      { error: "method_not_allowed" },
      { origin, allowedOrigins, extraHeaders: { Allow: ROUTE_METHODS[pathname] } },
    );
    return true;
  }

  const token = extractBearerToken(request.headers?.authorization);
  const authorizedBySecret = Boolean(configuredSecret && token && timingSafeTokenMatch(token, configuredSecret));

  if (!authorizedBySecret) {
    const probe = request.headers?.["x-burnrings-agent"] === "probe";
    if (!isLocalPeer(request) || (configuredSecret && (probe || request.headers?.authorization))) {
      sendJson(
        response,
        401,
        { error: "unauthorized", message: "Valid Bearer token required for remote summary access." },
        { origin, allowedOrigins, extraHeaders: { "WWW-Authenticate": "Bearer" } },
      );
      return true;
    }
    if (!isAllowedBrowserRead(request, allowedOrigins)) {
      sendJson(response, 403, { error: "origin_not_allowed" }, { origin, allowedOrigins });
      return true;
    }
  }

  if (!store || typeof store.getSummary !== "function") {
    sendJson(response, 503, { error: "fleet_store_unavailable" }, { origin, allowedOrigins });
    return true;
  }

  sendJson(response, 200, store.getSummary(now()), { origin, allowedOrigins });
  return true;
}
