import { describe, it, expect, vi, beforeEach } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";

/**
 * THE PIPELINE'S STAMP OF `report_id` ONTO THE JOB ROW, which is the runner's
 * fifth writer of that row and was the last one matching on the id alone.
 *
 * The other four live in `job-runner.ts` behind `ownedByThisRun`, and that
 * function's own doc block claimed "one predicate for every writer" while this
 * one was outside it. The overclaim is how it went unnoticed, and review found
 * it rather than a failure did. The sequence:
 *
 *   A run's heartbeat lapses while its pipeline is still going. The watchdog
 *   requeues the row. The pipeline then commits and stamps `report_id` onto
 *   the now-QUEUED row, because the stamp names only the id. The claim gate
 *   filters on status alone, so the job is claimed again and the WHOLE
 *   pipeline re-runs over the same video: a second Gemini bill, a second
 *   report, and the first orphaned with nothing pointing at it.
 *
 * The stamp is inside the report's transaction, so nothing in `job-runner.ts`
 * can guard it and nothing in that file's own tests can see it. This file is
 * the only thing that does.
 */

const dbCalls = vi.hoisted(
  () => [] as Array<{ table: string; values: unknown; where: unknown }>,
);
const jobStampMatches = vi.hoisted(() => ({ rows: [] as unknown[] }));

vi.mock("@workspace/db", async () => {
  // The two constants below come from the REAL schema rather than a copy.
  // `@workspace/db` itself throws without a database and opens a pool, which
  // is why this factory exists; its `./schema` subpath does neither, so the
  // values can be imported instead of retyped. A literal here cannot be
  // checked by anything: nothing typechecks a mock factory, and a stale copy
  // does not crash, it just makes every test in this file agree with itself
  // about a threshold the product no longer uses.
  const schema = await import("@workspace/db/schema");
  const pgCore = await vi.importActual<typeof import("drizzle-orm/pg-core")>(
    "drizzle-orm/pg-core",
  );
  // The REAL table objects, not stand-ins with a `__table` marker. The
  // assertion below renders this statement's condition through drizzle's own
  // dialect, and a stand-in renders as nothing: the test would pass on any
  // condition at all, which is the exact hole it exists to close.
  const reportJobsTable = pgCore.pgTable("report_jobs", {
    id: pgCore.serial("id").primaryKey(),
    status: pgCore.text("status").notNull(),
    attempts: pgCore.integer("attempts").notNull(),
    reportId: pgCore.integer("report_id"),
    updatedAt: pgCore.timestamp("updated_at").notNull(),
  });

  const table = (name: string) => ({ __table: name });
  const reportsTable = table("reports");
  const findingsTable = table("findings");
  const projectsTable = table("projects");

  // Identity, not a name read off the object. A real drizzle table keeps its
  // name behind a Symbol, so the `_.name` reading a stand-in supports comes
  // back undefined and every statement lands in the same unnamed bucket: the
  // first version of this file recorded nothing and reported the stamp as
  // absent rather than as wrong.
  const nameOf = (arg: unknown): string =>
    arg === reportJobsTable
      ? "report_jobs"
      : ((arg as { __table?: string } | undefined)?.__table ?? "");

  const makeChain = () => {
    const c: Record<string, unknown> = {};
    const self = c as {
      [k: string]: (...a: unknown[]) => unknown;
      then: (r: (v: unknown) => void) => void;
    };
    let lastTable = "";
    let pending: { table: string; values: unknown; where: unknown } | null =
      null;
    for (const m of ["insert", "select", "from"]) {
      self[m] = (...args: unknown[]) => {
        const t = nameOf(args[0]);
        if (t) lastTable = t;
        return self;
      };
    }
    self.update = (...args: unknown[]) => {
      const t = nameOf(args[0]);
      if (t) lastTable = t;
      pending = { table: lastTable, values: null, where: null };
      dbCalls.push(pending);
      return self;
    };
    self.set = (v: unknown) => {
      if (pending) pending.values = v;
      return self;
    };
    self.where = (cond: unknown) => {
      if (pending) {
        pending.where = cond;
        pending = null;
      }
      return self;
    };
    self.values = () => self;
    self.returning = () => {
      if (lastTable === "projects") return [{ id: 3, name: "Site" }];
      if (lastTable === "findings") return [];
      if (lastTable === "report_jobs") return jobStampMatches.rows;
      return [{ id: 1, projectId: 3, createdAt: new Date("2026-01-01") }];
    };
    self.then = (r: (v: unknown) => void) =>
      r(lastTable === "projects" ? [{ name: "Site" }] : []);
    return self;
  };

  const db = makeChain();
  const tx = makeChain();
  return {
    db: {
      insert: (...a: unknown[]) => db.insert(...a),
      update: (...a: unknown[]) => db.update(...a),
      select: (...a: unknown[]) => db.select(...a),
      transaction: async (fn: (t: unknown) => unknown) => fn(tx),
    },
    reportsTable,
    findingsTable,
    findingFrameCandidatesTable: table("finding_frame_candidates"),
    projectsTable,
    usersTable: table("users"),
    reportJobsTable,
    reportDropboxSyncsTable: table("report_dropbox_syncs"),
    MAX_PERMANENT_SYNC_FAILURES: schema.MAX_PERMANENT_SYNC_FAILURES,
    SYNC_FAILURES_BEFORE_NOT_RECOVERING:
      schema.SYNC_FAILURES_BEFORE_NOT_RECOVERING,
  };
});

vi.mock("./gemini", () => ({
  analyzeVideo: vi.fn(async () => ({
    summary: "s",
    overall_status: "NOT READY",
    walkthrough_date: null,
    findings: [],
    action_items_for_gc: [],
  })),
}));
vi.mock("./frame-extractor", () => ({
  getVideoDuration: vi.fn(async () => 600),
  getVideoCreationDate: vi.fn(async () => null),
  extractFrame: vi.fn(async () => ({ success: true })),
}));
vi.mock("./frame-strip", () => ({
  stripDirName: (n: number) => `strip_${n}`,
  extractStrip: vi.fn(async () => ({ success: true, frames: [] })),
}));
vi.mock("./ensure-fresh-pdf", () => ({
  ensureFreshPdf: vi.fn(async () => "/tmp/r.pdf"),
}));
vi.mock("./report-document", () => ({
  loadReportDocument: vi.fn(async () => ({
    reportId: 1,
    projectName: "Site",
    walkthroughDate: null,
    summary: "s",
    overallStatus: "NOT READY",
    actionItemsForGc: [],
    findings: [],
    revision: 1,
    updatedAt: new Date("2026-01-01"),
  })),
}));
vi.mock("./logger", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const { runReportPipeline } = await import("./report-pipeline");
const { analyzeVideo } = await import("./gemini");

const input = {
  videoPath: "/tmp/v.mov",
  mimeType: "video/mov",
  originalFilename: "walk.mov",
  projectId: 3,
  newProjectName: null,
  createdBy: 1,
};

beforeEach(() => {
  dbCalls.length = 0;
  jobStampMatches.rows = [{ id: 55 }];
});

describe("what the pipeline hands the analysis", () => {
  it("passes the ORIGINAL filename and label through, not the stored path", async () => {
    // Since the upload gates accept a walkthrough whose phone attached no type
    // label, the filename decides the MIME type declared to Gemini. This hop
    // was asserted by nothing: measured, replacing `input.originalFilename`
    // with `input.videoPath` here, or `input.mimeType` with a literal, left the
    // ENTIRE api-server suite green, including the resolver's own tests and the
    // SDK assertion in gemini.test.ts. Those cannot see this call, because they
    // invoke analyzeVideo directly.
    await runReportPipeline({ ...input, jobId: 55, jobAttempts: 2 });

    expect(analyzeVideo).toHaveBeenCalledWith(
      expect.objectContaining({
        displayName: "walk.mov",
        mimeType: "video/mov",
        videoPath: "/tmp/v.mov",
      }),
    );
    // Named separately because the two fixture values both end in .mov: this is
    // the assertion that fails if the path is passed as the display name.
    const call = vi.mocked(analyzeVideo).mock.calls.at(-1)?.[0];
    expect(call?.displayName).not.toBe(call?.videoPath);
  });
});

function stamp() {
  return dbCalls.find((c) => c.table === "report_jobs");
}

describe("stamping the report id onto the job row", () => {
  it("addresses the run that claimed the job, not merely the job", async () => {
    await runReportPipeline({ ...input, jobId: 55, jobAttempts: 2 });

    const s = stamp();
    expect(s).toBeDefined();
    expect(s!.values).toMatchObject({ reportId: 1 });

    const { sql: text, params } = new PgDialect().sqlToQuery(s!.where as never);
    // The whole condition, not a fragment. This is the same triple the four
    // writers in `job-runner.ts` use; spelled here rather than imported
    // because the pipeline cannot import the runner without a cycle, which is
    // precisely why this writer was missed.
    expect(text).toBe(
      '("report_jobs"."id" = $1 and "report_jobs"."status" = $2' +
        ' and "report_jobs"."attempts" = $3)',
    );
    expect(params).toEqual([55, "running", 2]);
  });

  it("throws, rather than returning, when the stamp lands on nobody", async () => {
    jobStampMatches.rows = [];

    // THROW, not return. Returning from inside a drizzle transaction COMMITS
    // it, so a quiet exit would leave the report and its findings committed
    // with no job pointing at them: an orphan the PM can never reach and
    // nothing will ever clean up. Throwing rolls the whole thing back, which
    // is the right outcome for a run that has lost its row, and the runner's
    // finalise catch then keeps the video for the next attempt.
    await expect(
      runReportPipeline({ ...input, jobId: 55, jobAttempts: 2 }),
    ).rejects.toThrow(/no longer owns its job row/);
  });

  it("still stamps when no run token is supplied, so a direct call works", async () => {
    // `jobId` has always been optional so the pipeline can be driven without a
    // job. The token is optional for the same reason, and its absence must
    // not silently disable the stamp.
    await runReportPipeline({ ...input, jobId: 55 });

    const { params } = new PgDialect().sqlToQuery(stamp()!.where as never);
    expect(params).toEqual([55]);
  });
});
