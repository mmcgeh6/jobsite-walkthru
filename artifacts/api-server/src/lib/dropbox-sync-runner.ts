import { decideSyncEligibility } from "./dropbox-sync-eligibility";
import { RENDER_YIELDED } from "./ensure-fresh-pdf";
import type { EnsureFreshPdfOutcome } from "./ensure-fresh-pdf";
// Read for ONE comparison: whether the file the render left on disk was drawn
// by this build. Never recorded as a `synced_*` value; see the store's import
// note for the line between the two uses.
import { PDF_LAYOUT_VERSION } from "./pdf-layout-version";
import { MAX_SLUG_SEGMENT, slugifyProjectName } from "./report-filenames";
import { logger } from "./logger";
import { captureJobError } from "./observability";
import { assertRecoveryBounds } from "./dropbox-sync-sql";
import type {
  DropboxSyncStore,
  QueueHealthReading,
  SyncCandidate,
} from "./dropbox-sync-store";

/**
 * The Dropbox sweeper: the first scheduled poller in this codebase.
 *
 * Everything that can be wrong here is decided in this file, and every
 * dependency that would need a database, a filesystem or a network is a
 * parameter. That is not a style preference. `pnpm run test` has no Postgres, so
 * a rule written into the SQL next door is a rule no assertion can reach, and
 * this repo's recorded recurring defect is precisely a test whose name promises
 * what its assertions never check.
 *
 * What runs on a tick, in order:
 *
 *   1. Anchor `behind_since` on any report newly observed behind.
 *   2. Read a window of candidates, oldest-behind first.
 *   3. Walk the window and take the FIRST eligible one. Not the first one.
 *   4. Claim it, render it, push it, record what happened. The RENDER is where
 *      this stands aside for a person: `ensureFreshPdf` is handed a hook and
 *      answers `RENDER_YIELDED` when this report needed a redraw and somebody
 *      else's render was already in flight. There used to be a step 0 that
 *      yielded on that condition before reading anything, and it stood aside
 *      for a render this sweeper was usually not going to perform.
 *   5. If that attempt did nothing at all, including standing aside, go back to
 *      2 and try the next eligible one, up to `SYNC_MAX_ATTEMPTS_PER_TICK`.
 *
 * The retry goes back to the READ, not to the window it already has, and that is
 * not an efficiency detail. A render runs for seconds, and every field the
 * decision rests on comes from the read: eligibility, revision, jobsite name,
 * and the clock itself. Reusing them would judge a later report on facts that
 * predate the earlier render, which is how a mid-edit document gets uploaded
 * inside its own quiet period and how a rename gets frozen out of the client's
 * folder name for ever.
 *
 * One DELIVERY per tick, on purpose, and that is a narrower claim than the one
 * this paragraph used to make. `MAX_CONCURRENT_RENDERS` is 2 and it is global,
 * so a tick that queued twenty renders would put every PM's download behind
 * them on the same event loop.
 *
 * The retry is why "one delivery" is not "one attempt". An attempt that returns
 * having written nothing and moved no counter leaves the report exactly where
 * it was, at the head of `ORDER BY behind_since ASC`, so the tick was spent and
 * the queue did not move. `release` writes `now() + RENDER_RACE_RETRY_MS`,
 * which is two ticks, and `listCandidates` excludes a row inside that window,
 * so one such report costs every OTHER tick rather than every tick. Two of
 * them, out of phase, cost all of them, and nothing anywhere says so: the
 * poller's stall detector only fires on a tick that never SETTLES, and these
 * settle promptly and correctly. Card 86bbm9232.
 *
 * WHICH OUTCOMES CONTINUE THE WALK is the whole decision, and it is narrow on
 * purpose. See `endsTheTick`.
 *
 * WIRED AND RUNNING IN PRODUCTION since 2026-08-11. `index.ts:99` hands
 * `startDropboxSyncPoller` to `dropbox-sync-boot.ts`, which refuses to start
 * unless every credential, the root folder and `DROPBOX_SYNC_EPOCH` are set.
 * This paragraph used to say the opposite, word for word, for a day after the
 * wiring landed, and it is worth naming what that cost: it is the first thing
 * a reader of this file meets, `CLAUDE.md` repeated it, and a change to this
 * area was consequently sized as touching nothing live. A comment about
 * whether code runs in production is not documentation, it is a claim that
 * decides how carefully the next person treats the file.
 *
 * The preconditions it used to track are all met: the uploader exists
 * (`dropbox-client.ts`), a second Dropbox app was created with full access,
 * and on 2026-08-11 a sentinel file was written to, read back from and deleted
 * from the configured folder. Card 86bb0vkkq.
 *
 * HOW IT RECOVERS, which is a different question from how it retries and used
 * to have no answer at all.
 *
 * A transient failure parks a report on a doubling backoff up to thirty
 * minutes, and until this was written the ONLY thing that cleared the counter
 * was that same report's own success. So a Dropbox outage ended with no signal
 * that it had ended: every report waited out its full ceiling to discover
 * separately what the first one already proved. Twenty behind reports meant up
 * to half an hour of silence, then draining at one per tick. Fixing the retry
 * clock (card 86bbd8dcz) made that worse rather than better, because the first
 * two steps of the curve used to land in the past and do nothing, so a correct
 * backoff is a slower one.
 *
 * Now a SUCCESS is treated as evidence about the service rather than about one
 * report, and un-parks the others. Three limits are worth knowing before
 * relying on it:
 *
 *  - It only propagates AFTER something succeeds. The FIRST success still waits
 *    out one report's backoff, so the ceiling still bounds how long recovery
 *    takes to start. Lowering the ceiling would shorten that and was left
 *    alone deliberately: `listCandidates` orders oldest-behind first and the
 *    tick takes the first eligible row, so returning old reports to the queue
 *    sooner makes them win more often and starves the newer ones. That is a
 *    fairness change, not a tuning change, and it belongs in its own card.
 *  - It cannot touch a report inside `SYNC_LEASE_SECONDS` of being due, because
 *    at that range a backoff is indistinguishable from a live lease. That is
 *    the first three steps of the curve, which cost four minutes on their own.
 *  - It clears the WAIT and not the COUNTER, so a report that fails again
 *    resumes its curve instead of restarting it. On a flapping service that is
 *    the difference between a backoff and a busy loop.
 *
 * SEPARATELY, a failure whose bookkeeping write cannot itself be recorded is
 * now bounded, in memory, by `MAX_UNRECORDED_FAILURES`. Read that comment: the
 * counter cannot live in the row, because the row is what will not accept a
 * write.
 *
 * ONE INSTANCE. The lease makes the CLAIM safe across two, and nothing else
 * here is. `ticking` below, and `activeRenders`, `renderQueue` and `inFlight`
 * in `ensure-fresh-pdf.ts`, are all module-local, so on a second instance the
 * render bookkeeping cannot see the other process's render and the "stand aside
 * for a person" guarantee holds only within one process; the global render cap
 * becomes four; "one delivery per tick" becomes two, and the attempt bound
 * becomes two bounds running side by side. Worse, `regenerate()` writes
 * `reports.pdf_path`, an absolute path on the RENDERING instance's local disk,
 * into the shared database, and this is the first thing in the codebase that
 * renders without a request. Do not scale this service out until report PDFs
 * live in shared storage.
 */

/**
 * The configured lease, resolved in ONE place.
 *
 * There were four copies of `config.leaseSeconds ?? SYNC_LEASE_SECONDS`, and
 * two of them have to agree or the mechanism is unsafe: `claim` writes the
 * lease and `clearDeepTransientBackoff` uses that same number to tell a lease
 * from a backoff. A smaller value at the un-park site makes the comparison
 * admit live leases, so a second worker can pick up a report that is mid
 * upload. Nothing typed that invariant; one function now does. Found by review,
 * and unreachable today only because nothing in production sets the config.
 */
function leaseSecondsOf(deps: DropboxSyncDeps): number {
  const leaseSeconds = deps.config.leaseSeconds ?? SYNC_LEASE_SECONDS;
  // VALIDATED HERE, at the single point of resolution, and not only at the
  // un-park site. The first version of this repair funnelled the value into one
  // place and then checked it in one of its two consumers: `claim` still took
  // it unchecked, where a zero writes `retry_after = now()` and deletes the
  // exclusion the lease exists for. Refusing at resolution also means a bad
  // configured lease throws once per tick, which the poller reports as a broken
  // loop, rather than once per successful delivery for ever. Found by the red
  // team.
  assertRecoveryBounds(leaseSeconds, RECOVERY_UNPARK_LIMIT);
  return leaseSeconds;
}

/** How often the sweeper looks for work. */
export const SYNC_TICK_MS = 30_000;

/**
 * How many candidates to read before deciding none are eligible.
 *
 * Step 4 above is why this exists, and it is a fix for a starvation bug that an
 * earlier design had. Claiming the single oldest-behind row and then asking
 * whether it is eligible does not work: a report somebody is still editing stays
 * the oldest-behind for as long as they keep working, so it gets claimed and
 * released on every tick while a settled report behind it in the queue is never
 * looked at.
 *
 * A window rather than the whole table because the walk is O(n) on the event
 * loop. If every report in the window is mid-edit, the sweeper logs that and
 * waits, which is visible rather than silent. At this product's volume, a
 * handful of PMs and one jobsite each, a window of 25 is not a real ceiling.
 */
export const SYNC_CANDIDATE_WINDOW = 25;

/**
 * How long a claim is held before the row becomes available again.
 *
 * Must exceed the worst case of a pdfkit render plus a Dropbox upload, and that
 * is a number to measure against the real account rather than to guess. Too
 * short means a second worker picks up a report that is already mid-upload; that
 * is survivable, because every upload is `mode: overwrite` against a path frozen
 * in the sync row, so the second one is idempotent rather than a duplicate file.
 * Too long means a report killed mid-upload by a deploy waits this long before
 * anyone retries it.
 */
export const SYNC_LEASE_SECONDS = 300;

/**
 * The folder call plus the upload, together, get this long before they are
 * aborted. Two minutes against a five minute lease, so an abort always lands
 * with the lease still held and this process still owns the row it writes to.
 */
export const UPLOAD_DEADLINE_MS = 120_000;

/** First backoff after a transient failure. Above the tick, or it is a no-op. */
export const BACKOFF_BASE_MS = 60_000;
/** Ceiling on the curve. A Dropbox outage should not mean silence for hours. */
export const BACKOFF_CEILING_MS = 30 * 60_000;

/**
 * How many interval fires between two readings of the queue.
 *
 * INTERVAL FIRES, NOT DELIVERED TICKS, and the name says so because the
 * distinction is the point. The check runs from the timer callback ABOVE the
 * `ticking` guard, so it keeps its cadence while a tick is wedged. A watchdog
 * that only ran when the thing it watches was healthy would be silent for
 * exactly the incident it exists for.
 */
export const QUEUE_CHECK_EVERY_INTERVALS = 10;

/**
 * How many consecutive readings must show the SAME report at the head before
 * the queue is called stalled.
 *
 * WHY A HEAD AND NOT AN AGE. Three independent paths let a report age without
 * anything being wrong, and all three were measured against the constants in
 * this file rather than assumed:
 *
 *  - `transientBackoffMs` climbs to a thirty minute ceiling and NOTHING caps
 *    the number of transient failures. `SYNC_FAILURES_BEFORE_NOT_RECOVERING`
 *    is a label on the project manager's panel, not a stop. So a report
 *    retrying exactly per policy is an hour old at around minute 66 and older
 *    for ever after.
 *  - `recordPermanentFailure` spaces its own retries by
 *    `5 * (permanent_failures + 1)` minutes, which is 5 + 10 + 15 + 20 before a
 *    row reaches the cap: fifty minutes of ladder on a report that is failing
 *    normally and will be dead-lettered normally.
 *  - `endsTheTick` returns true on `synced`, so at most ONE report is delivered
 *    per tick. A backlog past about 120 reports puts its own tail beyond an
 *    hour from drain rate alone, which is what the queue looks like the moment
 *    a long Dropbox outage clears.
 *
 * There is therefore no age a healthy queue cannot reach, and an alarm built on
 * one fires on the retry policy working. What a healthy queue always does is
 * MOVE: the sweeper serves oldest-first, so a draining queue changes its head.
 * A head that does not change while the timer keeps firing is starvation,
 * whatever the cause, including the causes nobody has enumerated.
 *
 * THE INVARIANT THAT SIZES THIS, asserted in the tests rather than left as
 * arithmetic in a comment:
 *
 *   QUEUE_CHECK_EVERY_INTERVALS * SYNC_TICK_MS * (QUEUE_STALL_CHECKS - 1)
 *     > SYNC_CEILING_MS
 *
 * MINUS ONE, and the first version of this got it wrong in the direction that
 * matters. N readings are separated by N-1 gaps, so three readings five minutes
 * apart span TEN minutes, not fifteen: exactly the ceiling, not above it. A
 * report first seen immediately before the first reading could then alarm while
 * its ceiling had not elapsed, which is an alarm on a report the sweeper was
 * about to serve. Found by cross-model review.
 *
 * 10 * 30s * 3 = 15 minutes against a 10 minute ceiling. A report sitting out
 * its quiet period or riding the ceiling to its first attempt cannot be
 * mistaken for a stalled head, because the ceiling forces it eligible and the
 * sweeper takes it inside that window. The assertion names the constants that
 * actually bound it, so raising the ceiling or slowing the tick goes red rather
 * than quietly turning this into noise.
 */
export const QUEUE_STALL_CHECKS = 4;

/**
 * How many consecutive failed readings before the watchdog reports ITSELF.
 *
 * The read is swallowed so it cannot disturb delivery, and swallowing alone is
 * how a monitor dies without saying so. The failure most likely to strand the
 * queue is also the failure most likely to break this read, so silence here is
 * silence at the worst moment.
 */
export const QUEUE_CHECK_FAILURES_BEFORE_ALARM = 3;

/**
 * How many consecutive readings must show the same report at the head of the
 * WHOLE behind population, parked reports included, before delivery is called
 * stopped.
 *
 * A SECOND, SLOWER ALARM, because the first one is structurally blind to the
 * incident most likely to happen. A revoked token or a Dropbox outage is
 * classified transient by `classifyUploadError`, the transient path raises no
 * Sentry event at all, and `transientBackoffMs` parks every report for up to
 * thirty minutes at a time with no cap on attempts. `sweeperMayServe` then
 * excludes the entire queue and the serviceable head reads null, which the
 * first rule correctly calls an empty queue. Nothing anywhere would say the
 * client had stopped receiving documents. Found by review.
 *
 * Over the unfiltered population only a real delivery moves the head, so the
 * window has to clear the longest legitimate gap BETWEEN deliveries rather than
 * the ceiling. That gap is `BACKOFF_CEILING_MS` plus a tick to notice:
 *
 *   QUEUE_CHECK_EVERY_INTERVALS * SYNC_TICK_MS * (QUEUE_OUTAGE_CHECKS - 1)
 *     > BACKOFF_CEILING_MS + SYNC_TICK_MS
 *
 * 10 * 30s * 8 = 40 minutes against 30 minutes and a half. A single report
 * riding the ceiling of the backoff curve and then succeeding moves the head
 * inside that window; one that keeps failing does not, and that is the outage.
 */
export const QUEUE_OUTAGE_CHECKS = 9;

/**
 * How long one reading of the queue gets before it is treated as failed.
 *
 * A HUNG READ MUST BECOME A REJECTED READ, or the monitor dies without a word.
 * The in-flight flag clears when the promise SETTLES and the failure counter
 * moves only on rejection, so a read that never settles produces neither a
 * reading nor a failure: every later interval takes the in-flight branch and
 * returns, for the life of the process, silently.
 *
 * That path is reachable rather than theoretical. `lib/db/src/index.ts` leaves
 * `connectionTimeoutMillis` unset on purpose, so waiting for a free connection
 * is unbounded; `statement_timeout` bounds a statement that has STARTED, not
 * the queue for a connection. The moment it matters is a stalled tick holding
 * connections, which is the incident this watchdog was added for.
 *
 * Above the statement timeout, so an answer the database is actually working on
 * is never discarded by this bound. Raised by two reviewers independently.
 */
export const QUEUE_CHECK_DEADLINE_MS = 30_000;

/**
 * What the watchdog carries across readings. All of it lives in the poller's
 * closure, beside `stallReported`, never at module scope.
 *
 * Module scope would buy a latch shared between two pollers, a test-only reset
 * export to remember, and the hazard `resetQuarantineForTests` names in its own
 * docblock: state that survives between tests is a test that passes because of
 * the one before it.
 */
export interface QueueWatchState {
  /** The head at the previous reading, for comparison. */
  lastHeadReportId: number | null;
  /**
   * And when that head had last been delivered. The pair is the identity, not
   * the id: see `QueueHealthReading.headSyncedAt` for why neither the id alone
   * nor the anchor alone can tell a stalled queue from a moving one.
   */
  lastHeadSyncedAtMs: number | null;
  /** How many consecutive readings have shown that same head. */
  sameHeadFor: number;
  /** Latched, so a sustained stall is one alarm rather than one per reading. */
  stallReported: boolean;
  /** The head of the unfiltered population, and when it was last delivered. */
  lastOldestReportId: number | null;
  lastOldestSyncedAtMs: number | null;
  sameOldestFor: number;
  /** Latched separately: an outage and a starved report are different faults. */
  outageReported: boolean;
  /**
   * The highest terminal count already reported. A COUNT rather than a flag, so
   * a second report joining the first is still heard.
   */
  undeliverableReported: number;
  /** Consecutive failed reads, for the watchdog's own alarm. */
  consecutiveFailures: number;
  /** Latched, so a sustained inability to read is one alarm rather than one per check. */
  checkFailureReported: boolean;
}

export function freshQueueWatchState(): QueueWatchState {
  return {
    lastHeadReportId: null,
    lastHeadSyncedAtMs: null,
    sameHeadFor: 0,
    stallReported: false,
    lastOldestReportId: null,
    lastOldestSyncedAtMs: null,
    sameOldestFor: 0,
    outageReported: false,
    undeliverableReported: 0,
    consecutiveFailures: 0,
    checkFailureReported: false,
  };
}

/** What one reading decided. Empty when there is nothing to say. */
export interface QueueAlarm {
  jobType:
    | "dropbox_queue_not_draining"
    | "dropbox_delivery_stopped"
    | "dropbox_undeliverable";
  message: string;
  /** Ids, counts and durations only. Never a name, a path or an error body. */
  detail: Record<string, number>;
}

/**
 * Decide what one reading of the queue means. PURE: no clock, no database, no
 * logger, so every branch below is reachable by an assertion.
 *
 * Mirrors `decideSyncEligibility`, which is the shape this repo uses whenever a
 * rule would otherwise end up somewhere `pnpm run test` cannot import.
 *
 * BOTH LATCHES ARE CLEARED ON THE HEALTHY BRANCH ITSELF, not at a return path,
 * and this file has already paid for that lesson once: clearing at the returns
 * misses every early exit, and one idle tick then silences the line for the
 * life of the process.
 *
 * The stall latch is a BOOLEAN, not the head's id. Keyed by id it fires again
 * every time the head rotates, which during one sustained incident is an alarm
 * per reading, and it goes quiet when the same report's reason changes. The
 * card asks for one alarm per sustained state, and a boolean is what that is.
 */
export function decideQueueHealth(
  reading: QueueHealthReading,
  state: QueueWatchState,
): { next: QueueWatchState; alarms: QueueAlarm[] } {
  const alarms: QueueAlarm[] = [];
  const syncedAtMs =
    reading.headSyncedAt === null ? null : reading.headSyncedAt.getTime();
  // THE PAIR, not the id. A report delivered between two readings and edited
  // again keeps its id, and calling that a stalled head would raise on a queue
  // that moved. `synced_at` is written only by a real delivery, so it is what
  // separates "this report has not moved" from "this report moved and came
  // back". The anchor cannot do it: `recordNothingToSend` clears it and the
  // next tick re-stamps it, so a report looping through that path presents a
  // fresh anchor every reading and would go permanently unreported, which is
  // the failure this watchdog is for.
  const sameHeadFor =
    reading.headReportId !== null &&
    reading.headReportId === state.lastHeadReportId &&
    syncedAtMs === state.lastHeadSyncedAtMs
      ? state.sameHeadFor + 1
      : 1;

  // A head that has not moved across enough readings.
  //
  // NO NULL CHECK HERE, and its absence is deliberate rather than an omission.
  // `sameHeadFor` above already resets to 1 on a null head, so an empty queue
  // can never accumulate towards this and a second guard would be unreachable
  // by construction. It was written, and a mutation proved nothing could tell
  // the code with it from the code without it. An unfalsifiable line reads as a
  // second defence while being none, which is worse than the line not existing.
  const stalled = sameHeadFor >= QUEUE_STALL_CHECKS;
  let stallReported = state.stallReported;
  if (stalled && !stallReported) {
    stallReported = true;
    alarms.push({
      jobType: "dropbox_queue_not_draining",
      message:
        "the Dropbox queue has not moved: the same report has been at its head across every recent check",
      // NO `unchangedForChecks` HERE. It was written, and a review showed it
      // can only ever equal the threshold: the latch clears only after the run
      // resets, so the alarm always fires on the first reading that crosses. A
      // field that reports the same number for a queue stuck fifteen minutes
      // and one stuck ten hours is worse than absent, because an operator reads
      // it as duration.
      detail: {
        // Non-null whenever `stalled` is true: `sameHeadFor` cannot reach the
        // run length on a null head, because a null head resets it.
        reportId: reading.headReportId as number,
        // Depth, so a reader can tell one stuck report from a backlog draining
        // past it. A drain changes the head, so depth alone never raises this.
        serviceableCount: reading.serviceableCount,
        behindCount: reading.behindCount,
        behindForMs:
          reading.headBehindSince === null
            ? -1
            : reading.now.getTime() - reading.headBehindSince.getTime(),
      },
    });
  } else if (!stalled) {
    // Cleared HERE, on the healthy branch, rather than at a return below.
    stallReported = false;
  }

  // Terminal, and it needs no threshold: nothing in the sweeper moves a row
  // back out of the permanent cap, so one is one too many. It is not merely
  // tidy either. `syncOne` dead-letters an oversized PDF with a `logger.error`
  // and NO `captureJobError`, so that report leaves the queue for ever with
  // nothing reaching Sentry. This is the only thing that reports it.
  // NOTHING HAS REACHED THE CLIENT AT ALL. Measured over the unfiltered
  // population, so a queue entirely parked behind backoffs, which is what a
  // revoked token or a Dropbox outage looks like, is visible here and nowhere
  // else. The window is long because a legitimate deep backoff is half an hour
  // wide; see QUEUE_OUTAGE_CHECKS.
  const oldestSyncedAtMs =
    reading.oldestSyncedAt === null ? null : reading.oldestSyncedAt.getTime();
  const sameOldestFor =
    reading.oldestReportId !== null &&
    reading.oldestReportId === state.lastOldestReportId &&
    oldestSyncedAtMs === state.lastOldestSyncedAtMs
      ? state.sameOldestFor + 1
      : 1;
  const stopped = sameOldestFor >= QUEUE_OUTAGE_CHECKS;
  let outageReported = state.outageReported;
  if (stopped && !outageReported) {
    outageReported = true;
    alarms.push({
      jobType: "dropbox_delivery_stopped",
      message:
        "nothing has reached the client's Dropbox for a long time; the oldest undelivered report has not changed across every recent check",
      detail: {
        reportId: reading.oldestReportId as number,
        unchangedForChecks: sameOldestFor,
        behindCount: reading.behindCount,
        // Zero here beside a positive behind count is the signature of the
        // outage this alarm exists for: everything is parked, so the sweeper
        // sees nothing to do while nothing is being delivered.
        serviceableCount: reading.serviceableCount,
      },
    });
  } else if (!stopped) {
    outageReported = false;
  }

  //
  // LATCHED ON THE COUNT, NOT ON A BOOLEAN. A boolean re-arms only at zero, so
  // once one report is dead-lettered every LATER one is silent until somebody
  // clears the first: report B could join A and nobody would hear. Latching on
  // the count means a rise always speaks, and a steady state still says it once.
  let undeliverableReported = state.undeliverableReported;
  if (reading.undeliverableCount > undeliverableReported) {
    alarms.push({
      jobType: "dropbox_undeliverable",
      message:
        "reports are at the permanent Dropbox failure cap and will not be retried; the client will not receive them",
      detail: {
        undeliverableCount: reading.undeliverableCount,
        newlyUndeliverable: reading.undeliverableCount - undeliverableReported,
      },
    });
    undeliverableReported = reading.undeliverableCount;
  } else if (reading.undeliverableCount < undeliverableReported) {
    // Fell back, so re-arm at the lower mark rather than only at zero: a repair
    // that takes the count from three to one must leave the next rise audible.
    undeliverableReported = reading.undeliverableCount;
  }

  return {
    next: {
      lastHeadReportId: reading.headReportId,
      lastHeadSyncedAtMs: syncedAtMs,
      sameHeadFor,
      lastOldestReportId: reading.oldestReportId,
      lastOldestSyncedAtMs: oldestSyncedAtMs,
      sameOldestFor,
      outageReported,
      stallReported,
      undeliverableReported,
      // A reading that arrived is a reading that worked, so both halves reset.
      consecutiveFailures: 0,
      checkFailureReported: false,
    },
    alarms,
  };
}

/**
 * What a FAILED reading means, as a pure function for the same reason
 * `decideQueueHealth` is one.
 *
 * It was inline in the poller, where the only way to reach it was wall-clock
 * timing, and a review showed the constant was therefore unpinned in the
 * direction that matters: setting `QUEUE_CHECK_FAILURES_BEFORE_ALARM` to 1
 * still produced exactly one alarm, so nothing distinguished "alarm after three
 * consecutive failures" from "alarm on the first". That difference is the whole
 * purpose of the constant, and it is the difference between silence through a
 * deploy blip and a page.
 *
 * The capture is decided HERE and performed by the caller BEFORE it logs. Doing
 * it the other way round had a hole: `logger.warn` throwing carried the counter
 * past an equality that could never match again, losing the one alarm that says
 * the monitor itself is broken, exactly when something is broken enough to
 * break the logger.
 */
export function noteQueueCheckFailure(state: QueueWatchState): {
  next: QueueWatchState;
  report: boolean;
} {
  const consecutiveFailures = state.consecutiveFailures + 1;
  const report =
    consecutiveFailures >= QUEUE_CHECK_FAILURES_BEFORE_ALARM &&
    !state.checkFailureReported;
  return {
    next: {
      ...state,
      consecutiveFailures,
      checkFailureReported: state.checkFailureReported || report,
    },
    report,
  };
}

/**
 * A report that keeps losing the render race is not failing, so it gets a short
 * nudge rather than a backoff and no counter is touched.
 */
export const RENDER_RACE_RETRY_MS = 60_000;

/**
 * How many reports one tick may TRY before giving the loop back.
 *
 * A cost bound, not a correctness one, and the difference decides what a
 * reader should expect of it. The walk stops the moment an attempt does
 * anything, so this number is only ever spent on attempts that did nothing at
 * all: a report whose claim was refused, or one whose render lost its own
 * race. Note what a refused claim means HERE rather than in general: this
 * service runs as ONE instance, as the header says twice, so the only writer
 * of `retry_after` is this same process and a refusal means the row carries a
 * lease or a backoff we wrote, or the report is gone. "Another worker holds
 * it" is the multi-instance reading, and that deployment is the one the header
 * tells you not to create.
 * With a bound of three the tick still delivers while fewer than three of the
 * leading eligible candidates are inert, which covers every population this
 * product has. It is not a promise that a fourth inert report cannot delay a
 * fifth healthy one; that case is reported rather than prevented.
 *
 * Three rather than the window, because every attempt past the first pays for
 * a render. `SYNC_CANDIDATE_WINDOW` is 25 and a tick that rendered 25 reports
 * would spend minutes of event loop to deliver one.
 *
 * IT DOES NOT TOUCH `MAX_CONCURRENT_RENDERS`, and reading it as if it did is
 * the mistake worth heading off. That cap bounds SIMULTANEOUS renders; the
 * attempts here are awaited one after another, so at most one of them is in
 * flight at a time however high this goes.
 *
 * WHAT DOES GROW IS EVENT LOOP TIME, and saying "the duration of a tick" reads
 * as scheduling when the cost is sharper than that. pdfkit is synchronous CPU
 * on the loop that serves requests, so each attempt is an uninterrupted block,
 * measured in `ensure-fresh-pdf.ts` at 88ms for a ten-finding report and 184ms
 * with twenty-five findings and photographs. This number multiplies how many of
 * those one tick can contain. Three of them is a fifth of a second in the worst
 * measured case, against a thirty second tick, which is why three is
 * comfortable and twenty-five would not be.
 */
export const SYNC_MAX_ATTEMPTS_PER_TICK = 3;

/**
 * How many parked reports one success is allowed to un-park.
 *
 * A bound rather than a tuning knob: the card that asked for this named write
 * amplification on the hot path as its own risk, and an unbounded UPDATE that
 * runs on every successful delivery is exactly that. Anything left parked is
 * picked up by the next success, and one report leaves per thirty second tick
 * anyway, so a larger number would not drain faster.
 */
export const RECOVERY_UNPARK_LIMIT = 100;

/**
 * How many times in a row this process will tolerate being unable to RECORD a
 * report's failure before it stops picking that report up.
 *
 * This is the counter that could not live in the database, and the reason is
 * the defect itself: the row is precisely what will not accept a write. The
 * dead-letter cap lives in `permanent_failures`, so a write that fails
 * deterministically never moves the thing that would stop it, and the report
 * loops for ever at the lease interval. Sentry sees every iteration; nothing
 * ends it.
 *
 * Process memory is sound here for one specific reason, and it is worth being
 * precise rather than calling it pragmatic: there is exactly ONE sweeper, on
 * ONE non-overlapping timer, so there is no second reader to disagree with. A
 * restart forgives the report and grants it another three attempts, which is
 * the behaviour we want anyway: a deploy is the most likely moment for the
 * cause to have been fixed. Those attempts cost roughly
 * `MAX_UNRECORDED_FAILURES * SYNC_LEASE_SECONDS`, about fifteen minutes,
 * because a claimed report is not eligible again until its lease expires.
 * An earlier version of this said ninety seconds, which counted TICKS and
 * not attempts, and made the cost sound like nothing.
 */
export const MAX_UNRECORDED_FAILURES = 3;

/**
 * Make an error message safe to STORE, which is not the same as safe to log.
 *
 * A Dropbox error body can carry a NUL byte, and Postgres rejects one in a
 * `text` value with 22021 rather than truncating it. That turns a delivery
 * failure into a failure to record the delivery failure, which is the loop
 * `MAX_UNRECORDED_FAILURES` bounds. Stripping the byte removes the one
 * reachable cause we can name; the counter still has to exist for the ones we
 * cannot.
 *
 * Length is bounded here too. `last_error` has no length limit in the schema,
 * so an HTML error page from a proxy would otherwise be stored whole, on every
 * failure, for every report.
 *
 * Pure and exported so it can be tested on its own. That is deliberate: this
 * and the counter are two halves of one fix, and a suite that only exercises
 * them together would pass with either half deleted.
 */
export const MAX_STORED_ERROR_CHARS = 2000;

/**
 * See the block above: this is the function that comment describes. It was
 * attached to `MAX_STORED_ERROR_CHARS` instead, so hovering the constant showed
 * a description of a function and hovering the function showed nothing.
 */
export function sanitiseStoredError(message: string): string {
  // Every C0 control except tab and newline, plus DEL. NUL is the one that
  // throws; the rest are stripped because a control character in a log line
  // that a person greps is noise at best.
  const stripped = message.replace(
    // eslint-disable-next-line no-control-regex -- stripping them is the point
    /[\u0000-\u0008\u000b-\u001f\u007f]/g,
    "",
  );
  return stripped.length > MAX_STORED_ERROR_CHARS
    ? `${stripped.slice(0, MAX_STORED_ERROR_CHARS)}...`
    : stripped;
}

/**
 * The largest rendered PDF this sweeper will deliver, and the largest one the
 * client will read into memory. 100 MiB, and CHOSEN rather than inherited.
 *
 * It is an ABSURDITY BACKSTOP, not a memory budget, and reading it as the latter
 * is the mistake this docblock exists to prevent. It refuses a report that is
 * broken rather than big. The buffer the uploader allocates is the file's ACTUAL
 * size, never this number, so lowering it would reduce the bytes allocated for a
 * real report by exactly nothing.
 *
 * MEASURED against production, every stored report PDF, n=8:
 *
 *     120262, 351281, 2618887, 2698584, 2772730, 2951437, 3243525, 5918142
 *
 * min 0.11 MiB, median 2.61 MiB, max 5.64 MiB. MiB throughout, matching this
 * constant's own units; the median is the mean of the middle two of an even
 * sample rather than the upper one. Re-run it with:
 *
 *     select r.id, (select count(*) from findings f where f.report_id = r.id)
 *     from reports r where r.pdf_path is not null order by r.id;
 *
 * and read the sizes off the download route, because no column stores them.
 *
 * TWO CAVEATS ON THAT SAMPLE, because the number is only as good as they are.
 * Those eight are the reports that SURVIVED the disk reclamation sweep, so
 * 5.64 MiB is the largest surviving report rather than the largest ever
 * rendered. And the per-finding cost, 257 KiB against 120 KiB of chrome, is
 * derived from two of the eight rows rather than fitted across all of them.
 *
 * WHAT WOULD MOVE THE SLOPE is not in this repository, which is the argument for
 * leaving this much headroom. Candidate frames are extracted at `-q:v 2` with no
 * scale filter and the winner is renamed into place unmodified, so an embedded
 * screenshot is whatever resolution the project manager's phone was filming at.
 * The measured footage is 1080p, and a PM turning on 4K needs no deploy and
 * tells nobody.
 *
 * How much that costs is BOUNDED RATHER THAN KNOWN, and the honest range is what
 * belongs here. 4K is four times the pixels, but JPEG bytes do not scale with
 * pixel count, so the per-finding figure lands somewhere between roughly 2.5x
 * and 4x: call it 700 KiB to 1.0 MiB. At this ceiling that is still 99 to 144
 * findings, far past anything a walkthrough produces. At 32 MiB it would be 31
 * to 46, which overlaps what a long walkthrough plausibly produces, and the
 * failure would arrive months later as a refused client deliverable. That
 * overlap, not the memory, is why the ceiling stays here.
 *
 * Refused as a PERMANENT fault so it dead-letters immediately with its own
 * message instead of burning the retry budget one attempt at a time.
 */
export const MAX_SYNC_PDF_BYTES = 100 * 1024 * 1024;

/**
 * The ceiling this tick will actually use, guarded rather than defaulted.
 *
 * `config.maxPdfBytes ?? MAX_SYNC_PDF_BYTES` is what this used to be inline, and
 * `??` is nullish-only: `NaN` passes through it and `bytes > NaN` is false for
 * every report, so the ceiling would be silently gone. Zero and negatives fail
 * the other way and refuse every report. Both are refused here rather than
 * accepted, on the same reasoning as `maxAttemptsOf`: a bound that quietly
 * becomes a constant is worse than one that throws.
 *
 * Unreachable from configuration in production, because boot passes the constant
 * itself. It stands against a future caller and against a test fixture, which is
 * where every other bad value in this file has come from.
 */
function maxPdfBytesOf(config: DropboxSyncConfig): number {
  const maxPdfBytes = config.maxPdfBytes ?? MAX_SYNC_PDF_BYTES;
  if (!Number.isFinite(maxPdfBytes) || maxPdfBytes <= 0) {
    throw new RangeError(
      `maxPdfBytes must be a finite number above 0; got ${maxPdfBytes}`,
    );
  }
  return maxPdfBytes;
}

/**
 * Why an upload failed, as the uploader sees it.
 *
 * `permanent` means a property of THIS report that trying again will not change.
 * `transient` means everything about the world rather than the report: 401, 429,
 * 5xx, a connection reset, DNS.
 *
 * NO LONGER ONLY THE UPLOADER. `dropbox-folder-link.ts` raises this type as
 * `permanent` for a stored path that is not the shape the sweeper writes and for
 * an unusable root, and `routes/reports.ts` branches on that kind to answer 409
 * rather than 502. So the inventory below is the inventory of what the UPLOADER
 * raises, not of every permanent case in the codebase.
 *
 * In practice the uploader raises exactly ONE permanent case, and it is the file
 * being too large. This comment used to offer "a path Dropbox rejected, a
 * malformed name" as the examples, which reads as a rule and is the opposite of
 * what `classifyDropboxFailure` does with those two: the path Dropbox rejected
 * is the configured root joined to the report's own path, the rejection does not
 * say which half is at fault, and the report's half is sanitised. Treating them
 * as permanent would let one bad character in a dashboard setting dead-letter
 * the whole queue. The reasoning is written out where the decision is made.
 *
 * Anything the uploader throws that is NOT one of these is treated as transient,
 * and that default is deliberate. Getting it wrong in the transient direction
 * costs a retry. Getting it wrong in the permanent direction dead-letters a
 * client deliverable, and until card 86bb8k2f8 ships there is no button that
 * revives one, only SQL.
 */
export class DropboxSyncError extends Error {
  constructor(
    message: string,
    readonly kind: "permanent" | "transient",
    /** From a 429's `Retry-After`. Overrides the backoff curve when present. */
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "DropboxSyncError";
  }
}

/**
 * The jobsite folder this report was delivered into is no longer in Dropbox.
 *
 * A SIBLING OF `DropboxSyncError`, NOT A SUBCLASS, and that is the whole
 * decision. A subclass would have to carry a `kind`, `permanent` is the only
 * honest one for a folder that is provably gone, and `syncOne`'s catch
 * dead-letters anything permanent it is handed. The sweeper and the link
 * lookup are not as far apart as they read either: `registerLinker` casts the
 * sweeper's own uploader into the linker map, so the object raising this is the
 * object the sweeper holds. One future line wiring this type into the delivery
 * path would then destroy a client deliverable that only SQL brings back. As a
 * sibling the same mistake costs one retry.
 *
 * `DropboxRowError` in `dropbox-client.ts` is the precedent, same feature and
 * the same reason: a failure that belongs to one object rather than to the
 * account cannot be expressed by a type whose every branch is about the
 * account.
 *
 * Raised by `folderLink` only, and only once `assertParentExists` has proven
 * the configured root IS there, within its ten minute proof window rather than
 * on this request necessarily. Dropbox answers the same `path/not_found` for
 * both, and without that second question one wrong character in
 * `DROPBOX_ROOT_FOLDER` would tell every project manager on every jobsite that
 * their folder had been deleted. What the window costs, and why paying it is
 * cheaper than the round trip, is argued at `assertFolderIsTheMissingHalf`.
 */
export class DropboxFolderMissingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DropboxFolderMissingError";
  }
}

/**
 * Implemented by `dropbox-client.ts`, which is the only file in the sweeper that
 * knows about HTTP. Nothing here does.
 *
 * BOTH METHODS TAKE AN AbortSignal, AND THAT IS NOT OPTIONAL POLITENESS.
 *
 * The runner holds a database lease across these two calls and the poller runs
 * one tick at a time. Node's `fetch` does not time out a connection that keeps
 * trickling bytes, so without a deadline a single hung upload does not merely
 * stall one report: the tick never settles, the `ticking` guard never clears,
 * and the sweeper stops delivering for the WHOLE population, with no error
 * anywhere because nothing threw. The lease would expire underneath the upload
 * at the same time, so a second worker could pick the report up while the first
 * is still writing it.
 *
 * The deadline is created here rather than left to the client because this is
 * the layer that knows about the lease. Leaving it to an unwritten module is
 * exactly the "guarantee somewhere no assertion reaches" this card keeps
 * learning not to do.
 */
export interface DropboxUploader {
  /** Create the folder if it is missing. Idempotent. */
  ensureFolder(folderPath: string, signal: AbortSignal): Promise<void>;
  /** Upload with `mode: overwrite` and `mute: true`. */
  uploadPdf(
    dropboxPath: string,
    localPath: string,
    signal: AbortSignal,
  ): Promise<void>;
}

/**
 * A shareable URL for a folder this sweeper has delivered into.
 *
 * SEPARATE from `DropboxUploader` rather than a third method on it, because the
 * sweeper never calls this and every fake of that interface would otherwise have
 * to implement an operation it does not use. The concrete client implements
 * both; `createDropboxUploader` still returns the narrow one, so nothing that
 * fakes the sweeper's port changes.
 *
 * DECLARED HERE, not in `dropbox-client.ts`, and that is about the import graph
 * rather than about where it reads best. Today `dropbox-client.ts` imports
 * `DropboxSyncError` and `DropboxUploader` from this file and this file imports
 * nothing from the client. Declaring the port next to its implementation and
 * importing it back for `DropboxSyncDeps` would make that a cycle.
 *
 * Takes an `AbortSignal` like the other two, for the same reason the official
 * SDK was rejected for this client: every call on this path has to be bounded by
 * the caller that knows the deadline. Here that caller is a request rather than
 * a lease, and Express hands out no signal of its own, so the route builds one.
 */
export interface DropboxFolderLinkClient {
  /**
   * A team-only shared link for `folderPath`, creating one if none exists.
   *
   * Idempotent by Dropbox's own behaviour rather than by ours: a second call for
   * the same folder answers 409 and the existing link is read back. The URL is
   * never stored on our side, so this is the only thing that can answer the
   * question.
   *
   * A link revoked in Dropbox therefore stops being returned within a BOUNDED
   * WINDOW rather than immediately, and the window is the sum of two caches, not
   * one. `dropbox-folder-link.ts` holds a successful answer for `DEFAULT_TTL_MS`,
   * and the panel sets its own `staleTime` to the same value on top, so the worst
   * case is roughly twice that. This sentence has now been wrong twice in the
   * same place, first as "without anything here needing to know", which reads as
   * instant, then as a single ten minute bound that ignored the client. Both
   * numbers are pinned by `dropbox-folder-link.test.ts` so the next reader can
   * check rather than trust.
   *
   * A dead Dropbox link shows Dropbox's own page, which is not this product
   * giving a wrong answer.
   */
  folderLink(folderPath: string, signal: AbortSignal): Promise<string>;
}

export interface DropboxSyncConfig {
  /**
   * e.g. `/TME - Houston Sales Folder/_Site Visits`. A config value rather than
   * a constant, because it names a folder in someone else's account.
   *
   * It used to say the namespace question would be settled here too, "and the
   * answer must not be a code change". That turned out to be wrong. Spike
   * 86bb8k2c4 was answered against the real account on 2026-08-11: the two roots
   * of a team account are not reachable by any path string, so which one a
   * request resolves in is a HEADER, and it is now derived from the account
   * itself in `dropbox-client.ts`. This value is only the folder within it.
   */
  rootFolder: string;
  /**
   * Reports untouched since before this are not the sweeper's job.
   *
   * Draining pre-launch history at one report per tick would make a report
   * generated on deploy day wait hours behind the backlog, which is the day the
   * client is watching. A backfill script does that deliberately, at a rate
   * somebody chose.
   */
  syncEpoch: Date;
  leaseSeconds?: number;
  candidateWindow?: number;
  /**
   * Overrides `SYNC_MAX_ATTEMPTS_PER_TICK`. Present so the suite can drive the
   * bound directly rather than staging three inert reports to observe it, which
   * would make the test about the fixture instead of about the bound.
   *
   * Must be an integer from 1 to the RESOLVED candidate window, which is
   * `candidateWindow` when set and `SYNC_CANDIDATE_WINDOW` otherwise; anything
   * else throws. See `maxAttemptsOf` for why both ends are refused rather than
   * clamped, and why the ceiling follows the window rather than the constant.
   */
  maxAttemptsPerTick?: number;
  /**
   * Overrides `MAX_SYNC_PDF_BYTES`. Supplied by `dropbox-sync-boot.ts` from the
   * same binding it hands the client, so the sweeper's pre-filter and the
   * client's allocation guard cannot describe different numbers.
   *
   * Must be a finite number above 0; `maxPdfBytesOf` throws otherwise rather
   * than letting `NaN` turn the comparison into a constant false.
   */
  maxPdfBytes?: number;
  /**
   * How long the folder call and the upload get, together, before they are
   * aborted. Must stay comfortably below the lease, or the row is claimable
   * again while this process is still writing to it.
   */
  uploadDeadlineMs?: number;
}

export interface DropboxSyncDeps {
  store: DropboxSyncStore;
  /**
   * `Partial<DropboxFolderLinkClient>` in the intersection, not a required
   * second field, so every existing fake of this port keeps compiling. The
   * sweeper itself never reads `folderLink`; it is here only so the poller can
   * publish it for the request path, next to the config it already publishes.
   */
  uploader: DropboxUploader & Partial<DropboxFolderLinkClient>;
  /**
   * `ensureFreshPdf`, WITH ITS YIELD HOOK ALREADY BOUND. Injected so a test
   * never renders a real PDF.
   *
   * The hook is bound in `dropbox-sync-boot.ts`, next to the two functions it
   * joins, and this port answers `RENDER_YIELDED` when a render was needed and
   * a person's render was in flight. The sweeper therefore holds no predicate
   * about rendering at all: the decision is taken inside the renderer, at the
   * moment the slot would be taken, which is the only place it cannot be wrong
   * about its own behaviour. An earlier shape asked `isRenderInFlight()` here
   * and gave up the whole tick, which stood aside for the render this sweeper
   * was not going to perform in the overwhelmingly common case: the report it
   * delivers usually has a fresh file already, and that answer comes off a
   * cheap path that takes no render slot.
   */
  ensureFreshPdf(reportId: number): Promise<EnsureFreshPdfOutcome>;
  /** Size of the rendered file, in bytes. */
  pdfSizeBytes(localPath: string): Promise<number>;
  config: DropboxSyncConfig;
}

export type SyncTickResult =
  /**
   * THIS report needed a redraw and a person's render was in flight, so the
   * renderer stood aside. Report-specific, which is why it carries an id: the
   * tick-wide version of this outcome is gone, along with the blanket check
   * that produced it.
   */
  | { kind: "render-busy"; reportId: number }
  /** Nothing is behind. */
  | { kind: "idle" }
  /** Reports are behind, none settled enough yet. */
  | { kind: "deferred"; candidates: number }
  /** Another worker held the lease. */
  | { kind: "raced"; reportId: number }
  | { kind: "synced"; reportId: number; syncedRevision: number }
  | { kind: "render-race"; reportId: number }
  /**
   * The file on disk is the file already delivered. Not a failure, and not a
   * race.
   *
   * Reachable through the delivery clause: the report was selected because the
   * set recorded against it differed from the set on disk, and the rebuild then
   * landed on the recorded set. Uploading would rewrite a document a general
   * contractor may already be holding, for no change.
   *
   * A RENAME is the third way in and the one a reader would not expect here,
   * because it moves nothing on the report row at all. It reaches this outcome
   * only when the delivered name already equals the drawn one, which after the
   * refusal in `syncOne` means the rename was already delivered.
   */
  | { kind: "nothing-newer"; reportId: number }
  | {
      kind: "failed";
      reportId: number;
      classification: "permanent" | "transient";
    };

/**
 * The longest a jobsite name may contribute to one path segment.
 *
 * Dropbox caps a path component at 255 characters and nothing upstream bounds
 * the name: `new_project_name` in `openapi.yaml` is a bare string with no
 * maxLength, the route does not check it, and `projects.name` is `text`. A PM
 * pasting a 600 character name would otherwise freeze a permanently invalid
 * path into `dropbox_path`, which stays broken even after somebody shortens the
 * name, because nothing recomputes. Bounding it here makes the guarantee local
 * rather than a property of a validator two layers away.
 */
// Declared beside `slugifyProjectName`, because the walkthrough archive builds
// the same folder name from the same slug and the two must not drift.

/**
 * Where a report's PDF lives, RELATIVE to the configured root folder.
 *
 * Relative, and that is the point. An earlier version baked `rootFolder` into
 * the frozen value, which is a trap this card walked into with its eyes open:
 * the root is a config value because it names a folder inside the client's own
 * account, and it is the setting most likely to be corrected after the first
 * real run. Freezing it would mean that the day somebody edits that
 * variable, every already-synced report keeps uploading into the OLD root while
 * new ones go to the new one, permanently, with one jobsite split across two
 * places and nothing in the app able to see it. The identity that must not drift
 * is the folder and filename; the namespace prefix is joined at upload time, so
 * changing the root relocates the whole population on the next tick.
 *
 * Everything else here IS frozen, computed once and reused for ever, which is
 * what stops a PM correcting `walkthrough_date` from writing a SECOND PDF and
 * leaving the first. Same pattern as `regenerate()` in `ensure-fresh-pdf.ts`,
 * which keeps writing to the path already recorded.
 *
 * THE FOLDER CARRIES THE PROJECT ID, and that is not decoration either.
 * `projects.name` has no unique constraint and the generate flow creates a
 * project from a project manager's free text, so "Willow Bend", "willow bend"
 * and "Willow-Bend" are routinely three separate project rows. Keying the folder
 * on the slug alone merges them, and they are not reliably the same jobsite:
 * they can be two real sites plus a typo. Filenames would not collide, because
 * the report id is in them, so nothing would be overwritten. It is worse than
 * that. Two jobsites' deliverables would sit silently in one folder that a
 * general contractor reads. The id in the folder is the same fix, for the same
 * reason, that the id in the filename already is.
 *
 * `slugifyProjectName` returns an empty string when nothing survives
 * sanitisation, and its own doc comment says callers must handle that rather
 * than interpolate it. Interpolating would give `//report-7.pdf` for a jobsite
 * named in non-Latin characters. In that one case the id is all there is, so the
 * path does expose a serial number; there is no better name available.
 */
export function dropboxRelativePdfPath(
  reportId: number,
  projectId: number,
  projectName: string | null,
): string {
  const slug = slugifyProjectName(projectName).slice(0, MAX_SLUG_SEGMENT);
  const folder = slug ? `${slug}-${projectId}` : `project-${projectId}`;
  const filename = slug
    ? `${slug}-report-${reportId}.pdf`
    : `report-${reportId}.pdf`;
  return `${folder}/${filename}`;
}

/**
 * Join the configured root to a frozen relative path.
 *
 * Throws on a root that normalises to nothing, and refusing is the right
 * behaviour. The empty string is the dangerous value here: it would yield a root
 * of `/`, so the sweeper would start creating jobsite folders at the TOP LEVEL
 * of the client's connected Dropbox, which is the namespace their whole
 * organisation can see. The doc on `rootFolder` says the value is typed into the
 * Render dashboard by hand because `render.yaml` never syncs, which makes a
 * missing or fat-fingered variable the expected failure rather than an exotic
 * one. Blast radius if it were tolerated is not one report, it is all of them,
 * into a folder nobody chose.
 */
export function joinDropboxPath(rootFolder: string, relative: string): string {
  const root = rootFolder.replace(/^\/+|\/+$/g, "");
  if (root === "") {
    throw new Error(
      "the Dropbox root folder is empty; refusing to write to the top level of the account",
    );
  }
  return `/${root}/${relative}`;
}

/**
 * How long to wait after a transient failure, given how many came before it.
 *
 * Doubling from a minute to a thirty minute ceiling. The exponent comes from
 * `transient_failures`, which counts only faults that say something about
 * Dropbox rather than about the report, and which a success clears. Without a
 * separate counter there is nothing to raise, and every behind report would
 * retry on every tick for as long as an outage lasted, which is the traffic
 * pattern most likely to make the outage partly ours.
 */
export function transientBackoffMs(priorTransientFailures: number): number {
  const exponent = Math.max(0, priorTransientFailures);
  // Cap the exponent before shifting, or a long outage overflows into nonsense.
  const scaled = BACKOFF_BASE_MS * 2 ** Math.min(exponent, 20);
  return Math.min(scaled, BACKOFF_CEILING_MS);
}

/**
 * One pass. Exported so the suite can drive it directly with a fake store; the
 * poller below is only a timer around this.
 *
 * Never throws for a per-report reason. The caller treats a throw as the loop
 * itself having broken.
 */
export async function runDropboxSyncTick(
  deps: DropboxSyncDeps,
): Promise<SyncTickResult> {
  const { store, config } = deps;
  const leaseSeconds = leaseSecondsOf(deps);
  const window = config.candidateWindow ?? SYNC_CANDIDATE_WINDOW;
  const maxAttempts = maxAttemptsOf(config, window);
  // VALIDATED HERE, BEFORE ANY REPORT IS TOUCHED, and the placement is the whole
  // guard rather than tidiness. `syncOne` runs its body inside a try that turns
  // anything thrown into a per-report TRANSIENT failure, so validating only at
  // the use site would turn a misconfigured ceiling into every report failing
  // transiently for ever: each one stays behind, the oldest never changes, and
  // the delivery-stopped alarm latches on and then suppresses the real outage.
  // Out here it is what it actually is, a configuration error that stops the
  // tick and says so. Same reason `maxAttemptsOf` is on the line above.
  maxPdfBytesOf(config);

  // NO BLANKET YIELD HERE, and its removal is the point of this change.
  //
  // This used to return before any query whenever a render was in flight. What
  // the yield protects is pdfkit's uninterrupted synchronous block; the work
  // between here and the render is indexed queries, which do not compete for
  // it. Worse, the report this tick would deliver usually needs no render at
  // all, because `report-pipeline.ts` draws the PDF at generation time and the
  // quiet period expires long after: so the blanket check gave up a whole tick
  // to protect a slot the sweeper was never going to take, and while somebody
  // downloaded reports the general contractor received nothing.
  //
  // The yield now lives inside the renderer, immediately before the slot is
  // taken, and reaches this file only as `RENDER_YIELDED` from the
  // `ensureFreshPdf` port. See `syncOne`.

  // EVERY TICK THAT LOOKS AT THE QUEUE STARTS THE BOUND LATCH CLEAN, and
  // carries it forward only by firing again. Clearing it at the return paths
  // instead left it set through any tick that ended some other way, an idle one
  // above all, so a state that genuinely went away and came back was reported
  // once per PROCESS rather than once per transition. Reading it into a local
  // here and re-setting it only in the warning's own branch makes "consecutive"
  // the thing the latch measures, and puts the whole rule in one place instead
  // of at four returns. Found by the outside model, and it is the same defect
  // as the alarm below, arriving from the other side.
  //
  // A YIELD IS STILL DELIBERATELY NOT ONE OF THEM, and it now takes an explicit
  // statement to say so rather than an early return.
  //
  // While the blanket check existed, a yielding tick returned above this line
  // and left the latch exactly as it found it. That was the whole rule: such a
  // tick observed a person rendering and observed NOTHING about the queue, so
  // it is not evidence a state went away, and treating it as evidence is how a
  // busy period turns into the warning every other tick. `idle` is different in
  // the way that matters: it looked, and there was nothing behind.
  //
  // The yield now happens far below, per report, AFTER this line. So the rule
  // has to be carried rather than inherited: `restoreBoundLatchOnYield` below
  // puts back what this line cleared, on every path that ends in a yield.
  // Deleting that restore is silent in the same way the original defect was,
  // and `dropbox-sync-runner.test.ts` pins it.
  const boundAlreadyReported = attemptBoundReported;
  attemptBoundReported = false;

  /**
   * The one exit from the walk, so the latch rule is applied once.
   *
   * It asks about the TICK'S OUTCOME, not about an attempt. An earlier version
   * restored the latch on every attempt that stood aside, which is wrong for
   * the tick that stands aside and then DELIVERS the next report: that tick
   * looked at the queue and settled it, so it is evidence, and carrying the old
   * value forward suppressed the next real bound warning. Cross-model review
   * found it, and the earlier version's own comment admitted it as a residual.
   */
  const finish = (result: SyncTickResult): SyncTickResult => {
    // PUT BACK ONLY WHAT THE TOP OF THE TICK CLEARED, and never undo a warning
    // this tick fired. The bound branch below sets the latch and then returns
    // THROUGH HERE, so an unconditional write erases it on any tick whose last
    // attempt stood aside, and the next tick that reaches the bound repeats the
    // line. That is the volume the latch exists to prevent, arriving through
    // the ordering rather than through the rule. Found by review.
    if (result.kind === "render-busy" && !attemptBoundReported) {
      restoreBoundLatchOnYield(boundAlreadyReported);
    }
    return result;
  };

  // Reports this tick has already tried. See the read below for why a process
  // local set is here at all when the query already excludes them.
  const attempted = new Set<number>();
  // The outcome of the last attempt made, or null while none has been made.
  //
  // TWO of the three `??` expressions below are live and one is not, and the
  // difference is worth stating rather than leaving a reader to trust all
  // three. The empty-window return and the first pass's no-eligible return are
  // both reachable on either side: on the first pass this is null and the tick
  // reports what the QUERY found, and on a later pass it is an attempt's own
  // result, where reporting `idle` or `deferred` would be a lie about a tick
  // that did work. The third, on the `attempt > 1` return, can only be reached
  // after an attempt assigned this, so its right-hand side is unreachable and
  // exists to satisfy the compiler. It is labelled there. Do not read it as a
  // guard, and do not go looking for the test that kills it.
  let last: SyncTickResult | null = null;

  for (let attempt = 1; ; attempt += 1) {
    // RE-READ PER ATTEMPT, with a fresh database clock.
    //
    // The first version of this walk read the window once and then worked
    // through it, which quietly made every candidate after the first one a
    // decision taken on stale facts. `ensureFreshPdf` can run for seconds, and
    // `reportUpdatedAt`, `reportRevision`, `projectName` and `now` all come
    // from the read. So a PM editing a later report during an earlier render
    // would have had it uploaded on an eligibility decision that predated the
    // edit, inside the quiet period the check exists to enforce. Stated
    // without a figure on purpose: the window has moved once already, and a
    // comment carrying the number goes stale the next time it does.
    // Worse, `projectName` is what `syncOne` freezes into `dropbox_path` for a
    // report that has never been delivered, and that value is never recomputed:
    // a rename landing during an earlier render would have been frozen out of
    // the client's folder name permanently. Found by the outside model.
    //
    // Re-reading costs one indexed query per extra attempt, and only on the
    // path where an attempt did nothing, which is the rare one.
    // BEFORE EVERY READ, not once per tick, and that is an invariant another
    // file names rather than a preference. `dropbox-sync-store.ts` justifies
    // clearing `behind_since` on success with the sentence "the window where
    // the row is behind with a null anchor closes inside one tick, because
    // `markReportsBehind` runs before `listCandidates` on every pass". A walk
    // that marked once and read three times made that false for the second and
    // third read: a report going behind mid-walk on an axis that does not move
    // `updated_at`, a rename or a renderer change, comes back with a null
    // anchor, and `reportWhy` then warns that the marking statement did not
    // reach it, which is untrue and sends a reader after a broken statement.
    //
    // An earlier version of this comment called the extra write a cost for no
    // gain. Both halves were wrong: keeping a documented invariant true is the
    // gain, and there is barely a cost, because both arms of the statement are
    // guarded on `behind_since IS NULL` and touch nothing in steady state.
    // Found by review.
    await store.markReportsBehind(config.syncEpoch);

    const { candidates, now } = await store.listCandidates(
      config.syncEpoch,
      window,
    );
    if (candidates.length === 0) return finish(last ?? { kind: "idle" });

    // Quarantine is checked BEFORE the claim, not inside `syncOne`. Claiming a
    // report we have already given up on would write the lease, take the tick,
    // and hand back nothing: the loop this bounds would keep its shape and only
    // lose its last step.
    //
    // It is checked AFTER the query rather than inside it, and that has a cost
    // worth stating rather than discovering. A quarantined report is still
    // behind, so it stays a candidate and keeps its place in the oldest-behind
    // ordering; it therefore occupies a slot in the window. `SYNC_CANDIDATE_WINDOW`
    // exists to fix exactly this shape of starvation for mid-edit reports, and
    // quarantine reintroduces it: with the whole window quarantined, a healthy
    // report just outside it is never looked at. Putting the set into the SQL
    // would fix it and would mean sending a process-local list into every query,
    // so instead the condition is made LOUD below. Reaching it needs
    // MAX_UNRECORDED_FAILURES failed writes on each of twenty five reports while
    // the reads and the claim keep working, which is a database that is broken in
    // a very specific way, and a restart clears every quarantine.
    const quarantined = candidates.filter((candidate) =>
      isQuarantined(candidate.reportId),
    ).length;
    // `attempted` is BELT AND BRACES, and it is not redundant. The store
    // excludes both shapes on its own: `release` writes a `retry_after` above
    // the tick and `claim` writes the lease there, and `listCandidates` filters
    // on that column. But that exclusion is SQL, and nothing under `pnpm test`
    // executes a line of it, so nothing in this package could tell a working
    // exclusion from a deleted one. A tick that re-attempted the report it just
    // released would be the starvation this card fixes, restored inside a
    // single tick, so the rule is stated where the suite can reach it as well
    // as where the database enforces it.
    const eligible = candidates.filter(
      (candidate) =>
        isEligible(candidate, now) &&
        !isQuarantined(candidate.reportId) &&
        !attempted.has(candidate.reportId),
    );
    // CLEARED ON THE CONDITION, not on the outcome. The first version cleared it
    // only inside `if (chosen)`, which is strictly narrower: the all-quarantined
    // condition also goes false when a newly-behind report arrives that is still
    // inside its quiet period, and nothing is chosen. If that report was then
    // quarantined too, the condition went false and true again with the alarm
    // silent, which is the escalation an operator most needs told. Found by the
    // red team.
    // ONLY THE FIRST READ OF A TICK CAN HONESTLY SAY THIS, and every diagnostic
    // below depends on it. A later read has this tick's own work excluded from
    // it: `release` and `claim` both write `retry_after` above the tick, and
    // `listCandidates` filters on that column, so the walk SHRINKS the
    // population it is then measuring.
    //
    // Measured consequence, found by review. One quarantined report beside one
    // healthy report that loses its render race: the first read sees both and
    // resets the latch, the second read sees the quarantined one alone, and the
    // alarm fires saying nothing already behind will be delivered until the
    // process restarts. The healthy report goes out sixty seconds later, so the
    // sentence is false, and because the reset happens on every tick's first
    // pass the line repeats on a cycle. That is precisely the "once per
    // transition, not once per tick" property the latch exists to provide, lost
    // to the change that introduced the second read.
    //
    // The mid-edit warning below is gated for the same reason, though it errs
    // the other way: on a later read it would go quiet rather than lie.
    // NO PASS GUARD ON THE RESET, and its absence is the considered version.
    // Gating this on the first pass reads like the right symmetry with the
    // alarm below and is unreachable: the reset needs some candidate to be
    // un-quarantined, and a pass where that is FALSE has an empty `eligible`
    // and returns before it can reach a second pass. So a later pass can only
    // ever be reached by a pass that already reset. Mutation proved it, exactly
    // the way this file's `candidates.length > 0` guard was proved dead a few
    // lines down, and the rule there applies here: a condition that reads as a
    // guard and cannot fire is worse than no condition, because the next reader
    // trusts it.
    if (quarantined < candidates.length) allQuarantinedReported = false;
    if (eligible.length === 0) {
      // No `&& candidates.length > 0` here. An empty window returns `idle`
      // above, so that condition can never be false at this point: it read as a
      // guard, it was dead code, and mutation proved it by deleting it with the
      // suite still green. The test that claimed to cover it was passing on the
      // early return instead.
      if (attempt > 1) {
        // Nothing to say. The population this read describes is one this tick
        // narrowed itself, so neither diagnostic below would be about the
        // world.
        //
        // `last` IS SET HERE, always: a second pass exists only after an
        // attempt assigned it. The alternative is unreachable and is written
        // only because the compiler cannot see that. Raised by a review bot,
        // which is the right instinct in a file that deletes dead guards; this
        // one cannot be deleted, so it is named instead.
        return finish(
          last ?? { kind: "deferred", candidates: candidates.length },
        );
      }
      if (quarantined >= candidates.length) {
        // ONCE PER TRANSITION, not once per tick. The same diff argues in the
        // opposite direction for the un-park line, which was made conditional
        // precisely because a thirty second tick turns a harmless line into
        // double the log volume of the busiest path. This one repeats for ever
        // until someone acts, which is worse, so it gets the same treatment.
        // Reset above, on any pass that finds something to work on.
        // Distinct from the mid-edit case below, and an error rather than a
        // warn, because nothing is going to change on its own: every report the
        // sweeper can see has been given up on by this process, so no report
        // reaches the contractor until someone restarts it or fixes the write.
        if (!allQuarantinedReported) {
          allQuarantinedReported = true;
          logger.error(
            { window, quarantined, candidates: candidates.length },
            // Says what the BRANCH is true of. It fires on
            // `quarantined >= candidates.length`, which is "everything
            // currently behind", not "nothing can ever be delivered": a report
            // edited a minute from now becomes behind, is not quarantined, and
            // goes out on the next tick. The first version said the latter and
            // would have sent a reader to restart a process that was about to
            // recover.
            "every report currently behind has been quarantined; nothing already behind will be delivered until this process restarts",
          );
        }
      } else if (candidates.length >= window) {
        // Not a silent cap. Every report in the window is mid-edit, so a
        // settled one just outside it is waiting on somebody else's typing.
        // `quarantined` is reported here too: without it this line claims
        // everything is being edited, which stopped being true the moment
        // quarantine existed, and a log line that names the wrong cause sends
        // the next person to the wrong place.
        logger.warn(
          { window, quarantined },
          "every Dropbox sync candidate in the window is still being edited or quarantined; a settled report outside the window is not being seen",
        );
      }
      return finish(
        last ?? { kind: "deferred", candidates: candidates.length },
      );
    }

    // The oldest-behind eligible report this pass. `eligible` is non-empty
    // here, so this is a real candidate and not an optional one.
    const chosen = eligible[0];
    attempted.add(chosen.reportId);
    last = await attemptOne(chosen, deps, leaseSeconds, now);
    if (endsTheTick(last)) return finish(last);

    if (attempt >= maxAttempts) {
      // THE BOUND, MADE VISIBLE. Reached only when every attempt this tick was
      // allowed did nothing AND another eligible report was left untried. That
      // is the starvation this card exists for, and it is otherwise completely
      // silent: each attempt logged its own reason, correctly, and the poller's
      // stall detector cannot see it because these ticks settle promptly.
      // Without this line the only symptom is the client saying documents
      // stopped arriving.
      //
      // `eligible.length > 1` rather than a comparison against the bound: this
      // is the LAST pass's own read, so anything beyond the one just attempted
      // is a report this tick could have delivered and did not.
      // UNTRIED, not eligible. The sentence says a report was not tried, so
      // the number beside it has to be the number of reports not tried; the
      // final read's `eligible` includes the one this pass just attempted, so
      // reporting it directly puts a count in the log that is one above what
      // the message claims. An operator reconciling the two would find the
      // message wrong rather than the count.
      const untried = eligible.length - 1;
      if (untried > 0) {
        // LATCHED, like the all-quarantined error and for the same reason
        // stated there: an unlatched line on a thirty second tick is two a
        // minute for as long as the state lasts, and this state can last.
        attemptBoundReported = true;
        if (!boundAlreadyReported) {
          logger.warn(
            { maxAttempts, untried, window },
            "every Dropbox sync attempt this tick did nothing and the attempt bound was reached; an eligible report was not tried",
          );
        }
      }
      return finish(last);
    }

    // NO LINE HERE, deliberately. Every attempt already logged the rule that
    // released it (`reportWhy`) and the reason it did nothing, so a third line
    // saying the walk continued adds no fact. It is not free either: this runs
    // on a thirty second tick, and the same argument the all-quarantined latch
    // is built on applies, that an unlatched line on a repeating path is how a
    // log stops being read. The bound's own warning below is the one thing the
    // other lines cannot say.
  }
}

/**
 * The bound, resolved and validated in ONE place, the same way the lease is.
 *
 * Refused at zero as well as below it. A zero would make the walk deliver
 * nothing for ever while every other signal in the file stayed healthy:
 * candidates read, nothing claimed, no failure counted, no log line saying
 * anything is wrong. That is the shape of a silent outage, so it throws rather
 * than being clamped, and a throw is reported by the poller as a broken loop.
 *
 * UNREACHABLE IN PRODUCTION TODAY, and saying so is the point rather than an
 * admission. `dropbox-sync-boot.ts` builds the config from two environment
 * variables and passes `{ rootFolder, syncEpoch }` alone, so this knob, the
 * lease, the window, the size cap and the upload deadline are every one of them
 * defaults. Nothing here is defended against a mis-typed environment variable,
 * because there is no environment variable; what it is defended against is the
 * next caller that starts passing a config. `leaseSecondsOf` above carries the
 * same property and states it the same way. An earlier version of this comment
 * claimed the environment could reach it, which is the kind of false statement
 * this file treats as a defect in its own right.
 */
function maxAttemptsOf(
  config: DropboxSyncConfig,
  candidateWindow: number,
): number {
  // THE RESOLVED WINDOW, not the constant. Checking against
  // `SYNC_CANDIDATE_WINDOW` accepted `{ candidateWindow: 1,
  // maxAttemptsPerTick: 3 }`, and because each pass takes its own read that
  // configuration really does make three attempts against a window of one:
  // every read excludes what the last attempt touched and offers the next row.
  // The ceiling has to be the window this tick will actually use. Raised by a
  // review bot on a second pass.
  //
  // The window is checked here too, though it is not this function's field.
  // Once the ceiling is derived from it, a window below one makes every
  // `maxAttemptsPerTick` throw with a message about the wrong setting, and a
  // window of zero is its own silent outage: `listCandidates` would return
  // nothing for ever while every other signal stayed healthy, which is exactly
  // the shape refused below.
  if (!Number.isInteger(candidateWindow) || candidateWindow < 1) {
    throw new RangeError(
      `candidateWindow must be an integer of at least 1; got ${candidateWindow}`,
    );
  }
  const maxAttempts = config.maxAttemptsPerTick ?? SYNC_MAX_ATTEMPTS_PER_TICK;
  // BOTH ENDS. The first version checked only the lower one, which is the end
  // the constant's docblock does not argue about: its entire cost case is that
  // a tick rendering the whole window would spend minutes of event loop to
  // deliver one report. Accepting 25, or a million, while refusing 0 enforces
  // the bound nobody was worried about and leaves the one that was. The window
  // is the ceiling because `attempted` drains `eligible` anyway, and it is
  // also the number the docblock calls unacceptable, so it is the right
  // refusal. `leaseSecondsOf` bounds both ends for the same reason.
  if (
    !Number.isInteger(maxAttempts) ||
    maxAttempts < 1 ||
    maxAttempts > candidateWindow
  ) {
    throw new RangeError(
      `maxAttemptsPerTick must be an integer between 1 and ${candidateWindow}; got ${maxAttempts}`,
    );
  }
  return maxAttempts;
}

/**
 * Claim one candidate and sync it, or report that somebody else holds it.
 *
 * Extracted so the walk above reads as a walk. `reportWhy` belongs here rather
 * than at the top of the tick: it names the rule that RELEASED this report, and
 * a tick that attempts three reports has three of those to say, not one.
 */
async function attemptOne(
  candidate: SyncCandidate,
  deps: DropboxSyncDeps,
  leaseSeconds: number,
  now: Date,
): Promise<SyncTickResult> {
  reportWhy(candidate, now);
  // The candidate's OWN jobsite is passed, so the claim can refuse a snapshot
  // that has gone stale. `syncOne` freezes the Dropbox destination from these
  // fields rather than re-reading them, and a report re-filed since this batch
  // was listed would otherwise be delivered into the previous general
  // contractor's folder. See `claim`.
  if (
    !(await deps.store.claim(
      candidate.reportId,
      candidate.projectId,
      leaseSeconds,
    ))
  ) {
    return { kind: "raced", reportId: candidate.reportId };
  }
  return await syncOne(candidate, deps);
}

/**
 * Whether an attempt's outcome is the end of the tick.
 *
 * The whole decision of this card, so it is one named predicate rather than a
 * condition inlined into the walk. The rule is: the walk continues past an
 * outcome that neither DELIVERED nor COUNTED A FAILURE, and stops on every
 * other one.
 *
 * An earlier version of this sentence said "touched nothing", which is false
 * of one of the two outcomes it continues on: `render-race` reaches its return
 * only after `release` writes `retry_after` sixty seconds out. What matters is
 * not whether a write happened but whether the report moved towards the client
 * or towards a backoff, and a released report has done neither.
 *
 *  - `raced` CONTINUES. The claim was refused, so this process did no work and
 *    wrote nothing on this attempt. On one instance that means the row already
 *    carries a lease or a backoff this process wrote, or the report has been
 *    deleted; on two it would mean another worker. Either way there is nothing
 *    here to do. `job-runner.ts` already continues its own claim loop on
 *    exactly this outcome.
 *  - `render-race` CONTINUES. This is the outcome the card is about. No
 *    counter moves, on purpose: the report is popular, not broken. It keeps
 *    `behind_since`, so it returns to the head of the queue as soon as the
 *    sixty second nudge `release` writes has passed, and before this it also
 *    kept the tick. It does not keep the head of the queue THROUGHOUT, which
 *    an earlier version of this line implied and the file's own header
 *    correctly denies: that same write excludes it from the next two reads.
 *  - `render-busy` CONTINUES, and it used to STOP. Both readings were correct
 *    for their own code. It stopped because the top of the tick yielded on the
 *    same condition before querying anything, so continuing would have walked
 *    past the guarantee that check gave. That check is gone, and this outcome is
 *    no longer tick-wide: it means THIS report needed a redraw while a person
 *    was rendering, which is `render-race` in every respect that matters here.
 *    No counter moves, `release` writes the same sixty second nudge, and the
 *    report keeps `behind_since`. Stopping would spend the whole tick on one
 *    report that happens to be at the head of the queue, while the report behind
 *    it may need no render at all, and that delivery is what this change exists
 *    to let through.
 *  - `synced` STOPS. One delivery per tick is the deliberate cap.
 *  - `nothing-newer` STOPS. A write landed and the row leaves the behind set,
 *    so it cannot recur and cannot starve anything. Continuing would only buy
 *    a second render in a tick that already spent one.
 *  - `failed` STOPS, either classification. A counter moved and the row backed
 *    off, so this report is no longer at the head and the queue moves on its
 *    own next tick. Continuing after a TRANSIENT failure would also mean
 *    retrying Dropbox immediately after Dropbox failed, which is exactly the
 *    traffic the backoff curve exists to prevent.
 *  - `idle` and `deferred` are outcomes of the tick, never of an attempt, so
 *    they cannot arrive here. They are documented anyway because the list is
 *    what a reader checks a new member against.
 *
 * WHAT ACTUALLY FORCES A DECISION ON A NEW MEMBER is the exhaustive record in
 * the test, not this list and not the shape of the expression below. Being a
 * deny-list, this returns true for anything it does not name, so a member
 * added to `SyncTickResult` defaults to STOPPING the tick. That is the safe
 * default and it is deliberate. An earlier version of this comment claimed the
 * opposite, that a new outcome would silently CONTINUE the walk, which would
 * only be true of an allow-list and is the more alarming of the two readings,
 * so it is worth being clear which one is here.
 *
 * EXPORTED FOR ITS OWN TEST, and that is worth one line of justification since
 * nothing in production imports it. Reached through the walk, each of these
 * eight outcomes needs a fixture that produces it, and four of them are already
 * hard to stage; the two that cannot arrive at all could not be covered at any
 * price. So the walk is tested through behaviour and the CLASSIFICATION is
 * tested directly, which is the only way to assert that every member is
 * classified rather than that the ones a fixture reached are.
 */
export function endsTheTick(outcome: SyncTickResult): boolean {
  return (
    outcome.kind !== "raced" &&
    outcome.kind !== "render-race" &&
    outcome.kind !== "render-busy"
  );
}

function isEligible(candidate: SyncCandidate, now: Date): boolean {
  return decideSyncEligibility({
    updatedAt: candidate.reportUpdatedAt,
    behindSince: candidate.behindSince,
    now,
  }).eligible;
}

/**
 * Log WHICH rule released this report.
 *
 * `decideSyncEligibility` returns a reason as well as a boolean, and its own doc
 * comment justifies that by saying the reason is an operational signal. It was
 * not one: the only production caller read `.eligible` and dropped the reason on
 * the floor, so the signal existed exclusively for the tests. A justification
 * that is only true of the test suite is the same defect as a test name that
 * over-promises, one layer up.
 *
 * Two things worth seeing in the logs. `ceiling-reached` means the settling
 * window did not get to answer, and READ IT NARROWLY: it used to imply somebody
 * editing faster than every two minutes for ten straight, which is a frantic
 * pace, and at a five minute quiet period it takes only a correction or two
 * spread across the same ten. So it is now an ordinary outcome for a steadily
 * edited report rather than a rare backstop, and a rising count is not by
 * itself a problem to chase. Either `*-without-anchor` means the marking
 * statement did not run for that row, which the store's own comments describe
 * as upstream breakage, so it is a warning rather than a note.
 */
function reportWhy(candidate: SyncCandidate, now: Date): void {
  const { reason } = decideSyncEligibility({
    updatedAt: candidate.reportUpdatedAt,
    behindSince: candidate.behindSince,
    now,
  });

  if (reason === "quiet-period-elapsed-without-anchor") {
    logger.warn(
      { reportId: candidate.reportId },
      "syncing a report that has no behind_since anchor; the marking statement did not reach it",
    );
    return;
  }
  logger.info(
    { reportId: candidate.reportId, reason },
    "picked a report to push to Dropbox",
  );
}

/**
 * TAKES NO CLOCK, AND THE ABSENCE IS THE GUARANTEE.
 *
 * It used to take the pass's clock reading, which is correct for deciding
 * eligibility and wrong for everything in here. Every retry this function
 * schedules is scheduled AFTER work that is allowed to run for two minutes, so
 * a wait added to the reading taken at the top of the pass was written into the
 * past: the row became claimable again on the very next tick and the backoff
 * curve did nothing until its third step.
 *
 * The fix is not a fresher reading, it is no reading. Every path below hands
 * the store a DURATION and the database adds it to its own clock at the moment
 * of the write. Re-introducing the parameter is the shape of the regression, so
 * the compiler is the first thing that has to be argued with.
 */
async function syncOne(
  candidate: SyncCandidate,
  deps: DropboxSyncDeps,
): Promise<SyncTickResult> {
  const { store, uploader, config } = deps;
  const { reportId } = candidate;

  try {
    // Reuse the frozen path, or compute and freeze one. Recorded as soon as it
    // is computed, before the folder exists and long before anything uploads:
    // a failure in between would otherwise recompute next time from a project
    // name that may have been edited, and the report would end up in two
    // folders.
    let relativePath = candidate.dropboxPath;
    if (!relativePath) {
      relativePath = dropboxRelativePdfPath(
        reportId,
        candidate.projectId,
        candidate.projectName,
      );
      await store.recordDropboxPath(reportId, relativePath);
    }
    // Joined here, never stored. See dropboxRelativePdfPath.
    const dropboxPath = joinDropboxPath(config.rootFolder, relativePath);

    // THE PORT DECIDES, and this file no longer asks about rendering at all.
    //
    // There used to be two checks on `isRenderInFlight()`, one here and one at
    // the top of the tick, and both were wrong in the same way: they stood
    // aside for a render this sweeper was usually not going to perform. The
    // report being delivered normally has a fresh file already, because
    // `report-pipeline.ts` draws it at generation time and the quiet period
    // expires minutes later, and that answer comes off a cheap path inside
    // `ensureFreshPdf` that takes no render slot. So a person downloading
    // reports stopped every delivery to the general contractor while nothing
    // was actually contended.
    //
    // The question is now asked inside the renderer, synchronously and
    // immediately before the slot is taken, and reaches here as
    // `RENDER_YIELDED`. That is the only place it cannot be wrong: a predicate
    // on this side could only be the negation of the freshness check, which is
    // an upper bound (a memoized decline, a waiter on somebody else's render
    // and an unloadable document are all "not fresh" and all render nothing),
    // and it would be read at a different moment from the render it predicts.
    //
    // Give the lease straight back so the next tick can retry, exactly as
    // before. Unlike before, this outcome does not end the tick: the report
    // behind this one may need no render, and delivering it is the point.
    const localPath = await deps.ensureFreshPdf(reportId);
    if (localPath === RENDER_YIELDED) {
      await store.release(reportId, RENDER_RACE_RETRY_MS);
      logger.info(
        { reportId },
        "stood aside from a Dropbox sync because a person's report render is in flight; will retry",
      );
      return { kind: "render-busy", reportId };
    }
    if (localPath === null) {
      // No such report, or a render failed with nothing on disk to fall back
      // on. Transient: the report may well render on the next attempt, and
      // dead-lettering a report because one render failed is exactly the
      // over-eager permanence this taxonomy exists to avoid.
      return await failTransiently(
        deps,
        candidate,
        "no servable PDF for this report",
      );
    }

    // Re-read AFTER the render, because the render is what would have moved it.
    const stored = await store.readStoredPdfRender(reportId);
    // Both halves of this condition are the same outcome and always were: no
    // such report, and a report with no recorded render, are equally "there is
    // nothing here to describe the bytes we are about to send". Written as one
    // check on `stored` so TypeScript narrows it for the guard below, which
    // reads `stored.pdfProjectName` directly; the behaviour is unchanged. The
    // three `stored?.` reads further down keep their optional chaining, which
    // is now redundant rather than load-bearing.
    const pdfRevision = stored?.pdfRevision ?? null;
    if (stored === null || pdfRevision === null) {
      return await failTransiently(
        deps,
        candidate,
        "PDF exists on disk but no revision is recorded for it",
      );
    }

    if (pdfRevision < candidate.reportRevision) {
      // `ensureFreshPdf` exhausted its attempts and handed back the STALE file.
      // Uploading it would put an old document in the client's folder labelled
      // as the current one, which is the one outcome worse than not uploading.
      //
      // Not a failure of any kind, so no counter moves. This report is popular,
      // not broken, and an earlier design scored it as a render failure and
      // burned the cap on it.
      await store.release(reportId, RENDER_RACE_RETRY_MS);
      logger.info(
        { reportId, pdfRevision, reportRevision: candidate.reportRevision },
        "skipped a Dropbox sync because the rendered PDF is older than the report; will retry",
      );
      return { kind: "render-race", reportId };
    }

    // A HIGHER pdfRevision is normal and fine: a concurrent download rendered a
    // newer revision while this ran, and the bytes on disk are strictly better
    // than what was asked for. What gets RECORDED is the revision actually on
    // disk, never `candidate.reportRevision` and never a fresh read of it, so an
    // edit landing mid-upload correctly leaves this row behind rather than being
    // recorded as delivered.

    // THE SAME REFUSAL ON THE NAME AXIS, and it is what makes the rename clause
    // converge instead of looping.
    //
    // The eligibility clause asks whether the delivered name differs from the
    // LIVE jobsite name, while `recordSuccess` records the name the render
    // actually drew. Those two meet on a render that picked the rename up, and
    // only on that. If `ensureFreshPdf` handed back a stale file, uploading it
    // would put the old jobsite name in the client's folder AND record it as
    // delivered, leaving the row behind on the very next tick: a full render and
    // a full overwrite of the general contractor's file every thirty seconds,
    // for ever. That is the same shape as the two-build fight that killed the
    // renderer clause, arriving through a different door.
    //
    // A COUNTED FAILURE, NOT A RACE, and that is the correction. The arm above
    // releases without moving a counter because a revision it does not like is
    // genuinely contention: another render is in flight and will resolve it.
    // This one is not, and three reviewers found the same loop independently.
    // There are two ways in and NEITHER heals on retry:
    //
    //   1. `ensureFreshPdf` DECLINES. `regenerate` reads a null
    //      `pdf_project_name` as "cannot tell" rather than as a rename, on
    //      purpose, so for a report with an omitted photo and a null name it
    //      returns the stored file and stamps nothing. The freshness check refuses that
    //      same file for ever, so the two never meet.
    //   2. The render THROWS. `renderOnce` falls back to the stored file, whose
    //      name never advances, so a persistent render fault loops the same way.
    //
    // Released at a flat sixty seconds, either one is claimed, rendered and
    // released on every other tick, for ever, burning a render each time and
    // moving nothing. `release` does not clear `behind_since`, so the row keeps
    // its anchor and returns to the front under `ORDER BY s.behind_since ASC`
    // as soon as the nudge expires. `failTransiently` is what this needs
    // instead: it backs off on the same curve as every other failure here, to a
    // thirty minute ceiling, and it MOVES A COUNTER, so the fault stops being
    // invisible.
    //
    // This used to argue from a stronger consequence, that two such rows
    // deliver nothing at all because the pass delivers one report per tick.
    // That is no longer true, and it is worth saying which part changed rather
    // than quietly deleting it: the walk added for card 86bbm9232 steps past
    // exactly this outcome, so two of these rows now cost attempts rather than
    // the whole tick. The conclusion is unchanged and rests on the counter.
    //
    // WHAT THIS DELIBERATELY STILL WITHHOLDS, because an earlier version of
    // this comment claimed the opposite and was wrong. The guard is NOT scoped
    // to reports the name clause selected; it runs for every report reaching
    // this point. So a report behind on the RENDERER whose drawn name is
    // unknown is now withheld where it used to be delivered. That is a real
    // narrowing and it is the right side to err on: the alternative is
    // uploading a file we cannot vouch for and recording an unknown name, which
    // leaves the row behind and rewrites the contractor's document on every
    // tick. Withholding is bounded and visible; looping into their storage is
    // neither. Measured against production before merging: zero reports have a
    // null `pdf_project_name`, so the withheld population is empty today.
    if (stored.pdfProjectName !== candidate.projectName) {
      return await failTransiently(
        deps,
        candidate,
        stored.pdfProjectName === null
          ? "the rendered PDF does not record which jobsite name is printed on it"
          : "the rendered PDF still carries an older jobsite name",
      );
    }

    // NOTHING TO SEND. The set on disk is the set already delivered, so the
    // general contractor is holding these exact bytes and uploading would
    // rewrite a document they may already be reading, for no change.
    //
    // COMPARED AS A SET, not one field then the next. Any one alone is
    // satisfiable while the file genuinely differs: a rebuild that only moved
    // the renderer leaves the revision equal, one that only moved the content
    // leaves the renderer equal, and a rename moves neither.
    //
    // EVERY OPTIONAL MEMBER MUST BE KNOWN. `null === null` is not "the same
    // file", it is two unknowns, and this branch would turn that into a
    // decision not to deliver. The delivered copy and the copy on disk can be
    // from two different builds that both predate one of these columns, because
    // a download can re-render between two uploads. An unknown renderer falls
    // through to the upload, which costs one overwrite and cannot silently
    // withhold a client deliverable. Raised by the red team.
    //
    // THE NAME MEMBER IS DIFFERENT, and saying so matters because the sentence
    // above does not apply to it. An unknown drawn name never reaches here at
    // all: the guard forty lines up refuses it as a counted failure, so
    // `stored.pdfProjectName` is provably a non-null string by this point and
    // its null check cannot fire. It stays as the thing that keeps this branch
    // correct if that guard is ever relaxed, which is the same defence-in-depth
    // argument `ensure-fresh-pdf.ts` makes about its own containment check. Do
    // not go looking for the test that kills it; there cannot be one.
    //
    // THE NAME AXIS HAD TO JOIN THIS TEST, not just the eligibility clause. A
    // rename moves neither the revision nor the renderer, so with the name left
    // out of this comparison a renamed report is selected, re-rendered with the
    // corrected cover, and then declared already delivered on the strength of
    // the two axes that did not move. The clause would have been live and the
    // upload would never have happened.
    //
    // Every side comes from the same two sources. The delivered halves are on
    // the candidate row, read in the same statement that selected it; the disk
    // halves are the post-render read above. None of them is
    // `PDF_LAYOUT_VERSION` or the live project name, because the question is
    // what the two FILES are, not what this process would draw.
    //
    // THE VOUCHED TERM COMES FIRST, and it is not a null check in disguise. The
    // three comparisons below ask whether the file on disk matches the file the
    // ROW SAYS was delivered. That question is only worth asking when the row's
    // description was written by a build that knew those columns existed; when
    // it was not, the description belongs to an OLDER delivery and the equality
    // can be satisfied by a coincidence.
    //
    // Without this term the failure is not a wrong answer, it is a loop. An
    // unvouched row is behind by construction, so it is selected; if the values
    // happen to match, this branch settles it through `recordNothingToSend` or
    // `recordRendererDecline`, NEITHER of which writes a stamp. The row is still
    // unvouched, `markReportsBehind` re-marks it on the next pass, and the
    // sweeper burns a full render every thirty seconds, for ever. Measured
    // against production: all four delivered rows match on every axis, so all
    // four would take that path on the deploy that adds the columns.
    //
    // An EXPLICIT term rather than reading a nulled value, deliberately. Nulling
    // the description in the SELECT would also work today, and it would put the
    // whole invariant in an implicit agreement between the predicate, the
    // SELECT, the mapper and the shape of this conjunction, which no single test
    // can see. Named, it is one term, one test and one mutant.
    if (
      candidate.deliveryDescriptionVouched &&
      pdfRevision === candidate.syncedRevision &&
      stored?.pdfLayoutVersion != null &&
      stored.pdfLayoutVersion === candidate.syncedLayoutVersion &&
      stored.pdfProjectName != null &&
      stored.pdfProjectName === candidate.syncedProjectName
    ) {
      // TWO WAYS TO SETTLE, told apart by who drew the file on disk. Drawn by
      // this build: the plain bookkeeping, nothing was offered and refused.
      // Drawn by anything else: the render this pass just awaited was this
      // build's OFFER of a rebuild, and it came back with the old file, a
      // deliberate decline or a fault fallback, the runner cannot tell which.
      // Without the stamp, the proactive clause in `reportIsBehind` re-marks
      // this row on the very next tick and burns a render every thirty
      // seconds to reach this same branch, for ever. The stamp settles it for
      // this renderer version; the next version re-offers exactly once.
      const declined = stored.pdfLayoutVersion !== PDF_LAYOUT_VERSION;
      if (declined) {
        await store.recordRendererDecline(reportId, PDF_LAYOUT_VERSION);
      } else {
        await store.recordNothingToSend(reportId);
      }
      // A landed write, so it clears the un-recorded-failure counter for the
      // same reason the success and failure paths do. See
      // `noteRowAcceptedAWrite`: the rule is that any write this row accepts
      // proves the row accepts writes, not that the write was a delivery.
      noteRowAcceptedAWrite(reportId);
      logger.info(
        {
          reportId,
          pdfRevision,
          layoutVersion: stored.pdfLayoutVersion,
          // The axis this branch gained last, and the one a production read
          // would otherwise have no way to see.
          projectName: stored.pdfProjectName,
          // True when the settle was the decline stamp rather than the plain
          // already-delivered case, so a report parked at an older rendering
          // is findable in the logs by this field alone.
          rendererDeclined: declined,
        },
        "skipped a Dropbox sync because the delivered file is the file on disk",
      );
      return { kind: "nothing-newer", reportId };
    }

    const bytes = await deps.pdfSizeBytes(localPath);
    // The cheap pre-filter half of the pair; see `DropboxClientOptions.maxPdfBytes`
    // for why both halves exist. This one refuses without a folder round trip and
    // dead-letters with no network call at all.
    //
    // The tick already made this call as its gate, so it cannot throw here.
    const maxBytes = maxPdfBytesOf(config);
    if (bytes > maxBytes) {
      // Dead-lettered in ONE write, not counted towards the cap one tick at a
      // time. Retrying cannot make a file smaller, so the increment path would
      // reach the same answer five ticks later having run four more pdfkit
      // renders on the event loop for nothing. The outside voice caught that
      // this said "immediately" while doing the slow thing.
      const reason = `rendered PDF is ${bytes} bytes, above the ${maxBytes} byte ceiling for a single-shot upload`;
      // Sanitised like the other two writers of this column. `reason` is built
      // from two integers today, so this is not reachable, and that is exactly
      // why it is here: two of three call sites sanitising is how the next
      // caller reintroduces the write loop this change exists to bound.
      await store.deadLetter(reportId, sanitiseStoredError(reason));
      logger.error(
        { reportId, bytes, maxBytes },
        "a report PDF is too large to push to Dropbox; it will not be retried",
      );
      return { kind: "failed", reportId, classification: "permanent" };
    }

    // One deadline covering both network calls. See DropboxUploader: without
    // it, a Dropbox connection that trickles bytes stalls the whole sweeper
    // rather than one report, because the poller's guard waits on this promise.
    const folder = dropboxPath.slice(0, dropboxPath.lastIndexOf("/"));
    const deadline = new AbortController();
    const deadlineMs = config.uploadDeadlineMs ?? UPLOAD_DEADLINE_MS;
    const timer = setTimeout(() => deadline.abort(), deadlineMs);
    try {
      await uploader.ensureFolder(folder, deadline.signal);
      await uploader.uploadPdf(dropboxPath, localPath, deadline.signal);
    } catch (err) {
      // An abort is about the world, not about this report, so it takes the
      // backoff curve rather than the cap. Rethrown as a classified error so
      // the catch below does not have to guess.
      //
      // A CLASSIFIED ERROR OUTRANKS THE TIMER, because this branch asks whether
      // the SIGNAL fired and not whether the signal caused THIS error. The two
      // come apart: `ensureFolder` can spend nearly the whole deadline, leaving
      // the timer to fire while `uploadPdf` is doing its local open and size
      // check, and the oversized report would then be relabelled transient. That
      // matters more than it sounds, because a transient oversize never leaves
      // the queue: it stays the oldest undelivered report and latches the
      // delivery-stopped alarm on for every other report behind it.
      //
      // A real abort cannot be hidden by this. The client raises `signal.reason`
      // for a cancelled refresh and `fetch` throws its own AbortError, and
      // neither is a `DropboxSyncError`, so both still take the branch below.
      if (deadline.signal.aborted && !(err instanceof DropboxSyncError)) {
        throw new DropboxSyncError(
          `Dropbox did not respond within ${deadlineMs}ms`,
          "transient",
        );
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }

    // The renderer that drew the bytes just uploaded, from the same post-render
    // read that supplied the revision, never this process's own constant. A
    // declined rebuild uploads the OLDER file, so stamping the running build
    // would record a rendering the general contractor was never sent, and the
    // next renderer improvement would then be suppressed as already delivered.
    const recorded = await store.recordSuccess(
      reportId,
      pdfRevision,
      stored?.pdfLayoutVersion ?? null,
      stored?.pdfProjectName ?? null,
      // The RELATIVE path, which is the form the column is frozen in, and the
      // same value recorded as abandoned below. It fences the update: see the
      // store's docblock for the stale-worker race it closes.
      relativePath,
    );
    // CLEARED ON BOTH PATHS, including the one where the update matched no row,
    // and that is deliberate rather than the comment this replaces.
    //
    // The counter bounds a loop where the DATABASE will not accept a write. A
    // zero-row update is not that: the statement executed and committed, it
    // simply had no target because the row was deleted under the lease. The
    // next tick recreates a row and the report starts a fresh life, so holding
    // a count against it from the previous one would spend that life's three
    // attempts before it began.
    //
    // The earlier wording, "a landed write", stopped being true the moment this
    // could answer false.
    noteRowAcceptedAWrite(reportId);

    if (!recorded) {
      // THE BYTES ARE IN A FOLDER THIS REPORT HAS LEFT.
      //
      // The only way to get here is the sync row disappearing between `claim`
      // and now, and TWO things delete it. The re-filing route does, when the
      // report moves to another jobsite. So does deleting the report, through
      // the schema's cascade, and that one is worth naming separately: the
      // report is gone by the time this runs, so the foreign key refuses the
      // record below and the catch around it is what keeps the path in the
      // log. An earlier version of this comment said "exactly one thing",
      // which made the second case read as impossible rather than as handled.
      //
      // `claim` fences a
      // stale candidate against the report's CURRENT project, but that fence is
      // taken at claim time; the work after it is not bounded by the lease,
      // because only the upload leg carries a deadline and the render ahead of
      // it waits on an unbounded queue. So a slow render can put this upload
      // outside its own lease, after which the route sees no live lease, reads
      // `synced_at IS NULL` (this function is its only writer, and it has not
      // run yet), and re-files the report believing nothing was ever sent.
      //
      // `dropboxPath` here is the FROZEN destination for the OLD jobsite, so it
      // is precisely the file nobody would otherwise know about. Recording it is
      // the only thing that keeps it findable: the next tick recreates a
      // pristine row and uploads to the new jobsite's folder, leaving this file
      // with nothing pointing at it.
      //
      // `error`, not `warn`. A file in a client's folder that no record
      // mentions is the failure the re-filing feature exists to prevent, and
      // this is the one place in the system that can see it happen.
      //
      // Guarded the way `unparkOthers` below is, and for the identical reason
      // its comment gives: this is bookkeeping about a delivery that HAPPENED,
      // and a throw here must not turn it into a delivery reported as failed.
      // That shape has burned this repo before, on the delete route.
      try {
        await store.recordAbandonedDelivery(reportId, relativePath, new Date());
      } catch (err) {
        logger.error(
          { reportId, dropboxPath, err },
          "could not record an abandoned Dropbox delivery; the file above is " +
            "in a folder this report has left and nothing now points at it",
        );
      }
      logger.error(
        { reportId, syncedRevision: pdfRevision, dropboxPath },
        "uploaded a report PDF into a jobsite folder the report has left; " +
          "its delivery record was removed while this upload was running",
      );
    } else {
      logger.info(
        { reportId, syncedRevision: pdfRevision, dropboxPath },
        "pushed a report PDF to Dropbox",
      );
    }
    // THE RECOVERY SIGNAL. This upload is the only evidence anywhere in the
    // system that Dropbox is answering, and without it every other report waits
    // out its own backoff to find out something we already know. Deliberately
    // AFTER the success is recorded and OUTSIDE the try that wraps the upload:
    // it is bookkeeping about other rows, and a failure here must not turn a
    // delivery that happened into a delivery reported as failed. That shape has
    // burned this repo before, on the delete route.
    await unparkOthers(deps, reportId);
    return { kind: "synced", reportId, syncedRevision: pdfRevision };
  } catch (err) {
    const classified =
      err instanceof DropboxSyncError
        ? err
        : // Everything unrecognised is transient. See DropboxSyncError: a wrong
          // guess towards transient costs a retry, a wrong guess towards
          // permanent dead-letters a client deliverable with no way back that
          // does not involve SQL.
          new DropboxSyncError(messageOf(err), "transient");

    if (classified.kind === "permanent") {
      return await failPermanently(deps, candidate, classified.message);
    }
    return await failTransiently(
      deps,
      candidate,
      classified.message,
      classified.retryAfterMs,
    );
  }
}

/**
 * Run the write that RECORDS a failure, and never let it become the failure.
 *
 * `failTransiently` and `failPermanently` are both called from inside the catch
 * block in `syncOne`, so they are the last frame that can swallow anything. A
 * throw from here has nothing above it but the poller, which treats a throw as
 * the loop itself having broken: it logs "the tick crashed" while the lease
 * parks the row for its full `SYNC_LEASE_SECONDS`, with no counter moved and no
 * error recorded. That is a worse outcome than the fault being reported, and it
 * has happened once, when `new Date(NaN)` reached drizzle.
 *
 * ONE HELPER RATHER THAN TWO TRY BLOCKS, because the first version of this
 * guarded only the transient path and a red team found the permanent twin
 * uncovered. A third failure path added later gets the guard by construction.
 *
 * Returns whether the write landed. The caller still reports the failure it was
 * called about either way; the row simply keeps its lease until it expires.
 *
 * WHAT BOUNDS THE DETERMINISTIC CASE is `unrecordedFailures` below, and it is
 * in process memory rather than in the row for the reason that defines the
 * defect: the row is what will not accept a write. Claim, fail, fail to record,
 * lease expires five minutes later, repeat, with `permanent_failures` never
 * climbing towards its cap because that counter is exactly what could not be
 * written. Sentry saw every iteration and nothing ended it.
 */
async function recordFailure(
  write: () => Promise<void>,
  candidate: SyncCandidate,
  stage: string,
  leaseSeconds: number,
): Promise<boolean> {
  try {
    await write();
    // A landed write means the row accepts writes, so whatever was wrong is
    // over. Clearing here rather than on success is deliberate: this counter is
    // about the DATABASE, not about Dropbox, and a report can go on failing to
    // deliver for weeks while its bookkeeping is perfectly healthy. Counting
    // those towards a quarantine would take a report away from the client for a
    // fault it does not have.
    noteRowAcceptedAWrite(candidate.reportId);
    return true;
  } catch (err) {
    const consecutive = noteUnrecordedFailure(candidate.reportId);
    captureJobError(err, "dropbox_record_failure", candidate.reportId);
    logger.error(
      {
        err,
        reportId: candidate.reportId,
        stage,
        leaseSeconds,
        consecutive,
        quarantineAt: MAX_UNRECORDED_FAILURES,
      },
      "could not record a Dropbox delivery failure; nothing was written, so the row waits out its lease",
    );
    if (consecutive >= MAX_UNRECORDED_FAILURES) {
      // Loud, and a separate Sentry event from the write failures above. Those
      // say "a write failed", which is a blip most of the time; this one says
      // "a client deliverable has been given up on", which is the sentence a
      // person has to act on and the one the previous behaviour never produced.
      logger.error(
        { reportId: candidate.reportId, consecutive, stage },
        "giving up on a report until this process restarts: its delivery failure could not be recorded, so nothing would ever stop it retrying",
      );
      captureJobError(
        new Error(
          `report ${candidate.reportId} quarantined after ${consecutive} unrecordable delivery failures`,
        ),
        "dropbox_quarantined",
        candidate.reportId,
      );
    }
    return false;
  }
}

/**
 * Reports this PROCESS has stopped picking up, and how many times in a row its
 * bookkeeping write failed. See `MAX_UNRECORDED_FAILURES`.
 *
 * Module-local, like `ticking` and the render bookkeeping, and it carries the
 * same caveat as those: on a second instance each process keeps its own count,
 * so a report would get three attempts per process rather than three in total.
 * The file header already says not to scale this service out, and this is one
 * more reason rather than a new one.
 */
const unrecordedFailures = new Map<number, number>();

/**
 * Put back what the top of the tick cleared, for an attempt that stood aside.
 *
 * A REAL FUNCTION rather than one line inline, because the paragraph at the top
 * of the tick warns the next reader that deleting this is silent, and a warning
 * that names something ungreppable sends them looking for a guard they conclude
 * was never written.
 *
 * The rule it carries: an attempt that stood aside for a person's render
 * observed CONTENTION, not the queue's health, so it is not evidence that a
 * bound this process already reported has gone away. Without it a busy period
 * re-reports that bound on every tick that reaches it, which is the volume the
 * latch exists to prevent, and the blanket check this change removed used to
 * give the rule for free by returning before the clear.
 *
 * APPLIED TO THE TICK'S OUTCOME, not to an attempt, and that distinction was a
 * defect once. Restoring on every attempt that stood aside also restored it for
 * a tick that stood aside and then DELIVERED, which did look at the queue and
 * did settle it; the next real bound warning was then suppressed. `finish` in
 * the tick is the single place this is applied.
 */
function restoreBoundLatchOnYield(boundAlreadyReported: boolean): void {
  attemptBoundReported = boundAlreadyReported;
}

/** Latch for the all-quarantined alarm, so it says so once, not every tick. */
let allQuarantinedReported = false;

/** The same, for the attempt bound's warning. See where it is written. */
let attemptBoundReported = false;

/**
 * A cap on that map, because it is the one structure here that only ever grows.
 *
 * An entry is added when a bookkeeping write fails and removed when one lands,
 * so a report whose write NEVER succeeds keeps its entry until the process
 * restarts. That is the intended behaviour for the quarantine itself, and it
 * also means a long-lived process meeting a long series of distinct bad reports
 * has nothing bounding the map.
 *
 * Sized on its own terms, at twenty times `SYNC_CANDIDATE_WINDOW`, rather
 * than on the alarm below: an entry is created by ONE failed write while the
 * alarm needs three consecutive failures on every candidate, so a process
 * meeting intermittent write failures across five hundred distinct reports
 * fills this map without the alarm ever firing. An earlier version claimed
 * the alarm necessarily came first, and it does not. Past the cap the oldest
 * entry goes, which at worst grants a very old report its attempts back.
 */
const MAX_TRACKED_UNRECORDED = 500;

function noteUnrecordedFailure(reportId: number): number {
  const consecutive = (unrecordedFailures.get(reportId) ?? 0) + 1;
  // Delete before set, so an existing key moves to the end of the insertion
  // order and the eviction below takes the genuinely oldest rather than the
  // most recently touched. Map iteration order is insertion order and updating
  // a value does not change it.
  unrecordedFailures.delete(reportId);
  unrecordedFailures.set(reportId, consecutive);
  while (unrecordedFailures.size > MAX_TRACKED_UNRECORDED) {
    const oldest = unrecordedFailures.keys().next();
    if (oldest.done) break;
    unrecordedFailures.delete(oldest.value);
    logger.warn(
      { evicted: oldest.value, cap: MAX_TRACKED_UNRECORDED },
      "dropped the oldest un-recorded-failure count to stay under the cap; that report gets its attempts back",
    );
  }
  return consecutive;
}

/**
 * A write to this report's row LANDED, so whatever was refusing writes is over.
 *
 * Hoisted rather than inlined, because the counter is named, documented and
 * tested as CONSECUTIVE and it was only being cleared on one of the several
 * writes that prove the row is healthy. A report that failed to record once a
 * week, delivering fine in between, reached the cap in three weeks and was then
 * quarantined for the life of the process with a perfectly healthy database,
 * while the alarm told an operator to restart. Found by the red team, and it is
 * the third time in this card that a fix landed on one of a pair; a helper is
 * what stops the fourth.
 */
function noteRowAcceptedAWrite(reportId: number): void {
  unrecordedFailures.delete(reportId);
}

function isQuarantined(reportId: number): boolean {
  return (unrecordedFailures.get(reportId) ?? 0) >= MAX_UNRECORDED_FAILURES;
}

/**
 * Forget every quarantine. EXPORTED FOR TESTS ONLY.
 *
 * Module state that survives between tests is a test that passes because of the
 * one before it. Nothing in production calls this: a restart is what clears a
 * quarantine, and that is the documented behaviour rather than an accident.
 */
export function resetQuarantineForTests(): void {
  unrecordedFailures.clear();
  allQuarantinedReported = false;
  // Not a quarantine, but the same kind of thing and the same hazard: a latch
  // left set by one test silences the line every later test would assert on.
  attemptBoundReported = false;
}

async function failPermanently(
  deps: DropboxSyncDeps,
  candidate: SyncCandidate,
  message: string,
): Promise<SyncTickResult> {
  // REPORTED UNCONDITIONALLY, and the load-bearing word is unconditionally
  // rather than first. An earlier version took `recordFailure`'s return value
  // and bailed out on false, which skipped everything below: Sentry then
  // carried "could not record a failure" and nothing at all about the delivery
  // fault that caused it, so the one alert a person acts on was replaced by an
  // alert about bookkeeping. A dead-lettered client deliverable is exactly the
  // failure a PM feels in the field, and pino never forwards it. Found by
  // cross-model review.
  //
  // Moving these two calls below the write is equivalent, and measured to be:
  // the mutation is not caught by any test because there is nothing left to
  // catch. Re-introducing the early return is caught.
  logger.error(
    {
      reportId: candidate.reportId,
      priorPermanentFailures: candidate.permanentFailures,
      reason: message,
    },
    "a report could not be pushed to Dropbox for a reason retrying will not fix",
  );
  captureJobError(
    new Error(message),
    "dropbox_permanent_failure",
    candidate.reportId,
  );
  await recordFailure(
    // Sanitised on the way to the DATABASE only. The log line above keeps the
    // message verbatim, because the byte that breaks the write is exactly the
    // detail a person diagnosing it needs to see.
    () =>
      deps.store.recordPermanentFailure(
        candidate.reportId,
        sanitiseStoredError(message),
      ),
    candidate,
    "recordPermanentFailure",
    leaseSecondsOf(deps),
  );
  return {
    kind: "failed",
    reportId: candidate.reportId,
    classification: "permanent",
  };
}

/**
 * Takes no clock, for the reason on `syncOne`. It computes HOW LONG to wait and
 * the database decides from when.
 */
async function failTransiently(
  deps: DropboxSyncDeps,
  candidate: SyncCandidate,
  message: string,
  retryAfterMs?: number,
): Promise<SyncTickResult> {
  // A 429 carries its own instruction and it wins, WITHIN THE CEILING.
  // Honouring the curve instead is how a rate limit becomes a rate limit that
  // never clears; honouring an unbounded header is how a report leaves for ever.
  //
  // This is the only number in the whole mechanism that originates outside the
  // process, and until the clamp it was also the only one with no bound, while
  // the curve two functions up has both a ceiling and an exponent clamp. A
  // `Retry-After: 86400` read as milliseconds by the client, an HTTP-date
  // variant parsed into a huge delta, or a broken proxy would park a client
  // deliverable years in the future after exactly one warning line.
  //
  // A non-finite value was worse than merely wrong. `new Date(NaN)` was an
  // Invalid Date, drizzle threw on it, and this function is called from the
  // CATCH block in syncOne, so that throw escaped syncOne and the whole tick:
  // the poller would log "the tick crashed" while the lease kept the row parked
  // for its full five minutes. Found by the red team. The store now refuses a
  // non-finite duration too, which is a second door on the same room rather
  // than a replacement for this one: this guard is what decides that a broken
  // header falls back to the CURVE, and without it the store's refusal would
  // turn a rate limit into that same escaped throw.
  //
  // THE FLOOR IS `BACKOFF_BASE_MS`, NOT ZERO, and that was the other half of
  // this card. The header is allowed to LENGTHEN a wait and never to shorten
  // one. `classifyDropboxFailure` admits `Retry-After: 0` (its own comment
  // calls that "the exact loop Dropbox's guide warns about" while guarding only
  // the absent header), and a zero wait writes `retry_after = now()`, which the
  // claim's exclusion admits on the very next tick. Since a header present at
  // all bypasses the curve, `transient_failures` gates nothing on that path, so
  // a sustained 429 storm would keep the sweeper hitting the client's own
  // rate-limited account twice a minute for ever. Flooring at the curve's first
  // step is still compliant, because HTTP's Retry-After is a minimum and
  // waiting longer always satisfies it. Found independently by two reviewers.
  const waitMs =
    retryAfterMs === undefined || !Number.isFinite(retryAfterMs)
      ? transientBackoffMs(candidate.transientFailures)
      : Math.min(Math.max(retryAfterMs, BACKOFF_BASE_MS), BACKOFF_CEILING_MS);
  // REPORTED UNCONDITIONALLY, exactly as in failPermanently, and for the same
  // reason. An earlier version bailed out when the bookkeeping write failed,
  // which left `recordFailure`'s line as the only signal: that one carries the
  // store error and says nothing about why the report could not be delivered.
  // The fault the operator needs disappeared behind the fault nobody can act
  // on. Fixed on the permanent path by cross-model review and missed here until
  // a second reviewer found the mirror image.
  logger.warn(
    { reportId: candidate.reportId, waitMs, reason: message },
    "a report could not be pushed to Dropbox; backing off",
  );
  // A duration, not an instant. See syncOne.
  await recordFailure(
    // Sanitised for the database, verbatim in the log above. See failPermanently.
    () =>
      deps.store.recordTransientFailure(
        candidate.reportId,
        sanitiseStoredError(message),
        waitMs,
      ),
    candidate,
    "recordTransientFailure",
    leaseSecondsOf(deps),
  );
  return {
    kind: "failed",
    reportId: candidate.reportId,
    classification: "transient",
  };
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * A delivery succeeded, so un-park the reports parked on a deep transient
 * backoff. The discriminator that makes this safe against a live lease lives in
 * `clearDeepTransientBackoff`; read that before changing anything here.
 *
 * SWALLOWS ITS OWN FAILURE, on purpose, and the two halves of that matter
 * separately. The delivery already happened and is already recorded, so a
 * throw escaping here would report a successful upload as a crashed tick. And
 * the cost of it failing is only that the parked reports stay parked until the
 * NEXT success, which is the behaviour we had before this existed. A warning
 * rather than an error for the same reason: nothing is lost, only deferred.
 */
async function unparkOthers(
  deps: DropboxSyncDeps,
  reportId: number,
): Promise<void> {
  const leaseSeconds = leaseSecondsOf(deps);
  try {
    const unparked = await deps.store.clearDeepTransientBackoff(
      leaseSeconds,
      RECOVERY_UNPARK_LIMIT,
    );
    if (unparked > 0) {
      logger.info(
        { reportId, unparked, leaseSeconds },
        "a delivery succeeded, so reports waiting out a long Dropbox backoff were released early",
      );
    }
  } catch (err) {
    // A RangeError here is `assertRecoveryBounds` refusing a lease or a limit,
    // which is a programming error rather than a database blip: it means the
    // discriminator that protects a live lease was handed a value that would
    // have broken it. Warn-only kept it out of Sentry, at the same level as a
    // dropped connection. Found by review.
    if (err instanceof RangeError) {
      captureJobError(err, "dropbox_recovery_bounds", reportId);
      logger.error(
        { err, reportId, leaseSeconds },
        "refused to release parked reports: the lease or the row limit is not a usable value, so recovery is switched off until it is fixed",
      );
      return;
    }
    logger.warn(
      { err, reportId, leaseSeconds },
      "could not release reports waiting out a Dropbox backoff; they keep their own wait and the next success will try again",
    );
  }
}

/**
 * Start the timer. Returns a stop function.
 *
 * Three properties, each of which the job runner earns a different way and none
 * of which is inherited by naming it:
 *
 *  - NON-OVERLAPPING. A tick that outlives the interval must not have a second
 *    one start beside it, or two workers race for the same row and the lease is
 *    doing work a guard could have done for free.
 *  - SURVIVES ITS OWN THROW. `runDropboxSyncTick` handles per-report failures
 *    itself, so reaching the catch here means the loop broke, most plausibly a
 *    database blip on the marking statement. Logging and continuing is right;
 *    an unhandled rejection here would take the process down and with it every
 *    request being served.
 *  - UNREF'D. A pending tick must never hold the process open during a shutdown.
 *    Render sends SIGTERM and waits, and a timer that keeps the loop alive turns
 *    a deploy into a hang.
 */
export function startDropboxSyncPoller(
  deps: DropboxSyncDeps,
  /**
   * A parameter only so the suite can drive this with real timers and a five
   * millisecond interval. `CLAUDE.md` records why fake timers do not work here:
   * they freeze the promise resolution the tick depends on, so the guard being
   * tested never releases and the test times out instead of failing.
   */
  intervalMs: number = SYNC_TICK_MS,
  /**
   * A second seam, for the same reason as the first: the deadline below is
   * thirty seconds, and a test that had to wait it out would be a test nobody
   * runs. Fake timers are not an option here for the reason `CLAUDE.md`
   * records, so the bound is passed in instead.
   */
  queueCheckDeadlineMs: number = QUEUE_CHECK_DEADLINE_MS,
): () => void {
  let ticking = false;
  let tickStartedAt = 0;
  let stallReported = false;

  // The watchdog's state, in this closure beside the stall detector's, so a
  // second poller cannot share it and no test-only reset has to be remembered.
  let watch = freshQueueWatchState();
  let intervalsSinceQueueCheck = 0;
  let queueCheckInFlight = false;
  // Bumped by `stop()`. A check that is still in flight when the poller stops
  // finishes against a stale generation and writes nothing: without it, a
  // reading started by the old poller can land after a new one has started and
  // stamp its latch, which is a real alarm suppressed by a dead timer.
  //
  // REACHABLE FROM TESTS ONLY, TODAY, and saying so is more useful than
  // implying otherwise: `index.ts` discards what `startDropboxSync` returns, so
  // nothing in production ever calls `stop()`. It is here because the suite
  // starts and stops pollers constantly and because the day something does wire
  // a shutdown, this is not a hazard anyone would think to look for.
  //
  // IT FENCES THIS POLLER ONLY. Two pollers in one process, or two processes
  // across a deploy, each hold their own latches and will each report the same
  // database state once. Deduplicating that needs state outside the process,
  // which is a different card and buys little: a restart re-announcing a state
  // that is STILL broken is not wrong, and Sentry groups by job type. Nothing
  // starts two today, and the header on this file says not to.
  let generation = 0;

  const runQueueCheck = () => {
    const startedIn = generation;
    queueCheckInFlight = true;
    // BOUNDED, so a read that never settles becomes a counted failure rather
    // than a silent stop. `pg` cannot cancel a query, so the abandoned one
    // keeps its slot in the pool's pending queue; the in-flight flag is what
    // stops a second being issued behind it, exactly as `db-health.ts` bounds
    // its own probe. A wedge therefore costs ONE abandoned query, not one per
    // interval.
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      deadlineTimer = setTimeout(
        () =>
          reject(
            new Error(
              `reading the Dropbox queue's health did not finish within ${queueCheckDeadlineMs}ms`,
            ),
          ),
        queueCheckDeadlineMs,
      );
      // The timer must not hold a deploy open waiting for a bound that has
      // already been overtaken by the answer.
      deadlineTimer.unref?.();
    });
    void Promise.race([
      deps.store.readQueueHealth(deps.config.syncEpoch),
      deadline,
    ])
      .finally(() => {
        // Cleared on the fast path too, or the process keeps a live timer for
        // the whole bound after every ordinary answer.
        if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
      })
      .then((reading) => {
        if (startedIn !== generation) return;
        const { next, alarms } = decideQueueHealth(reading, watch);
        watch = next;
        for (const alarm of alarms) {
          logger.error(alarm.detail, alarm.message);
          captureJobError(new Error(alarm.message), alarm.jobType);
        }
      })
      .catch((err) => {
        if (startedIn !== generation) return;
        // COUNTED, not merely swallowed. Swallowing protects delivery, which is
        // right; swallowing alone deletes the monitor, which is not. The read
        // most likely to fail is a database the queue also depends on, so this
        // is quiet at exactly the wrong moment unless it says so itself.
        const failure = noteQueueCheckFailure(watch);
        watch = failure.next;
        // The alarm BEFORE the log line: see `noteQueueCheckFailure`.
        if (failure.report) {
          captureJobError(err, "dropbox_queue_check_failed");
        }
        logger.warn(
          { err, consecutiveFailures: watch.consecutiveFailures },
          "could not read the Dropbox queue's health",
        );
      })
      .finally(() => {
        // IN `finally`, so a rejected read cannot wedge the flag true and
        // disable the watchdog for the life of the process. That is the same
        // hazard as `ticking` five lines below, and `lib/db/src/index.ts`
        // leaves `connectionTimeoutMillis` unset on purpose, so waiting for a
        // free connection is bounded only by the statements holding them.
        if (startedIn === generation) queueCheckInFlight = false;
      })
      // TERMINAL, and it is not belt and braces. A throw inside the catch above
      // leaves the chain rejected, `finally` re-raises it, and nothing is
      // listening: that is an unhandled rejection, which Node can be configured
      // to treat as fatal and which would take the whole API down over a
      // monitoring read. Reaching it means reporting the failure was itself
      // broken, so there is nowhere left to report to; the in-flight flag has
      // already been cleared above, which is what matters.
      .catch(() => {});
  };

  const timer = setInterval(() => {
    // BEFORE the `ticking` guard, deliberately. A tick that never settles is
    // one of the ways the queue stops draining, and a watchdog inside that
    // guard would go silent for precisely that incident.
    intervalsSinceQueueCheck += 1;
    if (intervalsSinceQueueCheck >= QUEUE_CHECK_EVERY_INTERVALS) {
      intervalsSinceQueueCheck = 0;
      // At most one outstanding read. A second would queue behind the first on
      // the same pool the sweeper needs.
      if (!queueCheckInFlight) runQueueCheck();
    }

    if (ticking) {
      // A tick that never SETTLES is not the same as one that rejects, and only
      // the second is visible. The first leaves `ticking` true for ever, so the
      // sweeper stops delivering for the whole population while the process
      // keeps serving requests normally and nothing throws, nothing logs, and
      // the only symptom is the client saying the reports stopped arriving.
      //
      // The upload deadline closes the path this feature owns. The database
      // used to be the other one, and is now mostly closed too:
      // `lib/db/src/index.ts` builds its Pool with a `statement_timeout`, so a
      // single statement can no longer run for ever. `connectionTimeoutMillis`
      // is still deliberately unset, and that file's comment explains why, so
      // the wait for a free connection is bounded only through the statements
      // holding them. The stall stays loud rather than being pretended away.
      const stalledFor = Date.now() - tickStartedAt;
      if (!stallReported && stalledFor > 10 * intervalMs) {
        stallReported = true;
        logger.error(
          { stalledForMs: stalledFor },
          "a Dropbox sync tick has not finished; no report has been pushed since it started",
        );
        captureJobError(
          new Error(
            `Dropbox sync tick stalled for ${Math.round(stalledFor / 1000)}s; no report has been pushed since it started`,
          ),
          "dropbox_stall",
        );
      }
      return;
    }
    ticking = true;
    tickStartedAt = Date.now();
    stallReported = false;
    void runDropboxSyncTick(deps)
      .catch((err) => {
        logger.error({ err }, "the Dropbox sync tick crashed; will try again");
        captureJobError(err, "dropbox_tick_crash");
      })
      .finally(() => {
        ticking = false;
      });
  }, intervalMs);

  timer.unref();
  let stopped = false;
  pollersRunning += 1;
  // The config of the sweeper that is actually running, not what the
  // environment says. The API needs the epoch to tell a PM the truth about a
  // report the sweeper will never look at, and reading it from the environment
  // a second time would be a second source that can disagree with this one.
  //
  // Keyed by the stop function, not a single slot. A single slot holds the
  // MOST RECENTLY STARTED config rather than a running one: start A, start B,
  // stop B, and the API would go on classifying reports against B's cutoff
  // while A is the sweeper actually doing the work. Nothing starts two today
  // and the header above says not to, but "nobody does this" is a property of
  // today's callers and the cost of being wrong is a PM told the wrong thing
  // about a client's document.
  const stopper = () => {
    // Idempotent. A caller that stops twice must not drive the count negative
    // and make a running sweeper report itself as absent.
    if (stopped) return;
    stopped = true;
    // Fence any watchdog read still in flight. It cannot be cancelled, `pg`
    // has no way to, so it is made unable to write instead.
    generation += 1;
    pollersRunning -= 1;
    activeConfigs.delete(stopper);
    activeLinkers.delete(stopper);
    clearInterval(timer);
  };
  activeConfigs.set(stopper, deps.config);
  // Registered on the same lifecycle as the config, deliberately, and inside
  // the poller rather than around it.
  //
  // Registering in `dropbox-sync-boot.ts` would look equivalent and is not: its
  // own tests inject a `start` that starts nothing, so `started: true` with
  // `pollersRunning === 0` is reachable, and a linker registered there would
  // hand the request path a live REST client while `isDropboxDeliveryRunning()`
  // answered false. The panel would say delivery is off while the route went on
  // creating sharing objects in the client's account, which is the two-sources
  // disagreement the accessors above exist to prevent.
  //
  // Only when the client can actually do it. A fake uploader in a test has no
  // `folderLink`, and registering `undefined` would make the route answer 502
  // where it should answer `delivery_off`.
  if (deps.uploader.folderLink) {
    activeLinkers.set(stopper, {
      client: deps.uploader as DropboxFolderLinkClient,
      rootFolder: deps.config.rootFolder,
    });
  }
  return stopper;
}

/**
 * How many sweepers are actually running in THIS process.
 *
 * Maintained by the starter and its stop function rather than set by whoever
 * wires them, because the honest question is "is a timer ticking", and a flag
 * somebody has to remember to set answers a different one.
 */
let pollersRunning = 0;
/** One entry per RUNNING poller, keyed by its own stop function. */
const activeConfigs = new Map<() => void, DropboxSyncConfig>();

/**
 * What the request path needs to hand a PM a link to a delivered folder.
 *
 * The client and the root folder together or not at all, because they are only
 * meaningful as a pair: the same relative path under a different root names a
 * different folder, and a caller given one without the other would have to reach
 * for the environment for the rest, which is the second source of truth the
 * accessors below refuse to become.
 *
 * Same key and same lifecycle as `activeConfigs`, so the stop function clears
 * both and a stopped sweeper takes the capability with it.
 */
const activeLinkers = new Map<
  () => void,
  { client: DropboxFolderLinkClient; rootFolder: string }
>();

/**
 * Whether this server is delivering reports to Dropbox at all.
 *
 * READ BY THE API, to tell a project manager the truth about a report they are
 * looking at. True in production since 2026-08-11 (`index.ts:99` through
 * `dropbox-sync-boot.ts`), and false on any deployment whose credentials, root
 * folder or `DROPBOX_SYNC_EPOCH` are missing, which is what the `off` state
 * exists to say.
 *
 * DO NOT REPLACE THIS WITH AN ENVIRONMENT CHECK. Credentials being present says
 * the server COULD deliver, not that anything is moving reports, and those two
 * come apart on the deploy where the variables are pasted in before the sweeper
 * is switched on. Reading the variables would then tell every PM their reports
 * are on the way while nothing was sending them, which is the one thing this
 * screen exists to stop.
 *
 * Per process, like everything else here. See the ONE INSTANCE note above.
 */
export function isDropboxDeliveryRunning(): boolean {
  return pollersRunning > 0;
}

/**
 * The cutoff the RUNNING sweeper is using, or null when none is running.
 *
 * Read by the API so it can tell a project manager the truth about a report the
 * sweeper is never going to look at. Reports older than this are excluded by
 * `markReportsBehind`'s own `r.updated_at >= epoch` filter, so without this the
 * API would derive "queued" for a report that will sit there for ever, which is
 * the same lie the `off` state exists to prevent, wearing a date instead of a
 * switch.
 *
 * Taken from the running poller rather than re-read from the environment,
 * because a second read is a second source that can disagree with the first.
 */
/**
 * The LONGEST lease any running sweeper takes, for readers that have to tell a
 * live lease from a backoff on the one column that carries both.
 *
 * The re-filing route asks that question. It used to answer it with the
 * `SYNC_LEASE_SECONDS` constant, which is right only while nothing configures
 * a lease: raise the configured one and every live lease starts reading as a
 * backoff, so a report mid-upload is refused with the wrong sentence and, worse,
 * the refusal that exists to protect the upload stops firing.
 *
 * The LONGEST, not the shortest, and the asymmetry matters the same way
 * `activeDropboxSyncEpoch`'s does. Over-reporting the lease classifies a
 * borderline backoff as a live lease, which costs a PM one wrong sentence.
 * Under-reporting it classifies a live lease as a backoff, which lets a move
 * proceed while an upload is in flight to the destination it froze.
 *
 * Falls back to the constant when nothing is running, which is what a
 * deployment with delivery switched off looks like.
 */
export function activeDropboxLeaseSeconds(): number {
  let longest = SYNC_LEASE_SECONDS;
  for (const config of activeConfigs.values()) {
    const lease = config.leaseSeconds ?? SYNC_LEASE_SECONDS;
    if (lease > longest) longest = lease;
  }
  return longest;
}

export function activeDropboxSyncEpoch(): Date | null {
  // The EARLIEST cutoff among running sweepers, which is the widest scope any
  // of them will actually sweep. With one poller, which is the supported and
  // only case, it is simply that poller's own epoch. With more, reporting the
  // widest is the answer that cannot promise a report is excluded when some
  // sweeper would in fact pick it up, and being wrong in the other direction
  // costs a PM a sentence rather than a missing document.
  let earliest: Date | null = null;
  for (const config of activeConfigs.values()) {
    if (!earliest || config.syncEpoch.getTime() < earliest.getTime()) {
      earliest = config.syncEpoch;
    }
  }
  return earliest;
}

/**
 * The client and root folder of the RUNNING sweeper, or null when none is.
 *
 * Read by the route that shows a PM where a delivered report landed. Same
 * argument as the two accessors above: taken from the poller rather than from
 * the environment, because credentials being present says the server COULD
 * deliver, not that anything is delivering, and a route answering from the
 * environment would tell a PM a folder link is available on a deployment where
 * nothing has ever been sent.
 *
 * REFUSES ON MORE THAN ONE, which is the OPPOSITE of what
 * `activeDropboxSyncEpoch` does directly above, and the asymmetry is the point.
 * That one reports the widest cutoff because being wrong costs a PM one
 * sentence. This one produces a WRITE into somebody's Dropbox account, and with
 * two sweepers running there is no way to know which account a sharing object
 * belongs in. Guessing would create it in the wrong client's storage, so the
 * feature goes quiet instead. Nothing starts two today; "nobody does this" is a
 * property of today's callers, not of the code.
 */
export function activeDropboxFolderLink(): {
  client: DropboxFolderLinkClient;
  rootFolder: string;
} | null {
  // BOTH counts, and the second is the one the paragraph above reasons about.
  // Registration into `activeLinkers` is conditional on the client being able to
  // make a link while `activeConfigs` is unconditional, so two running sweepers
  // where only one carries a capable client left `activeLinkers.size === 1` and
  // the guard passed: it was counting link-capable pollers and claiming to count
  // sweepers.
  if (activeConfigs.size !== 1) return null;
  if (activeLinkers.size !== 1) return null;
  for (const entry of activeLinkers.values()) return entry;
  return null;
}
