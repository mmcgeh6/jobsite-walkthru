import fs from "fs";
import path from "path";
import { and, asc, eq, inArray, isNull, isNotNull, lte, or } from "drizzle-orm";
import {
  db,
  reportJobsTable,
  canRetryJob,
  MAX_REPORT_JOB_ATTEMPTS,
  REPORT_JOB_FAILED_HOLDS_NO_REPORT,
  type ReportJob,
  type ReportJobStage,
} from "@workspace/db";
import { runReportPipeline } from "./report-pipeline";
import { GeminiDeadlineError } from "./gemini-errors";
import {
  isRetryableRunFailure,
  isTerminalRunFailure,
} from "./retryable-run-failure";
import {
  REFUSED_WALKTHROUGH,
  isRefusedWalkthroughMessage,
} from "./refused-walkthrough";
import { resolveVideoMimeType } from "./video-mime";
import { enforceFailedVideoRetention } from "./failed-video-retention";
import {
  archiveWalkthrough,
  isWalkthroughArchiveRunning,
} from "./walkthrough-archive";
import { VIDEOS_DIR } from "./storage-paths";
import { logger } from "./logger";
import { captureJobError } from "./observability";
import { driverError, CHECK_VIOLATION } from "./pg-error";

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
 * spent `ANALYSIS_TIMEOUT_MS` failing before this delay is added to it.
 *
 * THIS ARGUMENT NOW SIZES THE FIRST WAIT ONLY. `retryDelayMs` below doubles it
 * for each further failure, so the upper bound above is what keeps the FIRST
 * retry prompt, and the later waits are sized by a different question: whether
 * the budget outlives an incident. Read the two together before changing
 * either, because lowering this moves both.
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
 * How long a job requeued after its Nth run must wait before the next one.
 *
 * WHY THIS IS A CURVE AND NOT A CONSTANT. `RETRY_BACKOFF_MS` alone gave the
 * whole retry budget a span of one wait, because the cap was two: fail, wait a
 * minute, fail, done. Ninety seconds is shorter than a database incident, so a
 * report caught by one reached the cap and went `failed` having never had an
 * attempt outside the incident that killed it.
 *
 * BE PRECISE ABOUT WHICH INCIDENT, because the obvious one is not the one that
 * bites and the difference decides what a test has to drive. A database that is
 * GONE cannot spend this budget at all: `attempts` is incremented by the claim,
 * which is a write, so the claim throws and the row stays `queued`; and the
 * runner's own requeue is a write too, so when it fails the row stays `running`
 * and the reclaim collects it once the database is back. One clean outage
 * therefore costs one attempt, and always did survive.
 *
 * What burns the budget is a database that is UP AND SLOW. Statements reach the
 * pool's 30 second bound and raise `57014`, the requeue write succeeds, and two
 * of those fit inside ninety seconds. Recurrence does it too: two unrelated
 * blips in one report's life are two attempts.
 *
 * WHY DOUBLING, AND WHY THE FIRST WAIT IS UNTOUCHED. The first wait is still
 * exactly `RETRY_BACKOFF_MS`, which is the one the abandoned-upload argument
 * sized: a deadline leaves `files.upload` transferring with its own chunk
 * retries, and starting attempt 2 into that transfer is what made a retry more
 * likely to expire than the run that provoked it. Nothing about that path
 * changes. Only the waits a report reaches by failing REPEATEDLY grow, and by
 * then an abandoned transfer is not what is being waited on any more.
 *
 * The alternative was one longer flat wait, and it is worse where this product
 * is felt: it charges the analysis-deadline path, which is the common one, for
 * a window only the rare repeated failure needs.
 *
 * The other alternative was a second delay chosen by what failed. That is
 * rejected on the same ground as the requeue condition below: the two
 * populations are not mechanically distinguishable, so the branch would be a
 * guess, and a second policy drifts from the first.
 *
 * `attempts` on a row being requeued already counts the run that just ended, so
 * the first requeue asks with 1.
 *
 * CLAMPED AT BOTH ENDS, because both ends write a `not_before` the queue can
 * never reach and neither says anything when it does. Below 1, a fraction or a
 * negative gives a wait SHORTER than the base, which restores the immediate
 * re-claim this column exists to remove. Above, the exponent runs away: an
 * `attempts` of 40 asks for 2^39 minutes, which lands `not_before` past the
 * year 3000 and strands the row `queued` for ever.
 *
 * ANYTHING THAT IS NOT A USABLE FINITE NUMBER TAKES THE BASE. `NaN`, but also
 * `undefined`, `null`, a string and a bigint, because the signature says
 * `number` and the reason this guard exists at all is a caller that has not
 * read the signature. `Number.isFinite` is the test rather than
 * `Number.isNaN`, and the difference is the whole finding: `Number.isNaN` is
 * true only for `NaN` itself, so `undefined` walks past it into `Math.floor`
 * and comes out `NaN` anyway. That version was measured and it was a
 * regression, not a tightening.
 *
 * `+Infinity` is the one exception and it is answered FIRST, before any
 * arithmetic. It takes the ceiling, because it is the only invalid input where
 * the base would read as a bug: the largest input asking for the shortest wait,
 * while a merely enormous `1e308` asks for the longest. Answering it before the
 * arithmetic is also what keeps a bigint from throwing on its way through.
 *
 * THE UPPER CLAMP IS ON THE WAIT, NOT ON THE ATTEMPT, and that distinction is
 * the whole value of it. Bounding the input by `MAX_REPORT_JOB_ATTEMPTS` reads
 * as a ceiling and is not one: it moves the moment someone raises the cap,
 * which is the edit this file has just made once and invites again, and the
 * test asserting it was derived from the same constant so it could never fail
 * in that direction. `MAX_RETRY_DELAY_MS` is an absolute number pinned to a
 * literal, so raising the cap FLATTENS the tail instead of doubling it.
 *
 * Why four minutes. A wait should not outlast the work it is waiting for: the
 * worst COMPLETE run measured in production is 110.4s over 301MB of footage,
 * so this is already more than double a full run, and past it a project
 * manager watching a row that says "Waiting to start" is right to think it
 * died.
 *
 * Be exact about when it BINDS, because an earlier version of this line said it
 * already does. Under today's cap the last retryable attempt asks for exactly
 * this number, so `Math.min` is a tie and truncates nothing: no wait in
 * production is currently shortened by it. It starts binding at a cap of 5.
 * That is the point of writing it as an absolute rather than deriving it, but
 * it does mean the flattening is a promise about the next cap rather than a
 * description of this one.
 *
 * Neither end is reachable from the two callers in this file: both gate on
 * `canRetryJob` first and `attempts` is a NOT NULL integer. The clamp is here
 * because the function is EXPORTED, so the next caller is the one it is for,
 * and because a silent bad date is the worst way for that to be discovered.
 */
export const MAX_RETRY_DELAY_MS = 240_000;

export function retryDelayMs(attempts: number): number {
  if (attempts === Infinity) return MAX_RETRY_DELAY_MS;
  const completed = Number.isFinite(attempts)
    ? Math.max(1, Math.floor(attempts))
    : 1;
  return Math.min(MAX_RETRY_DELAY_MS, RETRY_BACKOFF_MS * 2 ** (completed - 1));
}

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
 * How often a run says it is still there.
 *
 * The only thing this number trades off is how quickly an abandoned row is
 * noticed against how many writes an ordinary run costs. Concurrency is one,
 * so at fifteen seconds a report that takes the worst measured 110s spends
 * seven single-row updates on saying so, which is nothing next to the ffmpeg
 * and Gemini work happening beside it.
 */
export const HEARTBEAT_INTERVAL_MS = 15_000;

/**
 * How long a `running` row may go unheard from before it is reclaimed.
 *
 * DERIVED FROM THE HEARTBEAT, not from how long a stage should take, and that
 * distinction is the card's second acceptance criterion rather than a
 * preference. A constant naming a stage's expected duration would have to be
 * guessed, would be wrong for a 30 second walkthrough and a 300MB one at the
 * same time, and would abandon work that was progressing perfectly well. Six
 * consecutive missed beats is a statement about this mechanism, which is
 * measurable, and it means the same thing for every video.
 *
 * Six rather than two or three because a miss is not evidence on its own. The
 * write is a database round trip on a box that also renders PDFs
 * synchronously, so one beat can be late for reasons that have nothing to do
 * with the job. Six is ninety seconds, against the "until somebody deploys"
 * this replaces.
 */
/**
 * THE POOL'S STATEMENT BOUND IS DERIVED FROM THIS WINDOW, so this constant is
 * no longer free to move on its own. `STATEMENT_TIMEOUT_MS` in `@workspace/db`
 * is set so that one statement cannot spend more than two of the six misses
 * this window allows, and `database-bounds.test.ts` asserts that arithmetic.
 * Lowering the interval or the multiplier here fails a test in a file an
 * editor of this line has no reason to open, which is the point of saying so
 * here.
 */
export const HEARTBEAT_STALE_AFTER_MS = 6 * HEARTBEAT_INTERVAL_MS;

/**
 * The rows a run of THIS job may write: the row, still running, same attempt.
 *
 * ONE PREDICATE FOR EVERY WRITER, because the guarantee is one: only the run
 * that claimed a row may change it. `attempts` is the run token, which it can
 * be because the claim increments it in the same compare-and-swap that takes
 * the row, so no two runs of one job ever carry the same value.
 *
 * What it defends against is a deploy, which overlaps two processes on
 * purpose. The old image is inside `runJob` while the new one boots,
 * reconciles the row and claims it as attempt N+1; the old image then finishes
 * and writes its outcome. Before this, `writeTerminalState` and `setStage`
 * matched on the id alone, so the old process would mark the NEW run succeeded
 * or failed and stamp its own report id over a run that had not produced one
 * yet. `requeueForRetry` already carried the guard; it was the only writer
 * that did.
 *
 * FIVE WRITERS, AND ONE OF THEM IS IN ANOTHER FILE. The four here are the
 * terminal write, the stage write, the heartbeat and both requeues. The fifth
 * is the pipeline's own stamp of `report_id` inside the report transaction
 * (`report-pipeline.ts`), which takes the token as an argument because it
 * cannot import this module. An earlier version of this paragraph said "every
 * writer" while that one matched on the id alone, and the overclaim is how it
 * went unnoticed: the sentence read as a guarantee and was a description of
 * four out of five.
 *
 * A write that matches nothing is not an error to swallow. It is the report
 * that this process no longer owns the row, and every caller here treats it
 * that way.
 */
function ownedByThisRun(job: Pick<ReportJob, "id" | "attempts">) {
  return and(
    eq(reportJobsTable.id, job.id),
    eq(reportJobsTable.status, "running"),
    eq(reportJobsTable.attempts, job.attempts),
  );
}

/**
 * Say, repeatedly, that this run is still here, until it is not.
 *
 * The returned function stops the timer and must be called on EVERY exit from
 * the run, which is why the caller puts it in a `finally`. That is what makes
 * the column mean what its schema comment says: heartbeat fresh exactly while
 * some process is inside `runJob` for this row. A timer that outlived a
 * finished run would keep a dead row looking alive for ever, which is the
 * failure this whole mechanism exists to end, reintroduced by its own
 * instrument.
 *
 * IT DOES NOT BOUND THE WORK, and reading it as a watchdog over the pipeline
 * is the mistake to avoid. A hung Gemini call leaves this process perfectly
 * able to write a heartbeat, so the row stays fresh and nothing reclaims it.
 * That case is bounded by `ANALYSIS_TIMEOUT_MS` instead, which already ships.
 * What a heartbeat detects is an OWNERLESS row, and the two ways to get one
 * are a process that died and a run that returned without writing a terminal
 * state, the second of which is reachable right here: the finalise catch below
 * deliberately leaves the row `running` when its outcome could not be
 * recorded, and before this that row waited for a deploy.
 *
 * A failure to write is logged once and the timer carries on. A single missed
 * beat is not evidence of anything, and `HEARTBEAT_STALE_AFTER_MS` allows six.
 * A LOST row is different and is reported: it means another process has taken
 * this job, so this run's own terminal write is going to match nothing too.
 */
function startHeartbeat(job: ReportJob): () => void {
  // Reported once per run, not once per beat: a lost row stays lost, and a
  // line every fifteen seconds for the rest of a ten minute pipeline is how
  // the one that matters gets scrolled past. `warned` is the same latch for
  // the other outcome, a write that errors, which is otherwise unbounded: a
  // database blip lasting a whole pipeline emits forty identical lines.
  let reported = false;
  let warned = false;

  // A beat is a round trip, and this guard is what stops a SLOW database
  // turning the beat timer into a pile-up. The pool now bounds each statement
  // at `STATEMENT_TIMEOUT_MS`, so the worst case is no longer unbounded: at
  // 30 seconds against a 15 second interval a single beat can overlap about
  // two others, not forty. The guard still earns its place, because two
  // concurrent beats per run against a pool of ten that also serves every
  // request on this instance is still a pile-up nobody needs, and the bound
  // is a ceiling rather than a promise about the common case. Skipping is
  // already the designed behaviour on the other side of the mechanism:
  // `HEARTBEAT_STALE_AFTER_MS` allows six misses. Same shape as the
  // watchdog's own guard next door.
  let beating = false;

  const beat = (): void => {
    if (beating) return;
    beating = true;
    void writeHeartbeat(job, () => {
      const first = !warned;
      warned = true;
      return first;
    })
      .then((owned) => {
        if (owned || reported) return;
        reported = true;
        logger.error(
          { jobId: job.id, attempt: job.attempts },
          "this job is no longer ours; another process has taken it and our result will be discarded",
        );
      })
      .finally(() => {
        beating = false;
      });
  };

  // unref'd for the same reason as every other timer here: a beat pending
  // during a shutdown must not hold the process open.
  const timer = setInterval(beat, HEARTBEAT_INTERVAL_MS);
  timer.unref();

  return () => clearInterval(timer);
}

/**
 * One beat. Answers whether this run still owns the row.
 *
 * Separate from the timer so both halves can be checked, because they fail
 * differently and neither failure is visible through the other. A beat with
 * the wrong WHERE writes a heartbeat onto somebody else's run, which is worse
 * than not writing one at all; a timer that never fires, or one the run
 * forgets to stop, leaves the column saying the opposite of what it means. A
 * test driving only the timer would accept any payload, and one driving only
 * the payload would accept a timer that never ran.
 *
 * `false` is a fact, not an error: the row moved on and this run has lost it.
 * A thrown database error is a different thing and is swallowed here, because
 * `HEARTBEAT_STALE_AFTER_MS` already allows six misses and failing the PM's
 * report over one of them would be the mechanism doing more damage than the
 * problem it watches for.
 */
export async function writeHeartbeat(
  job: Pick<ReportJob, "id" | "attempts">,
  // Answers "is this the first failed write of this run", so the caller owns
  // the latch and this function stays callable on its own. Defaults to
  // logging, because a direct call has no run to latch against.
  shouldWarn: () => boolean = () => true,
): Promise<boolean> {
  try {
    const rows = await db
      .update(reportJobsTable)
      .set({ heartbeatAt: new Date() })
      .where(ownedByThisRun(job))
      .returning({ id: reportJobsTable.id });
    return rows.length > 0;
  } catch (err) {
    if (shouldWarn()) {
      logger.warn({ err, jobId: job.id }, "could not record a job heartbeat");
    }
    // Not "we still own it", but the only answer that does not trigger the
    // caller's lost-row report on a blip. The caller only ever acts on false.
    return true;
  }
}

/**
 * A video younger than this is left alone by the startup sweep.
 *
 * The sweep runs after the server is already listening, so an upload could in
 * principle be mid-write when it runs. Deleting a PM's in-flight 500MB upload is
 * far worse than leaving an orphan until the next restart, and a 500MB upload
 * over jobsite cellular can legitimately take a long time.
 */
export const VIDEO_SWEEP_GRACE_MS = 60 * 60 * 1000;

/**
 * Shown to the PM in the browser, so it must never carry an exception message,
 * a file path, a database string or anything from Gemini. Every sibling route
 * already returns a fixed 500 for the same reason.
 *
 * IT NO LONGER TELLS THEM WHAT TO DO, and that is the change rather than a
 * shortening. Both of these used to end in "upload the video again", which was
 * the only recovery there was. There is a Retry control now, and whether it is
 * offered depends on whether the walkthrough is still stored, which is a fact
 * about NOW and this sentence is written once, at the moment of failure. A
 * stored instruction cannot stay true across that, so the row states what
 * happened and the panel states what to do.
 */
const GENERIC_FAILURE =
  "Something went wrong while building this report from your walkthrough.";

// Deliberately does NOT name a restart any more. Since a Gemini deadline spends
// the same `attempts` budget, this sentence is reachable for a job that a
// restart interrupted exactly once, and telling a PM their upload failed for a
// reason that did not happen is worse than telling them less.
// IT NO LONGER ASSERTS A COUNT, and that is a correction rather than a
// softening. A retried job starts one attempt below the cap, so a single deploy
// landing mid-run leaves the row `running`, the reclaim finds it exhausted, and
// this sentence told a project manager their walkthrough had failed too many
// times when it had never been analysed once. Deploys land on every merge here,
// so that is routine rather than an edge case. What is true either way is that
// processing stopped, and the panel is what says whether a retry is available.
const INTERRUPTED_FAILURE = "Processing stopped before this report was built.";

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
      // still counts).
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
 * leaves a row `running` for the reclaim when its finalising write will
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
      // STAMPED HERE, not left to the first beat. The heartbeat timer does not
      // fire until `HEARTBEAT_INTERVAL_MS` has passed, so a row claimed with
      // the value it happened to be carrying is unowned-looking for that whole
      // window: null for a first run, and for a re-run the stale value written
      // by the run that was just abandoned. Either one is what
      // `reclaimableRunning` matches, so a watchdog pass landing in the gap
      // would requeue a job that had just started, and the two processes on
      // one video that this column exists to prevent would be produced by the
      // claim that is meant to prevent them.
      heartbeatAt: now,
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

  // Before the first await, and stopped in the `finally` below whatever
  // happens. Both halves matter: started late, the window between the claim
  // and the first beat belongs to nobody; stopped anywhere but a `finally`, a
  // throw on any of the paths below leaves a timer telling the watchdog that
  // an abandoned row is alive.
  const stopHeartbeat = startHeartbeat(job);
  try {
    await runJobInner(job);
  } finally {
    stopHeartbeat();
  }
}

async function runJobInner(job: ReportJob): Promise<void> {
  let outcome: { reportId: number } | { error: string } | { requeue: true };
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
      // The run token travels with it, so that stamp refuses to land on a row
      // this run has lost. See `ownedByThisRun`: this is the fifth writer.
      jobAttempts: job.attempts,
      onStage: (stage) => setStage(job, stage),
    });
    outcome = { reportId };
  } catch (err) {
    // CLASSIFY BEFORE REPORTING, and this branch is the whole reason the
    // Gemini deadline can exist at all.
    //
    // Every other failure here is terminal. This paragraph used to add that
    // terminal meant the video was deleted a few lines below and never came
    // back, on the grounds that `failed` is final, the reclaim only ever looks
    // at `running` rows, and there was no retry endpoint and no control on a
    // failed row. The last two clauses are false now: `POST /api/jobs/:id/retry`
    // exists, the panel offers it, and a failed walkthrough is kept under the
    // budget in `failed-video-retention.ts`.
    //
    // The argument the paragraph was making survives the correction, which is
    // why it is corrected rather than deleted. A bare deadline would still cost
    // the PM a press and a second analysis, where a requeue costs neither: a
    // hung poll leaves the row `running` with the video on the mounted disk,
    // and the next boot requeues it with nobody having to notice.
    //
    // The cap is checked HERE rather than left to the claim query. The claim
    // gate delays a requeued job, it does not stop one: without this check an
    // uncapped requeue would keep coming back on the requeue delay for ever
    // instead of on the very next pass, which is slower to notice and no less
    // permanent.
    // `attempts` is incremented at claim, so the value on this row already
    // counts the run that just failed.
    //
    // NOTE this spends the same `attempts` budget as the reclaim, so every run
    // a deploy interrupts is one fewer deadline retry. The argument for sharing
    // one column lives on that column. Stated without a count deliberately: the
    // arithmetic version of this sentence was written against a cap of 2 and
    // went silently false the day the cap moved.
    // ONE condition for every bound, not one per bound. It began as the three
    // analysis phases sharing a budget; it now also covers a statement the
    // database aborted, because the pool bounds those too. The right answer is
    // identical in all of them: requeue, keep the video, spend one attempt.
    // Which bound fired rides along on the log line below and deliberately
    // does not appear in this test, because a discriminator the runner branches
    // on is a second policy waiting to drift from the first.
    //
    // WHAT THIS WIDENS, AND THE COST OF IT, said plainly because a reader
    // should not have to derive it. Before, only a Gemini deadline spent an
    // attempt this way; now any statement the database aborts does too.
    //
    // That widening used to be bounded badly. The cap was 2 and the wait was a
    // flat minute, so the whole budget fitted inside about ninety seconds and a
    // report meeting a slow database spent all of it inside one incident. The
    // budget is 4 starts now, spaced by `retryDelayMs`, so the waits alone span
    // about seven minutes. That is the fix, not a deferral.
    //
    // What it does NOT fix, and the honest limit of the trade: at the cap the
    // row still goes `failed`. This paragraph used to add that keeping the file
    // there bought nothing, because nothing consumed it and the product had no
    // retry control. Both halves have since moved: the walkthrough is kept
    // under a byte budget (`failed-video-retention.ts`) and a project manager
    // can press retry on it, so the cap costs a press rather than a second
    // drive to the jobsite.
    //
    // The reason this matters more than it reads. Gemini was already bounded,
    // so before the pool was, a run could stall inside any statement and stay
    // `running` for ever: the process is alive and writing heartbeats, so the
    // watchdog sees an owned row and leaves it alone, and concurrency is one,
    // so every report queued behind it waits with it. `retryable-run-failure.ts`
    // is what recognises that case, and it has to read the SQLSTATE through
    // drizzle's wrapper to do it.
    // RETRY WHAT WE CANNOT NAME, rather than ending it on the first failure.
    //
    // This used to require RECOGNISING the failure, and that was the wrong
    // shape rather than the wrong list. Both populations arrive as plain
    // errors with no code: an empty response from the analysis and a
    // connection that died under a query are indistinguishable mechanically.
    // So an infrastructure blip went terminal on attempt ONE, spending no
    // retry at all, and terminal deletes a 500MB walkthrough that cannot be
    // re-filmed and has no retry control anywhere in the product.
    //
    // The two ways to be wrong are not comparable, which is what settles it.
    // Retrying something genuinely broken costs one more attempt and one more
    // analysis call, bounded by `MAX_REPORT_JOB_ATTEMPTS` and spaced by
    // `retryDelayMs`, which widens that spacing with each failure. Not retrying something recoverable costs the project
    // manager another upload from a jobsite over cellular.
    //
    // THE CAP IS WHERE THIS STOPS, and that is what keeps it from becoming a
    // hoard. At the cap the row goes `failed` and the video is discarded
    // exactly as before, so a report that cannot succeed still frees its file.
    // That matters most in the case where the disk is the thing failing: a run
    // that ran out of space sheds its 500MB rather than holding it. A version
    // that kept the file at the cap was built first and was worse on precisely
    // that case, which is the one where holding hurts.
    // THE ONE FAILURE THAT DOES NOT GET THE BUDGET, and it is a carve-out from
    // the paragraph above rather than a competing rule. That paragraph's
    // argument is that retrying something broken costs one attempt while not
    // retrying something recoverable costs the PM a re-film, so retry by
    // default. It holds wherever the two are indistinguishable. Here they are
    // not: the provider answered with the code that means the file itself is
    // invalid, so the second attempt is not a cheap insurance policy, it is
    // three more trips to a provider that has already answered.
    //
    // Measured before this branch existed: 7m20s from upload to verdict, for
    // an answer the provider gave in 5 seconds. That total is the delay curve
    // rather than the work, 60 + 120 + 240 seconds of `retryDelayMs` around
    // four five-second verdicts, so what the PM waits is the backoff. The
    // queue is not held for all of it, because a requeue sets `not_before` and
    // the drain can claim something else in between; what is held is this
    // project manager's report.
    const refused = isTerminalRunFailure(err);
    if (canRetryJob(job.attempts) && !refused) {
      // No Sentry event: this is an expected, handled retry, and the runner
      // would otherwise report an error every time the mechanism WORKED.
      logger.warn(
        {
          jobId: job.id,
          attempt: job.attempts,
          // Only the Gemini deadline carries a phase. A statement the database
          // aborted has no equivalent, and inventing one would be the
          // discriminator the classifier deliberately does not offer.
          phase: err instanceof GeminiDeadlineError ? err.phase : undefined,
          // Three values, not two. Broadening the retry to anything under the
          // cap means most requeues are now failures nobody has classified,
          // and calling those `db-bound` would put a name on ENOSPC, a
          // malformed analysis response and a missing file alike. `unknown` is
          // the honest one, and it is the value an operator most needs to see
          // because it is the population this branch newly covers.
          reason:
            err instanceof GeminiDeadlineError
              ? "gemini-deadline"
              : isRetryableRunFailure(err)
                ? "db-bound"
                : "unknown",
        },
        "run stopped at a bound rather than at its work; requeueing with the video kept",
      );
      outcome = { requeue: true };
    } else {
      // The real error goes to the server log; the PM gets a fixed sentence.
      // Sentry gets the real error too — pino never forwards it, and this is
      // the failure the PM actually feels in the field. (ClickUp 86bba0335)
      logger.error({ err, jobId: job.id }, "Report generation failed");
      // EXCEPT for a refusal, which is an answer rather than a fault. Sentry
      // is where an operator learns that something is wrong with the product;
      // a walkthrough the provider cannot decode is the product working and
      // saying so, and one alert per bad recording trains the reader to ignore
      // the issue. `gemini.ts` already logs the provider's own reason on this
      // path, with the file handle, so nothing is lost that an operator can
      // act on. (ClickUp 86bbvan3g)
      if (!refused) captureJobError(err, "report_generation", job.id);
      // KEEP THE VIDEO, WHATEVER ENDED THE RUN.
      //
      // That heading used to read "when we gave up at a bound rather than on
      // the work", which described a split this branch stopped making before
      // the refusal existed and which the refusal now contradicts outright: a
      // provider verdict on the bytes is giving up ON the work, and the file
      // stays anyway.
      //
      // FOUR WAYS TO REACH HERE, not the two the list below enumerates. The
      // third is a statement Postgres aborted at the pool's own bound, which
      // spends its last attempt exactly like a deadline does; the fourth is
      // the refusal above, which spends none. The two written
      // out below are the Gemini-specific ones, kept because each names a
      // distinct unfairness; the other two share their conclusion and
      // need no separate argument.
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
      // destroyed, and the promise that a budget set too low costs an attempt
      // rather than the PM's upload is true at the cap as well as before it.
      //
      // THIS BRANCH NOW KEEPS THE FILE ON EVERY TERMINAL PATH, and it carries
      // no opinion about how long it survives. It was written as "at the cap"
      // when the cap was the only way to reach a terminal state; the refusal
      // above is terminal on attempt one and reaches this branch the same way.
      // What happens next is retention's call, not this one. For a refusal
      // that call is made a few lines below, in the same step, and its answer
      // is to hold the file for `REFUSED_WALKTHROUGH_HOLD_MS` inside a byte
      // budget of its own, then purge it when either bound runs out.
      //
      // Two paragraphs used to sit here arguing the split. The first claimed an
      // unconditional keep and described code this branch never ran; the second
      // corrected it to say the file survived only a failure
      // `isRetryableRunFailure` could NAME, and that the rest went because
      // nothing would ever read them. The observation under both is still true
      // and is why the split is gone rather than inverted: a dead socket
      // arrives indistinguishable from a data failure, so any list telling the
      // two apart is a guess, and a guess that decides whether a project
      // manager keeps their walkthrough is the wrong place for one.
      //
      // What changed underneath is that something reads a kept file now.
      // `failed-video-retention.ts` bounds the whole population in BYTES rather
      // than by which error arrived, and a retry control spends it. That
      // answers the objection the old split was built on, which was the disk: a
      // run that failed because the volume was full sheds its 500MB when the
      // budget evicts it, rather than because we recognised the error.
      //
      // `isRetryableRunFailure` STILL DECIDES NOTHING, and saying so is the
      // point. A first version of this comment claimed it chose the branch
      // above; it does not, and it did not even before the branch grew a
      // second condition. Requeue versus terminal is `canRetryJob(attempts)`
      // AND `isTerminalRunFailure`, and this paragraph said "`canRetryJob`
      // alone" for exactly as long as that was true. The classifier's only
      // reader is the `reason` field on the requeue's log line, which is worth
      // keeping because it is the one place an operator can tell a bound from
      // a data failure. A reader who deletes it as dead will lose that and
      // nothing else.
      //
      // The two predicates are NOT each other's negation and must not be
      // merged: an unnamed failure answers false to both, which is what keeps
      // the retry default. `retryable-run-failure.ts` carries the argument and
      // a test pins it.
      outcome = { error: refused ? REFUSED_WALKTHROUGH : GENERIC_FAILURE };
    }
  }

  let recorded: RecordedTerminalState | undefined;
  try {
    if ("requeue" in outcome) await requeueForRetry(job);
    else recorded = await writeTerminalState(job, outcome);
  } catch (err) {
    // The work is done and its outcome is not recorded. Leaving the row as
    // `running` is the safe failure: the reclaim promotes a running job that
    // has a report to succeeded rather than re-running it, so this cannot
    // produce a second report for one upload.
    //
    // TWO WAYS TO GET HERE, and only one of them is a fault. A write that
    // genuinely failed is the blip this path was built for; a failure write
    // REFUSED by its own `report_id IS NULL` guard is the guard working, on a
    // run that finished its report and then threw. The landing is identical
    // and deliberately so, and the thrown message is the only thing that
    // separates them, which is why it names both. Hence "did not record"
    // rather than "could not": the second case is a decision, not a failure.
    //
    // KEEP the video. The row still says `running`, so the reconcile will
    // either promote it or requeue it, and a requeued job with no video fails
    // immediately on ENOENT. Deleting here would turn a recoverable database
    // blip into a lost upload. Raised by cross-model review.
    //
    // The reconcile does NOT reclaim the file: `reconcileInterruptedJobs`
    // never deletes a video (see its own docblock), so what frees this one is
    // `sweepOrphanedVideos` on its hourly timer, once the row is no longer
    // `queued` or `running` and the file is past its mtime grace. An earlier
    // version of this comment credited the reconcile with the delete.
    logger.error(
      { err, jobId: job.id, videoPath: job.videoPath },
      "did not record the final state of a finished job; keeping its video for the reclaim",
    );
    captureJobError(err, "job_finalize", job.id);
    return;
  }

  // A BRANCH, not an unconditional call that happens to be unreachable on the
  // requeue path. Keeping the video is the point of that path, so the decision
  // is written where a reader looks for it.
  //
  // ON WHAT WAS RECORDED, never on the outcome this function asked for, and
  // that distinction is the whole of it. `writeTerminalState` promotes a
  // failure write to `succeeded` when the row already carries a report, so a
  // run that threw after committing arrives here having asked for `failed` and
  // recorded `succeeded`. Branching on the request would hand that finished
  // report's walkthrough to retention, which only ever looks at `failed` rows,
  // so nothing would free it again.
  //
  // A FAILURE NO LONGER DISCARDS. `keepVideo` used to sit here, keeping the
  // file only for a failure `isRetryableRunFailure` could name, and it is gone
  // rather than inverted: retention owns a failed walkthrough's lifetime now,
  // so a second rule here could only disagree with it. Retention bounds the
  // rest in bytes and drops a refusal, which is the one case where the error
  // DOES decide, and it decides there rather than here. What
  // that buys the project manager is a retry instead of a second drive to the
  // jobsite.
  if (recorded === "succeeded") {
    // THE ARCHIVE GOES HERE, one statement before the unlink that has always
    // removed this file, because this is the last moment the footage exists.
    //
    // AWAITED, AND IT CANNOT REJECT. `archiveWalkthrough` returns an outcome
    // rather than throwing, by contract, for the same reason the sweep below is
    // wrapped: a rejection out of this function reaches `drain`'s catch and
    // stops the loop for `DRAIN_RETRY_MS`. The `.catch` is belt and braces
    // against that contract being broken by a later edit, and it deliberately
    // does not change the unlink that follows.
    //
    // THE REPORT ID COMES FROM THE OUTCOME, NEVER FROM `job.reportId`, and a
    // test caught this being the other way round. `job` is the row as it was
    // CLAIMED; the pipeline stamps `report_id` on the database row inside its
    // own transaction and never writes it back to this object, so
    // `job.reportId` is null here for every ordinary success. Reading it would
    // have made the archive dead code that shipped green.
    //
    // The one success this misses is the promotion: a run that committed its
    // report and then threw asks for `failed` and is recorded `succeeded` by
    // the guard in `writeTerminalState`, which returns the state without the
    // id. That walkthrough is not archived. It is left rather than chased
    // because widening the terminal write's return value to carry an id would
    // reshape the state machine ninety tests are pinned to, for a run that has
    // already thrown once.
    const archivableReportId = "reportId" in outcome ? outcome.reportId : null;
    if (archivableReportId !== null && isWalkthroughArchiveRunning()) {
      await archiveWalkthrough({
        jobId: job.id,
        reportId: archivableReportId,
        videoPath: job.videoPath,
        originalFilename: job.originalFilename,
      }).catch((err: unknown) => {
        logger.warn(
          { err, jobId: job.id },
          "the walkthrough archiver threw, which it is contracted not to do; discarding the video as usual",
        );
      });
    }
    discardVideo(job);
  }

  // The queue is not waiting on this and it must not be able to break it: a
  // rejection out of here reaches `drain`'s catch, which stops the loop for
  // `DRAIN_RETRY_MS`. The hourly sweep runs the same pass, so the cost of
  // losing this one is that the budget is enforced late rather than not at all.
  if (recorded === "failed") {
    // BEFORE THE PASS THAT CAN UNLINK IT, and off the terminal write's critical
    // path, which is why it is here rather than beside the classification: a
    // stat must never cost the project manager their failure row.
    //
    // WHY THESE FOUR. A refusal can be wrong, and once the hold expires the
    // file is gone, so this line is the only thing left to tell a wrong
    // refusal from a real one. The size says whether the upload arrived whole,
    // the name says what the phone called it, and the two labels together say
    // whether our own fallback relabelled a recording into something the
    // provider then rejected.
    //
    // THE NAME IS HERE ON PURPOSE, and it does not contradict `gemini.ts`
    // keeping it from the provider: that boundary is about what a third party
    // is told, and this is our own log, which already carries the jobsite
    // folder from the archive. The stat is deliberately unguarded, unlike the
    // two other readers of this column, because its answer is a number for
    // this line and never a path to act on.
    if ("error" in outcome && isRefusedWalkthroughMessage(outcome.error)) {
      const sizeBytes = await fs.promises
        .stat(job.videoPath)
        .then((stat) => stat.size)
        .catch(() => null);
      logger.warn(
        {
          jobId: job.id,
          sizeBytes,
          originalFilename: job.originalFilename,
          suppliedMimeType: job.mimeType,
          resolvedMimeType: resolveVideoMimeType(
            job.mimeType,
            job.originalFilename,
          ),
        },
        "the provider refused this walkthrough; recording what was sent before retention purges it",
      );
    }

    try {
      await enforceFailedVideoRetention();
    } catch (err) {
      logger.warn(
        { err, jobId: job.id },
        "could not enforce the failed walkthrough budget after a failure; the sweep will",
      );
    }
  }
}

/**
 * Write the terminal row, retrying a couple of times.
 *
 * The realistic failure here is a brief database blip, and the consequence of
 * giving up on the first one is a job that reads as in-progress forever to the
 * PM watching it.
 *
 * GUARDED ON THE RUN, and this is the writer the card names. Matching on the
 * id alone meant a run the reclaim had already given up
 * on could still land its outcome on somebody else's attempt: a terminal
 * status over a run that is mid-pipeline, a report id stamped on a row that
 * has not produced one, and then `discardVideo` deleting a file the live run
 * is reading. `requeueForRetry` has carried this guard since it was written;
 * this one predates it and did not.
 *
 * Matching nothing throws, rather than returning quietly. The caller's catch
 * is already the right place for it: it keeps the video and logs, which is
 * exactly what a run that has lost its row should do.
 *
 * AND THE FAILURE ARM WILL NOT OVERWRITE A ROW THAT HAS A REPORT. Same clause
 * as the requeue's, for the same reason, on the other terminal path: the
 * pipeline stamps `report_id` inside the transaction that inserts the report
 * and keeps working, so a database error after that commit reaches the runner's
 * catch with a complete report already on the row. Be exact about the size of
 * that population rather than saying "the last step can throw": `renderOnce`
 * catches everything from the render itself and falls back to the stored file,
 * so what is left uncaught is a failed SELECT in `readPdfState`. Narrow, and
 * the consequence is not: at the cap the row went `failed` while carrying a
 * real report id, nothing corrected it afterwards because the reconcile only
 * ever reads `running` rows, and the PM was left with a finished report
 * labelled a failure. The obvious response to that is to upload the
 * walkthrough a second time, which costs a jobsite cellular upload and a
 * second analysis and yields two reports for one walkthrough.
 *
 * ONLY the failure arm. The success arm SETS `report_id` on a row the pipeline
 * has already stamped, so the same clause there would refuse every successful
 * run: the write would match nothing, throw, and the caller would keep a video
 * it should have discarded. Both directions are pinned in the tests.
 *
 * A REFUSAL RECORDS THE TRUTH RATHER THAN LEAVING THE ROW `running`, and that
 * is the part worth reading before changing any of this. Refusing and throwing
 * was built first, on the reasoning that the reconcile's promotion arm already
 * handles a `running` row that has a report, so the existing recovery could
 * own it. It does, in about 105 seconds. The problem is what a `running` row
 * costs while it waits, and what happens if that promotion never lands:
 *
 *   `generationInProgress` counts `queued` and `running`, and BOTH disk
 *   reclaimers gate on it, so a stuck row disarms the orphan sweep and the
 *   strip sweep entirely rather than delaying them.
 *   `sweepOrphanedVideos` keeps the same status pair, so the row protects its
 *   own 500MB walkthrough for as long as it sits there, and
 *   `KEPT_VIDEO_CEILING_MS` does not bound that case, because that ceiling
 *   assumes the row has LEFT `queued` and `running`.
 *   `ACTIVE_JOB_STATUSES` refuses to delete the jobsite, and
 *   `DELETE /api/jobs/:jobId` takes only a `failed` row, so the PM sees a
 *   frozen card they cannot dismiss.
 *
 * The watchdog's pass logs its own failure and is not retried, so a promotion
 * that keeps failing leaves every one of those permanent. Trading a wrong
 * terminal state for a global cleanup kill switch is not a fix. So this writes
 * the promotion itself, in the same statement pair, from the process that just
 * discovered the fact: the guard's refusal IS the knowledge that a report
 * exists. It is the reconcile's own policy, applied 105 seconds earlier by
 * the one process that cannot be wrong about it.
 *
 * THERE ARE TWO REFUSALS NOW, and only one of them is this WHERE. The database
 * keeps the same rule as `report_jobs_failed_holds_no_report`, and a constraint
 * says no by RAISING rather than by matching nothing. That difference is the
 * whole reason the write below is wrapped: left to raise, the violation would
 * spend the retry budget on a refusal that is deterministic and then land in
 * the finalize catch, which is the `running` row this docblock has just spent
 * twenty lines arguing against. The wrapper reads that one constraint as the
 * miss it is and falls through to the same promotion. Anything else rethrows.
 *
 * WHAT `report_id IS NOT NULL` DOES NOT PROVE, raised by cross-model review.
 * It proves a report row and its findings committed, because the stamp is
 * inside that transaction. It does not prove the findings' SCREENSHOTS are
 * still on disk, and it never will: this function reads a column, and the files
 * are on a disk it does not touch.
 *
 * The one path that used to make that gap real is closed at its source rather
 * than here: `report-pipeline.ts` no longer deletes a report's screenshots when
 * its save's commit outcome is unknown, so the report this promotes is no
 * longer damaged by the same dropped connection that promoted it. The argument
 * for that, and what it does and does not buy, is stated once at the `save`
 * declaration in that file rather than repeated here.
 *
 * That is a narrowing, not a guarantee, and the difference matters to anyone
 * reading this to size a change: a directory can still be lost to something
 * outside the pipeline's catch, and this function would still promote the
 * report. Which is correct. Verifying assets here would be worse, not more
 * complete: refusing to promote a damaged report leaves the row `running`,
 * which is the global kill switch above.
 */
async function writeTerminalState(
  job: Pick<ReportJob, "id" | "attempts">,
  outcome: { reportId: number } | { error: string },
): Promise<RecordedTerminalState> {
  const succeeding = "reportId" in outcome;
  // ONE `owned` expression composed two ways, rather than two calls. The arms
  // now differ by exactly the clause that is the point, and each is pinned
  // WHOLE in the tests: splitting a shared expression is how the failure arm
  // lost the full-text assertion that used to cover both of them, which let
  // `or` in place of `and`, and dropping `owned` outright, pass the suite.
  const owned = ownedByThisRun(job);
  const where = succeeding
    ? owned
    : and(owned, isNull(reportJobsTable.reportId));

  return await withDbRetry(async (): Promise<RecordedTerminalState> => {
    // BUILT INSIDE THE ATTEMPT, for the reason `requeueForRetry` states about
    // its own clock reading: a write that lands on the third attempt should
    // date from when it landed, not from up to 750ms earlier. It was hoisted
    // out of the loop before the promotion below existed, and the two writes in
    // this one function then disagreed about the rule.
    const values = succeeding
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
    // A CHECK VIOLATION IS THE SAME FACT AS A MISS HERE, and it has to land in
    // the same place.
    //
    // The database now refuses a row recorded as failed while it holds a
    // report, which is the rule the WHERE above already keeps. The two are not
    // interchangeable in HOW they say no: the WHERE matches nothing and returns
    // an empty result, while the constraint raises. Left to raise, it would
    // leave `withDbRetry` spending three attempts on a refusal that is
    // deterministic, exactly the waste this function's design note argues
    // against, and then throw into the finalize catch, which leaves the row
    // `running`. That is the global kill switch described at the top of this
    // docblock, reached through the mechanism added to prevent a lesser fault.
    //
    // So a violation of THAT constraint, on the failure arm only, is read as
    // the miss it is and falls through to the promotion below, which is the
    // correct outcome and the one the WHERE miss already gets. Anything else
    // rethrows: another constraint, another code, or the success arm, whose
    // values cannot violate this rule and whose failure is a real fault.
    //
    // It cannot fire against today's writers, since the WHERE excludes the row
    // before the constraint is evaluated. It is here for the third writer,
    // because the point of the constraint is that such a writer will exist and
    // will not know about the guard.
    let rows: { id: number }[];
    // Whether the DATABASE refused, rather than the WHERE matching nothing.
    // The two mean the same fact and take the same path from here, and they are
    // still worth telling apart in the log below: a WHERE miss is this guard
    // working, and a refusal is a writer that got past the guard and was caught
    // by the table. That second event is the only thing this constraint exists
    // to produce, and reported under the same sentence as routine correct
    // behaviour it would never be read.
    let refusedByConstraint = false;
    try {
      rows = await db
        .update(reportJobsTable)
        .set(values)
        .where(where)
        .returning({ id: reportJobsTable.id });
    } catch (err) {
      const driver = driverError(err, (code) => code === CHECK_VIOLATION);
      if (
        succeeding ||
        driver?.constraint !== REPORT_JOB_FAILED_HOLDS_NO_REPORT
      ) {
        throw err;
      }
      refusedByConstraint = true;
      rows = [];
    }
    // A WHERE that matches nothing succeeds, so without reading the result
    // this write could not report its own miss. Same shape, and the same
    // reason, as the requeue's check below.
    if (rows.length === 1) return succeeding ? "succeeded" : "failed";

    // The success arm has one way to miss: this run lost its row. Nothing here
    // can repair that, and the caller's catch is the right landing.
    if (succeeding) {
      throw new Error("terminal write matched no running row for this attempt");
    }

    // THE FAILURE ARM HAS TWO, and only one of them is a fault. Either the run
    // lost its row, or the guard above refused because a report is already
    // committed. Both are answered by the same statement, which is why there is
    // no second read to tell them apart: promoting requires only that the row
    // is still ours AND carries a report, so a run that lost its row matches
    // nothing here too and falls through to the throw.
    //
    // IN THE SAME `withDbRetry` ATTEMPT, deliberately. A refusal is
    // deterministic, so retrying the failure write could never satisfy it: the
    // retry budget exists for a blip, and spending it on a predicate that will
    // never be true again is waste the caller pays for in worker time.
    //
    // `report_id` is not set, because the row already carries the right one and
    // this process never learned its value: the pipeline threw, so the outcome
    // it handed back is an error rather than a report id.
    const promoted = await db
      .update(reportJobsTable)
      .set({
        status: "succeeded",
        stage: null,
        error: null,
        updatedAt: new Date(),
      })
      .where(and(owned, isNotNull(reportJobsTable.reportId)))
      .returning({ id: reportJobsTable.id });
    if (promoted.length !== 1) {
      // TWO MESSAGES, because the two arrivals here mean different things and
      // the sentence has to survive being read at 2am. A WHERE miss followed by
      // a promotion miss really does say the run lost its row and committed
      // nothing. A CONSTRAINT refusal followed by a promotion miss cannot say
      // that: the refusal is proof a report IS committed, so the row moved on
      // between the two statements and the watchdog will promote it.
      throw new Error(
        refusedByConstraint
          ? "the database refused the failure write because a report is committed, and the row moved on before it could be promoted"
          : "terminal write matched no running row for this attempt, and the run had committed no report",
      );
    }
    // WARN AND NO SENTRY EVENT, matching the requeue branch above rather than
    // the finalize catch below. Something did go wrong, after the report was
    // committed, and an operator should be able to find it; but the mechanism
    // WORKED, and an alert that fires on correct behaviour is how the real
    // `job_finalize` case stops being read.
    logger.warn(
      { jobId: job.id, attempt: job.attempts, refusedByConstraint },
      refusedByConstraint
        ? "a writer reached the failure write past its own guard and the database refused it; recorded as succeeded rather than failed"
        : "a run failed after committing its report; recorded as succeeded rather than failed",
    );
    return "succeeded";
  });
}

/**
 * What the terminal write actually RECORDED, which is not what it was asked to.
 *
 * The caller has to branch on this rather than on the outcome it handed in, and
 * the reason is the promotion twenty lines above: a run whose pipeline threw
 * after its report committed asks for `failed` and gets `succeeded`. Reading
 * the request instead of the answer means the walkthrough of a finished report
 * is kept for ever by retention, and retention is then asked to judge a row
 * whose status is not `failed` at all, so nothing would ever free it.
 *
 * Narrow, and worth a return type rather than a comment: the population is a
 * failed SELECT in `readPdfState` after the pipeline's own commit, which is
 * exactly the shape that gets found in production rather than in a suite.
 */
type RecordedTerminalState = "succeeded" | "failed";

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
async function withDbRetry<T>(op: () => Promise<T>): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= DB_WRITE_ATTEMPTS; attempt++) {
    try {
      return await op();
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
 * just ended was abandoned rather than cancelled, and `retryDelayMs` says what
 * that costs, which is `RETRY_BACKOFF_MS` on the first requeue and more on
 * each one after it; starting again immediately is the least likely moment for
 * whatever stalled to have cleared, and on the upload phase it is actively
 * harmful, because the transfer this process gave up on is still running.
 *
 * Separate from `writeTerminalState` because that function reasons about
 * terminal outcomes ("the work is done but we could not record it", and a
 * reconcile that promotes a running row which HAS a report). Neither is true
 * here: there is no report, and the work is not done.
 *
 * A failure to write leaves the row `running`, which is the same safe landing
 * as the terminal path: the reclaim requeues a running job with no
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
        notBefore: new Date(requeuedAt + retryDelayMs(job.attempts)),
        updatedAt: new Date(requeuedAt),
      })
      // AND ONLY IF THIS RUN NEVER PRODUCED A REPORT.
      //
      // The pipeline stamps `report_id` INSIDE the transaction that inserts
      // the report, and it keeps working afterwards: `ensureFreshPdf` runs
      // after that commit and can throw on a database error of its own. So a
      // failure reaching the catch does not mean nothing was created, and
      // requeueing there would run the whole pipeline a second time and leave
      // the project manager with two reports for one walkthrough, plus a
      // second analysis charge.
      //
      // Cheap to get wrong and easy to miss, because the window is small and
      // the ordinary failure is well before the commit. The guard is a clause
      // rather than a read: a separate SELECT would be its own race.
      //
      // When it matches nothing the caller's existing miss path takes over,
      // which leaves the row `running` with its video intact. That is the
      // right landing: the reconcile promotes a running job that already has a
      // report rather than re-running it, so the work is not lost.
      .where(and(ownedByThisRun(job), isNull(reportJobsTable.reportId)))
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
 *
 * Guarded on the run like every other writer, and here the guard is about what
 * the PM reads rather than about correctness of the state machine. An
 * abandoned run still walking through its stages would otherwise write
 * "Extracting screenshots" over a row a new process has already put back in
 * the queue, so the panel would show a job progressing that nothing is
 * working on. Silent when it matches nothing, because that is the same
 * non-event as a failed write: the run has lost its row and the terminal
 * write is about to say so properly.
 */
async function setStage(
  job: Pick<ReportJob, "id" | "attempts">,
  stage: ReportJobStage,
): Promise<void> {
  try {
    await db
      .update(reportJobsTable)
      .set({ stage, updatedAt: new Date() })
      .where(ownedByThisRun(job));
  } catch (err) {
    logger.warn({ err, jobId: job.id, stage }, "could not record job stage");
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
 * The `running` rows nobody is working on any more.
 *
 * Exported and pinned as rendered SQL for the reason `claimableNow` and
 * `heldBack` are: this condition sits in a SELECT and in an UPDATE that the
 * runner's recording fake reports on differently, and it decides whether work
 * is taken away from a process that is still doing it. Getting it wrong in one
 * direction leaves the stuck row this card exists to reclaim, and in the other
 * puts two processes on one video.
 *
 * A NULL HEARTBEAT IS NOT ENOUGH ON ITS OWN, and the first version of this
 * said it was. `isNull` has to be spelled out at all because SQL comparison
 * against null is null rather than true, so a bare `heartbeat_at <= cutoff`
 * silently excludes exactly the rows with the strongest claim to being
 * abandoned. But treating a null as unconditionally reclaimable puts two
 * processes on one video on the deploy that adds the column, and three
 * reviewers found the same sequence independently:
 *
 *   Migrations run before the new image goes live, so the OLD image serves for
 *   several minutes against the new schema. It names this column nowhere, so
 *   every job it CLAIMS in that window lands `running` with a null. The
 *   migration's backfill cannot help: it stamps the rows running at one
 *   instant, and these are claimed after it. The new image then boots, sees a
 *   null, requeues a job the old image is actively running, and the old image
 *   goes on to write its outcome and delete the video the new run is reading.
 *
 * So the null arm falls back to `updated_at`, which the old image DOES stamp,
 * at its claim and at every stage change. That is not a heartbeat and is not
 * being promoted to one: it moves only on real transitions, so a row three
 * minutes into a Gemini analysis stops moving it. It does not need to be a
 * heartbeat, because it governs only rows with no heartbeat at all, and after
 * this deploy the sole way to be one of those is to have been claimed by an
 * image that no longer exists. Its imprecision is bounded by the deploy
 * window; unconditional reclaim was not bounded by anything.
 *
 * The backfill stays, as the belt to this brace: it covers the rows already
 * running when the migration lands, which is the population whose `updated_at`
 * may be the oldest.
 *
 * WHAT IS STILL OPEN ON THE TRANSITIONAL DEPLOY, said plainly rather than
 * implied. `updated_at` moves at a claim and at a stage change, and a Gemini
 * analysis can sit in one stage for minutes, so an old-image run in that state
 * reaches this gate with a null heartbeat and an `updated_at` past the cutoff
 * and IS reclaimed while it is running. That is not a regression: the version
 * this replaces reclaimed EVERY running row unconditionally, so it did the
 * same thing on every deploy that landed mid-generation, and did it to rows
 * this one now protects. One deploy is exposed to a shrinking version of an
 * existing hazard, and from the second deploy onward every running row carries
 * a heartbeat and the null arm is unreachable in production.
 *
 * A beat is also not MONOTONIC: each writes the clock it read before its round
 * trip, so a delayed one can land after a newer one and move the column
 * backwards by up to an interval. Six of them is the window precisely so one
 * misordered write cannot decide anything.
 */
export function reclaimableRunning(cutoff: Date) {
  return and(
    eq(reportJobsTable.status, "running"),
    or(
      and(
        isNull(reportJobsTable.heartbeatAt),
        lte(reportJobsTable.updatedAt, cutoff),
      ),
      lte(reportJobsTable.heartbeatAt, cutoff),
    ),
  );
}

/**
 * Clear out jobs left `running` by a run that is not coming back.
 *
 * Called at startup AND on a timer. It used to be startup only, and the name
 * still says "interrupted" because that is what it recovers, but a restart is
 * no longer the only way to get one. The case that forced the timer is in this
 * very file: the finalise catch below deliberately leaves a row `running` when
 * the work finished and the write did not land, and the process carries on
 * perfectly healthy. Nothing was ever coming for that row. A PM watched a bar
 * that would move again when somebody happened to deploy.
 *
 * WHAT DECIDES IS THE HEARTBEAT, not the age of the row and not the stage it
 * claims to be in. A row is reclaimable when no process has said it owns it
 * for `HEARTBEAT_STALE_AFTER_MS`. That is a fact about this mechanism rather
 * than a guess about how long a video should take, which is what lets the same
 * number be right for a thirty second walkthrough and a 300MB one.
 *
 * IT IS ALSO THE HALF THAT FIXES THE DEPLOY OVERLAP, together with
 * `ownedByThisRun`. This used to take every `running` row unconditionally, so
 * the new image's boot reconcile requeued rows the old image was still working
 * on, every single deploy. Now the old image's beats protect its rows until it
 * actually stops.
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
 *
 * IT NEVER DELETES A VIDEO, and that is a decision this pass reversed. Both
 * arms used to call `discardVideo`. On a timer that is a destructive act taken
 * on a SUSPICION: the row is reclaimable because nobody has spoken for it in
 * ninety seconds, which is not proof the owner is gone, and the phase in which
 * a run holds `report_id IS NULL` is exactly the phase in which it is reading
 * the video. Deleting there costs a PM their 500MB jobsite upload, which is
 * the most expensive thing in this product and which the deadline path a few
 * hundred lines up already refuses to destroy at the same attempt cap. The two
 * are now symmetric. `sweepOrphanedVideos` is the single reclaimer, and its
 * hour of mtime grace is what makes it safe to do while a run may still be
 * reading. The cost is that it runs at boot only, so a reclaimed job's video
 * survives until the next one; deploys land on every merge here, and the
 * alternative was a delete nobody can prove is safe.
 *
 * What it does NOT reach: the Gemini file uploaded by a process that died. The
 * delete lives in that call's own `finally` and dies with the process, so the
 * copy on Gemini's side outlives the job and is left to Gemini's own expiry.
 * Requeueing uploads the video again under a new name, so nothing here can
 * find the old one to clean up. Stated rather than fixed, because the only
 * thing that could fix it is recording the remote name before the call and
 * that belongs to the upload, not to this.
 */
export async function reconcileInterruptedJobs(): Promise<{
  recovered: number;
  requeued: number;
  failed: number;
}> {
  // ONE cutoff for both statements below. Read twice, a row could be fresh for
  // the first and stale for the second, which would put it in neither set on
  // the pass that should have caught it and leave it for the next one.
  const cutoff = new Date(Date.now() - HEARTBEAT_STALE_AFTER_MS);

  const recoveredRows = await db
    .update(reportJobsTable)
    .set({ status: "succeeded", stage: null, updatedAt: new Date() })
    .where(and(reclaimableRunning(cutoff), isNotNull(reportJobsTable.reportId)))
    .returning({ id: reportJobsTable.id });

  const interrupted = await db
    .select()
    .from(reportJobsTable)
    .where(and(reclaimableRunning(cutoff), isNull(reportJobsTable.reportId)));

  let requeued = 0;
  let failed = 0;
  for (const job of interrupted) {
    const exhausted = !canRetryJob(job.attempts);
    // One reading per row, for the same reason as the runner's own requeue:
    // the two columns below then carry the offset exactly.
    const requeuedAt = Date.now();
    // PER ROW, because the counts this returns are what makes the caller kick
    // the runner. A single row's write throwing used to reject the whole pass,
    // so rows already requeued earlier in this loop were left `queued` with
    // nobody told to claim them: the stuck row this function exists to end,
    // produced by the function itself. The next pass cannot recover them
    // either, since they are no longer `running`.
    let rows: { id: number }[];
    try {
      rows = await db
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
                // Be exact about what the wait buys, because the loose
                // version of this sentence reads as a licence to raise the
                // attempt cap freely. Concurrency is one and a report takes
                // minutes, so a one minute window lets exactly ONE healthy job
                // be claimed ahead of the killer, not all of them: the next
                // claim after that job finishes sees the killer as the oldest
                // claimable row. The cap bounds the damage, and it is 4 boots
                // now rather than 2.
                //
                // What makes that affordable is that the wait is no longer
                // flat. `retryDelayMs` doubles it, so the later windows are
                // wider. Be honest about the size of that: throughput here is
                // bounded by how long a REPORT takes, not by the window, and
                // the worst complete run measured is 110.4s, so 240s lets about
                // two healthy jobs through where 60s let one. Two boots are
                // bought with roughly one extra healthy report, which is a real
                // trade and a narrow one.
                //
                // AND THIS SPACING IS NOT WHAT A CRASH ACTUALLY GETS. A process
                // killed mid-run leaves its row `running` with a heartbeat at
                // most one interval old, and the reconcile requires
                // `reclaimableRunning`, so the boot pass usually walks straight
                // past it. The watchdog takes it once the heartbeat goes stale,
                // and `not_before` is stamped from THAT moment. Real crash to
                // crash spacing is the restart plus `HEARTBEAT_STALE_AFTER_MS`
                // plus this delay. Safer than the number above, but the number
                // above is what a future editor would reason from.
                notBefore: new Date(requeuedAt + retryDelayMs(job.attempts)),
                updatedAt: new Date(requeuedAt),
              },
        )
        // THE ROW AS IT WAS READ, which is more than the run token. This runs
        // on a timer now, so the select above and this write are two
        // statements with a gap between them, and the gap is exactly long
        // enough for the owner we decided was gone to come back. Three facts
        // decided this row was abandoned, and all three are rechecked here:
        //
        //   the run token, so a replacement attempt is never written by us
        //   and a terminal state is never reopened;
        //
        //   `reclaimableRunning`, so a heartbeat landing in the gap saves its
        //   own run. That is what makes a database blip recoverable rather
        //   than fatal: the beats fail, the row goes stale, and the first
        //   beat to land after recovery beats this write to the row;
        //
        //   `report_id IS NULL`, so a pipeline that committed in the gap is
        //   promoted by the next pass instead of being requeued into a second
        //   report over the same video.
        //
        // The token alone cannot see either of the last two, because neither
        // changes `attempts`. Found by cross-model review; the first version
        // of this write carried the token only.
        .where(
          and(
            ownedByThisRun(job),
            reclaimableRunning(cutoff),
            isNull(reportJobsTable.reportId),
          ),
        )
        .returning({ id: reportJobsTable.id });
    } catch (err) {
      logger.error(
        { err, jobId: job.id },
        "could not reclaim an abandoned report job; leaving it for the next pass",
      );
      continue;
    }

    // A miss is the row having moved on under us. Count nothing and, above
    // all, delete nothing: `discardVideo` on a row somebody else now owns
    // removes the file that run is reading.
    if (rows.length !== 1) continue;

    if (exhausted) failed++;
    else requeued++;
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
 * It also covers two smaller cases: a failed job whose row was deleted outright
 * while its video could not be unlinked, which deleting a jobsite still does,
 * and a walkthrough whose owner dismissed it, which retention drops from its
 * keep set. Dismissing no longer takes the last pointer with it: the row
 * survives so that retention can still tell a held refusal from a cleared
 * failure.
 *
 * THE KEEP SET HAS THREE CLASSES NOW, not two. `queued` and `running` are the
 * live work; the third is the failed walkthroughs `failed-video-retention.ts`
 * chose to keep: the retryable ones, so a project manager can retry them, and
 * the refused ones it is holding for a week in case the refusal was wrong.
 * That module is also what evicts the ones past either budget, and this pass
 * takes its answer rather than forming its own.
 *
 * Must run AFTER reconcileInterruptedJobs, so that requeued jobs are back in
 * `queued` and their videos are protected. Raised by cross-model review.
 *
 * The count it returns is ORPHANS, not total deletions. Retention logs its own
 * evictions under their own sentence, because a walkthrough removed for being
 * past a budget and a file nothing has ever pointed at are different events and
 * an operator reading one number cannot tell which happened.
 */
export async function sweepOrphanedVideos(): Promise<number> {
  // THE LIVE WORK IS READ FIRST, AND THE ORDER IS THE CORRECTNESS ARGUMENT.
  //
  // These are two snapshots, not one, so a row can change status between them
  // and land in neither set, and a file in neither set older than the grace is
  // deleted. Only one of the two transitions is reachable, and this order makes
  // it safe:
  //
  //   running -> failed, which every job that fails at the cap makes and the
  //   reclaim makes on its own timer. Read live work FIRST and such a row is in
  //   this set; read it second and it is in neither, and a walkthrough is
  //   destroyed at the instant its retry became available.
  //
  //   failed -> queued is the retry, and it does not go through this window at
  //   all: it points the new row at a NEW link whose mtime the route stamps, so
  //   the grace protects it until it is committed and visible here.
  const unfinished = await db
    .select({ videoPath: reportJobsTable.videoPath })
    .from(reportJobsTable)
    .where(inArray(reportJobsTable.status, ["queued", "running"]));

  // AND ITS RESULT IS PART OF THE KEEP SET, not a second opinion about one.
  // Retention decides what a failed walkthrough's lifetime is; re-deriving that
  // here would be two rules able to disagree, and the direction they would
  // disagree in is this pass deleting what retention just chose to keep.
  //
  // It is allowed to throw. A pass that cannot read what it protects must
  // delete nothing, and an empty keep set is permission to delete everything.
  // `startVideoSweep` catches and logs, and the boot caller does the same.
  const retention = await enforceFailedVideoRetention();

  const keep = new Set([
    ...unfinished.map((row) => row.videoPath),
    ...retention.retained,
  ]);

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
