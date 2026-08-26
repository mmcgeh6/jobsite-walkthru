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

/**
 * How long ANY single statement may run before Postgres aborts it, and how
 * long a transaction may sit idle before Postgres closes its session.
 *
 * WHY THIS EXISTS. Without it a blocked statement holds its pool connection
 * for ever, and this pool serves every request on the instance. The report
 * runner's concurrency is one, so one wedged statement inside a run holds the
 * whole generation queue indefinitely and no watchdog can see it: a process
 * waiting on a query is perfectly able to write its own heartbeat, so the row
 * stays fresh and nothing reclaims it. `job-runner.ts` documents that hazard
 * twice and works around it rather than fixing it; this is the fix.
 *
 * WHY 30 SECONDS, derived rather than picked. Three independent readings agree
 * on the same order of magnitude, which is the argument for it:
 *
 *   The measured ceiling. The heaviest statement the product issues is the
 *   orphan sweep's keep set, three sequential scans of the two largest tables
 *   unioned together. Against real production data it executes in 2.84ms. This
 *   bound is roughly ten thousand times that, so it is not a bound on slow
 *   work; reaching it means stopped, not slow.
 *
 *   The liveness window the product already defends. `HEARTBEAT_STALE_AFTER_MS`
 *   is 90 seconds, six missed beats, after which a running row is treated as
 *   ownerless and reclaimed. A statement that outlives that window has, by this
 *   system's own definition, stopped reporting in. At a third of it no single
 *   legitimate statement can spend more than two of the six misses that
 *   allowance exists for. That relationship is asserted by a test rather than
 *   left to this comment, because the two constants cannot import each other:
 *   this package is a dependency of the one holding the heartbeat.
 *
 *   The other per-operation bound in the pipeline. `FFMPEG_TIMEOUT_MS` is also
 *   30 seconds, and it answers the same question about a subprocess that this
 *   answers about a statement.
 *
 * IDLE IN TRANSACTION IS SET TO THE SAME NUMBER, and it is safe here for a
 * reason that has to be re-checked rather than assumed: every transaction in
 * this product does database work only. The report pipeline opens its
 * transaction after Gemini and ffmpeg have both finished and says so in its own
 * comment, and the PDF render is deliberately outside one. The gaps between
 * statements are plain JavaScript, microseconds wide. Awaiting a subprocess or
 * an upload inside a transaction would make this bound abort honest work, so a
 * new transaction that does IO has to change this number or not be written.
 *
 * BOTH ARE SERVER SIDE. `pg` puts them in the STARTUP packet, so Postgres
 * enforces them for the whole life of every connection this pool opens; they
 * are not a client-side timer that leaves the server still working. Note that
 * `pg` tests them for truthiness before sending, so a zero or a NaN is silently
 * not transmitted and the server keeps its own default of no limit. That is
 * why these are constants rather than environment variables: a bound the
 * deployment can unset is a bound that will be unset, and it would fail open
 * and silently.
 *
 * WHAT IS DELIBERATELY NOT SET IS `connectionTimeoutMillis`. Waiting for a free
 * connection is the other way this pool can block, and bounding it looks like
 * the matching half of this change. It is not, for a reason worth keeping: the
 * error pg-pool raises on that path is a bare `Error` carrying a third party's
 * English sentence and no SQLSTATE, so the runner could only recognise it by
 * matching that sentence, and a failure it cannot recognise is treated as
 * terminal, which deletes the walkthrough the project manager uploaded. With
 * the two bounds above in place no connection can be held indefinitely, so the
 * wait for one is bounded through them instead. Trading an unrecognisable
 * terminal failure for a wait that is already bounded is not a trade worth
 * making.
 */
export const STATEMENT_TIMEOUT_MS = 30_000;
export const IDLE_IN_TRANSACTION_TIMEOUT_MS = 30_000;

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  statement_timeout: STATEMENT_TIMEOUT_MS,
  idle_in_transaction_session_timeout: IDLE_IN_TRANSACTION_TIMEOUT_MS,
  ...(Number.isInteger(poolMax) && poolMax > 0 ? { max: poolMax } : {}),
});
export const db = drizzle(pool, { schema });

export * from "./schema";
