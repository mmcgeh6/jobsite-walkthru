import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import express from "express";
import request from "supertest";
import fs from "fs";
import os from "os";
import path from "path";

// What this file protects: the one write in this product that a project manager
// can aim at the client's Dropbox, and the six states in which it must refuse.
//
// The refusals matter more than the acceptance. A push that is wrongly refused
// costs a PM a wait; a push accepted from the wrong state either does nothing
// while appearing to work, or restarts delivery on a server that is not
// delivering, and both teach somebody that the screen lies.
//
// Its own file, and not an addition to reports-ownership.test.ts, because the
// positional result queue there is already tuned to that file's routes: every
// test here needs a different pair of rows back from one transaction.

let queryResults: unknown[][] = [];
let queryIndex = 0;
const builderCalls: string[] = [];
const updatedValues: Record<string, unknown>[] = [];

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

  const reportsTable = fakeTable("reports", ["id", "revision", "createdBy"]);
  const reportDropboxSyncsTable = fakeTable("report_dropbox_syncs", [
    "reportId",
  ]);

  const BUILDER = [
    "select",
    "from",
    "where",
    "leftJoin",
    "innerJoin",
    "orderBy",
    "limit",
    "update",
    "insert",
    // The row lock. Without it in the list the chain breaks rather than
    // recording anything, so its absence would be a crash and not a silent
    // pass; it is here so the tests can assert the lock was actually taken.
    "for",
  ];

  // Pulls "report_dropbox_syncs.reportId" out of a drizzle eq() without
  // executing it, so a test can assert WHICH row a write targeted. Without this
  // the tests could only prove that an update ran.
  const describeCondition = (condition: unknown): string => {
    const chunks = (condition as { queryChunks?: unknown[] } | undefined)
      ?.queryChunks;
    if (!Array.isArray(chunks)) return "";
    return chunks
      .filter(
        (c): c is { __col: string } =>
          typeof (c as { __col?: unknown })?.__col === "string",
      )
      .map((c) => c.__col)
      .join("=");
  };

  const makeChain = (prefix: string) => {
    const chain: Record<string, unknown> = {};
    const c = chain as {
      [k: string]: (...a: unknown[]) => unknown;
      then: (r: (v: unknown) => void) => void;
    };
    for (const m of BUILDER) {
      c[m] = (...args: unknown[]) => {
        const target = (args[0] as { __table?: string } | undefined)?.__table;
        // A where puts its condition first; a join puts it second. Both are read
        // so that dropping the scope from a write is visible.
        const cond =
          describeCondition(args[0]) || describeCondition(args[1]) || "";
        const arg = typeof args[0] === "string" ? args[0] : "";
        builderCalls.push(
          `${prefix}${m}${target ? `:${target}` : ""}${cond ? `(${cond})` : ""}${arg ? `:${arg}` : ""}`,
        );
        return chain;
      };
    }
    // `.set()` records what a write would have stored. Without this the tests
    // could only prove that an update happened, not that it cleared the right
    // columns, and "cleared something" is exactly the assertion that would pass
    // against a push that reset the anti-starvation anchor.
    c.set = (values: unknown) => {
      updatedValues.push(values as Record<string, unknown>);
      return chain;
    };
    c.then = (resolve: (v: unknown) => void) => {
      resolve(queryResults[queryIndex++] ?? []);
    };
    return chain;
  };

  const c = makeChain("") as unknown as Record<
    string,
    (...a: unknown[]) => unknown
  >;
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
    db: {
      select: (...a: unknown[]) => c.select(...a),
      update: (...a: unknown[]) => c.update(...a),
      transaction: async (fn: (t: unknown) => unknown, config: unknown) => {
        builderCalls.push(
          `transaction:${(config as { isolationLevel?: string })?.isolationLevel}`,
        );
        return fn(tx);
      },
    },
    reportsTable,
    reportDropboxSyncsTable,
    findingsTable: fakeTable("findings", ["id", "reportId", "findingOrder"]),
    usersTable: fakeTable("users", ["id", "name"]),
    projectsTable: fakeTable("projects", ["id", "name"]),
    reportJobsTable: fakeTable("report_jobs", ["id", "status"]),
    MAX_PERMANENT_SYNC_FAILURES: schema.MAX_PERMANENT_SYNC_FAILURES,
    SYNC_FAILURES_BEFORE_NOT_RECOVERING:
      schema.SYNC_FAILURES_BEFORE_NOT_RECOVERING,
  };
});

vi.mock("../lib/gemini", () => ({ analyzeVideo: vi.fn() }));
// Resolves the renderer's real shape, not `undefined`. These four files do
// NOT mock ensure-fresh-pdf, so the real one runs and reads
// `outcome.omittedPhotos`. A bare `vi.fn()` resolves undefined, that read
// throws, the render catch swallows it, and the test passes on the
// stale-file fallback instead of the path it means to exercise. Nothing
// typechecks a mock factory, so nothing would have said so.
vi.mock("../lib/pdf-generator", () => ({
  generatePdf: vi.fn(async () => ({ omittedPhotos: [] })),
}));

const running = vi.hoisted(() => ({ value: false }));
const epoch = vi.hoisted(() => ({ value: null as Date | null }));
vi.mock("../lib/dropbox-sync-runner", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  // The running sweeper's cutoff. Faked here because a report older than it is
  // one the sweeper will never select, and the endpoint has to refuse rather
  // than clear a row and answer 202 for a delivery that will not happen.
  activeDropboxSyncEpoch: () => epoch.value,
  // The API's only way of knowing whether anything is delivering. Faked here
  // rather than started for real: this is the switch the whole `off` state
  // hangs on, so a test that could not flip it could not reach six of the
  // seven states.
  isDropboxDeliveryRunning: () => running.value,
}));

let app: express.Express;
let tempDataDir: string;
const priorDataDir = process.env.DATA_DIR;

beforeAll(async () => {
  tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "dropbox-sync-test-"));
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

beforeEach(() => {
  queryResults = [];
  queryIndex = 0;
  builderCalls.length = 0;
  updatedValues.length = 0;
  running.value = true;
  epoch.value = null;
});

/** The report row and the sync row the transaction reads, in that order. */
// The locked sync row, then the report, then the SAME sync row re-read after
// the write. Three statements, in the order the route runs them: the lock comes
// first so the revision cannot be older than the row being decided on, and the
// re-read is what makes the response a reading rather than an assumption.
const queue = (
  revision: number,
  sync: Record<string, unknown> | null,
  after?: Record<string, unknown> | null,
  reportUpdatedAt: Date = new Date("2026-08-11T12:00:00Z"),
) => {
  const written =
    after === undefined
      ? sync && {
          ...sync,
          permanentFailures: 0,
          transientFailures: 0,
          retryAfter: null,
        }
      : after;
  queryResults = [
    sync ? [sync] : [],
    [{ revision, updatedAt: reportUpdatedAt }],
    // The UPDATE is awaited too, so it takes a slot of its own. Leaving it
    // out silently shifts the re-read up by one, and the assertion then
    // reads the report row instead, which is how a helper like this
    // "passes" while testing nothing.
    [],
    written ? [written] : [],
  ];
};

const syncRow = (over: Record<string, unknown> = {}) => ({
  reportId: 5,
  syncedRevision: 1,
  syncedAt: new Date("2026-08-10T09:00:00Z"),
  retryAfter: null,
  permanentFailures: 0,
  transientFailures: 0,
  ...over,
});

describe("POST /:reportId/dropbox-sync", () => {
  it("accepts a push for a report the sweeper has given up on", async () => {
    queue(4, syncRow({ permanentFailures: 5 }));
    const res = await request(app).post("/5/dropbox-sync");

    // 202 and not 200. Nothing has been delivered: the sweeper picks it up
    // later, and a 200 invites the client to tell a PM the contractor has it.
    expect(res.status).toBe(202);
    // The state as it now reads, not as the request hoped. Clearing the
    // counters makes this queued.
    expect(res.body.state).toBe("pending");
    // And the control turns itself off, so a PM cannot sit on it.
    expect(res.body.can_push).toBe(false);
    expect(res.body.push_unavailable_reason).toBeTruthy();
  });

  it("clears the give-up counters and NOTHING else", async () => {
    // The assertion this file exists for. `behind_since` is the
    // anti-starvation anchor and has exactly one writer; re-anchoring it here
    // would push the deadline forward by the very event asking for the push,
    // which is the bug three earlier designs died on, wearing a person's name.
    queue(4, syncRow({ permanentFailures: 5 }));
    await request(app).post("/5/dropbox-sync");

    expect(updatedValues).toHaveLength(1);
    const written = updatedValues[0];
    expect(written.permanentFailures).toBe(0);
    expect(written.transientFailures).toBe(0);
    // retry_after is NOT written, and that is the second half of the lease fix.
    // The column is a lease as well as a backoff and nothing here can tell them
    // apart, so writing null could release a lease from under a sync that is
    // still running.
    expect(written).not.toHaveProperty("retryAfter");
    expect(written).not.toHaveProperty("behindSince");
    expect(written).not.toHaveProperty("syncedRevision");
    expect(written).not.toHaveProperty("dropboxPath");
  });

  it("refuses a push while a report is already retrying", async () => {
    // This used to be accepted, on the reasoning that a PM who knows the outage
    // is over should not wait out a backoff curve. What that missed: the same
    // column holds the LEASE taken while an upload is in flight, and this route
    // cannot tell one from the other. Accepting here let a push land between
    // the sweeper claiming a report and finishing it.
    //
    // The retryAfter below is exactly that ambiguity: an unexpired timestamp
    // that could be either.
    queue(
      4,
      syncRow({
        transientFailures: 3,
        retryAfter: new Date(Date.now() + 60_000),
      }),
    );
    const res = await request(app).post("/5/dropbox-sync");

    expect(res.status).toBe(409);
    expect(res.body.error).toContain("retried automatically");
    expect(updatedValues).toHaveLength(0);
  });

  it("refuses a report that is already queued, and says why", async () => {
    // Refused rather than made a no-op. A button that reports success while
    // doing nothing is worse than one that explains itself.
    queue(4, syncRow({ syncedRevision: 3 }));
    const res = await request(app).post("/5/dropbox-sync");

    expect(res.status).toBe(409);
    expect(res.body.error).toContain("already queued");
    expect(updatedValues).toHaveLength(0);
  });

  it("refuses a report Dropbox already holds", async () => {
    queue(4, syncRow({ syncedRevision: 4 }));
    const res = await request(app).post("/5/dropbox-sync");
    expect(res.status).toBe(409);
    expect(updatedValues).toHaveLength(0);
  });

  it("refuses every push when nothing is delivering, even a stuck report", async () => {
    // The state production is in. Restarting delivery on a server that will
    // never try is a promise nobody keeps, and it would leave a PM believing
    // the contractor is about to receive something.
    running.value = false;
    queue(4, syncRow({ permanentFailures: 5 }));
    const res = await request(app).post("/5/dropbox-sync");

    expect(res.status).toBe(409);
    expect(res.body.error).toContain("not switched on");
    expect(updatedValues).toHaveLength(0);
  });

  it("refuses a dead-lettered report the sweeper will never select", async () => {
    // The nastiest combination, and the one the scope argument exists for. The
    // report carries a dead-letter row from before the cutoff was set, so
    // without the cutoff this endpoint reads it as `stuck`, clears the row,
    // answers 202, and tells a PM the report is on its way. The sweeper filters
    // on updated_at >= epoch, so it would never select it and the report would
    // sit there for ever having been promised.
    epoch.value = new Date("2026-08-11T00:00:00Z");
    queue(
      4,
      syncRow({ permanentFailures: 5 }),
      undefined,
      new Date("2026-07-01T00:00:00Z"),
    );
    const res = await request(app).post("/5/dropbox-sync");

    expect(res.status).toBe(409);
    expect(res.body.error).toContain("older than the delivery cutoff");
    expect(updatedValues).toHaveLength(0);
  });

  it("still accepts a dead-lettered report that is inside the cutoff", async () => {
    // The other side of the same boundary, so the refusal above is not just
    // "the endpoint refuses everything once a cutoff exists".
    epoch.value = new Date("2026-08-11T00:00:00Z");
    queue(4, syncRow({ permanentFailures: 5 }));
    const res = await request(app).post("/5/dropbox-sync");
    expect(res.status).toBe(202);
  });

  it("404s an unknown report without writing anything", async () => {
    queryResults = [[], []];
    const res = await request(app).post("/999/dropbox-sync");
    expect(res.status).toBe(404);
    expect(updatedValues).toHaveLength(0);
  });

  it("400s an id that is not a plain positive integer", async () => {
    // Same parser as every other route here. "5abc" reaching parseInt would be
    // read as report 5, which is a write aimed at a report nobody named.
    const res = await request(app).post("/5abc/dropbox-sync");
    expect(res.status).toBe(400);
    expect(updatedValues).toHaveLength(0);
  });

  it("locks the row before deciding, and re-reads it after writing", async () => {
    // The race this replaced: the sweeper is the only other writer of this row,
    // and between an unlocked read and the write it can claim the report or
    // finish delivering it. Clearing retry_after after a claim releases a lease
    // held by an upload still in flight; answering from the stale snapshot
    // after a delivery tells a PM the contractor does not have a document they
    // do have.
    //
    // Asserted as an ORDER, not as a set. "It locked something, somewhere" is
    // true of a route that takes the lock after making its decision, which is
    // no lock at all.
    queue(4, syncRow({ permanentFailures: 5 }));
    await request(app).post("/5/dropbox-sync");

    const lock = builderCalls.indexOf("tx:for:update");
    const write = builderCalls.indexOf("tx:update:report_dropbox_syncs");
    expect(lock).toBeGreaterThan(-1);
    expect(write).toBeGreaterThan(lock);
    // And a read AFTER the write, so the answer is a reading of the row rather
    // than the request's own assumption about it.
    expect(
      builderCalls.slice(write).filter((c) => c.startsWith("tx:select")),
    ).not.toHaveLength(0);
  });

  it("answers what the row says, not what the request assumed", async () => {
    // If the sweeper delivered the report between the lock being released and
    // this read, the honest answer is "delivered". Patching the pre-write
    // snapshot in memory, which is what this route used to do, could only ever
    // answer "queued".
    queue(4, syncRow({ permanentFailures: 5 }), {
      ...syncRow({ syncedRevision: 4 }),
      permanentFailures: 0,
    });
    const res = await request(app).post("/5/dropbox-sync");
    expect(res.status).toBe(202);
    expect(res.body.state).toBe("synced");
  });

  it("scopes the write to the report in the URL", async () => {
    // The condition itself, not just that an update ran. A write that dropped
    // its WHERE would clear the give-up state of every report in the table.
    queue(4, syncRow({ permanentFailures: 5 }));
    await request(app).post("/5/dropbox-sync");

    // Positional, not "the tape contains this somewhere". The lock earlier in
    // the same transaction scopes itself the identical way, so a set-membership
    // check is satisfied by the SELECT and stays green against an UPDATE with
    // no WHERE at all, which would clear the give-up state of every report in
    // the table. Measured: that mutation survived the first version of this.
    const write = builderCalls.indexOf("tx:update:report_dropbox_syncs");
    expect(write).toBeGreaterThan(-1);
    // The call IMMEDIATELY after the update, not merely one somewhere after it.
    // Two other statements in this transaction scope themselves the identical
    // way, so anything looser is satisfied by the lock or by the re-read and
    // stays green against an UPDATE with no WHERE at all, which would clear the
    // give-up state of every report in the table. Both looser versions were
    // written first and both survived that mutation.
    expect(builderCalls[write + 1]).toBe(
      "tx:where(report_dropbox_syncs.reportId)",
    );
  });

  it("takes no body, so a caller cannot aim the write", async () => {
    // The whole authorization story for this route. The destination is computed
    // by the server from the report and its configured root, so there is no
    // field to point somewhere else. A body naming a path must change nothing.
    queue(4, syncRow({ permanentFailures: 5 }));
    const res = await request(app)
      .post("/5/dropbox-sync")
      .send({ dropbox_path: "/somewhere/else.pdf", report_id: 99 });

    expect(res.status).toBe(202);
    const written = updatedValues[0];
    expect(written).not.toHaveProperty("dropboxPath");
    expect(Object.keys(written).sort()).toEqual([
      "permanentFailures",
      "transientFailures",
      "updatedAt",
    ]);
  });
});
