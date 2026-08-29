import { pool } from "@workspace/db";
import { driverError } from "./pg-error";

/**
 * Can THIS INSTANCE serve, and would restarting it help?
 *
 * WHY THIS EXISTS. `render.yaml` points the host's health check at
 * `/api/healthz`, and that route used to answer `{ status: "ok" }` from a
 * literal. A check that cannot fail cannot report anything, so an instance
 * whose pooled connections had stopped answering stayed in service
 * indefinitely and the only recovery was a person noticing and redeploying.
 *
 * THE QUESTION IS "WOULD A RESTART HELP", NOT "IS THE DATABASE UP", and
 * keeping those apart is the whole design rather than a refinement of it.
 * Answering the second one would turn a database outage into a service that
 * restarts every minute for as long as the outage lasted: the restarts fix
 * nothing, and this is a single instance that also runs the job runner, the
 * Dropbox poller and the disk sweeps in process.
 *
 * TWO SIGNALS ANSWER IT, AND NEITHER IS SUFFICIENT ALONE. That is the
 * correction a review forced, and it is worth stating because the first
 * version of this file claimed the first signal was enough:
 *
 *   HOW IT FAILED. A database that refuses answers immediately and would
 *   refuse a fresh process too, so a restart changes nothing: `degraded`. One
 *   that never answers has left this process unable to make progress on
 *   sockets a fresh process would not inherit: `wedged`.
 *
 *   HOW LONG THIS PROCESS HAS BEEN UP. Failure speed is only a PROXY for
 *   "process-local" and it is wrong in one direction that matters: a network
 *   path that drops packets rather than refusing them hangs the connect
 *   itself, which reads as `wedged` while a restart cannot possibly help. So a
 *   process that has only just started and is ALREADY wedged has just been
 *   restarted and it did not work, and asking again would be the loop this
 *   design exists to avoid. `shouldAskForRestart` is where those two meet.
 *
 * WHAT THE PROBE CAN AND CANNOT SEE, stated exactly, because an earlier
 * version of this comment claimed more. `pool.query` borrows from the shared
 * pool, so it queues behind an EXHAUSTED one and reports the wedge. It does
 * NOT see a partly poisoned pool: pg-pool opens a new client whenever it is
 * below `max` with nothing idle, so nine dead connections and one free slot
 * answers `ok`. That is the right threshold rather than a limitation worked
 * around: while the pool can still hand out a working client, every request in
 * the product is still being served, and restarting an instance that is
 * serving is not an improvement.
 *
 * WHAT ANSWERS THE CASE THIS CANNOT SEE, because for a while the pool's own
 * docblock claimed the answer was here and it was not. A single connection
 * whose peer went silent is reaped by the pool's keepalive, not by this probe:
 * this one reaps a wedged INSTANCE and that one reaps a wedged CONNECTION. The
 * two are complementary and neither substitutes for the other.
 *
 * That helps the `abandoned` latch further down, in ONE of its cases rather
 * than generally, and the distinction matters because the general claim was
 * written here first. For the ordinary wedge, a live backend blocked on a
 * statement, keepalive cannot fire at all: the peer's kernel answers every
 * probe, and what ends that query is the pool's own thirty second statement
 * bound raising `57014`. What keepalive ends is the abandoned query on a
 * socket whose peer stopped answering, which is the one case nothing else
 * could reach.
 */

/**
 * Postgres has no connection left to give.
 *
 * Classified as a wedge rather than a refusal even though it arrives fast,
 * which is the one place failure SPEED gives the wrong answer in the other
 * direction: if this process is the one holding the connections, a restart is
 * exactly the fix, and calling it degraded would leave it leaking for ever
 * while the host was told everything was fine.
 */
const TOO_MANY_CONNECTIONS = "53300";

/**
 * How long the probe waits before calling it a wedge.
 *
 * BRACKETED AT BOTH ENDS BY SOMETHING REAL, which is the reason to trust the
 * number. A bound picked between one measurement and one decorative constraint
 * is a midpoint of nothing, and this repository has already paid for one.
 *
 * THE FLOOR IS THE LONGEST BLOCK THIS EVENT LOOP TAKES, because a blocked loop
 * delays the probe's own timer and a bound underneath it fires on a perfectly
 * healthy instance. pdfkit rendering is synchronous CPU work on the loop that
 * serves this route, and `ensure-fresh-pdf.ts` measures one render at 88ms for
 * ten findings and 184ms for twenty-five with photographs. Its cap bounds queue
 * DEPTH rather than block length, so renders serialise: a Dropbox tick walks
 * `SYNC_MAX_ATTEMPTS_PER_TICK` reports and `MAX_CONCURRENT_RENDERS`
 * download-driven renders can queue behind them, so five blocks of 184ms, about
 * 920ms, can arrive as one stretch.
 *
 * THE CEILING IS THE HOST'S OWN PER-REQUEST TIMEOUT, five seconds, documented
 * at https://render.com/docs/health-checks along with the 60 seconds of
 * consecutive failures that trigger a restart. Both are the host's numbers
 * rather than settings in `render.yaml`, so they are cited rather than
 * asserted: nothing in this repository can check them.
 *
 * WHAT A SHORTER HOST TIMEOUT WOULD AND WOULD NOT BREAK, since that citation
 * cannot be enforced. It would not invert the design. The `degraded` arm
 * answers in milliseconds, because a refusal IS the fast case, so the host
 * reads that 200 whatever its own timeout is. Only the wedge arm can be cut
 * short, and a host that stops waiting scores it a failure, which is the
 * answer that arm was going to give.
 *
 * Three seconds is a little over three times the floor and a little under two
 * thirds of the ceiling, leaving about 2.1 seconds over the worst burst those
 * caps allow.
 *
 * THE PER-PROBE MARGIN IS STILL THE WEAKER OF THE TWO THINGS STOPPING A FALSE
 * RESTART, and saying so is the point rather than hedging: what actually
 * carries it is that the host restarts only after 60 SECONDS of CONSECUTIVE
 * failures, so a single probe landing inside a render burst costs nothing, and
 * a false restart needs the loop blocked for essentially a minute unbroken.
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
 * costs nothing against a 60 second restart window.
 */
export const HEALTH_CACHE_MS = 1_000;

/**
 * How long a process must have been up before its wedge is worth a restart.
 *
 * A FRESH PROCESS THAT IS ALREADY WEDGED HAS JUST BEEN RESTARTED AND IT DID
 * NOT HELP, and that is the only evidence available in process for telling a
 * process-local wedge from an environment that will wedge every process
 * equally. Nothing survives a restart to record one, so uptime is the signal.
 *
 * Five minutes because it has to comfortably exceed one restart cycle, or the
 * guard would not still be in effect when the fresh process is probed, and
 * because it is what bounds the damage: during a network partition to the
 * database this turns "restart every minute for the whole outage" into at most
 * one restart per five, on a service whose work is stalled either way.
 */
export const RESTART_GRACE_MS = 5 * 60_000;

/**
 * `ok` serves; `degraded` cannot reach the database and a restart would not
 * change that; `wedged` cannot make progress and a fresh process would.
 *
 * Named for the DECISION rather than the mechanism, deliberately. The first
 * version called these `refused` and `no-answer`, which named how the probe
 * found out and left every reader to re-derive what to do about it, and it put
 * `53300` in the wrong bucket for exactly that reason.
 */
export type DatabaseHealth = "ok" | "degraded" | "wedged";

export interface DatabaseProbeDeps {
  /** Runs the cheapest statement that proves the pool can serve one. */
  query: () => Promise<unknown>;
  timeoutMs: number;
}

export const realProbeDeps: DatabaseProbeDeps = {
  query: () => pool.query("select 1"),
  timeoutMs: HEALTH_PROBE_TIMEOUT_MS,
};

export interface ProbeAttempt {
  health: Promise<DatabaseHealth>;
  /**
   * The query, with its outcome already consumed so it can never reject at a
   * caller. Present so the caller can tell whether a query it abandoned is
   * still outstanding.
   */
  settled: Promise<void>;
}

/**
 * One probe, without the cache, the single flight, or the abandonment guard.
 *
 * A NOTE ON THE REJECTION HANDLING, because an earlier version of this comment
 * called it load-bearing and a review DISPROVED that by building the mutant and
 * counting the events. `Promise.race` subscribes to every input it is given, so
 * a query promise passed into the race is already handled and moving the
 * `then` after the race raises no unhandled rejection either. What the explicit
 * handler is actually for is mapping the rejection to a VALUE, which is
 * ordinary, and the `settled` promise below is what makes the outcome readable
 * after the race has been lost. The claim is corrected rather than deleted so
 * the next reader does not re-derive the wrong reason for the right shape.
 */
export function probeDatabaseOnce(deps: DatabaseProbeDeps): ProbeAttempt {
  const query = deps.query();
  const answered: Promise<DatabaseHealth> = query.then(
    () => "ok",
    (err: unknown) =>
      driverError(err, (code) => code === TOO_MANY_CONNECTIONS) !== null
        ? "wedged"
        : "degraded",
  );

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<DatabaseHealth>((resolve) => {
    timer = setTimeout(() => resolve("wedged"), deps.timeoutMs);
  });

  const health = Promise.race([answered, timedOut]).finally(() => {
    // Without this the process holds a live timer for the full bound after
    // every fast answer, which keeps the event loop alive and makes a clean
    // shutdown wait for a probe that already finished.
    if (timer !== undefined) clearTimeout(timer);
  });

  return { health, settled: answered.then(() => undefined) };
}

interface CacheEntry {
  at: number;
  value: DatabaseHealth;
}

let cached: CacheEntry | undefined;
let inFlight: Promise<DatabaseHealth> | undefined;
/**
 * A query this module gave up waiting for and cannot cancel.
 *
 * WITHOUT THIS THE CHECK CAUSES THE FAILURE IT DETECTS, which is the sharpest
 * thing a review found here. `pg` offers no way to cancel an outstanding query,
 * so an abandoned probe keeps its slot in the pool's pending queue. At one
 * probe per bound plus cache, a wedge would start a fresh one every four
 * seconds, and ten of those occupy every client in a pool of ten: the health
 * check would exhaust the pool it exists to watch, and would do it to a pool
 * that was only partly degraded.
 *
 * While one is outstanding the answer is already known and no new query is
 * issued. So a wedge costs exactly ONE abandoned query, not one per probe.
 */
let abandoned: Promise<void> | undefined;
/**
 * Which reset generation a probe belongs to.
 *
 * `resetDatabaseHealthCache` cannot cancel the probe it invalidates, so without
 * this the outstanding chain still runs its `then` and writes a PRE-RESET
 * answer into the cache stamped with the CURRENT time, and its `finally` clears
 * an `inFlight` belonging to a probe that started after it. Nothing in
 * production calls reset, so this is contamination between tests rather than a
 * live bug, and it is exactly the kind that makes one test's failure appear in
 * another.
 */
let generation = 0;

/**
 * A monotonic clock, in milliseconds.
 *
 * `Date.now()` moves backwards when the wall clock is corrected, which makes
 * the cache age negative and serves a stale answer for the length of the step:
 * a stale `ok` hides a real wedge, and a stale wedge asks for a restart the
 * database no longer needs.
 */
const monotonicNow = () => performance.now();

/**
 * The cached, single-flight probe the route uses.
 *
 * SINGLE FLIGHT IS SEPARATE FROM THE CACHE AND BOTH ARE NEEDED. The cache
 * bounds probes across TIME; without single flight, a burst arriving inside one
 * probe's own window each starts another, because no result exists to cache
 * yet. That window is at its widest in exactly the case this route exists for:
 * a wedge, where the probe takes the full bound and requests pile up behind a
 * pool that is already struggling.
 */
export async function probeDatabase(
  deps: DatabaseProbeDeps = realProbeDeps,
  now: () => number = monotonicNow,
): Promise<DatabaseHealth> {
  const at = now();
  if (
    cached !== undefined &&
    at - cached.at >= 0 &&
    at - cached.at < HEALTH_CACHE_MS
  ) {
    return cached.value;
  }
  if (inFlight !== undefined) return inFlight;
  // A query we already gave up on is still holding a slot in the pool. The
  // answer cannot have changed while it is outstanding, and issuing another is
  // what would turn this check into the outage.
  if (abandoned !== undefined) return "wedged";

  const mine = generation;
  const attempt = probeDatabaseOnce(deps);

  inFlight = attempt.health
    .then((value) => {
      if (generation === mine) cached = { at: now(), value };
      return value;
    })
    .finally(() => {
      if (generation === mine) inFlight = undefined;
    });

  const settled = attempt.settled;
  void inFlight.then((value) => {
    if (value !== "wedged") return;
    // Generation-guarded like the two writes above, and for the same reason one
    // branch further on: this handler runs when the race resolves, which can be
    // AFTER a reset, and an unguarded write then re-arms `abandoned` behind it.
    // The next call would answer `wedged` off that flag without probing at all.
    if (generation !== mine) return;
    abandoned = settled;
    void settled.finally(() => {
      if (abandoned === settled) abandoned = undefined;
    });
  });

  return inFlight;
}

/**
 * Does this answer justify asking the host to restart this instance?
 *
 * Pure, and separate from the probe, because it is the decision rather than the
 * measurement: it is the one place the two signals meet, and it is worth being
 * drivable without a database or an Express app.
 */
export function shouldAskForRestart(
  health: DatabaseHealth,
  uptimeMs: number,
): boolean {
  return health === "wedged" && uptimeMs >= RESTART_GRACE_MS;
}

/** Drops the cached answer. For tests, which must not inherit each other's. */
export function resetDatabaseHealthCache(): void {
  generation += 1;
  cached = undefined;
  inFlight = undefined;
  abandoned = undefined;
}
