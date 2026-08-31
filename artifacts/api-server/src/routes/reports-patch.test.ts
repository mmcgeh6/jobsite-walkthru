import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import express from "express";
import request from "supertest";
import fs from "fs";
import os from "os";
import path from "path";

// What this file protects: the two PATCH routes, which are the first write path
// in this product that a person drives directly.
//
// Three of the things it pins are silent in production if they break:
//
//  - The revision bump. If an edit lands without it, the stored PDF still
//    matches the recorded pdf_revision, so the download route considers it
//    fresh for ever and hands a general contractor a document that disagrees
//    with the app. Nothing errors, nothing logs.
//  - The report_id term on the finding update. Without it, /reports/3/findings/91
//    edits report 5's finding and answers 200.
//  - The transaction around the finding write and its parent's revision bump.
//    Committing one without the other is the first bullet again, arrived at
//    from a different direction.
//
// It records the VALUES bound into each condition, not just the columns, for
// the same reason reports-filters.test.ts does: column names cannot tell
// `findings.id = 91` from `findings.id = 3`.

let queryResults: unknown[][] = [];
let queryIndex = 0;
let returningResults: unknown[][] = [];
let returningIndex = 0;
const builderCalls: string[] = [];
/** Every object handed to .set(), in order, tagged with the chain that took it. */
const setValues: Array<{ chain: string; values: Record<string, unknown> }> = [];

// Renders a drizzle condition as readable text, values included. Lifted from
// reports-filters.test.ts; see the long comment there for why each branch
// exists and which drizzle internals it depends on.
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
  // Returns null: "the file carried no date", which is the pre-card
  // behaviour and keeps these tests asserting what they were written for.
  getVideoCreationDate: vi.fn(async () => null),
  extractFrame: vi.fn(),
}));
vi.mock("../lib/pdf-generator", () => ({ generatePdf: vi.fn() }));
vi.mock("../lib/ensure-fresh-pdf", () => ({
  ensureFreshPdf: vi.fn(async () => null),
}));

const { ensureFreshPdf } = await import("../lib/ensure-fresh-pdf");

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
  ]);
  const findingsTable = fakeTable("findings", [
    "id",
    "reportId",
    "findingOrder",
  ]);
  const usersTable = fakeTable("users", ["id", "name"]);
  const projectsTable = fakeTable("projects", ["id", "name"]);
  const reportJobsTable = fakeTable("report_jobs", ["id", "status"]);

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
  ];

  // Two chains, for the same reason reports-ownership.test.ts has two: sharing
  // one object makes db and tx literally the same thing, so moving a write out
  // of the transaction changes nothing any assertion can see.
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
    // set() is captured by VALUE, not just by name. The whole question these
    // tests answer is which columns an edit writes and what it writes into
    // them, and a tag that says "set happened" answers none of it.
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
  // DATA_DIR reached THROUGH A SYMLINK, the same way ensure-fresh-pdf.test.ts
  // does it, and for a reason this file learned the hard way rather than
  // inherited. The descriptor counts below compare against /proc/self/fd, which
  // reports the REAL path of an open file. On a host where the temp directory
  // is itself a link, which is macOS and any TMPDIR pointing through one, a
  // lexical comparison matches nothing and every count is zero, so the
  // assertions pass with a descriptor leaking on every download. Routing the
  // root through a link means that mistake fails here, on Linux, instead of
  // waiting for somebody else's machine.
  const realTempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "patch-test-"));
  tempDataDir = path.join(
    path.dirname(realTempDataDir),
    `${path.basename(realTempDataDir)}-link`,
  );
  fs.symlinkSync(realTempDataDir, tempDataDir, "dir");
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
  vi.mocked(ensureFreshPdf).mockClear();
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
  revision: 2,
  updatedAt: new Date("2026-02-01T00:00:00Z"),
};

/** The rows buildReportResponse reads after a successful write. */
const responseRows = () => [
  [{ report: reportRow, ownerName: "Garrett Harman", projectName: "Perry's" }],
  [], // findings
  // The abandoned-copies read, which buildReportResponse runs inside the same
  // snapshot. Positional, like every other row here: leaving it out does not
  // fail loudly, it shifts every later fixture by one and the detail response
  // starts answering with the wrong statement's rows.
  [], // abandoned copies
];

const setOn = (chain: string) =>
  setValues.find((entry) => entry.chain === chain)?.values;

describe("PATCH /:reportId", () => {
  it("writes only the fields the caller sent", async () => {
    returningResults = [[{ id: 5 }]];
    queryResults = responseRows();

    const res = await request(app)
      .patch("/5")
      .send({ expected_revision: 2, summary: "The east bay slab is cured." });

    expect(res.status).toBe(200);

    const written = setOn("");
    expect(written?.summary).toBe("The east bay slab is cured.");
    // The absent ones must not appear at all. A `{ ...patch }` spread would put
    // them in as explicit undefined, which drizzle happens to ignore today, so
    // this pins the behaviour rather than the accident.
    expect(written).not.toHaveProperty("overallStatus");
    expect(written).not.toHaveProperty("actionItemsForGc");
    expect(written).not.toHaveProperty("walkthroughDate");
  });

  it("increments the revision in SQL rather than reading and writing it", async () => {
    returningResults = [[{ id: 5 }]];
    queryResults = responseRows();

    await request(app)
      .patch("/5")
      .send({ expected_revision: 2, summary: "corrected" });

    const written = setOn("");
    // A plain number here would mean the route read the revision first and
    // wrote back a value it computed, so two edits arriving together would both
    // read 2 and both write 3: one of the two changes would never trigger a PDF
    // rebuild.
    expect(typeof written?.revision).not.toBe("number");
    expect(describeCondition(written?.revision)).toBe("reports.revision + 1");
  });

  it("moves updated_at from the DATABASE clock, because a rebuilt PDF prints it", async () => {
    returningResults = [[{ id: 5 }]];
    queryResults = responseRows();

    await request(app)
      .patch("/5")
      .send({ expected_revision: 2, summary: "corrected" });

    // The database clock, not `new Date()`. The column default and the
    // migration backfill both come from Postgres, and this value is printed on
    // the PDF beside the revision, so an API clock that has stepped (or a
    // second instance with a different one) could make revision 3 carry an
    // earlier timestamp than revision 2 and read as the older document.
    //
    // AND THE UTC CAST, not a bare `now()`, which this asserted until the
    // convention landed. `now()` is a `timestamptz` and the column is naive, so
    // a bare one is stored through the SESSION time zone while delivery reads
    // it back as UTC. Asserting only "a database clock" passes on the spelling
    // that reintroduces that.
    const written = setOn("");
    expect(written?.updatedAt).not.toBeInstanceOf(Date);
    expect(describeCondition(written?.updatedAt)).toBe(
      "(now() AT TIME ZONE 'UTC')",
    );
  });

  it("filters the update to the report in the URL", async () => {
    returningResults = [[{ id: 5 }]];
    queryResults = responseRows();

    await request(app)
      .patch("/5")
      .send({ expected_revision: 2, summary: "corrected" });

    // Scoped to the UPDATE chain, not asserted against the whole tape.
    //
    // The first version of this test just checked that the tape CONTAINED
    // "where:reports.id = 5", which buildReportResponse also emits from its own
    // SELECT moments later. Deleting the filter from the UPDATE therefore left
    // all 18 tests green, and a missing WHERE on an UPDATE rewrites every report
    // in the table. Proven hollow by the review's mutation run.
    //
    // The read now happens inside a transaction, so its calls carry the tx:
    // prefix and the bare-chain window between update:reports and set belongs
    // to the write alone.
    const updateAt = builderCalls.indexOf("update:reports");
    expect(updateAt).toBeGreaterThanOrEqual(0);
    const whereAfterUpdate = builderCalls
      .slice(updateAt)
      .find((call) => call.startsWith("where:"));
    // Both terms: the row being written AND the revision it is allowed to be
    // written from. Dropping either is a different bug (rewriting every report,
    // or overwriting somebody else's edit) and both are silent.
    expect(whereAfterUpdate).toBe(
      "where:(reports.id = 5 and reports.revision = 2)",
    );
  });

  it("clears walkthrough_date when sent an explicit null", async () => {
    returningResults = [[{ id: 5 }]];
    queryResults = responseRows();

    const res = await request(app)
      .patch("/5")
      .send({ expected_revision: 2, walkthrough_date: null });

    expect(res.status).toBe(200);
    // null, not undefined and not absent. drizzle drops undefined from a .set(),
    // so a route that collapsed the two would silently make the field
    // unclearable while still answering 200.
    expect(setOn("")).toHaveProperty("walkthroughDate", null);
  });

  it("answers the report as it now stands, not a bare acknowledgement", async () => {
    returningResults = [[{ id: 5 }]];
    queryResults = responseRows();

    const res = await request(app)
      .patch("/5")
      .send({ expected_revision: 2, summary: "corrected" });

    expect(res.body.id).toBe(5);
    expect(res.body.revision).toBe(2);
    expect(res.body.updated_at).toBe("2026-02-01T00:00:00.000Z");
    expect(res.body.project_name).toBe("Perry's");
  });

  it("404s an unknown report without writing a response body from nothing", async () => {
    returningResults = [[]]; // the UPDATE matched no row

    const res = await request(app)
      .patch("/9999")
      .send({ expected_revision: 2, summary: "x" });

    expect(res.status).toBe(404);
    // The second half of this test's name. A route that fell through into
    // buildReportResponse on a report that does not exist would answer 404 too,
    // so the status alone proves nothing about what it did on the way there.
    expect(res.body).toEqual({ error: "Report not found" });
    expect(builderCalls.some((call) => call.startsWith("transaction"))).toBe(
      false,
    );
  });

  it("rejects a body with no usable fields", async () => {
    const res = await request(app).patch("/5").send({ expected_revision: 2 });

    expect(res.status).toBe(400);
    // Nothing reached the database. A 400 that still ran the UPDATE would have
    // burned a revision on a request it rejected.
    expect(builderCalls).toHaveLength(0);
  });

  it("rejects a status outside the agreed vocabulary", async () => {
    const res = await request(app)
      .patch("/5")
      .send({ expected_revision: 2, overall_status: "NEEDS ATTENTION" });

    expect(res.status).toBe(400);
    expect(builderCalls).toHaveLength(0);
  });

  it("rejects a non-integer expected_revision as a 400, not a 500", async () => {
    // orval drops `type: integer` when it generates the body schema, so 3.5
    // validates, reaches an int4 column and makes Postgres raise. That error is
    // not a RollbackWith, so it escapes to the route's catch and is answered as
    // a 500: a malformed request recorded as a server fault. Found by review on
    // the delete route and fixed on all four writes that carry a revision.
    const res = await request(app)
      .patch("/5")
      .send({ expected_revision: 3.5, summary: "corrected" });

    expect(res.status).toBe(400);
    expect(builderCalls.some((call) => call.startsWith("tx:"))).toBe(false);
  });

  it("rejects an expected_revision above int4, also as a 400", async () => {
    const res = await request(app)
      .patch("/5")
      .send({ expected_revision: 2147483648, summary: "corrected" });

    expect(res.status).toBe(400);
    expect(builderCalls.some((call) => call.startsWith("tx:"))).toBe(false);
  });

  it("rejects a report id that only starts with digits", async () => {
    // parseInt("5abc") is 5. On a read route that meant serving report 5 for a
    // URL that does not exist; on this one it would mean EDITING report 5.
    const res = await request(app)
      .patch("/5abc")
      .send({ expected_revision: 2, summary: "x" });

    expect(res.status).toBe(400);
    expect(builderCalls).toHaveLength(0);
  });
});

describe("PATCH /:reportId/findings/:findingId", () => {
  it("rejects a non-integer expected_revision as a 400, not a 500", async () => {
    const res = await request(app)
      .patch("/5/findings/91")
      .send({ expected_revision: 3.5, title: "corrected" });

    expect(res.status).toBe(400);
    expect(builderCalls.some((call) => call.startsWith("tx:"))).toBe(false);
  });

  it("matches the finding on its own id AND its report", async () => {
    // Two returning() calls now, in write order: the guarded parent bump, then
    // the finding itself.
    returningResults = [[{ id: 5 }], [{ id: 91 }]];
    queryResults = responseRows();

    const res = await request(app)
      .patch("/3/findings/91")
      .send({ expected_revision: 2, title: "Slab edge undercut" });

    expect(res.status).toBe(200);
    // Both terms, both values. Without the report_id term any report's URL
    // reaches any finding, so /reports/3/findings/91 would rewrite a finding
    // that belongs to report 5 and answer 200.
    // The findings WHERE specifically. The parent's guarded bump now runs first
    // inside the same transaction, so the first tx:where: on the tape is the
    // report's, not this one.
    const where = builderCalls.find((call) =>
      call.startsWith("tx:where:(findings."),
    );
    expect(where).toContain("findings.id = 91");
    expect(where).toContain("findings.reportId = 3");
  });

  it("bumps the parent report's revision through the SAME transaction handle", async () => {
    // Two returning() calls now, in write order: the guarded parent bump, then
    // the finding itself.
    returningResults = [[{ id: 5 }], [{ id: 91 }]];
    queryResults = responseRows();

    await request(app)
      .patch("/3/findings/91")
      .send({ expected_revision: 2, title: "Corrected" });

    expect(builderCalls).toContain("transaction");
    expect(builderCalls).toContain("tx:update:findings");
    expect(builderCalls).toContain("tx:update:reports");
    // Never on the bare pool. If the finding write committed and the revision
    // bump did not, the report would say one thing while its PDF kept saying
    // another, and the download route would consider that PDF fresh for ever.
    expect(builderCalls).not.toContain("update:reports");
    expect(builderCalls).not.toContain("update:findings");
  });

  it("increments the parent revision in SQL here too", async () => {
    // Two returning() calls now, in write order: the guarded parent bump, then
    // the finding itself.
    returningResults = [[{ id: 5 }], [{ id: 91 }]];
    queryResults = responseRows();

    await request(app)
      .patch("/3/findings/91")
      .send({ expected_revision: 2, title: "Corrected" });

    const reportSet = setValues.find(
      (entry) => entry.chain === "tx:" && "revision" in entry.values,
    );
    expect(describeCondition(reportSet?.values.revision)).toBe(
      "reports.revision + 1",
    );
    // The database clock, for the same reason the report route uses it: one
    // clock writes this column, and it is printed on the PDF. The UTC cast is
    // part of the assertion; see the report route's own case.
    expect(describeCondition(reportSet?.values.updatedAt)).toBe(
      "(now() AT TIME ZONE 'UTC')",
    );
  });

  it("writes only the finding fields the caller sent", async () => {
    // Two returning() calls now, in write order: the guarded parent bump, then
    // the finding itself.
    returningResults = [[{ id: 5 }], [{ id: 91 }]];
    queryResults = responseRows();

    await request(app)
      .patch("/3/findings/91")
      .send({ expected_revision: 2, status: "COMPLETE", trade: null });

    const written = setValues.find(
      (entry) => entry.chain === "tx:" && !("revision" in entry.values),
    )?.values;
    expect(written?.status).toBe("COMPLETE");
    expect(written).toHaveProperty("trade", null);
    expect(written).not.toHaveProperty("title");
    expect(written).not.toHaveProperty("description");
  });

  it("404s and rolls the parent bump back when the finding belongs to another report", async () => {
    // The parent bump succeeds (the report exists and the revision matches);
    // the finding update matches nothing.
    returningResults = [[{ id: 5 }], []];

    const res = await request(app)
      .patch("/3/findings/91")
      .send({ expected_revision: 2, title: "Corrected" });

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "Finding not found" });
    // The parent bump DID run, because it goes first so the concurrency guard
    // is checked before anything is written, and it is undone by the throw that
    // rolls the transaction back. What this pins is that the bump and the
    // finding write share ONE transaction handle, which is what makes that
    // rollback possible; committing the bump alone would mark every PDF of an
    // untouched report stale on a request that changed nothing.
    expect(builderCalls).toContain("tx:update:reports");
    expect(builderCalls).not.toContain("update:reports");
    // And the route stopped there rather than building a response.
    expect(builderCalls.filter((call) => call.startsWith("select"))).toEqual(
      [],
    );
  });

  it("409s a finding edit made against a stale revision", async () => {
    // The guarded parent bump matches no row.
    returningResults = [[]];

    const res = await request(app)
      .patch("/3/findings/91")
      .send({ expected_revision: 1, title: "Corrected" });

    expect(res.status).toBe(409);
    // The finding is never touched: the guard runs before any write.
    expect(builderCalls).not.toContain("tx:update:findings");
  });

  it("409s a report edit made against a stale revision, and says so", async () => {
    // The UPDATE matched nothing because of the revision term...
    returningResults = [[]];
    // ...and the report itself does exist.
    queryResults = [[{ id: 5 }]];

    const res = await request(app)
      .patch("/5")
      .send({ expected_revision: 1, summary: "corrected" });

    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/changed while you were editing/i);
  });

  it("still 404s when the report genuinely does not exist", async () => {
    // Zero rows for the same reason shape, but nothing behind it. Answering 409
    // here would send a PM hunting a conflict on a report that is not there;
    // answering 404 for a stale revision would send them hunting a report
    // sitting right in front of them.
    returningResults = [[]];
    queryResults = [[]];

    const res = await request(app)
      .patch("/9999")
      .send({ expected_revision: 1, summary: "corrected" });

    expect(res.status).toBe(404);
  });

  it("rejects a body carrying only the concurrency token", async () => {
    // expected_revision is REQUIRED, so without the controlKeys exclusion every
    // body would satisfy the emptiness guard by carrying it alone: a request
    // asking for nothing to change would burn a revision and mark the PDF
    // stale.
    const res = await request(app).patch("/5").send({ expected_revision: 2 });

    expect(res.status).toBe(400);
    expect(builderCalls).toHaveLength(0);
  });

  it("rejects a non-numeric finding id", async () => {
    const res = await request(app)
      .patch("/3/findings/91x")
      .send({ expected_revision: 2, title: "x" });

    expect(res.status).toBe(400);
    expect(builderCalls).toHaveLength(0);
  });

  it("rejects an empty finding patch", async () => {
    const res = await request(app)
      .patch("/3/findings/91")
      .send({ expected_revision: 2 });

    expect(res.status).toBe(400);
    expect(builderCalls).toHaveLength(0);
  });
});

/**
 * Descriptors this process currently holds on one file.
 *
 * Only that file: counting every entry in /proc/self/fd also counts the
 * listening socket and the socket pair each request creates, which forces a
 * loose threshold that absorbs churn the test does not control.
 */
function openFdsFor(target: string): number {
  // THE REAL PATH, and the lexical spelling makes this whole test vacuous.
  // /proc/self/fd/N resolves to the real path of the open file, while `target`
  // is built from os.tmpdir(), which is a symlink on macOS (/var -> /private/var)
  // and on any host whose TMPDIR points through one. Measured with a linked
  // temp directory: the lexical comparison counted ZERO descriptors for a file
  // that was demonstrably open, so every assertion below would pass with a
  // descriptor leaking on every download.
  //
  // This is the same defect the symlinked DATA_DIR in ensure-fresh-pdf.test.ts
  // exists to catch, arriving in the file that did not have one.
  const real = fs.realpathSync(target);
  return fs.readdirSync("/proc/self/fd").filter((fd) => {
    try {
      return fs.readlinkSync(`/proc/self/fd/${fd}`) === real;
    } catch {
      // The entry went away between the listing and the read, which is
      // ordinary: /proc/self/fd includes the descriptor the listing itself
      // opened.
      return false;
    }
  }).length;
}

/**
 * Wait for every descriptor on a file to close, rather than sampling once.
 *
 * `autoClose` closes the handle when the source stream finishes, which happens
 * on a later tick than the response supertest is awaiting. Sampling immediately
 * catches the last request mid-close and reports a leak that is really a lag:
 * measured, one descriptor, intermittently. A real leak never reaches zero, so
 * polling separates the two instead of hiding both under a threshold.
 */
/**
 * Prove the instrument can SEE a descriptor before trusting it to report none.
 *
 * Every assertion built on `openFdsFor` is `toBe(0)`, so an instrument that can
 * never match anything passes all of them while a descriptor leaks on every
 * request. That is not hypothetical: comparing `/proc/self/fd` link targets
 * against the lexical path does exactly this whenever the temp directory is
 * reached through a symlink, and this suite now reaches it through one on
 * purpose. Measured, the lexical spelling counts zero descriptors for a file
 * that is demonstrably open.
 *
 * So each test opens the file itself first and requires a non-zero count. A
 * broken instrument fails here, loudly, instead of reporting success forever.
 */
function assertFdCounterWorks(target: string): void {
  const probe = fs.openSync(target, "r");
  try {
    expect(openFdsFor(target)).toBeGreaterThan(0);
  } finally {
    fs.closeSync(probe);
  }
}

async function waitForNoOpenFds(
  target: string,
  budgetMs = 2000,
): Promise<number> {
  const deadline = Date.now() + budgetMs;
  let count = openFdsFor(target);
  while (count > 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
    count = openFdsFor(target);
  }
  return count;
}

describe("GET /:reportId/pdf", () => {
  // The route the whole feature lands on, and it had no test: its behaviour
  // changed (the fs.existsSync 404 was replaced by ensureFreshPdf) with nothing
  // covering it. ensureFreshPdf is already mocked at the top of this file.

  it("streams the path ensureFreshPdf returned, not the stored one", async () => {
    const served = path.join(tempDataDir, "regenerated.pdf");
    fs.writeFileSync(served, "%PDF-1.4 fresh");
    vi.mocked(ensureFreshPdf).mockResolvedValueOnce(served);
    queryResults = [[{ id: 5, projectName: "Perry's - Katy" }]];

    const res = await request(app).get("/5/pdf");

    expect(res.status).toBe(200);
    // The bytes, not just the status. Serving report.pdfPath instead would be a
    // 200 with a stale document, which is the exact failure this card exists to
    // remove.
    // Buffer, not text: supertest treats application/pdf as binary.
    expect(Buffer.from(res.body).toString()).toContain("%PDF-1.4 fresh");
    expect(res.headers["content-type"]).toMatch(/application\/pdf/);
  });

  it("names the download after the project's CURRENT name", async () => {
    const served = path.join(tempDataDir, "regenerated.pdf");
    fs.writeFileSync(served, "%PDF-1.4 fresh");
    vi.mocked(ensureFreshPdf).mockResolvedValueOnce(served);
    // The stored file keeps whatever name it was written with; this is the
    // documented reason the route re-reads projects at all.
    queryResults = [[{ id: 5, projectName: "Renamed Jobsite" }]];

    const res = await request(app).get("/5/pdf");

    expect(res.headers["content-disposition"]).toContain("renamed-jobsite");
  });

  it("404s when there is nothing servable", async () => {
    vi.mocked(ensureFreshPdf).mockResolvedValueOnce(null);
    queryResults = [[{ id: 5, projectName: "Perry's - Katy" }]];

    const res = await request(app).get("/5/pdf");

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "PDF not found" });
  });

  it("refuses to stream a path that turned out to be a symbolic link", async () => {
    // The route's own half of the guard, and it is not redundant with the one
    // in ensure-fresh-pdf. That check and this open are two separate calls, so
    // the check alone leaves a window; opening with O_NOFOLLOW closes the final
    // component of it. Here the guard is mocked out entirely, which is the only
    // way to reach this branch: unmocked, a linked stored path is refused and
    // then REPAIRED by the render, and the route answers 200 with real bytes.
    const secret = path.join(tempDataDir, "secret.txt");
    fs.writeFileSync(secret, "SECRET");
    const linked = path.join(tempDataDir, "linked.pdf");
    fs.rmSync(linked, { force: true });
    fs.symlinkSync(secret, linked);
    vi.mocked(ensureFreshPdf).mockResolvedValueOnce(linked);
    queryResults = [[{ id: 5, projectName: "Perry's - Katy" }]];

    const res = await request(app).get("/5/pdf");

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "PDF not found" });
    // THE HEADER, not just the body. The open has to happen BEFORE the two
    // setHeader calls, and a mutant that moves it back after them still emits
    // exactly this body, with a PDF content type sitting on a 404 that carries
    // no PDF. The body cannot tell the two apart; this can.
    expect(res.headers["content-type"]).not.toMatch(/application\/pdf/);
    expect(res.headers["content-disposition"]).toBeUndefined();
    // Serialized rather than `Buffer.from(res.body)`: supertest only hands back
    // a Buffer for the binary content type, and the whole point here is that
    // this response does not have one.
    expect(JSON.stringify(res.body)).not.toContain("SECRET");
    expect(fs.readFileSync(secret, "utf8")).toBe("SECRET");
  });

  it("404s rather than 500s when the file vanishes between the guard and the open", async () => {
    // The ordinary race, not an attack: the orphan sweep runs in this same
    // process on its own hour and can remove a PDF between ensureFreshPdf
    // answering and this route opening. Before, `createReadStream` failed
    // asynchronously after the headers were already out, which destroys the
    // connection mid-transfer. Now it is a clean refusal.
    vi.mocked(ensureFreshPdf).mockResolvedValueOnce(
      path.join(tempDataDir, "swept-away.pdf"),
    );
    queryResults = [[{ id: 5, projectName: "Perry's - Katy" }]];

    const res = await request(app).get("/5/pdf");

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "PDF not found" });
  });

  // /proc is Linux only, and the production image is Debian. Skipping loudly
  // beats a weaker assertion that passes everywhere and proves nothing.
  it.skipIf(!fs.existsSync("/proc/self/fd"))(
    "closes the descriptor it opened, on every download",
    async () => {
      // The mutation battery is why this exists. Swapping the descriptor stream
      // back for an open-by-name left every other test in this file green,
      // because the refusal above comes from the open and the open is still
      // there. What changes is that the handle this route opened is then never
      // closed and the file is opened a SECOND time by name.
      //
      // That is a descriptor leaked per download, and the ceiling is EMFILE for
      // the whole process: a PM pulling reports on a jobsite is the ordinary
      // case, not an adversarial one. Counting descriptors is the only thing
      // that separates the two implementations from outside, since both serve
      // identical bytes.
      const served = path.join(tempDataDir, "fd-count.pdf");
      fs.writeFileSync(served, "%PDF-1.4 fresh");
      // Only the descriptors pointing at THIS file. Counting every entry in
      // /proc/self/fd works, but it also counts the listening socket and the
      // socket pair that each supertest request creates, so the threshold has
      // to be loose enough to absorb churn the test does not control. Reading
      // the link target makes the count exact, which means the assertion can be
      // zero and the warm-up is unnecessary.
      assertFdCounterWorks(served);

      // The fake reads `queryResults` by an index that keeps advancing across
      // requests, so one entry serves exactly one request. Re-assigning it per
      // iteration without resetting the index hands the second request
      // `undefined`, which is a 404 that looks like the route refusing.
      queryResults = Array.from({ length: 20 }, () => [
        { id: 5, projectName: "Perry's - Katy" },
      ]);
      queryIndex = 0;
      vi.mocked(ensureFreshPdf).mockResolvedValue(served);

      // try/finally, because this is the one test in the file that installs a
      // PERSISTENT mock implementation rather than a `...Once` value, and
      // `beforeEach` uses mockClear, which does not remove implementations. A
      // failed assertion below would otherwise leave every later test in the
      // file resolving to this fixture. They would mostly survive, since a
      // queued `...Once` takes precedence, which makes it latent rather than
      // loud and therefore worse.
      try {
        for (let i = 0; i < 12; i++) {
          const res = await request(app).get("/5/pdf");
          expect(res.status).toBe(200);
        }
      } finally {
        vi.mocked(ensureFreshPdf).mockReset();
      }

      expect(await waitForNoOpenFds(served)).toBe(0);
    },
  );

  it.skipIf(!fs.existsSync("/proc/self/fd"))(
    "closes the descriptor when the client disconnects before the bytes flow",
    async () => {
      // The path the count above cannot see, and the one both reviews found by
      // probe rather than by reading. The close listener is attached AFTER the
      // route's awaits, so a client that gives up during them has already fired
      // it and nothing will ever run it: the pipe writes into a destroyed
      // response, the source is left paused, and the descriptor survives until
      // garbage collection.
      //
      // The window is the whole of `ensureFreshPdf`, which for a stale report
      // is a database read plus a full render. A PM on a jobsite cellular
      // connection cancelling a multi-megabyte download is the ordinary case.
      const served = path.join(tempDataDir, "abort-fd.pdf");
      fs.writeFileSync(served, "%PDF-1.4 fresh");
      assertFdCounterWorks(served);
      // Gate the render so the abort lands squarely inside it rather than
      // racing it.
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      vi.mocked(ensureFreshPdf).mockImplementationOnce(async () => {
        await gate;
        return served;
      });
      queryResults = [[{ id: 5, projectName: "Perry's - Katy" }]];

      try {
        const req = request(app)
          .get("/5/pdf")
          .end(() => {});
        // Let the handler reach the gate, then hang up.
        await new Promise((r) => setTimeout(r, 20));
        req.abort();
        await new Promise((r) => setTimeout(r, 20));
        release();
        await new Promise((r) => setTimeout(r, 60));

        expect(await waitForNoOpenFds(served)).toBe(0);
      } finally {
        vi.mocked(ensureFreshPdf).mockReset();
      }
    },
  );

  it("404s an unknown report without attempting a render", async () => {
    queryResults = [[]];

    const res = await request(app).get("/9999/pdf");

    expect(res.status).toBe(404);
    // Rendering for a report that does not exist would be wasted work on a
    // request that is 404ing anyway, and would let an unauthenticated probe
    // (were the gate ever removed) start pdfkit runs.
    expect(ensureFreshPdf).not.toHaveBeenCalled();
  });

  it("rejects a report id that only starts with digits", async () => {
    const res = await request(app).get("/5abc/pdf");

    expect(res.status).toBe(400);
    expect(ensureFreshPdf).not.toHaveBeenCalled();
  });
});

describe("the detail response after the id change", () => {
  it("carries the row id as id and the position as display_order", async () => {
    queryResults = [
      [
        {
          report: reportRow,
          ownerName: "Garrett Harman",
          projectName: "Perry's",
        },
      ],
      [
        {
          id: 91,
          reportId: 5,
          findingOrder: 1,
          timestamp: "00:42",
          title: "Slab edge",
          location: "East bay",
          description: "Undercut",
          status: "NOT READY",
          trade: null,
          screenshotPath: null,
          screenshotRotation: 270,
          createdAt: new Date("2026-01-16T01:30:00Z"),
        },
      ],
    ];

    const res = await request(app).get("/5");

    expect(res.status).toBe(200);
    // These two must not be the same number, or a test asserting either one
    // would pass against a route that returned the other. The fixture uses
    // 91 and 1 deliberately.
    expect(res.body.findings[0].id).toBe(91);
    expect(res.body.findings[0].display_order).toBe(1);
    // The angle comes off the ROW, and is pinned here because it is required by
    // the contract and drives the whole rotate control: which angle the next
    // tap goes to, whether a save is offered at all, and whether the card fits
    // the picture instead of cropping it. Hard-coding it to zero passed every
    // route test before this line existed. 270 rather than 90, so a mutant
    // returning some other constant cannot pass by coincidence.
    expect(res.body.findings[0].screenshot_rotation).toBe(270);
  });

  it("sends added_on as the JOBSITE's calendar day, not an instant", async () => {
    // Card 86bb8wxbu. created_at is 2026-01-16T01:30Z, which is 7:30pm on the
    // 15th in Houston. Two things are asserted and both matter:
    //
    //  - the DAY is resolved here, on the server, so the app and the PDF
    //    cannot disagree about it. Sending the instant instead is the
    //    conventional REST shape and would make every client pick a timezone.
    //  - the day is the 15th. A server that formatted in UTC, which is what
    //    production runs, would send the 16th and be wrong by a day for every
    //    finding recorded after 6pm Central.
    queryResults = [
      [
        {
          report: reportRow,
          ownerName: "Garrett Harman",
          projectName: "Perry's",
        },
      ],
      [
        {
          id: 91,
          reportId: 5,
          findingOrder: 1,
          timestamp: "00:42",
          title: "Slab edge",
          location: "East bay",
          description: "Undercut",
          status: "NOT READY",
          trade: null,
          screenshotPath: null,
          createdAt: new Date("2026-01-16T01:30:00Z"),
        },
      ],
    ];

    const res = await request(app).get("/5");

    expect(res.status).toBe(200);
    expect(res.body.findings[0].added_on).toBe("2026-01-15");
    // A day, not a timestamp: no time component can leak into it.
    expect(res.body.findings[0].added_on).not.toContain("T");
  });

  // WHAT A PM CAN SWITCH THE SCREENSHOT TO, and why not when they cannot.
  //
  // Before these three, the frame query was the last statement in the
  // transaction and every fixture in this repository left its slot empty, so
  // the loop that reads it never executed once in 1307 tests. Review measured
  // five separate mutations of this block surviving: counting expired rows as
  // live, counting reclaimed ones, hard-coding the count to zero, hard-coding
  // "never had frames", and dropping the clause that scopes the query to THIS
  // report's findings.
  describe("the alternate frames on each finding", () => {
    const findingRow = (id: number) => ({
      id,
      reportId: 5,
      findingOrder: id,
      timestamp: "00:42",
      title: `Finding ${id}`,
      location: "East bay",
      description: "d",
      status: "NOT READY",
      trade: null,
      screenshotPath: `/data/report_x/frame_${id}.jpg`,
      createdAt: new Date("2026-01-16T01:30:00Z"),
    });

    const future = new Date(Date.now() + 60 * 60 * 1000);
    const past = new Date(Date.now() - 60 * 60 * 1000);

    function seed(frames: unknown[]) {
      queryResults = [
        [
          {
            report: reportRow,
            ownerName: "Garrett Harman",
            projectName: "Perry's",
          },
        ],
        [findingRow(1), findingRow(2), findingRow(3)],
        frames,
      ];
    }

    it("reports live frames as available, with their count", async () => {
      seed([
        { findingId: 1, expiresAt: future, reclaimedAt: null },
        { findingId: 1, expiresAt: future, reclaimedAt: null },
      ]);
      const res = await request(app).get("/5");
      expect(res.status).toBe(200);
      const byId = Object.fromEntries(
        (res.body.findings as Array<{ id: number; frames: unknown }>).map(
          (f) => [f.id, f.frames],
        ),
      );
      expect(byId[1]).toEqual({ available: true, count: 2 });
    });

    // The three ways a finding ends up with nothing, each of which the surface
    // has to word differently. Asserted together so a single reason cannot
    // stand in for all of them.
    it("tells apart expired, reclaimed and never captured", async () => {
      seed([
        // Finding 1: rows exist, past their expiry, sweep has not run yet.
        { findingId: 1, expiresAt: past, reclaimedAt: null },
        // Finding 2: rows exist and the sweep has taken the files.
        { findingId: 2, expiresAt: past, reclaimedAt: past },
        // Finding 3: no rows at all.
      ]);
      const res = await request(app).get("/5");
      const byId = Object.fromEntries(
        (res.body.findings as Array<{ id: number; frames: unknown }>).map(
          (f) => [f.id, f.frames],
        ),
      );
      expect(byId[1]).toEqual({
        available: false,
        count: 0,
        reason: "expired",
        can_restore: false,
      });
      expect(byId[2]).toEqual({
        available: false,
        count: 0,
        reason: "expired",
        can_restore: false,
      });
      expect(byId[3]).toEqual({
        available: false,
        count: 0,
        reason: "never_captured",
        can_restore: false,
      });
    });

    // A row that is live and one that is not, on the SAME finding. Counting the
    // expired one is the mutation that reports frames the picker would 404 on.
    it("counts only the live rows when a finding has both", async () => {
      seed([
        { findingId: 1, expiresAt: future, reclaimedAt: null },
        { findingId: 1, expiresAt: past, reclaimedAt: null },
        { findingId: 1, expiresAt: future, reclaimedAt: past },
      ]);
      const res = await request(app).get("/5");
      const first = (
        res.body.findings as Array<{ id: number; frames: unknown }>
      ).find((f) => f.id === 1);
      expect(first?.frames).toEqual({ available: true, count: 1 });
    });

    // THE FIFTH REASON, AT THE ROUTE, which is the only place it can be seen.
    //
    // `frame-availability.test.ts` proves the FUNCTION answers `chosen`. This
    // proves the PAYLOAD does, and the two are different claims with a real gap
    // between them: the assembly here has to select `chosen_at` and collect it
    // ABOVE the reclaimed filter. Getting either wrong leaves every finding a
    // PM has resolved reporting `expired` instead, telling them their frames
    // aged out one second after they deliberately picked one, with the unit
    // test still green.
    it("reports chosen rather than expired once a frame was picked", async () => {
      seed([
        { findingId: 1, expiresAt: future, reclaimedAt: past, chosenAt: past },
      ]);
      const res = await request(app).get("/5");
      const first = (
        res.body.findings as Array<{ id: number; frames: unknown }>
      ).find((f) => f.id === 1);
      expect(first?.frames).toEqual({
        available: false,
        count: 0,
        reason: "chosen",
        can_restore: false,
      });
    });

    // The control, and it is what makes the case above mean anything: the SAME
    // reclaimed row without the stamp is still `expired`. Without it, an
    // assembly that hardcoded "chosen" would pass.
    it("still reports expired for a strip nobody picked from", async () => {
      seed([{ findingId: 1, expiresAt: future, reclaimedAt: past }]);
      const res = await request(app).get("/5");
      const first = (
        res.body.findings as Array<{ id: number; frames: unknown }>
      ).find((f) => f.id === 1);
      expect(first?.frames).toMatchObject({ reason: "expired" });
    });

    // SCOPED TO THIS REPORT'S FINDINGS, asserted on the RENDERED CONDITION. The
    // clause is what stops one report reporting another report's frames, and an
    // earlier version of this test accepted the `from` tag on its own with an
    // `||`, so dropping the whole where survived it. The fake records conditions
    // with their values, which is what lets this name the ids.
    it("asks only for the findings of the report being read", async () => {
      seed([]);
      await request(app).get("/5");
      // The condition on the frame query, which is the LAST where in the
      // transaction. Named by its column so this cannot be satisfied by one of
      // the two earlier clauses.
      const framesWhere = builderCalls.find((c) =>
        c.startsWith("tx:where:finding_frame_candidates.findingId"),
      );
      expect(framesWhere).toBe(
        "tx:where:finding_frame_candidates.findingId in",
      );
      // And the query really is scoped: an unconditional read tags as <none>.
      expect(builderCalls).not.toContain("tx:where:<none>");
    });

    // The query is skipped entirely when there is nothing to ask about, so a
    // report with no findings costs one statement rather than two.
    it("does not ask at all when the report has no findings", async () => {
      queryResults = [
        [
          {
            report: reportRow,
            ownerName: "Garrett Harman",
            projectName: "Perry's",
          },
        ],
        [],
      ];
      const res = await request(app).get("/5");
      expect(res.status).toBe(200);
      expect(res.body.findings).toEqual([]);
      expect(
        builderCalls.filter((c) => c.includes("finding_frame_candidates")),
      ).toHaveLength(0);
    });
  });
});

// Card 86bb8wwwz. The PDF reads findings through a DIFFERENT query
// (loadReportDocument in lib/report-document.ts), so these expectations are
// deliberately mirrored by "readiness ordering" in report-document.test.ts,
// against the same fixture shape and the same expected sequence. If one path
// drifts, one of the two goes red. That mirroring is the only thing standing
// between this feature and a PDF that disagrees with the screen showing it.
describe("the detail response orders findings by readiness", () => {
  const row = (
    id: number,
    findingOrder: number,
    status: string,
    title: string,
  ) => ({
    id,
    reportId: 5,
    findingOrder,
    timestamp: "00:42",
    title,
    location: "East bay",
    description: "Undercut",
    status,
    trade: null,
    screenshotPath: null,
    // 01:30Z is the previous evening in Houston, so added_on is 01-15 and a
    // route reading this column in UTC would return 01-16.
    createdAt: new Date("2026-01-16T01:30:00Z"),
  });

  const mixedReport = () => [
    [
      {
        report: reportRow,
        ownerName: "Garrett Harman",
        projectName: "Perry's",
      },
    ],
    // Video order, statuses interleaved, which is what a walkthrough produces.
    [
      row(11, 1, "COMPLETE", "hood cleared"),
      row(12, 2, "NOT READY", "slab undercut"),
      row(13, 3, "PARTIALLY READY", "trim part-fitted"),
      row(14, 4, "COMPLETE", "gas line signed off"),
      row(15, 5, "NOT READY", "no handrail"),
    ],
  ];

  it("groups NOT READY, then PARTIALLY READY, then COMPLETE", async () => {
    queryResults = mixedReport();

    const res = await request(app).get("/5");

    expect(res.status).toBe(200);
    expect(res.body.findings.map((f: { title: string }) => f.title)).toEqual([
      "slab undercut",
      "no handrail",
      "trim part-fitted",
      "hood cleared",
      "gas line signed off",
    ]);
  });

  it("numbers display_order 1..n in the order the page renders", async () => {
    queryResults = mixedReport();

    const res = await request(app).get("/5");

    // Pairs rather than bare numbers: a route that emitted 1..n against the
    // wrong sequence would pass an assertion on the numbers alone.
    expect(
      res.body.findings.map((f: { display_order: number; title: string }) => [
        f.display_order,
        f.title,
      ]),
    ).toEqual([
      [1, "slab undercut"],
      [2, "no handrail"],
      [3, "trim part-fitted"],
      [4, "hood cleared"],
      [5, "gas line signed off"],
    ]);
  });

  it("keeps id as the row id while display_order moves", async () => {
    queryResults = mixedReport();

    const res = await request(app).get("/5");

    // The distinction card 86bb0vk99 introduced, re-checked under the new
    // ordering: id addresses a row and must not move, display_order describes a
    // position and must. Finding 12 sits first now, and is still id 12.
    expect(res.body.findings[0]).toMatchObject({ id: 12, display_order: 1 });
    expect(res.body.findings[4]).toMatchObject({ id: 14, display_order: 5 });
  });

  it("puts a finding whose status drifted out of the vocabulary first", async () => {
    queryResults = [
      [
        {
          report: reportRow,
          ownerName: "Garrett Harman",
          projectName: "Perry's",
        },
      ],
      [
        row(11, 1, "COMPLETE", "hood cleared"),
        row(12, 2, "NOT STARTED", "drifted"),
        row(13, 3, "NOT READY", "slab undercut"),
      ],
    ];

    const res = await request(app).get("/5");

    expect(res.body.findings.map((f: { title: string }) => f.title)).toEqual([
      "drifted",
      "slab undercut",
      "hood cleared",
    ]);
  });

  it("returns the reordered list from the finding PATCH itself", async () => {
    // AC3: a status edit moves the finding to its new group without a reload.
    // The frontend does that by replacing its cache with THIS response, so the
    // route answering with a stale order would break it even though the GET is
    // correct.
    //
    // The rows the response builder reads BACK have to carry the edit, or this
    // proves nothing. Feeding it the pre-edit fixture would make the expected
    // order identical to the GET test's, which is exactly the order a route
    // that ignored the write would also return. Finding 12 is therefore
    // COMPLETE here, matching what the re-read sees after the transaction
    // commits, and it is asserted to have MOVED. Caught by codex review.
    returningResults = [[{ id: 5 }], [{ id: 12 }]];
    queryResults = [
      [
        {
          report: reportRow,
          ownerName: "Garrett Harman",
          projectName: "Perry's",
        },
      ],
      [
        row(11, 1, "COMPLETE", "hood cleared"),
        row(12, 2, "COMPLETE", "slab undercut"),
        row(13, 3, "PARTIALLY READY", "trim part-fitted"),
        row(14, 4, "COMPLETE", "gas line signed off"),
        row(15, 5, "NOT READY", "no handrail"),
      ],
    ];

    const res = await request(app)
      .patch("/5/findings/12")
      .send({ expected_revision: 2, status: "COMPLETE" });

    expect(res.status).toBe(200);
    // "slab undercut" led the list before the edit and is now SECOND in the
    // COMPLETE group (fourth overall), behind "hood cleared" on finding_order.
    // The only finding still NOT READY leads.
    expect(res.body.findings.map((f: { title: string }) => f.title)).toEqual([
      "no handrail",
      "trim part-fitted",
      "hood cleared",
      "slab undercut",
      "gas line signed off",
    ]);
  });
});
