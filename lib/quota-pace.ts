import { quotaTimestamp } from "../collector/billing-cycle.mjs";
import type { WindowUsage } from "./usage-types";

const DAY = 86_400_000;

/** Like QuotaPace on macOS, this compares two remaining shares.
 * Use only a reported reset. A trend estimate cannot anchor the clock. */
export function quotaPace(window: WindowUsage, now: number) {
  const { usedPercent: used, durationSeconds, resetsAt, cycleStartAt } = window;
  if (window.resetDate || !resetsAt || !durationSeconds || typeof used !== "number" ||
      !Number.isFinite(used) || used < 0 || used > 100 ||
      !Number.isFinite(durationSeconds) || durationSeconds < 0) return null;

  const end = quotaTimestamp(resetsAt);
  const left = end - now;
  const span = durationSeconds * 1000;
  const approximate = !cycleStartAt && span === 30 * DAY;
  if (!Number.isFinite(left) || left <= 0 || left > (approximate ? 31 * DAY : span)) return null;
  if (cycleStartAt) {
    const start = quotaTimestamp(cycleStartAt);
    if (!Number.isFinite(start) || start > now || Math.abs(end - start - span) >= 1000) return null;
  }

  const share = Math.min(1, left / span);
  const target = Math.round(100 * share);
  return { share, approximate, target, delta: target - Math.round(100 - used) };
}
