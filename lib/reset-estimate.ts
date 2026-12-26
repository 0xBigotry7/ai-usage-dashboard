import type { HistoryPoint } from "./usage-types";

type EstimateResetInput = {
  providerId: string;
  windowId: string;
  durationSeconds: number;
  history: HistoryPoint[];
  now?: number;
};

/**
 * For sources that report a percentage but not when it resets. Usage only ever
 * climbs within a cycle, so a drop marks a reset; the next one is that moment
 * plus whole cycles. Returns null until a drop has been seen.
 */
const MAX_DATE_MS = 8.64e15;

export function estimateNextResetAt({
  providerId,
  windowId,
  durationSeconds,
  history,
  now = Date.now(),
}: EstimateResetInput) {
  const durationMilliseconds = durationSeconds * 1000;
  if (
    !Number.isFinite(durationSeconds) ||
    durationSeconds <= 0 ||
    !Number.isFinite(durationMilliseconds) ||
    durationMilliseconds <= 0 ||
    !Number.isFinite(now)
  ) {
    return null;
  }

  const points: { time: number; usedPercent: number }[] = [];
  let sorted = true;
  let previousTime = -Infinity;
  for (const point of history) {
    if (
      point.providerId !== providerId ||
      point.windowId !== windowId ||
      point.usedPercent === null ||
      !Number.isFinite(point.usedPercent)
    ) {
      continue;
    }
    const time = Date.parse(point.capturedAt);
    if (!Number.isFinite(time)) continue;
    if (time < previousTime) sorted = false;
    previousTime = time;
    points.push({ time, usedPercent: point.usedPercent });
  }
  if (points.length < 2) return null;
  if (!sorted) points.sort((left, right) => left.time - right.time);

  // The latest drop wins: an old anchor drifts further with every cycle.
  let resetAnchor: number | null = null;
  for (let index = 1; index < points.length; index += 1) {
    const previous = points[index - 1];
    const current = points[index];
    // Less than a point down is rounding on the provider's side.
    if (
      previous.usedPercent - current.usedPercent < 1 ||
      current.time <= previous.time
    ) {
      continue;
    }

    // The exact reset happened between the last pre-reset and first post-reset
    // sample. The midpoint gives a neutral estimate without claiming precision.
    resetAnchor = previous.time + (current.time - previous.time) / 2;
  }

  if (resetAnchor === null) return null;

  // The anchor itself is a drop already observed, so the next reset is at
  // least one full cycle after it even under slight local clock skew.
  const cyclesElapsed = Math.max(
    1,
    Math.floor((now - resetAnchor) / durationMilliseconds) + 1,
  );
  const nextResetMs = resetAnchor + cyclesElapsed * durationMilliseconds;
  if (!Number.isFinite(nextResetMs) || Math.abs(nextResetMs) > MAX_DATE_MS) {
    return null;
  }
  return new Date(nextResetMs).toISOString();
}
