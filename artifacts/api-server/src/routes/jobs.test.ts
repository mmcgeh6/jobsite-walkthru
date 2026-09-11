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
// The REAL leaf, deliberately not stubbed. `../lib/job-runner` is mocked
// wholesale below, so a predicate living there would be undefined in every test
// in this file, and stubbing it in the mock factory would make every assertion
// here measure the fake instead of the route.
import { REFUSED_WALKTHROUGH } from "../lib/refused-walkthrough";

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
// The SET of every UPDATE, in order, and what its RETURNING answered. Dismissal
// stamps a row rather than removing it, so the columns it writes are the whole
// of it and a fake that executes no SQL cannot show them any other way.
const updates: Record<string, unknown>[] = [];
let updateReturns: unknown[] = [];
// Every `.for(...)` the router asked for. The row lock is the whole of the
// retry's concurrency argument and is invisible to a fake that executes no SQL,
// so the request for it is recorded and asserted instead.
const rowLocks: string[] = [];
/**
 * The ORDER of the operations, which is what the retry's design actually is.
 *
 * Recording that a lock was requested somewhere is not enough: a version that
 * locked AFTER inserting would leave `rowLocks` identical and be wrong, since
 * the second press would have already read the row and inserted its own
 * replacement by then. The sequence is the assertion.
 */
const operations: string[] = [];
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
 * Set to make the transaction reject AFTER the callback resolved.
 *
 * The one shape the fake could not otherwise express, and the only one the
 * route's keep-the-link arm exists for: Postgres applied the commit and the
 * acknowledgement was lost. Injecting from inside `values()` instead models a
 * DEFINITE rollback, so a test driven that way asserts the opposite of the
 * scenario it describes.
 */
let commitThrows: Error | null = null;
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
  // A BOUND VALUE ARRIVES AS A BARE PRIMITIVE, and rendering only objects left
  // every one of them invisible. The stand-in columns below are plain objects
  // rather than drizzle Columns, so `eq` does not wrap the right-hand side in a
  // Param; it puts the raw 5 or "failed" straight into the chunk list.
  //
  // That invisibility is what let the retry's DELETE be asserted by a join of
  // every condition in the request: the two SELECTs contributed all three
  // column names, so deleting the DELETE's WHERE outright, or rewriting it to
  // match on `created_by`, passed every assertion in this file while production
  // issued an unbounded `DELETE FROM report_jobs`.
  if (typeof node !== "object") return String(node);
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

let resetPendingStatements = () => {};
vi.mock("@workspace/db", () => {
  const reportJobsTable = fakeTable("report_jobs", [
    "id",
    "status",
    "createdBy",
    "updatedAt",
    "projectId",
    "createdAt",
    "videoPath",
    // BOTH OF THESE ARE LOAD-BEARING IN THE TEST, not just in the route.
    // `describeCondition` answers "" for an undefined column, so an
    // `isNull(reportJobsTable.dismissedAt)` against a table that does not
    // declare it renders as " is null" with NO column name, and an assertion
    // looking for the predicate passes with it placed on the wrong column.
    "dismissedAt",
    "idempotencyKey",
  ]);
  const projectsTable = fakeTable("projects", ["id", "name"]);

  const chain: Record<string, unknown> = {};
  const c = chain as {
    [k: string]: (...args: unknown[]) => unknown;
    then: (resolve: (v: unknown) => void) => void;
  };
  for (const m of ["from", "leftJoin", "orderBy", "limit"]) {
    c[m] = () => c;
  }
  c.select = () => {
    operations.push("select");
    return c;
  };
  c.delete = () => {
    operations.push("delete");
    return c;
  };
  c.update = () => {
    updatePending = true;
    operations.push("update");
    return c;
  };
  c.set = (values: unknown) => {
    updates.push(values as Record<string, unknown>);
    return c;
  };
  c.where = (cond: unknown) => {
    const described = describeCondition(cond);
    conditions.push(described);
    // Against the OPERATION, so a predicate can be asserted per statement
    // rather than against a join of the whole request.
    operations.push(`where(${described})`);
    return c;
  };
  c.for = (mode: unknown) => {
    rowLocks.push(String(mode));
    operations.push(`for(${String(mode)})`);
    return c;
  };
  // An INSERT's RETURNING and a DELETE's RETURNING answer from different
  // queues, because the retry does both inside one transaction and a single
  // queue could not express "the insert landed and the delete matched nothing",
  // which is the case that proves the delete reads its own match count.
  let insertPending = false;
  let updatePending = false;
  // RESET BETWEEN TESTS. Both flags are cleared only by `returning()`, so a
  // statement that throws before it reaches one leaves its flag set and the
  // NEXT test's `returning()` answers from the wrong queue. Nothing triggers it
  // today because no test makes a statement throw, which is exactly the state
  // in which the trap is invisible.
  resetPendingStatements = () => {
    insertPending = false;
    updatePending = false;
  };
  c.insert = () => {
    insertPending = true;
    operations.push("insert");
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
    if (updatePending) {
      updatePending = false;
      return Promise.resolve(updateReturns);
    }
    return Promise.resolve(deleteReturns);
  };
  c.then = (resolve: (v: unknown) => void) =>
    resolve(queryResults[queryIndex++] ?? []);

  const transaction = async (cb: (tx: unknown) => Promise<unknown>) => {
    let result: unknown;
    try {
      result = await cb({
        select: (...args: unknown[]) => c.select(...args),
        insert: (...args: unknown[]) => c.insert(...args),
        delete: (...args: unknown[]) => c.delete(...args),
      });
    } catch (err) {
      lastTransactionCommitted = false;
      throw err;
    }
    lastTransactionCommitted = true;
    // OUTSIDE the try, so the flag stays `true`. That is the whole point of
    // this seam: the callback returned, so the work is committed as far as it
    // is concerned, and the caller still sees a rejection. Throwing from inside
    // the try would set the flag to false and turn the unknown outcome into a
    // definite rollback, which is the shape the other tests already cover.
    if (commitThrows) throw commitThrows;
    return result;
  };

  return {
    // Kept honest by a test below rather than by hoping: a fabricated constant
    // that the assertion then matches by hand measures nothing if the real one
    // moves.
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
      update: (...args: unknown[]) => c.update(...args),
      transaction,
    },
    reportJobsTable,
    projectsTable,
  };
});

/**
 * Every filesystem call the route made, in order.
 *
 * The fence's ORDER is the whole of it and no outcome assertion can see it.
 * `link(2)` does not touch the inode's mtime, so stamping the new name
 * afterwards leaves a window where the link exists carrying upload time, hours
 * past the video sweep's grace, and that sweep reads a directory and unlinks in
 * one synchronous block. Both orderings leave the same mtime on the same inode
 * at the end, so the only thing that separates them is which syscall went
 * first. Measured as a mutation survivor before this existed.
 */
const fsCalls: string[] = [];
vi.mock("fs/promises", async () => {
  const actual =
    await vi.importActual<typeof import("fs/promises")>("fs/promises");
  const record =
    (name: string, fn: (...a: never[]) => unknown) =>
    (...args: never[]) => {
      fsCalls.push(name);
      return fn(...args);
    };
  const wrapped = {
    ...actual,
    link: record("link", actual.link),
    utimes: record("utimes", actual.utimes),
    unlink: record("unlink", actual.unlink),
    stat: record("stat", actual.stat),
  };
  return { ...wrapped, default: wrapped };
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
  updates.length = 0;
  updateReturns = [];
  rowLocks.length = 0;
  fsCalls.length = 0;
  operations.length = 0;
  inserts.length = 0;
  insertReturns = [];
  insertThrows = null;
  commitThrows = null;
  resetPendingStatements();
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

  /**
   * THE DISMISSAL IS WHAT TAKES IT OFF THIS LIST, and that used to be a side
   * effect of the row being deleted. The row survives now so retention still
   * knows which walkthrough it names, so the hiding has to be asked for.
   * Without this predicate Dismiss does nothing a project manager can see.
   */
  it("leaves out a job the PM has dismissed", async () => {
    queryResults = [[jobRow()]];

    await request(app).get("/");

    expect(conditions.join("|")).toContain("report_jobs.dismissedAt is null");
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
  /**
   * This route answers for ANY status, including succeeded, so it is the one
   * place a dismissed job could still be reported to the tab that was polling
   * it. A dismissed job is gone as far as its owner is concerned.
   */
  it("404s a job the PM has dismissed", async () => {
    queryResults = [[jobRow()]];

    await request(app).get("/5");

    expect(conditions.join("|")).toContain("report_jobs.dismissedAt is null");
  });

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

  /**
   * `can_retry` IS ANSWERED HERE TOO, and nothing asserted it.
   *
   * Both handlers compute it; only the list was exercised, so replacing this
   * one's argument with a literal `false` survived. The generated hook for this
   * route has no call site in the frontend today, which is exactly the
   * condition under which it rots without anybody noticing.
   */
  it("answers can_retry on a single job as well as on the list", async () => {
    const present = walkthrough("detail.mov");
    queryResults = [[jobRow({ id: 5, status: "failed", videoPath: present })]];

    const res = await request(app).get("/5");

    expect(res.body.can_retry).toBe(true);
  });
});

describe("DELETE /:jobId", () => {
  it("only ever dismisses a failed job belonging to the caller", async () => {
    updateReturns = [{ id: 5 }];

    const res = await request(app).delete("/5");

    expect(res.status).toBe(204);
    const all = conditions.join("|");
    expect(all).toContain("report_jobs.id");
    expect(all).toContain("report_jobs.createdBy");
    // The status guard is the important one: dismissing a queued or running job
    // leaves the runner writing to a row it is about to change under itself.
    expect(all).toContain("report_jobs.status");
  });

  /**
   * THE ROW SURVIVES THE DISMISSAL, and this is the whole of the fix.
   *
   * The job row is the only thing in the product that names the walkthrough
   * file on disk. Retention reads `status = 'failed'` rows to decide what to
   * keep, and the video sweep deletes every file that keep set does not name,
   * one hour after its mtime. So removing the row does not merely hide the
   * failure, it hands a walkthrough the hold is supposed to keep for seven days
   * to a sweep that takes it within the hour.
   *
   * Asserting the ABSENCE of the delete rather than just the presence of the
   * update, because a version that stamped the row and then removed it anyway
   * would satisfy every other assertion here.
   */
  it("stamps the row rather than removing the only thing that names the walkthrough", async () => {
    updateReturns = [{ id: 5 }];

    const res = await request(app).delete("/5");

    expect(res.status).toBe(204);
    expect(operations).toContain("update");
    expect(operations).not.toContain("delete");
    expect(updates).toHaveLength(1);
    expect(updates[0].dismissedAt).toBeInstanceOf(Date);
    // Named, because an `isNull` on a column the fake does not declare renders
    // with no column name at all and would satisfy a looser assertion.
    expect(conditions.join("|")).toContain("report_jobs.dismissedAt");
  });

  /**
   * IT MUST NOT TOUCH `updated_at`, and this is the assertion that would have
   * caught the worst version of this change.
   *
   * Retention reads `updated_at` as the FAILURE time: it is what
   * `selectHeldRefusedVideos` measures the seven day window from, and what
   * `selectRetainedVideos` ranks eviction by. Every other UPDATE in this
   * repository carries `updatedAt: new Date()` as a matter of convention, so
   * writing it here is the natural thing to do and it would restart the exact
   * hold this route was changed to preserve, while promoting the row to the top
   * of the eviction order. A dismissal is not a failure and does not re-date
   * one.
   */
  it("does not re-date the failure it is clearing", async () => {
    updateReturns = [{ id: 5 }];

    await request(app).delete("/5");

    expect(updates[0]).not.toHaveProperty("updatedAt");
    expect(Object.keys(updates[0]).sort()).toEqual([
      "dismissedAt",
      "idempotencyKey",
    ]);
  });

  /**
   * AND IT RELEASES THE FENCE, which removing the row used to do for free.
   *
   * `report_jobs_owner_idempotency_key` is what turns a resend into a conflict
   * instead of a second report. Keeping the row would keep that pair occupied,
   * so a project manager who dismissed a failure and sent the same walkthrough
   * again would get a 409 where they used to get an accepted upload. Postgres
   * treats NULLs as distinct, so nulling the key releases the pair exactly the
   * way deleting the row did.
   */
  it("releases the idempotency key it was holding", async () => {
    updateReturns = [{ id: 5 }];

    await request(app).delete("/5");

    expect(updates[0].idempotencyKey).toBeNull();
  });

  it("404s when nothing matched", async () => {
    updateReturns = [];

    const res = await request(app).delete("/5");

    expect(res.status).toBe(404);
  });

  /**
   * THE GUARD, BY ITS RENDERED PREDICATE RATHER THAN BY ITS COLUMN.
   *
   * `toContain("report_jobs.dismissedAt")` passes for `isNotNull` just as well,
   * and that version 404s every FIRST press while restamping is the only thing
   * it would allow. The whole string is what fixes the direction. The engine
   * gate cannot cover this either: it runs its own hand written UPDATE, and its
   * drift check reads the SET rather than the WHERE.
   */
  it("refuses a row that has already been dismissed", async () => {
    updateReturns = [{ id: 5 }];
    await request(app).delete("/5");
    expect(conditions.join("|")).toContain("report_jobs.dismissedAt is null");

    // Second press: the predicate matches nothing, so the row keeps the stamp
    // it already has and the PM is told there is nothing there.
    updateReturns = [];
    const again = await request(app).delete("/5");
    expect(again.status).toBe(404);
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

describe("needs_new_recording", () => {
  const refused = (id: number, videoPath: string) =>
    jobRow({ id, status: "failed", videoPath, error: REFUSED_WALKTHROUGH });

  /**
   * THE WALKTHROUGH IS ON DISK IN BOTH ROWS, so nothing here can pass by
   * accident of the file being gone. The provider read those exact bytes and
   * refused them, so the retry that the second row is offered is the one this
   * row must not be.
   */
  it("suppresses the retry for a refused walkthrough that is still stored", async () => {
    const refusedVideo = walkthrough("refused.mov");
    const transientVideo = walkthrough("transient.mov");
    queryResults = [
      [
        refused(5, refusedVideo),
        jobRow({
          id: 6,
          status: "failed",
          videoPath: transientVideo,
          error: "Something went wrong while building this report.",
        }),
      ],
    ];

    const res = await request(app).get("/");

    // THE SENTENCE TRAVELS WITH THE FLAG, and asserting the flag alone is not
    // enough. `needs_new_recording` tells the panel to print no recovery line
    // of its own because `error` already carries one, so a `jobShape` that
    // stopped sending `error` would satisfy every flag assertion here and
    // leave the row with a generic failure, no Retry, and nothing telling the
    // PM what to do.
    expect(res.body[0]).toMatchObject({
      id: 5,
      error: REFUSED_WALKTHROUGH,
      can_retry: false,
      needs_new_recording: true,
    });
    expect(res.body[1]).toMatchObject({
      id: 6,
      error: "Something went wrong while building this report.",
      can_retry: true,
      needs_new_recording: false,
    });
  });

  // The detail route computes both fields on its own, and it is the one the
  // watching tab polls. The list passing says nothing about it.
  it("answers both fields on the single-job shape too", async () => {
    queryResults = [[refused(5, walkthrough("refused-detail.mov"))]];

    const res = await request(app).get("/5");

    expect(res.body.can_retry).toBe(false);
    expect(res.body.needs_new_recording).toBe(true);
    expect(res.body.error).toBe(REFUSED_WALKTHROUGH);
  });

  /**
   * NOT A PERFORMANCE ASSERTION. It pins the ORDER: the refusal is answered
   * before the filesystem is asked, and the file being present is exactly what
   * makes a stat-first implementation look correct on the outcome alone.
   */
  it("never stats the walkthrough of a refused row", async () => {
    queryResults = [[refused(5, walkthrough("refused-nostat.mov"))]];

    const res = await request(app).get("/");

    expect(res.body[0].can_retry).toBe(false);
    expect(fsCalls.filter((c) => c === "stat")).toEqual([]);
  });

  // THE POSITIVE CONTROL for the assertion above, and it is not optional. That
  // one asserts an ABSENCE against a recorder, so it stays green if the
  // recorder stops recording: drop `stat` from the fs wrapper, or move
  // `canRetryJob` to `fs.access`, and an empty list reads as proof of an order
  // nothing is checking any more. This is the same render through the same
  // recorder, differing only in the stored sentence, and it has to see one.
  it("does stat the walkthrough of a failure that is not a refusal", async () => {
    queryResults = [
      [
        jobRow({
          id: 5,
          status: "failed",
          videoPath: walkthrough("transient-stat.mov"),
          error: "Something went wrong while building this report.",
        }),
      ],
    ];

    const res = await request(app).get("/");

    expect(res.body[0].can_retry).toBe(true);
    expect(fsCalls.filter((c) => c === "stat")).toHaveLength(1);
  });

  // Nothing clears `error` when a job is requeued or when the reclaim promotes
  // one to succeeded, so without the status guard a row that recovered would
  // keep telling the panel to hide its recovery line for ever.
  it("is false for a job that is no longer failed but still carries the sentence", async () => {
    queryResults = [
      [
        jobRow({
          id: 5,
          status: "running",
          videoPath: walkthrough("requeued.mov"),
          error: REFUSED_WALKTHROUGH,
        }),
      ],
    ];

    const res = await request(app).get("/");

    expect(res.body[0].can_retry).toBe(false);
    expect(res.body[0].needs_new_recording).toBe(false);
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
    // THE REPLACEMENT ROW CARRIES NO IDEMPOTENCY KEY, and this is load-bearing
    // in both directions. A deliberate retry is a new submission rather than a
    // replay of the lost one, so inheriting the key would be wrong. And because
    // this insert enumerates its columns, a future "copy every column from the
    // old row" tidy-up would hand the replacement the key of the row it
    // replaces, collide with it on UNIQUE (created_by, idempotency_key), and
    // make EVERY retry fail. Nothing else in the suite would say why.
    expect(inserts[0].idempotencyKey).toBeUndefined();
    expect(inserts[0].createdBy).toBe(3);

    // THE FENCE. A second link to the same bytes, taken before any write, so a
    // sweep that snapshotted before this request cannot leave the requeued job
    // with nothing to read. The new row points at the link, not the old path,
    // and the old name is gone once the commit landed: one name per inode, or
    // the retention budget stats the same bytes twice.
    expect(inserts[0].videoPath).not.toBe(original);
    // AND THE NEW NAME IS OPAQUE, which is a privacy invariant rather than an
    // aesthetic one. `gemini.ts` sends this basename to the analysis provider
    // as the file's display name, precisely so the uploader's own filename
    // never goes, and the SDK puts it on the wire as an upload header besides.
    // Naming the link after `originalFilename` here would satisfy every other
    // assertion in this test, and would hand a jobsite name and a date to the
    // provider on every retry with nothing in either suite to say so.
    expect(path.basename(String(inserts[0].videoPath))).not.toContain("walk");
    expect(path.basename(String(inserts[0].videoPath))).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(fs.existsSync(String(inserts[0].videoPath))).toBe(true);
    expect(videosOnDisk()).toHaveLength(1);
    expect(fs.existsSync(original)).toBe(false);

    expect(kickJobRunner).toHaveBeenCalledTimes(1);
  });

  // THE ROUTE DOES NOT REFUSE WHAT `can_retry` REFUSES, and that asymmetry is a
  // decision rather than an oversight, so it is pinned here. The edit this
  // stops reads as a consistency fix: mirroring `isRefusedWalkthroughMessage`
  // into the route as a 409. It must not land. A current bundle cannot reach
  // this path at all, since it renders no control; the only caller left is a
  // bundle cached before the deploy, and that bundle renders every 409 from
  // this route as one fixed pair of sentences saying the video is no longer
  // stored, which is a new false explanation in the only window it can fire.
  // Without it the press behaves as it did before this field. Retention closes
  // the window on its own by deleting the file, and then this route's own read
  // answers.
  it("still retries a walkthrough the provider refused", async () => {
    const original = walkthrough("refused.mov");
    const refused = jobRow({
      id: 5,
      status: "failed",
      videoPath: original,
      error: REFUSED_WALKTHROUGH,
    });
    queryResults = [[refused], [{ id: 5 }]];
    insertReturns = [{ ...refused.job, id: 99, status: "queued", attempts: 3 }];
    deleteReturns = [{ id: 5 }];

    const res = await request(app).post("/5/retry");

    expect(res.status).toBe(200);
    expect(res.body.id).toBe(99);
    expect(inserts).toHaveLength(1);
    expect(kickJobRunner).toHaveBeenCalledTimes(1);
    // The replacement carries neither flag, and the fixture still holds the
    // refusal sentence on purpose: `queued` is what makes both answers false,
    // which is the status guard doing its job on the one row that reaches this
    // shape carrying an `error` it did not earn.
    expect(res.body.needs_new_recording).toBe(false);
    expect(res.body.can_retry).toBe(false);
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
    // for, and WHERE, is this file's to prove, because a fake executes no SQL.
    //
    // THE SEQUENCE, not the presence. A version that locked after inserting
    // would leave `rowLocks` identical and still be wrong: by then the second
    // press has read the row and written its own replacement. The first select
    // is the unlocked preflight, which writes nothing; the second is the locked
    // read inside the transaction, and everything that writes follows it.
    //
    // AND EACH STATEMENT'S OWN PREDICATE, which is the half that was missing.
    // `conditions` is one flat array across the whole request, so a join of it
    // contains every column name whatever any single statement asked for:
    // deleting the DELETE's WHERE outright, or rewriting it to match on
    // `created_by`, passed every assertion in this file while production issued
    // an unbounded `DELETE FROM report_jobs`.
    // `dismissed_at IS NULL` appears on BOTH reads, and the one that counts is
    // the second. The lock is what serialises this route against a concurrent
    // dismissal, so a dismissal committing between the two reads is invisible
    // unless the LOCKED predicate carries it; the retry would then insert a
    // replacement over a walkthrough the PM has just cleared, and the delete
    // two lines below would take the dismissed row, and its hold, with it.
    expect(operations).toEqual([
      "select",
      "where((report_jobs.id = 5 and report_jobs.createdBy = 3 and report_jobs.status = failed and report_jobs.dismissedAt is null))",
      "select",
      "where((report_jobs.id = 5 and report_jobs.createdBy = 3 and report_jobs.status = failed and report_jobs.dismissedAt is null))",
      "for(update)",
      "insert",
      "delete",
      "where(report_jobs.id = 5)",
    ]);
  });

  /**
   * THE FENCE IS THE SAME BYTES, not a copy of them.
   *
   * "A different path that exists" passes against an implementation that
   * copied the file, which would double 500MB on a 10GB disk on every press,
   * and against one that wrote an empty placeholder. Comparing the inode is
   * what makes it a hard link, and the link count is what makes it a SECOND
   * name for it rather than a rename.
   */
  it("links the same inode rather than copying the walkthrough", async () => {
    const original = walkthrough("inode.mov");
    queryResults = [[failedRow(original)], [{ id: 5 }]];
    insertReturns = [{ ...failedRow(original).job, id: 99 }];
    deleteReturns = [{ id: 5 }];

    // Read BEFORE the request, because the route unlinks this name once it has
    // committed and there would be nothing left to compare against.
    const before = fs.statSync(original);

    await request(app).post("/5/retry");

    const linked = fs.statSync(String(inserts[0].videoPath));
    expect(linked.ino).toBe(before.ino);
    expect(linked.dev).toBe(before.dev);
    // And the bytes really are reachable through the new name, which a stat
    // alone would not say.
    expect(fs.readFileSync(String(inserts[0].videoPath), "utf8")).toBe(
      "not a real video",
    );
  });

  /**
   * A hard link inherits the inode's mtime, which is UPLOAD time, so a brand
   * new link is born older than the video sweep's one hour grace and would be
   * enumerated and deleted as an orphan before the transaction commits. The
   * route stamps it, and this is the assertion that stamp is not decoration.
   */
  /**
   * THE STAMP GOES FIRST, and the order is the assertion because nothing else
   * can tell the two apart.
   *
   * Stamping the new name afterwards leaves a window in which the link exists
   * carrying the inode's old mtime, which is upload time and past the sweep's
   * grace; the sweep's readdir, stat and unlink are one synchronous block, so a
   * tick landing there deletes the brand new link, and the route then unlinks
   * the old name after its commit. Both gone. Both orderings end with the same
   * fresh mtime on the same inode, so the mtime assertion below cannot see it.
   */
  it("stamps the walkthrough before it links it, leaving no window", async () => {
    const original = walkthrough("ordered.mov");
    queryResults = [[failedRow(original)], [{ id: 5 }]];
    insertReturns = [{ ...failedRow(original).job, id: 99 }];
    deleteReturns = [{ id: 5 }];

    await request(app).post("/5/retry");

    expect(fsCalls.filter((c) => c === "utimes" || c === "link")).toEqual([
      "utimes",
      "link",
    ]);
  });

  /**
   * CONTAINMENT ON THE COLUMN, which the retention module three files away
   * already asks about the same column.
   *
   * `video_path` is unrestricted text. No writer today puts anything unexpected
   * there, which is exactly why the guard is cheap now: without it, any future
   * writer of that column turns a Retry press into a hard link to an arbitrary
   * readable file, which the pipeline sends to Gemini and renders into a PDF
   * delivered to the client's Dropbox, plus an unlink of that path afterwards.
   */
  it("refuses a job whose walkthrough is not in the video directory", async () => {
    const outside = path.join(tempRoot, "not-in-videos.mov");
    fs.writeFileSync(outside, "not a real video");
    queryResults = [[failedRow(outside)]];

    const res = await request(app).post("/5/retry");

    expect(res.status).toBe(409);
    expect(inserts).toHaveLength(0);
    expect(fsCalls).not.toContain("link");
    // And the file it refused to judge is untouched.
    expect(fs.existsSync(outside)).toBe(true);
    expect(videosOnDisk()).toEqual([]);
  });

  it("stamps the new link so the sweep's grace protects it", async () => {
    const original = walkthrough("old-mtime.mov");
    const longAgo = new Date(Date.now() - 6 * 60 * 60 * 1000);
    fs.utimesSync(original, longAgo, longAgo);
    queryResults = [[failedRow(original)], [{ id: 5 }]];
    insertReturns = [{ ...failedRow(original).job, id: 99 }];
    deleteReturns = [{ id: 5 }];

    await request(app).post("/5/retry");

    const mtime = fs.statSync(String(inserts[0].videoPath)).mtimeMs;
    expect(Date.now() - mtime).toBeLessThan(60 * 1000);
  });

  /**
   * ONE NAME AT A TIME. The old path is unlinked after the commit, because two
   * names for one inode make the retention budget stat the same bytes twice
   * and report freeing bytes another link still holds.
   */
  it("removes the old walkthrough name once the new row is committed", async () => {
    const original = walkthrough("superseded.mov");
    queryResults = [[failedRow(original)], [{ id: 5 }]];
    insertReturns = [{ ...failedRow(original).job, id: 99 }];
    deleteReturns = [{ id: 5 }];

    await request(app).post("/5/retry");

    expect(fs.existsSync(original)).toBe(false);
    expect(videosOnDisk()).toHaveLength(1);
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
   * the retry is not queued, and TWO things follow from that one fact.
   *
   * The runner is kicked, because skipping it leaves a committed retry sitting
   * until an unrelated upload or a restart, while a kick against a real
   * rollback costs one query that finds nothing.
   *
   * And the link is KEPT. This is the arm an earlier version got backwards: it
   * unlinked on every failure, so a lost acknowledgement over a committed row
   * left a queued job pointing at a walkthrough this request had just deleted,
   * and the run spent its one attempt discovering that. A leaked file until the
   * orphan sweep is the cheaper side of an outcome nothing here can resolve.
   */
  it("keeps the link and kicks the runner when the outcome is unknown", async () => {
    const original = walkthrough("ambiguous.mov");
    queryResults = [[failedRow(original)], [{ id: 5 }]];
    insertReturns = [{ ...failedRow(original).job, id: 99 }];
    deleteReturns = [{ id: 5 }];
    // AFTER the callback resolved. Injecting from inside the callback would
    // model a definite rollback and the commit flag would then say so, which is
    // the one thing this scenario says cannot be known.
    commitThrows = new Error("connection terminated during commit");

    const res = await request(app).post("/5/retry");

    expect(res.status).toBe(500);
    expect(lastTransactionCommitted).toBe(true);
    expect(kickJobRunner).toHaveBeenCalledTimes(1);
    // BOTH links survive. The replacement row may exist and may already name
    // the new one, so unlinking here deletes the walkthrough of a job about to
    // be claimed, and the run spends its single attempt discovering that.
    expect(videosOnDisk()).toHaveLength(2);
    expect(fs.existsSync(original)).toBe(true);
  });

  /**
   * THE LOCK'S OWN REFUSAL, which no fixture reached.
   *
   * `if (!locked) throw new RetryRaceLost(...)` is the entire point of taking
   * the lock: the second press waits, then finds nothing. Every other test in
   * this block hands the locked read a row, so deleting that guard left the
   * whole file green while the second press went on to insert a replacement for
   * a row somebody else had already replaced.
   */
  it("404s when the row is gone by the time the lock is taken", async () => {
    const original = walkthrough("lost-the-race.mov");
    queryResults = [[failedRow(original)], []];

    const res = await request(app).post("/5/retry");

    expect(res.status).toBe(404);
    expect(inserts).toHaveLength(0);
    expect(lastTransactionCommitted).toBe(false);
    // The link is cleaned up, and the original is untouched: this arm is a
    // definite rollback, unlike the unknown-outcome one above.
    expect(videosOnDisk()).toEqual(["lost-the-race.mov"]);
    expect(kickJobRunner).not.toHaveBeenCalled();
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

  /**
   * THE FAKE'S ATTEMPT CAP AGREES WITH THE REAL ONE.
   *
   * `inserts[0].attempts` is asserted against a literal above, and the literal
   * is only meaningful if the constant the route actually reads is the one this
   * mock invents. Without this, moving `MAX_REPORT_JOB_ATTEMPTS` in the schema
   * leaves the assertion green and its stated reasoning ("the claim spends the
   * last one") quietly false.
   */
  it("is sized against the real attempt cap, not the mock's copy", async () => {
    const real =
      await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
    expect(real.MAX_REPORT_JOB_ATTEMPTS).toBe(4);
  });
});
