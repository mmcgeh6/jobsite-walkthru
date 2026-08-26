import { describe, expect, it } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import { findingsTable } from "@workspace/db";
import {
  candidateDirQuery,
  dirExpr,
  findingScreenshotDirQuery,
  storedPdfPathQuery,
  survivingReportIdQuery,
} from "./orphan-artifact-sweep-boot";

/**
 * The statements the keep set is built from, rendered by the REAL dialect.
 *
 * No database, and none needed: `toSQL` is the same call drizzle makes on the
 * way to the driver, so what comes back is the text Postgres would receive.
 *
 * WHY THIS FILE EXISTS AT ALL, given the PGlite gate executes the same
 * statements: the gate is manual and nothing in CI runs it, while these
 * statements decide which of a client's jobsite pictures are about to be
 * deleted. A keep set that comes back one source short does not error. It
 * reclaims live media, logs the removal as a success, and the pictures cannot
 * be regenerated once the walkthrough video is gone.
 *
 * EVERY ASSERTION PINS THE WHOLE STATEMENT rather than a substring, which is
 * the correction `dropbox-sync-sql.test.ts` records: `toContain` cannot see an
 * operator, a unit, or a missing WHERE. There is one correct spelling of each of
 * these, so pinning it costs nothing.
 */
const dialect = new PgDialect();

describe("the directory expression", () => {
  it("strips exactly one trailing path segment", () => {
    const { sql: text } = dialect.sqlToQuery(
      dirExpr(findingsTable.screenshotPath),
    );
    expect(text).toBe(
      `regexp_replace("findings"."screenshot_path", '/[^/]*$', '')`,
    );
  });

  it("comes out UNQUALIFIED once it is a selected field, and that is on purpose", () => {
    // The trap CLAUDE.md records: drizzle renders a column inside a raw `sql`
    // template qualified on its own and UNQUALIFIED when the same fragment is a
    // selected field, so a probe that only does the first reports the code as
    // correct. It cost this repository a correlated subquery that counted rows
    // whose foreign key equalled their own id.
    //
    // Harmless here, and pinned rather than assumed so it stays harmless: every
    // statement below reads ONE table, so an unqualified column is unambiguous.
    // The day one of them gains a join, this assertion is what says the
    // expression has to be requalified first.
    const standalone = dialect.sqlToQuery(
      dirExpr(findingsTable.screenshotPath),
    ).sql;
    const selected = findingScreenshotDirQuery().toSQL().sql;
    expect(standalone).toContain(`"findings"."screenshot_path"`);
    expect(selected).toContain(`regexp_replace("screenshot_path"`);
    expect(selected).not.toContain(
      `regexp_replace("findings"."screenshot_path"`,
    );
  });

  // "is anchored" had its own test asserting the text contained two characters.
  // The byte-exact assertions above and below already fail on a dropped anchor,
  // in five places, so that test measured nothing the suite did not already
  // catch while reading as if the anchor had dedicated coverage. The anchor's
  // BEHAVIOUR, which is the part text cannot show, is pinned by the control in
  // gate section 14 that runs the unanchored spelling against Postgres.
});

describe("the three sources of the screenshot keep set", () => {
  it("reads ALL THREE finding path columns, and filters none of them out", () => {
    // Three, because the delete route already treats them as load-bearing
    // together: a guard omitting one would reclaim the only file a rotation can
    // be undone to. And no WHERE, because with three nullable columns a row
    // whose `screenshot_path` is null can still carry a non-null original, so
    // the old `IS NOT NULL` filter would now exclude rows that matter.
    const { sql: text, params } = findingScreenshotDirQuery().toSQL();
    expect(text).toBe(
      `select distinct regexp_replace("screenshot_path", '/[^/]*$', ''), regexp_replace("original_screenshot_path", '/[^/]*$', ''), regexp_replace("unrotated_screenshot_path", '/[^/]*$', '') from "findings"`,
    );
    expect(params).toEqual([]);
  });

  it("reads BOTH candidate columns, and filters none of them out", () => {
    // Two properties in one statement, and each has cost a bug elsewhere in
    // this repository. Reading only `path` assumes the full frame and its
    // thumbnail share a directory, which nothing enforces. Filtering on
    // `expires_at` or `reclaimed_at` would drop the report directory of a
    // report whose strips have expired but whose screenshots are still live.
    const { sql: text, params } = candidateDirQuery().toSQL();
    expect(text).toBe(
      `select distinct regexp_replace("path", '/[^/]*$', ''), regexp_replace("thumb_path", '/[^/]*$', '') from "finding_frame_candidates"`,
    );
    expect(params).toEqual([]);
  });

  it("reads every surviving report id, with no filter at all", () => {
    // `report_manual_<id>` is derivable, so it is decided by whether the report
    // EXISTS rather than by whether a row points into the folder. Deleting one
    // finding deliberately leaves its picture behind, so a live report can own
    // a manual folder nothing points into, and any WHERE clause here would
    // delete a PM's photographs.
    const { sql: text, params } = survivingReportIdQuery().toSQL();
    expect(text).toBe(`select "id" from "reports"`);
    expect(params).toEqual([]);
  });
});

describe("the PDF keep set", () => {
  it("reads the stored path of every report that has one", () => {
    const { sql: text, params } = storedPdfPathQuery().toSQL();
    expect(text).toBe(
      `select distinct "pdf_path" from "reports" where "reports"."pdf_path" is not null`,
    );
    expect(params).toEqual([]);
  });

  // "never a path rebuilt from a name" was asserted here as the rendered text
  // not containing a project slug. No reachable change to this statement can
  // put one there, so it could not fail; the risk it describes belongs to
  // `ensure-fresh-pdf.ts`, which keeps writing to the recorded path rather than
  // recomputing it, and is pinned by that module's own suite.
});
