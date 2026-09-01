import { pgTable, integer, text, timestamp, index } from "drizzle-orm/pg-core";
import { reportsTable } from "./reports";
import { DB_NOW_NAIVE } from "./sql-time";

/**
 * What has already been pushed to TME's Dropbox, and what went wrong last time.
 *
 * NOT an outbox, and the distinction is the whole design. Nothing in the request
 * path writes here. `routes/reports.ts` and `report-pipeline.ts` are untouched by
 * this feature, so a PM saving an edit cannot fail because of Dropbox, and there
 * is no enqueue that can be lost.
 *
 * Intent lives in `reports` instead: a report is behind exactly when
 * `synced_revision` differs from `reports.revision`. The sweeper derives its own
 * work from that comparison on every tick, so a row here records only what the
 * sweeper has already done or already tried. Losing a row costs one re-upload,
 * not a report that silently never reaches the client.
 *
 * Every column has exactly one job. An earlier design had a single `attempts`
 * that was claim token, backoff counter and failure cap at once, and those three
 * have incompatible reset policies: claiming has to increment it, success has to
 * clear it, and the cap needs it to survive. It cannot be all three, and the
 * version that tried shipped a cap one network blip could disable.
 */
export const reportDropboxSyncsTable = pgTable(
  "report_dropbox_syncs",
  {
    // Also the primary key: one report has one sync state. `serial` would allow
    // two rows racing to describe the same report, and then "is this report
    // behind" stops having a single answer.
    //
    // `cascade` never fires today, because there is no report-deletion route in
    // the spec or the router (`dismissReportJob` removes a job row, not a
    // report). Whoever adds one should know it destroys the only record of what
    // was pushed, leaving the file in the client's Dropbox with nothing here
    // pointing at it.
    reportId: integer("report_id")
      .primaryKey()
      .references(() => reportsTable.id, { onDelete: "cascade" }),

    // The revision of the file that is in Dropbox right now.
    //
    // NULL until the first successful upload, and it has to be: the sweeper
    // creates this row when it first notices a report is behind, which is before
    // any upload exists to describe. An earlier design declared this NOT NULL
    // and was simply unsatisfiable.
    //
    // Written from the `pdf_revision` that was actually on disk when the bytes
    // were read, never from a fresh read of `reports.revision`. An edit landing
    // mid-upload must leave this row behind rather than be recorded as
    // delivered.
    syncedRevision: integer("synced_revision"),
    syncedAt: timestamp("synced_at"),

    // Which build of the renderer drew the file that is in Dropbox right now.
    //
    // `synced_revision` answers "what did the report SAY when we uploaded it".
    // This answers "what DREW the thing we uploaded", and the two are
    // independent: `reports.pdf_layout_version` moves on a renderer change with
    // the revision standing still, which is the whole reason that column exists.
    // Without this one the sweeper's only test is the content test, so a
    // renderer improvement reaches the app and the download route and NEVER
    // reaches the general contractor. Measured on 2026-08-25: report 25 was
    // delivered drawn by the previous renderer and `synced_revision = revision`,
    // so nothing in the system would ever have corrected it.
    //
    // Written from the same post-render read that supplies `synced_revision`,
    // never from this process's own `PDF_LAYOUT_VERSION`. THAT DISTINCTION IS
    // THE COLUMN'S WHOLE VALUE. Recording the running build would make the row
    // say the client holds a rendering that was never sent to them, which is
    // the same lie in the opposite direction from the bug above. What is
    // recorded is what was uploaded.
    //
    // NULL means the renderer that drew the delivered file is unknown: no
    // upload yet, or an upload that predates this column. Both are read as
    // "not in sync" by the eligibility clause, which is correct, and costs one
    // redundant overwrite per already-delivered report on the deploy that adds
    // it. There were two.
    syncedLayoutVersion: text("synced_layout_version"),

    // Which jobsite name is printed on the file that is in Dropbox right now.
    //
    // The third axis a delivered document can go stale along, and the only one
    // that moves without anything on the report row moving with it. Renaming a
    // jobsite corrects the app and the download and reaches Dropbox through
    // nothing else: `routes/projects.ts` deliberately does not bump
    // `reports.revision`, because that value is the optimistic-locking token an
    // open editor is holding, and `reports.pdf_project_name` only moves when a
    // render actually redraws the file. So without this column the general
    // contractor keeps a cover page naming a jobsite that no longer exists, with
    // a revision line matching the app exactly.
    //
    // The eligibility clause compares this against `projects.name`, the LIVE
    // name, not against `reports.pdf_project_name`. Comparing against the stored
    // name would ask whether the file we hold matches the file they hold, and
    // after a rename those two agree: both are wrong. See `reportIsBehind` in
    // `dropbox-sync-sql.ts` for why that comparison is safe against the
    // two-build deploy window that killed the renderer clause, and why this one
    // needs a `projects` join in every statement that asks.
    //
    // Written from the same post-render read that supplies the other two, never
    // from the candidate row's `project_name`. The distinction is the same one
    // `synced_layout_version` documents above: what is recorded is what was
    // UPLOADED. Recording the live name after uploading a stale file would say
    // the client holds a document they were never sent, and would then suppress
    // the correction for ever.
    //
    // NULL means unknown: no upload yet, or an upload that predates this column.
    // Read as "not in sync", which costs one redundant overwrite per
    // already-delivered report on the deploy that adds it.
    syncedProjectName: text("synced_project_name"),

    // WHEN A WRITER THAT KNEW THE COLUMN ABOVE IT LAST WROTE IT. One per
    // described column, and the names are the best available compromise: they
    // read as "when the value was synced" and they mean "when a writer that
    // KNEW THIS COLUMN EXISTS last set it".
    //
    // THE HOLE THEY CLOSE. The two columns above are written by `recordSuccess`
    // and by nothing else. A build that PREDATES one of them does not name it in
    // its UPDATE, so its delivery moves `synced_at` and leaves the column
    // holding the PREVIOUS delivery's answer. The row then states which renderer
    // drew, and which jobsite name is printed on, a file that is no longer the
    // one in the client's folder. `synced_layout_version` has carried this since
    // 0017 and `synced_project_name` since 0018; both headers name it and defer
    // it, and this is the deferred fix.
    //
    // A description is trustworthy exactly when its stamp matches `synced_at`,
    // because `recordSuccess` writes the value, the stamp and `synced_at` in one
    // statement from ONE bound `Date`. An older build moves `synced_at` and not
    // the stamp, so the two disagree and the description reads as unknown, which
    // the eligibility clause already handles: the report is re-delivered once and
    // then settles.
    //
    // ONE STAMP PER COLUMN, not one shared between them, and a shared one was
    // written and reversed. A single stamp LAUNDERS the next column added on this
    // pattern: the build that adds it writes `synced_at` and the shared stamp
    // together, so the row reads VOUCHED while the new column sits stale. With no
    // stamp at all that column would read as unknown and heal. The shared version
    // does not merely fail to protect a future column, it converts an unvouched
    // value into a vouched one.
    //
    // "VOUCHED" MEANS WRITTEN BY A KNOWING WRITER. It does NOT mean KNOWN.
    // `recordSuccess` legitimately stamps over a NULL description, when the
    // render that produced the delivered bytes predates the column, and that row
    // is vouched with an unknown description. The distinction matters because the
    // names suggest otherwise.
    //
    // A REPAIR RUN BY HAND MUST NULL THE STAMP IT INVALIDATES. Nothing can
    // enforce this: an `UPDATE ... SET synced_layout_version = '...'` leaves the
    // stamp matching `synced_at`, so the changed value stays vouched even though
    // no delivery wrote it. Application writers are held by a source rule in
    // `dropbox-sync-store-sql-shape.test.ts`; SQL typed at a prompt is held by
    // this paragraph.
    //
    // NOT EXTENDED TO `declined_layout_version`, which has the identical hole and
    // a worse consequence, because its WRITER SET IS DIFFERENT.
    // `recordRendererDecline` writes it without a delivery, so it never moves
    // `synced_at`; under this rule a row whose last delivery was unvouched would
    // be re-offered, decline, keep its unvouched stamp, and be re-offered again
    // on the next tick, for ever. It needs a second mechanism, and it has its own
    // card.
    syncedLayoutVersionAt: timestamp("synced_layout_version_at"),
    syncedProjectNameAt: timestamp("synced_project_name_at"),

    // The first tick that observed this report behind. Cleared by whatever ENDS
    // that behind-life, which is a delivery or a sweep that found nothing worth
    // delivering. It used to say "cleared on success", and that was accurate
    // until the second terminal outcome existed: an anchor surviving one of
    // them is read by the ceiling rule on the report's NEXT life and fires it
    // instantly, which skips the quiet period and pushes a half-edited document
    // to the general contractor.
    //
    // THIS COLUMN IS THE ANTI-STARVATION CEILING, and three designs died before
    // it existed. A PM correcting a report more often than the quiet period
    // keeps pushing `reports.updated_at` forward, so "has the PM stopped typing"
    // is never true and the report never syncs, silently, for as long as they
    // keep working. Those are exactly the reports a general contractor most
    // needs.
    //
    // The anchor MUST be the moment the report went behind. Anchoring on
    // anything the edit itself moves (`updated_at`) or on the last success
    // (`synced_at`, which measures time spent correctly in sync) is the same bug
    // wearing a different column name: a deadline reset by the event it is
    // timing.
    behindSince: timestamp("behind_since"),

    // Where in Dropbox this report's PDF lives, computed once and then never
    // again. Written when it is COMPUTED, not when an upload succeeds: a failure
    // between creating the folder and recording the path would otherwise
    // recompute on the next attempt from a project name that may have changed in
    // between.
    //
    // Freezing it is what stops a PM correcting `walkthrough_date` from writing
    // a SECOND PDF and leaving the first, which would put two files for one
    // report in the client's folder with nothing saying which is current. Same
    // pattern as `regenerate()` in `ensure-fresh-pdf.ts`, which keeps writing to
    // the path already recorded, and for the same reason. Named by function
    // rather than by line: an earlier draft cited `ensure-fresh-pdf.ts:146`, and
    // the same pull request that wrote it added 31 lines above the target, so
    // the citation ended up pointing at a path-traversal assertion instead.
    //
    // STORED RELATIVE to the configured root folder, not absolute. The root is a
    // config value because it names a folder inside the client's own account,
    // and it is the setting most likely to be corrected after the first real
    // run; freezing it here would leave every already-synced report uploading
    // into the old root while new ones went to the new one.
    //
    // It used to add that the namespace answer would arrive as a change to this
    // same value. It did not: spike 86bb8k2c4 was settled against the real
    // account on 2026-08-11 and the two roots of a team account are not
    // reachable by any path string, so that half is a header set in
    // `dropbox-client.ts` rather than anything stored here.
    //
    // The known cost: a jobsite renamed after its first report keeps pushing old
    // reports into the old folder while new ones go to the new one. One jobsite,
    // two folders, permanently, and invisible from inside the app. That is the
    // price of never recomputing, and it is the better trade, because a
    // duplicate of the same report is worse than a split folder. This column
    // being recorded is what makes the divergence detectable later.
    dropboxPath: text("dropbox_path"),

    // Earliest moment the sweeper may try this report again. ONE meaning, three
    // writers: a short lease while a sync is in flight, a backoff curve after a
    // transient failure, and NULL after a success.
    //
    // The lease is also the exclusion. Setting it inside the claiming UPDATE is
    // what stops a second worker selecting the same row, and it needs no lock
    // held across a pdfkit render and an HTTP upload. A process killed
    // mid-upload leaves nothing to reconcile: the lease expires and the row
    // comes back on a later tick.
    retryAfter: timestamp("retry_after"),

    // Counts ONLY faults that are properties of this report. Today that is one
    // thing, a file over the size ceiling. Never a 401, a 429, a 5xx or a
    // connection reset.
    //
    // It used to name "a path Dropbox rejected" as well, which the uploader
    // deliberately does not count here: a rejected path accuses the configured
    // root at least as much as the report, and the report's half is sanitised
    // before it is built. See classifyDropboxFailure.
    //
    // That split is not fastidiousness. A Dropbox outage or a wrong path-root
    // would not dead-letter one report, it would dead-letter the entire
    // population, one per tick, silently, with no success available anywhere to
    // reset anything. Recovery would then be a table-wide SQL update.
    //
    // Nothing resets this on a new edit, which is safe precisely because of that
    // split: a per-report fault is still a fault after an edit, and the failures
    // a PM could edit their way out of never reach this counter.
    permanentFailures: integer("permanent_failures").notNull().default(0),

    // Drives the backoff curve, and nothing else. Counts 401s, 429s, 5xx and
    // connection resets. Reset to 0 on any success.
    //
    // Separate from `permanent_failures` because the two answer different
    // questions and share no reset policy. This one asks "how hard is Dropbox
    // failing right now", so a success has to clear it or the curve never
    // recovers. That one asks "is this particular report unpushable", so a
    // success must NOT clear it, and it caps.
    //
    // Folding both into one counter is the same mistake, one layer down, that
    // the design already made and undid with `attempts`. Without this column the
    // backoff has no exponent to raise, and a Dropbox outage means every behind
    // report retrying on every tick for as long as the outage lasts, which is
    // the traffic pattern most likely to make the outage ours.
    transientFailures: integer("transient_failures").notNull().default(0),

    // The renderer version the RUNNING BUILD offered this report a rebuild at,
    // and did not produce its own rendering: `regenerate` declined (a rebuild
    // that would lose a picture, a state it cannot vouch for) or the render
    // fell back to the stored file. Compared by the proactive clause in
    // `reportIsBehind` with IS DISTINCT FROM against the active renderer, so a
    // stamped report stops being re-offered every tick and is re-offered
    // EXACTLY ONCE by the next renderer version.
    //
    // This is the one column here that MAY be written from the process's own
    // `PDF_LAYOUT_VERSION`, and the difference from the `synced_*` rule two
    // columns up is the fact being recorded: those record what was UPLOADED,
    // this records what the running build DECLINED to draw. Recording the
    // stored file's version here instead would make the clause compare the
    // delivered digest against itself and never settle.
    //
    // Cleared by `recordSuccess` when the delivered bytes were drawn by the
    // recording process's own constant: a delivery of the build's own
    // rendering ends the life the stamp described, and leaving it standing is
    // what would suppress a rollback's re-delivery for ever. Set by the same
    // statement when the delivered bytes were drawn by something else, which
    // is the same decline arriving through the upload path.
    declinedLayoutVersion: text("declined_layout_version"),

    // Operator-facing, never shown to a PM. Card 86bb8k2f8 is what puts sync
    // state in front of a person; until it ships, this column and the logs are
    // the only way anyone learns a client deliverable stopped reaching the
    // client.
    lastError: text("last_error"),

    updatedAt: timestamp("updated_at").notNull().default(DB_NOW_NAIVE),
  },
  (table) => [
    // The claim is ORDER BY behind_since ASC, oldest-behind first. Indexed now
    // while the table is small rather than during the card that first notices,
    // following the precedent set on `reports`.
    index("report_dropbox_syncs_behind_since_idx").on(table.behindSince),
  ],
);

export type ReportDropboxSync = typeof reportDropboxSyncsTable.$inferSelect;

/**
 * How many per-report faults before the sweeper stops trying.
 *
 * Declared here rather than in the API package, the same way
 * `MAX_REPORT_JOB_ATTEMPTS` is, so the number lives next to the column it
 * governs.
 *
 * Reaching this is a dead letter, and until card 86bb8k2f8 ships there is no
 * button that revives one. It is a SQL update. That is the strongest argument
 * for treating that card as a dependency rather than a sibling.
 */
export const MAX_PERMANENT_SYNC_FAILURES = 5;

/**
 * How many consecutive transient failures before the product stops telling a
 * project manager that delivery is coming back on its own.
 *
 * Reads the OTHER counter, and it caps NOTHING. `permanent_failures` decides
 * whether the sweeper keeps trying; this decides only what the panel SAYS.
 * The distinction is the whole reason a threshold on this counter is safe:
 * `transient_failures` counts a Dropbox outage as readily as a per-report
 * fault, so anything that stopped delivery on it would dead-letter the entire
 * population one row per tick, which is the hazard the comment on
 * `permanent_failures` above exists to prevent. Because THIS ROW'S OWN next
 * success resets this counter, a state derived from it heals itself the moment
 * Dropbox answers for it, and no operator has to undo anything. Its own, and
 * not "any success anywhere": another report delivering runs the recovery
 * sweep, which clears deep WAITS and deliberately leaves this counter alone.
 *
 * WHY SIX, and it is derived rather than picked. The runner's backoff doubles
 * from one minute and ceilings at thirty, and it is passed the count from
 * BEFORE the failure being recorded, while the row stores the count after. So
 * a stored six is the first value whose OWN wait is the ceiling: the curve has
 * nothing left to double, which is exactly when "it will sort itself out"
 * stops being a fair thing to tell somebody.
 *
 * Said carefully, because an earlier version said "whose PRECEDING wait was
 * the ceiling", which is a different claim and a false one. The wait before
 * the sixth failure was sixteen minutes; the ceiling is the wait written WITH
 * the sixth and served after it. Five waits separate the first failure from
 * the sixth, so on that path six failures is thirty one minutes
 * (1 + 2 + 4 + 8 + 16).
 *
 * The number lives here rather than beside the curve because
 * `dropbox-sync-state.ts` is pure and importing the runner would drag the
 * database into it. `dropbox-sync-not-recovering.test.ts` calls the real curve
 * and pins BOTH sides of the boundary, so neither this constant nor the curve
 * can move without the other going red.
 *
 * THE ELAPSED TIME IS THE ORDINARY CASE, NOT AN INVARIANT, and three things
 * move it. A `Retry-After` header bypasses the curve entirely and is clamped
 * into `[BACKOFF_BASE_MS, BACKOFF_CEILING_MS]`, so under a rate limit
 * answering sixty seconds the count reaches six in FIVE minutes, and under one
 * clamped to the ceiling in two and a half hours. Five waits, not six, in both
 * cases: the sixth failure is the one that crosses. The recovery sweep
 * shortens it by clearing a deep wait once some other report succeeds, and the
 * per-tick attempt cap lengthens it under contention.
 *
 * Six consecutive failures is what this means. Thirty one minutes is only what
 * it usually costs.
 */
export const SYNC_FAILURES_BEFORE_NOT_RECOVERING = 6;
