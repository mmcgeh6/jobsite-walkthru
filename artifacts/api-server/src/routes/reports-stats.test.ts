import {
  describe,
  it,
  expect,
  vi,
  beforeAll,
  afterAll,
  beforeEach,
} from "vitest";
import express from "express";
import request from "supertest";
import fs from "fs";
import os from "os";
import path from "path";

// What this file protects: the per-status counters on GET /api/reports/stats.
//
// They are the one place in the codebase that compares a stored status against a
// string literal. Everywhere else the vocabulary is enforced by a Zod enum or a
// TypeScript union, which a compiler checks. Here a stale literal simply matches
// nothing, the counter silently reports 0, and every other field in the response
// is still correct. Nothing fails. That is why these need a test and the enums
// largely do not.
//
// Its own file because the route runs three sequential queries needing three
// different result sets, which reports.test.ts's bare `db: {}` stub cannot serve.

// Results handed out in order, one per awaited query.
let queryResults: unknown[][] = [];
let queryIndex = 0;
// Tagged so a query can be attributed to the table it targeted AND, for
// groupBy, to the column it grouped on. Without the table tag the two `count()`
// queries are indistinguishable and swapping reports for findings leaves the
// tests green. The column half was added after cross-model review: groupBy
// receives a COLUMN, not a table, so recording only __table tagged it as a bare
// "groupBy", and regrouping the status counts on findings.status would have
// stayed invisible while reporting 42/12 finding counts as report counts.
const builderCalls: string[] = [];

vi.mock("../lib/gemini", () => ({ analyzeVideo: vi.fn() }));
vi.mock("../lib/frame-extractor", () => ({
  getVideoDuration: vi.fn(),
  // Returns null: "the file carried no date", which is the pre-card
  // behaviour and keeps these tests asserting what they were written for.
  getVideoCreationDate: vi.fn(async () => null),
  extractFrame: vi.fn(),
}));
// Resolves the renderer's real shape, not `undefined`. These four files do
// NOT mock ensure-fresh-pdf, so the real one runs and reads
// `outcome.omittedPhotos`. A bare `vi.fn()` resolves undefined, that read
// throws, the render catch swallows it, and the test passes on the
// stale-file fallback instead of the path it means to exercise. Nothing
// typechecks a mock factory, so nothing would have said so.
vi.mock("../lib/pdf-generator", () => ({
  generatePdf: vi.fn(async () => ({ omittedPhotos: [] })),
}));
vi.mock("../lib/job-runner", () => ({ kickJobRunner: vi.fn() }));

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

  const chain: Record<string, unknown> = {};
  const c = chain as {
    [k: string]: (...args: unknown[]) => unknown;
    then: (resolve: (v: unknown) => void) => void;
  };
  for (const m of ["select", "from", "where", "groupBy", "orderBy", "limit"]) {
    c[m] = (...args: unknown[]) => {
      const arg = args[0] as { __table?: string; __col?: string } | undefined;
      const target = arg?.__table ?? arg?.__col;
      builderCalls.push(target ? `${m}:${target}` : m);
      return c;
    };
  }
  c.then = (resolve: (v: unknown) => void) =>
    resolve(queryResults[queryIndex++] ?? []);

  return {
    db: c,
    reportsTable: fakeTable("reports", ["id", "overallStatus", "createdAt"]),
    findingsTable: fakeTable("findings", ["id", "reportId", "status"]),
    usersTable: fakeTable("users", ["id", "name"]),
    projectsTable: fakeTable("projects", ["id", "name"]),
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
    reportJobsTable: fakeTable("report_jobs", ["id", "status"]),
  };
});

let app: express.Express;
let tempDataDir: string;
const priorDataDir = process.env.DATA_DIR;

beforeAll(async () => {
  tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "reports-stats-test-"));
  process.env.DATA_DIR = tempDataDir;
  const router = (await import("./reports")).default;
  app = express();
  app.use((req, _res, next) => {
    (req as unknown as { log: Record<string, () => void> }).log = {
      info: () => {},
      warn: () => {},
      error: () => {},
    };
    next();
  });
  app.use(router);
});

afterAll(() => {
  fs.rmSync(tempDataDir, { recursive: true, force: true });
  if (priorDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = priorDataDir;
});

beforeEach(() => {
  queryResults = [];
  queryIndex = 0;
  builderCalls.length = 0;
});

// The route's three queries, in the order it awaits them: total reports, the
// grouped status counts, then total findings.
const queue = (
  statusRows: { status: string; cnt: number }[],
  totals = 6,
  findings = 54,
) => {
  queryResults = [[{ total: totals }], statusRows, [{ total: findings }]];
};

describe("GET /api/reports/stats", () => {
  it("counts each of the three agreed statuses into its own field", async () => {
    queue([
      { status: "NOT READY", cnt: 4 },
      { status: "PARTIALLY READY", cnt: 2 },
      { status: "COMPLETE", cnt: 1 },
    ]);

    const res = await request(app).get("/stats");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      total_reports: 6,
      not_ready_count: 4,
      partially_ready_count: 2,
      complete_count: 1,
      total_findings: 54,
    });
  });

  // The retired vocabulary specifically. A regression that reverts the literal
  // in reports.ts would count these, and the response would look entirely
  // healthy while reporting the wrong bucket. Asserting complete_count is 0 is
  // the point: a stale "READY" comparison must not resurrect the old value.
  it("counts no retired status into any bucket", async () => {
    queue([
      { status: "NOT READY", cnt: 4 },
      { status: "NEEDS ATTENTION", cnt: 3 },
      { status: "READY", cnt: 2 },
    ]);

    const res = await request(app).get("/stats");

    expect(res.status).toBe(200);
    expect(res.body.not_ready_count).toBe(4);
    expect(res.body.partially_ready_count).toBe(0);
    expect(res.body.complete_count).toBe(0);
    // The totals come from their own COUNT(*) and are unaffected by the
    // vocabulary, so they stay right even when every bucket is wrong. That is
    // exactly why a broken counter is invisible without this test.
    expect(res.body.total_reports).toBe(6);
  });

  it("reports zero for a status with no rows rather than omitting the field", async () => {
    queue([{ status: "NOT READY", cnt: 6 }]);

    const res = await request(app).get("/stats");

    expect(res.body).toHaveProperty("partially_ready_count", 0);
    expect(res.body).toHaveProperty("complete_count", 0);
  });

  it("no longer answers with the pre-rename ready_count field", async () => {
    queue([{ status: "COMPLETE", cnt: 6 }]);

    const res = await request(app).get("/stats");

    expect(res.body).not.toHaveProperty("ready_count");
    expect(res.body).toHaveProperty("complete_count", 6);
  });

  // The mock cannot execute SQL, so it cannot tell which table a COUNT(*) ran
  // against by its result, and the positional queue() hands out rows by call
  // order regardless of what was queried. The only thing that can catch a query
  // pointed at the wrong table is the tape of builder calls.
  //
  // ORDERED, not toContain, and that distinction is the whole test. An earlier
  // version asserted `toContain("from:reports")` and `toContain("from:findings")`
  // and proved nothing: the middle groupBy query targets reports too, so the
  // "from:reports" token is present whichever table the first COUNT(*) hit.
  // Swapping the two COUNT(*) queries left every test green while the endpoint
  // answered total_reports with the findings count. Against today's production
  // data that is 54 reports and 6 findings, reported confidently. Caught by
  // adversarial review, which reproduced it by mutation.
  //
  // The groupBy entry names the column for the same reason: grouping on
  // findings.status returns the same SHAPE of rows, so the buckets would fill
  // with the wrong numbers rather than fail.
  it("runs its three queries against the right tables, in order, grouping on overall_status", async () => {
    queue([{ status: "NOT READY", cnt: 6 }]);

    await request(app).get("/stats");

    expect(builderCalls).toEqual([
      "select",
      "from:reports",
      "select",
      "from:reports",
      "groupBy:reports.overallStatus",
      "select",
      "from:findings",
    ]);
  });

  // The repo's error contract: routes answer a fixed message and never let an
  // internal error reach the client. An empty findings result makes the route
  // read .total off undefined, which is a real way this can fail.
  it("answers the fixed generic 500 when a query comes back empty", async () => {
    queryResults = [[{ total: 6 }], [{ status: "NOT READY", cnt: 6 }], []];

    const res = await request(app).get("/stats");

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: "Failed to get stats" });
  });
});
