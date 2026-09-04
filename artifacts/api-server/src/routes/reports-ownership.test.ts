import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import express from "express";
import request from "supertest";
import fs from "fs";
import os from "os";
import path from "path";
import { analyzeVideo } from "../lib/gemini";
import type { runReportPipeline as RunReportPipeline } from "../lib/report-pipeline";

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
// AND, for joins, the columns being compared. A mock cannot execute SQL, so it
// cannot tell a left join from an inner one, or a right join condition from a
// wrong one, by its results. Both have to be asserted directly.
//
// The column half was added after a review: with only the table recorded,
// rewriting the projects join to eq(reportsTable.id, projectsTable.id), the wrong
// foreign key entirely, left all 86 tests green. Drizzle's eq() returns an SQL
// object whose queryChunks carry the Column instances, which is where the names
// below come from.
const builderCalls: string[] = [];

// Pulls "reports.project_id=projects.id" out of a drizzle eq() without executing
// it. drizzle's eq() returns an SQL object whose queryChunks hold the operands it
// was handed verbatim, so tagging the mock's columns with __col (see fakeTable
// below) is enough to read the condition back out. Returns "" for anything
// unrecognised, so a new query shape degrades to the table-only tag rather than
// throwing inside the mock.
const describeCondition = (condition: unknown): string => {
  const chunks = (condition as { queryChunks?: unknown[] } | undefined)
    ?.queryChunks;
  if (!Array.isArray(chunks)) return "";
  return chunks
    .filter(
      (chunk): chunk is { __col: string } =>
        typeof (chunk as { __col?: unknown })?.__col === "string",
    )
    .map((chunk) => chunk.__col)
    .join("=");
};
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
  // null = "the file carried no on-site date", the pre-card behaviour.
  getVideoCreationDate: vi.fn(async () => null),
  extractFrame: vi.fn(async () => ({ success: true })),
}));

vi.mock("../lib/pdf-generator", () => ({ generatePdf: vi.fn(async () => {}) }));

// The id the mock hands back for a project created during a request. Any value
// works; it just has to be distinguishable from the ids the tests queue up for
// projects that already existed.
const CREATED_PROJECT_ID = 42;
const CREATED_JOB_ID = 91;

// The pipeline reads the committed report back out of the database to build the
// PDF's input, rather than mapping the Gemini result it still holds in memory
// (report-document.ts explains why: one mapping shared with the regeneration
// path, so a freshly generated PDF and a rebuilt one cannot drift).
//
// Stubbed rather than fed through the db mock's result queue below. That queue
// is positional, and the number of queries before this read is not fixed:
// passing a jobId adds an in-transaction update, passing a projectId adds a
// name lookup. Queueing the document rows would silently shift under those
// tests and answer a report row to a query asking for something else. What this
// file is about is which handle each write goes through, not what the PDF says.
// The pipeline no longer renders inline; it calls ensureFreshPdf, which is the
// single renderer in the codebase (temp file, rename, concurrency limit).
// Stubbed here for the same reason generatePdf is: this file is about which handle each write goes through,
// not what the PDF contains.
vi.mock("../lib/ensure-fresh-pdf", () => ({
  ensureFreshPdf: vi.fn(async () => "/tmp/report.pdf"),
}));

vi.mock("../lib/report-document", () => ({
  loadReportDocument: vi.fn(async (reportId: number) => ({
    reportId,
    projectName: "Rendered Site",
    walkthroughDate: null,
    summary: "summary",
    overallStatus: "NOT READY",
    actionItemsForGc: [],
    findings: [],
    revision: 1,
    updatedAt: new Date("2026-01-01T00:00:00Z"),
  })),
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
  // Tagged so a join can be attributed to a table AND to the columns it compares.
  // Without the table tag every table is `{}` and the two joins are
  // indistinguishable; without the column tags `eq(reportsTable.projectId, ...)`
  // is `eq(undefined, undefined)` and the wrong foreign key is undetectable.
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
  ]);
  const findingsTable = fakeTable("findings", [
    "id",
    "reportId",
    "findingOrder",
  ]);
  const usersTable = fakeTable("users", ["id", "name"]);
  const projectsTable = fakeTable("projects", ["id", "name"]);
  const reportJobsTable = fakeTable("report_jobs", [
    "id",
    "status",
    "createdBy",
  ]);

  const BUILDER_METHODS = [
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
    // See the note in reports-video-upload-gate.test.ts: the generate route's
    // insert carries the resend fence, and a chain that does not know the
    // method turns every accepted upload into a 500.
    "onConflictDoNothing",
  ];

  // Two chains, not one. `prefix` is what distinguishes them on the tape: the
  // transaction handle tags every call "tx:...". Sharing a single chain (the
  // original mock did) made db and tx literally the same object, so moving a
  // write out of the transaction changed nothing any test could see, while the
  // test's own name claimed to prove the opposite.
  const makeChain = (prefix: string) => {
    const chain: Record<string, unknown> = {};
    const c = chain as {
      [k: string]: (...args: unknown[]) => unknown;
      then: (resolve: (v: unknown) => void) => void;
    };
    for (const m of BUILDER_METHODS) {
      c[m] = (...args: unknown[]) => {
        const target = (args[0] as { __table?: string } | undefined)?.__table;
        // A join puts its condition second (`.leftJoin(table, cond)`); a where
        // puts it first (`.where(cond)`). Reading both is what makes dropping the
        // detail route's `.where(eq(reports.id, reportId))` visible, which the
        // mock otherwise cannot see at all: it ignores filtering and hands back
        // the queued row either way, so every report id would return the same
        // report and no test would notice.
        const cond = describeCondition(args[1]) || describeCondition(args[0]);
        let tag = `${prefix}${m}`;
        if (target) tag += `:${target}`;
        if (cond) tag += `:${cond}`;
        builderCalls.push(tag);
        return c;
      };
    }
    c.values = (...args: unknown[]) => {
      insertedValues.push(args[0] as Record<string, unknown>);
      return c;
    };
    return c;
  };

  const c = makeChain("");
  const tx = makeChain("tx:");
  // Echoed back from what the route actually inserted, never hardcoded. Postgres
  // returns the row it wrote, so a fixed value here would let the unowned case
  // answer created_by: 3 with created_by_name: null and no test would notice the
  // response contradicting itself.
  //
  // Two insert shapes reach this: a project (name only) and a report (has
  // summary). createdAt is real, because the response mapper calls
  // .toISOString() on it.
  const returning = () => {
    const last = insertedValues[insertedValues.length - 1];
    // A queued job: the only insert carrying a video path. Checked before the
    // project shape, because a job also carries newProjectName.
    if (last && "videoPath" in last) {
      return [{ id: CREATED_JOB_ID, status: "queued" }];
    }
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
        createdBy:
          (reportInsert?.createdBy as number | null | undefined) ?? null,
        createdAt: new Date("2026-01-01T00:00:00Z"),
      },
    ];
  };
  const then = (resolve: (v: unknown) => void) =>
    resolve(queryResults[queryIndex++] ?? []);
  c.returning = returning;
  tx.returning = returning;
  c.then = then;
  tx.then = then;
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
      insert: (...args: unknown[]) => c.insert(...args),
      update: (...args: unknown[]) => c.update(...args),
      transaction: async (fn: (tx: unknown) => unknown) => {
        builderCalls.push("transaction");
        return fn(tx);
      },
    },
    reportsTable,
    findingsTable,
    usersTable,
    projectsTable,
    reportDropboxSyncsTable: fakeTable("report_dropbox_syncs", ["reportId"]),
    // Added when the report read path gained the Dropbox delivery status. The
    // route imports this table, so a mock without it makes eq() compare
    // undefined and every detail request 500s.
    //
    // The cap mirrors the schema's own MAX_PERMANENT_SYNC_FAILURES. No test in
    // this file reaches it: they queue no sync row, so the state derives from a
    // null and the cap is never compared. Its real coverage is
    // dropbox-sync-state.test.ts, which imports the constant rather than
    // repeating it.
    MAX_PERMANENT_SYNC_FAILURES: schema.MAX_PERMANENT_SYNC_FAILURES,
    SYNC_FAILURES_BEFORE_NOT_RECOVERING:
      schema.SYNC_FAILURES_BEFORE_NOT_RECOVERING,
    reportJobsTable,
  };
});

// The user the fake session middleware attaches. Null models the router being
// reached without a session, which requireAuth prevents in production.
let currentUser: { id: number; email: string; name: string } | null = null;
let app: express.Express;
let tempDataDir: string;
let runReportPipeline: typeof RunReportPipeline;

// A request that will succeed, so each test only has to say what it changes.
const postGenerate = () =>
  request(app)
    .post("/generate")
    .attach("video", Buffer.from("not a real video"), {
      filename: "walk.mov",
      contentType: "video/quicktime",
    });

beforeAll(async () => {
  // multer now writes to DATA_DIR/uploads/videos, not os.tmpdir(). Point it at a
  // scratch directory BEFORE importing: storage-paths.ts reads DATA_DIR at module
  // scope, so importing first would make the suite write into the real one.
  tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ownership-test-"));
  process.env.DATA_DIR = tempDataDir;
  runReportPipeline = (await import("../lib/report-pipeline"))
    .runReportPipeline;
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

// multer writes the upload to DATA_DIR/uploads/videos BEFORE the handler runs,
// with a 32-char hex name and no extension. Anything a REJECTED request leaves
// behind stays there forever: nothing else knows the path, so it is never
// cleaned up, and these are up to 500MB each.
//
// This used to read os.tmpdir(), which is where multer wrote before generation
// went async. Left pointing there it would have counted zero leftovers before and
// zero after and passed no matter what the route did.
const multerLeftovers = () =>
  fs
    .readdirSync(path.join(tempDataDir, "uploads", "videos"))
    .filter((f) => /^[0-9a-f]{32}$/.test(f));

describe("POST /generate, rejecting without leaking the upload", () => {
  // The reason this deserves its own block: every rejection below happens BEFORE
  // the route's try/finally, so none of them were covered by the existing cleanup.
  // An authenticated PM retrying a rejected 500MB upload a handful of times fills
  // the disk, and the only symptom is the service dying later for an unrelated
  // reason. Found independently by three reviewers on this diff.
  const cases: Array<[string, (r: request.Test) => request.Test]> = [
    ["no project at all", (r) => r],
    [
      "both project fields",
      (r) => r.field("project_id", "4").field("new_project_name", "X"),
    ],
    ["a non-numeric project_id", (r) => r.field("project_id", "abc")],
    [
      "an over-long project name",
      (r) => r.field("new_project_name", "a".repeat(121)),
    ],
    [
      "a repeated project field",
      (r) => r.field("new_project_name", "A").field("new_project_name", "B"),
    ],
  ];

  for (const [label, build] of cases) {
    it(`deletes the uploaded video when rejecting ${label}`, async () => {
      const before = new Set(multerLeftovers());
      const res = await build(postGenerate());

      expect(res.status).toBe(400);
      expect(multerLeftovers().filter((f) => !before.has(f))).toEqual([]);
    });
  }

  it("deletes the uploaded video when the project lookup fails", async () => {
    // The one await before the try. An unhandled rejection here used to skip the
    // cleanup as well.
    queryResults = [[]];
    const before = new Set(multerLeftovers());

    const res = await postGenerate().field("project_id", "999");

    expect(res.status).toBe(400);
    expect(multerLeftovers().filter((f) => !before.has(f))).toEqual([]);
  });
});

describe("POST /generate, the project is mandatory", () => {
  // Each of these asserts analyzeVideo was never called, not just the status.
  // A 400 that arrives after the upload has been analysed still costs Gemini
  // quota and two to three minutes of a PM's time standing on a jobsite.
  it("rejects a request that names no project", async () => {
    const res = await postGenerate();

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(
      /exactly one of project_id or new_project_name/,
    );
    expect(analyzeVideo).not.toHaveBeenCalled();
  });

  it("rejects a request that names both an existing and a new project", async () => {
    // The project genuinely exists, and the message is asserted. Without both,
    // this test was vacuous: the empty result queue made the id lookup answer
    // "Project not found" instead, so it stayed green with the both-fields branch
    // deleted outright. A request carrying both would then have silently attached
    // to the existing project and thrown away the name the PM typed.
    queryResults = [[{ id: 4 }]];

    const res = await postGenerate()
      .field("project_id", "4")
      .field("new_project_name", "Perry's - Katy");

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(
      /exactly one of project_id or new_project_name/,
    );
    expect(analyzeVideo).not.toHaveBeenCalled();
    expect(insertedValues).toHaveLength(0);
  });

  it("rejects a project name longer than the filename limit", async () => {
    const res = await postGenerate().field("new_project_name", "a".repeat(121));

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/120 characters or fewer/);
    expect(analyzeVideo).not.toHaveBeenCalled();
  });

  it("rejects a repeated project field instead of crashing on it", async () => {
    // multer turns a repeated multipart field into an ARRAY, so the handler's
    // `as string` annotation is a lie a client can trigger at will. Before this,
    // .trim() threw on the array and the request died as a 500 with the uploaded
    // video still on disk.
    const res = await postGenerate()
      .field("new_project_name", "Perry's - Katy")
      .field("new_project_name", "Perry's - Cypress Wood");

    expect(res.status).toBe(400);
    // The refusal is written as a sentence a project manager can act on, not as
    // a description of the form fields: `upload-failure-panel.tsx` renders this
    // string verbatim on a phone in daylight.
    expect(res.body.error).toMatch(/remove the video and choose it again/i);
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

// These moved from the route to the pipeline when generation went async
// (86bb0vkhw). The assertions are unchanged: the route never did this work
// itself, it was only where the work was reached from. What IS new is the
// enqueue block further down, which pins that the route no longer does it.
const runPipeline = (
  overrides: Partial<Parameters<typeof RunReportPipeline>[0]> = {},
) =>
  runReportPipeline({
    videoPath: path.join(tempDataDir, "walk.mov"),
    mimeType: "video/quicktime",
    originalFilename: "walk.mov",
    projectId: null,
    newProjectName: null,
    createdBy: null,
    ...overrides,
  });

describe("the report pipeline, attaching the project", () => {
  it("creates the project and the report in the same transaction for a new name", async () => {
    const result = await runPipeline({
      newProjectName: "Perry's - Cypress Wood",
      createdBy: 3,
    });

    // The rows that were written, not the return value: the return value could
    // echo the submitted name back while the report was written with a null or
    // stale project.
    const projectInsert = insertedValues.find(
      (v) => "name" in v && !("summary" in v),
    );
    expect(projectInsert?.name).toBe("Perry's - Cypress Wood");

    const reportInsert = insertedValues.find((v) => "summary" in v);
    expect(reportInsert?.projectId).toBe(CREATED_PROJECT_ID);

    expect(result.projectName).toBe("Perry's - Cypress Wood");
  });

  it("stamps the job with the report id inside the same transaction", async () => {
    // The duplicate-report fix. Recording report_id after the transaction leaves
    // a window where the report is committed but the job still looks unstarted,
    // and a restart landing in it makes the boot reconcile run the whole
    // pipeline again: a second report, a second Gemini bill, and for a new
    // jobsite a second project the PM cannot tell from the first. Raised by
    // cross-model review.
    await runPipeline({ newProjectName: "Perry's - Katy", jobId: 91 });

    expect(builderCalls).toContain("tx:update:report_jobs");
    // Never on the bare pool, which would commit independently of the report and
    // reopen the exact window this closes.
    expect(builderCalls).not.toContain("update:report_jobs");
  });

  it("writes the project and the report through the transaction handle, not the pool", async () => {
    // The test above proves both rows are written. It does NOT prove they are
    // written together, which is the whole reason the project insert lives inside
    // db.transaction: the mock used to hand the same object back as `tx`, so
    // moving the project insert outside the transaction changed nothing any
    // assertion could see. The tape tags the transaction handle separately.
    await runPipeline({ newProjectName: "Perry's - Cypress Wood" });

    expect(builderCalls).toContain("transaction");
    expect(builderCalls).toContain("tx:insert:projects");
    expect(builderCalls).toContain("tx:insert:reports");
    // ...and never on the bare pool, which would commit the project on its own.
    expect(builderCalls).not.toContain("insert:projects");
    expect(builderCalls).not.toContain("insert:reports");
  });

  it("attaches to an existing project without creating a second one", async () => {
    queryResults = [
      [{ name: "Perry's - Katy" }], // name read inside the transaction
    ];

    const result = await runPipeline({ projectId: 4 });

    expect(result.projectName).toBe("Perry's - Katy");

    // Nothing was inserted into projects. Without this a regression that always
    // creates a project would still produce a report and still look right, while
    // quietly filling the picker with duplicates on every upload.
    const projectInsert = insertedValues.find(
      (v) => "name" in v && !("summary" in v),
    );
    expect(projectInsert).toBeUndefined();

    const reportInsert = insertedValues.find((v) => "summary" in v);
    expect(reportInsert?.projectId).toBe(4);
  });
});

describe("the report pipeline, recording the owner", () => {
  it("writes the given user id into the report row", async () => {
    await runPipeline({ newProjectName: "Owned Site", createdBy: 3 });

    const reportInsert = insertedValues.find((v) => "summary" in v);
    expect(reportInsert?.createdBy).toBe(3);
  });

  it("records an unowned report rather than failing when there is no owner", async () => {
    // requireAuth makes this unreachable in production. It is asserted anyway so
    // the fallback is a deliberate null and not an unhandled crash if the route
    // is ever mounted outside the gate.
    await runPipeline({ newProjectName: "Owned Site", createdBy: null });

    const reportInsert = insertedValues.find((v) => "summary" in v);
    expect(reportInsert?.createdBy).toBeNull();
  });
});

// The other half of the split: what the ROUTE does now. Its job is to validate,
// store the upload and queue it, and then get out of the way.
describe("POST /generate, queueing instead of generating", () => {
  it("answers 202 with a job id and does not analyse anything", async () => {
    currentUser = { id: 3, email: "garrett@tmeco.com", name: "Garrett Harman" };

    const res = await postGenerate().field(
      "new_project_name",
      "Perry's - Katy",
    );

    expect(res.status).toBe(202);
    expect(res.body.job_id).toBe(CREATED_JOB_ID);
    expect(res.body.status).toBe("queued");

    // The assertion that this endpoint is genuinely asynchronous. Holding the
    // request open through Gemini is the bug this card exists to fix, and it
    // would still return a plausible response if it came back.
    expect(analyzeVideo).not.toHaveBeenCalled();

    // No report either: the row must not exist until the job succeeds.
    expect(insertedValues.find((v) => "summary" in v)).toBeUndefined();
  });

  it("persists the ORIGINAL filename and label, which the analysis reads back", async () => {
    currentUser = { id: 3, email: "garrett@tmeco.com", name: "Garrett Harman" };

    // Since the upload gates accept a walkthrough whose phone attached no type
    // label, the stored filename is no longer cosmetic: its extension is what
    // decides the MIME type declared to Gemini for that file. multer's own
    // stored name is a random extensionless token, so a hop that persisted
    // THAT, or videoPath, would send an unlabelled .mov up as mp4 while every
    // pure test of the resolver stayed green.
    await request(app)
      .post("/generate")
      .field("new_project_name", "Perry's - Katy")
      .attach("video", Buffer.from("not a real video"), {
        filename: "walk.mov",
        contentType: "application/octet-stream",
      });

    const job = insertedValues.find((v) => "videoPath" in v);
    expect(job).toBeDefined();
    expect(job!.originalFilename).toBe("walk.mov");
    expect(job!.mimeType).toBe("application/octet-stream");
    // Not the path: that is the token multer chose, and it carries no extension.
    expect(job!.originalFilename).not.toBe(job!.videoPath);
  });

  it("puts the session user on the job, not on a report", async () => {
    currentUser = { id: 3, email: "garrett@tmeco.com", name: "Garrett Harman" };

    await postGenerate().field("new_project_name", "Perry's - Katy");

    const jobInsert = insertedValues.find((v) => "videoPath" in v);
    expect(jobInsert?.createdBy).toBe(3);
    expect(builderCalls).toContain("insert:report_jobs");
  });

  it("trims a new project name before it reaches the job", async () => {
    await postGenerate().field("new_project_name", "   Bay Area   ");

    const jobInsert = insertedValues.find((v) => "videoPath" in v);
    expect(jobInsert?.newProjectName).toBe("Bay Area");
  });

  it("records an existing project id and no name", async () => {
    queryResults = [[{ id: 4 }]]; // the up-front existence check

    await postGenerate().field("project_id", "4");

    const jobInsert = insertedValues.find((v) => "videoPath" in v);
    expect(jobInsert?.projectId).toBe(4);
    // Not both. The pipeline decides which branch to take on exactly this.
    expect(jobInsert?.newProjectName).toBeNull();
  });

  it("keeps the uploaded video instead of deleting it", async () => {
    // The mirror image of the rejection tests above. On the success path the
    // file now belongs to the job and deleting it here would leave the runner
    // with nothing to process, which no other assertion in this file would catch.
    const before = multerLeftovers().length;

    await postGenerate().field("new_project_name", "Kept Site");

    expect(multerLeftovers().length).toBe(before + 1);
  });

  it("treats a whitespace-only new project name as no project at all", async () => {
    const res = await postGenerate().field("new_project_name", "    ");

    expect(res.status).toBe(400);
    expect(analyzeVideo).not.toHaveBeenCalled();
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
    // Kind AND condition. Recording only the table left the wrong foreign key
    // undetectable: joining reports.id to projects.id passed every test in this
    // file while pairing each report with an unrelated jobsite.
    expect(builderCalls).toContain("leftJoin:users:reports.createdBy=users.id");
    expect(builderCalls).not.toContain(
      "innerJoin:users:reports.createdBy=users.id",
    );
    expect(builderCalls).toContain(
      "innerJoin:projects:reports.projectId=projects.id",
    );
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
    // Real values, not placeholders. The response mapper calls .toISOString()
    // on updatedAt, so omitting it is not a thinner fixture, it is a 500.
    revision: 1,
    updatedAt: new Date("2026-01-01T00:00:00Z"),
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
    // The row is actually filtered by id. The mock returns the queued row
    // regardless of the where clause, so without this the route could drop its
    // filter entirely and serve report 5 for every id ever requested.
    expect(builderCalls).toContain("tx:where:reports.id");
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
    // Kind AND condition. Recording only the table left the wrong foreign key
    // undetectable: joining reports.id to projects.id passed every test in this
    // file while pairing each report with an unrelated jobsite.
    expect(builderCalls).toContain(
      "tx:leftJoin:users:reports.createdBy=users.id",
    );
    expect(builderCalls).not.toContain(
      "tx:innerJoin:users:reports.createdBy=users.id",
    );
    expect(builderCalls).toContain(
      "tx:innerJoin:projects:reports.projectId=projects.id",
    );
  });

  it("404s an unknown report", async () => {
    queryResults = [[]];
    const res = await request(app).get("/999");
    expect(res.status).toBe(404);
  });
});
