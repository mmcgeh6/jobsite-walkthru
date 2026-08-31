import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { PgDialect } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/node-postgres";
import { and, asc, desc, eq, isNotNull, sql } from "drizzle-orm";
import {
  projectsTable,
  reportsTable,
  reportJobsTable,
  reportDropboxSyncsTable,
  reportAbandonedDeliveriesTable,
} from "@workspace/db";

/**
 * The rendered SQL behind PATCH /reports/:reportId/project, card 86bb0vkvw.
 *
 * This file exists because the two most destructive statements in that route
 * have mutants that every behavioural test in the suite survives. The route
 * tests run against a recording fake, and that fake records a TAG for each
 * builder call: it can see that a delete was issued against
 * report_dropbox_syncs, and it cannot see whether the delete carried a WHERE at
 * all. So:
 *
 *  - `DELETE FROM report_dropbox_syncs` with its WHERE dropped empties the
 *    whole delivery table: every frozen path, every counter, every dead letter,
 *    for every report in the product. "the sync row is gone" still passes.
 *  - `UPDATE report_jobs SET project_id` with its WHERE dropped re-parents
 *    EVERY upload row in the database to one jobsite. "the job row moved" still
 *    passes.
 *
 * `PgDialect.sqlToQuery` needs no database, which is the criterion CLAUDE.md
 * gives for a guarantee belonging in vitest rather than in a manual gate. The
 * assertions read the RENDERED TEXT rather than a fragment of it, for the
 * reason projects-count-sql.test.ts states at length: `toContain` on a
 * substring cannot see what is missing, and what is missing is the entire
 * defect here.
 *
 * These builders are a COPY of the route's, which is the known weakness of this
 * instrument: a copy whose original is edited leaves this file green while
 * asserting SQL that nothing executes. The repo's answer to that is a DRIFT
 * REFUSAL, the way `frame-strip-ffmpeg-gate.mjs` refuses to run when its copy
 * of the argv has moved, "because a gate measuring something the product no
 * longer does reports green about code that is not running". The last test in
 * this file is that refusal: it reads the route and fails when the fragments
 * below are no longer the ones it ships.
 *
 * The claim this header used to make, that the route's statements are
 * generally "pinned by shape" next door, was too strong and is withdrawn. The
 * tag fake sees a table, a lock mode and a rendered condition; it does not see
 * a SET payload or a parameter order. Those are covered by explicit assertions
 * in the behavioural file rather than by this one.
 */
function render(query: {
  getSQL: () => Parameters<PgDialect["sqlToQuery"]>[0];
}) {
  return new PgDialect().sqlToQuery(query.getSQL());
}

const db = drizzle({ client: {} as never });

const REPORT_ID = 5;
const TARGET_PROJECT_ID = 9;
const PREVIOUS_PROJECT_ID = 4;

const lockReport = db
  .select({ projectId: reportsTable.projectId })
  .from(reportsTable)
  .where(eq(reportsTable.id, REPORT_ID))
  .for("update");

const lockTarget = db
  .select({ id: projectsTable.id })
  .from(projectsTable)
  .where(eq(projectsTable.id, TARGET_PROJECT_ID))
  .for("key share");

const lockSync = db
  .select({
    syncedAt: reportDropboxSyncsTable.syncedAt,
    retryAfter: reportDropboxSyncsTable.retryAfter,
    dropboxPath: reportDropboxSyncsTable.dropboxPath,
  })
  .from(reportDropboxSyncsTable)
  .where(eq(reportDropboxSyncsTable.reportId, REPORT_ID))
  .for("update");

const deleteSync = db
  .delete(reportDropboxSyncsTable)
  .where(eq(reportDropboxSyncsTable.reportId, REPORT_ID));

const moveReport = db
  .update(reportsTable)
  .set({ projectId: TARGET_PROJECT_ID })
  .where(
    and(
      eq(reportsTable.id, REPORT_ID),
      eq(reportsTable.projectId, PREVIOUS_PROJECT_ID),
    ),
  )
  .returning({ id: reportsTable.id });

const ABANDONED_PATH = "perrys-4/perrys-report-5.pdf";
const DELIVERED_AT = new Date("2026-02-02T00:00:00Z");
const ABANDONED_AT = new Date("2026-02-03T00:00:00Z");

const moveJob = db
  .update(reportJobsTable)
  .set({ projectId: TARGET_PROJECT_ID })
  .where(
    and(
      eq(reportJobsTable.reportId, REPORT_ID),
      isNotNull(reportJobsTable.projectId),
    ),
  );

const recordAbandoned = db
  .insert(reportAbandonedDeliveriesTable)
  .values({
    reportId: REPORT_ID,
    dropboxPath: ABANDONED_PATH,
    deliveredAt: DELIVERED_AT,
    abandonedAt: ABANDONED_AT,
  })
  .onConflictDoUpdate({
    target: [
      reportAbandonedDeliveriesTable.reportId,
      reportAbandonedDeliveriesTable.dropboxPath,
    ],
    set: { deliveredAt: DELIVERED_AT, abandonedAt: ABANDONED_AT },
  });

/**
 * The READ that decides what the delivery panel names.
 *
 * Rendered here because the drift substring alone ("IS DISTINCT FROM") survives
 * every one of these, and each is a defect a person would see:
 *  - dropping the report scoping lists EVERY report's abandoned copies on
 *    EVERY report's panel;
 *  - dropping the correlated subquery's own report scoping compares against
 *    some other report's live delivery path;
 *  - dropping the `dropbox_path` tiebreak re-orders the list under the reader
 *    on every refetch, because two rows written in one transaction share a
 *    timestamp;
 *  - flipping `desc` to `asc` puts the oldest stranded copy first.
 */
const readAbandoned = db
  .select({
    dropboxPath: reportAbandonedDeliveriesTable.dropboxPath,
    deliveredAt: reportAbandonedDeliveriesTable.deliveredAt,
    abandonedAt: reportAbandonedDeliveriesTable.abandonedAt,
  })
  .from(reportAbandonedDeliveriesTable)
  .where(
    and(
      eq(reportAbandonedDeliveriesTable.reportId, REPORT_ID),
      sql`${reportAbandonedDeliveriesTable.dropboxPath} IS DISTINCT FROM (
                  SELECT s.dropbox_path
                    FROM report_dropbox_syncs s
                   WHERE s.report_id = ${REPORT_ID}
                )`,
    ),
  )
  .orderBy(
    desc(reportAbandonedDeliveriesTable.abandonedAt),
    asc(reportAbandonedDeliveriesTable.dropboxPath),
  );

describe("the re-filing statements, as SQL", () => {
  it("scopes the abandoned read to ONE report, on both sides of the comparison", () => {
    const { sql: text, params } = render(readAbandoned);
    const normalised = text.replace(/\s+/g, " ");
    expect(normalised).toBe(
      'select "dropbox_path", "delivered_at", "abandoned_at" ' +
        'from "report_abandoned_deliveries" ' +
        'where ("report_abandoned_deliveries"."report_id" = $1 ' +
        'and "report_abandoned_deliveries"."dropbox_path" IS DISTINCT FROM ( ' +
        "SELECT s.dropbox_path FROM report_dropbox_syncs s " +
        "WHERE s.report_id = $2 )) " +
        'order by "report_abandoned_deliveries"."abandoned_at" desc, ' +
        '"report_abandoned_deliveries"."dropbox_path" asc',
    );
    // TWO bound parameters, both this report. One would mean the subquery is
    // correlated against something else, or against nothing.
    expect(params).toEqual([REPORT_ID, REPORT_ID]);
  });

  it("records the abandoned copy against ONE report and ONE path", () => {
    const { sql: text, params } = render(recordAbandoned);
    // The conflict TARGET is the assertion that matters and is the one a
    // fragment match cannot make. Losing it turns the upsert into a plain
    // insert, so a path stranded twice raises a unique violation inside the
    // move transaction and the whole re-filing fails with a 500, for a
    // condition that is supposed to be ordinary.
    expect(text).toBe(
      'insert into "report_abandoned_deliveries" ' +
        '("id", "report_id", "dropbox_path", "delivered_at", "abandoned_at") ' +
        "values (default, $1, $2, $3, $4) " +
        'on conflict ("report_id","dropbox_path") do update set ' +
        '"delivered_at" = $5, "abandoned_at" = $6',
    );
    // STRINGS, not `Date`s, and that is drizzle's own mapping for a `timestamp`
    // column rather than something this test chose. Worth pinning: the column
    // is `timestamp` WITHOUT time zone, so Postgres takes the UTC wall clock
    // out of that ISO string and drops the offset. Every other write in this
    // schema binds the same way and the sweeper compares against
    // `now() at time zone 'utc'`, so the convention is consistent; a future
    // column declared with `{ mode: "string" }` would silently break that
    // agreement and this assertion is what would say so.
    expect(params).toEqual([
      REPORT_ID,
      ABANDONED_PATH,
      DELIVERED_AT.toISOString(),
      ABANDONED_AT.toISOString(),
      DELIVERED_AT.toISOString(),
      ABANDONED_AT.toISOString(),
    ]);
  });

  it("deletes exactly one report's delivery record, never the table", () => {
    const { sql: text, params } = render(deleteSync);
    expect(text).toBe(
      'delete from "report_dropbox_syncs" where "report_dropbox_syncs"."report_id" = $1',
    );
    expect(params).toEqual([REPORT_ID]);
  });

  it("re-parents only this report's upload rows, and only stamped ones", () => {
    const { sql: text, params } = render(moveJob);
    // `is not null` is not decoration. A report generated through
    // new_project_name carries a null project_id and the typed name instead,
    // and the schema says exactly one of the two holds the jobsite. Without
    // this term the update sets both on those rows, and no check constraint
    // catches it.
    expect(text).toBe(
      'update "report_jobs" set "project_id" = $1 where ("report_jobs"."report_id" = $2 and "report_jobs"."project_id" is not null)',
    );
    expect(params).toEqual([TARGET_PROJECT_ID, REPORT_ID]);
  });

  it("guards the move on the jobsite the report was read under", () => {
    const { sql: text, params } = render(moveReport);
    // The second term is what rejects a move whose intent was formed against a
    // jobsite the report has since left. A row lock serializes two moves; it
    // does not reject a stale one.
    expect(text).toBe(
      'update "reports" set "project_id" = $1 where ("reports"."id" = $2 and "reports"."project_id" = $3) returning "id"',
    );
    expect(params).toEqual([TARGET_PROJECT_ID, REPORT_ID, PREVIOUS_PROJECT_ID]);
  });

  it("does not write revision or updated_at", () => {
    const { sql: text } = render(moveReport);
    // Both omissions are load bearing and neither is visible to a fake that
    // records only that `set` was called. `revision` is the optimistic-locking
    // token an open editor holds, and `updated_at` is what lifts a report older
    // than the delivery cutoff back into scope, which would send a months-old
    // document to a general contractor as a side effect of tidying up.
    expect(text).not.toContain("revision");
    expect(text).not.toContain("updated_at");
  });

  it("takes FOR UPDATE on the report and on the delivery record", () => {
    expect(render(lockReport).sql).toBe(
      'select "project_id" from "reports" where "reports"."id" = $1 for update',
    );
    // The lease half of the refusal is only mutually exclusive with the
    // sweeper's claim because BOTH take this row's lock. claim() is a bare
    // UPDATE, which takes it implicitly; this side has to ask.
    expect(render(lockSync).sql).toBe(
      'select "synced_at", "retry_after", "dropbox_path" from "report_dropbox_syncs" where "report_dropbox_syncs"."report_id" = $1 for update',
    );
  });

  it("takes FOR KEY SHARE, not FOR SHARE, on the destination jobsite", () => {
    // FOR SHARE conflicts with the rename route's FOR UPDATE, so it would
    // serialize a re-filing behind a rename of the same jobsite for no benefit:
    // what this lock buys is a clean 404 instead of a foreign key code, and the
    // FK check takes its own KEY SHARE regardless.
    const { sql: text } = render(lockTarget);
    expect(text).toBe(
      'select "id" from "projects" where "projects"."id" = $1 for key share',
    );
    expect(text).not.toContain("for share");
    expect(text).not.toContain("for update");
  });
});

/**
 * The drift refusal.
 *
 * Everything above renders builders written out a second time in this file, so
 * every assertion here is about a lookalike. That is tolerable only while the
 * lookalike is known to still look alike, and nothing but this test checks it.
 *
 * Fragments rather than whole statements, deliberately: whole ones would fail
 * on a reformat and get deleted the first time prettier moved a bracket, which
 * is how a guard stops guarding. Each fragment below is a term whose ABSENCE is
 * a defect this file claims to catch.
 */
describe("this file still describes the route", () => {
  const routeWithComments = readFileSync(
    path.join(__dirname, "reports.ts"),
    "utf8",
  );
  // COMMENTS STRIPPED, and this repo has the receipts for why: a source scan
  // that reads them is satisfied by a term appearing in prose ABOUT the code
  // rather than in the code, and this route is unusually heavily commented, so
  // several of the fragments below are also words in the paragraphs beside
  // them. A guard that a comment can satisfy is not a guard.
  const route = routeWithComments
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1");

  it.each([
    ["the report lock", '.for("update")'],
    ["the destination lock", '.for("key share")'],
    ["the delivery record delete", "delete(reportDropboxSyncsTable)"],
    ["the guarded move", "eq(reportsTable.projectId, before.projectId)"],
    ["the upload row's own filter", "isNotNull(reportJobsTable.projectId)"],
    ["the abandoned-copy record", "insert(reportAbandonedDeliveriesTable)"],
    // THE CONFLICT TARGET, not just the upsert. A mutation battery removed the
    // whole `onConflictDoUpdate` and every test in the suite stayed green,
    // because the builder in this file is a COPY and the drift list did not
    // name it. Without it a path stranded twice raises a unique violation
    // inside the move transaction and the re-filing 500s.
    ["the upsert's conflict target", "onConflictDoUpdate({"],
    // THE CLEARING RULE, which is a READ and therefore lives in no builder
    // here at all. Dropping it lets the panel name the file that IS the live
    // delivery, which is the one thing this feature must never do: it would be
    // an instruction to delete the document the contractor is meant to hold.
    // Same battery, same survival, same fix.
    ["the live-path exclusion", "IS DISTINCT FROM"],
    // The condition, not just the statement. Keying the insert off the frozen
    // path instead of `synced_at` files a row for a file that was never
    // uploaded, because the path is written when it is COMPUTED.
    [
      "the delivered-only condition",
      "sync.syncedAt !== null && sync.dropboxPath !== null",
    ],
    // The discriminator that keeps the refusal copy honest. Without it a report
    // in a thirty minute backoff is told to try again in a minute.
    [
      "the backoff discriminator",
      // The RUNNING lease, not the constant. Reading the constant is correct
      // only while nothing configures a lease; raise the configured one and
      // every live lease reads as a backoff, so the refusal that protects an
      // in-flight upload stops firing.
      "make_interval(secs => ${activeDropboxLeaseSeconds()})",
    ],
    // The give-up check that makes both waits skippable. Without it a report
    // the sweeper has abandoned is refused with a promise of a retry that will
    // never happen, and re-filing is the intervention that revives it.
    ["the give-up check", "sync.undeliverable"],
    // THE EXPRESSION THAT COMPUTES IT, not only the branch that reads it. The
    // consumer anchor above survives flipping `>=` to `<`, which inverts the
    // rule: every healthy report would read as given-up-on and skip both
    // waits, so a move could land while an upload is in flight. The recording
    // fake answers whatever the fixture says for this field, so no behavioural
    // test in the suite can see the predicate at all.
    [
      "the give-up predicate",
      "coalesce(${reportDropboxSyncsTable.permanentFailures}, 0) >= ${MAX_PERMANENT_SYNC_FAILURES}",
    ],
    // THE ABANDONED READ'S OWN SCOPING, which the rendered test above cannot
    // protect: that test renders a COPY of the builder, so mutating the route
    // leaves it green. A mutation battery proved both of these survive without
    // an anchor here.
    //
    // Dropping the report term lists EVERY report's abandoned copies on EVERY
    // report's panel.

    // Dropping the tiebreak re-orders the list under the reader on every
    // refetch: two rows written in one transaction share a timestamp, so
    // `abandoned_at DESC` alone leaves their order to the planner.
    [
      "the abandoned read's tiebreak",
      "asc(reportAbandonedDeliveriesTable.dropboxPath)",
    ],
  ])("still ships %s", (_label, fragment) => {
    expect(route).toContain(fragment);
  });

  it("scopes BOTH abandoned reads to one report, counted rather than found", () => {
    // PRESENCE IS NOT ENOUGH, and a mutation battery is what proved it. The
    // same expression appears twice in this route: the detail read that builds
    // the panel, and the delete route's read that captures the paths before
    // the cascade destroys them. A `toContain` is satisfied by either, so
    // deleting one survived, and deleting the panel read's scoping lists EVERY
    // report's abandoned copies on EVERY report's panel.
    //
    // Counting is the whole fix. Same lesson as the other scanners in this
    // repo: a guard written as a search for something good is satisfied by any
    // input that merely contains it.
    const scopings =
      route.split("eq(reportAbandonedDeliveriesTable.reportId, reportId)")
        .length - 1;
    expect(scopings).toBe(2);
  });

  it("can tell that it is actually reading the route", () => {
    // The positive control. A path that resolved to nothing would make every
    // assertion above vacuous, which is the failure this whole file exists to
    // refuse in the product.
    expect(route).toContain("router.patch(");
    expect(route).toContain('"/:reportId/project"');
    // 60k, not 20k. The stripped route measures about 78k, and an earlier
    // number here was low enough that a stripper bug discarding three quarters
    // of the file would still have satisfied it, which is a positive control
    // that cannot fail.
    expect(route.length).toBeGreaterThan(60_000);
    // The comment stripper actually removed something, and did not remove
    // everything. Without this the scan above could be running over an empty
    // string and every `toContain` would fail loudly, or over an unstripped
    // file and every one would pass vacuously.
    expect(route.length).toBeLessThan(routeWithComments.length);
  });
});
