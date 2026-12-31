import { formatTokens } from "./format";

/**
 * What all linked computers used together, from `/api/cost`. Synced usage is
 * counted in UTC days, unlike the figures of this computer beside it.
 */
export interface DevicesPeriod {
  totalTokens: number;
  display: string;
  /** Some of these tokens have no public price. */
  unpriced: boolean;
}

export interface AllDevices {
  today: DevicesPeriod;
  month: DevicesPeriod;
  partial: boolean;
  paused: boolean;
}

function parsePeriod(value: unknown): DevicesPeriod | null {
  const period = value as Record<string, unknown> | null | undefined;
  const { totalTokens, apiEquivalentUsd, apiEquivalentDisplay, unpriced } = period ?? {};
  if (typeof totalTokens !== "number" || !Number.isFinite(totalTokens) || totalTokens < 0) return null;
  const priced = typeof apiEquivalentUsd === "number" && apiEquivalentUsd > 0;
  return {
    totalTokens,
    display: priced && typeof apiEquivalentDisplay === "string" ? apiEquivalentDisplay : "",
    unpriced: unpriced === true,
  };
}

/** Null while nothing is shared: signed out, or no other computer yet. */
export function parseAllDevices(value: unknown): AllDevices | null {
  const totals = value as Record<string, unknown> | null | undefined;
  const today = parsePeriod(totals?.today);
  const month = parsePeriod(totals?.month);
  if (!today || !month) return null;
  return { today, month, partial: totals?.partial === true, paused: totals?.paused === true };
}

/** An incomplete count is a lower bound, and so is a value with a model unpriced. */
export function devicesPeriodText(period: DevicesPeriod, partial: boolean) {
  const tokens = `${partial ? "≥ " : ""}${formatTokens(period.totalTokens)} tokens`;
  if (!period.display) return tokens;
  return `${tokens} · ${partial || period.unpriced ? "≥" : "≈"} ${period.display}`;
}
