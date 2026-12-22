import {
  index,
  integer,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

// The hosted dashboard's two tables. After changing them, generate a migration
// with drizzle-kit; the deployed database is never altered by hand.

/** Latest sanitized reading, one row per provider. `payload` is its JSON. */
export const remoteSnapshots = sqliteTable("remote_snapshots", {
  id: text("id").primaryKey(),
  payload: text("payload").notNull(),
  generatedAt: text("generated_at").notNull(),
  receivedAt: text("received_at").notNull(),
});

/** Used-percent samples behind the trend bars and reset estimates. */
export const remoteUsageHistory = sqliteTable(
  "remote_usage_history",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    providerId: text("provider_id").notNull(),
    windowId: text("window_id").notNull(),
    usedPercent: real("used_percent"),
    capturedAt: text("captured_at").notNull(),
    // capturedAt in five-minute steps. With the unique index below it keeps one
    // sample per window per step, however often a collector pushes.
    captureBucket: integer("capture_bucket").notNull(),
  },
  (table) => [
    index("remote_usage_history_time_idx").on(table.capturedAt),
    uniqueIndex("remote_usage_history_bucket_idx").on(
      table.providerId,
      table.windowId,
      table.captureBucket,
    ),
  ],
);
