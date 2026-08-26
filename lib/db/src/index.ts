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
 * How long ANY single statement may run before Postgres aborts it.
 *
 * WHY THIS EXISTS. Without it a blocked statement holds its pool connection
 * for ever, and this pool serves every request on the instance. The report
 * runner's concurrency is one, so one wedged statement inside a run holds the
 * whole generation queue indefinitely and no watchdog can see it: a process
 * waiting on a query is perfectly able to write its own heartbeat, so the row
 * stays fresh and nothing reclaims it.
 *
 * WHY 30 SECONDS, derived rather than picked. Three independent readings agree
 * on the same order of magnitude, which is the argument for it:
 *
 *   The measured ceiling. The heaviest single statement the product issues is
 *   the orphan sweep's candidate keep set, one DISTINCT scan of
 *   `finding_frame_candidates`, the largest table. Against real production
 *   data it executes in 3.31ms, and the findings half of the same keep set in
 *   0.63ms. Measured per statement rather than over the sweep, deliberately:
 *   the keep set is four separate statements issued one after another, and
 *   this bound applies to each alone. Stated as the heaviest MEASURED rather
 *   than the heaviest possible: the list endpoints are unpaginated and are
 *   what will actually grow, at 0.25ms today, and this bound is not a
 *   substitute for paginating them.
 *
 *   The liveness window the product already defends. `HEARTBEAT_STALE_AFTER_MS`
 *   is 90 seconds, six missed beats, after which a running row is treated as
 *   ownerless and reclaimed. A statement that outlives that window has, by this
 *   system's own definition, stopped reporting in. At a third of it no single
 *   legitimate statement can spend more than two of those six misses. That
 *   relationship is asserted by
 *   `artifacts/api-server/src/lib/database-bounds.test.ts` rather than left to
 *   this comment, and it lives over there because the two constants cannot
 *   import each other: this package is a dependency of the one holding the
 *   heartbeat, so that is the only direction the check can run.
 *
 *   Be exact about what that relationship covers, because it is per STATEMENT
 *   and the runner does not always issue one. `withDbRetry` chains three
 *   attempts with backoff, so a write that hits this bound on every attempt
 *   takes 3 x 30s plus 750ms of sleeps and outlives the 90 second window on
 *   its own. The outcome there is already safe rather than lucky: the row
 *   stays `running`, the watchdog reclaims it, and the reclaim keeps the
 *   video. It is written down so the derivation is not read as a promise it
 *   does not make.
 *
 *   The other per-operation bound in the pipeline. `FFMPEG_TIMEOUT_MS` is also
 *   30 seconds and answers the same question about a subprocess.
 *
 * IT IS SERVER SIDE. `pg` puts it in the STARTUP packet (`getStartupConf`), so
 * Postgres enforces it for the whole life of every connection this pool opens.
 * That travelling in the startup packet is worth knowing before `DATABASE_URL`
 * is ever repointed: a connection pooler in front of Postgres has to be
 * configured to accept `statement_timeout` as a startup parameter, and one
 * that does not will refuse every connection at handshake rather than ignore
 * it. Today the URL is the database directly, so this is a note for that
 * change and not a live concern.
 * Note that `pg` tests it for truthiness before sending, so a zero or a NaN is
 * silently not transmitted and the server keeps its own default of no limit.
 * That is why this is a constant rather than an environment variable: a bound
 * the deployment can unset would fail open and say nothing.
 *
 * A statement aborted this way raises SQLSTATE `57014` and leaves the session
 * ALIVE, so the error arrives on the query that was running and the connection
 * is reusable. That is what makes it classifiable, and
 * `retryable-run-failure.ts` is what turns it into a requeue that keeps the
 * project manager's upload instead of a terminal failure that deletes it.
 *
 * TWO NEIGHBOURING BOUNDS WERE CONSIDERED AND DELIBERATELY REJECTED, both
 * because they would trade a hang for something worse than a hang. A failure
 * this runner cannot RECOGNISE is treated as terminal, and terminal deletes a
 * 500MB walkthrough that cannot be re-filmed, with no retry control anywhere
 * in the product.
 *
 *   `idle_in_transaction_session_timeout` bounds the gap between two
 *   statements of one transaction. Three routes in `reports.ts` do filesystem
 *   and image work in that gap while holding row locks: turning a screenshot,
 *   restoring the original, and adopting a chosen frame. Measured, that work
 *   is 15.7ms for a 1080p walkthrough frame and 78.2ms for a 12MP phone photo,
 *   so there is nothing here for a 30 second bound to catch. Against that
 *   absent benefit, Postgres TERMINATES the session when it fires, so the next
 *   statement fails on a dead connection rather than with a SQLSTATE, and see
 *   below for what that error looks like.
 *
 *   `keepAlive` would turn a peer that died mid-query, a managed-database
 *   failover being the realistic case, into an error instead of a wait. That
 *   is a real hole and it stays open: both timers above are enforced by the
 *   BACKEND, so neither fires when the backend is gone, and the socket waits
 *   for a reply nobody will send. It is not closed here because of what `pg`
 *   raises on that path: `client.js` produces a bare
 *   `Error("Connection terminated unexpectedly")` carrying NO code of any
 *   kind. So a failover would become an unrecognised failure, which is
 *   terminal, which deletes the upload. Today it hangs instead and the upload
 *   survives. Closing that properly means making the terminal path keep the
 *   video rather than making the connection fail faster, and that is a
 *   separate change to a behaviour this file does not own.
 *
 * `connectionTimeoutMillis` is unset for exactly the same reason: pg-pool
 * raises a bare `Error` with no code there too.
 *
 * WHAT VERIFIES THIS IS PRODUCTION, NOT A LOCAL GATE, and that is a
 * measurement rather than an excuse. PGlite over its socket server accepts
 * these startup parameters and then ignores them: connected through the real
 * `pg` driver with both set, `current_setting` reads back `0` for each. A gate
 * built on PGlite would therefore report the bound absent on code that is
 * correct, which is a false instrument rather than a check. Read the live
 * value off the running service instead, from `pg_settings` on the app's own
 * backends.
 */
export const STATEMENT_TIMEOUT_MS = 30_000;

/**
 * The client-side companion, and the ONLY thing here that fires when the
 * server is not there to fire anything.
 *
 * `statement_timeout` is enforced by the backend, so a failover or a restart
 * with queries in flight bounds nothing: every socket has sent a query and
 * will never receive a byte back, no timer is running anywhere, and the pool
 * is consumed. `query_timeout` is a timer in this process, so it ends that
 * wait regardless of what the far end is doing.
 *
 * IT IS SET ABOVE THE SERVER BOUND, deliberately, and the order is the whole
 * design. When the server is alive it answers first with SQLSTATE `57014`,
 * which the runner recognises and turns into a requeue that keeps the
 * walkthrough. This only wins the race when no answer is coming at all, which
 * is exactly the case it exists for. Setting it below would make the
 * unrecognisable error the common one.
 *
 * IT WAS NOT SAFE TO ADD UNTIL NOW. `pg` raises a bare `Error("Query read
 * timeout")` with no code, so the runner cannot name it, and an unnamed
 * failure was terminal AND discarded the walkthrough. It became safe when
 * terminal stopped meaning discarded: see the branch in `job-runner.ts` that
 * now keeps the video whatever went wrong. Adding this first would have traded
 * an indefinite hang for deleted client media, which is the trade this file
 * refused twice already.
 */
export const QUERY_TIMEOUT_MS = STATEMENT_TIMEOUT_MS + 5_000;

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  statement_timeout: STATEMENT_TIMEOUT_MS,
  query_timeout: QUERY_TIMEOUT_MS,
  ...(Number.isInteger(poolMax) && poolMax > 0 ? { max: poolMax } : {}),
});
export const db = drizzle(pool, { schema });

export * from "./schema";
