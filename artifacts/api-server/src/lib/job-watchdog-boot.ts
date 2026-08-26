import {
  HEARTBEAT_INTERVAL_MS,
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

export interface JobWatchdogDeps {
  reconcile?: typeof reconcileInterruptedJobs;
  kick?: typeof kickJobRunner;
  setIntervalFn?: typeof setInterval;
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
  const log = deps.log ?? logger;

  // A pass is two round trips and a loop over what it found, so it can outlive
  // its own interval on a slow database. Two overlapping passes would read the
  // same stale rows and both act, and while `ownedByThisRun` means the second
  // write matches nothing, the counts would still double and the log would
  // report work that did not happen.
  let inFlight = false;

  const once = (): void => {
    if (inFlight) {
      log.warn({}, "report job watchdog still running; skipping a tick");
      return;
    }
    inFlight = true;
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
        inFlight = false;
      });
  };

  const timer = schedule(once, WATCHDOG_INTERVAL_MS);
  // unref'd so a pending pass can never hold a shutdown open, the same as every
  // other timer this service starts.
  if (typeof timer === "object" && timer !== null && "unref" in timer) {
    (timer as { unref: () => void }).unref();
  }
}
