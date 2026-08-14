import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema";

const { Pool } = pg;

if (!process.env.DATABASE_URL) {
  throw new Error(
    "DATABASE_URL must be set. Did you forget to provision a database?",
  );
}

/**
 * How many connections the pool may open. Unset in every deployed environment,
 * where `pg`'s default of 10 is right.
 *
 * It exists for the local stack (`scripts/local-stack.mjs`), which serves
 * Postgres from PGlite over the wire protocol so the real driver is exercised
 * on a laptop. That server accepts ONE connection, and the dashboard fires
 * `/reports` and `/projects` together, so the second one dies with ECONNRESET
 * and the page half-loads. Setting `maxConnections` on the socket server looks
 * like the fix and is not: 0.2.7 accepts the option and still fails, measured.
 *
 * This is a variable rather than a hand-edit because the hand-edit was the real
 * hazard. Pinning it meant editing a committed file before a QA run and
 * remembering to revert it after, and a one-connection pool reaching production
 * would serialise every request in the product behind a single socket.
 *
 * Ignored unless it parses to a positive integer, so a typo degrades to the
 * default rather than to a pool of NaN.
 */
const poolMax = Number.parseInt(process.env.DATABASE_POOL_MAX ?? "", 10);

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ...(Number.isInteger(poolMax) && poolMax > 0 ? { max: poolMax } : {}),
});
export const db = drizzle(pool, { schema });

export * from "./schema";
