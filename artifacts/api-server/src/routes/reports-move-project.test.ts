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

// What this file protects: PATCH /:reportId/project, card 86bb0vkvw, the
// operation that re-files a walkthrough filed under the wrong jobsite.
//
// It has its own harness rather than borrowing reports-patch.test.ts's for the
// reason reports-delete-finding.test.ts gives about its own: this route calls
// delete() and for(), and a chain missing either throws rather than recording,
// so the route could not run at all.
//
// The statements' SHAPE is pinned here. Their rendered SQL is pinned next door
// in reports-move-project-sql.test.ts, and the split is deliberate: a fake that
// records a tag per builder call cannot see a missing WHERE, and the two most
// destructive statements in this route are exactly the ones a dropped WHERE
// turns into "empty the delivery table" and "re-parent every upload".

let queryResults: unknown[][] = [];
let queryIndex = 0;
let returningResults: unknown[][] = [];
let returningIndex = 0;
const builderCalls: string[] = [];
const setValues: Array<{ chain: string; values: Record<string, unknown> }> = [];
// Captured by VALUE, for the same reason `set` is. "An insert happened" is the
// assertion that stays green when the row is built from the wrong columns, and
// the abandoned-copy row exists to be READ by a person hunting a file in
// Dropbox: a wrong path or a wrong date sends them to the wrong place.
const insertedValues: Array<Record<string, unknown>> = [];

// Lifted from reports-patch.test.ts; see the long comment there for why each
// branch exists and which drizzle internals it depends on.
const describeCondition = (condition: unknown): string => {
  const chunks = (condition as { queryChunks?: unknown[] } | undefined)
    ?.queryChunks;
  if (!Array.isArray(chunks)) return "";
  return chunks
    .map((chunk) => {
      if (chunk !== null && typeof chunk === "object") {
        const col = (chunk as { __col?: unknown }).__col;
        if (typeof col === "string") return col;
        const value = (chunk as { value?: unknown }).value;
        if (Array.isArray(value)) return value.join("");
        return describeCondition(chunk);
      }
      return typeof chunk === "string" ? `'${chunk}'` : String(chunk);
    })
    .join("")
    .trim();
};

vi.mock("../lib/gemini", () => ({ analyzeVideo: vi.fn() }));
vi.mock("../lib/frame-extractor", () => ({
  getVideoDuration: vi.fn(),
  getVideoCreationDate: vi.fn(async () => null),
  extractFrame: vi.fn(),
}));
vi.mock("../lib/pdf-generator", () => ({ generatePdf: vi.fn() }));
vi.mock("../lib/ensure-fresh-pdf", () => ({
  ensureFreshPdf: vi.fn(async () => null),
}));

vi.mock("@workspace/db", async () => {
  const schema = await import("@workspace/db/schema");
  const fakeTable = (table: string, columns: string[]) =>
    Object.fromEntries([
      ["__table", table],
      ...columns.map((c) => [c, { __col: `${table}.${c}` }]),
    ]) as Record<string, never>;

  const reportsTable = fakeTable("reports", [
    "id",
    "createdBy",
    "projectId",
    "createdAt",
    "overallStatus",
    "pdfPath",
    "revision",
    "updatedAt",
    "updatedBy",
  ]);
  const findingsTable = fakeTable("findings", [
    "id",
    "reportId",
    "findingOrder",
    "title",
    "status",
    "screenshotPath",
  ]);
  const usersTable = fakeTable("users", ["id", "name"]);
  const projectsTable = fakeTable("projects", ["id", "name"]);
  const reportJobsTable = fakeTable("report_jobs", [
    "id",
    "status",
    "reportId",
    "projectId",
  ]);

  // "delete" and "for" are both here and neither is in the older copies of this
  // harness. A missing builder method does not fail somewhere legible: the
  // chain throws where it is READ, so the route 500s for a reason that has
  // nothing to do with the route.
  const BUILDER_METHODS = [
    "select",
    "selectDistinct",
    "from",
    "where",
    "leftJoin",
    "innerJoin",
    "limit",
    "groupBy",
    "orderBy",
    "update",
    "insert",
    "delete",
    "for",
    // Added with the abandoned-copies write. `values` carries the row and
    // `onConflictDoUpdate` the idempotency, and both are asserted below rather
    // than merely tolerated: a fake that accepted them silently would let the
    // insert lose its conflict target without any test noticing.
    "values",
    "onConflictDoUpdate",
  ];

  // Two chains. Sharing one object makes db and tx literally the same thing, so
  // moving a write out of the transaction would change nothing any assertion
  // can see.
  const makeChain = (prefix: string) => {
    const chain: Record<string, unknown> = {};
    const c = chain as {
      [k: string]: (...args: unknown[]) => unknown;
      then: (resolve: (v: unknown) => void) => void;
    };
    for (const m of BUILDER_METHODS) {
      c[m] = (...args: unknown[]) => {
        const target = (args[0] as { __table?: string } | undefined)?.__table;
        let tag = `${prefix}${m}`;
        if (target) tag += `:${target}`;
        // `for` carries a lock MODE rather than a table or a condition, and it
        // is the one argument in this harness that is a bare string. Recorded,
        // because "for update" against "for key share" is a real difference and
        // dropping it would make the two indistinguishable here.
        if (m === "for" && typeof args[0] === "string") tag += `:${args[0]}`;
        else {
          const conditions = (target ? args.slice(1) : args)
            .map(describeCondition)
            .filter((text) => text !== "");
          if (conditions.length > 0) tag += `:${conditions.join(",")}`;
          else if (m === "where") tag += ":<none>";
        }
        builderCalls.push(tag);
        return c;
      };
    }
    c.set = (...args: unknown[]) => {
      builderCalls.push(`${prefix}set`);
      setValues.push({
        chain: prefix,
        values: args[0] as Record<string, unknown>,
      });
      return c;
    };
    // `values` is the insert's equivalent of `set`, and it is recorded the same
    // way and for the same reason.
    c.values = (...args: unknown[]) => {
      builderCalls.push(`${prefix}values`);
      insertedValues.push(args[0] as Record<string, unknown>);
      return c;
    };
    c.returning = () => returningResults[returningIndex++] ?? [];
    c.then = (resolve: (v: unknown) => void, reject?: (e: unknown) => void) => {
      // The seam for a driver failure. Without it nothing in this file can
      // drive the route's own catch, and the two exits below it are unreachable
      // from any test.
      if (globalThis.__moveThrowNext === true) {
        globalThis.__moveThrowNext = false;
        (reject ?? (() => {}))(new Error("connection terminated"));
        return;
      }
      resolve(queryResults[queryIndex++] ?? []);
    };
    return c;
  };

  const c = makeChain("");
  const tx = makeChain("tx:");

  return {
    findingFrameCandidatesTable: fakeTable("finding_frame_candidates", [
      "findingId",
      "expiresAt",
    ]),
    // Read by buildReportResponse inside the detail snapshot. Columns only:
    // no test in this file asserts on abandoned copies, and the clearing rule
    // is a SQL predicate a recording fake cannot evaluate, so it is pinned in
    // the rendered-SQL test and the PGlite gate instead of being invented here.
    reportAbandonedDeliveriesTable: fakeTable("report_abandoned_deliveries", [
      "reportId",
      "dropboxPath",
      "deliveredAt",
      "abandonedAt",
    ]),
    db: {
      select: (...args: unknown[]) => c.select(...args),
      selectDistinct: (...args: unknown[]) => c.selectDistinct(...args),
      insert: (...args: unknown[]) => c.insert(...args),
      update: (...args: unknown[]) => c.update(...args),
      delete: (...args: unknown[]) => c.delete(...args),
      transaction: async (fn: (tx: unknown) => unknown) => {
        builderCalls.push("transaction");
        return fn(tx);
      },
    },
    reportsTable,
    findingsTable,
    usersTable,
    projectsTable,
    // Faked with the three columns this route READS, not with `reportId`
    // alone as the older harnesses do. A column absent from the fake is
    // `undefined` inside eq(), which compares without complaint and makes the
    // refusal it guards silently inert.
    reportDropboxSyncsTable: fakeTable("report_dropbox_syncs", [
      "reportId",
      "syncedAt",
      "retryAfter",
      "dropboxPath",
    ]),
    MAX_PERMANENT_SYNC_FAILURES: schema.MAX_PERMANENT_SYNC_FAILURES,
    SYNC_FAILURES_BEFORE_NOT_RECOVERING:
      schema.SYNC_FAILURES_BEFORE_NOT_RECOVERING,
    reportJobsTable,
  };
});

let app: express.Express;
let tempDataDir: string;
let previousDataDir: string | undefined;
let signedOut = false;

declare global {
  // eslint-disable-next-line no-var
  var __moveThrowNext: boolean | undefined;
}

/** Make the next awaited statement reject, as a dropped connection would. */
function setThrowOnNextQuery(on: boolean) {
  globalThis.__moveThrowNext = on;
}
const logged: Array<Record<string, unknown>> = [];

beforeAll(async () => {
  tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "move-project-test-"));
  previousDataDir = process.env.DATA_DIR;
  process.env.DATA_DIR = tempDataDir;
  const router = (await import("./reports")).default;
  app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    // A session, because `movedBy` is the route's only forensic record of an
    // operation that can aim a client deliverable at a different contractor's
    // folder, and a harness that never sets `req.user` cannot assert it at all.
    if (!signedOut) {
      (req as unknown as { user?: { id: number } }).user = { id: 3 };
    }
    (req as unknown as { log: Record<string, (o?: unknown) => void> }).log = {
      info: (o?: unknown) => {
        logged.push(o as Record<string, unknown>);
      },
      warn: () => {},
      error: () => {},
      debug: () => {},
    };
    next();
  });
  app.use(router);
});

afterAll(() => {
  if (previousDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = previousDataDir;
  fs.rmSync(tempDataDir, { recursive: true, force: true });
});

beforeEach(() => {
  signedOut = false;
  setThrowOnNextQuery(false);
  queryResults = [];
  queryIndex = 0;
  returningResults = [];
  returningIndex = 0;
  builderCalls.length = 0;
  setValues.length = 0;
  insertedValues.length = 0;
  logged.length = 0;
});

const reportRow = {
  id: 5,
  projectId: 9,
  walkthroughDate: null,
  summary: "summary",
  overallStatus: "NOT READY",
  actionItemsForGc: [],
  pdfPath: "/data/report-5.pdf",
  createdBy: 3,
  createdAt: new Date("2026-01-01T00:00:00Z"),
  revision: 3,
  updatedAt: new Date("2026-02-01T00:00:00Z"),
};

/** The rows buildReportResponse reads after a successful move. */
const responseRows = () => [
  [{ report: reportRow, ownerName: "Garrett Harman", projectName: "Perry's" }],
  [],
  // The abandoned-copies read, which buildReportResponse runs inside the same
  // snapshot. Positional, like every other row here: leaving it out does not
  // fail loudly, it shifts every later fixture by one.
  [],
];

/**
 * Queue a run of the happy path.
 *
 * `sync` is the delivery row the route locks: null for a report the sweeper has
 * never picked up, which is the ordinary case.
 */
function queueMove(
  sync: {
    syncedAt: Date | null;
    /**
     * What the DATABASE says about the lease, not a timestamp this process
     * compares. The route selects a boolean computed by Postgres against its
     * own clock, so the fixture supplies the answer rather than the input.
     */
    leaseHeld: boolean;
    /**
     * Also the database's answer, and a SEPARATE input from `leaseHeld` rather
     * than derived from it. The route asks two questions of one column, "is
     * anything holding this" and "is it further out than a whole lease", and a
     * fixture that computed the second from the first could not express the
     * case that distinguishes them: a live lease is held AND not backing off.
     */
    backingOff?: boolean;
    /**
     * Whether the sweeper has given up on this report. Also the database's
     * answer, and independent of the two above: at the cap a row carries a
     * live-looking `retry_after` AND a counter that excludes it for ever.
     */
    undeliverable?: boolean;
    dropboxPath: string | null;
  } | null,
) {
  const row = sync
    ? {
        ...sync,
        backingOff: sync.backingOff ?? false,
        undeliverable: sync.undeliverable ?? false,
      }
    : null;
  // An abandoned copy is recorded only when Dropbox actually HAS one, which is
  // `synced_at` and not `dropbox_path`: the path is frozen when it is computed,
  // so a report whose upload never landed carries a path and no file.
  const recordsAbandoned = Boolean(row && row.syncedAt && row.dropboxPath);
  const refused = Boolean(
    row && !row.undeliverable && (row.backingOff || row.leaseHeld),
  );
  queryResults = [
    [{ projectId: 4 }], // the report, locked
    [{ id: 9 }], // the destination jobsite, locked
    row ? [row] : [], // the delivery record, locked
    ...(recordsAbandoned && !refused ? [[]] : []), // the abandoned-copy insert
    ...(row && !refused ? [[]] : []), // the delete, when there was a row
    [], // the report_jobs update
    ...responseRows(),
  ];
  returningResults = [[{ id: 5 }]];
}

describe("PATCH /reports/:reportId/project", () => {
  it("re-files the report and answers with it", async () => {
    queueMove(null);
    const res = await request(app)
      .patch("/5/project")
      .send({ project_id: 9, expected_project_id: 4 });

    expect(res.status).toBe(200);
    expect(res.body.id).toBe(5);
  });

  it("writes project_id and NOTHING else on the report", async () => {
    queueMove(null);
    await request(app)
      .patch("/5/project")
      .send({ project_id: 9, expected_project_id: 4 });

    // A positive control, not an absence. "revision is unchanged" as a
    // not.toHaveProperty passes for any mutant that bails at 400 or 404 before
    // writing anything at all, which is this repo's documented way of buying a
    // green with a switched-off feature. Asserting the WHOLE object requires
    // the write to have happened AND to have carried exactly one column.
    const reportSet = setValues.filter((s) => s.chain === "tx:")[0];
    expect(reportSet.values).toEqual({ projectId: 9 });
  });

  it("does every write inside one transaction", async () => {
    queueMove({ syncedAt: null, leaseHeld: false, dropboxPath: "old/x.pdf" });
    await request(app)
      .patch("/5/project")
      .send({ project_id: 9, expected_project_id: 4 });

    expect(builderCalls[0]).toBe("transaction");
    // Every mutating call is on the tx chain. A write on the bare `db` chain
    // would commit on its own and survive a rollback of the rest.
    const writes = builderCalls.filter(
      (c) =>
        c.includes("update:reports") ||
        c.includes("update:report_jobs") ||
        c.includes("tx:delete:report_dropbox_syncs"),
    );
    expect(writes.length).toBeGreaterThan(0);
    for (const w of writes) expect(w.startsWith("tx:")).toBe(true);
  });

  it("locks the report, the destination and the delivery record", async () => {
    queueMove({ syncedAt: null, leaseHeld: false, dropboxPath: null });
    await request(app)
      .patch("/5/project")
      .send({ project_id: 9, expected_project_id: 4 });

    const locks = builderCalls.filter((c) => c.startsWith("tx:for"));
    expect(locks).toEqual([
      "tx:for:update",
      "tx:for:key share",
      "tx:for:update",
    ]);
  });

  it("removes the delivery record when one exists", async () => {
    queueMove({ syncedAt: null, leaseHeld: false, dropboxPath: "old/x.pdf" });
    await request(app)
      .patch("/5/project")
      .send({ project_id: 9, expected_project_id: 4 });

    // The delete and its WHERE asserted as an ADJACENT PAIR, never as two
    // memberships. `toContain` twice passes for a delete carrying no WHERE at
    // all, because the lock read three lines above filtered the same table and
    // left its own where-tag in the list. A delete with no WHERE empties the
    // delivery table for every report in the product, so this is the assertion
    // that has to be exact.
    const at = builderCalls.indexOf("tx:delete:report_dropbox_syncs");
    expect(at).toBeGreaterThan(-1);
    expect(builderCalls[at + 1]).toBe(
      "tx:where:report_dropbox_syncs.reportId = 5",
    );
  });

  it("re-parents this report's upload rows, and only the stamped ones", async () => {
    queueMove(null);
    await request(app)
      .patch("/5/project")
      .send({ project_id: 9, expected_project_id: 4 });

    // Same adjacency argument as the delete above, and the same blast radius:
    // an update with no WHERE re-parents every upload row in the database to
    // one jobsite. The `is not null` term is load bearing too, and invisible to
    // any assertion that only checks the update happened: a report generated
    // through new_project_name carries a null project_id and the typed name
    // instead, and the schema says exactly one of the two holds the jobsite.
    const at = builderCalls.indexOf("tx:update:report_jobs");
    expect(at).toBeGreaterThan(-1);
    expect(builderCalls[at + 1]).toBe("tx:set");
    expect(builderCalls[at + 2]).toBe(
      "tx:where:(report_jobs.reportId = 5 and report_jobs.projectId is not null)",
    );
  });

  it("issues no delete when the sweeper has never seen the report", async () => {
    queueMove(null);
    await request(app)
      .patch("/5/project")
      .send({ project_id: 9, expected_project_id: 4 });

    expect(
      builderCalls.some((c) => c.includes("tx:delete:report_dropbox_syncs")),
    ).toBe(false);
  });

  it("logs the abandoned Dropbox path when a file was really left behind", async () => {
    queueMove({
      syncedAt: new Date("2026-02-02T00:00:00Z"),
      leaseHeld: false,
      dropboxPath: "perrys-4/perrys-report-5.pdf",
    });
    await request(app)
      .patch("/5/project")
      .send({ project_id: 9, expected_project_id: 4 });

    const line = logged.find((l) => "abandonedDropboxPath" in l);
    expect(line).toMatchObject({
      reportId: 5,
      previousProjectId: 4,
      newProjectId: 9,
      abandonedDropboxPath: "perrys-4/perrys-report-5.pdf",
    });
  });

  it("logs a NULL path when the frozen destination never received a file", async () => {
    // The inverse, and it is a correction rather than an addition. This used to
    // log the path whenever one was frozen, on no condition at all, while the
    // insert eight lines above it deliberately requires `synced_at`. So the
    // one forensic record of the operation asserted exactly what the table
    // refuses to: that a file sits at a path nothing ever uploaded to.
    //
    // `dropbox_path` is written when the path is COMPUTED, before the folder
    // exists, so this state is the ordinary one for any report the sweeper has
    // looked at and not yet delivered.
    queueMove({
      syncedAt: null,
      leaseHeld: false,
      dropboxPath: "perrys-4/perrys-report-5.pdf",
    });
    await request(app)
      .patch("/5/project")
      .send({ project_id: 9, expected_project_id: 4 });

    const line = logged.find((l) => "abandonedDropboxPath" in l);
    // The KEY is still present, so the line's shape does not change with the
    // case; only its value does.
    expect(line).toBeDefined();
    expect(line).toMatchObject({ abandonedDropboxPath: null });
  });

  it("moves a report Dropbox already has, and records the copy left behind", async () => {
    // The inverse of the test this replaces. Until API 0.24.0 this answered 409
    // `already_delivered`, because the delivery row was the only record of
    // where the PDF went and the move deletes it. Recording the copy first is
    // what makes the refusal unnecessary.
    queueMove({
      syncedAt: new Date("2026-02-02T00:00:00Z"),
      leaseHeld: false,
      dropboxPath: "perrys-4/perrys-report-5.pdf",
    });
    const res = await request(app)
      .patch("/5/project")
      .send({ project_id: 9, expected_project_id: 4 });

    expect(res.status).toBe(200);
    expect(
      builderCalls.some((c) =>
        c.includes("tx:insert:report_abandoned_deliveries"),
      ),
    ).toBe(true);
    // ORDER, not merely presence. The record has to be written while the row it
    // is copied from is still readable: reversing these two loses the path and
    // the delivery date, and the resulting row would name neither.
    expect(
      builderCalls.findIndex((c) =>
        c.includes("tx:insert:report_abandoned_deliveries"),
      ),
    ).toBeLessThan(
      builderCalls.findIndex((c) =>
        c.includes("tx:delete:report_dropbox_syncs"),
      ),
    );
    // THE VALUES, because "an insert happened" is the assertion that survives
    // the row being built from the wrong columns. `delivered_at` is the
    // delivery's own timestamp and not the moment of the move, or the panel
    // says a copy went stale at a time it did not.
    const inserted = insertedValues.at(-1);
    expect(inserted).toMatchObject({
      reportId: 5,
      dropboxPath: "perrys-4/perrys-report-5.pdf",
      deliveredAt: new Date("2026-02-02T00:00:00Z"),
    });
    // `abandonedAt` is NOT the delivery's own timestamp. Omitting it from this
    // assertion lets `abandonedAt: sync.syncedAt` through, and that row says a
    // copy was abandoned at the very moment it was delivered.
    expect(inserted?.abandonedAt).toBeInstanceOf(Date);
    expect(inserted?.abandonedAt).not.toEqual(new Date("2026-02-02T00:00:00Z"));
    // The UPSERT, inside the transaction. Without the conflict target a path
    // stranded twice raises a unique violation and the whole re-filing 500s,
    // for a condition that is supposed to be ordinary.
    expect(builderCalls).toContain("tx:onConflictDoUpdate");
  });

  it("returns the abandoned copies on the report, newest first", async () => {
    // A NON-EMPTY fixture, because `[]` is what every other fixture here
    // answers AND what a broken read returns. Without one, `path:
    // a.dropboxPath` mapping the wrong column, or the two timestamps being
    // swapped, is invisible to every test in the repo.
    queueMove(null);
    queryResults = [
      [{ projectId: 4 }],
      [{ id: 9 }],
      [],
      [],
      [{ report: reportRow, ownerName: "Garrett Harman", projectName: "P" }],
      [],
      [
        {
          dropboxPath: "newer-9/newer-report-5.pdf",
          deliveredAt: new Date("2026-08-01T09:00:00Z"),
          abandonedAt: new Date("2026-08-25T09:00:00Z"),
        },
        {
          dropboxPath: "older-4/older-report-5.pdf",
          deliveredAt: new Date("2026-07-01T09:00:00Z"),
          abandonedAt: new Date("2026-08-20T09:00:00Z"),
        },
      ],
    ];
    returningResults = [[{ id: 5 }]];

    const res = await request(app)
      .patch("/5/project")
      .send({ project_id: 9, expected_project_id: 4 });

    expect(res.status).toBe(200);
    // The ORDER the statement produced, preserved. A response that sorted or
    // de-duplicated here would disagree with the ORDER BY the SQL test pins.
    expect(res.body.abandoned_copies).toEqual([
      {
        path: "newer-9/newer-report-5.pdf",
        delivered_at: "2026-08-01T09:00:00.000Z",
        abandoned_at: "2026-08-25T09:00:00.000Z",
      },
      {
        path: "older-4/older-report-5.pdf",
        delivered_at: "2026-07-01T09:00:00.000Z",
        abandoned_at: "2026-08-20T09:00:00.000Z",
      },
    ]);
  });

  it("does NOT record an abandoned copy for a path that was never delivered", async () => {
    // `dropbox_path` is frozen when the path is COMPUTED, before the folder
    // exists and long before anything uploads. Keying the insert off the path
    // instead of `synced_at` would file a row for a file that does not exist
    // and send somebody hunting for it in Dropbox.
    queueMove({
      syncedAt: null,
      leaseHeld: false,
      dropboxPath: "perrys-4/perrys-report-5.pdf",
    });
    const res = await request(app)
      .patch("/5/project")
      .send({ project_id: 9, expected_project_id: 4 });

    expect(res.status).toBe(200);
    expect(
      builderCalls.some((c) =>
        c.includes("tx:insert:report_abandoned_deliveries"),
      ),
    ).toBe(false);
  });

  it("refuses while a delivery holds the report", async () => {
    // `synced_at` is still null here, and that is the whole point of this test:
    // it is written by recordSuccess AFTER the upload returns, so a report
    // being uploaded right now looks undelivered on that column alone. The
    // lease is what makes the refusal correct.
    queueMove({
      syncedAt: null,
      leaseHeld: true,
      dropboxPath: "perrys-4/perrys-report-5.pdf",
    });
    const res = await request(app)
      .patch("/5/project")
      .send({ project_id: 9, expected_project_id: 4 });

    expect(res.status).toBe(409);
    expect(res.body.reason).toBe("delivery_in_progress");
    expect(setValues).toEqual([]);
  });

  it("allows the move once a lease has expired", async () => {
    queueMove({ syncedAt: null, leaseHeld: false, dropboxPath: null });
    const res = await request(app)
      .patch("/5/project")
      .send({ project_id: 9, expected_project_id: 4 });

    expect(res.status).toBe(200);
  });

  it("refuses a move to the jobsite it is already filed under", async () => {
    queryResults = [[{ projectId: 9 }]];
    const res = await request(app)
      .patch("/5/project")
      // Expected 9 and asked for 9. The stale-intent guard is satisfied, so
      // this reaches the same-jobsite refusal rather than being caught by it.
      .send({ project_id: 9, expected_project_id: 9 });

    expect(res.status).toBe(409);
    expect(res.body.reason).toBe("same_project");
    // Refused before the destination is even locked.
    expect(builderCalls.some((c) => c.includes("key share"))).toBe(false);
  });

  it("answers 404 with its own reason when the destination is gone", async () => {
    queryResults = [[{ projectId: 4 }], []];
    const res = await request(app)
      .patch("/5/project")
      .send({ project_id: 9, expected_project_id: 4 });

    // A 404 rather than the 500 an unguarded foreign key violation would
    // produce: drizzle wraps the driver error and puts the code on `.cause`,
    // so a catch reading the top level finds nothing and falls through.
    expect(res.status).toBe(404);
    expect(res.body.reason).toBe("project_gone");
  });

  it("answers 404 with a DIFFERENT reason when the report is gone", async () => {
    queryResults = [[]];
    const res = await request(app)
      .patch("/5/project")
      .send({ project_id: 9, expected_project_id: 4 });

    expect(res.status).toBe(404);
    // Not the same value as the destination being gone: one is recoverable by
    // picking again, the other is not, and a status alone cannot say which.
    expect(res.body.reason).toBe("report_gone");
  });

  it("refuses when somebody else re-filed it first", async () => {
    queueMove(null);
    returningResults = [[]]; // the guarded update matched no row
    const res = await request(app)
      .patch("/5/project")
      .send({ project_id: 9, expected_project_id: 4 });

    expect(res.status).toBe(409);
    expect(res.body.reason).toBe("moved_meanwhile");
  });

  it.each([
    ["a fraction", 3.5],
    ["past int4", 2147483648],
    ["zero", 0],
    ["negative", -1],
  ])("answers 400, not 500, for %s project id", async (_label, value) => {
    const res = await request(app)
      .patch("/5/project")
      .send({ project_id: value, expected_project_id: 4 });

    // The generator emits a bare `zod.number()` for `type: integer`, so every
    // value here passes validation and reaches the query, where Postgres raises
    // on the int4 comparison. Without the guard that is a malformed request
    // recorded as a server fault.
    expect(res.status).toBe(400);
  });

  it("re-parents the upload row to the NEW jobsite, not the old one", async () => {
    queueMove(null);
    await request(app)
      .patch("/5/project")
      .send({ project_id: 9, expected_project_id: 4 });

    // The VALUE, not just that a write happened. Setting this to the previous
    // jobsite leaves the report under the new one while its upload row keeps
    // the old, which is exactly the RESTRICT breakage step FIVE exists to
    // prevent, and every shape assertion in this file survives it.
    const writes = setValues.filter((v) => v.chain === "tx:");
    expect(writes).toHaveLength(2);
    expect(writes[0].values).toEqual({ projectId: 9 });
    expect(writes[1].values).toEqual({ projectId: 9 });
  });

  it("records WHO moved it", async () => {
    queueMove(null);
    await request(app)
      .patch("/5/project")
      .send({ project_id: 9, expected_project_id: 4 });

    // The route's own comment calls this line the only forensic record of an
    // operation that, with no ownership rules anywhere in this API, lets any
    // signed-in caller aim any report at any jobsite.
    expect(logged.find((l) => "movedBy" in l)).toMatchObject({ movedBy: 3 });
  });

  it("records an unowned move rather than failing without a session", async () => {
    signedOut = true;
    queueMove(null);
    const res = await request(app)
      .patch("/5/project")
      .send({ project_id: 9, expected_project_id: 4 });

    expect(res.status).toBe(200);
    expect(logged.find((l) => "movedBy" in l)).toMatchObject({ movedBy: null });
  });

  it("refuses when the report has left the jobsite the caller named", async () => {
    // The report is under 7; the caller's confirmation named 4. Somebody
    // re-filed it while that panel was open, so the sentence the PM confirmed
    // is no longer true and the tap must not be honoured.
    queryResults = [[{ projectId: 7 }]];
    const res = await request(app)
      .patch("/5/project")
      .send({ project_id: 9, expected_project_id: 4 });

    expect(res.status).toBe(409);
    expect(res.body.reason).toBe("moved_meanwhile");
    expect(setValues).toEqual([]);
  });

  it("prefers the lease over recording a copy when a delivered report is mid-upload", async () => {
    // THE INVERSION, and it is the reverse of what this test asserted before
    // 0.24.0. A delivered report being re-delivered after an edit holds a lease
    // AND has a `synced_at`. It used to answer `already_delivered`, because the
    // copy in the old folder was unaccounted for and a wait would have been the
    // wrong sentence. Now the copy IS accounted for, so what is left is the
    // upload in flight: the destination was frozen before this request arrived,
    // and moving under it deletes the row that records where those bytes are
    // going. Swapping the two branches back survives every other test here,
    // which is why this one names the order rather than the outcome.
    queueMove({
      syncedAt: new Date("2026-02-02T00:00:00Z"),
      leaseHeld: true,
      dropboxPath: "perrys-4/perrys-report-5.pdf",
    });
    const res = await request(app)
      .patch("/5/project")
      .send({ project_id: 9, expected_project_id: 4 });

    expect(res.status).toBe(409);
    expect(res.body.reason).toBe("delivery_in_progress");
    // Refused BEFORE anything was written, including the abandoned copy. A
    // refusal that returned rather than threw would have committed both.
    expect(
      builderCalls.some((c) =>
        c.includes("tx:insert:report_abandoned_deliveries"),
      ),
    ).toBe(false);
    expect(
      builderCalls.some((c) => c.includes("tx:delete:report_dropbox_syncs")),
    ).toBe(false);
  });

  it("moves a report the sweeper has GIVEN UP on, rather than naming a wait", async () => {
    // At the permanent-failure cap the row carries a twenty five minute
    // `retry_after` AND a counter that excludes it from every future tick. So
    // the wait looks live and is not: nothing will pick this report up again.
    //
    // Refusing here would be worse than a wrong sentence. Deleting the row
    // zeroes the give-up counter, so re-filing IS the recovery, and the refusal
    // would be the product blocking its own way out.
    queueMove({
      syncedAt: new Date("2026-02-02T00:00:00Z"),
      leaseHeld: true,
      backingOff: true,
      undeliverable: true,
      dropboxPath: "perrys-4/perrys-report-5.pdf",
    });
    const res = await request(app)
      .patch("/5/project")
      .send({ project_id: 9, expected_project_id: 4 });

    expect(res.status).toBe(200);
    // And it still records what it stranded. A report that was delivered once
    // and then failed repeatedly has a real file in the old folder.
    expect(
      builderCalls.some((c) =>
        c.includes("tx:insert:report_abandoned_deliveries"),
      ),
    ).toBe(true);
  });

  it("names the BACKOFF rather than promising a minute, when the wait is not a lease", async () => {
    // `retry_after` carries a live lease AND a failure backoff. That ambiguity
    // was unreachable for a delivered report while `already_delivered` refused
    // first; removing that refusal exposes it. The backoff ceiling is thirty
    // minutes and the lease is five, so "try again in a minute" would be wrong
    // by half an hour. Anything further out than one whole lease is provably a
    // backoff.
    queueMove({
      syncedAt: new Date("2026-02-02T00:00:00Z"),
      leaseHeld: true,
      backingOff: true,
      dropboxPath: "perrys-4/perrys-report-5.pdf",
    });
    const res = await request(app)
      .patch("/5/project")
      .send({ project_id: 9, expected_project_id: 4 });

    expect(res.status).toBe(409);
    expect(res.body.reason).toBe("delivery_backing_off");
    // The copy for this reason must not mention a minute, which is the wait the
    // OTHER refusal promises. This is the whole reason the two are separate
    // values rather than one.
    expect(res.body.error).not.toMatch(/minute/i);
  });

  it("answers 500, with no reason, when the transaction fails outright", async () => {
    // A throw that is NOT a MoveRefusal must reach the catch. Dropping the
    // rethrow in the demultiplexer makes `outcome instanceof MoveRefusal`
    // false for a rolled-back transaction, and the route then answers 200 with
    // a full report body for a move that never happened.
    queryResults = [[{ projectId: 4 }], [{ id: 9 }], []];
    setThrowOnNextQuery(true);
    const res = await request(app)
      .patch("/5/project")
      .send({ project_id: 9, expected_project_id: 4 });

    expect(res.status).toBe(500);
    // The absence of `reason` is what tells a client a server fault apart from
    // a refusal, so it is asserted rather than assumed.
    expect(res.body.reason).toBeUndefined();
    // AND the success line was never written. The status alone does not
    // discriminate: swallowing the driver error as a refusal sends the route
    // down the success path, where `buildReportResponse` then throws on the
    // exhausted fixture and answers 500 anyway. Only the audit line separates
    // "the transaction failed" from "the transaction succeeded and something
    // after it failed", and that difference is the whole point of the rethrow.
    expect(logged.find((l) => "previousProjectId" in l)).toBeUndefined();
  });

  it("answers 400 for a report id that is not a plain integer", async () => {
    const res = await request(app)
      .patch("/5abc/project")
      .send({ project_id: 9, expected_project_id: 4 });
    expect(res.status).toBe(400);
  });
});
