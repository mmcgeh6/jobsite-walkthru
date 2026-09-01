import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import express from "express";
import request from "supertest";
import fs from "fs";
import os from "os";
import path from "path";

// What this file protects: DELETE /:reportId/findings/:findingId, card 86bb8wx7f,
// the first destructive write a person drives directly in this product.
//
// Four things it pins, and every one of them is silent in production if it
// breaks:
//
//  - The report_id term on the delete. Without it, /reports/3/findings/91
//    deletes report 5's finding and answers 200. On the PATCH route the same
//    omission is an edit landing on the wrong document; here it is a row that
//    cannot be brought back.
//  - The rollback on a finding that does not exist. Committing the parent's
//    revision bump for a delete that deleted nothing invalidates the stored PDF
//    of a report that never changed, and hands a general contractor a document
//    whose revision moved for no reason. A PM tapping Delete twice on a slow
//    connection reaches this, so it is the common path rather than an edge one.
//  - The guard living in the WHERE. A read-then-compare leaves a window for
//    somebody else's edit to land between the read and the delete.
//  - The transaction around both writes. Committing one without the other is
//    the second bullet arrived at from a different direction.
//
// It records the VALUES bound into each condition, not just the columns, for
// the same reason reports-patch.test.ts does: column names cannot tell
// `findings.id = 91` from `findings.id = 3`.

let queryResults: unknown[][] = [];
let queryIndex = 0;
let returningResults: unknown[][] = [];
let returningIndex = 0;
const builderCalls: string[] = [];
const setValues: Array<{ chain: string; values: Record<string, unknown> }> = [];

// Lifted from reports-patch.test.ts; see the long comment there for why each
// branch exists and which drizzle internals it depends on.
const describeCondition = (condition: unknown): string => {
  const chunks = (condition as { queryChunks?: unknown[] } | undefined)
    ?.queryChunks;
  if (!Array.isArray(chunks)) return "";
  return chunks
    .map((chunk) => {
      if (chunk !== null && typeof chunk === "object") {
        const col = (chunk as { __col?: unknown }).__col;
        if (typeof col === "string") return col;
        const value = (chunk as { value?: unknown }).value;
        if (Array.isArray(value)) return value.join("");
        return describeCondition(chunk);
      }
      return typeof chunk === "string" ? `'${chunk}'` : String(chunk);
    })
    .join("")
    .trim();
};

vi.mock("../lib/gemini", () => ({ analyzeVideo: vi.fn() }));
vi.mock("../lib/frame-extractor", () => ({
  getVideoDuration: vi.fn(),
  getVideoCreationDate: vi.fn(async () => null),
  extractFrame: vi.fn(),
}));
vi.mock("../lib/pdf-generator", () => ({ generatePdf: vi.fn() }));
vi.mock("../lib/ensure-fresh-pdf", () => ({
  ensureFreshPdf: vi.fn(async () => null),
}));

vi.mock("@workspace/db", async () => {
  // The two constants below come from the REAL schema rather than a copy.
  // `@workspace/db` itself throws without a database and opens a pool, which
  // is why this factory exists; its `./schema` subpath does neither, so the
  // values can be imported instead of retyped. A literal here cannot be
  // checked by anything: nothing typechecks a mock factory, and a stale copy
  // does not crash, it just makes every test in this file agree with itself
  // about a threshold the product no longer uses.
  const schema = await import("@workspace/db/schema");
  const fakeTable = (table: string, columns: string[]) =>
    Object.fromEntries([
      ["__table", table],
      ...columns.map((c) => [c, { __col: `${table}.${c}` }]),
    ]) as Record<string, never>;

  const reportsTable = fakeTable("reports", [
    "id",
    "createdBy",
    "projectId",
    "createdAt",
    "overallStatus",
    "pdfPath",
    "revision",
    "updatedAt",
    "updatedBy",
  ]);
  const findingsTable = fakeTable("findings", [
    "id",
    "reportId",
    "findingOrder",
    "title",
    "status",
    "screenshotPath",
  ]);
  const usersTable = fakeTable("users", ["id", "name"]);
  const projectsTable = fakeTable("projects", ["id", "name"]);
  const reportJobsTable = fakeTable("report_jobs", ["id", "status"]);

  // "delete" is in this list and is not in reports-patch.test.ts's copy. That
  // is the whole reason this file has its own harness rather than borrowing
  // that one: a chain with no delete() method throws rather than recording, so
  // the route under test could not run at all.
  const BUILDER_METHODS = [
    "select",
    "selectDistinct",
    "from",
    "where",
    "leftJoin",
    "innerJoin",
    "limit",
    "groupBy",
    "orderBy",
    "update",
    "insert",
    "delete",
  ];

  // Two chains. Sharing one object makes db and tx literally the same thing, so
  // moving a write out of the transaction would change nothing any assertion
  // can see.
  const makeChain = (prefix: string) => {
    const chain: Record<string, unknown> = {};
    const c = chain as {
      [k: string]: (...args: unknown[]) => unknown;
      then: (resolve: (v: unknown) => void) => void;
    };
    for (const m of BUILDER_METHODS) {
      c[m] = (...args: unknown[]) => {
        const target = (args[0] as { __table?: string } | undefined)?.__table;
        let tag = `${prefix}${m}`;
        if (target) tag += `:${target}`;
        const conditions = (target ? args.slice(1) : args)
          .map(describeCondition)
          .filter((text) => text !== "");
        if (conditions.length > 0) tag += `:${conditions.join(",")}`;
        else if (m === "where") tag += ":<none>";
        builderCalls.push(tag);
        return c;
      };
    }
    c.set = (...args: unknown[]) => {
      builderCalls.push(`${prefix}set`);
      setValues.push({
        chain: prefix,
        values: args[0] as Record<string, unknown>,
      });
      return c;
    };
    c.returning = () => returningResults[returningIndex++] ?? [];
    c.then = (resolve: (v: unknown) => void) =>
      resolve(queryResults[queryIndex++] ?? []);
    return c;
  };

  const c = makeChain("");
  const tx = makeChain("tx:");

  return {
    // The route reads a finding's alternate frames alongside its findings, so a
    // fake without this table makes eq()/inArray() compare undefined and every
    // detail request 500s. Columns only: no test here asserts on frames, and
    // the availability logic is pinned in frame-availability.test.ts against
    // the real function rather than through a fake that would answer whatever
    // its fixture invented.
    findingFrameCandidatesTable: fakeTable("finding_frame_candidates", [
      "findingId",
      "expiresAt",
    ]),
    // Read by buildReportResponse inside the detail snapshot. Columns only:
    // no test in this file asserts on abandoned copies, and the clearing rule
    // is a SQL predicate a recording fake cannot evaluate, so it is pinned in
    // the rendered-SQL test and the PGlite gate instead of being invented here.
    reportAbandonedDeliveriesTable: fakeTable("report_abandoned_deliveries", [
      "reportId",
      "dropboxPath",
      "deliveredAt",
      "abandonedAt",
    ]),
    db: {
      select: (...args: unknown[]) => c.select(...args),
      selectDistinct: (...args: unknown[]) => c.selectDistinct(...args),
      insert: (...args: unknown[]) => c.insert(...args),
      update: (...args: unknown[]) => c.update(...args),
      delete: (...args: unknown[]) => c.delete(...args),
      transaction: async (fn: (tx: unknown) => unknown) => {
        builderCalls.push("transaction");
        return fn(tx);
      },
    },
    reportsTable,
    findingsTable,
    usersTable,
    projectsTable,
    reportDropboxSyncsTable: fakeTable("report_dropbox_syncs", ["reportId"]),
    // Added when the report read path gained the Dropbox delivery status. The
    // route imports this table, so a mock without it makes eq() compare
    // undefined and every detail request 500s.
    //
    // The cap mirrors the schema's own MAX_PERMANENT_SYNC_FAILURES. No test in
    // this file reaches it: they queue no sync row, so the state derives from a
    // null and the cap is never compared. Its real coverage is
    // dropbox-sync-state.test.ts, which imports the constant rather than
    // repeating it.
    MAX_PERMANENT_SYNC_FAILURES: schema.MAX_PERMANENT_SYNC_FAILURES,
    SYNC_FAILURES_BEFORE_NOT_RECOVERING:
      schema.SYNC_FAILURES_BEFORE_NOT_RECOVERING,
    reportJobsTable,
  };
});

let app: express.Express;
let tempDataDir: string;

beforeAll(async () => {
  tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "delete-finding-test-"));
  process.env.DATA_DIR = tempDataDir;
  const router = (await import("./reports")).default;
  app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { log: Record<string, () => void> }).log = {
      info: () => {},
      warn: () => {},
      error: () => {},
      debug: () => {},
    };
    next();
  });
  app.use(router);
});

beforeEach(() => {
  queryResults = [];
  queryIndex = 0;
  returningResults = [];
  returningIndex = 0;
  builderCalls.length = 0;
  setValues.length = 0;
});

const reportRow = {
  id: 5,
  projectId: 4,
  walkthroughDate: null,
  summary: "summary",
  overallStatus: "NOT READY",
  actionItemsForGc: [],
  pdfPath: "/data/report-5.pdf",
  createdBy: 3,
  createdAt: new Date("2026-01-01T00:00:00Z"),
  revision: 3,
  updatedAt: new Date("2026-02-01T00:00:00Z"),
};

/** The rows buildReportResponse reads after a successful delete. */
const responseRows = () => [
  [{ report: reportRow, ownerName: "Garrett Harman", projectName: "Perry's" }],
  [], // findings
  // The abandoned-copies read, which buildReportResponse runs inside the same
  // snapshot. Positional, like every other row here: leaving it out does not
  // fail loudly, it shifts every later fixture by one and the detail response
  // starts answering with the wrong statement's rows.
  [], // abandoned copies
];

/** Both writes succeeded: the parent bump, then the finding delete. */
const bothWritesSucceed = () => [
  [{ id: 5 }],
  [
    {
      id: 91,
      title: "Slab undercut",
      status: "NOT READY",
      screenshotPath: null,
    },
  ],
];

const setOn = (chain: string) =>
  setValues.find((entry) => entry.chain === chain)?.values;

describe("DELETE /:reportId/findings/:findingId", () => {
  it("deletes the finding named in the URL, scoped to the report in the URL", async () => {
    returningResults = bothWritesSucceed();
    queryResults = responseRows();

    const res = await request(app)
      .delete("/5/findings/91")
      .send({ expected_revision: 2 });

    expect(res.status).toBe(200);

    // Scoped to the DELETE chain, not asserted against the whole tape. The
    // read that follows emits its own where: calls with the same report id, so
    // a contains-check would stay green with the delete's filter removed
    // entirely, which deletes every finding in the table.
    const deleteAt = builderCalls.indexOf("tx:delete:findings");
    expect(deleteAt).toBeGreaterThanOrEqual(0);
    const whereAfterDelete = builderCalls
      .slice(deleteAt)
      .find((call) => call.startsWith("tx:where:"));
    // Both id terms, with their VALUES. A tag naming only the columns would
    // pass just as happily against `findings.id = 3`.
    expect(whereAfterDelete).toBe(
      "tx:where:(findings.id = 91 and findings.reportId = 5)",
    );
  });

  it("refuses to delete through another report's URL", async () => {
    // The finding exists, but under report 5. Asking for it under report 3 must
    // not reach it. The route expresses that as a report_id term rather than a
    // pre-read, so what this asserts is that the term carries the URL's report.
    returningResults = [[{ id: 3 }], []];

    const res = await request(app)
      .delete("/3/findings/91")
      .send({ expected_revision: 2 });

    expect(res.status).toBe(404);
    const deleteAt = builderCalls.indexOf("tx:delete:findings");
    expect(deleteAt).toBeGreaterThanOrEqual(0);
    expect(
      builderCalls.slice(deleteAt).find((call) => call.startsWith("tx:where:")),
    ).toBe("tx:where:(findings.id = 91 and findings.reportId = 3)");
    // And never against report 5, which is where the row actually lives.
    expect(
      builderCalls.some((call) => call.includes("findings.reportId = 5")),
    ).toBe(false);
  });

  it("bumps the parent revision, so the stored PDF stops being considered fresh", async () => {
    returningResults = bothWritesSucceed();
    queryResults = responseRows();

    await request(app).delete("/5/findings/91").send({ expected_revision: 2 });

    const written = setOn("tx:");
    expect(written).toBeDefined();
    // Incremented in SQL, never read-modify-write: two deletes racing would
    // otherwise both read 2 and both write 3, so one of the two would never
    // trigger a PDF rebuild.
    expect(typeof written?.revision).not.toBe("number");
    expect(describeCondition(written?.revision)).toBe("reports.revision + 1");
  });

  it("moves updated_at from the DATABASE clock, because the rebuilt PDF prints it", async () => {
    returningResults = bothWritesSucceed();
    queryResults = responseRows();

    await request(app).delete("/5/findings/91").send({ expected_revision: 2 });

    const written = setOn("tx:");
    // A skewed API clock would otherwise make revision 4 look older than
    // revision 3 on two documents a general contractor holds side by side. The
    // UTC cast is asserted too: the column is naive, so a bare `now()` is
    // stored through the session time zone and read back as UTC by delivery.
    expect(written?.updatedAt).not.toBeInstanceOf(Date);
    expect(describeCondition(written?.updatedAt)).toBe(
      "(now() AT TIME ZONE 'UTC')",
    );
  });

  it("guards on the expected revision inside the WHERE, not by reading it first", async () => {
    returningResults = bothWritesSucceed();
    queryResults = responseRows();

    await request(app).delete("/5/findings/91").send({ expected_revision: 2 });

    const updateAt = builderCalls.indexOf("tx:update:reports");
    expect(updateAt).toBeGreaterThanOrEqual(0);
    const whereAfterUpdate = builderCalls
      .slice(updateAt)
      .find((call) => call.startsWith("tx:where:"));
    // Both terms, with the VALUE 2 in the condition. A read-then-compare would
    // leave a window for somebody else's edit to land between the read and the
    // delete, which is the entire race this closes. Dropping the id term
    // instead rewrites every report in the table.
    expect(whereAfterUpdate).toBe(
      "tx:where:(reports.id = 5 and reports.revision = 2)",
    );
  });

  it("answers 409 and deletes nothing when the report moved on", async () => {
    // The guarded bump matches no rows.
    returningResults = [[]];

    const res = await request(app)
      .delete("/5/findings/91")
      .send({ expected_revision: 2 });

    expect(res.status).toBe(409);
    // Not merely "no 200": the delete must never have been attempted.
    expect(builderCalls.some((call) => call.startsWith("tx:delete"))).toBe(
      false,
    );
  });

  it("answers 404 and rolls the revision bump back when the finding is not there", async () => {
    // Parent bump succeeds, delete matches nothing. This is the two-taps case.
    returningResults = [[{ id: 5 }], []];
    // The rows a successful read WOULD find, supplied deliberately.
    //
    // Without them this test passed for the wrong reason and a mutation proved
    // it: with the rollback deleted entirely, the route ran on to
    // buildReportResponse, found no rows because none had been supplied, and
    // answered the same 404 from a completely different branch. The assertion
    // was satisfied by the bug it was written to catch. Supplying the rows
    // means a 404 can now only come from the rollback, because the read would
    // otherwise have answered 200.
    queryResults = responseRows();

    const res = await request(app)
      .delete("/5/findings/91")
      .send({ expected_revision: 2 });

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "Finding not found" });
  });

  it("does not read the report back after a delete that deleted nothing", async () => {
    returningResults = [[{ id: 5 }], []];
    queryResults = responseRows();

    await request(app).delete("/5/findings/91").send({ expected_revision: 2 });

    // The same guarantee as the test above, stated so it cannot be satisfied by
    // a status code: the transaction threw, so nothing downstream of it ran.
    // Committing the bump here would invalidate the stored PDF of a report that
    // never changed.
    expect(builderCalls.some((call) => call.startsWith("tx:select"))).toBe(
      false,
    );
    expect(builderCalls.some((call) => call.startsWith("select"))).toBe(false);
  });

  it("does both writes inside one transaction, never against the outer connection", async () => {
    returningResults = bothWritesSucceed();
    queryResults = responseRows();

    await request(app).delete("/5/findings/91").send({ expected_revision: 2 });

    expect(builderCalls).toContain("transaction");
    // Every write is tx-prefixed. If either moved outside, one could commit
    // without the other and the report would disagree with its own PDF.
    expect(builderCalls.some((call) => call === "update:reports")).toBe(false);
    expect(builderCalls.some((call) => call === "delete:findings")).toBe(false);
    expect(builderCalls).toContain("tx:update:reports");
    expect(builderCalls).toContain("tx:delete:findings");
  });

  it("answers the whole report, not a bare acknowledgement", async () => {
    returningResults = bothWritesSucceed();
    queryResults = responseRows();

    const res = await request(app)
      .delete("/5/findings/91")
      .send({ expected_revision: 2 });

    expect(res.status).toBe(200);
    // A 204 would leave the client guessing at both the new revision and the
    // renumbered positions, which is exactly what a delete changes.
    expect(res.body.id).toBe(5);
    expect(res.body).toHaveProperty("findings");
    expect(res.body.revision).toBe(3);
  });

  it("accepts a body carrying only expected_revision, unlike the PATCH routes", async () => {
    returningResults = bothWritesSucceed();
    queryResults = responseRows();

    const res = await request(app)
      .delete("/5/findings/91")
      .send({ expected_revision: 2 });

    // On a patch this body asks for nothing to change and is a 400. Here it is
    // the entire request, which is why the route registers no controlKeys.
    expect(res.status).toBe(200);
  });

  it("rejects a body with no expected_revision", async () => {
    const res = await request(app).delete("/5/findings/91").send({});

    expect(res.status).toBe(400);
    // Nothing may be written on the way to that 400.
    expect(builderCalls.some((call) => call.startsWith("tx:"))).toBe(false);
  });

  it("rejects a body naming a field this operation does not take", async () => {
    const res = await request(app)
      .delete("/5/findings/91")
      .send({ expected_revision: 2, title: "sneaking an edit in" });

    expect(res.status).toBe(400);
    expect(builderCalls.some((call) => call.startsWith("tx:"))).toBe(false);
  });

  it("rejects a revision of zero, which no report ever has", async () => {
    const res = await request(app)
      .delete("/5/findings/91")
      .send({ expected_revision: 0 });

    expect(res.status).toBe(400);
    expect(builderCalls.some((call) => call.startsWith("tx:"))).toBe(false);
  });

  it("rejects ids that only start with digits", async () => {
    const res = await request(app)
      .delete("/5abc/findings/91")
      .send({ expected_revision: 2 });

    expect(res.status).toBe(400);
    expect(builderCalls.some((call) => call.startsWith("tx:"))).toBe(false);
  });

  it("rejects a finding id that only starts with digits", async () => {
    const res = await request(app)
      .delete("/5/findings/91abc")
      .send({ expected_revision: 2 });

    expect(res.status).toBe(400);
    expect(builderCalls.some((call) => call.startsWith("tx:"))).toBe(false);
  });

  it("does not delete the finding's screenshot from disk", async () => {
    // The fixture is LINKED to the row under test, through the same
    // screenshotPath the route now reads back from the DELETE. An earlier
    // version of this test wrote a file at a path nothing in the request could
    // reach, so an implementation that unlinked the frame would have left that
    // file alone and this test would have stayed green while failing to
    // protect anything. Found by the review's testing specialist, and it is
    // the same hollow shape this repo has hit before.
    const frame = path.join(tempDataDir, "frame_1.jpg");
    fs.writeFileSync(frame, "jpeg bytes");
    returningResults = [
      [{ id: 5 }],
      [
        {
          id: 91,
          title: "Slab undercut",
          status: "NOT READY",
          screenshotPath: frame,
        },
      ],
    ];
    queryResults = responseRows();

    await request(app).delete("/5/findings/91").send({ expected_revision: 2 });

    // The frame survives on purpose. It is not reachable through the API any
    // more (the screenshot route authorizes against a finding row that is now
    // gone), but destroying it on a mistaken tap that has no undo is the more
    // expensive wrong answer.
    expect(fs.existsSync(frame)).toBe(true);
  });

  it("proves that assertion can fail, so the negative above means something", () => {
    // A negative assertion needs a live recorder. This is the control: the same
    // existsSync check, against a file something DID unlink. Without it,
    // "the frame survives" is indistinguishable from "the test looked at the
    // wrong path", which is exactly how the earlier version passed.
    const control = path.join(tempDataDir, "control_frame.jpg");
    fs.writeFileSync(control, "jpeg bytes");
    expect(fs.existsSync(control)).toBe(true);
    fs.unlinkSync(control);
    expect(fs.existsSync(control)).toBe(false);
  });

  it("records what was destroyed, because nothing else will", async () => {
    const frame = path.join(tempDataDir, "frame_9.jpg");
    returningResults = [
      [{ id: 5 }],
      [
        {
          id: 91,
          title: "Slab undercut",
          status: "NOT READY",
          screenshotPath: frame,
        },
      ],
    ];
    queryResults = responseRows();

    const logged: Array<Record<string, unknown>> = [];
    const app2 = express();
    app2.use(express.json());
    app2.use((req, _res, next) => {
      (req as unknown as { log: Record<string, unknown> }).log = {
        info: (obj: Record<string, unknown>) => logged.push(obj),
        warn: () => {},
        error: () => {},
        debug: () => {},
      };
      next();
    });
    app2.use((await import("./reports")).default);

    await request(app2).delete("/5/findings/91").send({ expected_revision: 2 });

    // reports.updated_by is overwritten by the next edit and the request
    // serializer carries no user, so this line is the only lasting record of
    // an irreversible write on a client jobsite record.
    const audit = logged.find((entry) => entry.findingId === 91);
    expect(audit).toMatchObject({
      reportId: 5,
      findingId: 91,
      deletedTitle: "Slab undercut",
      deletedStatus: "NOT READY",
      orphanedScreenshot: frame,
    });
  });

  it("rejects a non-integer expected_revision as a 400, not a 500", async () => {
    // orval drops `type: integer`, so the generated body schema is
    // zod.number().min(1) and 3.5 validates. It would then reach the int4
    // column, Postgres would raise rather than match no rows, and a malformed
    // request would be recorded as a server fault on the one route that cannot
    // be undone. Same argument parsePathId already makes for the URL ids.
    const res = await request(app)
      .delete("/5/findings/91")
      .send({ expected_revision: 3.5 });

    expect(res.status).toBe(400);
    expect(builderCalls.some((call) => call.startsWith("tx:"))).toBe(false);
  });

  it("rejects an expected_revision above int4, also as a 400", async () => {
    const res = await request(app)
      .delete("/5/findings/91")
      .send({ expected_revision: 2147483648 });

    expect(res.status).toBe(400);
    expect(builderCalls.some((call) => call.startsWith("tx:"))).toBe(false);
  });
});
