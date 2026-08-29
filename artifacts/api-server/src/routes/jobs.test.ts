import {
  describe,
  it,
  expect,
  vi,
  beforeAll,
  beforeEach,
  afterAll,
} from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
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
// Every `.for(...)` the router asked for. The row lock is the whole of the
// retry's concurrency argument and is invisible to a fake that executes no SQL,
// so the request for it is recorded and asserted instead.
const rowLocks: string[] = [];
// The VALUES of every INSERT, in order.
const inserts: Record<string, unknown>[] = [];
let insertReturns: unknown[] = [];
/**
 * Set to make the INSERT throw, standing in for any failure between the first
 * statement of the transaction and its acknowledgement. Named rather than
 * arranged by monkeypatching the recorder, so the failure being injected is
 * visible in the test that injects it.
 */
let insertThrows: Error | null = null;
/**
 * Whether the last transaction callback COMMITTED.
 *
 * Modelled after drizzle rather than invented: a transaction callback commits
 * when it RETURNS and rolls back only when it THROWS. That is the trap the
 * retry route's sentinel exists for, and a fake that resolved either way would
 * let a version returning a refusal from inside the callback pass, having
 * committed the replacement row it was refusing.
 */
let lastTransactionCommitted: boolean | null = null;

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
    "videoPath",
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
  c.for = (mode: unknown) => {
    rowLocks.push(String(mode));
    return c;
  };
  // An INSERT's RETURNING and a DELETE's RETURNING answer from different
  // queues, because the retry does both inside one transaction and a single
  // queue could not express "the insert landed and the delete matched nothing",
  // which is the case that proves the delete reads its own match count.
  let insertPending = false;
  c.insert = () => {
    insertPending = true;
    return c;
  };
  c.values = (values: unknown) => {
    if (insertThrows) throw insertThrows;
    inserts.push(values as Record<string, unknown>);
    return c;
  };
  c.returning = () => {
    if (insertPending) {
      insertPending = false;
      return Promise.resolve(insertReturns);
    }
    return Promise.resolve(deleteReturns);
  };
  c.then = (resolve: (v: unknown) => void) =>
    resolve(queryResults[queryIndex++] ?? []);

  const transaction = async (cb: (tx: unknown) => Promise<unknown>) => {
    try {
      const result = await cb({
        select: (...args: unknown[]) => c.select(...args),
        insert: (...args: unknown[]) => c.insert(...args),
        delete: (...args: unknown[]) => c.delete(...args),
      });
      lastTransactionCommitted = true;
      return result;
    } catch (err) {
      lastTransactionCommitted = false;
      throw err;
    }
  };

  return {
    MAX_REPORT_JOB_ATTEMPTS: 4,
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
      transaction,
    },
    reportJobsTable,
    projectsTable,
  };
});

// The runner is a module with a live drain loop and its own database import.
// Only the kick matters here, and it is asserted: a retry that commits a queued
// row without waking anything sits until an unrelated upload arrives.
const kickJobRunner = vi.hoisted(() => vi.fn());
vi.mock("../lib/job-runner", () => ({ kickJobRunner }));

let app: express.Express;
let currentUser: { id: number; email: string; name: string } | null = null;

// A real directory, because `can_retry` and the retry's fence are both
// questions about the filesystem. A fixture that faked `fs` would let a version
// answering `status === "failed"` pass, and that version offers the control on
// a walkthrough that is no longer there.
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "jobs-route-"));
process.env.DATA_DIR = tempRoot;
const { VIDEOS_DIR } = await import("../lib/storage-paths");

afterAll(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

/** A walkthrough on disk, so the existence assertions are not vacuous. */
function walkthrough(name: string): string {
  const full = path.join(VIDEOS_DIR, name);
  fs.writeFileSync(full, "not a real video");
  return full;
}

/** The files in the video directory, so a new hard link is visible. */
function videosOnDisk(): string[] {
  return fs.readdirSync(VIDEOS_DIR).sort();
}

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
  rowLocks.length = 0;
  inserts.length = 0;
  insertReturns = [];
  insertThrows = null;
  lastTransactionCommitted = null;
  kickJobRunner.mockClear();
  fs.rmSync(VIDEOS_DIR, { recursive: true, force: true });
  fs.mkdirSync(VIDEOS_DIR, { recursive: true });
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
    videoPath: path.join(VIDEOS_DIR, "absent.mov"),
    originalFilename: "walk.mov",
    mimeType: "video/quicktime",
    projectId: 11,
    createdBy: 3,
    attempts: 4,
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

describe("can_retry", () => {
  /**
   * TWO ROWS THAT DIFFER ONLY IN WHETHER THE FILE EXISTS.
   *
   * One failed row asserting true is hollow: it passes with the filesystem
   * check deleted and the implementation reduced to `status === "failed"`, and
   * that version offers the control on every failure whose walkthrough the
   * retention budget already reclaimed. The pair is what pins the second fact.
   */
  it("is true only when the walkthrough is still on disk", async () => {
    const present = walkthrough("kept.mov");
    queryResults = [
      [
        jobRow({ id: 5, status: "failed", videoPath: present }),
        jobRow({
          id: 6,
          status: "failed",
          videoPath: path.join(VIDEOS_DIR, "reclaimed.mov"),
        }),
      ],
    ];

    const res = await request(app).get("/");

    expect(res.body.map((j: { id: number }) => j.id)).toEqual([5, 6]);
    expect(res.body[0].can_retry).toBe(true);
    expect(res.body[1].can_retry).toBe(false);
  });

  /**
   * The status half, and it is the one a filesystem-only implementation gets
   * wrong: a running job's walkthrough is very much on disk, and offering to
   * retry it would put two runs on one video.
   */
  it("is false for a running job whose walkthrough is on disk", async () => {
    const present = walkthrough("in-flight.mov");
    queryResults = [[jobRow({ id: 7, status: "running", videoPath: present })]];

    const res = await request(app).get("/");

    expect(res.body[0].can_retry).toBe(false);
  });
});

describe("POST /:jobId/retry", () => {
  const failedRow = (videoPath: string) =>
    jobRow({ id: 5, status: "failed", videoPath });

  it("creates a new job over the same walkthrough and removes the old row", async () => {
    const original = walkthrough("original.mov");
    queryResults = [[failedRow(original)], [{ id: 5 }]];
    insertReturns = [
      { ...failedRow(original).job, id: 99, status: "queued", attempts: 3 },
    ];
    deleteReturns = [{ id: 5 }];

    const res = await request(app).post("/5/retry");

    expect(res.status).toBe(200);
    // A DIFFERENT ID FROM THE ONE IN THE PATH, which is the contract's most
    // surprising property and the one a client polling the old id gets wrong.
    expect(res.body.id).toBe(99);
    expect(res.body.status).toBe("queued");
    expect(lastTransactionCommitted).toBe(true);

    // ONE RUN, not a fresh budget of four. The claim spends the last attempt,
    // so no automatic retry follows. A literal here rather than the constant:
    // deriving it from MAX_REPORT_JOB_ATTEMPTS would pass whatever the route
    // computed from the same constant.
    expect(inserts).toHaveLength(1);
    expect(inserts[0].attempts).toBe(3);
    expect(inserts[0].status).toBe("queued");
    // Everything the run needs to repeat, copied rather than re-derived.
    expect(inserts[0].originalFilename).toBe("walk.mov");
    expect(inserts[0].mimeType).toBe("video/quicktime");
    expect(inserts[0].projectId).toBe(11);
    expect(inserts[0].createdBy).toBe(3);

    // THE FENCE. A second link to the same bytes, taken before any write, so a
    // sweep that snapshotted before this request cannot leave the requeued job
    // with nothing to read. The new row points at the link, not the old path.
    expect(videosOnDisk()).toHaveLength(2);
    expect(inserts[0].videoPath).not.toBe(original);
    expect(fs.existsSync(String(inserts[0].videoPath))).toBe(true);

    expect(kickJobRunner).toHaveBeenCalledTimes(1);
  });

  it("takes a row lock before it writes", async () => {
    const original = walkthrough("locked.mov");
    queryResults = [[failedRow(original)], [{ id: 5 }]];
    insertReturns = [{ ...failedRow(original).job, id: 99 }];
    deleteReturns = [{ id: 5 }];

    await request(app).post("/5/retry");

    // FOR UPDATE, and it is the whole of the concurrency argument. This is READ
    // COMMITTED, so without it two presses both read the failed row, both
    // insert a replacement, and only one delete matches: two queued jobs over
    // one walkthrough, and the first run to finish deletes the file under the
    // second. What Postgres does with the lock is Postgres's; that it is asked
    // for is this file's to prove, because a fake executes no SQL.
    expect(rowLocks).toEqual(["update"]);
  });

  it("scopes the retry to the caller's own failed job", async () => {
    const original = walkthrough("scoped.mov");
    queryResults = [[failedRow(original)], [{ id: 5 }]];
    insertReturns = [{ ...failedRow(original).job, id: 99 }];
    deleteReturns = [{ id: 5 }];

    await request(app).post("/5/retry");

    const all = conditions.join("|");
    expect(all).toContain("report_jobs.createdBy");
    expect(all).toContain("report_jobs.status");
    expect(all).toContain("report_jobs.id");
  });

  it("404s a job that is not the caller's own failed one, writing nothing", async () => {
    queryResults = [[]];

    const res = await request(app).post("/5/retry");

    expect(res.status).toBe(404);
    expect(inserts).toHaveLength(0);
    // No link either. The 404 arm runs before the fence is taken, so a refused
    // retry cannot leave a file behind.
    expect(videosOnDisk()).toEqual([]);
  });

  /**
   * THE 409, AND IT IS THE FENCE ANSWERING RATHER THAN A CHECK.
   *
   * The walkthrough being gone is discovered by the hard link failing, which is
   * why nothing is written: a stat would have proved only that the file existed
   * at that instant, and the sweep unlinks in a step separate from the snapshot
   * that decided to.
   */
  it("409s when the walkthrough has been reclaimed, having written nothing", async () => {
    queryResults = [[failedRow(path.join(VIDEOS_DIR, "gone.mov"))]];

    const res = await request(app).post("/5/retry");

    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/upload the video again/i);
    expect(inserts).toHaveLength(0);
    expect(lastTransactionCommitted).toBeNull();
    expect(kickJobRunner).not.toHaveBeenCalled();
  });

  /**
   * A ZERO-ROW DELETE AFTER THE INSERT MUST ROLL BACK, NOT RETURN.
   *
   * This is the trap the sentinel exists for and the one a reading of the code
   * does not surface: a drizzle transaction callback COMMITS when it returns
   * and rolls back only when it throws, so answering 404 from inside would
   * commit the replacement row it was refusing, leaving two jobs over one
   * walkthrough. The status alone cannot tell the two apart, which is why the
   * commit flag is asserted as well.
   */
  it("rolls back rather than committing a replacement when the delete matches nothing", async () => {
    const original = walkthrough("raced.mov");
    queryResults = [[failedRow(original)], [{ id: 5 }]];
    insertReturns = [{ ...failedRow(original).job, id: 99 }];
    deleteReturns = [];

    const res = await request(app).post("/5/retry");

    expect(res.status).toBe(404);
    expect(lastTransactionCommitted).toBe(false);
    // And the link is cleaned up, so a refused retry does not leave 500MB
    // behind for the orphan sweep to find an hour later.
    expect(videosOnDisk()).toEqual(["raced.mov"]);
    expect(kickJobRunner).not.toHaveBeenCalled();
  });

  /**
   * A COMMIT CAN FAIL AFTER POSTGRES APPLIED IT, so a 500 here does not mean
   * the retry is not queued. Kicking anyway costs one query against a real
   * rollback; skipping it leaves a committed retry sitting until an unrelated
   * upload or a restart.
   */
  it("kicks the runner even when the transaction fails, because the commit may have landed", async () => {
    const original = walkthrough("ambiguous.mov");
    queryResults = [[failedRow(original)], [{ id: 5 }]];
    insertThrows = new Error("connection terminated during commit");

    const res = await request(app).post("/5/retry");

    expect(res.status).toBe(500);
    expect(lastTransactionCommitted).toBe(false);
    expect(kickJobRunner).toHaveBeenCalledTimes(1);
    // And the link goes, because this arm cannot tell a rollback from a lost
    // acknowledgement and leaving it would cost 500MB on every one.
    expect(videosOnDisk()).toEqual(["ambiguous.mov"]);
  });

  it("rejects a non-numeric id before touching anything", async () => {
    const res = await request(app).post("/not-a-number/retry");

    expect(res.status).toBe(400);
    expect(conditions).toHaveLength(0);
    expect(videosOnDisk()).toEqual([]);
  });

  it("401s without a session", async () => {
    currentUser = null;

    const res = await request(app).post("/5/retry");

    expect(res.status).toBe(401);
    expect(conditions).toHaveLength(0);
  });
});
