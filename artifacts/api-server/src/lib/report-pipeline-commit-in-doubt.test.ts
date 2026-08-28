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
 * that whole directory when the save is not known to have landed. The flag it
 * reads used to be a boolean set only once the transaction RESOLVED, so the
 * window was exactly the commit: a save that lands and loses its
 * acknowledgement (a reset connection, a failover, a timeout on the round trip)
 * rejected, and the catch recursively deleted the directory the just-committed
 * findings point at. The PM opens a real report with every picture gone, and a
 * screenshot cannot be regenerated once the runner has deleted the walkthrough.
 *
 * The distinction the product now draws is NOT which error came back. That is
 * the trap: a pg code proves the server spoke, a connection error proves
 * nothing, the pipeline's own deliberate throw inside the callback rolls back
 * carrying no code at all, and drizzle wraps driver errors so a code lives on
 * `.cause`. It asks the one question the code can answer exactly instead, which
 * is whether the callback FINISHED. If it did not, no COMMIT was ever issued
 * and nothing landed. If it did, the commit is the only thing left and its
 * outcome is unknown.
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

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tme-pipeline-"));
process.env.DATA_DIR = dataDir;

const transactionBehaviour = vi.hoisted(() => ({
  /** "commit" resolves. "in-doubt" runs the callback, then rejects, which is a
   *  commit whose acknowledgement was lost. "callback-throws" rejects from
   *  inside, before any COMMIT could have been issued. */
  mode: "commit" as "commit" | "in-doubt" | "callback-throws",
  callbackFinished: false,
}));

vi.mock("@workspace/db", async () => {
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
      if (lastTable === "projects") return [{ id: 3, name: "Site" }];
      if (lastTable === "findings") return [{ id: 9, findingOrder: 1 }];
      if (lastTable === "report_jobs") return [{ id: 55 }];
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
      transaction: async (fn: (t: unknown) => unknown) => {
        if (transactionBehaviour.mode === "callback-throws") {
          // Thrown from inside the callback, the way a constraint violation or
          // the pipeline's own ownership refusal arrives. drizzle rolls back and
          // rethrows, so the caller sees a rejection here too: the ONLY thing
          // separating this from the case above is how far the callback got.
          await Promise.resolve();
          throw new Error("insert failed inside the transaction");
        }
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
    MAX_PERMANENT_SYNC_FAILURES: 5,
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

  it("still removes them when the save provably did not land", async () => {
    const before = snapshot();
    transactionBehaviour.mode = "callback-throws";

    await expect(runReportPipeline(input)).rejects.toThrow(
      "insert failed inside the transaction",
    );

    expect(transactionBehaviour.callbackFinished).toBe(false);
    expect(reportDirsCreatedBy(before)).toHaveLength(0);
  });

  it("still removes them when the failure is before the save is even attempted", async () => {
    const before = snapshot();
    analyzeVideo.mockRejectedValue(new Error("gemini said no"));

    await expect(runReportPipeline(input)).rejects.toThrow("gemini said no");

    expect(reportDirsCreatedBy(before)).toHaveLength(0);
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
