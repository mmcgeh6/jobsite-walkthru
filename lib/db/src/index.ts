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
 *   The measured ceiling. The heaviest single statement the product issues is
 *   the orphan sweep's candidate keep set, one DISTINCT scan of
 *   `finding_frame_candidates`, which is the largest table. Against real
 *   production data it executes in 3.31ms, and the findings half of the same
 *   keep set in 0.63ms. Measured per statement rather than over the sweep,
 *   deliberately: the keep set is built from four separate statements issued
 *   one after another, and this bound applies to each of them alone, so the
 *   sweep's total is the wrong figure to compare against. Roughly nine
 *   thousand times the ceiling means this is not a bound on slow work.
 *   Reaching it means stopped, not slow. Stated as the heaviest MEASURED
 *   statement rather than the heaviest possible one: the list endpoints are
 *   unpaginated and grow with the data, and they were measured too, at 0.25ms
 *   today, but they are the ones that will move. This bound is not a
 *   substitute for paginating them, and it is not what will fail first if they
 *   are left alone.
 *
 *   The liveness window the product already defends. `HEARTBEAT_STALE_AFTER_MS`
 *   is 90 seconds, six missed beats, after which a running row is treated as
 *   ownerless and reclaimed. A statement that outlives that window has, by this
 *   system's own definition, stopped reporting in. At a third of it no single
 *   legitimate statement can spend more than two of the six misses that
 *   allowance exists for. That relationship is asserted by
 *   `artifacts/api-server/src/lib/database-bounds.test.ts` rather than left to
 *   this comment, and it lives over there because the two constants cannot
 *   import each other: this package is a dependency of the one holding the
 *   heartbeat, so this is the only direction the check can run.
 *
 *   The other per-operation bound in the pipeline. `FFMPEG_TIMEOUT_MS` is also
 *   30 seconds, and it answers the same question about a subprocess that this
 *   answers about a statement.
 *
 * IDLE IN TRANSACTION IS SET TO THE SAME NUMBER, and the reason it is safe is
 * NOT that transactions here do database work only. An earlier version of this
 * comment said exactly that, and it was false. Three routes in `reports.ts`
 * open a transaction and then do filesystem and image work BETWEEN two
 * statements, while holding `FOR UPDATE` on the report and the finding row:
 * turning a screenshot, restoring the original and adopting a chosen frame
 * each read a file, re-encode it through sharp, and write it before the second
 * statement lands.
 *
 * What makes the bound safe is the SIZE of that gap, measured rather than
 * assumed. The re-encode is 15.7ms for a 1080p walkthrough frame and 78.2ms
 * for a 12MP phone photo, so the widest honest gap in the product sits about
 * three hundred and eighty times under this bound. The pipeline's own
 * transaction really does open only after Gemini and ffmpeg have finished, and
 * the PDF render is deliberately outside one, so neither is close either.
 *
 * The rule for a new transaction is therefore about DURATION, not about
 * whether IO appears at all: anything that can take tens of seconds between
 * two statements, an upload, a subprocess, a call to a third party, has to
 * move outside the transaction rather than rely on this number being raised.
 * Holding a row lock across work that slow is a problem on its own merits,
 * which is why the three above are worth moving out even though they clear
 * this bound comfortably today.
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
 * BOTH BOUNDS ARE ENFORCED BY THE BACKEND, which is their strength and also
 * their one weakness: they bound nothing when the backend is not there to
 * enforce them. If the managed database fails over or restarts with queries in
 * flight, every socket in this pool has sent a query and will never receive a
 * byte back. No statement timer is running anywhere, because the process that
 * would have run it is gone. Nothing on this side rejects those promises, all
 * ten connections are consumed at once, and the process is wedged in exactly
 * the state this change exists to prevent. `keepAlive` is what closes that:
 * TCP probes turn a dead peer into a socket error in tens of seconds rather
 * than never, and the initial delay is well under the statement bound so the
 * probes begin long before anything else here would notice.
 *
 * `connectionTimeoutMillis` is still deliberately NOT set. Waiting for a free
 * connection is the last way this pool can block, and bounding it looks like
 * the matching half of this change. The reason not to is the error it raises:
 * pg-pool produces a bare `Error` on that path carrying a third party's
 * English sentence and no code of any kind, so the runner could only recognise
 * it by matching that sentence, and a failure it cannot recognise is treated
 * as terminal, which deletes the walkthrough the project manager uploaded.
 * Everything above ends a connection's hold with something machine-readable
 * instead, either a SQLSTATE from the server or a Node error code from the
 * socket.
 *
 * Be precise about what that buys, because an earlier version of this comment
 * overstated it: the wait for a connection is bounded only TRANSITIVELY, and a
 * transaction holds its connection across several statements, so the ceiling
 * on one hold is a multiple of the statement bound rather than the statement
 * bound itself.
 */
export const STATEMENT_TIMEOUT_MS = 30_000;
/**
 * DERIVED, not restated. The comment above says these are the same number, and
 * a second literal is how that sentence quietly stops being true.
 * `database-bounds.test.ts` asserts the equality as well, so undoing this
 * derivation is a decision somebody makes rather than one that happens.
 */
export const IDLE_IN_TRANSACTION_TIMEOUT_MS = STATEMENT_TIMEOUT_MS;

/**
 * How long a connection may sit silent before TCP starts probing the peer.
 * Well under `STATEMENT_TIMEOUT_MS` on purpose: the probes exist to catch the
 * case where no server-side timer is running at all, so they have to start
 * before the bound that is not going to fire.
 */
export const KEEPALIVE_INITIAL_DELAY_MS = 10_000;

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  statement_timeout: STATEMENT_TIMEOUT_MS,
  idle_in_transaction_session_timeout: IDLE_IN_TRANSACTION_TIMEOUT_MS,
  keepAlive: true,
  keepAliveInitialDelayMillis: KEEPALIVE_INITIAL_DELAY_MS,
  ...(Number.isInteger(poolMax) && poolMax > 0 ? { max: poolMax } : {}),
});
export const db = drizzle(pool, { schema });

export * from "./schema";
