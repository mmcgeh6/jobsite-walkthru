import { describe, it, expect, vi, beforeEach } from "vitest";

// What this file protects: the ONE mapping from stored rows to a rendered PDF.
//
// It had no test at all, and it is mocked out in all three suites that touch
// it, so nothing anywhere checked it. Its own doc comment calls it "the ONLY
// way a PDF gets built, including at report creation" — which is exactly why a
// silent mistake here reaches a general contractor through the document rather
// than through the screen, where somebody would notice.
//
// Two mappings in particular are load-bearing and were unguarded:
// findingOrder becoming displayOrder (the id-versus-position distinction this
// whole card exists to get right) and the ordering of findings, because the PDF
// numbers them "#1, #2, #3" and a document whose order differs from the web
// page is the quiet inconsistency this module was written to prevent.

const builderCalls: string[] = [];
let reportRows: unknown[] = [];
let findingRows: unknown[] = [];
let transactionConfig: unknown = null;

vi.mock("@workspace/db", () => {
  const fakeTable = (table: string, columns: string[]) =>
    Object.fromEntries([
      ["__table", table],
      ...columns.map((c) => [c, { __col: `${table}.${c}` }]),
    ]) as Record<string, never>;

  const reportsTable = fakeTable("reports", ["id", "projectId"]);
  const findingsTable = fakeTable("findings", [
    "id",
    "reportId",
    "findingOrder",
  ]);
  const projectsTable = fakeTable("projects", ["id", "name"]);

  // Two statements come through this chain in order: the report join, then the
  // findings. `select` with an argument is the report one (it projects
  // columns); the bare `select()` is the findings one.
  let statement = 0;
  const chain: Record<string, unknown> = {};
  const c = chain as {
    [k: string]: (...args: unknown[]) => unknown;
    then: (resolve: (v: unknown) => void) => void;
  };
  for (const m of ["select", "from", "innerJoin", "where", "orderBy"]) {
    c[m] = (...args: unknown[]) => {
      if (m === "select") statement += 1;
      const target = (args[0] as { __table?: string } | undefined)?.__table;
      let tag = m;
      if (target) tag += `:${target}`;
      // orderBy carries an SQL fragment; render enough of it to see the column
      // and the direction, which is the whole point of asserting on it.
      const rendered = args
        .map((arg) => {
          const chunks = (arg as { queryChunks?: unknown[] } | undefined)
            ?.queryChunks;
          if (!Array.isArray(chunks)) return "";
          return chunks
            .map((chunk) => {
              if (chunk && typeof chunk === "object") {
                const col = (chunk as { __col?: unknown }).__col;
                if (typeof col === "string") return col;
                const value = (chunk as { value?: unknown }).value;
                if (Array.isArray(value)) return value.join("");
              }
              return String(chunk);
            })
            .join("")
            .trim();
        })
        .filter(Boolean);
      if (rendered.length > 0) tag += `:${rendered.join(",")}`;
      builderCalls.push(tag);
      return c;
    };
  }
  c.then = (resolve: (v: unknown) => void) =>
    resolve(statement === 1 ? reportRows : findingRows);

  return {
    db: {
      transaction: async (fn: (tx: unknown) => unknown, config: unknown) => {
        transactionConfig = config;
        statement = 0;
        return fn(c);
      },
    },
    reportsTable,
    findingsTable,
    projectsTable,
    usersTable: fakeTable("users", ["id", "name"]),
  };
});

const { loadReportDocument } = await import("./report-document");

const report = {
  id: 5,
  projectId: 4,
  walkthroughDate: "January 15, 2026",
  summary: "The east bay slab is not cured.",
  overallStatus: "NOT READY",
  actionItemsForGc: ["Cure the slab"],
  revision: 3,
  updatedAt: new Date("2026-02-01T00:00:00Z"),
};

const finding = {
  id: 91,
  reportId: 5,
  findingOrder: 1,
  timestamp: "00:42",
  title: "Slab edge undercut",
  location: "East bay",
  description: "Undercut by two inches.",
  status: "NOT READY",
  trade: "Concrete",
  screenshotPath: "/data/frame_1.jpg",
  // 01:30Z is 8:30pm the PREVIOUS day in Houston. Chosen so the assertion
  // below fails against a mapper that reads this column in UTC, which is what
  // the process timezone is in production.
  createdAt: new Date("2026-01-16T01:30:00Z"),
};

beforeEach(() => {
  builderCalls.length = 0;
  transactionConfig = null;
  reportRows = [{ report, projectName: "Perry's - Katy" }];
  findingRows = [finding];
});

describe("loadReportDocument", () => {
  it("maps a finding's POSITION into displayOrder, not its row id", () => {
    // 91 and 1 are deliberately different. With both equal to 1 this assertion
    // would pass against a mapper that handed the renderer the row id, and the
    // PDF would print "#91" where the web page shows "#1".
    return loadReportDocument(5).then((document) => {
      expect(document?.findings[0].displayOrder).toBe(1);
      expect(document?.findings).not.toHaveProperty("0.id");
    });
  });

  it("carries every field the renderer prints", async () => {
    const document = await loadReportDocument(5);

    expect(document).toMatchObject({
      reportId: 5,
      projectName: "Perry's - Katy",
      walkthroughDate: "January 15, 2026",
      summary: "The east bay slab is not cured.",
      overallStatus: "NOT READY",
      actionItemsForGc: ["Cure the slab"],
      revision: 3,
      updatedAt: new Date("2026-02-01T00:00:00Z"),
    });
    expect(document?.findings[0]).toEqual({
      displayOrder: 1,
      timestamp: "00:42",
      title: "Slab edge undercut",
      location: "East bay",
      description: "Undercut by two inches.",
      status: "NOT READY",
      trade: "Concrete",
      screenshotPath: "/data/frame_1.jpg",
      addedOn: "2026-01-15",
    });
  });

  it("reads findings in finding_order, which is the within-group sequence", async () => {
    await loadReportDocument(5);

    // Since card 86bb8wwwz this is no longer the order the document is read in:
    // orderFindingsForDisplay groups by readiness status on top of it. It is
    // still asserted because an unordered read makes the within-group sequence
    // depend on whatever Postgres felt like returning.
    expect(builderCalls).toContain("orderBy:findings.findingOrder asc");
  });

  // Card 86bb8wwwz. The web app reads findings through a DIFFERENT query
  // (buildReportResponse in routes/reports.ts), so these expectations are
  // deliberately mirrored by "the detail response orders findings" in
  // reports-patch.test.ts, against the same fixture shape and the same expected
  // sequence. If one path drifts, one of the two goes red.
  describe("readiness ordering", () => {
    const row = (
      id: number,
      findingOrder: number,
      status: string,
      title: string,
    ) => ({ ...finding, id, findingOrder, status, title });

    beforeEach(() => {
      // Deliberately arriving in video order with the statuses interleaved,
      // which is what a real walkthrough produces.
      findingRows = [
        row(11, 1, "COMPLETE", "hood cleared"),
        row(12, 2, "NOT READY", "slab undercut"),
        row(13, 3, "PARTIALLY READY", "trim part-fitted"),
        row(14, 4, "COMPLETE", "gas line signed off"),
        row(15, 5, "NOT READY", "no handrail"),
      ];
    });

    it("groups NOT READY, then PARTIALLY READY, then COMPLETE", async () => {
      const document = await loadReportDocument(5);

      expect(document?.findings.map((f) => f.title)).toEqual([
        "slab undercut",
        "no handrail",
        "trim part-fitted",
        "hood cleared",
        "gas line signed off",
      ]);
    });

    it("renumbers displayOrder to the position after the sort", async () => {
      const document = await loadReportDocument(5);

      // The whole point of the change: display_order used to be finding_order
      // straight through, so these would read 2, 5, 3, 1, 4. Asserting the
      // pairs rather than just the numbers means a mapper that produced 1..n in
      // the WRONG order cannot pass.
      expect(document?.findings.map((f) => [f.displayOrder, f.title])).toEqual([
        [1, "slab undercut"],
        [2, "no handrail"],
        [3, "trim part-fitted"],
        [4, "hood cleared"],
        [5, "gas line signed off"],
      ]);
    });

    it("puts a finding whose status drifted out of the vocabulary first", async () => {
      findingRows = [
        row(11, 1, "COMPLETE", "hood cleared"),
        row(12, 2, "NOT STARTED", "drifted"),
        row(13, 3, "NOT READY", "slab undercut"),
      ];

      const document = await loadReportDocument(5);

      // Fail-safe, and the reason is in finding-order.ts: a drifted value that
      // means the opposite of done must not sort below COMPLETE in a document a
      // general contractor reads top down.
      expect(document?.findings.map((f) => f.title)).toEqual([
        "drifted",
        "slab undercut",
        "hood cleared",
      ]);
    });
  });

  it("reads both statements in ONE repeatable-read snapshot", async () => {
    await loadReportDocument(5);

    // Not decoration. A finding PATCH commits the finding text and the parent's
    // revision bump together, so a read that straddles it returns revision N
    // beside findings from N+1 and the PDF prints the wrong revision over the
    // new content.
    //
    // The isolation level is asserted explicitly because a bare transaction
    // would LOOK like a fix: Postgres defaults to READ COMMITTED, where every
    // statement takes a fresh snapshot and the tear survives untouched.
    expect(transactionConfig).toEqual({ isolationLevel: "repeatable read" });
  });

  it("filters the findings to this report", async () => {
    await loadReportDocument(5);
    expect(builderCalls).toContain("where:findings.reportId = 5");
  });

  it("returns null for a report that does not exist", async () => {
    reportRows = [];
    expect(await loadReportDocument(5)).toBeNull();
  });

  it("returns a report with no findings rather than failing", async () => {
    // A fully ready site is a legitimate outcome, and the pipeline already
    // guards the insert for it.
    findingRows = [];
    const document = await loadReportDocument(5);
    expect(document?.findings).toEqual([]);
  });
});
