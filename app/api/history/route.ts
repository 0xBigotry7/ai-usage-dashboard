import { desc, gte } from "drizzle-orm";
import { databaseUnavailable, getDb } from "../../../db";
import { remoteUsageHistory } from "../../../db/schema";
import { isViewerAuthorized } from "../../../lib/remote-auth";
import { HISTORY_HOURS } from "../../../lib/usage-load";
import type { HistoryPoint } from "../../../lib/usage-types";

const HISTORY_LIMIT = 20_000;
// A window adds at most one row every 5 minutes, 288 a day, so this holds the
// full 31 days for about 16 windows. Past that the oldest rows are cut and
// `truncated` says so.
const RAW_FETCH_LIMIT = 150_000;
const RAW_WINDOW_MS = 48 * 3_600_000;
const HOUR_MS = 3_600_000;
// Years above 9999 serialize with a leading "+" ("+010000-..."), which sorts
// BEFORE "2026-..." in SQLite TEXT comparisons and would bypass `periodStart`.
const MAX_SAFE_ISO_MS = Date.UTC(9999, 11, 31, 23, 59, 59, 999);

// Long windows would starve weekly reset estimation under a flat row limit:
// keep the newest 48 hours raw and aggregate anything older into hourly
// buckets (average usedPercent per provider/window/hour).
function downsample(chronological: HistoryPoint[], nowMs: number): HistoryPoint[] {
  const rawCutoffMs = nowMs - RAW_WINDOW_MS;
  const recent: HistoryPoint[] = [];
  const buckets = new Map<
    string,
    {
      providerId: string;
      windowId: string;
      hourMs: number;
      sum: number;
      count: number;
    }
  >();
  for (const row of chronological) {
    const capturedMs = Date.parse(row.capturedAt);
    if (!Number.isFinite(capturedMs)) continue;
    if (capturedMs >= rawCutoffMs) {
      recent.push(row);
      continue;
    }
    if (typeof row.usedPercent !== "number" || !Number.isFinite(row.usedPercent)) {
      continue;
    }
    const hourMs = Math.floor(capturedMs / HOUR_MS) * HOUR_MS;
    const key = `${row.providerId}|${row.windowId}|${hourMs}`;
    const bucket = buckets.get(key);
    if (bucket) {
      bucket.sum += row.usedPercent;
      bucket.count += 1;
    } else {
      buckets.set(key, {
        providerId: row.providerId,
        windowId: row.windowId,
        hourMs,
        sum: row.usedPercent,
        count: 1,
      });
    }
  }
  const aggregated = [...buckets.values()]
    .sort(
      (left, right) =>
        left.hourMs - right.hourMs ||
        left.providerId.localeCompare(right.providerId) ||
        left.windowId.localeCompare(right.windowId),
    )
    .map((bucket) => ({
      providerId: bucket.providerId,
      windowId: bucket.windowId,
      usedPercent: bucket.sum / bucket.count,
      capturedAt: new Date(bucket.hourMs).toISOString(),
    }));
  return [...aggregated, ...recent];
}

export async function GET(request: Request) {
  if (!(await isViewerAuthorized(request))) {
    return Response.json(
      { error: "authentication_required" },
      {
        status: 401,
        headers: { "Cache-Control": "private, no-store" },
      },
    );
  }

  const nowMs = Date.now();
  const url = new URL(request.url);
  // Seven days unless told otherwise, as the collector's own route answers.
  const hours = Math.max(
    1,
    Math.min(24 * 31, Number(url.searchParams.get("hours")) || HISTORY_HOURS),
  );
  const periodStartMs = nowMs - hours * HOUR_MS;
  const periodStart = new Date(periodStartMs).toISOString();
  // A page that already holds the period asks only for what came after its
  // newest point. Every row read counts against D1's daily allowance, and an
  // open page asks all day.
  const requestedMs = Date.parse(url.searchParams.get("since") || "");
  const since =
    Number.isFinite(requestedMs) &&
    requestedMs > periodStartMs &&
    requestedMs <= MAX_SAFE_ISO_MS
      ? new Date(requestedMs).toISOString()
      : periodStart;
  // Take the newest rows first so a limit hit drops the oldest samples
  // instead of freezing the trend days in the past, then restore
  // chronological order for the response.
  let rows;
  try {
    rows = await getDb()
      .select({
        providerId: remoteUsageHistory.providerId,
        windowId: remoteUsageHistory.windowId,
        usedPercent: remoteUsageHistory.usedPercent,
        capturedAt: remoteUsageHistory.capturedAt,
      })
      .from(remoteUsageHistory)
      .where(gte(remoteUsageHistory.capturedAt, since))
      .orderBy(desc(remoteUsageHistory.capturedAt))
      .limit(RAW_FETCH_LIMIT + 1);
  } catch (error) {
    return databaseUnavailable(error);
  }
  let truncated = rows.length > RAW_FETCH_LIMIT;
  const chronological = rows.slice(0, RAW_FETCH_LIMIT).reverse();

  let points = hours > 48 ? downsample(chronological, nowMs) : chronological;
  if (points.length > HISTORY_LIMIT) {
    truncated = true;
    points = points.slice(points.length - HISTORY_LIMIT);
  }

  return Response.json(
    {
      generatedAt: new Date(nowMs).toISOString(),
      truncated,
      points,
    },
    { headers: { "Cache-Control": "private, no-store" } },
  );
}
