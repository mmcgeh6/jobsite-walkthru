import { sql } from "drizzle-orm";
import {
  pgTable,
  serial,
  text,
  integer,
  timestamp,
  index,
  check,
  unique,
} from "drizzle-orm/pg-core";
import { usersTable } from "./users";
import { projectsTable } from "./projects";
import { reportsTable } from "./reports";
import { DB_NOW_NAIVE } from "./sql-time";

/**
 * The check that says a row recorded as failed holds no report.
 *
 * Exported because the name is not decoration: the runner recognises this
 * violation by name to land it correctly, and the SQL gate asserts by name
 * because this table has two foreign keys and four NOT NULLs that can raise
 * from a careless fixture. A literal in three places is a literal that drifts
 * in two of them, and the drift is silent, because a recogniser matching a name
 * nothing raises simply never fires.
 *
 * The migration spells the name out rather than importing it. That is
 * deliberate: a migration is a record of what was applied, and a committed
 * statement that changed meaning because a constant moved would not be one.
 */
export const REPORT_JOB_FAILED_HOLDS_NO_REPORT =
  "report_jobs_failed_holds_no_report";

/**
 * One upload waiting to become a report.
 *
 * This table exists because there is nothing else to poll. A `reports` row is
 * only INSERTed at the very end of the pipeline, after Gemini and ffmpeg have
 * both finished, and `summary` / `overall_status` / `action_items_for_gc` are
 * all NOT NULL there. Creating a placeholder report up front would mean
 * loosening the table the general contractor's deliverable is built from, so
 * the in-progress state lives here instead and the two never mix.
 */
export const reportJobsTable = pgTable(
  "report_jobs",
  {
    id: serial("id").primaryKey(),

    // queued -> running -> queued | succeeded | failed. The return to `queued`
    // is a RE-RUN of this job, written by the reclaim when a run stops saying
    // it is there (see `heartbeat_at`) and by the runner when Gemini's poll
    // passes its deadline, and it is bounded by `attempts` below. Terminal
    // states are still final: nothing reopens a succeeded or failed row, so the
    // history of what was attempted stays readable.
    status: text("status").notNull().default("queued"),

    // Which part of the pipeline is running, for the progress text the PM sees.
    // Purely cosmetic: nothing branches on it, so a new stage can be added
    // without touching the state machine.
    stage: text("stage"),

    // How many times this job has been started. Incremented at CLAIM time, so
    // the value on a running row already counts the run in progress.
    //
    // It bounds how many runs a job gets. It no longer orders them: see
    // `not_before` below for what took that over and why.
    //
    // TWO things spend it, and they share one cap. The reclaim requeues a job
    // whose run stopped reporting in, and the runner requeues one whose run
    // ended at a bound rather than at its work. So every run a deploy
    // interrupts is one fewer retry for a deadline, and a job that spends the
    // whole budget on deadlines has nothing left for a restart. Written without
    // a literal count on purpose: the arithmetic version of this sentence was
    // written against a cap of 2 and went silently false the day it moved.
    // That coupling is accepted
    // rather than split into a second column, because the cap answers one
    // question either way: how many times is this video allowed to occupy a
    // queue that runs one job at a time.
    //
    // The cap this feeds is not a formality. There is one instance, so a video
    // that kills the process (exhausting memory on the 2GB plan is the obvious
    // way) would otherwise be restarted on every single boot and turn one bad
    // upload into a production crash loop.
    attempts: integer("attempts").notNull().default(0),

    // Exactly one of these two carries the project, mirroring the API contract
    // for /generate. Resolution stays inside the report transaction rather than
    // happening at enqueue time, so a job that never succeeds cannot leave an
    // orphan project behind that a PM would be unable to tell from a real one.
    //
    // restrict, consistent with reports.project_id: deleting a project out from
    // under a queued job should fail loudly, not silently strand the job.
    projectId: integer("project_id").references(() => projectsTable.id, {
      onDelete: "restrict",
    }),
    newProjectName: text("new_project_name"),

    // Absolute path to the uploaded video on the mounted disk. NOT in the OS
    // temp directory: the job outlives its request, and on Render those are
    // different filesystems and different lifetimes.
    //
    // Deleted on SUCCESS. This used to say "when the job reaches a terminal
    // state", which stopped being true when a failed walkthrough started being
    // kept so a project manager can retry it. What bounds a failed one now is a
    // byte budget rather than the row's status; two rows never name the same
    // path, because a retry links the file under a new name and the route
    // unlinks the old one after it commits.
    videoPath: text("video_path").notNull(),
    // Load-bearing, not cosmetic: since the upload gates accept a walkthrough
    // whose phone attached no type label, this column's extension decides the
    // MIME type declared to Gemini for those files. Truncating or normalizing it
    // would silently change analysis. It is no longer sent to Gemini as the
    // file's display name; `gemini.ts` has why that stopped.
    originalFilename: text("original_filename").notNull(),
    // Whatever the client sent, which since that same change can be
    // application/octet-stream rather than a video/ type. Every reader was
    // checked and none assumes the prefix. No CHECK constraint, deliberately:
    // the label is a client-supplied header and was never trustworthy.
    mimeType: text("mime_type").notNull(),

    // The report this job produced. cascade so deleting a report does not
    // leave a job row pointing at nothing.
    //
    // WRITTEN BEFORE THE JOB IS TERMINAL, not at success, and the difference is
    // the whole reason the check at the bottom of this table is an implication.
    // `runReportPipeline` stamps it inside the report's own transaction while
    // the row is still `running`, so either the report exists and the job
    // points at it or neither happened. Every successful report therefore
    // passes through `running` WITH a report before anything promotes it.
    //
    // What it may NEVER be paired with is `failed`: see
    // `report_jobs_failed_holds_no_report` below.
    reportId: integer("report_id").references(() => reportsTable.id, {
      onDelete: "cascade",
    }),

    // Shown to the PM, so it must be a sentence they can act on rather than an
    // exception message. The runner is responsible for that translation; raw
    // internals never reach this column.
    error: text("error"),

    // What makes a resend safe: the client mints one of these per walkthrough
    // submission, and `report_jobs_owner_idempotency_key` below turns a repeat
    // into a conflict instead of a second report.
    //
    // NULLABLE, AND THAT IS THE COMPATIBILITY STORY. Postgres treats NULLs as
    // distinct, so every row written before this column existed, and every
    // request from a client that sends no key, is exempt from the constraint
    // with no predicate on the index and no backfill.
    //
    // NOTHING COPIES IT FORWARD, deliberately. `POST /jobs/:id/retry` inserts a
    // replacement row and enumerates its columns; this one is not among them,
    // so a retry starts with no key. That is correct, a deliberate retry is a
    // new submission rather than a replay, and it is also load-bearing: a
    // future refactor that copies every column from the old row would make the
    // replacement collide with the row it replaces and every retry would fail
    // on the unique index.
    //
    // The character class the route enforces is not repeated as a CHECK. The
    // value is client-supplied and the contract bounds it; a constraint here
    // would refuse it only after the whole upload had already been received.
    idempotencyKey: text("idempotency_key"),

    // Nullable for the same reason as reports.created_by: a job generated by
    // the old image during a deploy window may have no session, and deleting a
    // user must not destroy their in-flight work.
    createdBy: integer("created_by").references(() => usersTable.id, {
      onDelete: "set null",
    }),

    // The earliest this job may be STARTED again, or null for one that has
    // never had a run taken away from it. Only meaningful on a `queued` row:
    // the claim reads it, nothing else does, and whichever path requeues the
    // job overwrites it.
    //
    // It replaces an ordering rule rather than joining one. The claim used to
    // sort by `attempts` first so a requeued job went behind every fresh
    // upload, because without that it was by construction the oldest queued
    // row and the drain loop re-claimed it on the very next pass, for ever.
    // That worked, and it made the retry's wait depend on how much OTHER work
    // arrived: under a steady stream of uploads a retried report waited for
    // the queue to drain, and its video sat on the 10GB disk for that whole
    // time. A time this row may not be started before answers the same
    // question with a bound the queue cannot move, so the ordering went back
    // to oldest-first and there is one rule instead of two that can disagree.
    //
    // WRITTEN AND COMPARED AS A JAVASCRIPT DATE, never `now()`, and that is
    // the opposite of the rule the Dropbox sweeper's `retry_after` follows.
    // Both are right, because what has to be consistent is a single COLUMN's
    // idea of what time it is. These are naive `timestamp` columns, so a JS
    // Date arrives as UTC while `now()` is read in the session timezone, and
    // the client is in Houston. Every write of THIS column and every
    // comparison against it comes from the same process clock through the same
    // drizzle mapper, so no database clock enters the question.
    //
    // The columns below are NOT the same story, and an earlier version of this
    // note claimed they were. `created_at` and `updated_at` both take their
    // default from `DB_NOW_NAIVE`, which is the database clock cast to UTC,
    // and the only INSERT supplies neither, so `created_at` is written by
    // Postgres and never by JS, and `updated_at` is written by Postgres once
    // and by JS afterwards. Those two agree because the JS side sends
    // `toISOString()`, which is the same UTC-naive convention arrived at from
    // the other side; a bare `now()` is what would break it, and nothing may
    // write one. Nothing compares either to THIS column. The
    // claim query orders by `created_at` while gating on `not_before`, which
    // is two clocks in one statement doing two unrelated jobs; keep it that
    // way rather than letting a comparison grow between them.
    notBefore: timestamp("not_before"),

    // When the process running this job last said it was still there.
    //
    // WRITTEN ONLY WHILE A RUN IS IN FLIGHT, on a timer, by the process that
    // claimed the row, and never by anything else. That is the whole meaning
    // of the column and it is narrower than "when did this row last change":
    // a fresh value says a process is INSIDE `runJob` for this row right now,
    // and a stale one says nobody is. `updated_at` cannot answer that, which
    // is why this is a second column rather than a reuse. `updated_at` moves
    // at a claim and at a stage change and then stops, so a row that has been
    // abandoned and a row that is three minutes into a Gemini analysis look
    // identical through it.
    //
    // A NULL LEANS RECLAIMABLE, which is the opposite polarity to `not_before`
    // above, and the two nulls are worth telling apart because they arrive the
    // same way. A row reaches this column with a null when no run has been
    // claimed under this protocol: a row still `queued`, or one left `running`
    // by an image that predates the column. Treating a null as FRESH would
    // restore exactly the stuck row this exists to reclaim.
    //
    // It only leans, though: the reclaim requires a null AND an `updated_at`
    // older than the same cutoff. That second half exists because "predates
    // the column" includes rows the OLD image claims during a deploy window,
    // which it is actively running. `reclaimableRunning` in `job-runner.ts`
    // carries the argument; the short version is that `updated_at` is the only
    // signal an image with no knowledge of this column still leaves behind.
    // That is the ONE comparison against `updated_at` in this table, and it
    // governs only rows this column cannot speak for.
    //
    // WRITTEN AND COMPARED AS A JAVASCRIPT DATE, never `now()`, for the same
    // reason as `not_before`: this is a naive `timestamp`, a JS Date arrives
    // as UTC through drizzle's mapper, `now()` is read in the session
    // timezone, and the client is in Houston. The one exception is the
    // migration's backfill, which spells the cast out.
    heartbeatAt: timestamp("heartbeat_at"),

    // When the project manager cleared this failure off their home page.
    //
    // A SOFT DELETE, AND THE ONLY REASON IT EXISTS IS THE WALKTHROUGH FILE.
    // This row is the only thing in the product that names `video_path`, and
    // `failed-video-retention.ts` reads `failed` rows to decide which
    // walkthroughs to keep; `sweepOrphanedVideos` then unlinks every file that
    // keep set does not name, one hour after its mtime. So removing the row
    // does not merely hide a panel, it hands the file to the sweep. A refusal
    // is held for `REFUSED_WALKTHROUGH_HOLD_MS` because a refusal can be wrong,
    // and dismissing one used to cut that seven day hold to one hour.
    //
    // NULLABLE AND NEVER BACKFILLED. Every row written before this column
    // existed was either never dismissed or was dismissed by being deleted, and
    // in both cases null is the truth.
    //
    // It is written as a JavaScript Date or through `DB_NOW_NAIVE`, never a
    // bare `now()`, for the same reason as `heartbeat_at` above: this is a
    // naive column read back as UTC, and `now()` is a `timestamptz` converted
    // through the session zone.
    dismissedAt: timestamp("dismissed_at"),

    createdAt: timestamp("created_at").default(DB_NOW_NAIVE).notNull(),
    updatedAt: timestamp("updated_at").default(DB_NOW_NAIVE).notNull(),
  },
  (table) => [
    // The runner picks the oldest queued job that is not held back by
    // `not_before`, and the reclaim takes the running rows whose heartbeat has
    // lapsed. Both filter on status FIRST and then on a nullable timestamp,
    // which is why this index is on status alone:
    // at this product's volume the queue is empty most of the time, so the
    // rows this narrows to are a handful and sorting them is free.
    index("report_jobs_status_idx").on(table.status),
    // The home page asks for this PM's active and recently failed jobs.
    index("report_jobs_created_by_idx").on(table.createdBy),
    // One job per (owner, key). This IS the fence: an upload whose answer was
    // lost can be resent, and the repeat conflicts here rather than queueing a
    // second report to the general contractor.
    //
    // SCOPED TO THE OWNER, and that is a security property rather than a
    // generalisation. An unscoped key would let one project manager's key name
    // another's job, and the route answers 202 with that job's id, so the
    // caller would be handed an id they do not own. There is no tenant to scope
    // to instead; when one exists, this constraint moves with it.
    //
    // The name is load-bearing the same way the check below is: the route's
    // conflict target is inferred from these two columns, and the real-engine
    // check asserts the constraint by name, because a fence that quietly stopped
    // existing would leave every test that runs against the recording fake
    // green.
    unique("report_jobs_owner_idempotency_key").on(
      table.createdBy,
      table.idempotencyKey,
    ),
    // A row recorded as failed holds no report.
    //
    // Such a row says a walkthrough failed while pointing at the report it
    // actually produced, so the project manager is told to film and upload
    // again for a report that already exists. Two writers refuse it today, the
    // terminal write and the reclaim, and both do it the same way, with
    // `report_id IS NULL` in the WHERE. That made it a convention two
    // statements happen to share rather than a rule the table keeps, and the
    // third writer is the one nobody has written yet.
    //
    // AN IMPLICATION, AND NOT THE BICONDITIONAL the rotation pair above uses,
    // which is the shape a reader coming from that pair will reach for. The
    // two are not interchangeable here: `(status = 'failed') = (report_id IS
    // NULL)` would forbid every queued and running row, and above all it would
    // forbid `running` WITH a report, which is a real and deliberate state.
    // `runReportPipeline` stamps `report_id` onto the still-running row inside
    // the report's own transaction, so that pair exists on the happy path of
    // every successful report between the commit and the promotion. The
    // biconditional would not refuse a bad row, it would refuse all of them.
    //
    // `status` is NOT NULL, so there is no three-valued hole on the left; a
    // null `report_id` yields true on the right, which is the case this admits.
    //
    // WHAT HAPPENS WHEN IT FIRES, because a constraint whose landing is worse
    // than the row it forbids is not worth adding. A violation raises 23514
    // rather than matching nothing, so it does NOT arrive where a WHERE miss
    // arrives, and the difference matters: the retry wrapper would spend three
    // attempts on a deterministic refusal and then throw into the finalize
    // catch, which leaves the row `running`. A running row is a kill switch,
    // it holds off both disk reclaimers, keeps its own video on a 10GB disk,
    // blocks the jobsite from being deleted, and cannot be dismissed by the PM.
    // So `writeTerminalState` recognises this constraint by name and routes it
    // into the promotion arm, which is the same landing the WHERE miss already
    // has. The two are the same fact: a report is committed.
    //
    // The name is load-bearing. An unnamed check becomes `report_jobs_check`,
    // which is unstable across additions, and both the code that recognises the
    // violation and the gate that executes it match on the name rather than on
    // "a write failed": this table has two foreign keys and four NOT NULLs that
    // can raise from a careless fixture.
    check(
      REPORT_JOB_FAILED_HOLDS_NO_REPORT,
      sql`${table.status} <> 'failed' OR ${table.reportId} IS NULL`,
    ),
  ],
);

export type ReportJob = typeof reportJobsTable.$inferSelect;

/** The only statuses the runner will write. */
export const REPORT_JOB_STATUSES = [
  "queued",
  "running",
  "succeeded",
  "failed",
] as const;
export type ReportJobStatus = (typeof REPORT_JOB_STATUSES)[number];

/**
 * Progress labels. Ordered as the pipeline runs them, which is the order the UI
 * shows them in.
 */
export const REPORT_JOB_STAGES = [
  "analyzing",
  "extracting",
  "rendering",
] as const;
export type ReportJobStage = (typeof REPORT_JOB_STAGES)[number];

/**
 * How many times one video may be STARTED before it is failed for good, counting
 * every reason a run can end early: a restart that interrupted it, an analysis
 * poll that passed its deadline, a statement the database aborted, and anything
 * else the runner could not name. See the note on `attempts`.
 *
 * WHY IT IS NOT TWO ANY MORE. Two starts spaced by one flat minute gave the
 * whole budget a span of about ninety seconds, so a report that ran into a
 * database slow enough to trip the pool's 30 second bound spent both attempts
 * inside the same incident and went `failed` having never had a try outside it.
 * The budget has to outlive the kind of trouble it exists to absorb.
 *
 * Four is not a free number. It is bounded from the other side by the case the
 * reclaim's requeue argues about: a video large enough to exhaust the instance
 * gets one process death per attempt, so this is also the count of crashes such
 * a video can cause. That objection is what `retryDelayMs` answers rather than
 * this constant. The waits between those starts are 60s, 120s and 240s now
 * instead of a flat minute, so each extra boot is bought at a wider spacing and
 * lets MORE healthy work through than the minute the old bound relied on.
 *
 * The two costs to state plainly, because both are paid by someone, and be
 * careful to put them on the same clock. The WAITS between attempts now total
 * about seven minutes rather than one. That is not the time to failure: each
 * start can also burn `ANALYSIS_TIMEOUT_MS`, ten minutes, before it gives up,
 * so a report failing on the deadline path every time takes roughly forty
 * seven minutes to say so where it used to take about twenty one. And it can
 * spend four analyses doing it rather than two, each of them billed even when
 * the run stops waiting for it.
 *
 * The queue cost is the runs, not the waits. A waiting row is not claimable, so
 * it releases the single worker and unrelated uploads go ahead of it; the runs
 * do not, so one doomed report can occupy that worker for up to forty minutes
 * rather than twenty.
 *
 * TWO CONSEQUENCES OF A LONGER BUDGET THAT ARE NOT ABOUT THE QUEUE, both found
 * by review rather than by a failure, and neither addressed here.
 *
 * The disk reclaimers read "is anything generating" as a row in `queued` OR
 * `running`, and a row held back by `not_before` is `queued`. So a retrying job
 * now holds both sweeps off for the whole budget rather than for half of it.
 * The bad shape is specific and worth naming: a run that failed BECAUSE the
 * disk was full is now retried up to four times, and every one of those retries
 * keeps alive the row that stops the sweep which would free the disk. A skipped
 * orphan pass costs six hours.
 *
 * And a ROLLBACK narrows this cap while `attempts` stays in the row. The claim
 * does not check the cap, so an image running the old value will claim a row
 * queued at 2 or 3, and the first failure is terminal there. That discards the
 * walkthrough unless the failure has a name. The moment someone is most likely
 * to press rollback is a database incident, which is the moment this budget
 * exists for, so treat a rollback across a cap change as something that can end
 * in-flight retries early rather than as a neutral undo.
 *
 * One more thing a project manager can actually see: deleting a project is
 * refused while any of its jobs is `queued` or `running`, so a jobsite stays
 * undeletable for the whole budget rather than half of it.
 *
 * Nobody is watching a progress bar for either number. What the project
 * manager sees is a report that eventually arrives instead of one that failed
 * during a database blip, and the panel already renders a requeued row as
 * waiting to start rather than pretending to work.
 */
export const MAX_REPORT_JOB_ATTEMPTS = 4;

/**
 * Whether a job that has just finished a run may have another.
 *
 * One predicate because the boundary is now read in two places that must stay
 * exact complements: the runner, when a Gemini poll passes its deadline, and
 * the reclaim, when a run stopped reporting in. Written as two
 * opposing comparisons they drift, and the drift is silent in one direction
 * (a job gets a run it should not) and permanent in the other.
 */
export const canRetryJob = (attempts: number): boolean =>
  attempts < MAX_REPORT_JOB_ATTEMPTS;
