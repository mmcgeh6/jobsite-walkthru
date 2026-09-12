import { describe, it, expect } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/node-postgres";
import { asc, eq, sql } from "drizzle-orm";
import { projectsTable, reportsTable, reportJobsTable } from "@workspace/db";
import { projectColumns } from "./projects";

const { activeUploadCount } = projectColumns;

/**
 * The rendered SQL behind GET /projects' three counts.
 *
 * This exists because the bug it guards is invisible everywhere else. drizzle
 * renders a column reference inside a raw `sql` template UNQUALIFIED, so a
 * hand-written correlated subquery came out as `where "project_id" = "id"`, and
 * inside the subquery both names resolve to the SUBQUERY's own table. The
 * endpoint then counted reports whose project_id equalled their own id. It
 * answered 200, the shape matched the contract, the numbers were small and
 * plausible, and 23 route tests passed: the fake database returns whatever the
 * fixture scripts, so it never renders SQL at all.
 *
 * `PgDialect.sqlToQuery` needs no database, which is the criterion CLAUDE.md
 * gives for putting a guarantee in vitest rather than in a manual gate.
 * Asserting the RENDERED TEXT, not a substring of the builder: `toContain` on
 * a fragment cannot see the difference between a qualified and an unqualified
 * comparison, which is the entire defect.
 *
 * The columns are IMPORTED from the route rather than rebuilt here. An earlier
 * version of this file declared its own copy of the same select,
 * which meant every guarantee below was about the copy: the route could have
 * gone back to a raw template, or dropped a correlation, and this file would
 * still have rendered the good version and passed.
 */
function render(query: {
  getSQL: () => Parameters<PgDialect["sqlToQuery"]>[0];
}) {
  return new PgDialect().sqlToQuery(query.getSQL());
}

const db = drizzle({ client: {} as never });

/**
 * The ONE subquery that carries `marker`, cut out of the statement.
 *
 * Without this, every assertion about the failed count was answered by the
 * ACTIVE count instead: both read `report_jobs`, so
 * `toContain('"report_jobs"."project_id" = "projects"."id"')` is satisfied by
 * either, and the obvious slice (from the marker to the end) starts AFTER the
 * correlation and so cannot hold one at all. Both halves of the first version
 * of this guard passed with the failed count's correlation removed entirely.
 */
function subqueryCarrying(text: string, marker: string) {
  const markerAt = text.indexOf(marker);
  expect(markerAt).toBeGreaterThan(-1);
  const start = text.lastIndexOf("(select count(*)", markerAt);
  expect(start).toBeGreaterThan(-1);
  // Balanced, not a literal `))`: the shipped form closes an `and(...)` group
  // and a hand-written template need not, so matching a doubled paren would
  // make this helper answer only for the shape it was written against.
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")" && --depth === 0) return text.slice(start, i + 1);
  }
  throw new Error("unbalanced subquery in the rendered statement");
}

const listQuery = db
  .select(projectColumns)
  .from(projectsTable)
  .orderBy(asc(projectsTable.name));

describe("the project counts, as SQL", () => {
  const { sql: text, params } = render(listQuery);

  it("correlates each subquery to projects with a QUALIFIED comparison", () => {
    expect(text).toContain('where "reports"."project_id" = "projects"."id"');
    expect(text).toContain('"report_jobs"."project_id" = "projects"."id"');
  });

  it("never compares two bare column names, which is the shape of the bug", () => {
    // The broken render was `where "project_id" = "id"`. Nothing else in this
    // statement legitimately compares two unqualified identifiers.
    expect(text).not.toMatch(/where "project_id" = "id"/);
    expect(text).not.toMatch(/"[a-z_]+" = "id"(?!\w)/);
  });

  it("counts with subqueries rather than joining, so the two cannot multiply", () => {
    // A join would put `reports` and `report_jobs` in the FROM list. Two counts
    // over one join multiply each other: 3 reports and 2 uploads reads as 6/6.
    const fromList = text.slice(text.lastIndexOf(" from "));
    expect(fromList).toContain('"projects"');
    expect(fromList).not.toContain("join");
  });

  it("binds the active statuses as parameters, not as a Postgres array", () => {
    // An array dropped straight into a template becomes one parameter holding
    // an array, so `status in $1` matches nothing and every count is 0.
    expect(params.slice(0, 2)).toEqual(["queued", "running"]);
    expect(text).toContain("in ($1, $2)");
  });

  it("correlates the FAILED count to projects, qualified like the other two", () => {
    // Third subquery over the same table as the active count, so it is the one
    // most exposed to the unqualified-render trap: both counts read
    // report_jobs, and a broken correlation on either produces a number that
    // still looks like a plausible count.
    //
    // Asserted INSIDE the failed subquery alone. Asserted over the whole
    // statement, the active count answers for it and the assertion holds with
    // this correlation deleted.
    const failedCount = subqueryCarrying(text, '"status" = $3');

    expect(failedCount).toContain(
      '"report_jobs"."project_id" = "projects"."id"',
    );
    expect(failedCount).not.toMatch(/"[a-z_]+" = "id"(?!\w)/);
  });

  it("counts the failed rows the delete sweeps, pinned to the literal status", () => {
    // The count the confirm panel reads and the delete's own `where` come from
    // one constant, so the constant cannot test its own value: mutating it to
    // "queued" would keep both sides agreeing and the whole suite green while
    // the panel counted live work and the delete swept it. The literal is
    // pinned HERE, where it is the rendered parameter rather than the symbol.
    expect(params).toContain("failed");
    expect(text).toContain('"status" = $3');
  });

  it("proves the guard is live: the hand-written form renders UNQUALIFIED inside a select", () => {
    // The version that shipped, kept as an executable demonstration so the
    // reason this file exists cannot rot into folklore.
    //
    // It has to be rendered INSIDE a `.select({...})`, which is the part that
    // makes this so easy to get wrong: the same fragment on its own renders
    // fully qualified. Drizzle strips qualification from a raw template only
    // when it is a selected field, so a probe that rendered the fragment alone
    // would have reported the code as correct.
    const broken = sql`(select count(*) from ${reportsTable} where ${reportsTable.projectId} = ${projectsTable.id})`;
    const inSelect = db
      .select({ id: projectsTable.id, broken })
      .from(projectsTable);

    expect(render(inSelect).sql).toContain('where "project_id" = "id"');
    // And the shipped form, through the same lens, does not.
    expect(render(listQuery).sql).not.toContain('where "project_id" = "id"');
  });

  it("proves the FAILED count's guard is live, through the same isolation", () => {
    // The demonstration above covers the reports count. This one covers the
    // third count specifically, because that is the one whose first guard was
    // vacuous: it is the only subquery that shares a TABLE with another, so a
    // statement-wide assertion about `report_jobs` is answered by the active
    // count no matter what the failed one does.
    const broken = sql`(select count(*) from ${reportJobsTable} where ${reportJobsTable.projectId} = ${projectsTable.id} and ${reportJobsTable.status} = 'failed')`;
    const inSelect = db
      .select({ id: projectsTable.id, activeUploadCount, broken })
      .from(projectsTable);

    const brokenFailed = subqueryCarrying(render(inSelect).sql, "'failed'");

    // The isolation is what makes this fail: the statement as a whole still
    // contains a qualified correlation, from the active count beside it.
    expect(brokenFailed).not.toContain(
      '"report_jobs"."project_id" = "projects"."id"',
    );
    expect(brokenFailed).toContain('where "project_id" = "id"');
  });
});
