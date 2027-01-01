import { formatTokens } from "./format";

/**
 * What all linked computers used together, from `/api/cost`. Synced usage is
 * counted in UTC days, unlike the figures of this computer beside it.
 */
export interface DevicesPeriod {
  totalTokens: number;
  apiEquivalentUsd: number;
  display: string;
  grossCacheSavingsUsd?: number;
  netCacheSavingsUsd?: number;
  netCacheSavingsDisplay?: string;
  cacheHitRate?: number | null;
  /** Some of these tokens have no public price. */
  unpriced: boolean;
}

export interface AllDevices {
  utcDate: string;
  deviceCount?: number;
  today: DevicesPeriod;
  weekly?: DevicesPeriod | null;
  month: DevicesPeriod;
  rolling30d?: DevicesPeriod | null;
  partial: boolean;
  paused: boolean;
  /** Tools that count only for this computer: their tokens do not sync. */
  notSynced: string[];
}

function parsePeriod(value: unknown): DevicesPeriod | null {
  const period = value as Record<string, unknown> | null | undefined;
  const {
    totalTokens,
    apiEquivalentUsd,
    apiEquivalentDisplay,
    grossCacheSavingsUsd,
    netCacheSavingsUsd,
    netCacheSavingsDisplay,
    cacheHitRate,
    unpriced,
  } = period ?? {};
  if (typeof totalTokens !== "number" || !Number.isFinite(totalTokens) || totalTokens < 0) return null;
  const costUsd = typeof apiEquivalentUsd === "number" && Number.isFinite(apiEquivalentUsd) && apiEquivalentUsd > 0
    ? apiEquivalentUsd
    : 0;
  return {
    totalTokens,
    apiEquivalentUsd: costUsd,
    display: costUsd > 0 && typeof apiEquivalentDisplay === "string" ? apiEquivalentDisplay : "",
    grossCacheSavingsUsd:
      typeof grossCacheSavingsUsd === "number" && Number.isFinite(grossCacheSavingsUsd)
        ? grossCacheSavingsUsd
        : undefined,
    netCacheSavingsUsd:
      typeof netCacheSavingsUsd === "number" && Number.isFinite(netCacheSavingsUsd)
        ? netCacheSavingsUsd
        : undefined,
    netCacheSavingsDisplay:
      typeof netCacheSavingsDisplay === "string" ? netCacheSavingsDisplay : undefined,
    cacheHitRate:
      typeof cacheHitRate === "number" && Number.isFinite(cacheHitRate) ? cacheHitRate : null,
    unpriced: unpriced === true,
  };
}

/** Null while nothing is shared: signed out, or no other computer yet. */
export function parseAllDevices(value: unknown): AllDevices | null {
  const totals = value as Record<string, unknown> | null | undefined;
  const today = parsePeriod(totals?.today);
  const month = parsePeriod(totals?.month);
  if (!today || !month) return null;
  return {
    utcDate: typeof totals?.utcDate === "string" ? totals.utcDate : "",
    deviceCount:
      typeof totals?.deviceCount === "number" && Number.isInteger(totals.deviceCount) && totals.deviceCount > 0
        ? totals.deviceCount
        : undefined,
    today,
    weekly: parsePeriod(totals?.weekly),
    month,
    rolling30d: parsePeriod(totals?.rolling30d),
    partial: totals?.partial === true,
    paused: totals?.paused === true,
    notSynced: Array.isArray(totals?.notSynced) ? totals.notSynced.filter((name) => typeof name === "string") : [],
  };
}

/**
 * The synced month changes at midnight UTC. While this computer is in another
 * month, the total goes by the name of the month it covers.
 */
export function devicesMonthName(utcDate: string, now = new Date()) {
  const month = Number(utcDate.slice(5, 7));
  if (!(month >= 1 && month <= 12) || month === now.getMonth() + 1) return "This month";
  return new Date(Date.UTC(2000, month - 1)).toLocaleDateString("en-US", { month: "long", timeZone: "UTC" });
}

export function devicesExplanation({ notSynced }: AllDevices) {
  const text = "Your linked computers together, from Cloud Sync. Synced usage is counted in UTC days. The figures above are this computer alone.";
  return notSynced.length ? `${text} Not included from the other computers: ${notSynced.join(", ")}.` : text;
}

/** An incomplete count is a lower bound, and so is a value with a model unpriced. */
export function devicesPeriodText(period: DevicesPeriod, partial: boolean) {
  const tokens = `${partial ? "≥ " : ""}${formatTokens(period.totalTokens)} tokens`;
  if (!period.display) return tokens;
  return `${tokens} · ${partial || period.unpriced ? "≥" : "≈"} ${period.display}`;
}
