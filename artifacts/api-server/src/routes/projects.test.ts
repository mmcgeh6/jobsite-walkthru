import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

// GET /api/projects is small but load-bearing: it is the only source for the
// upload form's project picker, and a project is mandatory, so a broken list
// blocks every report. Three things here are easy to break silently.
//
//  - The alphabetical ordering. Names are deliberately not unique (several
//    jobsites are called "Perry's"), so near-identical entries have to sit next
//    to each other for a PM to tell them apart. Order by id or created_at and the
//    list still renders, still contains everything, and becomes unusable.
//  - The created_at mapping. The column is a Date and the contract says string;
//    dropping the .toISOString() serialises differently with no type error.
//  - The 500 branch, which must return the fixed generic message like every other
//    route in this API rather than the database's own words.

let queryResults: unknown[][] = [];
let queryIndex = 0;
const builderCalls: string[] = [];
let failNextQuery = false;

vi.mock("@workspace/db", () => {
  // Columns carry their own name so the ordering can be asserted on the COLUMN,
  // not merely on "an orderBy happened". drizzle's asc() returns an SQL object
  // whose queryChunks hold the operand verbatim, so the tag is readable without
  // executing anything.
  const projectsTable = {
    __table: "projects",
    id: { __col: "projects.id" },
    name: { __col: "projects.name" },
  };
  const columnOf = (arg: unknown): string => {
    const direct = (arg as { __col?: string } | undefined)?.__col;
    if (direct) return direct;
    const chunks = (arg as { queryChunks?: unknown[] } | undefined)
      ?.queryChunks;
    if (!Array.isArray(chunks)) return "";
    return (
      chunks
        .map((chunk) => (chunk as { __col?: string } | undefined)?.__col)
        .find((name): name is string => typeof name === "string") ?? ""
    );
  };
  const chain: Record<string, unknown> = {};
  const c = chain as {
    [k: string]: (...args: unknown[]) => unknown;
    then: (resolve: (v: unknown) => void, reject: (e: unknown) => void) => void;
  };
  for (const m of ["select", "from", "where", "orderBy"]) {
    c[m] = (...args: unknown[]) => {
      const target = (args[0] as { __table?: string } | undefined)?.__table;
      const col = columnOf(args[0]);
      let tag = m;
      if (target) tag += `:${target}`;
      else if (col) tag += `:${col}`;
      builderCalls.push(tag);
      return c;
    };
  }
  c.then = (resolve, reject) => {
    if (failNextQuery) {
      reject(
        new Error("connection to db-internal-99 refused: password=hunter2"),
      );
      return;
    }
    resolve(queryResults[queryIndex++] ?? []);
  };
  return {
    db: c,
    projectsTable,
    reportsTable: {},
    findingsTable: {},
    usersTable: {},
  };
});

let app: express.Express;

beforeAll(async () => {
  const router = (await import("./projects")).default;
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

beforeEach(() => {
  queryResults = [];
  queryIndex = 0;
  builderCalls.length = 0;
  failNextQuery = false;
});

describe("GET /api/projects", () => {
  it("maps every project to the contract shape with created_at as an ISO string", async () => {
    queryResults = [
      [
        {
          id: 2,
          name: "Bay Area",
          createdAt: new Date("2026-01-01T00:00:00Z"),
        },
      ],
    ];

    const res = await request(app).get("/");

    expect(res.status).toBe(200);
    expect(res.body).toEqual([
      { id: 2, name: "Bay Area", created_at: "2026-01-01T00:00:00.000Z" },
    ]);
  });

  it("orders by name so near-identical jobsites land next to each other", async () => {
    queryResults = [[]];

    await request(app).get("/");

    // The mock cannot sort, so the ordering is asserted on the query, not the
    // response: dropping the orderBy leaves the response identical. Asserting the
    // COLUMN and not just "an orderBy happened" is the point, because ordering by
    // id would also pass the weaker check while scattering the near-identical
    // names this exists to keep together.
    expect(builderCalls).toContain("orderBy:projects.name");
  });

  it("returns an empty array rather than an error on a fresh database", async () => {
    queryResults = [[]];

    const res = await request(app).get("/");

    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
  });

  it("returns the fixed generic 500 and never the underlying error", async () => {
    failNextQuery = true;

    const res = await request(app).get("/");

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: "Failed to list projects" });
    const body = JSON.stringify(res.body);
    expect(body).not.toContain("password");
    expect(body).not.toContain("db-internal-99");
  });
});
