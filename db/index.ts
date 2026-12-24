import { env } from "cloudflare:workers";
import { drizzle } from "drizzle-orm/d1";
import * as schema from "./schema";

export function getDb() {
  if (!env.DB) {
    throw new Error(
      "The D1 database is not bound to this Worker as `DB`. Build with USAGE_HUB_D1_DATABASE_ID set to your database's id, as the deployment steps in docs/configuration.md describe, and deploy again.",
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
