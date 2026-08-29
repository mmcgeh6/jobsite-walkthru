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
 * TWO NEIGHBOURING BOUNDS WERE CONSIDERED HERE, ONE IS STILL REJECTED AND ONE
 * IS NOW SET. Both were rejected originally on the same argument: they would
 * trade a hang for something worse than a hang, because a failure this runner
 * could not RECOGNISE was terminal, and terminal deletes a 500MB walkthrough
 * that cannot be re-filmed. That argument has since weakened for one of them
 * and not the other, and the difference is worth reading before either is
 * touched again.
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
 *   `keepAlive` WAS REJECTED HERE AND IS NOW SET, and the reversal is recorded
 *   rather than tidied away because two of the three reasons for rejecting it
 *   expired and the third was wrong. It used to say: an unrecognised failure
 *   is terminal and terminal deletes the upload; the motivating event was a
 *   managed failover; and the hole was answered elsewhere anyway. The first
 *   stopped being true when `job-runner.ts` broadened its requeue to ANY
 *   failure under the attempt cap, keeping the video. The second cannot happen
 *   in this deployment: measured against the live instance on 2026-08-29, high
 *   availability is off and there are no read replicas, and nothing re-checks
 *   that, so it is a dated reading rather than a standing fact. The third was
 *   simply false, and
 *   `db-health.ts` says so in its own docblock: it cannot see one poisoned
 *   connection in a pool that still hands out working ones, which is exactly
 *   the case here. It reaps a wedged INSTANCE; nothing reaped a wedged
 *   CONNECTION. See `DB_KEEPALIVE_INITIAL_DELAY_MS` below for what it does and
 *   what it deliberately does not claim.
 *
 * `connectionTimeoutMillis` is unset, and NOT for the reason the keepalive
 * reversal above just dismantled. It bounds waiting for a connection, which
 * includes waiting for a free slot in a pool that is merely busy, so a value
 * low enough to catch an unreachable database also fails ordinary requests
 * under load. What it would have caught is covered: a connect that black-holes
 * is bounded by the kernel's SYN retries, and an instance that cannot make
 * progress is what `db-health.ts` reports to the host.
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
 * A CLIENT-SIDE `query_timeout` WAS BUILT HERE AND REMOVED, and this is the
 * third bound to fail the same way, so the pattern is worth stating once.
 *
 * It is the only knob `pg` exposes that fires when the server is gone, which
 * is the one hole `statement_timeout` structurally cannot cover. It was
 * removed because of what it does to the POOL rather than to the caller. On
 * timeout `pg` rejects the caller but leaves the socket open and `_queryable`
 * true, and the server keeps working. `pg-pool` destroys a released client
 * only when it is handed an error or the client is unqueryable. On a plain
 * `pool.query` drizzle passes the error through and the client is destroyed
 * correctly, but inside a transaction drizzle releases with NO argument, so a
 * client with an abandoned in-flight query and `readyForQuery` still false
 * goes back to the idle pool. The next borrower's query is queued and never
 * submitted; under contention that poison spreads across a pool of ten that
 * serves every request in the product.
 *
 * The margin was the second problem. Its timer starts when this process calls
 * `query`, while the server's starts when the backend begins the statement, so
 * the gap between them is round trip plus event-loop lag rather than server
 * time. A synchronous block longer than the margin fires it on a response
 * already in the socket buffer.
 *
 * Ending that wait properly means destroying the client when the timer fires,
 * which is a change to how transactions release rather than a pool option.
 */

/**
 * How long a checked-out connection may sit quiet before the OS starts asking
 * whether the peer is still there.
 *
 * WHAT IT CLOSES. Both bounds above are enforced by the BACKEND, so neither
 * fires when the backend has silently gone away. Once our query has been sent
 * AND ACKNOWLEDGED, nothing is outstanding for TCP to retransmit, so the socket
 * waits for a reply for ever. That is the whole of this hole: bytes we sent
 * that were never acknowledged are already bounded by TCP retransmission, and a
 * connect that black-holes is already bounded by SYN retries. Neither is this
 * option's business and neither is claimed here.
 *
 * WHAT DETECTION ACTUALLY COSTS, and it is NOT the kernel's 75s x 9. libuv
 * pins the other two knobs whenever keepalive is enabled: v1.51.0
 * `src/unix/tcp.c` sets `TCP_KEEPINTVL` to 1 second ("same as default on
 * Win32") and `TCP_KEEPCNT` to 10 ("10 retries") on every non-Solaris
 * platform, and only `TCP_KEEPIDLE` comes from the delay passed here. Node 22
 * ships that libuv. So detection is this value plus ten seconds, about FORTY
 * SECONDS, and a derivation resting on kernel defaults would be wrong by more
 * than an order of magnitude.
 *
 * WHY 30 SECONDS.
 *
 *   THE FLOOR IS NOT WHAT IT LOOKS LIKE, and the first version of this
 *   paragraph named the wrong thing. It said the floor was the longest
 *   legitimate quiet gap on a checked-out connection, the 15.7ms and 78.2ms
 *   the rejected `idle_in_transaction` bound was weighed against. A live
 *   peer's KERNEL answers probes whatever its backend is doing, so no quiet
 *   gap of any length can trip this, including a statement running the full
 *   thirty seconds under the bound above.
 *
 *   What the floor actually buys is tolerance of a transient blip, and there
 *   is less of it than the numbers suggest. Once probing starts, libuv's
 *   pinned one second and ten retries mean TEN SECONDS of continuous packet
 *   loss ends the connection, where the kernel's own 75s x 9 would have
 *   ridden it out. This delay is what keeps a connection doing ordinary work
 *   out of that train. A false reap is cheap rather than free: the run spends
 *   one attempt, keeps its walkthrough and requeues.
 *
 *   IT IS NOT AN EVENT-LOOP BOUND, unlike the health probe's, and that is why
 *   it needs no headroom over a burst of synchronous PDF rendering. These
 *   timers live in the kernel; a blocked loop cannot make them fire early. It
 *   only delays our observation of a socket that is already gone.
 *
 *   The ceiling is `HEARTBEAT_STALE_AFTER_MS`, 90 seconds. Detection lands
 *   inside it so the run reaches its OWN failure before the watchdog would
 *   call the row ownerless. Say exactly what that covers, because it is per
 *   DETECTION and the failure handling that follows is not free: the requeue
 *   is itself a write, through `withDbRetry`, and a fresh connect against a
 *   black-holed peer is bounded by the kernel's SYN retries rather than by
 *   anything here. So the two can still overlap on a long enough outage, and
 *   the run token is what makes that safe, exactly as it is for the statement
 *   bound's own three-attempt caveat above. 30 + 10 = 40 leaves 50 seconds,
 *   and `database-bounds.test.ts` asserts the relationship against the real
 *   constants rather than restating either literal.
 *
 * WHAT IT DOES NOT DO. It does not reap dead IDLE connections: pg-pool
 * defaults `idleTimeoutMillis` to 10 seconds with `min` 0, so an idle client is
 * destroyed long before a 30 second idle threshold is reached. This matters
 * only for connections that are checked out and waiting.
 *
 * A kill arrives as a socket error carrying `ETIMEDOUT`, not as the bare
 * `Connection terminated unexpectedly` that a clean FIN produces. Neither is a
 * SQLSTATE, so `retryable-run-failure.ts` names neither, and both take the
 * runner's requeue-any-failure branch, which keeps the walkthrough under the
 * attempt cap and discards it AT the cap like any other unnamed failure.
 *
 * A zero here would NOT disable keepalive: Node reads 0 as "leave the idle
 * threshold alone", which is the kernel's two hours. That failure is invisible,
 * which is why this is a constant rather than an environment variable, the same
 * argument the statement bound makes above.
 */
export const DB_KEEPALIVE_INITIAL_DELAY_MS = 30_000;

/**
 * The pool the product runs on, and the only place its configuration exists.
 *
 * A FUNCTION RATHER THAN A LITERAL because the two things below are behaviour
 * rather than options, and behaviour has to be drivable against a real server
 * to be worth anything. The exported `pool` points at `DATABASE_URL`, which no
 * test may open, so a check written against it can only ever re-read the
 * options object back. `db-keepalive.test.ts` builds one of these against a
 * fake Postgres it can kill on demand, and that is the difference between
 * asserting a listener is attached and proving the process survives the event
 * it was attached for.
 *
 * Everything a connection's survival depends on is inside here. A second `new
 * Pool` anywhere else would compile, connect, and quietly carry none of it.
 */
export function createDatabasePool(connectionString: string): pg.Pool {
  const created = new Pool({
    connectionString,
    statement_timeout: STATEMENT_TIMEOUT_MS,
    keepAlive: true,
    keepAliveInitialDelayMillis: DB_KEEPALIVE_INITIAL_DELAY_MS,
    ...(Number.isInteger(poolMax) && poolMax > 0 ? { max: poolMax } : {}),
  });

  created.on("error", reportIdleClientError);
  created.on("acquire", armCheckedOutClient);
  created.on("release", disarmCheckedOutClient);

  return created;
}

/**
 * Re-exported so a consumer can name a checked-out client without taking a
 * direct dependency on the driver. `pg` is this package's dependency, not the
 * api-server's, and a test that reached for it directly would compile here and
 * break the moment the two disagree on a version.
 */
export type DatabasePoolClient = pg.PoolClient;

export const pool = createDatabasePool(process.env.DATABASE_URL);
/**
 * AN IDLE CLIENT DYING MUST NOT TAKE THE PROCESS WITH IT.
 *
 * pg-pool attaches its own listener to every client it hands back to the idle
 * set and re-emits what that client throws as `pool.emit('error', err,
 * client)`. `error` is the one EventEmitter event that THROWS when nothing is
 * listening, so a connection dropped while idle, which is what a database
 * restart or an idle-connection reaper does to every socket at once, takes down
 * a process that is otherwise healthy and serving.
 *
 * Nothing here tries to recover: pg-pool has already removed the client, and
 * the next borrower gets a new one. The listener exists so the removal is the
 * whole story instead of the first half of a crash.
 *
 * Deliberately `console.error` rather than the app's logger. This package is a
 * dependency of the one that owns logging, so importing it would invert that,
 * and a handler that cannot run because of an import cycle is worse than a
 * plain one. It is one line either way, and the process surviving is the point.
 */
function reportIdleClientError(err: Error): void {
  console.error(
    "idle database client errored and was removed from the pool",
    err,
  );
}

/**
 * A CHECKED-OUT CLIENT DYING MUST NOT TAKE THE PROCESS WITH IT EITHER, and the
 * listener above does not cover that. This is the half that makes the keepalive
 * above safe to switch on, and it fixes a crash that was already reachable
 * without it.
 *
 * THE GAP, read in the installed sources rather than inferred. `pg`'s
 * `_handleErrorEvent` sets `_queryable` false, rejects every in-flight query,
 * and then calls `this.emit('error', err)` unconditionally; the clean-FIN path
 * reaches the same emit. `pg-pool` hands a client out with
 * `client.removeListener('error', idleListener)`, so during a checkout the
 * client has NO error listener, and `emit('error')` with none THROWS. Nothing
 * in the api-server handles `uncaughtException`.
 *
 * WHO IS EXPOSED. `pool.query` attaches its own listener for its dispatch, so
 * that path was always safe. `pool.connect()` attaches nothing, and
 * `pool.connect()` is what the query builder uses for every `transaction`. So
 * a socket that dies under a transaction took the whole instance down, with
 * every unrelated in-flight request, and a Postgres restart FINs every
 * connection at once, which is the ordinary way to meet it.
 *
 * WHY THIS WINDOW EXACTLY. `acquire` is emitted BEFORE pg-pool removes its idle
 * listener and `release` AFTER it re-attaches it, so the client is never
 * without a listener and never carries two doing the same job. Attaching once
 * for the client's whole life would double-report every idle death against the
 * handler above.
 *
 * IT SWALLOWS NOTHING, and the ordering is worth stating precisely because an
 * earlier version of this sentence had it backwards. `_errorAllQueries`
 * SCHEDULES the caller's rejection on `process.nextTick` and the emit below
 * runs synchronously after that, so this handler runs BEFORE the caller hears
 * anything. The rejection is already queued and cannot be intercepted from
 * here; the caller still sees the failure and still decides what it means.
 *
 * AND IT IS THE ONLY RECORD OF WHAT ACTUALLY HAPPENED, on the population this
 * exists for. The query builder rolls back inside its own catch, and on a dead
 * connection that rollback rejects first, so its error REPLACES the socket's:
 * the runner reports, and Sentry groups, a failed `rollback` with no trace of
 * `ECONNRESET` anywhere in the cause chain. `db-keepalive.test.ts` pins that.
 * Without the line below, a wedge would leave nothing at all saying why.
 *
 * `console.error` for the same reason as the handler above: this package is a
 * dependency of the one that owns logging.
 */
function reportCheckedOutClientError(err: Error): void {
  console.error("checked-out database client errored", err);
}

function armCheckedOutClient(client: pg.PoolClient): void {
  client.on("error", reportCheckedOutClientError);
}

function disarmCheckedOutClient(
  _err: Error | undefined,
  client: pg.PoolClient,
) {
  client.removeListener("error", reportCheckedOutClientError);
}

export const db = drizzle(pool, { schema });

export * from "./schema";
