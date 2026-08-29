import { pool } from "@workspace/db";

/**
 * Can THIS INSTANCE reach the database, and would restarting it help?
 *
 * WHY THIS EXISTS. `render.yaml` points the host's health check at
 * `/api/healthz`, and that route used to answer `{ status: "ok" }` from a
 * literal. A check that cannot fail cannot report anything, so an instance
 * whose pooled connections had stopped answering stayed in service
 * indefinitely and the only recovery was a person noticing and redeploying.
 * The host restarts an instance after 60 seconds of consecutive failures,
 * which is a recovery this product could already have had and did not.
 *
 * THE QUESTION IS "WOULD A RESTART HELP", NOT "IS THE DATABASE UP", and
 * keeping those apart is the whole design rather than a refinement of it.
 * Answering the second one would make a database outage into a service that
 * restarts every minute for as long as the outage lasts, which is worse than
 * the wedge this replaces: the restarts fix nothing, they interrupt whatever
 * report is running, and they do it for hours.
 *
 * So the two failures are told apart by HOW they fail, which is the one signal
 * that actually separates them:
 *
 *   A database that REFUSES answers immediately, with an error. Every instance
 *   would get the same answer and a fresh process would too, so a restart
 *   changes nothing. Reported as degraded, and deliberately NOT as unhealthy.
 *
 *   A database that NEVER ANSWERS leaves this process unable to make progress
 *   with sockets a fresh process would not inherit. That is the wedge, and a
 *   restart is exactly the fix. Reported as unhealthy.
 *
 * A third case falls out of the same test and is the one most likely to
 * actually occur: a pool with every connection checked out and none of them
 * returning. `pool.query` then queues and never settles, which is
 * indistinguishable from a silent peer here and wants the identical answer.
 * That is why the probe goes through the SHARED pool rather than opening a
 * connection of its own. A probe on its own connection would answer `ok` while
 * every request in the product was queued behind an exhausted pool, which is a
 * false instrument rather than a check.
 */

/**
 * How long the probe waits before calling it a wedge.
 *
 * BRACKETED AT BOTH ENDS BY SOMETHING REAL, which is the whole reason to trust
 * the number. A bound picked between one measurement and one decorative
 * constraint is a midpoint of nothing, and this repository has already paid for
 * one of those.
 *
 * THE FLOOR IS THE LONGEST BLOCK THIS EVENT LOOP ACTUALLY TAKES, because a
 * blocked loop delays the probe's own timer and a bound underneath it fires on
 * a perfectly healthy instance. pdfkit rendering is synchronous CPU work on the
 * loop that serves this route, and `ensure-fresh-pdf.ts` measures one render at
 * 88ms for ten findings and 184ms for twenty-five with photographs. Its cap
 * bounds queue DEPTH rather than block length, so renders serialise instead of
 * interleaving: a Dropbox tick walks `SYNC_MAX_ATTEMPTS_PER_TICK` reports and
 * `MAX_CONCURRENT_RENDERS` download-driven renders can queue behind them, so
 * five blocks of 184ms, about 920ms, can arrive as one stretch.
 *
 * THE CEILING IS THE HOST'S OWN PER-REQUEST TIMEOUT, five seconds. Past that
 * the host stops waiting and scores the probe a failure itself, which throws
 * away the distinction this module exists to draw: a refusal answered 200
 * would never be read, and every database outage would become the restart loop
 * the whole design is built to avoid.
 *
 * Three seconds is a little over three times the floor and a little under two
 * thirds of the ceiling.
 *
 * THE MARGIN IS NOT THE ONLY THING STOPPING A FALSE RESTART, and it is the
 * weaker of the two. The host restarts only after 60 SECONDS of CONSECUTIVE
 * failures, so one probe landing inside a render burst costs nothing at all. A
 * false restart needs the loop blocked for essentially a minute without pause,
 * which is some sixty-five times the worst burst measured here.
 *
 * It is NOT a second statement bound. The pool already aborts any statement at
 * 30 seconds server-side, and `select 1` measured at 0.25ms is not a statement
 * that can legitimately approach either number.
 */
export const HEALTH_PROBE_TIMEOUT_MS = 3_000;

/**
 * How long an answer is reused.
 *
 * This route is PUBLIC and unauthenticated, so a query per request is an
 * amplifier: the pool holds ten connections and serves every request in the
 * product, and anyone who can reach the service could occupy them with health
 * checks. One probe per second regardless of request volume closes that, and it
 * costs nothing that matters against a 60 second restart window.
 *
 * The staleness it buys is bounded and one-directional in the safe sense: an
 * `ok` cached at most a second before the pool wedges delays the first failure
 * by under a second, against a host that needs 60 seconds of them.
 */
export const HEALTH_CACHE_MS = 1_000;

/**
 * `ok` answers; `refused` failed fast; `no-answer` did not come back in time.
 *
 * Three values rather than a boolean because the caller's decision is not
 * binary: `refused` and `no-answer` are both unhealthy in the ordinary sense
 * and only one of them is a reason to restart.
 */
export type DatabaseHealth = "ok" | "refused" | "no-answer";

export interface DatabaseProbeDeps {
  /** Runs the cheapest statement that proves the pool can serve one. */
  query: () => Promise<unknown>;
  timeoutMs: number;
}

export const realProbeDeps: DatabaseProbeDeps = {
  query: () => pool.query("select 1"),
  timeoutMs: HEALTH_PROBE_TIMEOUT_MS,
};

/**
 * One probe, without the cache. Exported for the tests and for the cached
 * wrapper below.
 *
 * THE REJECTION HANDLER IS ATTACHED BEFORE THE RACE, NOT AFTER IT, and that
 * ordering is load-bearing rather than stylistic. When the timer wins, the
 * query is still outstanding and will settle later; a rejection reaching a
 * promise nobody is watching is an unhandled rejection, and this process exits
 * on those. Attaching `then(onOk, onError)` first means the outcome always has
 * a reader, whoever won the race.
 *
 * A query that never settles keeps its slot in the pool's pending queue, and
 * that is accepted rather than overlooked: the cache above bounds this to
 * roughly one per second, and the host restarts the instance after 60 of them.
 * Nothing here tries to cancel it, because `pg` offers no way to and inventing
 * one is how a client with an abandoned statement gets handed back to the pool.
 */
export async function probeDatabaseOnce(
  deps: DatabaseProbeDeps = realProbeDeps,
): Promise<DatabaseHealth> {
  const answered: Promise<DatabaseHealth> = deps.query().then(
    () => "ok",
    () => "refused",
  );

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<DatabaseHealth>((resolve) => {
    timer = setTimeout(() => resolve("no-answer"), deps.timeoutMs);
  });

  try {
    return await Promise.race([answered, timedOut]);
  } finally {
    // Without this the process holds a live timer for the full bound after
    // every fast answer, which keeps the event loop alive and makes a clean
    // shutdown wait for a probe that already finished.
    if (timer !== undefined) clearTimeout(timer);
  }
}

interface CacheEntry {
  at: number;
  value: DatabaseHealth;
}

let cached: CacheEntry | undefined;
let inFlight: Promise<DatabaseHealth> | undefined;

/**
 * The cached, single-flight probe the route uses.
 *
 * SINGLE FLIGHT IS SEPARATE FROM THE CACHE AND BOTH ARE NEEDED. The cache
 * bounds probes across TIME; without single flight, a burst arriving inside one
 * probe's own window each starts another, because no result exists to cache
 * yet. That is precisely the wedge case, where the probe takes the full three
 * seconds and every request in that window would otherwise queue its own.
 */
export async function probeDatabase(
  deps: DatabaseProbeDeps = realProbeDeps,
  now: () => number = Date.now,
): Promise<DatabaseHealth> {
  const at = now();
  if (cached !== undefined && at - cached.at < HEALTH_CACHE_MS) {
    return cached.value;
  }
  if (inFlight !== undefined) return inFlight;

  inFlight = probeDatabaseOnce(deps)
    .then((value) => {
      cached = { at: now(), value };
      return value;
    })
    .finally(() => {
      inFlight = undefined;
    });

  return inFlight;
}

/** Drops the cached answer. For tests, which must not inherit each other's. */
export function resetDatabaseHealthCache(): void {
  cached = undefined;
  inFlight = undefined;
}
