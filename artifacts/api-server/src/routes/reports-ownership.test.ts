import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import express from "express";
import request from "supertest";
import { analyzeVideo } from "../lib/gemini";

// What this file protects: the two foreign keys on `reports`, and the fact that
// they must be joined differently.
//
//  - created_by is NULLABLE. Reports generated before ownership existed have no
//    owner, so its join must stay LEFT. Tighten it and those reports vanish from
//    every PM's list with no error anywhere.
//  - project_id is NOT NULL behind a foreign key. Its join is INNER, which states
//    that invariant, and a report can never be written without a project.
//
// They share a file because they are the same two queries, and because the
// assertions are interdependent: now that one route emits both a leftJoin and an
// innerJoin, "does this route inner-join anything" no longer distinguishes them.
// The join has to be asserted per table, which is what the __table tags below are
// for.
//
// Every failure here is a silent one in production. A dropped createdBy still
// returns 200 and still lists the report. A missing project would be caught by
// the database, but only as a constraint violation surfacing to the PM as the
// contract's generic 500, minutes after they uploaded the video.
//
// Its own file because the db mock serves a QUEUE of results (each route runs
// several queries needing different rows), which neither reports.test.ts nor
// reports-extraction.test.ts can express with their single-result mocks.

// Results handed out in order, one per awaited query.
let queryResults: unknown[][] = [];
let queryIndex = 0;
// Every query-builder method the route called, tagged with the table it targeted
// where there is one, e.g. "leftJoin:users". A mock cannot execute SQL, so it
// cannot tell a left join from an inner one by its results; the kind has to be
// asserted directly. Verified: swapping the users leftJoin for an innerJoin
// leaves every other assertion in this file green.
const builderCalls: string[] = [];
// Every object passed to .values() during a request, so the test can assert on
// what was actually written rather than on the response echoing it back.
const insertedValues: Record<string, unknown>[] = [];

vi.mock("../lib/gemini", () => ({
  analyzeVideo: vi.fn(async () => ({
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

// The id the mock hands back for a project created during a request. Any value
// works; it just has to be distinguishable from the ids the tests queue up for
// projects that already existed.
const CREATED_PROJECT_ID = 42;

vi.mock("@workspace/db", () => {
  // Tagged so a join can be attributed to a table. Without these every table is
  // `{}` and the two joins are indistinguishable in builderCalls.
  const reportsTable = { __table: "reports" };
  const findingsTable = { __table: "findings" };
  const usersTable = { __table: "users" };
  const projectsTable = { __table: "projects" };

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
    c[m] = (...args: unknown[]) => {
      const target = (args[0] as { __table?: string } | undefined)?.__table;
      builderCalls.push(target ? `${m}:${target}` : m);
      return c;
    };
  }
  c.values = (...args: unknown[]) => {
    insertedValues.push(args[0] as Record<string, unknown>);
    return c;
  };
  // Echoed back from what the route actually inserted, never hardcoded. Postgres
  // returns the row it wrote, so a fixed value here would let the unowned case
  // answer created_by: 3 with created_by_name: null and no test would notice the
  // response contradicting itself. (CodeRabbit, PR #28.)
  //
  // Two insert shapes reach this: a project (name only) and a report (has
  // summary). createdAt is real, because the response mapper calls
  // .toISOString() on it.
  c.returning = () => {
    const last = insertedValues[insertedValues.length - 1];
    if (last && "name" in last && !("summary" in last)) {
      return [{ id: CREATED_PROJECT_ID, name: last.name }];
    }
    const reportInsert = [...insertedValues]
      .reverse()
      .find((value) => "summary" in value);
    return [
      {
        id: 7,
        projectId: (reportInsert?.projectId as number | undefined) ?? null,
        walkthroughDate: null,
        createdBy: (reportInsert?.createdBy as number | null | undefined) ?? null,
        createdAt: new Date("2026-01-01T00:00:00Z"),
      },
    ];
  };
  c.then = (resolve) => resolve(queryResults[queryIndex++] ?? []);
  return {
    db: {
      select: (...args: unknown[]) => c.select(...args),
      insert: (...args: unknown[]) => c.insert(...args),
      update: (...args: unknown[]) => c.update(...args),
      transaction: async (fn: (tx: unknown) => unknown) => fn(c),
    },
    reportsTable,
    findingsTable,
    usersTable,
    projectsTable,
  };
});

// The user the fake session middleware attaches. Null models the router being
// reached without a session, which requireAuth prevents in production.
let currentUser: { id: number; email: string; name: string } | null = null;
let app: express.Express;

// A request that will succeed, so each test only has to say what it changes.
const postGenerate = () =>
  request(app)
    .post("/generate")
    .attach("video", Buffer.from("not a real video"), {
      filename: "walk.mov",
      contentType: "video/quicktime",
    });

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
  vi.mocked(analyzeVideo).mockClear();
});

describe("POST /generate, the project is mandatory", () => {
  // Each of these asserts analyzeVideo was never called, not just the status.
  // A 400 that arrives after the upload has been analysed still costs Gemini
  // quota and two to three minutes of a PM's time standing on a jobsite.
  it("rejects a request that names no project", async () => {
    const res = await postGenerate();

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/exactly one of project_id or new_project_name/);
    expect(analyzeVideo).not.toHaveBeenCalled();
  });

  it("rejects a request that names both an existing and a new project", async () => {
    const res = await postGenerate()
      .field("project_id", "4")
      .field("new_project_name", "Perry's - Katy");

    expect(res.status).toBe(400);
    expect(analyzeVideo).not.toHaveBeenCalled();
  });

  it("rejects a project_id that does not exist, before analysing the video", async () => {
    queryResults = [[]]; // the up-front existence check finds nothing

    const res = await postGenerate().field("project_id", "999");

    expect(res.status).toBe(400);
    expect(res.body.error).toBe("Project not found");
    expect(analyzeVideo).not.toHaveBeenCalled();
  });

  it("rejects a non-numeric project_id", async () => {
    const res = await postGenerate().field("project_id", "abc");

    expect(res.status).toBe(400);
    expect(analyzeVideo).not.toHaveBeenCalled();
  });
});

describe("POST /generate, attaching the project", () => {
  it("creates the project and the report in the same transaction for a new name", async () => {
    currentUser = { id: 3, email: "garrett@tmeco.com", name: "Garrett Harman" };

    const res = await postGenerate().field(
      "new_project_name",
      "Perry's - Cypress Wood",
    );

    expect(res.status).toBe(200);

    // The project row was written, and the report points at it. Asserting on
    // insertedValues rather than the response is the point: the response could
    // echo the submitted name back while the report was written with a null or
    // stale project.
    const projectInsert = insertedValues.find(
      (v) => "name" in v && !("summary" in v),
    );
    expect(projectInsert?.name).toBe("Perry's - Cypress Wood");

    const reportInsert = insertedValues.find((v) => "summary" in v);
    expect(reportInsert?.projectId).toBe(CREATED_PROJECT_ID);

    expect(res.body.project_id).toBe(CREATED_PROJECT_ID);
    expect(res.body.project_name).toBe("Perry's - Cypress Wood");
  });

  it("attaches to an existing project without creating a second one", async () => {
    queryResults = [
      [{ id: 4 }], // up-front existence check
      [{ name: "Perry's - Katy" }], // name read inside the transaction
    ];

    const res = await postGenerate().field("project_id", "4");

    expect(res.status).toBe(200);
    expect(res.body.project_id).toBe(4);
    expect(res.body.project_name).toBe("Perry's - Katy");

    // Nothing was inserted into projects. Without this a regression that always
    // creates a project would still return 200 and still look right in the
    // response, while quietly filling the picker with duplicates on every upload.
    const projectInsert = insertedValues.find(
      (v) => "name" in v && !("summary" in v),
    );
    expect(projectInsert).toBeUndefined();

    const reportInsert = insertedValues.find((v) => "summary" in v);
    expect(reportInsert?.projectId).toBe(4);
  });

  it("trims a new project name rather than storing the padding", async () => {
    const res = await postGenerate().field("new_project_name", "   Bay Area   ");

    expect(res.status).toBe(200);
    const projectInsert = insertedValues.find(
      (v) => "name" in v && !("summary" in v),
    );
    expect(projectInsert?.name).toBe("Bay Area");
  });

  it("treats a whitespace-only new project name as no project at all", async () => {
    const res = await postGenerate().field("new_project_name", "    ");

    expect(res.status).toBe(400);
    expect(analyzeVideo).not.toHaveBeenCalled();
  });
});

describe("POST /generate, recording the owner", () => {
  it("writes the session user's id into the report row", async () => {
    currentUser = { id: 3, email: "garrett@tmeco.com", name: "Garrett Harman" };

    const res = await postGenerate().field("new_project_name", "Owned Site");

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

    const res = await postGenerate().field("new_project_name", "Owned Site");

    expect(res.status).toBe(200);
    const reportInsert = insertedValues.find((v) => "summary" in v);
    expect(reportInsert?.createdBy).toBeNull();
    // Both halves of the response, not just the name. They come from different
    // places (the returned row vs the session) and could disagree.
    expect(res.body.created_by).toBeNull();
    expect(res.body.created_by_name).toBeNull();
  });
});

describe("GET /, the list", () => {
  const reportRow = (id: number, createdBy: number | null) => ({
    id,
    projectId: 10 + id,
    overallStatus: "NOT READY",
    pdfPath: null,
    createdBy,
    createdAt: new Date("2026-01-01T00:00:00Z"),
  });

  it("returns the owner's name, and null for a report that has none", async () => {
    queryResults = [
      // The joined rows, newest first.
      [
        {
          report: reportRow(2, 3),
          ownerName: "Garrett Harman",
          projectName: "Perry's - Katy",
        },
        {
          report: reportRow(1, null),
          ownerName: null,
          projectName: "Perry's - Cypress Wood",
        },
      ],
      // The findings-count query.
      [{ reportId: 2, cnt: 4 }],
    ];

    const res = await request(app).get("/");

    expect(res.status).toBe(200);
    // Both reports come back, the unowned one included, and its owner fields are
    // null rather than missing.
    expect(res.body).toHaveLength(2);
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

  it("joins users LEFT and projects INNER", async () => {
    queryResults = [
      [{ report: reportRow(1, null), ownerName: null, projectName: "Site" }],
      [],
    ];

    await request(app).get("/");

    // Asserted per table because the mock's rows are identical either way, and
    // because the route now emits both kinds. An inner join on users would delete
    // every pre-ownership report from every PM's list with no error anywhere.
    expect(builderCalls).toContain("leftJoin:users");
    expect(builderCalls).not.toContain("innerJoin:users");
    expect(builderCalls).toContain("innerJoin:projects");
  });

  it("reads project_name from the join, not from the report row", async () => {
    queryResults = [
      [
        {
          // A stale name on the report row. If the route ever reads the name off
          // the report instead of the joined project, this is what leaks out, and
          // renaming a jobsite would stop taking effect on its past reports.
          report: { ...reportRow(1, null), projectName: "STALE" },
          ownerName: null,
          projectName: "Perry's - Cypress Wood",
        },
      ],
      [],
    ];

    const res = await request(app).get("/");

    expect(res.body[0].project_name).toBe("Perry's - Cypress Wood");
    expect(res.body[0].project_id).toBe(11);
  });
});

describe("GET /:reportId, the detail", () => {
  const detailRow = (createdBy: number | null) => ({
    id: 5,
    projectId: 4,
    walkthroughDate: null,
    summary: "summary",
    overallStatus: "NOT READY",
    actionItemsForGc: [],
    pdfPath: null,
    createdBy,
    createdAt: new Date("2026-01-01T00:00:00Z"),
  });

  it("returns the owner's name and the project", async () => {
    queryResults = [
      [
        {
          report: detailRow(3),
          ownerName: "Garrett Harman",
          projectName: "Perry's - Katy",
        },
      ],
      [], // findings
    ];

    const res = await request(app).get("/5");

    expect(res.status).toBe(200);
    expect(res.body.created_by).toBe(3);
    expect(res.body.created_by_name).toBe("Garrett Harman");
    expect(res.body.project_id).toBe(4);
    expect(res.body.project_name).toBe("Perry's - Katy");
  });

  it("still serves a report created before ownership existed", async () => {
    queryResults = [
      [{ report: detailRow(null), ownerName: null, projectName: "Site" }],
      [],
    ];

    const res = await request(app).get("/5");

    expect(res.status).toBe(200);
    expect(res.body.created_by).toBeNull();
    expect(res.body.created_by_name).toBeNull();
    expect(builderCalls).toContain("leftJoin:users");
    expect(builderCalls).not.toContain("innerJoin:users");
    expect(builderCalls).toContain("innerJoin:projects");
  });

  it("404s an unknown report", async () => {
    queryResults = [[]];
    const res = await request(app).get("/999");
    expect(res.status).toBe(404);
  });
});
