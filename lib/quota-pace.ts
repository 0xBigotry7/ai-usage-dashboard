import { quotaTimestamp } from "../collector/billing-cycle.mjs";
import type { WindowUsage } from "./usage-types";

const HOUR = 3_600_000;
const DAY = 86_400_000;
const MIN_FORECAST_USED_PERCENT = 15;
const MIN_FORECAST_ELAPSED_SHARE = 0.1;

export type QuotaBurnForecast = {
  status: "ahead";
  /** Projected milliseconds from `now` until remaining quota hits 0%. */
  exhaustsInMs: number;
  /** Projected timestamp (ms) when quota hits 0%, strictly before `resetsAt`. */
  exhaustsAt: number;
  /** True when the cycle start is inferred (unanchored 30-day month). */
  approximate: boolean;
  /** Max sustainable %/day to reach reset (>24h windows), or null. */
  safeBudgetPerDay: number | null;
  /** Max sustainable %/hour to reach reset (<=24h windows), or null. */
  safeBudgetPerHour: number | null;
};

type ValidatedCycle = {
  used: number;
  end: number;
  left: number;
  span: number;
  elapsedMs: number;
  approximate: boolean;
};

function validateCycle(window: WindowUsage, now: number): ValidatedCycle | null {
  if (!window || !Number.isFinite(now)) return null;
  const { usedPercent: used, durationSeconds, resetsAt, cycleStartAt } = window;
  if (
    window.resetDate ||
    typeof resetsAt !== "string" ||
    !resetsAt ||
    (cycleStartAt !== undefined && typeof cycleStartAt !== "string") ||
    typeof durationSeconds !== "number" ||
    !Number.isFinite(durationSeconds) ||
    durationSeconds <= 0 ||
    typeof used !== "number" ||
    !Number.isFinite(used) ||
    used < 0 ||
    used > 100
  ) {
    return null;
  }

  const end = quotaTimestamp(resetsAt);
  const left = end - now;
  const span = durationSeconds * 1000;
  const approximate = !cycleStartAt && span === 30 * DAY;
  if (
    !Number.isFinite(span) ||
    span <= 0 ||
    !Number.isFinite(left) ||
    left <= 0 ||
    left > (approximate ? 31 * DAY : span)
  ) {
    return null;
  }
  let elapsedMs = span - left;
  if (cycleStartAt) {
    const start = quotaTimestamp(cycleStartAt);
    if (!Number.isFinite(start) || start > now || Math.abs(end - start - span) >= 1000) {
      return null;
    }
    elapsedMs = now - start;
  }
  return { used, end, left, span, elapsedMs, approximate };
}

/** Like QuotaPace on macOS, this compares two remaining shares.
 * Use only a reported reset. A trend estimate cannot anchor the clock. */
export function quotaPace(window: WindowUsage, now: number) {
  const cycle = validateCycle(window, now);
  if (!cycle) return null;
  const share = Math.min(1, cycle.left / cycle.span);
  const target = Math.round(100 * share);
  return {
    share,
    approximate: cycle.approximate,
    target,
    delta: target - Math.round(100 - cycle.used),
  };
}

/**
 * Projects exhaustion time and the remaining sustainable daily/hourly budget
 * ONLY when a window is genuinely burning over pace (`status === "ahead"`),
 * past the noisy opening sliver (`usedPercent >= 15`, `elapsed >= 10%`), not
 * yet empty (`remainingPercent > 0`), and projected to run out before reset.
 */
export function quotaBurnForecast(
  window: WindowUsage,
  now: number,
): QuotaBurnForecast | null {
  const cycle = validateCycle(window, now);
  if (!cycle) return null;
  const { used, end, left, span, elapsedMs, approximate } = cycle;
  const remainingPercent = 100 - used;
  if (
    used < MIN_FORECAST_USED_PERCENT ||
    remainingPercent <= 0 ||
    elapsedMs <= 0 ||
    elapsedMs / span < MIN_FORECAST_ELAPSED_SHARE
  ) {
    return null;
  }
  const share = Math.min(1, left / span);
  const target = Math.round(100 * share);
  const delta = target - Math.round(remainingPercent);
  // Over pace ("ahead"): burning faster than the cycle clock.
  if (delta <= 0 || used <= (elapsedMs / span) * 100) {
    return null;
  }
  const exhaustsInMs = elapsedMs * (remainingPercent / used);
  const exhaustsAt = now + exhaustsInMs;
  if (
    !Number.isFinite(exhaustsInMs) ||
    exhaustsInMs <= 0 ||
    exhaustsInMs >= left ||
    !Number.isFinite(exhaustsAt) ||
    exhaustsAt >= end
  ) {
    return null;
  }
  const isMultiDay = span > DAY;
  const safeBudgetPerDay = isMultiDay ? remainingPercent / (left / DAY) : null;
  const safeBudgetPerHour = isMultiDay ? null : remainingPercent / (left / HOUR);
  if (
    (safeBudgetPerDay !== null && (!Number.isFinite(safeBudgetPerDay) || safeBudgetPerDay <= 0)) ||
    (safeBudgetPerHour !== null && (!Number.isFinite(safeBudgetPerHour) || safeBudgetPerHour <= 0))
  ) {
    return null;
  }
  return {
    status: "ahead",
    exhaustsInMs,
    exhaustsAt,
    approximate,
    safeBudgetPerDay,
    safeBudgetPerHour,
  };
}
