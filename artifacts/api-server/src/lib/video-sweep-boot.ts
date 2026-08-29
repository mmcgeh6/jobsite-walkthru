import { logger } from "./logger";
import { sweepOrphanedVideos, VIDEO_SWEEP_GRACE_MS } from "./job-runner";

/**
 * How often the uploaded-video reclaimer runs, on top of the boot pass.
 *
 * IT USED TO RUN ONLY AT BOOT, and the comment beside the one caller that
 * keeps a video said the disk cost was "bounded within VIDEO_SWEEP_GRACE_MS".
 * That was false in a way worth writing down rather than quietly fixing: the
 * grace bounds nothing on its own, it only stops a single pass deleting a file
 * younger than an hour. What bounded the cost was the next restart, so a kept
 * walkthrough survived until somebody deployed, which on this project is a
 * cadence rather than a guarantee.
 *
 * That mattered little while exactly one failure kept a video. This sentence
 * then read "it matters now that every terminal failure does", and that was
 * wrong when it was written: the runner kept a file only for a failure
 * `isRetryableRunFailure` could name. It is true today, for a different reason
 * than the one it claimed: every terminal failure keeps its walkthrough so a
 * project manager can retry it, bounded by the byte budget in
 * `failed-video-retention.ts` rather than by which error arrived.
 *
 * WHAT THIS INTERVAL BOUNDS IS THEREFORE NOT THE DISK, and reading it as a
 * disk bound is the mistake to avoid. The budget is the disk bound; this is how
 * long a walkthrough already past it can sit before a pass is guaranteed to
 * have looked.
 *
 * That population is not empty and naming it is the point. The runner enforces
 * the budget itself when IT records a failure, but `reconcileInterruptedJobs`
 * also writes terminal failures, on its own timer and at boot, and it does not:
 * calling a deleter from the reclaim would be the first exception to that
 * function's own rule that it never deletes a video on a stale-heartbeat
 * suspicion. So a reclaim that fails several capped rows can leave the disk
 * over budget until this timer fires. An earlier version of this paragraph said
 * the budget was enforced at the moment of every failure, which was true of one
 * of the two writers.
 *
 * An hour rather than the six the artifact sweep uses, because the unit here
 * is different. A walkthrough is up to 500MB on a 10GB disk, so a handful of
 * them is a real fraction of the volume, where an orphaned screenshot
 * directory is kilobytes.
 */
export const VIDEO_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

export type VideoSweepBootDeps = {
  run?: () => Promise<number>;
  setIntervalFn?: (fn: () => void, ms: number) => unknown;
  log?: Pick<typeof logger, "warn" | "error">;
};

/**
 * Runs the reclaimer now and then on a timer.
 *
 * The boot pass is deliberately NOT moved in here. It has an ordering
 * requirement this timer does not: it must run strictly after the reconcile,
 * so that a job requeued by the reconcile is back in `queued` before the sweep
 * decides what nothing needs. `index.ts` still owns that one, and this adds the
 * repeat.
 *
 * The in-flight latch is the same shape as the artifact sweep's, and it is not
 * decoration: the pass reads a directory and unlinks files, so on a slow volume
 * two overlapping passes would race on the same entries and each log a warning
 * about a file the other removed.
 */
export function startVideoSweep(deps: VideoSweepBootDeps = {}): void {
  const run = deps.run ?? sweepOrphanedVideos;
  const schedule = deps.setIntervalFn ?? setInterval;
  const log = deps.log ?? logger;

  let inFlight = false;

  const once = (): void => {
    if (inFlight) {
      log.warn({}, "video reclamation still running; skipping a tick");
      return;
    }
    inFlight = true;
    void run()
      .then((removed) => {
        if (removed > 0) {
          log.warn({ removed }, "removed orphaned uploaded videos");
        }
      })
      .catch((err) => {
        log.error(
          { err },
          "could not reclaim orphaned videos; disk will not be freed",
        );
      })
      .finally(() => {
        inFlight = false;
      });
  };

  const timer = schedule(once, VIDEO_SWEEP_INTERVAL_MS);
  if (typeof timer === "object" && timer !== null && "unref" in timer) {
    (timer as { unref: () => void }).unref();
  }
}

/**
 * The ceiling on a kept walkthrough, and it has NO production caller.
 *
 * It exists so the bound can be asserted somewhere rather than living only in
 * prose, and it is said out loud because an exported constant nothing reads is
 * otherwise the kind of thing a later reader deletes as dead. What it bounds
 * is real: `job-runner.ts` keeps a failed job's walkthrough so it can be
 * retried, and this is how long one already past the retention budget can sit
 * before a pass is guaranteed to have looked at it.
 *
 * It is NOT the ceiling on how long a walkthrough is retained. That is a byte
 * budget, not a duration, and a busy day evicts a file long before this.
 */
export const KEPT_VIDEO_CEILING_MS =
  VIDEO_SWEEP_INTERVAL_MS + VIDEO_SWEEP_GRACE_MS;
