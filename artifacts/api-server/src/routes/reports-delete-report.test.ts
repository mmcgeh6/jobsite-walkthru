import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import express from "express";
import request from "supertest";
import fs from "fs";
import os from "os";
import path from "path";

// What this file protects: DELETE /:reportId, card 86bb9bxw2. The only
// operation in the product that destroys a client deliverable, and the only one
// that removes anything from the mounted disk.
//
// The harness is lifted from reports-delete-finding.test.ts, including the
// two-chain db/tx split and describeCondition. See the long comments there for
// why each part exists. What is different here is that the filesystem is REAL:
// the sweep is the risky half of this route, and a mocked fs would let the
// route pass while removing nothing, or while removing the wrong thing.
//
// Four things it pins, each silent in production if it breaks:
//
//  - The revision term on the delete. Without it, a stale screen destroys a
//    report somebody else has been editing, and there is no undo anywhere:
//    the source video is deleted once its job finishes, so the report cannot
//    be regenerated.
//  - The screenshot paths being read BEFORE the delete, inside the same
//    transaction. The pipeline's directory is named with a random id that is
//    not derivable from the report, and the rows holding the only pointers to
//    it cascade with the report.
//  - The files coming off disk only AFTER the commit. The reverse order means
//    a rollback leaves a live report whose artifacts were destroyed.
//  - Nothing reaching Dropbox. The delivered PDF in the client's own folder is
//    not ours to remove, and the response says so.

let queryResults: unknown[][] = [];
let queryIndex = 0;
/** Run at the instant the fake transaction is about to commit. */
let beforeCommit: (() => void) | null = null;
/** Index of a query that should reject, or null. */
let throwOnQuery: number | null = null;
let returningResults: unknown[][] = [];
let returningIndex = 0;
const builderCalls: string[] = [];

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

// The Dropbox recorder. Spied rather than absent, because the guarantee under
// test is a negative one and a negative assertion against a dead instrument
// passes identically to one against a live one.
const dropboxUpload = vi.fn();
const dropboxConstructed = vi.fn();
vi.mock("../lib/dropbox-client", () => ({
  createDropboxUploader: (...args: unknown[]) => {
    dropboxConstructed(...args);
    return { uploadReportPdf: dropboxUpload, ensureFolder: dropboxUpload };
  },
  dropboxCredentialsFromEnv: () => null,
}));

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

  const reportsTable = fakeTable("reports", [
    "id",
    "createdBy",
    "projectId",
    "createdAt",
    "overallStatus",
    "summary",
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
  ];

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
        const conditions = (target ? args.slice(1) : args)
          .map(describeCondition)
          .filter((text) => text !== "");
        if (conditions.length > 0) tag += `:${conditions.join(",")}`;
        else if (m === "where") tag += ":<none>";
        builderCalls.push(tag);
        return c;
      };
    }
    c.set = () => {
      builderCalls.push(`${prefix}set`);
      return c;
    };
    c.returning = () => returningResults[returningIndex++] ?? [];
    c.then = (resolve: (v: unknown) => void, reject?: (e: unknown) => void) => {
      const index = queryIndex++;
      // Lets a test fail ONE chosen query rather than the whole fake. Counted
      // from the transaction's own reads, so `throwOnQuery = 1` is the first
      // statement after the commit.
      if (throwOnQuery !== null && index === throwOnQuery) {
        return reject
          ? reject(new Error("connection lost"))
          : resolve(queryResults[index] ?? []);
      }
      return resolve(queryResults[index] ?? []);
    };
    return c;
  };

  const c = makeChain("");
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
      select: (...args: unknown[]) => c.select(...args),
      selectDistinct: (...args: unknown[]) => c.selectDistinct(...args),
      insert: (...args: unknown[]) => c.insert(...args),
      update: (...args: unknown[]) => c.update(...args),
      delete: (...args: unknown[]) => c.delete(...args),
      transaction: async (fn: (tx: unknown) => unknown) => {
        builderCalls.push("transaction");
        const value = await fn(tx);
        // The commit boundary, made observable. Without this the fake has no
        // commit at all, so a route that swept the disk INSIDE the transaction
        // would pass every assertion in this file: the files would still be
        // gone by the time the test looked. Cross-model review named that
        // exact hole. Whatever the test installs here runs at the last moment
        // the rollback is still possible.
        beforeCommit?.();
        builderCalls.push("commit");
        return value;
      },
    },
    reportsTable,
    findingsTable,
    usersTable: fakeTable("users", ["id", "name"]),
    projectsTable: fakeTable("projects", ["id", "name"]),
    reportDropboxSyncsTable: fakeTable("report_dropbox_syncs", ["reportId"]),
    // Read INSIDE the delete transaction, before the cascade removes the rows.
    // Columns only: what the audit line does with them is asserted below, and
    // the cascade itself is executed in the PGlite gate rather than invented
    // here.
    reportAbandonedDeliveriesTable: fakeTable("report_abandoned_deliveries", [
      "reportId",
      "dropboxPath",
    ]),
    MAX_PERMANENT_SYNC_FAILURES: schema.MAX_PERMANENT_SYNC_FAILURES,
    SYNC_FAILURES_BEFORE_NOT_RECOVERING:
      schema.SYNC_FAILURES_BEFORE_NOT_RECOVERING,
    reportJobsTable: fakeTable("report_jobs", ["id", "status"]),
  };
});

const logCalls = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
};

let app: express.Express;
let tempDataDir: string;
let PDFS_DIR: string;
let SCREENSHOTS_DIR: string;

beforeAll(async () => {
  tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "delete-report-test-"));
  process.env.DATA_DIR = tempDataDir;
  const paths = await import("../lib/storage-paths");
  PDFS_DIR = paths.PDFS_DIR;
  SCREENSHOTS_DIR = paths.SCREENSHOTS_DIR;
  const router = (await import("./reports")).default;
  app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    // vi.fn(), not no-ops. The route calls its audit line "the only record that
    // this report ever existed", and with silent stubs deleting the whole
    // req.log.info block left every test here green. Same for the warn line
    // that names refused paths: without it a containment guard firing on every
    // delete reads exactly like a clean sweep. Raised by the testing
    // specialist.
    (req as unknown as { log: Record<string, ReturnType<typeof vi.fn>> }).log =
      logCalls;
    next();
  });
  app.use(router);
});

beforeEach(() => {
  beforeCommit = null;
  throwOnQuery = null;
  for (const fn of Object.values(logCalls)) fn.mockClear();
  queryResults = [];
  queryIndex = 0;
  returningResults = [];
  returningIndex = 0;
  builderCalls.length = 0;
  dropboxUpload.mockClear();
  dropboxConstructed.mockClear();
  fs.rmSync(PDFS_DIR, { recursive: true, force: true });
  fs.rmSync(SCREENSHOTS_DIR, { recursive: true, force: true });
  fs.mkdirSync(PDFS_DIR, { recursive: true });
  fs.mkdirSync(SCREENSHOTS_DIR, { recursive: true });
});

function writeFile(target: string): string {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, "x");
  return target;
}

/** The row the guarded delete returns when it matched. */
const deletedRow = (pdfPath: string | null) => [
  {
    id: 5,
    pdfPath,
    summary: "Slab is not ready",
    overallStatus: "NOT READY",
    projectId: 4,
    createdBy: 3,
  },
];

describe("DELETE /:reportId", () => {
  it("removes the report, its PDF and its screenshot directory, and answers 204", async () => {
    const pdf = writeFile(path.join(PDFS_DIR, "report_5.pdf"));
    const dir = path.join(SCREENSHOTS_DIR, "report_uuid-5");
    const shot = writeFile(path.join(dir, "f1.jpg"));

    queryResults = [
      [{ screenshotPath: shot }], // the paths, read before the delete
      [], // the abandoned Dropbox paths, read before the cascade drops them
      [], // nothing else references the directory
    ];
    returningResults = [deletedRow(pdf)];

    const res = await request(app).delete("/5").send({ expected_revision: 3 });

    expect(res.status).toBe(204);
    expect(res.body).toEqual({});
    expect(fs.existsSync(pdf)).toBe(false);
    expect(fs.existsSync(dir)).toBe(false);
  });

  it("guards the delete on BOTH the id and the revision, in the WHERE", async () => {
    queryResults = [[], [], []];
    returningResults = [deletedRow(null)];

    await request(app).delete("/5").send({ expected_revision: 3 });

    // Scoped to the delete chain, and asserting the VALUES. Column names alone
    // cannot tell `revision = 3` from `revision = 1`, and a read-then-compare
    // would produce the same column names with a window in the middle.
    const deleteWhere = builderCalls
      .slice(builderCalls.indexOf("tx:delete:reports"))
      .find((call) => call.startsWith("tx:where"));
    expect(deleteWhere).toBe(
      "tx:where:(reports.id = 5 and reports.revision = 3)",
    );
  });

  it("reads the screenshot paths before the delete, inside the transaction", async () => {
    queryResults = [[], [], []];
    returningResults = [deletedRow(null)];

    await request(app).delete("/5").send({ expected_revision: 3 });

    const readAt = builderCalls.indexOf("tx:select");
    const deleteAt = builderCalls.indexOf("tx:delete:reports");
    expect(readAt).toBeGreaterThanOrEqual(0);
    expect(deleteAt).toBeGreaterThanOrEqual(0);
    // Order, not merely presence. Reversed, the cascade removes the rows that
    // hold the only pointers to the screenshot directory and the files are
    // orphaned for ever with no way to find them.
    expect(readAt).toBeLessThan(deleteAt);
    // Both carry the tx prefix, so neither ran on the outer connection.
    expect(builderCalls.indexOf("transaction")).toBeLessThan(readAt);
  });

  it("has not touched the disk yet when the transaction commits", async () => {
    // The ordering that matters most and is the hardest to see. If the sweep
    // ran inside the transaction, a rollback after it would leave a LIVE report
    // whose PDF and screenshots had been destroyed, and every other test here
    // would still pass because they only look once it is all over.
    //
    // This looks at the one moment that distinguishes the two.
    const pdf = writeFile(path.join(PDFS_DIR, "report_5.pdf"));
    const dir = path.join(SCREENSHOTS_DIR, "report_uuid-5");
    const shot = writeFile(path.join(dir, "f1.jpg"));

    let atCommit: { pdf: boolean; shot: boolean } | null = null;
    beforeCommit = () => {
      atCommit = { pdf: fs.existsSync(pdf), shot: fs.existsSync(shot) };
    };

    queryResults = [[{ screenshotPath: shot }], []];
    returningResults = [deletedRow(pdf)];

    const res = await request(app).delete("/5").send({ expected_revision: 3 });

    expect(res.status).toBe(204);
    // The probe fired at all. Without this the two assertions below are true of
    // a hook that never ran.
    expect(atCommit).not.toBeNull();
    expect(atCommit).toEqual({ pdf: true, shot: true });
    // And the sweep did happen, afterwards. Otherwise this test passes against
    // a route that removes nothing at all.
    expect(fs.existsSync(pdf)).toBe(false);
    expect(fs.existsSync(shot)).toBe(false);
  });

  it("scopes the screenshot read to the report being deleted", async () => {
    queryResults = [[], [], []];
    returningResults = [deletedRow(null)];

    await request(app).delete("/5").send({ expected_revision: 3 });

    expect(builderCalls).toContain("tx:where:findings.reportId = 5");
  });
});

describe("the audit trail, which is the only record the report existed", () => {
  it("records what was destroyed, before anything else can fail", async () => {
    const pdf = writeFile(path.join(PDFS_DIR, "report_5.pdf"));
    const shot = writeFile(
      path.join(SCREENSHOTS_DIR, "report_uuid-5", "f1.jpg"),
    );

    // A NON-EMPTY abandoned read, deliberately. Every other fixture in this
    // file answers `[]` here, and `[]` is also what a broken read returns, so
    // an assertion against an empty array proves nothing: this is the vacuous
    // zero this repo has already shipped once.
    queryResults = [
      [{ screenshotPath: shot }],
      [{ dropboxPath: "perrys-4/perrys-report-5.pdf" }],
    ];
    returningResults = [deletedRow(pdf)];

    await request(app).delete("/5").send({ expected_revision: 3 });

    const audit = logCalls.info.mock.calls.find(
      (call) => call[1] === "deleted a report",
    );
    expect(audit).toBeDefined();
    expect(audit?.[0]).toMatchObject({
      reportId: 5,
      projectId: 4,
      createdBy: 3,
      deletedStatus: "NOT READY",
      findingCount: 1,
      // The paths, and this is the half that was missing. They lived only in
      // the rows the transaction just deleted, so after a sweep that threw
      // there is otherwise nothing left that can find the orphaned files.
      pdfPath: pdf,
      screenshotPaths: [shot],
      // Files in the CLIENT's Dropbox, which nothing here can delete. The
      // cascade removes the only rows naming them, so this line is the last
      // record of where they are.
      abandonedDropboxPaths: ["perrys-4/perrys-report-5.pdf"],
    });
    // SCOPED, and read inside the transaction. Without the report term the
    // audit line would carry every report's abandoned paths; without `tx:` the
    // read could have moved outside the transaction and raced the cascade.
    expect(builderCalls).toContain(
      "tx:where:report_abandoned_deliveries.reportId = 5",
    );
  });

  it("names the paths it refused, so a guard firing does not read as a clean sweep", async () => {
    const outside = writeFile(path.join(tempDataDir, "not-ours.pdf"));

    queryResults = [[], []];
    returningResults = [deletedRow(outside)];

    await request(app).delete("/5").send({ expected_revision: 3 });

    const warn = logCalls.warn.mock.calls.find((call) =>
      String(call[1]).includes("left some artifacts"),
    );
    expect(warn).toBeDefined();
    expect(warn?.[0]).toMatchObject({
      reportId: 5,
      refused: [{ path: outside, reason: "outside-pdfs-dir" }],
    });
  });

  it("still answers 204 when the sweep itself throws", async () => {
    // The route's comment says nothing in the sweep can change the response.
    // That was a claim until this test; the sweep's own database queries can
    // reject, and answering anything but success would tell a PM the opposite
    // of the truth about a delete that already committed.
    const shot = writeFile(
      path.join(SCREENSHOTS_DIR, "report_uuid-5", "f1.jpg"),
    );
    queryResults = [[{ screenshotPath: shot }], [], []];
    returningResults = [deletedRow(null)];
    // INDEX 2, not 1. Index 0 is the screenshot paths and index 1 is the
    // abandoned Dropbox paths, both read inside the transaction; the sweep's
    // first question comes after the commit. Pointing this at 1 would make the
    // TRANSACTION throw, so the delete would roll back and this test would be
    // measuring a refusal rather than a committed delete with a failed sweep.
    throwOnQuery = 2; // the first post-commit reference query

    const res = await request(app).delete("/5").send({ expected_revision: 3 });

    expect(res.status).toBe(204);
    expect(
      logCalls.error.mock.calls.some((call) =>
        String(call[1]).includes("could not sweep"),
      ),
    ).toBe(true);
  });
});

describe("when the guarded delete matches nothing", () => {
  it("answers 409 with wording that is true for all three causes", async () => {
    queryResults = [[]];
    returningResults = [[]]; // stale revision, already deleted, or never existed

    const res = await request(app).delete("/5").send({ expected_revision: 1 });

    expect(res.status).toBe(409);
    // Deliberately NOT "somebody else edited this report", which the patch and
    // finding-delete routes say. That sentence is false in the two cases where
    // the report is simply not there, and a second tap on a slow connection
    // lands in exactly those.
    expect(res.body.error).toMatch(/changed or was already removed/i);
    expect(res.body.error).not.toMatch(/edited/i);
  });

  it("removes nothing from disk", async () => {
    const pdf = writeFile(path.join(PDFS_DIR, "report_5.pdf"));
    const shot = writeFile(
      path.join(SCREENSHOTS_DIR, "report_uuid-5", "f1.jpg"),
    );

    queryResults = [[{ screenshotPath: shot }], []];
    returningResults = [[]];

    await request(app).delete("/5").send({ expected_revision: 1 });

    // The paths were read before the guard failed, so the sweep had everything
    // it needed. What stops it is the rollback, not a missing input.
    expect(fs.existsSync(pdf)).toBe(true);
    expect(fs.existsSync(shot)).toBe(true);
  });

  it("never answers 404, so an id that exists is not confirmed", async () => {
    queryResults = [[]];
    returningResults = [[]];

    const res = await request(app)
      .delete("/999999")
      .send({ expected_revision: 1 });

    expect(res.status).toBe(409);
  });
});

describe("the client's Dropbox", () => {
  it("is never touched by a delete", async () => {
    queryResults = [[], [], []];
    returningResults = [deletedRow(null)];

    const res = await request(app).delete("/5").send({ expected_revision: 3 });

    expect(res.status).toBe(204);
    expect(dropboxConstructed).not.toHaveBeenCalled();
    expect(dropboxUpload).not.toHaveBeenCalled();
    // No statement writes the sync table either. The tracking row goes through
    // the schema's cascade, which is a database guarantee rather than a line
    // this route could get wrong.
    expect(
      builderCalls.filter((call) => call.includes("report_dropbox_syncs")),
    ).toEqual([]);
  });

  it("has a live recorder, so the assertion above means something", async () => {
    // The control. Two of the three assertions in the previous test are
    // negative, and a negative assertion against a spy that was never wired to
    // anything passes exactly as well as one against a working spy. This proves
    // the mock is in the module graph and does record when it is used.
    const { createDropboxUploader } = await import("../lib/dropbox-client");
    createDropboxUploader({} as never);
    expect(dropboxConstructed).toHaveBeenCalledTimes(1);
  });
});

describe("artifacts that cannot be removed", () => {
  it("do not change the 204, and the report is still gone", async () => {
    // A pdf_path pointing outside the PDF directory is refused by the sweep's
    // containment guard. The row is already deleted by then, so answering
    // anything but success would tell the caller the opposite of the truth
    // about an irreversible action.
    const outside = writeFile(path.join(tempDataDir, "not-ours.pdf"));

    queryResults = [[], [], []];
    returningResults = [deletedRow(outside)];

    const res = await request(app).delete("/5").send({ expected_revision: 3 });

    expect(res.status).toBe(204);
    expect(fs.existsSync(outside)).toBe(true);
  });

  it("are left alone when another report still points into the directory", async () => {
    const dir = path.join(SCREENSHOTS_DIR, "report_shared");
    const mine = writeFile(path.join(dir, "mine.jpg"));
    const theirs = writeFile(path.join(dir, "theirs.jpg"));

    // The queue is positional, so the ORDER of the sweep's questions matters
    // here and is worth naming: the paths, then "is this exact file somebody
    // else's" (findings, then reports), then "is this directory somebody
    // else's". Only the last one answers yes.
    queryResults = [
      [{ screenshotPath: mine }], // the paths, read before the delete
      [], // the abandoned Dropbox paths, read before the cascade drops them
      [], // no other finding points at mine.jpg
      [], // no other report has it as its pdf_path
      [{ id: 77 }], // but a surviving finding IS inside the directory
    ];
    returningResults = [deletedRow(null)];

    const res = await request(app).delete("/5").send({ expected_revision: 3 });

    expect(res.status).toBe(204);
    expect(fs.existsSync(mine)).toBe(false);
    expect(fs.existsSync(theirs)).toBe(true);
    expect(fs.existsSync(dir)).toBe(true);
  });
});

describe("rejected before anything is read", () => {
  it("400s a report id that is not a plain integer", async () => {
    const res = await request(app)
      .delete("/5abc")
      .send({ expected_revision: 3 });

    expect(res.status).toBe(400);
    expect(builderCalls).toEqual([]);
  });

  it("400s a body with no expected_revision", async () => {
    const res = await request(app).delete("/5").send({});

    expect(res.status).toBe(400);
    expect(builderCalls).toEqual([]);
  });

  it.each([
    ["2.5", 2.5, "a fraction"],
    ["1e21", 1e21, "an exponent beyond int4"],
    ["3000000000", 3000000000, "above the int4 ceiling"],
  ])(
    "400s expected_revision %s (%s) before any statement runs",
    async (_label, value) => {
      // The generated zod is `number().min(1)`, which accepts every one of
      // these, so `isUsableRevision` is the only thing between them and the
      // delete statement. Deleting that guard left this whole file green until
      // these three cases existed. A fraction never matches a revision column
      // and would answer 409 forever; a value above int4 makes Postgres raise,
      // which the outer catch turns into a 500 on the one irreversible
      // operation in the product. Raised by the testing specialist.
      const res = await request(app)
        .delete("/5")
        .send({ expected_revision: value });

      expect(res.status).toBe(400);
      expect(builderCalls).toEqual([]);
    },
  );

  it("400s a body naming a field this operation does not take", async () => {
    const res = await request(app)
      .delete("/5")
      .send({ expected_revision: 3, cascade: true });

    expect(res.status).toBe(400);
    expect(builderCalls).toEqual([]);
  });
});
