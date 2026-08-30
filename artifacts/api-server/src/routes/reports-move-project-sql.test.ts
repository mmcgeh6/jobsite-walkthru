import { describe, it, expect } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/node-postgres";
import { and, eq, isNotNull } from "drizzle-orm";
import {
  projectsTable,
  reportsTable,
  reportJobsTable,
  reportDropboxSyncsTable,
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
 * instrument and is why the behavioural file asserts the tags as well. What
 * this catches that nothing else can is a WHERE or a lock strength that never
 * reaches the database, and a copy is enough for that: the two are compared by
 * a reader, and the route's own statements are pinned by shape in
 * reports-move-project.test.ts.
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

const moveJob = db
  .update(reportJobsTable)
  .set({ projectId: TARGET_PROJECT_ID })
  .where(
    and(
      eq(reportJobsTable.reportId, REPORT_ID),
      isNotNull(reportJobsTable.projectId),
    ),
  );

describe("the re-filing statements, as SQL", () => {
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
