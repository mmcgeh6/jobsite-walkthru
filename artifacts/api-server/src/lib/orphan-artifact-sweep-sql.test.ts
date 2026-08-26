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

  it("is anchored, so it cannot eat a middle segment", () => {
    // Without the `$` the expression removes the FIRST slash-delimited run it
    // finds, which for `<root>/report_x/frame_1.jpg` yields `<root>` and puts
    // the whole screenshots root into the keep set. Nothing would ever be
    // reclaimed and no counter would say so.
    const { sql: text } = dialect.sqlToQuery(
      dirExpr(findingsTable.screenshotPath),
    );
    expect(text).toContain("$'");
  });
});

describe("the three sources of the screenshot keep set", () => {
  it("reads finding screenshots, skipping the nulls", () => {
    const { sql: text, params } = findingScreenshotDirQuery().toSQL();
    expect(text).toBe(
      `select distinct regexp_replace("screenshot_path", '/[^/]*$', '') from "findings" where "findings"."screenshot_path" is not null`,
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

  it("reads the stored path, never a path rebuilt from a name", () => {
    // `pdfStorageFilename` embeds the project slug, so a rebuilt name diverges
    // the moment a jobsite is renamed. The stored column is the only thing that
    // stays true, which is the same reason `ensure-fresh-pdf.ts` keeps writing
    // to the recorded path instead of recomputing it.
    const { sql: text } = storedPdfPathQuery().toSQL();
    expect(text).toContain(`"pdf_path"`);
    expect(text).not.toContain("site-readiness");
  });
});
