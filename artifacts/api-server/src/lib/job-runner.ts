import fs from "fs";
import path from "path";
import { and, asc, eq, inArray, isNull, isNotNull, lte, or } from "drizzle-orm";
import {
  db,
  reportJobsTable,
  canRetryJob,
  type ReportJob,
  type ReportJobStage,
} from "@workspace/db";
import { runReportPipeline } from "./report-pipeline";
import { GeminiDeadlineError } from "./gemini-errors";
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
 * How long a job that lost a run waits before it may be started again.
 *
 * This is a CHOSEN number, not a measured one, and saying so is the point:
 * nothing in the logs can measure it, because the thing it waits out is an
 * abandoned Gemini transfer and that transfer never reports its own end.
 * `files.upload` does not read the abort signal in @google/genai 2.6.0, so a
 * deadline leaves it running with its own chunk retries and the process has no
 * way to ask whether it has stopped.
 *
 * What bounds the choice from both sides. Too short and attempt 2 starts a
 * second transfer of the same file while the first is still holding the
 * uplink, which is what makes a retry MORE likely to expire than the run that
 * provoked it. Too long and it comes out of a PM's afternoon: the job already
 * spent `ANALYSIS_TIMEOUT_MS` failing, and with two attempts in total this
 * delay is on the path of the last one there is.
 *
 * A minute sits between those. Against the ten minute budget it is 10% of one
 * attempt, and against the worst complete run measured in production, 110.4s
 * over 301MB of footage (see `ANALYSIS_TIMEOUT_MS`), it is more than half a
 * run of uncontended uplink for the abandoned transfer to finish or die in.
 *
 * Exported for the tests, which derive their clock from it rather than
 * restating it. A derived test passes for any value, so `job-runner.test.ts`
 * pins the value itself separately, the same arrangement `ANALYSIS_TIMEOUT_MS`
 * uses and for the same reason: without it, setting this to zero restores the
 * bug with the suite green.
 */
export const RETRY_BACKOFF_MS = 60_000;

/**
 * Wakes the runner when the only work left is waiting on `not_before`.
 *
 * A delay is not free here, and this timer is the cost. The drain loop returns
 * as soon as nothing is CLAIMABLE, and before this column existed that could
 * only mean the queue was empty, so returning was the end of the story: any
 * new work arrived with a kick of its own. A held-back job has no kick coming.
 * Without this it would sit queued until an unrelated upload happened to wake
 * the runner or the service restarted, which is the failure `wakeRequested`
 * and the `DRAIN_RETRY_MS` retry above both already exist to prevent, and the
 * one the PM sees as a progress bar that never moves.
 *
 * One timer, replaced rather than added to, so a burst of drains ending at
 * once cannot pile up. unref'd, so a pending wake can never hold the process
 * open during a shutdown.
 */
let wakeTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleWake(at: Date): void {
  if (wakeTimer) clearTimeout(wakeTimer);
  // No boundary fudge. An earlier version added a millisecond to stop the
  // timer firing while `not_before` was still equal to now; the gate is `<=`,
  // so equality passes, and a wake that fires early re-enters this branch and
  // reschedules anyway. Node clamps a zero delay to a millisecond regardless,
  // so the fudge changed nothing except what the comment claimed.
  const delay = Math.max(0, at.getTime() - Date.now());
  wakeTimer = setTimeout(() => {
    wakeTimer = null;
    kickJobRunner();
  }, delay);
  wakeTimer.unref();
}

/** Test seam: a pending wake would otherwise leak across test files. */
export function cancelScheduledWakeForTests(): void {
  if (wakeTimer) clearTimeout(wakeTimer);
  wakeTimer = null;
}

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

// Deliberately does NOT name a restart any more. Since a Gemini deadline spends
// the same `attempts` budget, this sentence is reachable for a job that a
// restart interrupted exactly once, and telling a PM their upload failed for a
// reason that did not happen is worse than telling them less.
const INTERRUPTED_FAILURE =
  "Processing was stopped after too many attempts. Please upload the video again.";

// One Sentry event per drain-loop OUTAGE, not per 30s retry; cleared by the
// next clean drain. See the capture in kickJobRunner.
let drainCrashReported = false;

/**
 * Ask the runner to look for work. Safe to call from a request handler: it never
 * throws and never blocks, it just makes sure a drain is in flight.
 *
 * Also the callback the `not_before` wake timer fires into, so a held-back job
 * reaches exactly the same path an upload does.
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
      // Nothing CLAIMABLE. Before giving up, honour any kick that arrived
      // while the query above was in flight; that job was committed too late
      // for the query to see and its kick was swallowed by the `draining`
      // guard.
      if (wakeRequested) continue;
      // A job held back by `not_before` is queued with no kick coming. This is
      // the only thing that will start it. See scheduleWake.
      if (claim.heldUntil) scheduleWake(claim.heldUntil);
      return;
    }
  } finally {
    draining = false;
  }
}

type ClaimResult =
  | { kind: "claimed"; job: ReportJob }
  // `heldUntil` separates the two ways there is nothing to claim: an empty
  // queue, and a queue whose only rows are waiting out a backoff. They look
  // identical from here and need opposite responses, one of which is a timer.
  | { kind: "empty"; heldUntil?: Date }
  | { kind: "raced" };

/**
 * The rows a claim may take at `now`: queued, and not held back.
 *
 * Extracted so it can be ASSERTED. The runner's tests drive a recording fake
 * that never executes SQL, and that fake reads an UPDATE's condition but not a
 * SELECT's, so the gate below is invisible to every test that goes through
 * `kickJobRunner`: deleting it entirely leaves them green while restoring the
 * immediate re-claim this column exists to stop. Rendered through the real
 * dialect it has exactly one correct spelling, and `job-runner.test.ts` pins
 * the whole statement rather than a fragment of it, because a substring cannot
 * tell `<=` from `>=` and the two differ by claiming precisely the rows that
 * are still waiting.
 *
 * The null arm is not defensive. Nothing writes `not_before` at enqueue, so
 * every upload this product receives arrives with a null and a gate without
 * the arm would hold back the entire normal path for ever.
 *
 * NULL MEANS "NO DELAY WAS RECORDED", which is not quite the same as "this job
 * never lost a run", and the difference is a deploy. Migrations run before the
 * new image goes live, so for a few minutes the OLD code requeues against the
 * NEW schema and writes no delay; a job requeued in that window, or one
 * already sitting in the queue when the column was added, reaches this gate as
 * a null and starts at once. It is also the oldest queued row, since the
 * `attempts` ordering went away in the same change, so it starts at the head.
 *
 * That is accepted rather than patched, and the argument is specific to the
 * window rather than a shrug. What the delay exists to prevent is a second
 * transfer of the same file competing with the abandoned first one, and in a
 * deploy window the process that owned that transfer is the one being
 * replaced, so the transfer dies with it. What is left is one job taking the
 * head of the queue once, which is exactly the behaviour this repository
 * shipped with until now, bounded by `MAX_REPORT_JOB_ATTEMPTS`.
 *
 * The alternative was a second condition, treating a null with a non-zero
 * `attempts` as suspect. That is a permanent second scheduling rule, able to
 * disagree with the first, bought to cover a few minutes once per deploy. A
 * backfill in the migration cannot help either: it would stamp an instant that
 * has already passed by the time the new image reads it.
 */
export function claimableNow(now: Date) {
  return and(
    eq(reportJobsTable.status, "queued"),
    or(isNull(reportJobsTable.notBefore), lte(reportJobsTable.notBefore, now)),
  );
}

/**
 * The rows that are queued and waiting out a delay.
 *
 * Exported and pinned for the same reason `claimableNow` is: this condition
 * sits in a SELECT, and the runner's fake records an UPDATE's WHERE while
 * discarding a SELECT's, so nothing that goes through `kickJobRunner` can see
 * it. Both clauses were measured invisible, and they fail differently.
 *
 * `isNotNull` cannot change which row comes back. Reaching this query means no
 * queued row was claimable, so none has a null `not_before`. It is not
 * redundant against the DATABASE though: without it, correctness would rest on
 * Postgres sorting nulls last under a plain ascending sort, which is a default
 * rather than anything this code states. If it moved, the query would answer
 * with a null and the wake would be dropped in silence.
 *
 * THE STATUS CLAUSE IS THE DANGEROUS ONE, and reading the paragraph above and
 * concluding the whole condition is decorative is the mistake to avoid. A
 * claimed row keeps the `not_before` it was requeued with, now in the past,
 * and a row can sit `running` with one indefinitely: `runJob` deliberately
 * leaves a row `running` for the boot reconcile when its finalising write will
 * not land. Without `status = 'queued'` this query returns that row, its
 * instant is already past, `scheduleWake` clamps the delay to a millisecond,
 * and the timer kicks a drain that finds nothing and asks again. That is an
 * unbounded loop of two round trips per millisecond, on the single instance
 * whose concurrency is one specifically so the health check is not starved.
 */
export function heldBack() {
  return and(
    eq(reportJobsTable.status, "queued"),
    isNotNull(reportJobsTable.notBefore),
  );
}

/**
 * Take the oldest queued job that is allowed to start yet.
 *
 * The UPDATE is a compare-and-swap on `status = 'queued'`, not a blind write.
 * With one instance and a concurrency of one nothing should be able to race
 * this, but the cost of being correct anyway is a WHERE clause, and the cost of
 * being wrong is a video processed twice and two reports for one upload.
 *
 * ONE scheduling rule, in the WHERE clause. This used to sort by `attempts`
 * first, which put a requeued job behind every fresh upload; the reason was
 * sound (a bare requeue is the oldest queued row by construction, so the drain
 * loop re-claimed it on the very next pass, for ever) and the cost was that a
 * retry's wait was set by how much OTHER work arrived rather than by anything
 * about the retry. `not_before` answers the same question with a bound the
 * queue cannot move, so the ordering is plain oldest-first again. Expressing
 * both would be two rules that can disagree, and the one that lost would do it
 * silently.
 *
 * `createdAt` stays the PM-facing enqueue time rather than a scheduling knob,
 * and id breaks the tie: two jobs enqueued in the same millisecond would
 * otherwise come back in an arbitrary order, so a PM could watch the second
 * upload finish before the first with no explanation.
 */
async function claimNextJob(): Promise<ClaimResult> {
  // One reading, used by the gate below and by the claim's own `updated_at`,
  // so the row is stamped with the instant it was actually judged against
  // rather than one a few microseconds later. Nothing larger rests on it: the
  // second query further down filters on no time at all, so there is no window
  // between the two for a row to fall through.
  const now = new Date();

  const [candidate] = await db
    .select()
    .from(reportJobsTable)
    .where(claimableNow(now))
    .orderBy(asc(reportJobsTable.createdAt), asc(reportJobsTable.id))
    .limit(1);

  if (!candidate) {
    // Nothing may start now. Ask whether anything may start LATER, because the
    // caller has to tell an empty queue from a waiting one and only one of
    // them needs a timer. Ordered by the wait itself rather than by age: the
    // job that becomes claimable first is the one to wake for, and it is not
    // necessarily the oldest.
    //
    const [held] = await db
      .select({ notBefore: reportJobsTable.notBefore })
      .from(reportJobsTable)
      .where(heldBack())
      .orderBy(asc(reportJobsTable.notBefore))
      .limit(1);
    return held?.notBefore
      ? { kind: "empty", heldUntil: held.notBefore }
      : { kind: "empty" };
  }

  const [claimed] = await db
    .update(reportJobsTable)
    .set({
      status: "running",
      stage: "analyzing",
      // Cleared because it has been served. It is only ever read for a
      // `queued` row, so leaving it would be harmless in principle and is the
      // kind of harmless that turns into a hot loop the moment a filter above
      // is weakened: a `running` row carrying a past instant is exactly what
      // the held query must never return.
      //
      // NO TEST KILLS THIS LINE, deliberately. With `heldBack` pinned, the
      // condition alone is enough and this is defence behind it. It is kept
      // because the two guards fail independently, and it is written down
      // because an untested line with no explanation is one somebody deletes
      // as dead weight.
      notBefore: null,
      // Counted at claim time, not at failure time, because the failure we are
      // counting is a crash, and a crashed process does not get to write a row.
      attempts: candidate.attempts + 1,
      updatedAt: now,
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

  let outcome:
    | { reportId: number }
    | { error: string; keepVideo?: boolean }
    | { requeue: true };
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
    // CLASSIFY BEFORE REPORTING, and this branch is the whole reason the
    // Gemini deadline can exist at all.
    //
    // Every other failure here is terminal, and terminal means the video is
    // deleted a few lines below and never comes back: `failed` is final
    // (`report-jobs.ts`), `reconcileInterruptedJobs` only ever looks at
    // `running` rows, and there is no retry endpoint and no retry control on a
    // failed row. So a bare deadline would have TAKEN the PM's upload: today a
    // hung poll leaves the row `running` with the video on the mounted disk,
    // and the next boot requeues it at no cost to them. Trading that for "send
    // us the 500MB again, from a jobsite" is not a bug fix.
    //
    // The cap is checked HERE rather than left to the claim query. The claim
    // gate delays a requeued job, it does not stop one: without this check an
    // uncapped requeue would come back every `RETRY_BACKOFF_MS` for ever
    // instead of on the very next pass, which is slower to notice and no less
    // permanent.
    // `attempts` is incremented at claim, so the value on this row already
    // counts the run that just failed.
    //
    // NOTE this spends the same `attempts` budget as the boot reconcile, so a
    // job interrupted by a deploy gets one deadline retry rather than two. The
    // argument for sharing one column lives on that column.
    // ONE condition for all three analysis phases, not three. The error is
    // raised the same way whether the upload, the wait for ACTIVE or the
    // analysis call ran out of the shared budget, and the right answer is
    // identical in each case: requeue, keep the video, spend one attempt. The
    // phase rides along on the error for the log line below and deliberately
    // does not appear in this test, because a discriminator the runner branches
    // on is a second policy waiting to drift from the first.
    if (err instanceof GeminiDeadlineError && canRetryJob(job.attempts)) {
      // No Sentry event: this is an expected, handled retry, and the runner
      // would otherwise report an error every time the mechanism WORKED.
      logger.warn(
        { jobId: job.id, attempt: job.attempts, phase: err.phase },
        "Gemini analysis passed its deadline; requeueing with the video kept",
      );
      outcome = { requeue: true };
    } else {
      // The real error goes to the server log; the PM gets a fixed sentence.
      // Sentry gets the real error too — pino never forwards it, and this is
      // the failure the PM actually feels in the field. (ClickUp 86bba0335)
      logger.error({ err, jobId: job.id }, "Report generation failed");
      captureJobError(err, "report_generation", job.id);
      // KEEP THE VIDEO WHEN WE GAVE UP ON THE CLOCK RATHER THAN ON THE WORK.
      //
      // A deadline reaching the attempt cap lands here, and deleting the video
      // at that point is the exact outcome the budget exists to avoid: a 500MB
      // walkthrough uploaded from a jobsite over cellular is the expensive
      // thing in this product, and `failed` is terminal with no retry control
      // anywhere in the UI.
      //
      // Two ways the last attempt dies unfairly, both found by review rather
      // than by a failure:
      //
      //   The abandoned upload is not cancellable. `files.upload` never reads
      //   the abort signal in @google/genai 2.6.0, so a deadline there leaves
      //   the transfer running with its own chunk retries. That is what
      //   `RETRY_BACKOFF_MS` waits out; before it existed the requeue was
      //   immediate, so attempt 2 started a second transfer of the same file
      //   competing with the first for one uplink, which made it MORE likely
      //   to expire than the attempt that provoked it.
      //
      //   A deadline can beat a response that already arrived. The timer
      //   callback and the resolution microtask can land in the same tick, and
      //   if the abort goes first the race rejects, discarding an analysis
      //   Gemini completed and billed. One tick wide out of ten minutes, and
      //   the only direction in which a success becomes a loss.
      //
      // The first is now waited out by `not_before`. The second is not fixed
      // and is not fixable from here: a response that arrived and lost the
      // race is gone by the time this branch runs. What this branch fixes for
      // both is the consequence. The video survives instead of being
      // destroyed, `sweepOrphanedVideos` reclaims it within
      // VIDEO_SWEEP_GRACE_MS so the disk cost is bounded, and the promise that
      // a budget set too low costs an attempt rather than the PM's upload is
      // true at the cap as well as before it.
      outcome = {
        error: GENERIC_FAILURE,
        keepVideo: err instanceof GeminiDeadlineError,
      };
    }
  }

  try {
    if ("requeue" in outcome) await requeueForRetry(job);
    else await writeTerminalState(job.id, outcome);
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

  // A BRANCH, not an unconditional call that happens to be unreachable on the
  // requeue path. Keeping the video is the point of that path, so the decision
  // is written where a reader looks for it.
  //
  // `keepVideo` is the second way to reach that same decision, and it is set
  // only where a deadline ended the last attempt. A successful run still
  // discards, which is what stops this becoming a disk leak dressed as caution.
  const keepVideo = "keepVideo" in outcome && outcome.keepVideo === true;
  if (!("requeue" in outcome) && !keepVideo) discardVideo(job);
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

  await withDbRetry(() =>
    db.update(reportJobsTable).set(values).where(eq(reportJobsTable.id, jobId)),
  );
}

/** How many times a job-state write is retried, and the base of its backoff. */
const DB_WRITE_ATTEMPTS = 3;
const DB_RETRY_BASE_MS = 250;

/**
 * Run a job-state write, retrying a brief database blip.
 *
 * One copy, because the terminal write and the requeue want the same
 * resilience and differ only in the values they set. They were two identical
 * loops with two copies of both numbers, twenty lines apart, which is how the
 * next person tuning this edits one and leaves the other.
 */
async function withDbRetry(op: () => Promise<unknown>): Promise<void> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= DB_WRITE_ATTEMPTS; attempt++) {
    try {
      await op();
      return;
    } catch (err) {
      lastErr = err;
      if (attempt < DB_WRITE_ATTEMPTS) await sleep(DB_RETRY_BASE_MS * attempt);
    }
  }
  throw lastErr;
}

/**
 * Put a running job back in the queue, keeping its video, after a delay.
 *
 * The delay is the point of the column and not a detail of it. The run that
 * just ended was abandoned rather than cancelled, and `RETRY_BACKOFF_MS` says
 * what that costs; starting again immediately is the least likely moment for
 * whatever stalled to have cleared, and on the upload phase it is actively
 * harmful, because the transfer this process gave up on is still running.
 *
 * Separate from `writeTerminalState` because that function reasons about
 * terminal outcomes ("the work is done but we could not record it", and a
 * reconcile that promotes a running row which HAS a report). Neither is true
 * here: there is no report, and the work is not done.
 *
 * A failure to write leaves the row `running`, which is the same safe landing
 * as the terminal path: the boot reconcile requeues a running job with no
 * report under the attempt cap, and the caller keeps the video for it. That is
 * why this throws rather than swallowing.
 *
 * `stage` is nulled to match what is true: no pipeline stage is running. The
 * PM's panel renders that as "Waiting to start", so a retry shows their
 * progress going backwards once before it resumes. That is a real cost and it
 * is chosen: the alternative is a queued row claiming to be analysing, which
 * is a lie the panel would faithfully display for as long as the row waited.
 *
 * The attempt cap is the CALLER's to check, not this function's. A second
 * caller that skipped it would get an uncapped requeue, and the runner's own
 * comment says what that costs: re-claimed on the next pass of the drain loop,
 * for ever, holding the queue the entire time.
 */
async function requeueForRetry(job: ReportJob): Promise<void> {
  await withDbRetry(async () => {
    // Read inside the retry, not outside: a write that lands on the second
    // attempt should date from when it landed, and the row's wait should start
    // then too.
    const requeuedAt = Date.now();
    const rows = await db
      .update(reportJobsTable)
      .set({
        status: "queued",
        stage: null,
        // The delay, and the reason this function can be the only writer of it
        // on this path: the row goes back to `queued` and the claim gate is
        // the next thing that reads it.
        //
        // ONE clock reading for both columns, so the row carries the offset
        // exactly rather than approximately. That is not tidiness: it is what
        // lets a test assert the delay by SUBTRACTING these two values rather
        // than comparing one of them against a clock it read for itself. An
        // exact difference pins the sign and the size together; a window
        // around a separately-read clock pins neither well and invites the
        // reader to argue about tolerances.
        notBefore: new Date(requeuedAt + RETRY_BACKOFF_MS),
        updatedAt: new Date(requeuedAt),
      })
      .where(
        and(
          eq(reportJobsTable.id, job.id),
          eq(reportJobsTable.status, "running"),
          // THE RUN WE CLAIMED, not merely "some running incarnation". A
          // deploy overlaps two processes: the new one boots, reconciles this
          // row and claims it, while the old one is still working. Without
          // this the old process's deadline would move a row the NEW process
          // owns back to `queued`, and since the claim filters on status
          // alone that row gets a third run with a fourth writer racing its
          // video. Matching the attempt count means only the run that wrote
          // it can move it.
          eq(reportJobsTable.attempts, job.attempts),
        ),
      )
      .returning({ id: reportJobsTable.id });

    // A WHERE that matches nothing succeeds, so without reading the result
    // this compare-and-swap could not report its own miss, and the caller
    // would skip `discardVideo` for a row no longer pointing at that video.
    // Throwing hands it to the catch that keeps the video and logs.
    if (rows.length !== 1) {
      throw new Error("requeue matched no running row for this attempt");
    }
  });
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
    const exhausted = !canRetryJob(job.attempts);
    // One reading per row, for the same reason as the runner's own requeue:
    // the two columns below then carry the offset exactly.
    const requeuedAt = Date.now();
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
          : {
              status: "queued",
              stage: null,
              // SAME delay as the runner's own requeue, and it is worth being
              // clear that this one is not about a stalled transfer: nothing
              // survives the process that was doing it. It earns its place a
              // second way. With `attempts` no longer ordering the queue, a
              // job requeued here is the oldest queued row and goes first, so
              // a video that kills the process by exhausting the 2GB plan
              // would take the next boot's whole drain with it before any
              // healthy upload got a turn.
              //
              // Be exact about what a minute buys, because the loose version
              // of this sentence is what someone would lean on to raise the
              // attempt cap. Concurrency is one and a report takes minutes, so
              // the window lets exactly ONE healthy job be claimed ahead of
              // the killer, not all of them: the next claim after that job
              // finishes sees the killer as the oldest claimable row. The cap
              // is what bounds the damage, at two boots. Raising it buys
              // another restart AND another round of this.
              notBefore: new Date(requeuedAt + RETRY_BACKOFF_MS),
              updatedAt: new Date(requeuedAt),
            },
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
