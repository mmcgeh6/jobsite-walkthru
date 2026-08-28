import fs from "fs";
import os from "os";
import path from "path";
import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";

/**
 * THE COMMIT THE PIPELINE NEVER HEARD BACK ABOUT, and the screenshots it used
 * to delete because of it.
 *
 * `report-pipeline.ts` writes a report's frames into `report_<uuid>` BEFORE the
 * transaction that inserts the rows pointing at them, and its catch removes
 * that directory when the save is not known to have landed. The product asks
 * whether the transaction CALLBACK finished rather than which error came back;
 * the reasoning for that, and what the safe branch costs, is stated once at the
 * `save` declaration in that file and is not repeated here.
 *
 * What this file adds is the part a reader cannot get from that argument: the
 * three shapes actually behave differently on a real disk.
 *
 * THE FILESYSTEM HERE IS REAL, which is the point of the file. `DATA_DIR` is
 * pointed at a temp directory before the module is imported, so every assertion
 * below is about a directory that actually exists or actually does not. A
 * mocked `fs` would only prove `rmSync` was called with some string, and that
 * assertion cannot tell a fixed guard from a renamed variable.
 *
 * Tests 2 and 3 are the controls, and they are not optional padding: without a
 * case that REQUIRES the delete, deleting the cleanup outright satisfies test 1
 * and this file reports a guard that is really an absence.
 */

const priorDataDir = process.env.DATA_DIR;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tme-pipeline-"));
process.env.DATA_DIR = dataDir;

const transactionBehaviour = vi.hoisted(() => ({
  /**
   * "commit" resolves.
   * "in-doubt" runs the callback to completion, THEN rejects: a commit whose
   *   acknowledgement was lost.
   * "fails-mid-callback" rejects from a statement INSIDE the callback, the way
   *   a constraint violation or the pipeline's own ownership refusal arrives.
   *   It must genuinely enter the callback and get part-way: a fake that
   *   rejects before invoking it models a failed BEGIN instead, and would let
   *   an assignment moved to the callback's FIRST line pass as correct.
   * "begin-fails" rejects without invoking the callback at all.
   */
  mode: "commit" as
    | "commit"
    | "in-doubt"
    | "fails-mid-callback"
    | "loses-its-job-row"
    | "begin-fails",
  callbackEntered: false,
  callbackFinished: false,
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
  const pgCore = await vi.importActual<typeof import("drizzle-orm/pg-core")>(
    "drizzle-orm/pg-core",
  );
  const reportJobsTable = pgCore.pgTable("report_jobs", {
    id: pgCore.serial("id").primaryKey(),
    status: pgCore.text("status").notNull(),
    attempts: pgCore.integer("attempts").notNull(),
    reportId: pgCore.integer("report_id"),
    updatedAt: pgCore.timestamp("updated_at").notNull(),
  });

  const table = (name: string) => ({ __table: name });
  const nameOf = (arg: unknown): string =>
    arg === reportJobsTable
      ? "report_jobs"
      : ((arg as { __table?: string } | undefined)?.__table ?? "");

  const makeChain = () => {
    const self = {} as Record<string, (...a: unknown[]) => unknown> & {
      then: (r: (v: unknown) => void) => void;
    };
    let lastTable = "";
    for (const m of ["insert", "select", "from", "update"]) {
      self[m] = (...args: unknown[]) => {
        const t = nameOf(args[0]);
        if (t) lastTable = t;
        return self;
      };
    }
    self.set = () => self;
    self.where = () => self;
    self.values = () => self;
    self.returning = () => {
      // Mid-callback failure, raised from the FINDINGS insert specifically: the
      // report row is already inserted by then, so the callback has genuinely
      // done work and is genuinely part-way through, which is what makes this
      // a control over WHERE the state is assigned rather than merely whether.
      if (
        lastTable === "findings" &&
        transactionBehaviour.mode === "fails-mid-callback"
      ) {
        throw new Error("insert failed inside the transaction");
      }
      if (lastTable === "projects") return [{ id: 3, name: "Site" }];
      if (lastTable === "findings") return [{ id: 9, findingOrder: 1 }];
      // No row matched the stamp, which is what the pipeline's own ownership
      // refusal throws on. It is the LAST statement in the callback that can
      // throw, so it is the only fixture that pins the state assignment against
      // being hoisted anywhere above the return.
      if (lastTable === "report_jobs") {
        return transactionBehaviour.mode === "loses-its-job-row"
          ? []
          : [{ id: 55 }];
      }
      return [{ id: 1, projectId: 3, createdAt: new Date("2026-01-01") }];
    };
    self.then = (r: (v: unknown) => void) =>
      r(lastTable === "projects" ? [{ name: "Site" }] : []);
    return self;
  };

  const chain = makeChain();
  return {
    db: {
      insert: (...a: unknown[]) => chain.insert(...a),
      update: (...a: unknown[]) => chain.update(...a),
      select: (...a: unknown[]) => chain.select(...a),
      // Modelled on drizzle's real node-postgres session, which issues BEGIN,
      // awaits the callback, then issues COMMIT, and rethrows whichever of the
      // three failed. `drizzle-commit-ordering.test.ts` pins that shape against
      // the real library, so this fake is a stand-in for something measured
      // rather than for something assumed.
      transaction: async (fn: (t: unknown) => unknown) => {
        if (transactionBehaviour.mode === "begin-fails") {
          throw new Error("Connection terminated unexpectedly");
        }
        transactionBehaviour.callbackEntered = true;
        const result = await fn(chain);
        transactionBehaviour.callbackFinished = true;
        if (transactionBehaviour.mode === "in-doubt") {
          throw new Error("Connection terminated unexpectedly");
        }
        return result;
      },
    },
    reportsTable: table("reports"),
    findingsTable: table("findings"),
    findingFrameCandidatesTable: table("finding_frame_candidates"),
    projectsTable: table("projects"),
    usersTable: table("users"),
    reportJobsTable,
    reportDropboxSyncsTable: table("report_dropbox_syncs"),
    MAX_PERMANENT_SYNC_FAILURES: schema.MAX_PERMANENT_SYNC_FAILURES,
    SYNC_FAILURES_BEFORE_NOT_RECOVERING:
      schema.SYNC_FAILURES_BEFORE_NOT_RECOVERING,
  };
});

const analyzeVideo = vi.hoisted(() => vi.fn());
vi.mock("./gemini", () => ({ analyzeVideo }));

const ensureFreshPdf = vi.hoisted(() => vi.fn(async () => "/tmp/r.pdf"));
vi.mock("./ensure-fresh-pdf", () => ({ ensureFreshPdf }));

vi.mock("./frame-extractor", () => ({
  getVideoDuration: vi.fn(async () => 600),
  getVideoCreationDate: vi.fn(async () => null),
  // Writes a REAL file at the path the pipeline chose. Returning success
  // without writing would leave every assertion below true of an empty
  // directory, so "the pictures survived" would pass with no pictures.
  extractFrame: vi.fn(
    async (
      _video: string,
      _timestamp: string,
      screenshotPath: string,
    ): Promise<{ success: boolean }> => {
      fs.writeFileSync(screenshotPath, "jpeg-bytes");
      return { success: true };
    },
  ),
}));
vi.mock("./frame-strip", () => ({
  stripDirName: (n: number) => `strip_${n}`,
  extractStrip: vi.fn(async () => ({ success: true, frames: [] })),
}));
vi.mock("./report-document", () => ({
  loadReportDocument: vi.fn(async () => null),
}));
const logger = vi.hoisted(() => ({
  warn: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));
vi.mock("./logger", () => ({ logger }));

/**
 * The in-doubt warning, matched on the fact it states rather than its wording.
 *
 * Asserted because the filesystem CANNOT separate the last two states: a report
 * that committed and a report whose commit is unknown both keep their
 * directory, so dropping the `committed` assignment leaves every directory
 * assertion in this file green while every successful generation that later
 * fails starts logging that its save may not have landed. The log is the only
 * place those two differ, so it is where that difference is pinned.
 */
function inDoubtWarnings(): unknown[] {
  return logger.warn.mock.calls.filter(
    (call) =>
      typeof call[1] === "string" &&
      call[1].includes("lost its acknowledgement"),
  );
}

const { runReportPipeline } = await import("./report-pipeline");
const { SCREENSHOTS_DIR } = await import("./storage-paths");

const input = {
  videoPath: "/tmp/v.mov",
  mimeType: "video/mov",
  originalFilename: "walk.mov",
  projectId: 3,
  newProjectName: null,
  createdBy: 1,
};

/**
 * The directories the pipeline created during one run.
 *
 * Found by DIFFING the screenshots tree rather than by reading a name off a
 * mock, because the name is a uuid the pipeline picks privately and asserting
 * on a directory the test named would prove nothing about the one the product
 * used.
 */
function reportDirsCreatedBy(before: string[]): string[] {
  return fs
    .readdirSync(SCREENSHOTS_DIR)
    .filter((d) => d.startsWith("report_") && !before.includes(d));
}

function snapshot(): string[] {
  return fs.existsSync(SCREENSHOTS_DIR) ? fs.readdirSync(SCREENSHOTS_DIR) : [];
}

beforeEach(() => {
  vi.clearAllMocks();
  transactionBehaviour.mode = "commit";
  transactionBehaviour.callbackEntered = false;
  transactionBehaviour.callbackFinished = false;
  ensureFreshPdf.mockResolvedValue("/tmp/r.pdf");
  analyzeVideo.mockResolvedValue({
    summary: "s",
    overall_status: "NOT READY",
    walkthrough_date: null,
    findings: [
      {
        id: 1,
        timestamp: "00:00:10",
        title: "t",
        location: "l",
        description: "d",
        status: "NOT READY",
        trade: null,
      },
    ],
    action_items_for_gc: [],
  });
});

afterAll(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
  // Restored, not just deleted, and the pairing is the point: `process.env` is
  // process-global and vitest reuses a worker across files, so leaving this set
  // points every later file in that worker at a directory that no longer
  // exists. `storage-paths.ts` recreates the tree on import, so the damage is
  // silent rather than red. Same shape as `routes/auth.test.ts`.
  if (priorDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = priorDataDir;
});

describe("runReportPipeline, when the save's outcome is unknown", () => {
  it("keeps the report's pictures, because the rows may point at them", async () => {
    const before = snapshot();
    transactionBehaviour.mode = "in-doubt";

    await expect(runReportPipeline(input)).rejects.toThrow(
      "Connection terminated unexpectedly",
    );

    // The callback finished, so a COMMIT was issued. That is what makes this
    // case different from the one below, and asserting it here stops a future
    // fake that rejects too early from turning this into a duplicate of test 2.
    expect(transactionBehaviour.callbackFinished).toBe(true);

    const created = reportDirsCreatedBy(before);
    expect(created).toHaveLength(1);
    const dir = path.join(SCREENSHOTS_DIR, created[0]);
    expect(fs.existsSync(dir)).toBe(true);

    // AC 4: the report a PM opens shows its pictures. The bytes, not just the
    // directory: an empty surviving directory renders exactly as blank as a
    // deleted one.
    expect(fs.readFileSync(path.join(dir, "frame_1.jpg"), "utf8")).toBe(
      "jpeg-bytes",
    );

    expect(inDoubtWarnings()).toHaveLength(1);
  });

  it("still removes them when a statement inside the save failed", async () => {
    const before = snapshot();
    transactionBehaviour.mode = "fails-mid-callback";

    await expect(runReportPipeline(input)).rejects.toThrow(
      "insert failed inside the transaction",
    );

    // Entered but did not finish, which is the whole distinction. Both are
    // asserted: without the first, a fake that never ran the callback would
    // satisfy this test, and an assignment moved to the callback's opening
    // line would then read as correct while every ordinary insert failure
    // stopped deleting.
    expect(transactionBehaviour.callbackEntered).toBe(true);
    expect(transactionBehaviour.callbackFinished).toBe(false);
    expect(reportDirsCreatedBy(before)).toHaveLength(0);
  });

  it("still removes them when the save could not even be opened", async () => {
    const before = snapshot();
    transactionBehaviour.mode = "begin-fails";

    await expect(runReportPipeline(input)).rejects.toThrow(
      "Connection terminated unexpectedly",
    );

    expect(transactionBehaviour.callbackEntered).toBe(false);
    expect(reportDirsCreatedBy(before)).toHaveLength(0);
  });

  it("makes no directory at all when it fails before extraction, and does not report a cleanup failure", async () => {
    const before = snapshot();
    analyzeVideo.mockRejectedValue(new Error("gemini said no"));

    await expect(runReportPipeline(input)).rejects.toThrow("gemini said no");

    // The directory count alone would be VACUOUS here: this failure happens
    // before the pipeline creates the directory, so the count can never be
    // non-zero and the assertion passes with the entire cleanup deleted.
    expect(reportDirsCreatedBy(before)).toHaveLength(0);

    // This is the part that can fail. The cleanup still RUNS on this path, over
    // a path that was never created, so it is the case that proves the removal
    // tolerates an absent target. Drop `force` from the rmSync and this goes
    // red with an ENOENT swallowed into a warning on every pre-extraction
    // failure the product has.
    expect(
      logger.warn.mock.calls.filter(
        (call) =>
          typeof call[1] === "string" &&
          call[1].includes("could not remove screenshot directory"),
      ),
    ).toHaveLength(0);
  });

  it("still removes them when the run loses its job row on the last statement", async () => {
    const before = snapshot();
    transactionBehaviour.mode = "loses-its-job-row";

    await expect(
      runReportPipeline({ ...input, jobId: 55, jobAttempts: 2 }),
    ).rejects.toThrow("no longer owns its job row");

    // The refusal the pipeline raises itself, from the LAST thing the callback
    // does. drizzle rolls the whole transaction back, so nothing committed and
    // the pictures must go. Without this case the state assignment can be
    // hoisted to anywhere above the job stamp and the whole suite stays green,
    // while this path starts keeping a directory and telling an operator the
    // save may have committed when it provably did not.
    expect(transactionBehaviour.callbackEntered).toBe(true);
    expect(transactionBehaviour.callbackFinished).toBe(false);
    expect(reportDirsCreatedBy(before)).toHaveLength(0);
    expect(inDoubtWarnings()).toHaveLength(0);
  });

  it("keeps them when the save landed and a later step failed", async () => {
    const before = snapshot();
    ensureFreshPdf.mockRejectedValue(new Error("pdf render failed"));

    await expect(runReportPipeline(input)).rejects.toThrow("pdf render failed");

    const created = reportDirsCreatedBy(before);
    expect(created).toHaveLength(1);
    expect(
      fs.existsSync(path.join(SCREENSHOTS_DIR, created[0], "frame_1.jpg")),
    ).toBe(true);

    // The save DID land, so nothing may say its outcome was unknown. This is
    // the assertion the directory checks cannot make: both states keep the
    // directory, and only this separates them.
    expect(inDoubtWarnings()).toHaveLength(0);
  });
});
