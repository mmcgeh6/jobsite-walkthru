import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { PgDialect } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/node-postgres";
import { and, eq } from "drizzle-orm";
import { projectsTable, reportJobsTable } from "@workspace/db";

/**
 * The conflict target behind POST /reports/generate.
 *
 * WHY THIS FILE EXISTS. The whole guarantee of card 86bbupr7n is one clause,
 * `on conflict ("created_by","idempotency_key") do nothing`, and that clause is
 * INVISIBLE to every route test in this package. Those run against a recording
 * fake that returns canned rows: it renders no SQL, enforces no constraint, and
 * answers whatever the fixture invented. So the mutants below all survive a
 * green suite, and each is one keystroke:
 *
 *  - Dropping `idempotencyKey` from the target leaves a conflict target of
 *    `created_by` alone, which is not unique, so Postgres refuses the statement
 *    outright and every upload 500s.
 *  - Dropping `createdBy` targets `idempotency_key` alone, which matches no
 *    constraint, with the same result.
 *  - A BARE `.onConflictDoNothing()` with no target at all is the dangerous
 *    one, because it is the mutant that still works: it swallows conflicts on
 *    EVERY constraint including the primary key, so an ordinary insert that
 *    collides on anything returns zero rows and falls into the replay branch,
 *    where the lookup finds nothing and the PM is told to send 500MB again.
 *
 * `PgDialect.sqlToQuery` needs no database, which is the criterion CLAUDE.md
 * gives for a guarantee belonging in vitest rather than in a manual gate. What
 * this file CANNOT do is prove the constraint exists in the migrated schema,
 * because rendering SQL executes nothing: that is
 * `scripts/idempotency-fence-gate.mjs`, against a real engine.
 *
 * The builder below is a COPY of the route's, which is this instrument's known
 * weakness: a copy whose original moves leaves this file green while asserting
 * SQL that nothing executes. The last test is the drift refusal that closes it,
 * the same shape `reports-move-project-sql.test.ts` uses.
 */
const db = drizzle({ client: {} as never });

const ROUTE = path.resolve(__dirname, "./reports.ts");

/**
 * Does the route still contain this fragment, ignoring whitespace?
 *
 * A BOOLEAN, not `expect(routeSource).toContain(...)`. The route is 150KB once
 * whitespace is collapsed, and a failed `toContain` prints the whole haystack,
 * which buries the one line that actually moved under a screenful of unrelated
 * source. This reports the fragment instead.
 */
function routeHas(fragment: string): boolean {
  return readFileSync(ROUTE, "utf8")
    .replace(/\s+/g, " ")
    .includes(fragment.replace(/\s+/g, " "));
}

function render(query: {
  getSQL: () => Parameters<PgDialect["sqlToQuery"]>[0];
}) {
  return new PgDialect().sqlToQuery(query.getSQL());
}

const insertWithFence = () =>
  db
    .insert(reportJobsTable)
    .values({
      status: "queued",
      projectId: 1,
      newProjectName: null,
      videoPath: "/tmp/v.mov",
      originalFilename: "v.mov",
      mimeType: "video/quicktime",
      createdBy: 5,
      idempotencyKey: "k",
    })
    .onConflictDoNothing({
      target: [reportJobsTable.createdBy, reportJobsTable.idempotencyKey],
    })
    .returning();

describe("the idempotency fence's rendered SQL", () => {
  it("names BOTH columns in the conflict target", () => {
    const { sql: text } = render(insertWithFence());

    // The whole clause, not a substring of it. `toContain("created_by")` passes
    // on a statement that merely mentions the column somewhere, and every
    // mutant above still mentions it.
    expect(text).toContain(
      'on conflict ("created_by","idempotency_key") do nothing',
    );
  });

  it("is not a bare do-nothing, which would swallow every other constraint", () => {
    const { sql: text } = render(insertWithFence());

    // A bare `.onConflictDoNothing()` renders `on conflict do nothing` with no
    // parenthesised target. Asserting the absence of that exact spelling is
    // what kills the mutant the assertion above cannot: a bare clause contains
    // neither column name, so it fails the test above too, but only this one
    // says WHY when it does.
    expect(text).not.toMatch(/on conflict\s+do nothing/);
  });

  it("writes the key it was given", () => {
    // A positive control for the two assertions above. If the values object
    // stopped carrying the column, the conflict target would still render
    // exactly as asserted while the fence stored NULL for every job and
    // therefore fenced nothing at all, because NULLs never conflict.
    const { sql: text, params } = render(insertWithFence());
    expect(text).toContain('"idempotency_key"');
    expect(params).toContain("k");
  });

  it("finds a NEW-jobsite job on replay, which an inner join would not", () => {
    // THE SEVEREST SURVIVING MUTANT THIS FILE EXISTS TO KILL. The replay lookup
    // joins `projects` only to print a name in the 409. A job created through
    // `new_project_name` has `project_id` NULL, so an INNER join drops it: the
    // replay finds nothing, falls into the "the row was gone" branch, and
    // QUEUES A SECOND REPORT. That is precisely the failure this card removes,
    // and it is invisible everywhere else, because the recording fake makes
    // `leftJoin` a no-op that returns the chain whatever it is called.
    const { sql: text } = render(
      db
        .select({ id: reportJobsTable.id, projectName: projectsTable.name })
        .from(reportJobsTable)
        .leftJoin(
          projectsTable,
          eq(reportJobsTable.projectId, projectsTable.id),
        )
        .where(eq(reportJobsTable.createdBy, 5)),
    );
    expect(text).toContain("left join");

    // And the route must actually use one. The rendering above is a copy; this
    // is the half that goes red when the original changes.
    expect({
      leftJoinOnProjectId: routeHas(
        ".leftJoin( projectsTable, eq(reportJobsTable.projectId, projectsTable.id), )",
      ),
      // The join PREDICATE too: joining on the wrong column pair would name
      // some other project manager's jobsite in the refusal.
      joinsOnTheWrongColumns: routeHas(
        "eq(reportJobsTable.id, projectsTable.id)",
      ),
    }).toEqual({ leftJoinOnProjectId: true, joinsOnTheWrongColumns: false });
  });

  it("scopes the replay lookup to the OWNER as well as the key", () => {
    // A SECURITY BOUNDARY, not a filter. The same key is deliberately legal for
    // two different project managers, so a lookup on the key alone would answer
    // one person with another's job id, job status and jobsite name.
    //
    // Invisible to every route test: the recording fake makes `.where()` a
    // no-op and hands back whatever the fixture staged, so deleting the owner
    // predicate from the route leaves all fifteen of them green.
    const { sql: text } = render(
      db
        .select({ id: reportJobsTable.id })
        .from(reportJobsTable)
        .where(
          and(
            eq(reportJobsTable.createdBy, 5),
            eq(reportJobsTable.idempotencyKey, "k"),
          ),
        ),
    );
    expect(text).toContain('"created_by" = $');
    expect(text).toContain('"idempotency_key" = $');

    // And the route must actually carry both. The rendering above is a copy;
    // this is the half that fails when the original loses a predicate.
    expect(
      routeHas(
        "eq(reportJobsTable.createdBy, ownerId as number), eq(reportJobsTable.idempotencyKey, idempotencyKey as string)",
      ),
    ).toBe(true);
  });

  it("still describes what the route ships", () => {
    // THE DRIFT REFUSAL. Everything above asserts a copy. A gate measuring
    // something the product no longer does reports green about code that is not
    // running, so this reads the route and fails when the fragments have moved.
    for (const fragment of [
      ".onConflictDoNothing({",
      "target: [reportJobsTable.createdBy, reportJobsTable.idempotencyKey]",
    ]) {
      expect({ fragment, present: routeHas(fragment) }).toEqual({
        fragment,
        present: true,
      });
    }
  });
});
