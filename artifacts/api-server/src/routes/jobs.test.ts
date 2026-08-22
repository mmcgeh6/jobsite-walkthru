import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

// What this file protects: the fact that every query in this router is scoped to
// the caller. The reports list deliberately shows everyone's reports, so the
// obvious-looking "make it consistent" change here would expose one PM's
// in-flight uploads and failures to another, and the mock cannot tell a scoped
// query from an unscoped one by its results. The conditions are asserted
// directly, for the same reason the ownership tests assert join kinds.

let queryResults: unknown[][] = [];
let queryIndex = 0;
const conditions: string[] = [];
let deleteReturns: unknown[] = [];

/** Column stand-ins that carry their own name, so a condition is readable. */
const fakeTable = (table: string, columns: string[]) =>
  Object.fromEntries([
    ["__table", table],
    ...columns.map((c) => [c, { __col: `${table}.${c}` }]),
  ]) as Record<string, never>;

function describeCondition(node: unknown): string {
  if (node == null) return "";
  const n = node as {
    queryChunks?: unknown[];
    value?: unknown;
    __col?: string;
  };
  if (typeof n.__col === "string") return n.__col;
  if (Array.isArray(n.queryChunks))
    return n.queryChunks.map(describeCondition).join("");
  if (Array.isArray(n.value)) return n.value.join("");
  return "";
}

vi.mock("@workspace/db", () => {
  const reportJobsTable = fakeTable("report_jobs", [
    "id",
    "status",
    "createdBy",
    "updatedAt",
    "projectId",
    "createdAt",
  ]);
  const projectsTable = fakeTable("projects", ["id", "name"]);

  const chain: Record<string, unknown> = {};
  const c = chain as {
    [k: string]: (...args: unknown[]) => unknown;
    then: (resolve: (v: unknown) => void) => void;
  };
  for (const m of [
    "select",
    "from",
    "leftJoin",
    "orderBy",
    "limit",
    "delete",
  ]) {
    c[m] = () => c;
  }
  c.where = (cond: unknown) => {
    conditions.push(describeCondition(cond));
    return c;
  };
  c.returning = () => Promise.resolve(deleteReturns);
  c.then = (resolve: (v: unknown) => void) =>
    resolve(queryResults[queryIndex++] ?? []);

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
    db: {
      select: (...args: unknown[]) => c.select(...args),
      delete: (...args: unknown[]) => c.delete(...args),
    },
    reportJobsTable,
    projectsTable,
  };
});

let app: express.Express;
let currentUser: { id: number; email: string; name: string } | null = null;

beforeAll(async () => {
  const router = (await import("./jobs")).default;
  app = express();
  app.use((req, _res, next) => {
    (req as unknown as { log: Record<string, () => void> }).log = {
      info: () => {},
      warn: () => {},
      error: () => {},
    };
    if (currentUser) req.user = currentUser;
    next();
  });
  app.use(router);
});

beforeEach(() => {
  queryResults = [];
  queryIndex = 0;
  conditions.length = 0;
  deleteReturns = [];
  currentUser = { id: 3, email: "garrett@tmeco.com", name: "Garrett Harman" };
});

const jobRow = (overrides: Record<string, unknown> = {}) => ({
  job: {
    id: 5,
    status: "running",
    stage: "analyzing",
    newProjectName: null,
    reportId: null,
    error: null,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
    ...overrides,
  },
  projectName: "Perry's - Katy",
});

describe("GET /", () => {
  it("scopes the list to the calling PM", async () => {
    queryResults = [[jobRow()]];

    const res = await request(app).get("/");

    expect(res.status).toBe(200);
    // The assertion this file exists for. An unscoped list would return exactly
    // the same rows through this mock and look perfectly correct.
    expect(conditions.join("|")).toContain("report_jobs.createdBy");
  });

  it("names the project a job will create, when it has not been created yet", async () => {
    // A job for a brand new project has no project row to join to until it
    // succeeds. Without the fallback the PM sees a blank row and cannot tell two
    // simultaneous uploads apart.
    queryResults = [
      [
        {
          job: { ...jobRow().job, newProjectName: "Brand New Site" },
          projectName: null,
        },
      ],
    ];

    const res = await request(app).get("/");

    expect(res.body[0].project_name).toBe("Brand New Site");
  });

  it("401s without a session", async () => {
    currentUser = null;
    const res = await request(app).get("/");
    expect(res.status).toBe(401);
  });
});

describe("GET /:jobId", () => {
  it("scopes the lookup to the calling PM", async () => {
    queryResults = [[jobRow()]];

    const res = await request(app).get("/5");

    expect(res.status).toBe(200);
    expect(res.body.id).toBe(5);
    const all = conditions.join("|");
    expect(all).toContain("report_jobs.id");
    expect(all).toContain("report_jobs.createdBy");
  });

  it("404s another PM's job exactly as it 404s a missing one", async () => {
    queryResults = [[]];

    const res = await request(app).get("/5");

    // Not 403. A different status would confirm that a given job id is real.
    expect(res.status).toBe(404);
  });

  it("rejects a non-numeric id before querying", async () => {
    const res = await request(app).get("/not-a-number");

    expect(res.status).toBe(400);
    expect(conditions).toHaveLength(0);
  });
});

describe("DELETE /:jobId", () => {
  it("only ever deletes a failed job belonging to the caller", async () => {
    deleteReturns = [{ id: 5 }];

    const res = await request(app).delete("/5");

    expect(res.status).toBe(204);
    const all = conditions.join("|");
    expect(all).toContain("report_jobs.id");
    expect(all).toContain("report_jobs.createdBy");
    // The status guard is the important one: deleting a queued or running job
    // leaves the runner writing to a row that no longer exists and orphans the
    // video it is reading from.
    expect(all).toContain("report_jobs.status");
  });

  it("404s when nothing matched", async () => {
    deleteReturns = [];

    const res = await request(app).delete("/5");

    expect(res.status).toBe(404);
  });
});
