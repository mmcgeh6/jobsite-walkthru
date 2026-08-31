import { and, eq, sql } from "drizzle-orm";
import {
  db,
  reportDropboxSyncsTable,
  reportAbandonedDeliveriesTable,
  MAX_PERMANENT_SYNC_FAILURES,
} from "@workspace/db";

import {
  candidateBatchNow,
  mapCandidateRow,
  mapQueueHealthRow,
  nullableText,
  nullableWholeNumber,
} from "./dropbox-sync-row";
import {
  DB_NOW_EPOCH_MS,
  DELIVERY_DESCRIPTION_VOUCHED,
  deliveryDescriptionVouched,
  epochMs,
  reportIsBehind,
  retryAfterFromDbNow,
  assertRecoveryBounds,
  sweeperMayServe,
  undeliverable,
} from "./dropbox-sync-sql";
// Bound into the eligibility predicate's FENCE, and into nothing else here.
// The `synced_*` columns must never be written from this constant (they record
// what was UPLOADED); the fence and the decline stamp record what the RUNNING
// BUILD may act on and declined to draw, which are facts about this process
// and legitimately read its constant.
import { PDF_LAYOUT_VERSION } from "./pdf-layout-version";
import { DB_NOW_NAIVE } from "@workspace/db/schema";

/**
 * Every SQL statement the Dropbox sweeper runs, and nothing else.
 *
 * Split out from the runner deliberately, and the reason is not tidiness.
 *
 * `artifacts/api-server/vitest.config.ts` points `DATABASE_URL` at
 * `test_unused`, and the route tests stub drizzle wholesale. THERE IS NO
 * POSTGRES IN `pnpm run test`. So every line in this file is unreachable by the
 * suite, and every line in `dropbox-sync-runner.ts` is reachable by injecting a
 * fake of the interface below.
 *
 * That is why the timing rules, the failure classification and the tick
 * orchestration all live over there, and only coarse filtering lives here. It is
 * the same lesson this card learned three times: a guarantee written where no
 * assertion can reach it is not a guarantee, and this repo's recorded recurring
 * defect is exactly a test whose name promises what its assertions never check.
 *
 * What lives here is still real and still has to be executed by something:
 * that every behind report gets a sync row, that `behind_since` is anchored on
 * the first tick that saw it, that the claim excludes a second worker, and the
 * ordering. The PGlite QA run is the ONLY place that happens, which is why it is
 * part of this card rather than a nice-to-have.
 */

/**
 * THE TIMEZONE CONVENTION, which is load-bearing and has now been a real bug
 * twice, in two different layers.
 *
 * Every timestamp column in this schema is `timestamp` (no zone), matching
 * `reports`. That is fine as storage and it is a trap at the driver boundary,
 * but NOT the trap an earlier version of this comment described, and the
 * difference cost a day of production. What that version said was that
 * node-postgres parses `timestamp` (OID 1114) using the node process timezone.
 * That is true of pg-types in isolation and false of the path taken here:
 * drizzle-orm's node-postgres driver replaces `types.getTypeParser` on every
 * query config it builds, and for `date`, `timestamp`, `timestamptz` and
 * `interval` its replacement returns THE RAW STRING. drizzle's own column
 * mappers convert afterwards, and `db.execute()` has no column mappers.
 *
 * So a hand written statement here never receives a Date at all, wrongly zoned
 * or otherwise. It receives text, under a `as Date` cast that TypeScript does
 * not check at run time, and the first `.getTime()` throws. Live from
 * 2026-08-11 to 2026-08-12: the sweeper threw on the first candidate it ever
 * had, every thirty seconds, and delivered nothing.
 * `drizzle-raw-sql-types.test.ts` measures that driver behaviour against the
 * installed version so a bump cannot restore it quietly.
 *
 * The original hazard is still real underneath, and it is why the fix is not
 * simply `new Date(theString)`. Text for a naive column carries NO OFFSET, and
 * `new Date("2026-08-04 12:00:00")` is read as LOCAL time. The runner subtracts
 * a column-derived time from a `now()`-derived time, so west of UTC that
 * subtraction would go NEGATIVE, `quietElapsed` would never be true, the
 * ceiling would never fire, and NOT ONE REPORT WOULD EVER SYNC, silently. That
 * is the same starvation failure this design killed three times in SQL.
 *
 * All of that is stated in the conditional on purpose: it describes the
 * REJECTED fix, not the shipped one. Today's statements parse no timestamp
 * text at all, so the NODE process timezone cannot reach this arithmetic. Had
 * the fix been `new Date(theString)`, production would have been safe only by
 * accident, because the Dockerfile sets no TZ and node:22-bookworm-slim
 * defaults to UTC, while the client is in Houston and `TZ=America/Chicago` is
 * exactly the value somebody eventually sets.
 *
 * THE COUPLING TO THE DATABASE SESSION IS GONE, AND IT USED TO BE HERE.
 * `routes/reports.ts` bumped `updated_at` with a bare `sql`now()``. Casting a
 * timestamptz into a naive `timestamp` column uses the SESSION TimeZone, while
 * `epochMs` above reads it back as UTC, so the two agreed only while the
 * session was UTC, which nothing in this repository pinned. It was measured
 * correct against production on 2026-08-12 and left alone deliberately, this
 * being an outage fix rather than a schema-wide convention change.
 *
 * That convention landed since, and it is the same one described below: the
 * clock is written through `DB_NOW_NAIVE` everywhere, including the column
 * DEFAULTs, which migration `0027` corrected on all thirteen naive timestamp
 * columns. `db-time.test.ts` holds it by reading the source, in both packages
 * and in the migrations. Nothing here depends on the session TimeZone any more,
 * so if you are looking at reports delivered mid-edit, that is no longer the
 * first thing to check.
 *
 * So the boundary is explicit in both directions, and every statement below
 * uses these rather than a bare `now()`:
 *
 *  - WRITING a naive column: `DB_NOW_NAIVE`, which is UTC wall-clock regardless
 *    of the session TimeZone. Drizzle's own mapper writes `toISOString()`, so
 *    this matches what the ORM path already stores.
 *  - READING one for arithmetic: `epochMs(col)`, which sends a NUMBER across
 *    the wire. Nothing is parsed and no timezone survives the trip, which is
 *    the only shape immune to both of the failures above. `AT TIME ZONE 'UTC'`
 *    stays inside it and is still load bearing: `EXTRACT(EPOCH FROM ...)` on a
 *    naive `timestamp` reads it in the SESSION timezone, so the cast is what
 *    makes the number an instant rather than a wall clock reading.
 *  - COMPARING one to a JS Date parameter: cast the PARAMETER down rather than
 *    the column, so an index on the column stays usable.
 *  - SCHEDULING a future moment: `retryAfterFromDbNow(ms)`, which sends a
 *    DURATION and lets the database add it to its own clock. Never
 *    `new Date(callersClock + ms)`. A caller's reading is taken at the top of a
 *    pass and the write happens after work that is allowed to run for two
 *    minutes, so an instant computed up there is already in the past by the
 *    time it lands. See `dropbox-sync-sql.ts`.
 *
 * Converting the number back is `dropbox-sync-row.ts`, which throws rather than
 * yielding an Invalid Date. Read its header before changing any of this.
 *
 * ALL FOUR OF THESE EXPRESSIONS LIVE IN `dropbox-sync-sql.ts`, not here, for
 * the reason stated at the top of this file: nothing under `pnpm run test` can
 * import THIS module, so anything a test could check has to sit somewhere it
 * can reach. `dropbox-sync-sql.test.ts` renders each one through drizzle's real
 * dialect and pins the exact statement text.
 *
 * ONE SCHEDULER STAYS HAND-ROLLED, and it is not an oversight.
 * `recordPermanentFailure` spaces its retries by a multiple of a COLUMN
 * (`5 * (permanent_failures + 1)` minutes), so there is no JS number for
 * `retryAfterFromDbNow` to take. It uses `DB_NOW_NAIVE` directly, which is the
 * same anchor, and the gate carries a fragment for that clause.
 */

/** One report the sweeper could work on, with everything it needs to decide. */
export interface SyncCandidate {
  reportId: number;
  /** `reports.revision`. What the file in Dropbox would have to match. */
  reportRevision: number;
  /** `reports.updated_at`. Moves on every edit; drives the quiet period. */
  reportUpdatedAt: Date;
  /** Null only if the marking statement did not run. See the runner. */
  behindSince: Date | null;
  /**
   * The frozen path RELATIVE to the configured root, or null before the first
   * sync computed one. Relative on purpose: see `dropboxRelativePdfPath`.
   */
  dropboxPath: string | null;
  /** In the folder name, so two same-named jobsites cannot share one. */
  projectId: number;
  projectName: string;
  permanentFailures: number;
  transientFailures: number;
  /**
   * What the client currently holds, as a SET: the revision that was uploaded,
   * the renderer that drew it, and the jobsite name printed on it. All null
   * before the first delivery.
   *
   * Carried on the candidate rather than re-read after the render because the
   * render cannot change them. Only an upload can, and the runner compares this
   * set against what the render left on disk to decide whether there is
   * anything worth sending at all.
   *
   * `syncedProjectName` belongs here for that comparison and NOT for the
   * eligibility test, which asks a different question against `projects.name`.
   * Leaving it off the candidate would make the nothing-to-send branch fire on
   * a report whose only stale axis is its name, which is silently the whole
   * defect this column was added to fix.
   */
  syncedRevision: number | null;
  syncedLayoutVersion: string | null;
  syncedProjectName: string | null;

  /**
   * Can the two described columns above be trusted at all?
   *
   * False when the delivery that wrote them was recorded by a build that did not
   * know one of those columns existed, so it moved `synced_at` and left the
   * description holding the PREVIOUS delivery's answer. See
   * `deliveryDescriptionVouched` in `dropbox-sync-sql.ts`.
   *
   * REQUIRED, never optional, and the difference is the whole guard.
   * `undefined` is falsy, so an optional field would let every test fixture that
   * was not updated silently exercise the unvouched path while the only failing
   * test is the control proving the runner still settles, which then looks like
   * the test to fix. Required makes the compiler name every construction site.
   */
  deliveryDescriptionVouched: boolean;
}

/**
 * One reading of the delivery queue, taken by the watchdog.
 *
 * IDS, EPOCH MILLISECONDS AND COUNTS. NOTHING ELSE, and that is a rule rather
 * than the shape it happened to take. This reading is the payload of a log line
 * and of a Sentry event, and `observability.ts` states the contract those live
 * under: jobsite media and Dropbox credentials must not ride an error event.
 * The three columns a later "make the alarm more useful" edit would reach for
 * are all disqualified. `projects.name` is a client's jobsite. `dropbox_path`
 * names a folder in the client's own storage. `last_error` holds Dropbox
 * response bodies, which is why `sanitiseStoredError` exists before it is
 * written. A report id is enough to look any of them up on a machine that is
 * allowed to.
 */
export interface QueueHealthReading {
  /**
   * The report at the head of the queue the sweeper is serving, or null when
   * nothing is waiting. Null is the ordinary state, not an error.
   */
  headReportId: number | null;
  /**
   * The head's anchor. Null when the marking statement has not reached it yet,
   * which is normal for up to one tick after any delivery and is NOT on its own
   * a fault: `recordSuccess` and `recordNothingToSend` both clear the anchor and
   * leave the row, so a rename or a renderer change makes a report behind again
   * with a null anchor until the next tick re-stamps it.
   */
  headBehindSince: Date | null;
  /**
   * When the head was last actually DELIVERED, or null if it never has been.
   *
   * Half of the head's identity, and the half a review had to find. The id
   * alone is not enough: a report delivered between two readings and edited
   * again keeps its id, so an id-only comparison calls a queue that IS
   * delivering a stalled one. That is not an edge case here, it is the ordinary
   * shape of one project manager working one report.
   *
   * The anchor is not the answer either, and that is the trap. `behind_since`
   * moves in the healthy case AND the failing one: `recordNothingToSend` clears
   * it and the next tick's marking statement re-stamps it, so a report looping
   * through mark, nothing-to-send, mark presents a fresh anchor on every
   * reading while the client receives nothing. Comparing anchors would make
   * that report permanently invisible.
   *
   * `synced_at` is written by `recordSuccess` and by nothing else, so it moves
   * only when the client actually received something.
   */
  headSyncedAt: Date | null;
  /**
   * How many reports the sweeper could serve. Queue depth.
   *
   * Very slightly WIDER than `listCandidates` returns, for one tick: this read
   * LEFT JOINs the sync row so a report that has none is visible, and the
   * candidate read joins from the sync rows and cannot see one.
   * `markReportsBehind` creates the missing row on the next tick and the two
   * agree again. Said out loud because "could serve" is not exactly true for
   * that one report.
   */
  serviceableCount: number;
  /**
   * How many are at the permanent cap. Terminal: nothing in the sweeper moves a
   * row back out of it, so above zero is a client report that will never arrive
   * without someone intervening.
   */
  undeliverableCount: number;
  /**
   * The head of the WHOLE behind population: backoffs, leases and dead letters
   * included. Usually the same report as `headReportId`, differing exactly when
   * everything serviceable has drained or been parked.
   *
   * IT EXISTS BECAUSE THE SERVICEABLE HEAD IS BLIND TO THE LIKELIEST INCIDENT.
   * A revoked token or a Dropbox outage is classified TRANSIENT, the transient
   * path raises no Sentry event anywhere in the runner, and the backoff climbs
   * to a thirty minute ceiling with no cap on attempts. Every report is then
   * parked, `sweeperMayServe` excludes all of them, and the serviceable head
   * reads null: a healthy empty queue, reported in the middle of a total
   * delivery outage. Found by review and verified against the classifier.
   *
   * Over this population only a real delivery moves the head, so a head that
   * does not change for a long time means nothing has reached the client at
   * all. It needs a much longer window than the serviceable one, because a
   * legitimate deep backoff can be half an hour wide.
   */
  oldestReportId: number | null;
  /** When THAT report was last delivered. Same pairing, same reason. */
  oldestSyncedAt: Date | null;
  /** Everything behind, parked included. Context on both alarms. */
  behindCount: number;
  /** `now()` as the DATABASE saw it, in the same statement. Same rule as the
   * candidate batch: the timestamps being compared were written by that clock,
   * so measuring them against this process's would fold container skew in. */
  now: Date;
}

export interface SyncCandidateBatch {
  candidates: SyncCandidate[];
  /**
   * `now()` as the DATABASE saw it, in the same statement that read the rows.
   *
   * The runner uses this as its clock rather than `new Date()`. Every timestamp
   * being compared here was written by the database clock (`reports.updated_at`
   * comes from `sql\`now()\`` at the three revision bump sites, `behind_since`
   * from this module), so measuring them against the Node process clock would
   * fold container clock skew straight into the quiet period. On a window of a
   * few minutes that is not a rounding error, and the failure would be a report
   * that syncs early or never, with nothing in the logs to say why.
   */
  now: Date;
}

export interface DropboxSyncStore {
  markReportsBehind(epoch: Date): Promise<number>;
  listCandidates(epoch: Date, limit: number): Promise<SyncCandidateBatch>;
  /**
   * One reading of the delivery queue, for the watchdog. Reads nothing the
   * sweeper writes and writes nothing at all.
   */
  readQueueHealth(epoch: Date): Promise<QueueHealthReading>;
  claim(
    reportId: number,
    projectId: number,
    leaseSeconds: number,
  ): Promise<boolean>;
  readStoredPdfRender(reportId: number): Promise<StoredPdfRender | null>;
  recordDropboxPath(reportId: number, dropboxPath: string): Promise<void>;
  /**
   * Resolves TRUE when it actually updated the row, FALSE when the row was not
   * there any more.
   *
   * The boolean is not defensive. It used to be a bare UPDATE whose row count
   * nobody read, and a zero-row update is a real, reachable state with a
   * consequence: the re-filing route deletes this report's sync row, so an
   * upload that lands after that delete has just written a file into a folder
   * the report no longer belongs to. Discarding the count made that case log
   * "pushed a report PDF to Dropbox" and leave the file untracked.
   *
   * The caller is expected to act on FALSE, not merely to notice it. See the
   * abandoned-delivery branch in `syncOne`.
   */
  recordSuccess(
    reportId: number,
    syncedRevision: number,
    syncedLayoutVersion: string | null,
    syncedProjectName: string | null,
    /**
     * The path these bytes were actually uploaded to, and a FENCE rather than a
     * value to store.
     *
     * Without it this statement matches on `report_id` alone, which does not
     * prove the row it finds is the row this attempt claimed. The re-filing
     * route deletes that row, and `markReportsBehind` recreates a pristine one
     * on the next tick, within thirty seconds. A worker whose lease expired
     * mid-render then updates the REPLACEMENT row and reports success, so the
     * new jobsite's row is stamped delivered while the bytes went to the old
     * jobsite's folder.
     *
     * Worst where it is hardest to see: if the two jobsites share a name, which
     * this product supports and documents, the revision, renderer and
     * jobsite-name axes all agree afterwards, so nothing marks the report
     * behind and the new folder may never receive it at all.
     *
     * A pristine row carries a null `dropbox_path` and a row re-planned for
     * another jobsite carries a different one, so requiring the path this
     * attempt uploaded to makes both match zero rows and fall into the
     * abandoned-copy branch, which is the truthful outcome.
     */
    dropboxPath: string,
  ): Promise<boolean>;
  /**
   * Record a file left behind in a folder this report has left.
   *
   * Two callers, and the second is the one that matters. The re-filing route
   * writes the copy it knowingly strands; `syncOne` writes the copy it
   * discovers it stranded, when `recordSuccess` comes back false. Only the
   * sweeper knows the path in that second case, which is why this lives on the
   * store rather than only in the route.
   */
  recordAbandonedDelivery(
    reportId: number,
    dropboxPath: string,
    deliveredAt: Date,
  ): Promise<void>;
  recordNothingToSend(reportId: number): Promise<void>;
  /**
   * `recordNothingToSend` plus the decline stamp: the running build was
   * offered a rebuild, did not produce its own rendering, and the file on
   * disk is the file already delivered. Settles the proactive clause for
   * this renderer version.
   */
  recordRendererDecline(
    reportId: number,
    declinedLayoutVersion: string,
  ): Promise<void>;
  /** Upsert the single active-renderer row. Boot-time, fire-and-forget. */
  recordActiveRenderer(layoutVersion: string): Promise<void>;
  recordPermanentFailure(reportId: number, message: string): Promise<void>;
  deadLetter(reportId: number, message: string): Promise<void>;
  /**
   * `retryAfterMs` is a DURATION, not an instant, and the type is the guarantee.
   * A caller cannot hand this a stale clock reading because it cannot hand it a
   * clock reading at all.
   */
  recordTransientFailure(
    reportId: number,
    message: string,
    retryAfterMs: number,
  ): Promise<void>;
  /**
   * A duration, for the same reason. There used to be a `null` here meaning
   * "release with no delay"; nothing called it and nothing tested it, so it
   * went. Be clear about what that did and did not remove: `release(id, 0)`
   * still writes `retry_after = now()`, which the claim's exclusion admits on
   * the very next tick. The capability was renamed, not deleted. EVERY caller
   * passes `RENDER_RACE_RETRY_MS`, which is above the tick; a caller passing
   * anything else has to bring its own floor, because this function does not
   * know the tick. Stated as an invariant rather than as a count: the number of
   * call sites has moved twice, and a reader who checks the count concludes the
   * guarantee rests on there being only one.
   */
  release(reportId: number, retryAfterMs: number): Promise<void>;
  /**
   * Clear the wait on reports parked on a deep transient backoff, because a
   * delivery just succeeded and that is evidence Dropbox is answering.
   *
   * Takes `leaseSeconds` because it is the DISCRIMINATOR, not a timeout: a live
   * lease can never be further out than the lease it was written with, so
   * anything beyond it is a backoff. Read the implementation before changing
   * either argument. Returns how many rows were un-parked.
   */
  clearDeepTransientBackoff(
    leaseSeconds: number,
    limit: number,
  ): Promise<number>;
}

/**
 * Stamp `behind_since` on every report that is behind and has no anchor yet.
 *
 * Runs on every tick, before anything is claimed, and it is what guarantees a
 * sync row exists for every eligible report. That is what lets `listCandidates`
 * be an inner join rather than an outer one.
 *
 * `r.updated_at >= epoch`, NOT `created_at`, and an outside reviewer caught the
 * difference. Filtering on `created_at` excludes every pre-launch report FOR
 * EVER, including one a PM edits next week: that report would silently never
 * reach the client, and the only signal would be the general contractor
 * complaining. On `updated_at` an old report re-enters the moment somebody
 * touches it, while untouched history stays out until a backfill runs
 * deliberately.
 *
 * THE EPOCH CANNOT STRAND A DELIVERED REPORT ON THE RENAME AXIS, and it is
 * worth writing down because a rename really does move nothing on the report
 * row, so the filter looks like it should hide one. Two reviewers have now
 * raised it.
 *
 * `updated_at` only ever moves forward, and a report cannot have been delivered
 * without passing this same filter at the moment it was delivered. So every
 * report that has a copy in the client's Dropbox still satisfies it, whatever
 * happens to its jobsite name afterwards. A report the filter DOES exclude has
 * no copy there at all, so there is nothing carrying a stale name to correct.
 * That is the epoch doing its job rather than a hole in this clause: a
 * pre-launch report is out of scope on all three axes, not just this one.
 *
 * `(s.report_id IS NULL OR s.behind_since IS NULL)` covers two different rows
 * and an earlier version covered only the first. With just `s.report_id IS
 * NULL` this finds reports that have never synced and silently skips reports
 * that DID sync (clearing `behind_since`) and have since been edited. Those
 * keep a null anchor for ever, the ceiling can never fire for them, and the
 * starvation defect comes back on every report's second life.
 *
 * The `IS NULL` filter is also what stops this rewriting every already-marked
 * row on every tick.
 *
 * THE `WHERE` ON THE `DO UPDATE` IS NOT REDUNDANT WITH THE `WHERE` ON THE
 * `SELECT`, and the outside voice found the gap. The two run at different
 * moments: the SELECT decides which rows to offer, the DO UPDATE applies them
 * after Postgres has taken the row lock. A success committing in between leaves
 * this statement about to stamp `behind_since` on a row that is now IN SYNC.
 *
 * The damage is not the stray timestamp, it is what happens next. The SELECT
 * above only anchors rows whose `behind_since IS NULL`, so on that report's next
 * edit it keeps the stale anchor instead of getting a fresh one. If the stale
 * value is older than the ceiling, the ceiling fires on the first tick and the
 * report is uploaded mid-edit, which is precisely what the quiet period exists
 * to prevent. Re-checking both conditions under the lock closes it.
 *
 * Executed against a real Postgres engine by
 * `artifacts/api-server/scripts/dropbox-sync-sql-gate.mjs`, which also asserts
 * that the unguarded version reproduces the bug. `pnpm run test` cannot reach
 * any of this.
 *
 * THE GAP THIS PARAGRAPH USED TO DESCRIBE IS CLOSED. It said that "behind"
 * meant the CONTENT had moved and said nothing about the RENDERER, so a report
 * already delivered at revision 4 stayed `synced_revision = 4` and an improved
 * rendering reached the app and the download route and never reached the
 * client's Dropbox folder. It was live from 2026-08-11 and it was not
 * theoretical: on 2026-08-25 report 25 sat in the general contractor's folder
 * drawn by the previous renderer, with `synced_revision = revision`, and nothing
 * in the system would ever have corrected it.
 *
 * `reportIsBehind` is now the whole test, in all three places that ask it, and
 * its docblock carries the reasoning. What is worth keeping HERE is the shape of
 * the ON CONFLICT arm, which changed to accommodate it: it used to compare one
 * scalar against a correlated subquery, and three clauses that way would be
 * three subqueries drifting independently. `EXISTS` over the same joined row
 * lets both arms of this statement ask the identical question.
 *
 * The two arms must agree, and nothing but that shared fragment makes them. An
 * INSERT arm that is looser than the UPDATE arm marks a report behind that the
 * conflict path then refuses to re-mark, so the report's anchor depends on
 * whether a row happened to exist, which is the sort of difference that shows up
 * as one report syncing late a month later.
 */
async function markReportsBehind(epoch: Date): Promise<number> {
  const result = await db.execute(sql`
    INSERT INTO report_dropbox_syncs (report_id, behind_since, updated_at)
    SELECT r.id, ${DB_NOW_NAIVE}, ${DB_NOW_NAIVE}
      FROM reports r
      JOIN projects p ON p.id = r.project_id
      LEFT JOIN report_dropbox_syncs s ON s.report_id = r.id
      LEFT JOIN dropbox_active_renderer a ON a.id = 1
     WHERE ${reportIsBehind(sql.raw("s"), sql.raw("r"), sql.raw("p"), sql.raw("a"), PDF_LAYOUT_VERSION)}
       AND r.updated_at >= (${epoch}::timestamptz AT TIME ZONE 'UTC')
       AND (s.report_id IS NULL OR s.behind_since IS NULL)
    ON CONFLICT (report_id) DO UPDATE
       SET behind_since = coalesce(report_dropbox_syncs.behind_since, ${DB_NOW_NAIVE}),
           updated_at   = ${DB_NOW_NAIVE}
     WHERE report_dropbox_syncs.behind_since IS NULL
       AND EXISTS (
             SELECT 1 FROM reports r2
              JOIN projects p2 ON p2.id = r2.project_id
              LEFT JOIN dropbox_active_renderer a2 ON a2.id = 1
              WHERE r2.id = report_dropbox_syncs.report_id
                AND ${reportIsBehind(sql.raw("report_dropbox_syncs"), sql.raw("r2"), sql.raw("p2"), sql.raw("a2"), PDF_LAYOUT_VERSION)})
  `);
  return result.rowCount ?? 0;
}

/**
 * The reports the sweeper could work on, oldest-behind first.
 *
 * READ ONLY. Nothing is claimed here, and that ordering matters more than it
 * looks. An earlier design claimed the single oldest row and then asked
 * TypeScript whether it was eligible, which starves: a report still being
 * edited is the oldest-behind for as long as the PM keeps working, so it is
 * claimed and released on every tick while a settled report behind it in the
 * queue never gets picked at all. Selecting a window and letting the runner walk
 * it is what fixes that, and the claim below is still atomic.
 *
 * Coarse filtering only. Is this report behind, is it under the failure cap, is
 * a backoff or a lease pending, which one went behind first. The quiet period
 * and the ceiling are decided by the runner.
 */
async function listCandidates(
  epoch: Date,
  limit: number,
): Promise<SyncCandidateBatch> {
  const result = await db.execute(sql`
    SELECT s.report_id,
           ${epochMs(sql.raw("s.behind_since"))}  AS behind_since_ms,
           s.dropbox_path,
           s.permanent_failures,
           s.transient_failures,
           r.revision   AS report_revision,
           r.project_id AS project_id,
           ${epochMs(sql.raw("r.updated_at"))}    AS report_updated_at_ms,
           p.name       AS project_name,
           s.synced_revision                     AS synced_revision,
           s.synced_layout_version               AS synced_layout_version,
           s.synced_project_name                 AS synced_project_name,
           -- The RAW values above, deliberately, so a log line reports what was
           -- actually recorded. Whether they can be trusted is a separate,
           -- NAMED question rather than a null the reader has to interpret.
           ${deliveryDescriptionVouched(sql.raw("s"))} AS ${sql.raw(DELIVERY_DESCRIPTION_VOUCHED)},
           ${DB_NOW_EPOCH_MS}                    AS db_now_ms
      FROM report_dropbox_syncs s
      JOIN reports  r ON r.id = s.report_id
      JOIN projects p ON p.id = r.project_id
      LEFT JOIN dropbox_active_renderer a ON a.id = 1
     WHERE ${reportIsBehind(sql.raw("s"), sql.raw("r"), sql.raw("p"), sql.raw("a"), PDF_LAYOUT_VERSION)}
       AND r.updated_at >= (${epoch}::timestamptz AT TIME ZONE 'UTC')
       AND ${sweeperMayServe(sql.raw("s"))}
     ORDER BY s.behind_since ASC NULLS LAST, r.id ASC
     LIMIT ${limit}
  `);

  const rows = result.rows as Array<Record<string, unknown>>;

  // Mapped in dropbox-sync-row.ts, not here, and that is not a style choice:
  // nothing in `pnpm run test` imports this file, so a mapping written inline
  // is a mapping no assertion reaches. Converted, never cast; `as Date` on
  // these three is what took delivery down for a day.
  // A throw here takes the WHOLE tick, not one report, and that is the right
  // granularity rather than an oversight. Every column above is produced by
  // the same expression for every row, so a value this mapper rejects means
  // the STATEMENT is wrong, not that one report is odd; the only genuinely
  // per-row variation is a null `behind_since`, which is a value the mapper
  // accepts. Skipping bad rows individually would turn "the statement broke"
  // into twenty-five log lines and a sweeper that delivers nothing while
  // reporting progress, which is the shape of the outage this file just had.
  return {
    candidates: rows.map(mapCandidateRow),
    // Every row carries the same value; with no rows there is nothing to time.
    now: candidateBatchNow(rows),
  };
}

/**
 * Take exclusive ownership of one report for `leaseSeconds`. False means
 * somebody else got there first.
 *
 * The lease IS the exclusion, and there is no lock and no transaction held open
 * across the render and the upload that follow. An earlier design used
 * `FOR UPDATE OF r SKIP LOCKED`, which locks the `reports` row, and that is the
 * same row `routes/reports.ts:754` writes when a PM taps save. The lock would
 * have been held across a pdfkit render and an HTTP call to Dropbox, so saving
 * an edit on a phone would block behind an external service, and behind a
 * Dropbox outage until it timed out. `FOR UPDATE OF s` was not available in the shape
 * that design had either, because ITS candidate query outer-joined the sync
 * row and Postgres refuses `FOR UPDATE` on the nullable side of an outer
 * join. The query below has no outer join; only `markReportsBehind` still
 * does. Scoped that way because a reader checking the claim against the code
 * next door would otherwise conclude the comment is wrong.
 *
 * `coalesce(retry_after, '-infinity') < now()` has to be in THIS statement, not
 * only in whatever selected the candidate. Two workers can both read the same
 * row as claimable before either writes; repeating the condition here makes the
 * second re-evaluate it under the row lock Postgres has already taken, update
 * zero rows and get nothing back.
 *
 * A process killed mid-upload leaves nothing to reconcile. There is no
 * in-progress marker, no `running` status and no boot sweep, because the lease
 * simply expires and the row returns on a later tick. `mode: overwrite` is what
 * makes that retry idempotent rather than a second file.
 */
/**
 * Take the lease, and REVALIDATE THE JOBSITE THE CANDIDATE WAS READ UNDER.
 *
 * The project term is not belt-and-braces. `listCandidates` snapshots
 * `reports.project_id` and `projects.name`, and `syncOne` freezes the Dropbox
 * destination from that snapshot, not from a fresh read. The gap between the
 * two is a whole tick's work: every report attempted before this one has to
 * render and upload first, so it is minutes rather than milliseconds.
 *
 * A report re-filed inside that gap is the case this closes. Without the term,
 * the sweeper uploads a document into the jobsite folder it read BEFORE the
 * move, freezes `dropbox_path` there for ever, and stamps `synced_at`, after
 * which the re-filing route refuses the report as already delivered and the
 * mistake cannot be undone from the product. Worse, the jobsite-name clause
 * then marks it behind again and re-uploads a PDF titled with the NEW jobsite
 * into the OLD general contractor's folder.
 *
 * A dropped claim costs nothing: the row keeps its `behind_since`, the tick
 * moves on, and the next tick reads a candidate carrying the current jobsite.
 */
async function claim(
  reportId: number,
  projectId: number,
  leaseSeconds: number,
): Promise<boolean> {
  const result = await db.execute(sql`
    UPDATE report_dropbox_syncs
       SET retry_after = ${DB_NOW_NAIVE} + make_interval(secs => ${leaseSeconds}),
           updated_at  = ${DB_NOW_NAIVE}
     WHERE report_id = ${reportId}
       AND coalesce(retry_after, '-infinity'::timestamp) < ${DB_NOW_NAIVE}
       AND EXISTS (
             SELECT 1 FROM reports r
              WHERE r.id = ${reportId}
                AND r.project_id = ${projectId}
           )
    RETURNING report_id
  `);
  return (result.rowCount ?? 0) > 0;
}

interface StoredPdfRenderShape {
  pdfRevision: number | null;
  pdfLayoutVersion: string | null;
  pdfProjectName: string | null;
}
export type StoredPdfRender = StoredPdfRenderShape;

/**
 * WHAT THE FILE ON DISK ACTUALLY IS: which revision it was drawn from, which
 * build of the renderer drew it, and which jobsite name is printed on it.
 *
 * Read AFTER `ensureFreshPdf` returns, never from the candidate row, because the
 * render is the thing that would have moved all three. These are the values
 * recorded as `synced_revision`, `synced_layout_version` and
 * `synced_project_name`, and reading them separately is what makes the
 * difference between "the file we uploaded" and "what the report said when we
 * picked it up" visible instead of assumed.
 *
 * The three travel together because they describe one file and are compared as
 * one set. Reading the renderer from `PDF_LAYOUT_VERSION` instead would be the
 * mistake this whole change exists to avoid: a render that was DECLINED leaves
 * the old file in place, so the running build is not what drew it, and recording
 * the constant would tell the row the client holds a rendering that was never
 * sent.
 *
 * `pdfRevision` null means no render has ever completed. `pdfLayoutVersion` and
 * `pdfProjectName` null mean either that, or a render from before their columns
 * existed.
 *
 * `pdfProjectName` is the one of the three the caller also has to COMPARE rather
 * than just record. The other two are checked against the report row the
 * candidate carried; this one is checked against the live jobsite name, because
 * that is what the eligibility clause asks about. `syncOne` refuses to upload
 * when the render did not pick the new name up, for the same reason it refuses
 * a `pdfRevision` behind the candidate's.
 */
async function readStoredPdfRender(
  reportId: number,
): Promise<StoredPdfRender | null> {
  const result = await db.execute(sql`
    SELECT pdf_revision, pdf_layout_version, pdf_project_name
      FROM reports WHERE id = ${reportId}
  `);
  const row = (result.rows as Array<Record<string, unknown>>)[0];
  // No row means no such report. `undefined` INSIDE a row means the column is
  // not in the SELECT any more, which is a different thing and must not read
  // as "no render has ever completed": syncOne classifies that as transient,
  // transient failures never reach the permanent cap, and the report would
  // then retry for ever behind the ceiling with only a warn line. That is the
  // silent starvation the rest of this file was just rewritten to make loud,
  // so this last raw read converts rather than coerces too.
  if (!row) return null;
  return {
    pdfRevision: nullableWholeNumber(row["pdf_revision"], "pdf_revision"),
    pdfLayoutVersion: nullableText(
      row["pdf_layout_version"],
      "pdf_layout_version",
    ),
    pdfProjectName: nullableText(row["pdf_project_name"], "pdf_project_name"),
  };
}

/**
 * Written when the path is COMPUTED, not when an upload succeeds.
 *
 * A failure between creating the folder and recording the path would otherwise
 * recompute on the next attempt, from a project name that may have changed in
 * between, and the report would end up in two folders.
 */
async function recordDropboxPath(
  reportId: number,
  dropboxPath: string,
): Promise<void> {
  await db
    .update(reportDropboxSyncsTable)
    .set({ dropboxPath, updatedAt: new Date() })
    .where(eq(reportDropboxSyncsTable.reportId, reportId));
}

/**
 * `behind_since = null` is what re-arms the ceiling for this report's next life,
 * and `retry_after = null` releases the lease. Both counters go to zero: the
 * transient one because Dropbox is evidently working, the permanent one because
 * a report that just uploaded is by definition not unpushable.
 *
 * `behind_since` IS CLEARED EVEN WHEN THE REVISION JUST UPLOADED IS ALREADY
 * STALE, and that is deliberate rather than an oversight. The outside voice
 * argued the anchor should be preserved when a PM's edit lands mid-upload, and
 * preserving it is actively worse.
 *
 * Work it through. A PM edits every 90 seconds, so the quiet period never
 * elapses and only the ceiling can deliver anything. The ceiling fires at
 * anchor + 10 minutes and the report goes out. Preserve the anchor and it is
 * still 10 minutes old on the very next tick, so the ceiling fires again, and
 * again, every 30 seconds for as long as that PM keeps working. The general
 * contractor's folder churns with a new version twice a minute, which is the
 * exact behaviour the quiet period was built to stop.
 *
 * Clearing it means the report's next behind-life is anchored by the next tick's
 * marking statement. BE PRECISE ABOUT THE BOUND THAT BUYS, because an earlier
 * version of this paragraph rounded it to "syncs at least every ten minutes
 * while under continuous edit" and that was never exactly true: the anchor is
 * stamped on the first tick that sees the report behind AFTER the delivery, so
 * the real gap is the ceiling plus the wait for the next edit plus one tick.
 * Driven through `decideSyncEligibility` at the 30 second tick, a PM editing
 * every 90 seconds is delivered about every 11 minutes, not 10, and always was.
 *
 * What DID change when the quiet period went from two minutes to five is who
 * this path applies to. A correction every three or four minutes used to be
 * delivered by the quiet period, once per correction; it is now delivered by
 * the ceiling, about every 11 minutes. Measured over an hour at a three minute
 * cadence: 20 uploads before, 5 after. That is the coalescing the longer window
 * was asked for, and the latency is its price, not a defect. The window
 * where the row is behind with a null anchor closes inside one tick, because
 * `markReportsBehind` runs before `listCandidates` on every pass.
 */
async function recordSuccess(
  reportId: number,
  syncedRevision: number,
  syncedLayoutVersion: string | null,
  syncedProjectName: string | null,
  dropboxPath: string,
): Promise<boolean> {
  // THE DECLINE STAMP MOVES WITH EVERY DELIVERY, in one of two directions, and
  // the caller does not choose. Delivered bytes drawn by this build's own
  // renderer CLEAR it: the delivery ends the life the stamp described, and a
  // stamp left standing is what would suppress a rollback's re-delivery for
  // ever. Delivered bytes drawn by anything else SET it: the running build was
  // offered a rebuild on the way here and did not produce its own rendering,
  // so without the stamp the proactive clause re-marks this row on the very
  // next tick and burns a render to reach the same answer.
  //
  // Derived HERE rather than passed, so no future caller of recordSuccess can
  // desynchronise the stamp from the delivery it describes.
  const declinedLayoutVersion =
    syncedLayoutVersion === PDF_LAYOUT_VERSION ? null : PDF_LAYOUT_VERSION;
  // ONE `Date`, BOUND ONCE, for `synced_at` and BOTH stamps. Separate
  // `new Date()` calls can straddle a millisecond, and a stamp one millisecond
  // from its own `synced_at` is permanently unvouched: that row is behind on
  // every tick, so the sweeper renders it and overwrites the general
  // contractor's file every thirty seconds, for ever. It type checks, and every
  // behavioural test passes, because the values are equal often enough.
  //
  // `updatedAt` below is deliberately NOT this value and is a decoy for anyone
  // reading quickly: it is bookkeeping about the row, not about the delivery,
  // and nothing compares it to anything.
  //
  // A source rule in `dropbox-sync-store-sql-shape.test.ts` pins that all three
  // are this identifier, and that this is the ONLY `syncedAt` assignment in the
  // file. Both halves matter: a second writer of `synced_at` that omits the
  // stamps makes every row it touches permanently unvouched.
  const deliveredAt = new Date();
  const updated = await db
    .update(reportDropboxSyncsTable)
    .set({
      declinedLayoutVersion,
      syncedRevision,
      // What DREW the bytes that were uploaded, from the same post-render read
      // that supplied the revision. Never `PDF_LAYOUT_VERSION`: a declined
      // rebuild uploads the older file, and stamping this process's constant
      // would record a rendering the general contractor was never sent.
      syncedLayoutVersion,
      // The jobsite name PRINTED on the bytes just uploaded, from the same
      // post-render read, never `candidate.projectName`. The live name is what
      // the eligibility clause compares against, so recording it here would
      // clear a report that still carries the old name on its cover and
      // suppress the correction for ever. `syncOne` refuses to upload when the
      // two disagree, which is what makes this pair converge.
      syncedProjectName,
      // Each stamp is written in THIS statement, beside the value it vouches
      // for, from the one bound `Date` above. A build that predates a column
      // omits the pair, so its delivery moves `synced_at` alone and the
      // description reads as unknown until this build re-delivers it once.
      syncedLayoutVersionAt: deliveredAt,
      syncedProjectNameAt: deliveredAt,
      syncedAt: deliveredAt,
      behindSince: null,
      retryAfter: null,
      permanentFailures: 0,
      transientFailures: 0,
      lastError: null,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(reportDropboxSyncsTable.reportId, reportId),
        // THE FENCE. See the interface docblock: `report_id` alone does not
        // prove this is the row the attempt claimed, and the row can be
        // deleted and recreated inside one lease.
        eq(reportDropboxSyncsTable.dropboxPath, dropboxPath),
      ),
    )
    // THE ROW COUNT IS READ, and that is the whole reason this returns
    // anything. `returning` rather than `rowCount` so the answer comes from
    // rows this statement can name, the same way the move route's guarded
    // UPDATE reads `moved.length`.
    //
    // Zero rows is reachable and it is not benign: the re-filing route deletes
    // this report's sync row, and the work this lease covers is not bounded by
    // the lease (only the upload leg is), so an upload can land after that
    // delete. The bytes are in the old jobsite's folder at that point and
    // nothing else in the system will ever mention them.
    .returning({ reportId: reportDropboxSyncsTable.reportId });

  return updated.length > 0;
}

/**
 * Written on the ONE path that knows a file was stranded, and idempotent.
 *
 * `ON CONFLICT DO UPDATE` rather than `DO NOTHING`: the same path can be
 * stranded twice (move away, redeliver into it, move away again), and the row
 * has to carry the LATEST pair of dates or the panel says a file went stale at
 * a time it did not. `DO NOTHING` would silently keep the first answer.
 *
 * NOTHING EVER DELETES A ROW HERE on the delivery path, deliberately. The
 * obvious rule, "clear the abandoned row when an upload writes that same path
 * again", would put a second, cross-table statement inside `recordSuccess`,
 * whose source-shape test pins that `synced_at` has exactly one writer and
 * whose comment explains that a second writer omitting the stamps churns the
 * client's folder twice a minute. A bug there degrades delivery for every
 * report; what it would buy is one stale row in one panel. The read derives it
 * instead: see `readAbandonedDeliveries`.
 */
async function recordAbandonedDelivery(
  reportId: number,
  dropboxPath: string,
  deliveredAt: Date,
): Promise<void> {
  const abandonedAt = new Date();
  await db
    .insert(reportAbandonedDeliveriesTable)
    .values({ reportId, dropboxPath, deliveredAt, abandonedAt })
    .onConflictDoUpdate({
      target: [
        reportAbandonedDeliveriesTable.reportId,
        reportAbandonedDeliveriesTable.dropboxPath,
      ],
      set: { deliveredAt, abandonedAt },
    });
}

/**
 * The render produced nothing the client does not already have, so release the
 * lease and record NOTHING.
 *
 * Reachable when the delivery clause selects a report whose rebuild then lands
 * on the same set the client already holds: a report whose stored renderer was
 * unknown, re-rendered into the value that was delivered. Uploading would
 * rewrite a document a general contractor may already be reading, for no
 * change.
 *
 * NO DURABLE MEMO, and an earlier version of this had one. It existed to make
 * the RENDERER-IMPROVEMENT clause converge, comparing the stored renderer
 * against this process's own constant; that clause was removed before shipping
 * because two builds overlapping during a deploy would alternate uploads with
 * it, and the memo went with it. Named rather than numbered, because the
 * predicate now genuinely has a third clause and it is a different one.
 *
 * Without that clause there is nothing to converge on the revision and renderer
 * axes: the delivery clause is false the moment this path is reached, because
 * the two sides being equal is the very thing that brought us here. THE NAME
 * AXIS CONVERGES DIFFERENTLY, and it is worth being exact rather than letting
 * the sentence above cover it. Its two sides are the delivered name and the
 * LIVE one, which this branch never compares; what makes them meet is the
 * refusal in `syncOne`, which declines to upload at all until the render has
 * picked the rename up. Reaching here therefore means the rename was already
 * delivered.
 *
 * THE ANCHOR GOES, THOUGH. This write ends the report's behind-life, and
 * `markReportsBehind` only ever offers rows whose `behind_since IS NULL`, so an
 * anchor left standing survives for ever. On the report's next real edit the
 * ceiling rule measures against it, fires on the first tick, skips the quiet
 * period entirely, and pushes a half-edited document to the general contractor.
 * That is verbatim the hazard the marking statement's guard exists to close,
 * and this path reached it from a direction that guard cannot see. Two
 * reviewers found it independently.
 *
 * NOT A FAILURE, so no counter moves. Nothing went wrong: the sweeper asked
 * whether it had anything to send and the honest answer was no.
 */
async function recordNothingToSend(reportId: number): Promise<void> {
  await db
    .update(reportDropboxSyncsTable)
    .set({
      retryAfter: null,
      behindSince: null,
      // The behind-life ends here, so the next one starts clean, and this is
      // the counter's own documented reset policy applied to a resolution that
      // is not a delivery. Left standing it does two things, both wrong on a
      // life in which nothing failed: `dropbox-sync-state.ts` reads any
      // non-zero value as `retrying` and tells a project manager a delivery is
      // being retried, and the backoff curve resumes mid-exponent on the first
      // real failure of the NEXT life.
      //
      // Not a claim that Dropbox is healthy, which is what `recordSuccess`
      // means by clearing it. Nothing was sent here, so nothing was learned
      // about Dropbox. What ended is the life the counter was counting.
      transientFailures: 0,
      updatedAt: new Date(),
    })
    .where(eq(reportDropboxSyncsTable.reportId, reportId));
}

/**
 * `recordNothingToSend`, plus the stamp that stops the proactive clause
 * re-offering this report every tick.
 *
 * Reached when the RUNNING BUILD was offered a rebuild and did not produce its
 * own rendering: `regenerate` declined, or the render fell back to the stored
 * file, and the file on disk turned out to be the file already delivered. The
 * stamp records this build's constant, so the fourth clause of
 * `reportIsBehind` goes quiet for exactly this renderer version and re-offers
 * exactly once when the next one boots.
 *
 * Everything else mirrors `recordNothingToSend`, including the transient
 * counter reset, for that function's own documented reason: this ends a
 * behind-life in which nothing failed, and a standing counter would tell a
 * project manager a delivery is being retried about a row nothing will retry,
 * then resume the backoff mid-exponent on the next life.
 *
 * A TRANSIENT render fault is stamped identically to a deliberate decline,
 * because the runner cannot tell them apart (`renderOnce` converts a throw
 * into the stored file). The cost is bounded and stated: an unopened report
 * whose render faulted waits for the next renderer version, or for the next
 * download to render it (which moves `pdf_layout_version` and delivers it
 * through the second clause). The alternative was a render burned every
 * thirty seconds for as long as the fault lasts.
 */
async function recordRendererDecline(
  reportId: number,
  declinedLayoutVersion: string,
): Promise<void> {
  await db
    .update(reportDropboxSyncsTable)
    .set({
      declinedLayoutVersion,
      retryAfter: null,
      behindSince: null,
      transientFailures: 0,
      updatedAt: new Date(),
    })
    .where(eq(reportDropboxSyncsTable.reportId, reportId));
}

/**
 * Upsert the single `dropbox_active_renderer` row with this build's renderer
 * version. Called once, from `dropbox-sync-boot.ts`, fire-and-forget; last
 * successful boot wins. The predicate's docblock in `dropbox-sync-sql.ts`
 * carries the reasoning and the stated costs of last-boot-wins.
 */
async function recordActiveRenderer(layoutVersion: string): Promise<void> {
  await db.execute(sql`
    INSERT INTO dropbox_active_renderer (id, layout_version, activated_at)
    VALUES (1, ${layoutVersion}, ${DB_NOW_NAIVE})
    ON CONFLICT (id) DO UPDATE
       SET layout_version = EXCLUDED.layout_version,
           activated_at   = ${DB_NOW_NAIVE}
  `);
}

/**
 * A fault that is a property of THIS report. Increments the cap counter and
 * releases the lease so the next tick can try again until the cap is reached.
 *
 * `transient_failures` is untouched: nothing here says anything about whether
 * Dropbox is healthy.
 */
async function recordPermanentFailure(
  reportId: number,
  message: string,
): Promise<void> {
  await db
    .update(reportDropboxSyncsTable)
    .set({
      permanentFailures: sql`${reportDropboxSyncsTable.permanentFailures} + 1`,
      // SPACED OUT, not released immediately, and the asymmetry with transient
      // failures was a real hole. With `retry_after = null` the row was a
      // candidate again on the very next 30 second tick, so five attempts and
      // the dead letter arrived TWO AND A HALF MINUTES after the first fault:
      // faster than a person could read the log line, and faster than most
      // causes could clear.
      //
      // The taxonomy calls this class "a property of this report", but the real
      // examples are softer than that sounds. A path is rejected because a
      // parent folder is mid-move, because the namespace is briefly wrong after
      // a config edit, because a shared-folder permission is being re-granted.
      // Any of those would have dead-lettered the entire population in 150
      // seconds, which is the outcome the two-counter split exists to prevent,
      // arriving through the other door. Found by the red team.
      //
      // Five minutes a step gives an operator a window before the dead letter,
      // which today only SQL can undo.
      retryAfter: sql`${DB_NOW_NAIVE} + make_interval(mins => 5 * (${reportDropboxSyncsTable.permanentFailures} + 1))`,
      lastError: message,
      updatedAt: new Date(),
    })
    .where(eq(reportDropboxSyncsTable.reportId, reportId));
}

/**
 * A fault that is global or transient. NEVER increments the cap.
 *
 * One Dropbox outage must not detach the whole population from the client, and
 * a single counter would do exactly that: one report per tick, silently, with
 * no success available anywhere to reset anything, until recovery meant a
 * table-wide SQL update.
 */
async function recordTransientFailure(
  reportId: number,
  message: string,
  retryAfterMs: number,
): Promise<void> {
  await db
    .update(reportDropboxSyncsTable)
    .set({
      transientFailures: sql`${reportDropboxSyncsTable.transientFailures} + 1`,
      // Added to the database's clock at the moment of this write, not to a
      // reading the caller took before the attempt. The attempt is allowed two
      // minutes, so the first two steps of the backoff curve used to land in the
      // past and the row was claimable again on the very next pass.
      retryAfter: retryAfterFromDbNow(retryAfterMs),
      lastError: message,
      // Left as the process clock, like every other drizzle-ORM writer of this
      // column in this file. The two hand written statements, `markReportsBehind`
      // and `claim`, already stamp it from `DB_NOW_NAIVE`, so the file is mixed;
      // this comment used to say "every other writer" and was simply wrong about
      // that. Nothing compares this column against anything, so reconciling the
      // two halves is a schema-wide sweep rather than part of this fix.
      updatedAt: new Date(),
    })
    .where(eq(reportDropboxSyncsTable.reportId, reportId));
}

/**
 * Stop trying, now, in one write.
 *
 * For a fault that retrying cannot change: a rendered PDF over the single-shot
 * upload ceiling is the case that exists. `recordPermanentFailure` increments,
 * so it takes MAX_PERMANENT_SYNC_FAILURES ticks to reach the same place, and the
 * outside voice caught that the code said "immediately" while doing that. Five
 * renders and five rejected uploads produce the same answer more slowly and put
 * four extra pdfkit runs on the event loop for nothing.
 *
 * Sets the counter TO the cap rather than past it, so `permanent_failures`
 * stays readable as a count and the candidate query's `< MAX` still excludes it.
 */
async function deadLetter(reportId: number, message: string): Promise<void> {
  await db
    .update(reportDropboxSyncsTable)
    .set({
      permanentFailures: MAX_PERMANENT_SYNC_FAILURES,
      retryAfter: null,
      lastError: message,
      updatedAt: new Date(),
    })
    .where(eq(reportDropboxSyncsTable.reportId, reportId));
}

/**
 * Give the lease back without judging anything. Used when the work did not
 * happen for a reason that is nobody's fault, the render race being the one
 * that occurs: `ensureFreshPdf` exhausted its attempts and handed back a stale
 * file, which means the report is popular, not broken.
 */
async function release(reportId: number, retryAfterMs: number): Promise<void> {
  await db
    .update(reportDropboxSyncsTable)
    .set({
      // Same anchor as the transient path, and this one is CONSISTENCY rather
      // than a fix for an observed loop. Being precise about that matters,
      // because a comment that oversizes a defect is how the next reader
      // mis-sizes a change to it. Only the transient path could write into the
      // past: it sits behind the two minute upload deadline. This path runs
      // after a render, which this repo measures in the low hundreds of
      // milliseconds and caps at three attempts, so the pass's reading was
      // stale by well under a second against a sixty second nudge. What the
      // change buys here is that no clock reading reaches this module at all.
      retryAfter: retryAfterFromDbNow(retryAfterMs),
      updatedAt: new Date(),
    })
    .where(eq(reportDropboxSyncsTable.reportId, reportId));
}

/**
 * A delivery succeeded, so Dropbox is up. Un-park the reports that are sitting
 * on a deep transient backoff waiting for evidence of exactly that.
 *
 * WHY THIS IS NOT `WHERE transient_failures > 0` ALONE, which is the obvious
 * spelling and is wrong. `retry_after` is written by FOUR mechanisms in this
 * file: the transient backoff, the permanent backoff, the render-race nudge,
 * and `claim`, which takes the LEASE. Nothing in the row says which one wrote
 * it, and the ranges overlap: measured against a real Postgres, a 300 second
 * transient backoff and a 300 second lease came back 299.998s and 299.999s out.
 * `claim` also does NOT reset `transient_failures`, so a row under a LIVE lease
 * can carry a non-zero counter. Clearing on the counter alone therefore
 * releases a lease held by a worker that is mid-upload, and a second worker
 * uploads the same report. That was verified, not reasoned about.
 *
 * THE DISCRIMINATOR IS ARITHMETIC, and it is deliberately conservative: a lease
 * is written as exactly `now + leaseSeconds` and from then on only gets closer,
 * so anything FURTHER OUT than `leaseSeconds` cannot be a live lease. Three
 * things that spelling depends on, each of which is a way to break it:
 *
 *  - `>` STRICT, never `>=`. At exactly `leaseSeconds` the two are the same
 *    instant and the lease must win.
 *  - `leaseSeconds` is the CONFIGURED lease. Lowering it while leases taken at
 *    the old value are still live makes those leases look like backoffs.
 *    Draining the sweeper before lowering it is the remedy; there is no way to
 *    detect it from the row.
 *  - Both sides come from the DATABASE clock. A reading taken in this process
 *    would reintroduce the defect card 86bbd8dcz removed.
 *
 * WHAT IT DELIBERATELY LEAVES ALONE, so the gap is a decision and not an
 * oversight. The first three steps of the curve (60s, 120s, 240s) and any
 * `Retry-After` clamped under the lease are all inside `leaseSeconds`, so they
 * are indistinguishable from a lease and stay parked. They cost at most four
 * minutes on their own, which is the point: the reports this exists for are the
 * ones at the eight, sixteen and thirty minute steps.
 *
 * `transient_failures` IS NOT RESET. Only the wait is cleared. A success proves
 * Dropbox answered once, not that it is healthy, and zeroing the counter on a
 * flapping service would restart the curve at sixty seconds every time one
 * report got through, which is how a backoff stops being a backoff. The row is
 * reconsidered now and resumes its curve if it fails again.
 *
 * Rows carrying a permanent failure are excluded outright. Their `retry_after`
 * may be the permanent spacing rather than a transient backoff, the two cannot
 * be told apart either, and a per-report fault is not evidence about Dropbox.
 *
 * BOUNDED IN ROWS WRITTEN, NOT IN ROWS READ, and the difference is worth stating
 * because an earlier version of this comment said only "bounded". The `LIMIT`
 * caps the write; the subquery still scans, because the only index on this
 * table is on `behind_since` (migration 0010) and none of `retry_after`,
 * `transient_failures` or `permanent_failures` is indexed. Measured on this
 * schema: about 8ms at two thousand rows and 88ms at fifty thousand, under
 * PGlite, which is slower than native. It runs at most once per thirty second
 * tick and only after a success, so at this product's volume, one row per
 * report for a handful of PMs, it is a millisecond against a thirty second
 * budget. An index is not worth a migration until the table reaches six
 * figures, which it will not.
 *
 * `DESC`, NOT `ASC`, and this is the direction the feature exists for. Every
 * qualifying row is already more than `leaseSeconds` out, so the shallowest is
 * a few minutes from releasing itself while the deepest is sitting on the full
 * thirty minute ceiling. `ASC` spends the limit on the rows that needed it
 * least and leaves the ceiling rows parked, which is the opposite of what the
 * paragraph above promises. It is dormant at this scale, because reaching the
 * limit needs more than a hundred reports parked at once, and it was a single
 * word. Found by review; the gate could not see it, because its three
 * limit fixtures were all seeded at the same depth and passed either way.
 */
async function clearDeepTransientBackoff(
  leaseSeconds: number,
  limit: number,
): Promise<number> {
  // Refused rather than clamped, and the check lives in `dropbox-sync-sql.ts`
  // so the suite can execute it: nothing under `pnpm run test` can import this
  // file. See `assertRecoveryBounds` for why a bad lease here is a correctness
  // hazard rather than a bad wait.
  assertRecoveryBounds(leaseSeconds, limit);
  // `ctid IN (subquery)` RATHER THAN `report_id IN (subquery)`, and it is not
  // interchangeable. Postgres has no `LIMIT` on `UPDATE`, so the bound has to
  // come from a subquery, and the column that subquery returns decides what
  // happens when another worker touches a row in between.
  //
  // A `ctid` is a physical row pointer and every UPDATE moves it. Under READ
  // COMMITTED, if `claim` writes one of these rows after the subquery read it,
  // the outer UPDATE re-checks and finds the pointer no longer resolves, so it
  // SKIPS that row. Matching on `report_id` instead would make it wait for the
  // claim to commit and then apply to the freshly-leased row, clearing a lease
  // that a worker is currently uploading under. Skipping is the outcome we
  // want: the row keeps its lease, and the next success un-parks it if it is
  // still parked. Do not "simplify" this to `report_id`.
  const result = await db.execute(sql`
    UPDATE report_dropbox_syncs
       SET retry_after = NULL,
           updated_at  = ${DB_NOW_NAIVE}
     WHERE ctid IN (
       SELECT ctid FROM report_dropbox_syncs
        WHERE retry_after > ${DB_NOW_NAIVE} + make_interval(secs => ${leaseSeconds})
          AND transient_failures > 0
          AND permanent_failures = 0
        ORDER BY retry_after DESC
        LIMIT ${limit}
     )
  `);
  return result.rowCount ?? 0;
}

/**
 * One reading of the delivery queue, for the watchdog in the runner.
 *
 * IT RETURNS EXACTLY ONE ROW, ALWAYS, INCLUDING WHEN NOTHING IS BEHIND, and
 * that is the shape rather than a nicety. The ordinary production state is an
 * empty queue. A plain `SELECT ... ORDER BY ... LIMIT 1` returns zero rows
 * there, `rows[0]` is `undefined`, and the mappers next door throw on
 * `undefined` by contract. The watchdog swallows its own read failures so it
 * cannot disturb delivery, so that throw would kill the monitor silently, on
 * the most common state there is, for the life of the process. Hence the
 * `(SELECT 1)` and the LATERAL: the row exists before the queue is consulted.
 *
 * THE POPULATION IS THE SWEEPER'S OWN, and that is what makes the head
 * meaningful. `sweeperMayServe` is the same fragment `listCandidates` filters
 * on, so this asks about exactly the reports the sweeper is expected to be
 * working through. Reports parked behind a backoff or holding a lease are OUT:
 * they are waiting correctly, and an alarm that counted them would fire on the
 * retry policy doing its job. Reports at the permanent cap are out of the head
 * and counted separately, because they are terminal rather than slow.
 *
 * WHY A HEAD AND NOT AN AGE. There is no age a legitimate report cannot reach.
 * `transientBackoffMs` climbs to a thirty minute ceiling and NOTHING caps the
 * number of transient failures; `recordPermanentFailure` spaces its own retries
 * by `5 * (permanent_failures + 1)` minutes, which is fifty minutes of ladder
 * before a row even reaches the cap; and the sweeper delivers at most one
 * report per tick, so a deep backlog puts its own tail past any fixed age with
 * nothing wrong. All three were measured against these constants. What a
 * healthy queue always does is MOVE: the sweeper serves oldest-first, so the
 * head changes as it drains. A head that does not change while the sweeper is
 * ticking is starvation on any cause, including the ones nobody has enumerated.
 *
 * `ORDER BY behind_since ASC NULLS LAST, r.id ASC` and both halves are load
 * bearing. NULLS LAST matches `listCandidates` and matches
 * `report_dropbox_syncs_behind_since_idx`, which is a default btree and cannot
 * serve NULLS FIRST from an ordered scan; it also keeps the watchdog from
 * treating a null anchor as the head, which the runner already records as a
 * normal state after a rename rather than a fault. The id tiebreak is not
 * defensive: `markReportsBehind` stamps one `now()` for its whole statement, so
 * every report marked in a tick carries a byte-identical anchor and ties are
 * the common case. Without it Postgres may return either row on either
 * execution and the watchdog's head flaps between two healthy reports, which is
 * an alarm every check for ever.
 *
 * LEFT JOIN from `reports`, not an inner join from the sync rows. A report with
 * no `report_dropbox_syncs` row at all is precisely what a broken marking
 * statement leaves behind, and an inner join cannot see the one state that has
 * no other signal anywhere.
 */
async function readQueueHealth(epoch: Date): Promise<QueueHealthReading> {
  // The identical join and bound constant the sweeper's own statements carry.
  // The watchdog monitors exactly the population the sweeper can serve, and
  // the same fragment with the same parameter in the same process is what
  // keeps that provable rather than assumed.
  const inScope = sql`
      FROM reports r
      JOIN projects p ON p.id = r.project_id
      LEFT JOIN report_dropbox_syncs s ON s.report_id = r.id
      LEFT JOIN dropbox_active_renderer a ON a.id = 1
     WHERE ${reportIsBehind(sql.raw("s"), sql.raw("r"), sql.raw("p"), sql.raw("a"), PDF_LAYOUT_VERSION)}
       AND r.updated_at >= (${epoch}::timestamptz AT TIME ZONE 'UTC')`;

  const result = await db.execute(sql`
    SELECT counts.serviceable_count              AS serviceable_count,
           counts.undeliverable_count            AS undeliverable_count,
           counts.behind_count                   AS behind_count,
           head.report_id                        AS head_report_id,
           head.behind_since_ms                  AS head_behind_since_ms,
           head.synced_at_ms                     AS head_synced_at_ms,
           oldest.report_id                      AS oldest_report_id,
           oldest.synced_at_ms                   AS oldest_synced_at_ms,
           ${DB_NOW_EPOCH_MS}                    AS now_ms
      FROM (SELECT 1) AS one
      LEFT JOIN LATERAL (
        SELECT count(*) FILTER (WHERE ${sweeperMayServe(sql.raw("s"))})
                 AS serviceable_count,
               count(*) FILTER (WHERE ${undeliverable(sql.raw("s"))})
                 AS undeliverable_count,
               count(*) AS behind_count
          ${inScope}
      ) AS counts ON true
      LEFT JOIN LATERAL (
        SELECT r.id                                  AS report_id,
               ${epochMs(sql.raw("s.behind_since"))} AS behind_since_ms,
               ${epochMs(sql.raw("s.synced_at"))}    AS synced_at_ms
          ${inScope}
           AND ${sweeperMayServe(sql.raw("s"))}
         ORDER BY s.behind_since ASC NULLS LAST, r.id ASC
         LIMIT 1
      ) AS head ON true
      LEFT JOIN LATERAL (
        SELECT r.id                               AS report_id,
               ${epochMs(sql.raw("s.synced_at"))} AS synced_at_ms
          ${inScope}
         ORDER BY s.behind_since ASC NULLS LAST, r.id ASC
         LIMIT 1
      ) AS oldest ON true
  `);

  // One row by construction, so this index is safe in a way the candidate
  // read's is not. Mapped next door rather than here for the reason at the top
  // of this file: nothing under `pnpm run test` can import this module, so a
  // conversion written inline is a conversion no assertion reaches, and putting
  // `as Date` back into one is what took delivery down for a day.
  return mapQueueHealthRow((result.rows as Array<Record<string, unknown>>)[0]);
}

export const dropboxSyncStore: DropboxSyncStore = {
  markReportsBehind,
  listCandidates,
  readQueueHealth,
  claim,
  readStoredPdfRender,
  recordDropboxPath,
  recordSuccess,
  recordAbandonedDelivery,
  recordNothingToSend,
  recordRendererDecline,
  recordActiveRenderer,
  recordPermanentFailure,
  deadLetter,
  recordTransientFailure,
  release,
  clearDeepTransientBackoff,
};
