import { eq, sql } from "drizzle-orm";
import {
  db,
  reportDropboxSyncsTable,
  MAX_PERMANENT_SYNC_FAILURES,
} from "@workspace/db";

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
 * THE TIMEZONE CONVENTION, which is load-bearing and was a real bug.
 *
 * Every timestamp column in this schema is `timestamp` (no zone), matching
 * `reports`. That is fine as storage and it is a trap at the driver boundary:
 * node-postgres parses `timestamp` (OID 1114) using the NODE PROCESS timezone
 * and `timestamptz` (OID 1184) as an absolute instant. Measured with this
 * repo's own pg-types@2.2.0: the naive string `2026-08-04 12:00:00` parses to
 * `12:00Z` under TZ=UTC and to `17:00Z` under TZ=America/Chicago, while the same
 * moment as timestamptz parses to `12:00Z` in both.
 *
 * The runner subtracts a column-derived time from a `now()`-derived time, so
 * under any non-UTC process timezone that subtraction is wrong by the offset.
 * West of UTC it goes NEGATIVE, `quietElapsed` is never true, the ceiling never
 * fires, and NOT ONE REPORT EVER SYNCS, silently. That is the same starvation
 * failure this design killed three times in SQL, coming back through the
 * driver. The client is in Houston, so `TZ=America/Chicago` is exactly the value
 * somebody eventually sets.
 *
 * Production is only accidentally safe: the Dockerfile sets no TZ and
 * node:22-bookworm-slim defaults to UTC. Accident is not a guarantee.
 *
 * So the boundary is explicit in both directions, and every statement below
 * uses these rather than a bare `now()`:
 *
 *  - WRITING a naive column: `DB_NOW_NAIVE`, which is UTC wall-clock regardless
 *    of the session TimeZone. Drizzle's own mapper writes `toISOString()`, so
 *    this matches what the ORM path already stores.
 *  - READING one for arithmetic: `utcInstant(col)`, which hands the driver a
 *    timestamptz so it parses an absolute instant.
 *  - COMPARING one to a JS Date parameter: cast the PARAMETER down rather than
 *    the column, so an index on the column stays usable.
 */
const DB_NOW_NAIVE = sql`(now() AT TIME ZONE 'UTC')`;

/** Read a naive column as an absolute instant. See DB_NOW_NAIVE. */
const utcInstant = (column: ReturnType<typeof sql.raw>) =>
  sql`(${column} AT TIME ZONE 'UTC')`;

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
   * fold container clock skew straight into the quiet period. On a two minute
   * window that is not a rounding error, and the failure would be a report that
   * syncs early or never, with nothing in the logs to say why.
   */
  now: Date;
}

export interface DropboxSyncStore {
  markReportsBehind(epoch: Date): Promise<number>;
  listCandidates(epoch: Date, limit: number): Promise<SyncCandidateBatch>;
  claim(reportId: number, leaseSeconds: number): Promise<boolean>;
  readPdfRevision(reportId: number): Promise<number | null>;
  recordDropboxPath(reportId: number, dropboxPath: string): Promise<void>;
  recordSuccess(reportId: number, syncedRevision: number): Promise<void>;
  recordPermanentFailure(reportId: number, message: string): Promise<void>;
  deadLetter(reportId: number, message: string): Promise<void>;
  recordTransientFailure(
    reportId: number,
    message: string,
    retryAfter: Date,
  ): Promise<void>;
  release(reportId: number, retryAfter: Date | null): Promise<void>;
  clearGiveUpState(reportId: number): Promise<void>;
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
 * KNOWN GAP, and deliberately left open. "Behind" here means the CONTENT has
 * moved since the last push, and says nothing about the RENDERER. Since card
 * 86bbat1q6 a download rebuilds a PDF when the drawing code has changed even
 * though `revision` stood still (see ensure-fresh-pdf's isFresh), and this
 * statement will not notice: a report already delivered at revision 4 stays
 * `synced_revision = 4`, so the improved rendering reaches the app and the
 * download route and never reaches the client's Dropbox folder.
 *
 * Not fixed here because the fix is a second column on this table plus the same
 * comparison in three statements plus fifteen more fragments in the gate, and
 * this sweeper is not wired into `index.ts` yet, so today the gap has no
 * consequence. The card that turns the sweeper on owns closing it, and closing
 * it means recording the layout version alongside `synced_revision` and
 * comparing both. Stated here rather than in a card alone because this comment
 * is what the person writing that statement will actually be reading.
 */
async function markReportsBehind(epoch: Date): Promise<number> {
  const result = await db.execute(sql`
    INSERT INTO report_dropbox_syncs (report_id, behind_since, updated_at)
    SELECT r.id, ${DB_NOW_NAIVE}, ${DB_NOW_NAIVE}
      FROM reports r
      LEFT JOIN report_dropbox_syncs s ON s.report_id = r.id
     WHERE coalesce(s.synced_revision, -1) <> r.revision
       AND r.updated_at >= (${epoch}::timestamptz AT TIME ZONE 'UTC')
       AND (s.report_id IS NULL OR s.behind_since IS NULL)
    ON CONFLICT (report_id) DO UPDATE
       SET behind_since = coalesce(report_dropbox_syncs.behind_since, ${DB_NOW_NAIVE}),
           updated_at   = ${DB_NOW_NAIVE}
     WHERE report_dropbox_syncs.behind_since IS NULL
       AND coalesce(report_dropbox_syncs.synced_revision, -1) <> (
             SELECT r2.revision FROM reports r2
              WHERE r2.id = report_dropbox_syncs.report_id)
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
           ${utcInstant(sql.raw("s.behind_since"))}  AS behind_since,
           s.dropbox_path,
           s.permanent_failures,
           s.transient_failures,
           r.revision   AS report_revision,
           r.project_id AS project_id,
           ${utcInstant(sql.raw("r.updated_at"))}    AS report_updated_at,
           p.name     AS project_name,
           now()      AS db_now
      FROM report_dropbox_syncs s
      JOIN reports  r ON r.id = s.report_id
      JOIN projects p ON p.id = r.project_id
     WHERE coalesce(s.synced_revision, -1) <> r.revision
       AND r.updated_at >= (${epoch}::timestamptz AT TIME ZONE 'UTC')
       AND s.permanent_failures < ${MAX_PERMANENT_SYNC_FAILURES}
       AND coalesce(s.retry_after, '-infinity'::timestamp) < ${DB_NOW_NAIVE}
     ORDER BY s.behind_since ASC NULLS LAST, r.id ASC
     LIMIT ${limit}
  `);

  const rows = result.rows as Array<Record<string, unknown>>;

  return {
    candidates: rows.map((row) => ({
      reportId: Number(row["report_id"]),
      reportRevision: Number(row["report_revision"]),
      projectId: Number(row["project_id"]),
      reportUpdatedAt: row["report_updated_at"] as Date,
      behindSince: (row["behind_since"] as Date | null) ?? null,
      dropboxPath: (row["dropbox_path"] as string | null) ?? null,
      projectName: String(row["project_name"]),
      permanentFailures: Number(row["permanent_failures"]),
      transientFailures: Number(row["transient_failures"]),
    })),
    // Every row carries the same value; with no rows there is nothing to time.
    now: (rows[0]?.["db_now"] as Date | undefined) ?? new Date(),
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
async function claim(reportId: number, leaseSeconds: number): Promise<boolean> {
  const result = await db.execute(sql`
    UPDATE report_dropbox_syncs
       SET retry_after = ${DB_NOW_NAIVE} + make_interval(secs => ${leaseSeconds}),
           updated_at  = ${DB_NOW_NAIVE}
     WHERE report_id = ${reportId}
       AND coalesce(retry_after, '-infinity'::timestamp) < ${DB_NOW_NAIVE}
    RETURNING report_id
  `);
  return (result.rowCount ?? 0) > 0;
}

/**
 * Which revision the file currently on disk was rendered from.
 *
 * Read AFTER `ensureFreshPdf` returns, never from the candidate row, because the
 * render is the thing that would have moved it. This is the value that gets
 * recorded as `synced_revision`, and reading it separately is what makes the
 * difference between "the file we uploaded" and "what the report said when we
 * picked it up" visible instead of assumed.
 *
 * Null means no render has ever completed for this report.
 */
async function readPdfRevision(reportId: number): Promise<number | null> {
  const result = await db.execute(sql`
    SELECT pdf_revision FROM reports WHERE id = ${reportId}
  `);
  const row = (result.rows as Array<Record<string, unknown>>)[0];
  if (!row) return null;
  const value = row["pdf_revision"];
  return value === null || value === undefined ? null : Number(value);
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
 * marking statement, so it is delivered again at most 10 minutes later. That is
 * what "syncs at least every ten minutes while under continuous edit" means, and
 * it is a success criterion of this card rather than a compromise. The window
 * where the row is behind with a null anchor closes inside one tick, because
 * `markReportsBehind` runs before `listCandidates` on every pass.
 */
async function recordSuccess(
  reportId: number,
  syncedRevision: number,
): Promise<void> {
  await db
    .update(reportDropboxSyncsTable)
    .set({
      syncedRevision,
      syncedAt: new Date(),
      behindSince: null,
      retryAfter: null,
      permanentFailures: 0,
      transientFailures: 0,
      lastError: null,
      updatedAt: new Date(),
    })
    .where(eq(reportDropboxSyncsTable.reportId, reportId));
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
  retryAfter: Date,
): Promise<void> {
  await db
    .update(reportDropboxSyncsTable)
    .set({
      transientFailures: sql`${reportDropboxSyncsTable.transientFailures} + 1`,
      retryAfter,
      lastError: message,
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
async function release(
  reportId: number,
  retryAfter: Date | null,
): Promise<void> {
  await db
    .update(reportDropboxSyncsTable)
    .set({ retryAfter, updatedAt: new Date() })
    .where(eq(reportDropboxSyncsTable.reportId, reportId));
}

/**
 * Undo a give-up, because a person asked for this report to be sent again.
 *
 * The ONLY writer here that is not the sweeper, and it is deliberately the
 * smallest write that unblocks one. Card 86bb8k2f8 exists because a report that
 * exhausted its attempts could previously be revived only by hand in psql.
 *
 * CLEARS COUNTERS AND THE CLOCK, AND NOTHING ELSE. In particular it does not
 * touch `behind_since`, and that restraint is the point: that column is the
 * anti-starvation anchor, it has exactly one writer in `markReportsBehind`, and
 * three designs died before it worked. Re-anchoring it here would push the
 * deadline forward by the very event that is asking for the push, which is the
 * same bug wearing a person's name. A report a PM can push is behind already,
 * so the anchor it needs is set; if it somehow is not, the next tick sets it.
 *
 * `retry_after` to null rather than to now, because the column is also the
 * lease. Writing a time would be indistinguishable from claiming the row.
 *
 * No `ON CONFLICT`: a report in a state that can be pushed necessarily has a
 * row, so an upsert here would invent one for a report the sweeper has never
 * looked at and quietly make it a candidate. Updating nothing is the correct
 * outcome for a row that is not there.
 */
async function clearGiveUpState(reportId: number): Promise<void> {
  await db
    .update(reportDropboxSyncsTable)
    .set({
      permanentFailures: 0,
      transientFailures: 0,
      retryAfter: null,
      updatedAt: new Date(),
    })
    .where(eq(reportDropboxSyncsTable.reportId, reportId));
}

export const dropboxSyncStore: DropboxSyncStore = {
  markReportsBehind,
  listCandidates,
  claim,
  readPdfRevision,
  recordDropboxPath,
  recordSuccess,
  recordPermanentFailure,
  deadLetter,
  recordTransientFailure,
  release,
  clearGiveUpState,
};
