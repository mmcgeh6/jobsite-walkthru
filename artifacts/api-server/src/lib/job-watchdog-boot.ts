import {
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_STALE_AFTER_MS,
  reconcileInterruptedJobs,
  kickJobRunner,
} from "./job-runner";
import { logger } from "./logger";
import { captureJobError } from "./observability";

/**
 * How often the watchdog asks whether any running job has been abandoned.
 *
 * Derived rather than chosen, like the staleness window itself. A pass costs
 * two indexed queries against a table that holds a handful of unfinished rows,
 * so the only thing a shorter interval buys is noticing sooner and the only
 * thing it costs is those queries. Running at the heartbeat's own period means
 * the delay between a row going stale and being reclaimed is bounded by one
 * beat rather than by a second, unrelated number that would have to be kept in
 * step with the first.
 */
export const WATCHDOG_INTERVAL_MS = HEARTBEAT_INTERVAL_MS;

/**
 * How long one pass may hold the lane before later ticks stop waiting for it.
 *
 * It does NOT cancel anything, and calling it a timeout would still be a lie.
 * The pool does now bound a single statement, at `STATEMENT_TIMEOUT_MS`, but
 * that is not what this constant is about: a pass is several statements, and
 * nothing here cancels the pass or the query it is waiting on. What it bounds
 * is the SUPPRESSION, which is the lane rather than any one query, so the
 * mechanism below is unchanged by the pool's bound rather than obsoleted by
 * it.
 *
 * TWO FAILURES, IN OPPOSITE DIRECTIONS, and two reviewers argued for opposite
 * sides of it. Both are real and neither is the answer on its own:
 *
 *   Hold the lane until the pass settles, and a single hung query stops the
 *   watchdog for the life of the process. A mechanism whose whole job is
 *   noticing that something stopped would itself stop, silently, with nothing
 *   after the first log line.
 *
 *   Release it unconditionally, and a database that is hung rather than slow
 *   collects a new pass every window for ever, each holding connections from a
 *   pool of ten that also serves every request on this instance.
 *
 * So the lane is released AND the replacements are capped. One hung pass never
 * silences the watchdog; a hung database costs at most
 * `WATCHDOG_MAX_CONCURRENT_PASSES` of them and then the skip log takes over,
 * which is the state a person should be reading anyway.
 *
 * Releasing at all is only safe because a reconcile is safe to run twice:
 * every write in it is a compare-and-swap that reads its own match count, so
 * the loser writes nothing and counts nothing, and no pass deletes a file. If
 * either of those changes, this has to change with it.
 *
 * The value is `HEARTBEAT_STALE_AFTER_MS` rather than a number of its own: a
 * pass that has run longer than the window it is deciding on has already
 * decided on facts that expired while it worked, so its conclusions are no
 * more current than a fresh pass's would be.
 */
export const WATCHDOG_PASS_DEADLINE_MS = HEARTBEAT_STALE_AFTER_MS;

/**
 * How many passes may be outstanding at once before ticks simply skip.
 *
 * Two: the one that is stuck, and one replacement. Nothing is gained by a
 * third, because a second replacement stalling says the same thing the first
 * one already said, and each costs connections that the health check and every
 * request are drawing from.
 */
export const WATCHDOG_MAX_CONCURRENT_PASSES = 2;

export interface JobWatchdogDeps {
  reconcile?: typeof reconcileInterruptedJobs;
  kick?: typeof kickJobRunner;
  setIntervalFn?: typeof setInterval;
  setTimeoutFn?: typeof setTimeout;
  log?: Pick<typeof logger, "warn" | "error">;
}

/**
 * Start the timer that reclaims abandoned report jobs.
 *
 * A MODULE RATHER THAN A BLOCK IN `index.ts`, for the reason every other boot
 * hook here is: nothing under `pnpm test` reaches `index.ts`, and this is the
 * code that decides whether a PM's frozen progress bar ever moves again.
 * Every branch is one a test can take.
 *
 * NOT A LINK IN THE BOOT CHAIN either. `index.ts` chains the first reconcile
 * after a database call, so a blip at boot rejects the whole chain and
 * everything downstream is skipped. A watchdog that only runs when the
 * database was healthy at boot is a watchdog that stops exactly when
 * something is already wrong, which is the shape `startStripSweep` was
 * separated out to avoid.
 *
 * IT DOES NOT RUN IMMEDIATELY, and that is the one place it deliberately
 * differs from the strip sweep. `index.ts` fires a reconcile at boot and kicks
 * the runner from it, so a pass here as well would be a second reconcile over
 * the same rows within the same tick. The first tick arrives one interval
 * later, which is soon enough for a mechanism whose staleness window is six of
 * them.
 *
 * That boot call is fire-and-forget, NOT awaited, and an earlier version of
 * this paragraph said the opposite and rested the argument on it. So the
 * interval is a head start rather than a guarantee: a database slow enough to
 * keep the boot pass running past fifteen seconds still produces two
 * concurrent passes, and `inFlight` below cannot see that one because it lives
 * in this module. What bounds the damage is that a reconcile is safe to run
 * twice. Both arms are compare-and-swaps that read their own match count, so
 * the loser writes nothing and counts nothing; the visible cost of an overlap
 * is a duplicated log line, and the reason the pass no longer deletes a video
 * is that the same property has to hold for the filesystem too.
 *
 * It kicks the runner when it requeues something, for the reason the boot path
 * does: a requeued row is queued with nothing coming to claim it.
 */
export function startJobWatchdog(deps: JobWatchdogDeps = {}): void {
  const reconcile = deps.reconcile ?? reconcileInterruptedJobs;
  const kick = deps.kick ?? kickJobRunner;
  const schedule = deps.setIntervalFn ?? setInterval;
  const delay = deps.setTimeoutFn ?? setTimeout;
  const log = deps.log ?? logger;

  // A pass is two round trips and a loop over what it found, so it can outlive
  // its own interval on a slow database. Two overlapping passes would read the
  // same stale rows and both act, and while the reclaim's compare-and-swaps
  // mean the second writes nothing, the counts would still double and the log
  // would report work that did not happen.
  //
  // TWO COUNTERS, because they answer different questions. `holdingLane` is
  // how many passes are still expected to finish, which is what gates an
  // ordinary tick. `outstanding` is how many have not actually settled,
  // including ones already given up on, which is what bounds the connections a
  // hung database can tie up. A single boolean cannot express both, and which
  // one it would express is exactly what the two reviewers disagreed about.
  let holdingLane = 0;
  let outstanding = 0;

  const once = (): void => {
    if (holdingLane > 0) {
      log.warn({}, "report job watchdog still running; skipping a tick");
      return;
    }
    if (outstanding >= WATCHDOG_MAX_CONCURRENT_PASSES) {
      log.error(
        { outstanding },
        "report job watchdog passes are piling up unfinished; skipping a tick rather than adding another",
      );
      return;
    }
    holdingLane++;
    outstanding++;
    // The lane is given up by whichever comes first, the pass or the deadline,
    // and only once. Without the guard a pass settling after its deadline
    // would release a lane a LATER pass had taken, so two really would run
    // together.
    let holdsLane = true;
    const release = (): void => {
      if (!holdsLane) return;
      holdsLane = false;
      holdingLane--;
    };
    const abandon = delay(() => {
      if (!holdsLane) return;
      log.error(
        {},
        "a report job watchdog pass has not finished; letting the next tick run anyway",
      );
      release();
    }, WATCHDOG_PASS_DEADLINE_MS);
    if (typeof abandon === "object" && abandon !== null && "unref" in abandon) {
      (abandon as { unref: () => void }).unref();
    }

    void reconcile()
      .then(({ recovered, requeued, failed }) => {
        if (recovered || requeued || failed) {
          log.warn(
            { recovered, requeued, failed },
            "reclaimed report jobs whose run stopped reporting in",
          );
        }
        if (requeued > 0) kick();
      })
      .catch((err) => {
        // The same failure the boot path captures, on the same reasoning: a
        // handled rejection never reaches Sentry's global handlers, and what
        // is at stake is a job nobody will ever recover.
        log.error(
          { err },
          "the report job watchdog could not run; an abandoned job will stay stuck",
        );
        captureJobError(err, "job_watchdog");
      })
      .finally(() => {
        clearTimeout(abandon as ReturnType<typeof setTimeout>);
        // Always, even for a pass already given up on: this is the count of
        // what is really still running, and it is what stops replacements
        // accumulating against a database that never answers.
        outstanding--;
        release();
      });
  };

  const timer = schedule(once, WATCHDOG_INTERVAL_MS);
  // unref'd so a pending pass can never hold a shutdown open, the same as every
  // other timer this service starts.
  if (typeof timer === "object" && timer !== null && "unref" in timer) {
    (timer as { unref: () => void }).unref();
  }
}
