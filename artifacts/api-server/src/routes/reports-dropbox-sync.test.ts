import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import express from "express";
import request from "supertest";
import fs from "fs";
import os from "os";
import path from "path";

// What this file protects: the one write in this product that a project manager
// can aim at the client's Dropbox, and the four states in which it must refuse.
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

vi.mock("@workspace/db", () => {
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
  ];

  const makeChain = (prefix: string) => {
    const chain: Record<string, unknown> = {};
    const c = chain as {
      [k: string]: (...a: unknown[]) => unknown;
      then: (r: (v: unknown) => void) => void;
    };
    for (const m of BUILDER) {
      c[m] = (...args: unknown[]) => {
        const target = (args[0] as { __table?: string } | undefined)?.__table;
        builderCalls.push(`${prefix}${m}${target ? `:${target}` : ""}`);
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
    MAX_PERMANENT_SYNC_FAILURES: 5,
  };
});

vi.mock("../lib/gemini", () => ({ analyzeVideo: vi.fn() }));
vi.mock("../lib/pdf-generator", () => ({ generatePdf: vi.fn() }));

const running = vi.hoisted(() => ({ value: false }));
vi.mock("../lib/dropbox-sync-runner", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  // The API's only way of knowing whether anything is delivering. Faked here
  // rather than started for real: this is the switch the whole `off` state
  // hangs on, so a test that could not flip it could not reach four of the five
  // states.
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
});

/** The report row and the sync row the transaction reads, in that order. */
const queue = (revision: number, sync: Record<string, unknown> | null) => {
  queryResults = [[{ revision }], sync ? [sync] : []];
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
    expect(written.retryAfter).toBeNull();
    expect(written).not.toHaveProperty("behindSince");
    expect(written).not.toHaveProperty("syncedRevision");
    expect(written).not.toHaveProperty("dropboxPath");
  });

  it("accepts a push while a report is retrying", async () => {
    // A PM who knows the outage is over should not wait out a backoff curve
    // that may be hours long by then.
    queue(4, syncRow({ transientFailures: 3, retryAfter: new Date() }));
    const res = await request(app).post("/5/dropbox-sync");
    expect(res.status).toBe(202);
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

  it("reads the report and its delivery row in one snapshot", async () => {
    // The state is a comparison between two rows that two different writers
    // move. A read that straddles either write reports a status for a pair of
    // numbers that never existed together.
    queue(4, syncRow({ permanentFailures: 5 }));
    await request(app).post("/5/dropbox-sync");
    expect(builderCalls).toContain("transaction:repeatable read");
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
      "retryAfter",
      "transientFailures",
      "updatedAt",
    ]);
  });
});
