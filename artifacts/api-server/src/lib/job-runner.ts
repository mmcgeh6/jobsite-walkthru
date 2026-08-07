import fs from "fs";
import path from "path";
import { and, asc, eq, inArray, isNull, isNotNull } from "drizzle-orm";
import {
  db,
  reportJobsTable,
  MAX_REPORT_JOB_ATTEMPTS,
  type ReportJob,
  type ReportJobStage,
} from "@workspace/db";
import { runReportPipeline } from "./report-pipeline";
import { VIDEOS_DIR } from "./storage-paths";
import { logger } from "./logger";
import { captureJobError } from "./observability";

/**
 * In-process background runner for report generation.
 *
 * Deliberately not a queue library. There is one combined web service and no
 * worker split (ADR 0001 R11/R12), so a Redis-backed queue would add a
 * dependency and a deployment decision without changing what runs. If the
 * pipeline is ever split into its own service this is the seam to replace, and
 * the video files have to move to object storage at the same time.
 *
 * Concurrency is one, on purpose. PR #27 measured four parallel frame
 * extractions at 6973ms against 5866ms sequential: a single ffmpeg already
 * saturates the CPU quota, so running two jobs at once would make both slower
 * and starve the health check.
 */

/** Guards concurrency of one. Only ever written by drain(). */
let draining = false;

/**
 * Set when a kick arrives while a drain is already running.
 *
 * Without it there is a lost-wakeup race, and it is not theoretical: the window
 * is the database round trip of the drain loop's final "is anything queued?"
 * check. A job inserted during that round trip is committed too late for the
 * query to see it, and its kick is swallowed because `draining` is still true.
 * The drain then finds nothing, exits, and that job sits queued until some
 * unrelated upload happens to wake the runner again, or the service restarts.
 *
 * Two PMs uploading at the same time is enough to hit it.
 */
let wakeRequested = false;

/** How long to wait before trying again after the drain loop itself crashed. */
const DRAIN_RETRY_MS = 30_000;

/**
 * A video younger than this is left alone by the startup sweep.
 *
 * The sweep runs after the server is already listening, so an upload could in
 * principle be mid-write when it runs. Deleting a PM's in-flight 500MB upload is
 * far worse than leaving an orphan until the next restart, and a 500MB upload
 * over jobsite cellular can legitimately take a long time.
 */
const VIDEO_SWEEP_GRACE_MS = 60 * 60 * 1000;

/**
 * Shown to the PM in the browser, so it must never carry an exception message,
 * a file path, a database string or anything from Gemini. Every sibling route
 * already returns a fixed 500 for the same reason.
 */
const GENERIC_FAILURE =
  "Something went wrong while building this report. Your video is still on your phone, so you can upload it again.";

const INTERRUPTED_FAILURE =
  "Processing was interrupted by a server restart more than once, so it was stopped. Please upload the video again.";

// One Sentry event per drain-loop OUTAGE, not per 30s retry; cleared by the
// next clean drain. See the capture in kickJobRunner.
let drainCrashReported = false;

/**
 * Ask the runner to look for work. Safe to call from a request handler: it never
 * throws and never blocks, it just makes sure a drain is in flight.
 */
export function kickJobRunner(): void {
  if (draining) {
    // Do not drop it on the floor: the running drain may already have decided
    // the queue is empty. See wakeRequested.
    wakeRequested = true;
    return;
  }
  void drain()
    .then(() => {
      // A clean drain re-arms the capture below, so a NEW outage reports
      // again while a sustained one doesn't emit an event every 30s retry
      // (quota discipline; the events would group into one issue but each
      // still counts). (review)
      drainCrashReported = false;
    })
    .catch((err) => {
      // drain() already handles per-job failures. Reaching here means the
      // loop itself broke, a database blip on the claim query being the
      // realistic cause.
      logger.error({ err }, "job runner drain loop crashed");
      if (!drainCrashReported) {
        drainCrashReported = true;
        captureJobError(err, "drain_loop");
      }
      // Nothing else retries. Without this, a job that was enqueued successfully
      // sits queued until an unrelated upload happens to wake the runner, or the
      // service restarts, and the PM watches a bar that never moves. unref'd so a
      // pending retry can never hold the process open during a shutdown.
      setTimeout(kickJobRunner, DRAIN_RETRY_MS).unref();
    });
}

async function drain(): Promise<void> {
  if (draining) return;
  draining = true;
  try {
    for (;;) {
      wakeRequested = false;
      const claim = await claimNextJob();
      if (claim.kind === "raced") continue;
      if (claim.kind === "claimed") {
        await runJob(claim.job);
        continue;
      }
      // Nothing queued. Before giving up, honour any kick that arrived while
      // the query above was in flight; that job was committed too late for the
      // query to see and its kick was swallowed by the `draining` guard.
      if (wakeRequested) continue;
      return;
    }
  } finally {
    draining = false;
  }
}

type ClaimResult =
  | { kind: "claimed"; job: ReportJob }
  | { kind: "empty" }
  | { kind: "raced" };

/**
 * Take the oldest queued job.
 *
 * The UPDATE is a compare-and-swap on `status = 'queued'`, not a blind write.
 * With one instance and a concurrency of one nothing should be able to race
 * this, but the cost of being correct anyway is a WHERE clause, and the cost of
 * being wrong is a video processed twice and two reports for one upload.
 */
async function claimNextJob(): Promise<ClaimResult> {
  const [candidate] = await db
    .select()
    .from(reportJobsTable)
    .where(eq(reportJobsTable.status, "queued"))
    // id as a tiebreaker: two jobs enqueued in the same millisecond would
    // otherwise come back in an arbitrary order, so a PM could watch the second
    // upload finish before the first with no explanation.
    .orderBy(asc(reportJobsTable.createdAt), asc(reportJobsTable.id))
    .limit(1);

  if (!candidate) return { kind: "empty" };

  const [claimed] = await db
    .update(reportJobsTable)
    .set({
      status: "running",
      stage: "analyzing",
      // Counted at claim time, not at failure time, because the failure we are
      // counting is a crash, and a crashed process does not get to write a row.
      attempts: candidate.attempts + 1,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(reportJobsTable.id, candidate.id),
        eq(reportJobsTable.status, "queued"),
      ),
    )
    .returning();

  return claimed ? { kind: "claimed", job: claimed } : { kind: "raced" };
}

async function runJob(job: ReportJob): Promise<void> {
  logger.info(
    {
      jobId: job.id,
      attempt: job.attempts,
      projectId: job.projectId,
      newProjectName: job.newProjectName ?? undefined,
    },
    "Starting report generation",
  );

  let outcome: { reportId: number } | { error: string };
  try {
    const { reportId } = await runReportPipeline({
      videoPath: job.videoPath,
      mimeType: job.mimeType,
      originalFilename: job.originalFilename,
      projectId: job.projectId,
      newProjectName: job.newProjectName,
      createdBy: job.createdBy,
      // Stamped onto the job inside the report's own transaction, so a restart
      // can never see a committed report next to a job that looks unstarted.
      jobId: job.id,
      onStage: (stage) => setStage(job.id, stage),
    });
    outcome = { reportId };
  } catch (err) {
    // The real error goes to the server log; the PM gets a fixed sentence.
    // Sentry gets the real error too — pino never forwards it, and this is
    // the failure the PM actually feels in the field. (ClickUp 86bba0335)
    logger.error({ err, jobId: job.id }, "Report generation failed");
    captureJobError(err, "report_generation", job.id);
    outcome = { error: GENERIC_FAILURE };
  }

  try {
    await writeTerminalState(job.id, outcome);
  } catch (err) {
    // The work is done but we could not record it. Leaving the row as `running`
    // is the safe failure: the boot reconcile promotes a running job that has a
    // report to succeeded rather than re-running it, so this cannot produce a
    // second report for one upload.
    //
    // KEEP the video. The row still says `running`, so the reconcile will either
    // promote it (and delete the video there) or requeue it, and a requeued job
    // with no video fails immediately on ENOENT. Deleting here would turn a
    // recoverable database blip into a lost upload. Raised by cross-model review.
    logger.error(
      { err, jobId: job.id, videoPath: job.videoPath },
      "could not record the final state of a finished job; keeping its video for the boot reconcile",
    );
    captureJobError(err, "job_finalize", job.id);
    return;
  }

  discardVideo(job);
}

/**
 * Write the terminal row, retrying a couple of times.
 *
 * The realistic failure here is a brief database blip, and the consequence of
 * giving up on the first one is a job that reads as in-progress forever to the
 * PM watching it.
 */
async function writeTerminalState(
  jobId: number,
  outcome: { reportId: number } | { error: string },
): Promise<void> {
  const values =
    "reportId" in outcome
      ? {
          status: "succeeded",
          stage: null,
          reportId: outcome.reportId,
          error: null,
          updatedAt: new Date(),
        }
      : {
          status: "failed",
          stage: null,
          error: outcome.error,
          updatedAt: new Date(),
        };

  let lastErr: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await db
        .update(reportJobsTable)
        .set(values)
        .where(eq(reportJobsTable.id, jobId));
      return;
    } catch (err) {
      lastErr = err;
      if (attempt < 3) await sleep(250 * attempt);
    }
  }
  throw lastErr;
}

/**
 * Progress only. Nothing branches on stage, so a failure to record it must not
 * fail the job the PM is waiting on.
 */
async function setStage(jobId: number, stage: ReportJobStage): Promise<void> {
  try {
    await db
      .update(reportJobsTable)
      .set({ stage, updatedAt: new Date() })
      .where(eq(reportJobsTable.id, jobId));
  } catch (err) {
    logger.warn({ err, jobId, stage }, "could not record job stage");
  }
}

/**
 * Up to 500MB on a 10GB disk, so this is not housekeeping, it is the difference
 * between the disk filling up in a fortnight and not.
 */
function discardVideo(job: ReportJob): void {
  try {
    fs.unlinkSync(job.videoPath);
  } catch (err) {
    // ENOENT is normal: a retried job may have already had its video removed.
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      logger.warn(
        { err, jobId: job.id, videoPath: job.videoPath },
        "could not delete a finished job's video",
      );
    }
  }
}

/**
 * Called once at startup. Nothing else clears jobs left `running` by a process
 * that died, and every deploy kills whatever was in flight, so without this a
 * PM watches a progress bar that will never move again.
 *
 * Three cases, in order:
 *
 * 1. A running job that already has a report finished its work and only failed
 *    to record it. Promote it rather than re-running the pipeline, which would
 *    bill Gemini twice and produce a duplicate report.
 * 2. A running job under the attempt cap goes back in the queue and starts over.
 *    The video is on the mounted disk, so this costs the PM nothing.
 * 3. At the cap, it fails for good. This is what stops a video that kills the
 *    process from being restarted on every boot forever, which would turn one
 *    bad upload into a production crash loop.
 */
export async function reconcileInterruptedJobs(): Promise<{
  recovered: number;
  requeued: number;
  failed: number;
}> {
  const recoveredRows = await db
    .update(reportJobsTable)
    .set({ status: "succeeded", stage: null, updatedAt: new Date() })
    .where(
      and(
        eq(reportJobsTable.status, "running"),
        isNotNull(reportJobsTable.reportId),
      ),
    )
    // The whole row, not just the id: these jobs are finished, so their videos
    // are now dead weight and this is the only place that will ever free them.
    .returning();

  for (const recovered of recoveredRows) {
    discardVideo(recovered);
  }

  const interrupted = await db
    .select()
    .from(reportJobsTable)
    .where(
      and(
        eq(reportJobsTable.status, "running"),
        isNull(reportJobsTable.reportId),
      ),
    );

  let requeued = 0;
  let failed = 0;
  for (const job of interrupted) {
    const exhausted = job.attempts >= MAX_REPORT_JOB_ATTEMPTS;
    await db
      .update(reportJobsTable)
      .set(
        exhausted
          ? {
              status: "failed",
              stage: null,
              error: INTERRUPTED_FAILURE,
              updatedAt: new Date(),
            }
          : { status: "queued", stage: null, updatedAt: new Date() },
      )
      .where(eq(reportJobsTable.id, job.id));

    if (exhausted) {
      failed++;
      // The job will never run again, so its video is now dead weight.
      discardVideo(job);
    } else {
      requeued++;
    }
  }

  return { recovered: recoveredRows.length, requeued, failed };
}

/**
 * Delete uploaded videos that no unfinished job refers to.
 *
 * multer writes the upload to disk BEFORE the handler runs. If the process dies
 * between that write and the job insert, or during a deploy that interrupts a
 * 500MB upload, the file is left with nothing in the database pointing at it and
 * nothing that would ever clean it up. On a 10GB disk holding files of up to
 * 500MB that is a handful of crashes away from a full disk, and a full disk
 * takes the whole service down.
 *
 * It also covers a smaller case: a failed job whose video could not be unlinked,
 * and which was then dismissed from the UI, taking the last pointer with it.
 *
 * Must run AFTER reconcileInterruptedJobs, so that requeued jobs are back in
 * `queued` and their videos are protected. Raised by cross-model review.
 */
export async function sweepOrphanedVideos(): Promise<number> {
  const unfinished = await db
    .select({ videoPath: reportJobsTable.videoPath })
    .from(reportJobsTable)
    .where(inArray(reportJobsTable.status, ["queued", "running"]));
  const keep = new Set(unfinished.map((row) => row.videoPath));

  let entries: string[];
  try {
    entries = fs.readdirSync(VIDEOS_DIR);
  } catch (err) {
    logger.warn({ err }, "could not read the video directory to sweep it");
    return 0;
  }

  const cutoff = Date.now() - VIDEO_SWEEP_GRACE_MS;
  let removed = 0;
  for (const entry of entries) {
    const full = path.join(VIDEOS_DIR, entry);
    if (keep.has(full)) continue;
    try {
      if (fs.statSync(full).mtimeMs > cutoff) continue;
      fs.unlinkSync(full);
      removed++;
    } catch (err) {
      logger.warn({ err, path: full }, "could not remove an orphaned video");
    }
  }
  return removed;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
