import { inArray, lt, sql } from "drizzle-orm";
import { databaseUnavailable, getDb } from "../../../db";
import {
  remoteSnapshots,
  remoteUsageHistory,
} from "../../../db/schema";
import { isIngestAuthorized } from "../../../lib/remote-auth";
import { sanitizeRemoteSnapshot } from "../../../lib/remote-usage";

const MAX_BODY_BYTES = 64 * 1024;
const DAY_MS = 24 * 3_600_000;
const HISTORY_DAYS = 31;
// A source nobody has pushed for this long is gone: switched off, or its
// machine retired. Its card would otherwise stay on the page for ever.
const SNAPSHOT_DAYS = 7;
// D1 binds at most 100 values in one statement.
const MAX_BOUND_VALUES = 100;

function chunks<T>(rows: T[], valuesPerRow: number) {
  const size = Math.floor(MAX_BOUND_VALUES / valuesPerRow);
  return Array.from({ length: Math.ceil(rows.length / size) }, (_, index) =>
    rows.slice(index * size, (index + 1) * size),
  );
}

/**
 * Takes a collector's sanitized snapshot. Each provider is its own row, so
 * several collectors can feed one dashboard. A provider a snapshot no longer
 * mentions keeps its last row, which goes stale on screen and is deleted once
 * nothing has refreshed it for a week.
 */
export async function POST(request: Request) {
  if (!(await isIngestAuthorized(request))) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }
  const declaredLength = Number(request.headers.get("content-length") || 0);
  if (declaredLength > MAX_BODY_BYTES) {
    return Response.json({ error: "payload_too_large" }, { status: 413 });
  }

  let rawBody: string;
  try {
    rawBody = await request.text();
  } catch {
    return Response.json({ error: "invalid_body" }, { status: 400 });
  }
  if (new TextEncoder().encode(rawBody).byteLength > MAX_BODY_BYTES) {
    return Response.json({ error: "payload_too_large" }, { status: 413 });
  }

  let snapshot;
  try {
    snapshot = sanitizeRemoteSnapshot(JSON.parse(rawBody));
  } catch (error) {
    return Response.json(
      {
        error: "invalid_snapshot",
        message: error instanceof Error ? error.message : "Invalid snapshot",
      },
      { status: 400 },
    );
  }

  const receivedAt = new Date().toISOString();
  const receivedAtMs = Date.parse(receivedAt);
  // A sender whose clock runs fast must not date a reading or a history row in
  // the future: it would outrank every honest one until that moment came.
  const clampToReceivedAt = (value: string) =>
    Date.parse(value) > receivedAtMs ? receivedAt : value;
  const snapshotGeneratedAt = clampToReceivedAt(snapshot.generatedAt);
  const isRateLimited = (provider: (typeof snapshot.providers)[number]) =>
    provider.state === "error" &&
    /\b429\b|rate.?limit/i.test(provider.message || "");
  const rateLimitedIds = snapshot.providers
    .filter(isRateLimited)
    .map((provider) => provider.id);

  try {
    const db = getDb();
    const previousRows = rateLimitedIds.length
      ? await db
          .select()
          .from(remoteSnapshots)
          .where(inArray(remoteSnapshots.id, rateLimitedIds))
      : [];

    const snapshotRows = [];
    const historyRows = [];
    for (const provider of snapshot.providers) {
      const providerCapturedAt = provider.updatedAt
        ? clampToReceivedAt(provider.updatedAt)
        : "";
      let storedProvider = {
        ...provider,
        updatedAt: providerCapturedAt,
      };
      const existing = previousRows.find((row) => row.id === provider.id);
      if (existing) {
        try {
          const previous = sanitizeRemoteSnapshot({
            generatedAt: existing.generatedAt,
            providers: [JSON.parse(existing.payload)],
          }).providers[0];
          if (previous?.state === "ready") {
            storedProvider = {
              ...previous,
              // The stored row may already be a fallback; label it once.
              source: `${previous.source.replace(/(?: · last good snapshot)+$/, "")} · last good snapshot`,
              message:
                provider.message ||
                "Provider usage API is temporarily rate limited; showing the last good snapshot.",
            };
          }
        } catch {
          // Ignore malformed legacy rows and store the new sanitized provider.
        }
      }
      snapshotRows.push({
        id: storedProvider.id,
        payload: JSON.stringify(storedProvider),
        generatedAt: storedProvider.updatedAt || snapshotGeneratedAt,
        receivedAt,
      });

      if (provider.state !== "ready" || !providerCapturedAt) continue;
      for (const window of provider.windows) {
        // A null usedPercent carries no trend information; skip the dead row.
        if (window.usedPercent === null) continue;
        historyRows.push({
          providerId: provider.id,
          windowId: window.id,
          usedPercent: window.usedPercent,
          capturedAt: providerCapturedAt,
          // One row per window every five minutes; later ones in the same
          // bucket hit the unique index and are dropped.
          captureBucket: Math.floor(Date.parse(providerCapturedAt) / 300_000),
        });
      }
    }

    // One round trip, and all of it or none: a push cut off half-way would
    // leave some cards new and some old.
    await db.batch([
      db
        .delete(remoteUsageHistory)
        .where(
          lt(
            remoteUsageHistory.capturedAt,
            new Date(receivedAtMs - HISTORY_DAYS * DAY_MS).toISOString(),
          ),
        ),
      db
        .delete(remoteSnapshots)
        .where(
          lt(
            remoteSnapshots.receivedAt,
            new Date(receivedAtMs - SNAPSHOT_DAYS * DAY_MS).toISOString(),
          ),
        ),
      ...chunks(snapshotRows, 4).map((rows) =>
        db
          .insert(remoteSnapshots)
          .values(rows)
          .onConflictDoUpdate({
            target: remoteSnapshots.id,
            set: {
              payload: sql`excluded.payload`,
              generatedAt: sql`excluded.generated_at`,
              receivedAt: sql`excluded.received_at`,
            },
            // A late or replayed push must not put an older reading over a
            // newer one. Equal times pass, so an unchanged reading and the
            // rate-limit fallback above are stored again.
            setWhere: sql`excluded.generated_at >= ${remoteSnapshots.generatedAt}`,
          }),
      ),
      ...chunks(historyRows, 5).map((rows) =>
        db.insert(remoteUsageHistory).values(rows).onConflictDoNothing(),
      ),
    ]);
  } catch (error) {
    return databaseUnavailable(error);
  }

  return Response.json(
    {
      ok: true,
      receivedAt,
      providers: snapshot.providers.map((provider) => provider.id),
    },
    { status: 202 },
  );
}
