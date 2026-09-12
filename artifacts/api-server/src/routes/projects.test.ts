import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import express from "express";
import request from "supertest";
import fs from "fs";
import path from "path";

// The three project routes. GET is small but load-bearing (it is the only
// source for the upload form's mandatory picker); PATCH is the operation this
// card exists for; DELETE is the narrow one and the one that can destroy a row.
//
// What this file can and cannot prove is worth stating, because the line is not
// obvious. There is no Postgres under `pnpm test`, so every query here runs
// against a recording fake. That is enough for the parts that are decisions:
// which statements are issued and in what order, how a constraint name becomes
// a sentence, what the response shape is, what the audit line carries, and
// which inputs are refused before anything is written.
//
// It is NOT enough for anything the database itself decides: whether the two
// count subqueries multiply each other, whether those constraint names exist,
// whether a failed job row really goes with its project. Those live in
// `projects.live-test.ts`, which does NOT run under `pnpm test` and is not
// meant to: it needs a database, so it runs from
// `scripts/projects-live-harness.mjs`, listed with the other manual gates in
// CLAUDE.md. That is a deliberate split, not missing coverage, and it is worth
// knowing that the gate found THREE bugs this file was green over: the wrong
// SQLSTATE for a RESTRICT refusal, drizzle wrapping the driver error, and a
// correlated subquery rendering unqualified.
//
// The constraint names are additionally pinned against the migration files
// below, so a rename in a future migration cannot pass unnoticed even without
// the gate.

let queryResults: unknown[][] = [];
let queryIndex = 0;
let builderCalls: string[] = [];
let failNextQuery = false;
let throwOnDelete: unknown = null;
const logCalls: { level: string; payload: unknown; message: string }[] = [];

vi.mock("@workspace/db", () => {
  // Columns carry their own name so the ordering can be asserted on the COLUMN,
  // not merely on "an orderBy happened". drizzle's asc() returns an SQL object
  // whose queryChunks hold the operand verbatim, so the tag is readable without
  // executing anything.
  const col = (name: string) => ({ __col: name });
  const projectsTable = {
    __table: "projects",
    id: col("projects.id"),
    name: col("projects.name"),
    createdAt: col("projects.created_at"),
  };
  const reportsTable = {
    __table: "reports",
    projectId: col("reports.project_id"),
  };
  const reportJobsTable = {
    __table: "report_jobs",
    id: col("report_jobs.id"),
    projectId: col("report_jobs.project_id"),
    status: col("report_jobs.status"),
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

  // One chain object standing in for every builder. Each call records a tag so
  // a test can assert the STATEMENTS a route issued, and awaiting it yields the
  // next scripted result.
  const chain: Record<string, unknown> = {};
  const c = chain as {
    [k: string]: (...args: unknown[]) => unknown;
    then: (resolve: (v: unknown) => void, reject: (e: unknown) => void) => void;
  };
  for (const m of [
    "select",
    "from",
    "where",
    "orderBy",
    "update",
    "set",
    "delete",
    "returning",
    "for",
  ]) {
    c[m] = (...args: unknown[]) => {
      const target = (args[0] as { __table?: string } | undefined)?.__table;
      const column = columnOf(args[0]);
      let tag = m;
      if (target) tag += `:${target}`;
      else if (column) tag += `:${column}`;
      builderCalls.push(tag);
      // The refusal is raised by the DELETE against `projects`, which is the
      // only statement a foreign key can reject here.
      if (m === "delete" && target === "projects" && throwOnDelete) {
        const err = throwOnDelete;
        throwOnDelete = null;
        throw err;
      }
      return c;
    };
  }
  c.then = (resolve, reject) => {
    if (failNextQuery) {
      failNextQuery = false;
      reject(
        new Error("connection to db-internal-99 refused: password=hunter2"),
      );
      return;
    }
    resolve(queryResults[queryIndex++] ?? []);
  };
  const db = c as unknown as Record<string, unknown>;
  // `$count` builds the two correlated count subqueries at MODULE LOAD, so a
  // mock without it fails the import of the route rather than one test. The
  // shape it returns does not matter here: results come from `queryResults`,
  // and what the statement actually renders is pinned by
  // `projects-count-sql.test.ts` and executed by the live gate.
  db.$count = () => ({ __col: "count" });
  // The transaction runs its callback against the same chain, and rethrows so
  // the route's own .catch sees whatever the callback threw. That is the whole
  // contract the route depends on.
  db.transaction = async (fn: (tx: unknown) => Promise<unknown>) => {
    builderCalls.push("BEGIN");
    try {
      const result = await fn(c);
      builderCalls.push("COMMIT");
      return result;
    } catch (err) {
      builderCalls.push("ROLLBACK");
      throw err;
    }
  };

  return {
    db,
    projectsTable,
    reportsTable,
    reportJobsTable,
    findingsTable: {},
    usersTable: {},
  };
});

let app: express.Express;

beforeAll(async () => {
  const router = (await import("./projects")).default;
  app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const record = (level: string) => (payload: unknown, message?: string) => {
      logCalls.push({ level, payload, message: message ?? "" });
    };
    (req as unknown as { log: Record<string, unknown> }).log = {
      info: record("info"),
      warn: record("warn"),
      error: record("error"),
    };
    (req as unknown as { user: { id: number } }).user = { id: 7 };
    next();
  });
  app.use(router);
});

beforeEach(() => {
  queryResults = [];
  queryIndex = 0;
  builderCalls = [];
  failNextQuery = false;
  throwOnDelete = null;
  logCalls.length = 0;
});

/**
 * A refusal shaped the way node-postgres shapes one.
 *
 * The default code is `23001`, restrict_violation, which is what Postgres
 * ACTUALLY raises for an explicit `ON DELETE RESTRICT` and therefore the only
 * one either of this route's foreign keys can produce. This fixture used to say
 * `23503` and every test here passed while the real route answered 500 to every
 * refusal, because a fake database raises whatever the fixture invents. Verified
 * against a real driver in `projects.live-test.ts`; the code here is pinned to
 * what that measured.
 */
function foreignKeyViolation(constraint: string, code = "23001") {
  return Object.assign(new Error("update or delete on table violates"), {
    code,
    constraint,
    table: "projects",
  });
}

describe("GET /api/projects", () => {
  it("maps every project to the contract shape, counts included", async () => {
    queryResults = [
      [
        {
          id: 1,
          name: "Perry's - Cypress Wood",
          createdAt: new Date("2026-07-01T00:00:00Z"),
          reportCount: 3,
          activeUploadCount: 0,
          failedUploadCount: 2,
        },
      ],
    ];

    const res = await request(app).get("/");

    expect(res.status).toBe(200);
    expect(res.body).toEqual([
      {
        id: 1,
        name: "Perry's - Cypress Wood",
        created_at: "2026-07-01T00:00:00.000Z",
        report_count: 3,
        active_upload_count: 0,
        failed_upload_count: 2,
      },
    ]);
  });

  it("maps each count from its OWN column, so two cannot be crossed", () => {
    // Three integers of the same type in one object: swapping two is silent at
    // every other layer. The fixture above gives each a distinct value, and
    // this asserts the mapping rather than the presence of the key.
    queryResults = [
      [
        {
          id: 1,
          name: "A",
          createdAt: new Date("2026-07-01T00:00:00Z"),
          reportCount: 7,
          activeUploadCount: 5,
          failedUploadCount: 3,
        },
      ],
    ];

    return request(app)
      .get("/")
      .then((res) => {
        expect(res.body[0].report_count).toBe(7);
        expect(res.body[0].active_upload_count).toBe(5);
        expect(res.body[0].failed_upload_count).toBe(3);
      });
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

describe("PATCH /api/projects/:projectId", () => {
  // Three statements, in one transaction: read the OLD name (Postgres cannot
  // return it, RETURNING yields the row after the update), update, then read
  // the counts. The scripted results are positional, so this list IS the
  // statement order.
  const before = [{ name: "Perrys - Cyprus Wood" }];
  const updated: unknown[] = [];
  const withCounts = [
    {
      id: 4,
      name: "Perry's - Cypress Wood",
      createdAt: new Date("2026-07-01T00:00:00Z"),
      reportCount: 3,
      activeUploadCount: 0,
    },
  ];
  const renameFlow = [before, updated, withCounts];

  it("stores the TRIMMED name and answers with the refreshed counts", async () => {
    queryResults = renameFlow;

    const res = await request(app)
      .patch("/4")
      .send({ name: "  Perry's - Cypress Wood  " });

    expect(res.status).toBe(200);
    expect(res.body.name).toBe("Perry's - Cypress Wood");
    expect(res.body.report_count).toBe(3);
  });

  it("refuses a name that is only whitespace, and writes nothing", async () => {
    const res = await request(app).patch("/4").send({ name: "   " });

    expect(res.status).toBe(400);
    // The world, not the response: a 400 that had already issued the UPDATE
    // would look identical from here.
    expect(builderCalls).not.toContain("update:projects");
  });

  it("measures the 120 limit on the TRIMMED value, so leading spaces do not buy length", async () => {
    // 118 spaces plus 3 characters: over the cap raw, under it trimmed. The
    // version that measures the raw string rejects this.
    queryResults = renameFlow;

    const res = await request(app)
      .patch("/4")
      .send({ name: `${" ".repeat(118)}Ace` });

    expect(res.status).toBe(200);
  });

  it("refuses an object carrying anything other than a name", async () => {
    // additionalProperties: false on the contract. Without it a client could
    // send { name, revision } and read the extra field as honoured when the
    // route has never looked at it.
    const res = await request(app)
      .patch("/4")
      .send({ name: "Fine", expected_revision: 3 });

    expect(res.status).toBe(400);
    expect(builderCalls).not.toContain("update:projects");
  });

  it("refuses a name over 120 characters once trimmed", async () => {
    const res = await request(app)
      .patch("/4")
      .send({ name: "x".repeat(121) });

    expect(res.status).toBe(400);
    expect(builderCalls).not.toContain("update:projects");
  });

  it.each([
    ["a NUL byte", "Perry\u0000s - Katy"],
    ["a newline", "Perry\ns - Katy"],
  ])("refuses %s in the middle of a name", async (_label, name) => {
    // Measured against production, not imagined: before this check existed a
    // name carrying a NUL answered 500, because Postgres refuses it in text and
    // the value reached the INSERT. A newline forges lines in the log that the
    // rename designates as the only record of the old name.
    //
    // The escapes are written rather than the literal bytes because the literal
    // bytes do not survive a patch: an earlier version of BOTH this test and
    // the check it covers was silently dropped by the editing tooling, and
    // shipped in a commit claiming they existed.
    const res = await request(app).patch("/4").send({ name });

    expect(res.status).toBe(400);
    expect(builderCalls).not.toContain("update:projects");
  });

  it("refuses a project id that is not a plain integer", async () => {
    const res = await request(app).patch("/1e2").send({ name: "Fine" });

    expect(res.status).toBe(400);
    expect(builderCalls).not.toContain("update:projects");
  });

  it("answers 404 rather than 409 when the jobsite is not there", async () => {
    // The FIRST statement finds nothing, so the update never runs.
    queryResults = [[]];

    const res = await request(app).patch("/4").send({ name: "Fine" });

    expect(res.status).toBe(404);
  });

  it("NEVER touches reports: the statement names projects and nothing else", async () => {
    queryResults = renameFlow;

    await request(app).patch("/4").send({ name: "Fine" });

    // The guarantee that keeps a rename off the optimistic-lock token and out
    // of the Dropbox sweeper's eligibility set. A `revision` bump added here
    // would issue an update against `reports` and this goes red.
    expect(builderCalls).toContain("update:projects");
    expect(builderCalls).not.toContain("update:reports");
    expect(builderCalls).not.toContain("delete:reports");
  });

  it("LOCKS the row it is about to rename, before reading the old name", async () => {
    queryResults = renameFlow;

    await request(app).patch("/4").send({ name: "Fine" });

    // The audit line's previousName is the only record of what the jobsite used
    // to be called, and without the lock two concurrent renames read the same
    // old name and one of the two lines is a lie. Asserted on the ORDER, not
    // merely on the presence of a lock: a `for update` taken after the write
    // would protect nothing.
    const locked = builderCalls.indexOf("for");
    const updated = builderCalls.indexOf("update:projects");
    expect(locked).toBeGreaterThanOrEqual(0);
    expect(updated).toBeGreaterThan(locked);
  });

  it("records how many stored PDFs it invalidated", async () => {
    queryResults = renameFlow;

    await request(app).patch("/4").send({ name: "Fine" });

    const line = logCalls.find((l) => l.message === "renamed a project");
    expect(line).toBeDefined();
    expect(line?.payload).toMatchObject({
      projectId: 4,
      renamedBy: 7,
      previousName: "Perrys - Cyprus Wood",
      newName: "Fine",
      reportsAffected: 3,
    });
  });
});

describe("DELETE /api/projects/:projectId", () => {
  it("sweeps failed uploads and removes the jobsite, in that order", async () => {
    queryResults = [[{ id: 11 }], [{ id: 4 }]];

    const res = await request(app).delete("/4");

    expect(res.status).toBe(204);
    // Order matters and the tags prove it: the job sweep is inside the same
    // transaction as the delete, so a refusal takes the sweep back with it.
    const begin = builderCalls.indexOf("BEGIN");
    const jobs = builderCalls.indexOf("delete:report_jobs");
    const project = builderCalls.indexOf("delete:projects");
    const commit = builderCalls.indexOf("COMMIT");
    expect(begin).toBeGreaterThanOrEqual(0);
    expect(jobs).toBeGreaterThan(begin);
    expect(project).toBeGreaterThan(jobs);
    expect(commit).toBeGreaterThan(project);
  });

  it("says REPORTS when the reports constraint refuses", async () => {
    queryResults = [[]];
    throwOnDelete = foreignKeyViolation("reports_project_id_projects_id_fk");

    const res = await request(app).delete("/4");

    expect(res.status).toBe(409);
    expect(res.body.error).toContain("reports");
    expect(builderCalls).toContain("ROLLBACK");
  });

  it("says UPLOAD when the jobs constraint refuses, not reports", async () => {
    queryResults = [[]];
    throwOnDelete = foreignKeyViolation(
      "report_jobs_project_id_projects_id_fk",
    );

    const res = await request(app).delete("/4");

    expect(res.status).toBe(409);
    expect(res.body.error).toContain("upload");
    // The failure this separation exists to prevent: sending a PM to look for
    // reports that are not there.
    expect(res.body.error).not.toContain("reports");
  });

  it("finds the refusal when drizzle has WRAPPED it, which is what really happens", async () => {
    // drizzle does not hand the driver error up untouched: what arrives is a
    // plain Error reading "Failed query: ..." with no code and no constraint,
    // and the pg DatabaseError hangs off `.cause`. Every 409 in production
    // takes this path, and every other test in this file takes the direct one,
    // so without this the cause-chain walk could be deleted and the suite would
    // stay green. Measured against a real driver by the live gate; pinned here
    // so it needs no database.
    queryResults = [[]];
    throwOnDelete = Object.assign(
      new Error('Failed query: delete from "projects" where "id" = $1'),
      { cause: foreignKeyViolation("reports_project_id_projects_id_fk") },
    );

    const res = await request(app).delete("/4");

    expect(res.status).toBe(409);
    expect(res.body.error).toContain("reports");
  });

  it("still answers 409 when the wrapper carries a code of its own", async () => {
    // THE WALK MUST ASK THIS ROUTE'S QUESTION AT EACH LINK, not stop at the
    // first link that happens to carry a code and let the caller judge it
    // afterwards. The two read as equivalent and are not: a wrapper with its own
    // code hides the refusal underneath, and the route falls back to a generic
    // 500 for a delete it knows exactly why it refused. That is the defect this
    // repository already shipped once, when every refusal answered 500.
    //
    // Measured before this test existed: rewriting the walk to the post-hoc
    // form left all 29 tests in this file green, because no fixture anywhere put
    // a code on the wrapper. Inert against the installed query builder, whose
    // wrapper carries none, so the shape has to be driven deliberately.
    queryResults = [[]];
    throwOnDelete = Object.assign(
      new Error('Failed query: delete from "projects" where "id" = $1'),
      {
        code: "ECONNRESET",
        cause: foreignKeyViolation("reports_project_id_projects_id_fk"),
      },
    );

    const res = await request(app).delete("/4");

    expect(res.status).toBe(409);
    expect(res.body.error).toContain("reports");
  });

  it("gives up rather than looping on a cause chain that cycles", async () => {
    queryResults = [[]];
    const a = new Error("a");
    const b = new Error("b");
    (a as Error & { cause?: unknown }).cause = b;
    (b as Error & { cause?: unknown }).cause = a;
    throwOnDelete = a;

    const res = await request(app).delete("/4");

    // A 500 is the right answer here: no constraint was identified, so nothing
    // may claim reports are in the way. What matters is that it ANSWERS.
    expect(res.status).toBe(500);
  });

  it("also handles 23503, in case a future migration makes either key NO ACTION", async () => {
    queryResults = [[]];
    throwOnDelete = foreignKeyViolation(
      "reports_project_id_projects_id_fk",
      "23503",
    );

    const res = await request(app).delete("/4");

    expect(res.status).toBe(409);
  });

  it("does NOT claim reports exist when an unknown constraint refuses", async () => {
    queryResults = [[]];
    throwOnDelete = foreignKeyViolation("some_future_table_project_id_fk");

    const res = await request(app).delete("/4");

    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain("reports");
  });

  it("answers 404 when the jobsite is already gone", async () => {
    queryResults = [[], []];

    const res = await request(app).delete("/4");

    expect(res.status).toBe(404);
  });

  it("refuses a project id that is not a plain integer, before any statement", async () => {
    const res = await request(app).delete("/-1");

    expect(res.status).toBe(400);
    expect(builderCalls).not.toContain("BEGIN");
  });

  /**
   * The fence, and what it is for.
   *
   * The confirmation the PM reads is computed from a list fetched earlier. An
   * upload can fail between that fetch and the tap, and the sentence they
   * agreed to would then have understated what the tap destroys: the delete
   * sweeps every failed row, and the retention keep set is derived from those
   * rows, so a walkthrough still inside its hold goes with them. The panel
   * therefore sends the number it SHOWED, and the delete refuses if it finds
   * more than that.
   *
   * Only an increase refuses. A row dismissed in the meantime leaves fewer
   * than were acknowledged, and the PM already agreed to more than that.
   */
  it("refuses when MORE failed uploads arrived than the confirmation showed", async () => {
    queryResults = [[{ id: 11 }, { id: 12 }], [{ id: 4 }]];

    const res = await request(app).delete("/4?failed_uploads_seen=1");

    expect(res.status).toBe(409);
    // The sweep has to be taken back with it. Without the rollback the fence
    // refuses AND destroys the rows it refused over, which is worse than no
    // fence at all.
    expect(builderCalls).toContain("ROLLBACK");
    expect(builderCalls).not.toContain("COMMIT");
    // And it must not blame reports: that sends the PM hunting for something
    // that is not there, the same failure the two constraint branches avoid.
    expect(JSON.stringify(res.body)).not.toContain("reports");
    // The SENTENCE, not just the status. Deleting this branch drops the
    // outcome through to the generic 409, which still answers 409 and still
    // says nothing about reports, so a status-only assertion survives it. What
    // the PM would read there is "try again once it finishes", and waiting is
    // the one thing that will not clear this.
    expect(res.body).toEqual({
      error:
        "An upload was filed under this project while you were looking. Refresh to see it.",
    });
    expect(JSON.stringify(res.body)).not.toContain("still processing");
  });

  it("removes when the count matches what the confirmation showed", async () => {
    queryResults = [[{ id: 11 }, { id: 12 }], [{ id: 4 }]];

    const res = await request(app).delete("/4?failed_uploads_seen=2");

    expect(res.status).toBe(204);
    expect(builderCalls).toContain("COMMIT");
  });

  it("removes when FEWER remain than the confirmation showed", async () => {
    // A RETRY landed in between: it deletes the failed row and inserts a
    // queued one, and it is the only thing that lowers this count. A dismissal
    // does not, because it is a soft delete that leaves `status` alone.
    // The PM agreed to lose two and loses one.
    queryResults = [[{ id: 11 }], [{ id: 4 }]];

    const res = await request(app).delete("/4?failed_uploads_seen=2");

    expect(res.status).toBe(204);
  });

  it("removes when no count is sent at all", async () => {
    // The API deploys before the static site, so for a window the page doing
    // the asking is the old one and sends nothing. A missing count must mean
    // no fence rather than a fence against zero, which would refuse every
    // removal of a jobsite that has any failed upload at all.
    queryResults = [[{ id: 11 }], [{ id: 4 }]];

    const res = await request(app).delete("/4");

    expect(res.status).toBe(204);
  });

  it("refuses when a failure arrives under a jobsite the panel called empty", async () => {
    // ZERO is the number the panel sends for the commonest jobsite there is:
    // the one whose confirmation reads "Nothing is filed under it". A fence
    // written as a truthiness check treats that as no fence at all, which
    // leaves the card's own headline scenario unguarded while every other test
    // here stays green.
    queryResults = [[{ id: 11 }], [{ id: 4 }]];

    const res = await request(app).delete("/4?failed_uploads_seen=0");

    expect(res.status).toBe(409);
    expect(builderCalls).toContain("ROLLBACK");
    expect(builderCalls).not.toContain("COMMIT");
  });

  it("does not let an EMPTY count arm a fence against zero", async () => {
    // `?failed_uploads_seen=` is not the parameter being absent, and the
    // difference is the strictest fence there is: z.coerce.number() reads ""
    // as 0, so a value that names nothing would refuse every removal of a
    // jobsite with anything to sweep. Malformed is the honest reading.
    queryResults = [[{ id: 11 }], [{ id: 4 }]];

    const res = await request(app).delete("/4?failed_uploads_seen=");

    expect(res.status).toBe(400);
    expect(builderCalls).not.toContain("BEGIN");
  });

  it("records the refusal, so the race it guards can be counted", async () => {
    // The success path writes an audit line and this one wrote nothing, which
    // makes the fence unfalsifiable in production: there is no way to learn
    // whether the race it exists for ever happens, or whether it is misfiring
    // on a client that serialises the parameter oddly. A guard with no signal
    // cannot be tuned or retired, and its first misfire looks to the PM like a
    // jobsite that simply will not delete.
    queryResults = [[{ id: 11 }, { id: 12 }], [{ id: 4 }]];

    const res = await request(app).delete("/4?failed_uploads_seen=1");

    expect(res.status).toBe(409);
    const refusal = logCalls.find((c) => /refused/i.test(c.message ?? "")) as
      | { payload: Record<string, unknown> }
      | undefined;
    expect(refusal).toBeDefined();
    // BOTH numbers. One of them alone cannot tell a real race from a fence
    // armed against a value nobody showed.
    expect(refusal?.payload).toMatchObject({
      projectId: 4,
      acknowledged: 1,
      found: 2,
    });
  });

  it("refuses a negative count before any statement", async () => {
    const res = await request(app).delete("/4?failed_uploads_seen=-1");

    expect(res.status).toBe(400);
    expect(builderCalls).not.toContain("BEGIN");
  });

  it("refuses a count that is not a plain integer, before any statement", async () => {
    const res = await request(app).delete("/4?failed_uploads_seen=0x10");

    expect(res.status).toBe(400);
    expect(builderCalls).not.toContain("BEGIN");
  });

  it("records the sweep in the audit line", async () => {
    queryResults = [[{ id: 11 }, { id: 12 }], [{ id: 4 }]];

    await request(app).delete("/4");

    const line = logCalls.find((l) => l.message === "deleted a project");
    expect(line?.payload).toMatchObject({
      projectId: 4,
      deletedBy: 7,
      droppedFailedUploads: 2,
    });
  });
});

describe("the constraint names this route branches on", () => {
  // The two names are the ONLY thing distinguishing the two refusals, and they
  // are string literals in the route. A future migration that recreates either
  // foreign key under a different name would leave both branches unreachable
  // and every refusal falling through to a 500, silently. Reading them out of
  // the committed SQL is what makes that loud.
  const drizzleDir = path.resolve(__dirname, "../../../../lib/db/drizzle");

  const allSql = fs
    .readdirSync(drizzleDir)
    .filter((f) => f.endsWith(".sql"))
    .map((f) => fs.readFileSync(path.join(drizzleDir, f), "utf8"))
    .join("\n");

  const routeSource = fs.readFileSync(
    path.resolve(__dirname, "./projects.ts"),
    "utf8",
  );

  it.each([
    "reports_project_id_projects_id_fk",
    "report_jobs_project_id_projects_id_fk",
  ])("%s exists in a committed migration and in the route", (name) => {
    expect(allSql).toContain(name);
    expect(routeSource).toContain(name);
  });

  it("both foreign keys are still RESTRICT, which is what makes the refusal happen at all", () => {
    // If either became CASCADE, deleting a jobsite would silently destroy the
    // general contractor's reports and this route's 409 branch would become
    // dead code. Asserted on the schema rather than the migrations because the
    // schema is what a future `db generate` reads.
    const schema = fs.readFileSync(
      path.resolve(__dirname, "../../../../lib/db/src/schema/reports.ts"),
      "utf8",
    );
    const jobs = fs.readFileSync(
      path.resolve(__dirname, "../../../../lib/db/src/schema/report-jobs.ts"),
      "utf8",
    );
    expect(schema).toMatch(
      /projectId[\s\S]{0,200}?references\(\(\) => projectsTable\.id, \{\s*onDelete: "restrict"/,
    );
    expect(jobs).toMatch(
      /projectId[\s\S]{0,200}?references\(\(\) => projectsTable\.id, \{\s*onDelete: "restrict"/,
    );
  });
});
