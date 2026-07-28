import fs from "fs";
import { and, asc, eq, isNull, isNotNull } from "drizzle-orm";
import {
  db,
  reportJobsTable,
  MAX_REPORT_JOB_ATTEMPTS,
  type ReportJob,
  type ReportJobStage,
} from "@workspace/db";
import { runReportPipeline } from "./report-pipeline";
import { logger } from "./logger";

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

/**
 * Shown to the PM in the browser, so it must never carry an exception message,
 * a file path, a database string or anything from Gemini. Every sibling route
 * already returns a fixed 500 for the same reason.
 */
const GENERIC_FAILURE =
  "Something went wrong while building this report. Your video is still on your phone, so you can upload it again.";

const INTERRUPTED_FAILURE =
  "Processing was interrupted by a server restart more than once, so it was stopped. Please upload the video again.";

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
  void drain().catch((err) => {
    // drain() already handles per-job failures. Reaching here means the loop
    // itself broke, which would otherwise stall every future job silently.
    logger.error({ err }, "job runner drain loop crashed");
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
      onStage: (stage) => setStage(job.id, stage),
    });
    outcome = { reportId };
  } catch (err) {
    // The real error goes to the server log; the PM gets a fixed sentence.
    logger.error({ err, jobId: job.id }, "Report generation failed");
    outcome = { error: GENERIC_FAILURE };
  }

  try {
    await writeTerminalState(job.id, outcome);
  } catch (err) {
    // The work is done but we could not record it. Leaving the row as `running`
    // is the safe failure: the boot reconcile promotes a running job that has a
    // report to succeeded rather than re-running it, so this cannot produce a
    // second report for one upload.
    logger.error(
      { err, jobId: job.id },
      "could not record the final state of a finished job",
    );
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
    .returning({ id: reportJobsTable.id });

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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
