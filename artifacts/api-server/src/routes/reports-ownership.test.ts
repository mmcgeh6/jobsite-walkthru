import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

// What this file protects: every report records who generated it, and a report
// with no owner is still readable.
//
// Both halves fail silently. If the insert stops carrying createdBy, generation
// keeps returning 200 and reports keep appearing in the list. They are just
// permanently unowned, and "my reports" (86bb0vk3r) would quietly show nobody
// anything. If the owner join were ever tightened to an inner join, the five
// reports already in production would vanish from the list with no error at all.
//
// Its own file because the db mock here serves a QUEUE of results (each route
// runs two queries that need different rows), which neither reports.test.ts nor
// reports-extraction.test.ts can express with their single-result mocks.

// Results handed out in order, one per awaited query.
let queryResults: unknown[][] = [];
let queryIndex = 0;
// Every query-builder method the route called, in order. A mock cannot execute
// SQL, so it cannot tell a left join from an inner one by its results. The join
// KIND has to be asserted directly or the "unowned reports still appear" rule is
// untested. Verified: swapping leftJoin for innerJoin leaves every other
// assertion in this file green.
const builderCalls: string[] = [];
// Every object passed to .values() during a request, so the test can assert on
// what was actually written rather than on the response echoing it back.
const insertedValues: Record<string, unknown>[] = [];

vi.mock("../lib/gemini", () => ({
  analyzeVideo: vi.fn(async () => ({
    project_name: "Owned Site",
    walkthrough_date: null,
    summary: "summary",
    overall_status: "NOT READY",
    findings: [],
    action_items_for_gc: [],
  })),
}));

vi.mock("../lib/frame-extractor", () => ({
  getVideoDuration: vi.fn(async () => 600),
  extractFrame: vi.fn(async () => ({ success: true })),
}));

vi.mock("../lib/pdf-generator", () => ({ generatePdf: vi.fn(async () => {}) }));

vi.mock("@workspace/db", () => {
  const chain: Record<string, unknown> = {};
  const c = chain as {
    [k: string]: (...args: unknown[]) => unknown;
    then: (resolve: (v: unknown) => void) => void;
  };
  for (const m of [
    "select",
    "from",
    "where",
    "leftJoin",
    "innerJoin",
    "limit",
    "groupBy",
    "orderBy",
    "set",
    "update",
    "insert",
  ]) {
    c[m] = () => {
      builderCalls.push(m);
      return c;
    };
  }
  c.values = (...args: unknown[]) => {
    insertedValues.push(args[0] as Record<string, unknown>);
    return c;
  };
  // createdBy is echoed back from what the route actually inserted, not
  // hardcoded. Postgres returns the row it wrote, so a fixed value here would
  // let the unowned case answer created_by: 3 with created_by_name: null and no
  // test would notice the response contradicting itself. (CodeRabbit, PR #28.)
  //
  // createdAt is real: the response mapper calls .toISOString() on it.
  c.returning = () => {
    const reportInsert = [...insertedValues]
      .reverse()
      .find((value) => "summary" in value);
    return [
      {
        id: 7,
        projectName: "Owned Site",
        walkthroughDate: null,
        createdBy: (reportInsert?.createdBy as number | null | undefined) ?? null,
        createdAt: new Date("2026-01-01T00:00:00Z"),
      },
    ];
  };
  c.then = (resolve) => resolve(queryResults[queryIndex++] ?? []);
  return {
    db: {
      select: () => c,
      insert: () => c,
      update: () => c,
      transaction: async (fn: (tx: unknown) => unknown) => fn(c),
    },
    reportsTable: {},
    findingsTable: {},
    usersTable: {},
  };
});

// The user the fake session middleware attaches. Null models the router being
// reached without a session, which requireAuth prevents in production.
let currentUser: { id: number; email: string; name: string } | null = null;
let app: express.Express;

beforeAll(async () => {
  const router = (await import("./reports")).default;
  app = express();
  app.use((req, _res, next) => {
    (req as unknown as { log: Record<string, () => void> }).log = {
      info: () => {},
      warn: () => {},
      error: () => {},
      debug: () => {},
    };
    if (currentUser) req.user = currentUser;
    next();
  });
  app.use(router);
});

beforeEach(() => {
  queryResults = [];
  queryIndex = 0;
  insertedValues.length = 0;
  builderCalls.length = 0;
  currentUser = null;
});

describe("POST /generate, recording the owner", () => {
  it("writes the session user's id into the report row", async () => {
    currentUser = { id: 3, email: "garrett@tmeco.com", name: "Garrett Harman" };

    const res = await request(app)
      .post("/generate")
      .field("project_name", "Owned Site")
      .attach("video", Buffer.from("not a real video"), {
        filename: "walk.mov",
        contentType: "video/quicktime",
      });

    expect(res.status).toBe(200);

    // The row that was written, not the response. The response could echo the
    // session back while the insert dropped the column entirely.
    const reportInsert = insertedValues.find((v) => "summary" in v);
    expect(reportInsert?.createdBy).toBe(3);

    expect(res.body.created_by).toBe(3);
    expect(res.body.created_by_name).toBe("Garrett Harman");
  });

  it("records an unowned report rather than failing when there is no session", async () => {
    // requireAuth makes this unreachable in production. It is asserted anyway so
    // the fallback is a deliberate null and not an unhandled crash if the route
    // is ever mounted outside the gate.
    currentUser = null;

    const res = await request(app)
      .post("/generate")
      .attach("video", Buffer.from("not a real video"), {
        filename: "walk.mov",
        contentType: "video/quicktime",
      });

    expect(res.status).toBe(200);
    const reportInsert = insertedValues.find((v) => "summary" in v);
    expect(reportInsert?.createdBy).toBeNull();
    // Both halves of the response, not just the name. They come from different
    // places (the returned row vs the session) and could disagree.
    expect(res.body.created_by).toBeNull();
    expect(res.body.created_by_name).toBeNull();
  });
});

describe("GET /, owner on the list", () => {
  const reportRow = (id: number, createdBy: number | null) => ({
    id,
    projectName: `Site ${id}`,
    overallStatus: "NOT READY",
    pdfPath: null,
    createdBy,
    createdAt: new Date("2026-01-01T00:00:00Z"),
  });

  it("returns the owner's name, and null for a report that has none", async () => {
    queryResults = [
      // The joined rows, newest first.
      [
        { report: reportRow(2, 3), ownerName: "Garrett Harman" },
        { report: reportRow(1, null), ownerName: null },
      ],
      // The findings-count query.
      [{ reportId: 2, cnt: 4 }],
    ];

    const res = await request(app).get("/");

    expect(res.status).toBe(200);
    // Both reports come back, the unowned one included, and its owner fields are
    // null rather than missing.
    expect(res.body).toHaveLength(2);
    // The join kind, asserted separately because the mock's rows are the same
    // either way. An inner join here would delete the five pre-ownership reports
    // from every PM's list with no error anywhere.
    expect(builderCalls).toContain("leftJoin");
    expect(builderCalls).not.toContain("innerJoin");
    expect(res.body[0]).toMatchObject({
      id: 2,
      created_by: 3,
      created_by_name: "Garrett Harman",
      findings_count: 4,
    });
    expect(res.body[1]).toMatchObject({
      id: 1,
      created_by: null,
      created_by_name: null,
    });
  });
});

describe("GET /:reportId, owner on the detail", () => {
  const detailRow = (createdBy: number | null) => ({
    id: 5,
    projectName: "Site 5",
    walkthroughDate: null,
    summary: "summary",
    overallStatus: "NOT READY",
    actionItemsForGc: [],
    pdfPath: null,
    createdBy,
    createdAt: new Date("2026-01-01T00:00:00Z"),
  });

  it("returns the owner's name", async () => {
    queryResults = [
      [{ report: detailRow(3), ownerName: "Garrett Harman" }],
      [], // findings
    ];

    const res = await request(app).get("/5");

    expect(res.status).toBe(200);
    expect(res.body.created_by).toBe(3);
    expect(res.body.created_by_name).toBe("Garrett Harman");
  });

  it("still serves a report created before ownership existed", async () => {
    queryResults = [[{ report: detailRow(null), ownerName: null }], []];

    const res = await request(app).get("/5");

    expect(res.status).toBe(200);
    expect(res.body.created_by).toBeNull();
    expect(res.body.created_by_name).toBeNull();
    expect(builderCalls).toContain("leftJoin");
    expect(builderCalls).not.toContain("innerJoin");
  });

  it("404s an unknown report", async () => {
    queryResults = [[]];
    const res = await request(app).get("/999");
    expect(res.status).toBe(404);
  });
});
