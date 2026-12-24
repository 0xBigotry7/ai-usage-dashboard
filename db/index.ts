import { env } from "cloudflare:workers";
import { drizzle } from "drizzle-orm/d1";
import * as schema from "./schema";

export function getDb() {
  if (!env.DB) {
    throw new Error(
      "Cloudflare D1 binding `DB` is unavailable. Set the `d1` field in .openai/hosting.json to `DB` or let your control plane inject the real binding values before using the database."
    );
  }

  return drizzle(env.DB, { schema });
}

/**
 * The answer when a query fails: a missing table on a copy that was never
 * migrated, or a plan whose daily allowance is used up. The page words it; the
 * cause goes to the Worker's log.
 */
export function databaseUnavailable(error: unknown) {
  console.error("Database query failed:", error);
  return Response.json(
    { error: "database_unavailable" },
    { status: 503, headers: { "Cache-Control": "private, no-store" } },
  );
}
