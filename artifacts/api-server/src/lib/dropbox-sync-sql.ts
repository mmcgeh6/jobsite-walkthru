import { sql } from "drizzle-orm";
// The `./schema` subpath, NOT `@workspace/db`. The package root throws
// without DATABASE_URL and opens a pool at module load; the subpath does
// neither, which is what keeps this module importable by the suite. That
// importability is the entire reason this file exists.
import { MAX_PERMANENT_SYNC_FAILURES } from "@workspace/db/schema";

/**
 * Every SQL expression the Dropbox sweeper uses to talk about TIME.
 *
 * These live here rather than in `dropbox-sync-store.ts` for one reason:
 * `pnpm run test` cannot import that module. It pulls in `@workspace/db`, which
 * opens a Postgres pool at module load. So nothing in the store is reachable by
 * an assertion, and the repo's recorded lesson from the outage that stopped
 * delivery for a day is that anything a test COULD check has to sit somewhere it
 * can reach. `dropbox-sync-sql.test.ts` renders every expression below through
 * drizzle's real dialect and pins the exact statement text.
 *
 * The full rationale for the convention, and the two production incidents behind
 * it, is the TIMEZONE CONVENTION header in `dropbox-sync-store.ts`. Read that
 * before changing anything here.
 */

/**
 * The database clock, as a value safe to WRITE into a naive column.
 *
 * Every timestamp column in this schema is `timestamp` without a zone. A bare
 * `now()` is `timestamptz`, and assigning one to a naive column converts it
 * using the SESSION timezone, so it lands as a wall clock reading rather than
 * an instant. `AT TIME ZONE 'UTC'` is what makes it the instant it claims to be.
 */
export const DB_NOW_NAIVE = sql`(now() AT TIME ZONE 'UTC')`;

/** The database clock as epoch milliseconds, for sending to the process. */
export const DB_NOW_EPOCH_MS = sql`(EXTRACT(EPOCH FROM now()) * 1000)`;

/**
 * READ a naive column as epoch milliseconds.
 *
 * A number, not a timestamp, and that is the shape of the fix for the outage:
 * drizzle's node-postgres driver returns every temporal column from
 * `db.execute()` as a raw string, so a hand written statement that selects a
 * timestamp hands the caller text under whatever cast the code wrote. A number
 * has nothing to parse and carries no timezone.
 *
 * The inner `AT TIME ZONE 'UTC'` is load bearing: `EXTRACT(EPOCH FROM ...)` on
 * a naive `timestamp` reads it in the SESSION timezone, so without the cast the
 * number is a wall clock reading rather than an instant.
 */
export const epochMs = (column: ReturnType<typeof sql.raw>) =>
  sql`(EXTRACT(EPOCH FROM (${column} AT TIME ZONE 'UTC')) * 1000)`;

/**
 * IS OUR COPY OF THIS REPORT DIFFERENT FROM THE ONE THE CLIENT HOLDS?
 *
 * The one predicate that decides what reaches the client, in one place, because
 * it is interpolated FOUR times across three statements and one monitor: the
 * marking statement's SELECT, that same statement's `ON CONFLICT DO UPDATE ...
 * WHERE`, `listCandidates`, and the queue watchdog's `inScope`. This said
 * "three statements" until the watchdog was added, which is worth knowing as a
 * general caution about a count in a comment: the fourth reader arrived without
 * anything making the sentence false out loud.
 *
 * Hand written copies of a condition are chances for one of them to drift,
 * and a copy that drifts LOOSE uploads mid-edit while a copy that drifts TIGHT
 * starves a report silently. It is here rather than in the store for this
 * module's stated reason: `dropbox-sync-sql.test.ts` renders it through the real
 * dialect and pins the text, and nothing in `pnpm run test` can import the
 * store.
 *
 * THE SECOND AND THIRD CLAUSES READ THEIR VALUE THROUGH `vouchedText`, so a
 * description written by a build that could not vouch for it reads as unknown
 * rather than as current. The first clause is not wrapped, because every build
 * that has ever run knows `synced_revision` and so it has no unvouchable
 * population. The fourth is not wrapped, because `declined_layout_version` is a
 * memo about an offer that was refused rather than a description of the
 * delivered file, and its writer set differs; see the schema column header.
 *
 * Three independent reasons, and none implies another:
 *
 *  1. THE CONTENT MOVED. The original test, and the only one there used to be.
 *
 *  2. OUR FILE IS NOT THE FILE THEY HAVE. Delivered revision or delivered
 *     renderer differs from what is on disk now. Its absence was not
 *     theoretical: `reports.pdf_layout_version`
 *     moves when a DOWNLOAD rebuilds a report after a renderer change, with
 *     `revision` standing still, so the improved file sat on our disk while the
 *     row said the client was up to date. Recording what actually went out is
 *     what makes the comparison possible at all.
 *
 *  3. THE JOBSITE HAS BEEN RENAMED SINCE WE LAST SENT IT. The only clause that
 *     compares against something OUTSIDE the report row, and the only one that
 *     names a column the delivered file's own bytes cannot carry.
 *
 * WHY THE THIRD CLAUSE READS `projects.name` AND NOT `reports.pdf_project_name`,
 * which is the shape the other two use and the obvious thing to write.
 *
 * `pdf_project_name` records the jobsite name DRAWN on the file on disk, and
 * migration 0013 states that exactly one writer may stamp it: the renderer, in
 * the same statement that records the path it just wrote. So a rename moves
 * neither `revision` nor `pdf_layout_version` nor `pdf_project_name`. Compare
 * the sync row against `pdf_project_name` and all three sides hold the old name
 * together, agree with each other, and the sweeper never looks: the cover page
 * a general contractor holds names a jobsite that no longer exists, with a
 * revision line matching the app exactly. `routes/projects.ts` cannot fix this
 * by bumping the revision, and its refusal is deliberate rather than an
 * oversight: the revision is the optimistic-locking token an open editor holds.
 *
 * THE TWO-BUILD HAZARD THAT KILLED THE RENDERER CLAUSE DOES NOT APPLY HERE, and
 * the difference is worth stating because the shapes look identical. That clause
 * compared a stored value against THIS PROCESS'S OWN CONSTANT, so two builds
 * ticking the same database disagreed by construction and alternated overwrites
 * of the contractor's file. `projects.name` is a database value. Both builds
 * read the same row and get the same answer, so there is nothing to disagree
 * about and no fence to design.
 *
 * WHAT THIS CLAUSE REQUIRES OF ITS CALLERS, and it is not free. It names a third
 * table, so every statement asking this question has to join `projects`. The
 * marking statement did not, in either arm. And it is the only clause whose two
 * sides can fail to converge: the runner records what the render actually drew,
 * while this compares what the project is called NOW, so a render that hands
 * back a stale file would leave the row behind for ever and re-upload on every
 * tick. `syncOne` carries the guard that closes that, next to the identical one
 * for `pdf_revision`.
 *
 * `IS DISTINCT FROM`, never `<>`. Every column named here is nullable and `NULL
 * <> 'anything'` is UNKNOWN, which a WHERE clause treats as false: plain
 * inequality would miss every transition into or out of null, which is to say
 * the entire existing population on the deploy that adds the column.
 *
 * THE FOURTH CLAUSE IS THE RENDERER-IMPROVEMENT CLAUSE, AND ITS FENCE IS WHY
 * IT COULD SHIP AFTER BEING PULLED ONCE. The obvious form, comparing
 * `reports.pdf_layout_version` against this process's own `PDF_LAYOUT_VERSION`
 * alone, was written, reviewed, and removed: for a few minutes of every deploy
 * TWO PROCESSES RUN, on different builds, ticking this predicate every thirty
 * seconds against one database. the freshness check in `ensure-fresh-pdf.ts` is exact
 * equality against the running build's constant, so each process considers the
 * OTHER's rendering stale, and with the bare clause live they alternate a full
 * render and a full overwrite of the general contractor's file on every tick
 * until the old process exits. Found independently by two reviewers in the
 * same pass. A digest of the renderer's source cannot be ORDERED, so neither
 * process can tell "improve" from "revert"; no clause can pick a winner on its
 * own.
 *
 * The fence is `dropbox_active_renderer`: one row, written at boot by
 * `dropbox-sync-boot.ts` with the booting process's own constant, last
 * successful boot wins. The clause requires the reader's own BOUND constant to
 * equal that row, so at most one of two overlapping builds can ever see a
 * renderer-only difference as work, and the loser learns it on a live read
 * the moment the winner boots. That turns the sustained alternation into a
 * bounded convergence: a candidate already listed when the fence flips costs
 * at most one extra overwrite, which is the same acceptance the second clause
 * already carries for download-path renders.
 *
 * Three sub-conditions, and each is load bearing:
 *
 *   - `${'a'}.layout_version = <bound constant>`: the fence itself. False for
 *     a process that is not the active renderer, and NULL (treated as false)
 *     when the row has never been written, so the clause is inert until the
 *     first boot of a build that has it.
 *   - `pdf_layout_version IS NOT NULL`: null means the stored file predates
 *     the layout column, which is "cannot tell", not "improvable".
 *     `regenerate` reads the same null the same way. Without this scope a
 *     legacy report whose render DECLINES re-uploads every thirty seconds for
 *     ever, because the decline stamp below is only reachable when the drawn
 *     version is known. Both reviewers of this clause found that loop
 *     independently. A null-layout report keeps the pre-fence behaviour: the
 *     first three clauses deliver it on its next edit, and the successful
 *     render that comes with that stamps the column.
 *   - `declined_layout_version IS DISTINCT FROM ${'a'}.layout_version`: the
 *     settle. A rebuild the running build was offered and did not improve
 *     (declined, or fell back to the stored file) stamps this column, and the
 *     report stops being re-offered every tick. A NEW renderer version
 *     differs from the stamp and re-offers exactly once. Only this proactive
 *     clause reads the stamp: anything that ACTUALLY moved, content, renderer
 *     on disk, name, still delivers through the first three.
 *
 * The bound constant is a PARAMETER of this fragment rather than an import of
 * `PDF_LAYOUT_VERSION`, so `dropbox-sync-sql.test.ts` can render the fragment
 * with a known value and pin where the bind lands. Each RENDERING of this
 * fragment binds the constant exactly once; `markReportsBehind` interpolates
 * the fragment twice, in its WHERE and in the ON CONFLICT guard, so that
 * statement carries two binds of the same value.
 */
/**
 * WAS THIS DESCRIPTION WRITTEN BY A WRITER THAT KNEW THE COLUMN EXISTS?
 *
 * `recordSuccess` writes a described column, its stamp and `synced_at` in one
 * statement from one bound `Date`. A build that predates the column omits it
 * from its UPDATE, so its delivery moves `synced_at` and leaves both the value
 * and the stamp behind: the two disagree, and the description is not one this
 * system can vouch for.
 *
 * `IS NOT DISTINCT FROM`, and the honest statement of why is narrower than an
 * earlier version of this paragraph claimed. That version said the OUTPUT is
 * identical for every row that can exist, and then said the strict form would
 * re-classify twelve gate fixtures. Both cannot be true: those fixtures are rows
 * that exist, in the only instrument that executes this SQL.
 *
 * What is actually true. The two spellings differ only when `synced_at` is NULL.
 * In PRODUCTION no such row carries a description, because the delivery writer
 * writes both or neither, so the CASE yields NULL either way and the output is
 * identical. In the GATE twelve fixtures do carry a description with no
 * `synced_at`, including the one that sets up the EMPTY QUEUE and then asserts
 * it is empty, and under the strict form those stop testing their own subject.
 *
 * So the reason for the loose spelling here is that the strict form buys nothing
 * on any reachable row and would rewrite what the executable instrument tests.
 * That is a fixture argument, and it is stated as one rather than dressed up as
 * a semantics argument.
 *
 * The delivery requirement belongs on the FLAG instead, where it is honest and
 * free: see `deliveryDescriptionVouched`.
 *
 * TWO SEPARATE STAMPS, NOT ONE SHARED. A shared stamp launders the next column
 * added on this pattern, converting an unvouched value into a vouched one. The
 * schema column headers carry the worked example.
 *
 * ACCEPTED AND NOT ENGINEERED AGAINST: this identifies a writer by the instant
 * of its write, so two deliveries of one report landing on the same millisecond
 * would defeat it. The sweeper delivers at most one report per thirty second
 * tick, so two deliveries of the SAME row are at least a tick apart and the
 * collision needs the process clock to return an identical millisecond across
 * that gap. Stated as a probabilistic bound rather than claimed as an invariant,
 * because an earlier draft claimed the latter.
 */
export const describedBySameWriter = (
  syncAlias: ReturnType<typeof sql.raw>,
  stampColumn: ReturnType<typeof sql.raw>,
) =>
  sql`(${syncAlias}.${stampColumn} IS NOT DISTINCT FROM ${syncAlias}.synced_at)`;

/**
 * A described column's value, or NULL when nothing can vouch for it.
 *
 * NULL already means "unknown" to every consumer of these columns, so nulling an
 * unvouchable value needs no new vocabulary downstream.
 *
 * ONLY EVER APPLIED TO `synced_layout_version` AND `synced_project_name`. That
 * set is pinned by a source rule, deliberately: the rule this expresses fits a
 * column written ONLY alongside a delivery, and `declined_layout_version` is
 * written by `recordRendererDecline` without one. Passing it here builds a
 * re-offer loop that renders every thirty seconds for ever.
 *
 * NOT SARGABLE, and neither was the comparison before it: `IS DISTINCT FROM`
 * against another column already prevented an index scan, so nothing is lost.
 * Noted because it is cheap now and expensive to rediscover.
 */
export const vouchedText = (
  syncAlias: ReturnType<typeof sql.raw>,
  valueColumn: ReturnType<typeof sql.raw>,
  stampColumn: ReturnType<typeof sql.raw>,
) =>
  sql`(CASE WHEN ${describedBySameWriter(syncAlias, stampColumn)} THEN ${syncAlias}.${valueColumn} END)`;

/**
 * IS THIS ROW'S WHOLE DELIVERY DESCRIPTION ONE THIS SYSTEM CAN VOUCH FOR?
 *
 * Selected onto the candidate row and required by the runner's settle branch.
 * The runner needs this as an EXPLICIT term rather than inferring it from a
 * nulled value: nulling launders "deliberately suppressed" into "unknown", and
 * the correctness of the whole mechanism then rests on an implicit agreement
 * between the predicate, the SELECT, the row mapper and the runner's equality
 * structure, which no single instrument can see. As a named boolean it is one
 * term, one test and one mutant.
 *
 * TOTAL, never NULL, and that is asserted rather than assumed. `IS NOT NULL` is
 * two-valued and `IS NOT DISTINCT FROM` is two-valued, so the conjunction cannot
 * yield NULL. The strict spelling of the halves would: `stamp IS NOT NULL AND
 * stamp = synced_at` is NULL when `synced_at` is NULL, which reaches the mapper
 * as a null boolean and takes the whole candidate batch down.
 *
 * `synced_at IS NOT NULL` is the half that is NOT in the CASE above. A row that
 * has never been delivered has no description to vouch for, so the flag is
 * false, which is honest and costs nothing: the settle branch it guards already
 * fails such a row on the revision comparison.
 */
/**
 * The output alias of that expression, as ONE constant.
 *
 * The seam it closes: the statement names this column and the row mapper reads
 * it back by key, in two different files. Written as two independent string
 * literals, nothing in the repository asserts they are the same string, and the
 * two instruments that could notice are on opposite sides of it. The gate
 * executes the SQL and never runs the mapper, because the mapper is TypeScript
 * and the gate is a plain script with no loader; the runner tests set the field
 * by hand and never see the statement.
 *
 * So a rename on one side alone reaches production, where the mapper finds no
 * such key, throws on the first candidate batch, and the sweeper stops
 * delivering. One constant read by both ends makes that a compile error.
 */
export const DELIVERY_DESCRIPTION_VOUCHED = "delivery_description_vouched";

export const deliveryDescriptionVouched = (
  syncAlias: ReturnType<typeof sql.raw>,
) => sql`(${syncAlias}.synced_at IS NOT NULL
    AND ${describedBySameWriter(syncAlias, sql.raw("synced_layout_version_at"))}
    AND ${describedBySameWriter(syncAlias, sql.raw("synced_project_name_at"))})`;

export const reportIsBehind = (
  syncAlias: ReturnType<typeof sql.raw>,
  reportAlias: ReturnType<typeof sql.raw>,
  projectAlias: ReturnType<typeof sql.raw>,
  activeAlias: ReturnType<typeof sql.raw>,
  processLayoutVersion: string,
) => sql`(
       coalesce(${syncAlias}.synced_revision, -1) <> ${reportAlias}.revision
    OR ${vouchedText(syncAlias, sql.raw("synced_layout_version"), sql.raw("synced_layout_version_at"))} IS DISTINCT FROM ${reportAlias}.pdf_layout_version
    OR ${vouchedText(syncAlias, sql.raw("synced_project_name"), sql.raw("synced_project_name_at"))} IS DISTINCT FROM ${projectAlias}.name
    OR (${activeAlias}.layout_version = ${processLayoutVersion}
        AND ${reportAlias}.pdf_layout_version IS NOT NULL
        AND ${reportAlias}.pdf_layout_version IS DISTINCT FROM ${activeAlias}.layout_version
        AND ${syncAlias}.declined_layout_version IS DISTINCT FROM ${activeAlias}.layout_version)
  )`;

/**
 * The largest wait this module will accept, as a TYPE GUARD rather than policy.
 *
 * The callers own the backoff curve and its thirty minute ceiling, and both of
 * them clamp before they get here, so nothing in production can reach this
 * bound today. It is not therefore decoration. `recordTransientFailure` and
 * `release` take a plain `number`, and TypeScript cannot tell a DURATION from
 * an epoch-milliseconds INSTANT: both are `number`. This bound is the only
 * runtime barrier between the two, and an instant is around 1.7e12 ms, some
 * fifty times above it. Passing one is exactly the defect this module was
 * written to remove, so it fails loudly instead of parking a client deliverable
 * in the year 58000.
 */
/**
 * COULD THE SWEEPER SERVE THIS REPORT ON THIS TICK?
 *
 * The coarse half of eligibility, the half the database owns: under the
 * permanent cap, and not parked behind a backoff or a live lease. The quiet
 * period and the ceiling are the runner's, decided in TypeScript against a
 * clock, and they are deliberately NOT here.
 *
 * Extracted because two statements now ask it and they must not answer
 * differently. `listCandidates` asks it to pick work. The queue watchdog asks
 * it to decide which reports are EXPECTED TO MOVE, and that expectation is the
 * whole basis of the alarm: a report inside a backoff is waiting correctly, so
 * counting it as stalled would raise on the retry policy working. Two hand
 * written copies of that would be two chances to disagree, and disagreement
 * here is an alarm that fires on healthy retries or a queue nobody watches.
 *
 * `coalesce(permanent_failures, 0)` rather than the bare column, and the
 * coalesce is load bearing in exactly one caller. `listCandidates` joins the
 * sync row so the column is never null there. The watchdog LEFT JOINs it,
 * because a report with no sync row AT ALL is what a broken marking statement
 * produces, and that is a cause the watchdog exists to catch. Without the
 * coalesce the comparison is NULL for that report, the row is filtered out, and
 * the one state nothing else can see becomes invisible here too.
 */
export const sweeperMayServe = (syncAlias: ReturnType<typeof sql.raw>) => sql`(
       coalesce(${syncAlias}.permanent_failures, 0) < ${MAX_PERMANENT_SYNC_FAILURES}
   AND coalesce(${syncAlias}.retry_after, '-infinity'::timestamp) < ${DB_NOW_NAIVE}
  )`;

/**
 * A report the client will NEVER receive without someone intervening.
 *
 * At the permanent cap, which `deadLetter` writes in one go and
 * `recordPermanentFailure` climbs to one failure at a time. Terminal by
 * definition: nothing in the sweeper moves a row back out of it.
 *
 * It is a separate fragment rather than the negation of the one above because
 * the two are not complements. `sweeperMayServe` is also false for a report
 * merely sitting out a backoff, which is a healthy state, and an alarm built on
 * the negation would fire on every ordinary retry.
 */
export const undeliverable = (syncAlias: ReturnType<typeof sql.raw>) => sql`(
    coalesce(${syncAlias}.permanent_failures, 0) >= ${MAX_PERMANENT_SYNC_FAILURES}
  )`;

export const MAX_RETRY_AFTER_MS = 365 * 24 * 60 * 60 * 1000;

/**
 * When to next consider a report, expressed as an offset from the DATABASE's
 * clock rather than as an instant computed here.
 *
 * This is the whole point of the module, so it is worth being explicit about
 * what it fixes. The sweeper reads one clock reading at the top of a pass and
 * uses it to decide eligibility, which is correct: the row timestamps it
 * compares against come from that same clock. Reusing that reading to schedule
 * a RETRY is not correct, because a retry is scheduled after the work, and the
 * work is allowed to take two minutes. A one minute backoff computed from the
 * start of a pass that has already spent two minutes is written into the past,
 * so the row is immediately claimable again and the curve does nothing until
 * its third step.
 *
 * Sending an interval instead of an instant removes the comparison between two
 * clocks entirely. There is no reading to be stale, and no skew between this
 * process and the database to reason about, because only one of them is ever
 * consulted. `recordPermanentFailure` already worked this way; this brings the
 * transient half in line with it.
 *
 * ZERO IS ACCEPTED, and that is a layering decision rather than an oversight.
 * Zero means "as soon as anything looks at this again", which is a coherent
 * instruction. Whether that is safe depends on the sweeper's tick, and this
 * module does not know the tick, so the floor that keeps a retry off the very
 * next pass is a property of EACH CALL SITE rather than of this function.
 * `failTransiently` carries one, at `BACKOFF_BASE_MS`. `release` does not:
 * EVERY caller passes the constant `RENDER_RACE_RETRY_MS`, which is already
 * above the tick. Stated as an invariant rather than as a count of call sites,
 * because the count has changed twice and a reader who checks the number
 * instead of the property concludes the guarantee is enforced by there being
 * one caller. A caller that passes anything else has to bring its own floor.
 *
 * A NEGATIVE wait is refused, because it is not an instruction, it is the
 * defect: a retry time already in the past, which the claim's exclusion admits
 * immediately.
 *
 * NON-FINITE is refused too. The honest statement of why is that there is no
 * correct interval for `NaN` or `Infinity` and this module declines to find out
 * what Postgres would do with one. The call site is inside a catch block in the
 * runner, so a throw from the driver there would escape the whole pass; the
 * runner now catches around this write for that reason, and refusing here keeps
 * the fault attached to the value that caused it.
 */
export function retryAfterFromDbNow(retryAfterMs: number) {
  if (!Number.isFinite(retryAfterMs)) {
    throw new TypeError(
      `retryAfterMs must be a finite number of milliseconds, got ${String(retryAfterMs)}`,
    );
  }
  if (retryAfterMs < 0) {
    throw new RangeError(
      `retryAfterMs must not be negative; a retry time in the past is instantly claimable, got ${retryAfterMs}`,
    );
  }
  if (retryAfterMs > MAX_RETRY_AFTER_MS) {
    throw new RangeError(
      `retryAfterMs of ${retryAfterMs} is beyond the ${MAX_RETRY_AFTER_MS}ms sanity bound; this is the shape of an epoch-milliseconds instant passed as a duration`,
    );
  }

  // `secs` rather than `mins` or a literal interval string, because it is the
  // one unit that survives the conversion without rounding: every wait in this
  // system is a whole number of milliseconds, and milliseconds divide into
  // seconds exactly as a double. make_interval's `secs` parameter is
  // `double precision`, so the fractional part is carried rather than truncated.
  return sql`${DB_NOW_NAIVE} + make_interval(secs => ${retryAfterMs / 1000})`;
}

/**
 * Refuse a lease or a row limit that would make the recovery statement unsafe.
 *
 * Lives HERE rather than beside the statement it guards, for the reason the
 * whole module exists: nothing under `pnpm run test` can import
 * `dropbox-sync-store.ts`, so a check written there is a check no assertion
 * reaches, and the only thing that would notice it breaking is a manual gate.
 *
 * `leaseSeconds` is the discriminator that separates a transient backoff from a
 * LIVE LEASE, so a zero, a negative or a fractional value is not a slightly
 * wrong wait: it makes the comparison admit leases and lets a second worker
 * upload a report that is already being uploaded. Refused rather than clamped,
 * because a caller that has lost track of its own lease has a worse bug than
 * this throw.
 */
export function assertRecoveryBounds(
  leaseSeconds: number,
  limit: number,
): void {
  if (!Number.isInteger(leaseSeconds) || leaseSeconds <= 0) {
    throw new RangeError(
      `the recovery statement needs a positive whole number of lease seconds, got ${leaseSeconds}`,
    );
  }
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new RangeError(
      `the recovery statement needs a positive whole row limit, got ${limit}`,
    );
  }
}
