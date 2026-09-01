import { sql } from "drizzle-orm";

/**
 * THE DATABASE CLOCK, AS A VALUE SAFE TO WRITE INTO A COLUMN IN THIS SCHEMA.
 *
 * Every timestamp column here is `timestamp` without a time zone, thirteen of
 * them, and there is not one `timestamptz` in the schema. A naive column is a
 * wall clock reading and carries no zone, so a convention has to say which zone
 * that reading is in. THE CONVENTION IS UTC, everywhere, in both directions.
 *
 * A bare `now()` is a `timestamptz`. Assigning one to a naive column converts
 * it using the SESSION time zone, so it lands as whatever the wall clock said
 * WHERE THE SESSION THINKS IT IS. Read back as UTC, that value is wrong by the
 * session's offset. `AT TIME ZONE 'UTC'` is what makes it the instant it claims
 * to be, and it is why this constant exists rather than a bare `now()`.
 *
 * The two agree only while the session is UTC, and nothing in a database makes
 * that permanent: it is a server setting, a role setting, or a `PGTZ`, any of
 * which somebody can change without touching this repository. The client is in
 * Houston, so `America/Chicago` is a specific and plausible thing for somebody
 * to set. Measured against production on 2026-08-12 the session was UTC and the
 * two readings agreed to the microsecond, which is exactly the shape of a
 * latent fault: correct today, on a setting nothing here pins.
 *
 * WHAT MADE IT WORTH CLOSING rather than pinning the session. The report's
 * `updated_at` is how the Dropbox sweeper decides a project manager has stopped
 * editing, which is what stops a half corrected report reaching the general
 * contractor. A disagreement between the writing convention and the reading one
 * is silent in BOTH directions: reports delivered mid edit, or never delivered
 * at all, with every clause on both sides still reading as correct.
 *
 * WHY NOT PIN THE SESSION INSTEAD, which was the other candidate and looked
 * smaller. It asserts the coupling rather than removing it, and it does not
 * reach every writer: a column DEFAULT is evaluated in the session of whoever
 * inserts, which includes `drizzle-kit`, a migration, and anybody at a `psql`
 * prompt, none of which run through the application's pool. Writing the value
 * correctly has no such gap, and it leaves nothing for a startup check to
 * assert, because after this there is no session dependency left to violate.
 *
 * SO THERE IS EXACTLY ONE RULE, and `db-time.test.ts` enforces it by reading
 * the source: no bare `now()` is written into a column in this schema, in
 * either package. Use this constant, in a column default and in a `.set()`
 * alike. Passing a JavaScript `Date` is also correct and always was: drizzle's
 * own mapper sends `toISOString()`, which is UTC wall clock, which is this
 * same convention arrived at from the other side.
 *
 * READING one back for arithmetic has its own expression, `epochMs` in
 * `dropbox-sync-sql.ts`, which sends a number rather than a timestamp so that
 * nothing is parsed and no zone survives the trip. Its inner cast is load
 * bearing for the same reason this one is.
 */
export const DB_NOW_NAIVE = sql`(now() AT TIME ZONE 'UTC')`;
