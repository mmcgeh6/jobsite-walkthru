import {
  describe,
  it,
  expect,
  vi,
  beforeAll,
  beforeEach,
  afterAll,
} from "vitest";
import { getVideoCreationDate } from "../lib/frame-extractor";
import { analyzeVideo } from "../lib/gemini";
import fs from "fs";
import os from "os";
import path from "path";
import type { runReportPipeline as RunReportPipeline } from "../lib/report-pipeline";

// The point of this file: prove the pipeline extracts frames ONE AT A TIME.
//
// Production measurement on the Standard plan says a single ffmpeg already
// saturates the CPU quota — four frames took 5866ms sequentially and 6973ms in
// parallel, so concurrency makes it 19% slower. The pipeline therefore awaits
// each extraction in a for-of loop rather than mapping to promises. That is easy
// to undo by accident: turning the loop back into `.map()` + `Promise.all` looks
// like a speedup and still produces a correct report, so nothing else in the
// suite would notice. This test does.
//
// It lives in its own file because reports.test.ts mocks analyzeVideo to throw,
// and vi.mock is hoisted per-file — the two success/failure setups cannot share
// one module registry.

const FINDING_COUNT = 4;

// Records how many extractions are in flight at once. If the pipeline ever awaits
// them together, peak climbs above 1 and the assertion below fails.
let inFlight = 0;
let peakInFlight = 0;
const extractionOrder: string[] = [];

vi.mock("../lib/gemini", () => ({
  analyzeVideo: vi.fn(async () => ({
    walkthrough_date: null,
    summary: "summary",
    overall_status: "NOT READY",
    findings: Array.from({ length: FINDING_COUNT }, (_, i) => ({
      id: i + 1,
      timestamp: `00:0${i}:10`,
      title: `finding ${i + 1}`,
      location: "kitchen",
      description: "description",
      status: "NOT READY",
      trade: null,
    })),
    action_items_for_gc: ["do the thing"],
  })),
}));

// MOCKED WHOLE, because the strip is a separate concern from what this file
// tests and its own suites cover it. Without this the pipeline's strip block
// throws on its first line here and the pipeline's catch swallows it, so the
// block executes and produces nothing on every run of every test in this file
// while looking exercised. Found by review: `frame-strip.ts` imports six
// symbols from `frame-extractor`, and the mock below defines three.
vi.mock("../lib/frame-strip", () => ({
  extractStrip: vi.fn(async () => ({ success: true, frames: [] })),
  stripDirName: (n: number) => `strip_${n}`,
}));

vi.mock("../lib/frame-extractor", () => ({
  getVideoDuration: vi.fn(async () => 600),
  // null = "the file carried no on-site date", the pre-card behaviour.
  getVideoCreationDate: vi.fn(async () => null),
  extractFrame: vi.fn(
    async (_video: string, timestamp: string, outputPath: string) => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      extractionOrder.push(timestamp);
      // Write a real byte so the report's screenshot directory is genuinely
      // populated. The orphan-cleanup test below asserts on that directory
      // disappearing, which would pass vacuously if nothing was ever written.
      fs.writeFileSync(outputPath, "x");
      // Yield to the event loop so a parallel caller would overlap here. Without
      // a real await the mock would resolve synchronously and even Promise.all
      // would show a peak of 1, making the test pass for the wrong reason.
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return { success: true };
    },
  ),
}));

vi.mock("../lib/pdf-generator", () => ({ generatePdf: vi.fn(async () => {}) }));

// The pipeline reads the committed report back out of the database to build the
// PDF's input (report-document.ts). Stubbed for the same reason generatePdf
// above is: this file is about the order frames are extracted in, and the db
// mock below deliberately implements only the writes that ordering depends on.
// Without this the pipeline dies on a missing db.select before it reaches
// anything these tests assert.
// The pipeline no longer renders inline; it calls ensureFreshPdf, which is the
// single renderer in the codebase (temp file, rename, concurrency limit).
// Stubbed here for the same reason generatePdf is: this file is about the order frames are extracted in,
// not what the PDF contains.
vi.mock("../lib/ensure-fresh-pdf", () => ({
  ensureFreshPdf: vi.fn(async () => "/tmp/report.pdf"),
}));

vi.mock("../lib/report-document", () => ({
  loadReportDocument: vi.fn(async () => ({
    reportId: 1,
    projectName: "Test Site",
    walkthroughDate: null,
    summary: "summary",
    overallStatus: "NOT READY",
    actionItemsForGc: [],
    findings: [],
    revision: 1,
    updatedAt: new Date("2026-01-01T00:00:00Z"),
  })),
}));

// Flipped by the orphan-directory test to make the transaction blow up after
// the frames are already on disk. Module-level because vi.mock is hoisted and
// the factory runs once.
let failTransaction = false;

// Every object handed to .values(), in order. The report row is the one this
// file's on-site-date test reads: the mock chain returns itself from every
// method, so without recording here the values the pipeline persists are
// invisible and a test can only assert that the pipeline did not throw.
const insertedValues = vi.hoisted(() => [] as unknown[]);

vi.mock("@workspace/db", async () => {
  // The two constants below come from the REAL schema rather than a copy.
  // `@workspace/db` itself throws without a database and opens a pool, which
  // is why this factory exists; its `./schema` subpath does neither, so the
  // values can be imported instead of retyped. A literal here cannot be
  // checked by anything: nothing typechecks a mock factory, and a stale copy
  // does not crash, it just makes every test in this file agree with itself
  // about a threshold the product no longer uses.
  const schema = await import("@workspace/db/schema");
  const chain: Record<string, unknown> = {};
  const c = chain as { [k: string]: (...args: unknown[]) => unknown };
  for (const m of ["insert", "set", "where", "update", "select", "from"]) {
    c[m] = () => c;
  }
  c.values = (v: unknown) => {
    insertedValues.push(v);
    return c;
  };
  // Two insert shapes reach .returning(): the project created for the request's
  // new_project_name, then the report. createdAt is real, because the response
  // mapper calls .toISOString() on it.
  let returningCall = 0;
  c.returning = () =>
    returningCall++ === 0
      ? [{ id: 3, name: "Test Site" }]
      : [
          {
            id: 1,
            projectId: 3,
            createdAt: new Date("2026-01-01T00:00:00Z"),
          },
        ];
  return {
    db: {
      insert: () => c,
      update: () => c,
      transaction: async (fn: (tx: unknown) => unknown) => {
        // Reset per transaction so the project insert is always the first
        // .returning() of a request, however many requests this file makes.
        returningCall = 0;
        if (failTransaction) throw new Error("database is unreachable");
        return fn(c);
      },
    },
    reportsTable: {},
    findingsTable: {},
    usersTable: {},
    projectsTable: {},
    reportDropboxSyncsTable: {},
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
  };
});

let runReportPipeline: typeof RunReportPipeline;
let tempDataDir: string;
const priorDataDir = process.env.DATA_DIR;

beforeAll(async () => {
  tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "extraction-test-"));
  // Set BEFORE the import: storage-paths.ts reads DATA_DIR at module scope and
  // creates the directories there, so importing first would point the pipeline
  // at the real data directory.
  process.env.DATA_DIR = tempDataDir;
  runReportPipeline = (await import("../lib/report-pipeline"))
    .runReportPipeline;
});

afterAll(() => {
  fs.rmSync(tempDataDir, { recursive: true, force: true });
  if (priorDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = priorDataDir;
});

// These assertions used to drive POST /generate. The pipeline moved out of the
// route when generation went async (86bb0vkhw), so they now call it directly.
// What they assert is unchanged: the route never did this work itself, it just
// happened to be where the work was reached from.
const runPipeline = (projectName: string) =>
  runReportPipeline({
    videoPath: path.join(tempDataDir, "walk.mov"),
    mimeType: "video/quicktime",
    originalFilename: "walk.mov",
    projectId: null,
    newProjectName: projectName,
    createdBy: null,
  });

describe("the report pipeline — frame extraction concurrency", () => {
  it("extracts frames one at a time, in finding order", async () => {
    await runPipeline("Test Site");

    expect(extractionOrder).toHaveLength(FINDING_COUNT);

    // The assertion this file exists for.
    expect(peakInFlight).toBe(1);

    // Order matters too: findingOrder is idx + 1 and the screenshot filename is
    // frame_${idx + 1}.jpg, so extracting out of order would pair a finding
    // with another finding's frame.
    expect(extractionOrder).toEqual([
      "00:00:10",
      "00:01:10",
      "00:02:10",
      "00:03:10",
    ]);
  });
});

// Each report gets its own report_<uuid> directory, created before extraction
// runs. If the database write then fails there is no report row and no findings
// pointing at those files, so nothing will ever serve them and nothing will ever
// clean them up — one abandoned directory per failed run, accumulating on a
// 10GB mounted disk until it fills. Raised by review on PR #27.
describe("the report pipeline — screenshot directory on failure", () => {
  const screenshotsRoot = () =>
    path.join(tempDataDir, "uploads", "screenshots");
  const reportDirs = () =>
    fs
      .readdirSync(screenshotsRoot())
      .filter((entry) => entry.startsWith("report_"));

  it("removes the report's screenshot directory when the transaction fails", async () => {
    // The successful test above left its own directory behind, which is correct
    // — a committed report's findings reference those files. Count from here.
    const before = reportDirs().length;

    failTransaction = true;
    try {
      await expect(runPipeline("Doomed Site")).rejects.toThrow();
      // Frames were written before the failure, so this is not vacuous.
      expect(extractionOrder.length).toBeGreaterThan(FINDING_COUNT);
      // ...and yet no new directory survives.
      expect(reportDirs()).toHaveLength(before);
    } finally {
      failTransaction = false;
    }
  });
});

// Card 86bb8wxjp. The headline acceptance criterion is that the video file's
// date beats the date the PM narrated, and until this test it was asserted
// only as a pure function. The single call site that makes it real was
// unasserted: replacing `filmedOn` with `null` in report-pipeline.ts left all
// 673 api-server tests passing, so the feature could be fully disconnected and
// CI could not tell. Every route suite that DRIVES THE PIPELINE stubs
// getVideoCreationDate to null (seven of the eleven route suites mock
// frame-extractor at all), which preserves the pre-card behaviour and covers
// none of the new path. Found by the testing specialist, by disconnection.
describe("the on-site date the pipeline persists", () => {
  // findLast, NOT find. `insertedValues` is a file-global that every describe
  // in this file pushes into, and the reset below only runs for this one, so
  // `.find()` returned the FIRST report row recorded in the whole file. That
  // made "falls back to nothing" pass on an earlier describe's row rather than
  // on its own pipeline run: measured by deleting the reset line, which reds
  // the other two tests here and leaves that one GREEN. A test written to close
  // a hollow-test finding was itself hollow. Found by red team.
  // Written as a reverse loop rather than `findLast`, which is ES2023 and
  // above this package's `lib`. Bumping that workspace-wide to save three
  // lines in a test is the wrong trade; the same trap bit `isWellFormed` on
  // the previous card.
  const persistedReport = ():
    | { walkthroughDate: string | null }
    | undefined => {
    for (let i = insertedValues.length - 1; i >= 0; i -= 1) {
      const v = insertedValues[i];
      if (typeof v === "object" && v !== null && "walkthroughDate" in v) {
        return v as { walkthroughDate: string | null };
      }
    }
    return undefined;
  };

  /** This file's shared Gemini result, so an override changes only the date. */
  const narratedBase = () =>
    analyzeVideo({
      videoPath: "unused",
      mimeType: "video/mp4",
      displayName: "unused",
    });

  beforeEach(() => {
    insertedValues.length = 0;
    vi.mocked(getVideoCreationDate).mockResolvedValue(null);
  });

  it("prefers the video file's day over the narrated one", async () => {
    // Both sources present and DIFFERENT, which is what makes this a
    // precedence test. This file's shared Gemini mock narrates null, so
    // without overriding it the assertion only proved the file's date
    // persists, not that it wins.
    //
    // The formatted display form is what gets stored, because the column is
    // free text printed verbatim onto the PDF.
    vi.mocked(analyzeVideo).mockResolvedValueOnce({
      ...(await narratedBase()),
      walkthrough_date: "July 25, 2026",
    });
    vi.mocked(getVideoCreationDate).mockResolvedValue("2026-07-30");

    await runReportPipeline({
      videoPath: path.join(tempDataDir, "video.mp4"),
      mimeType: "video/mp4",
      originalFilename: "walkthrough.mp4",
      projectId: null,
      newProjectName: "Test Site",
      createdBy: null,
    });

    expect(persistedReport()?.walkthroughDate).toBe("July 30, 2026");
    // The loser is named, so a swap of the two arguments fails here rather
    // than passing on a coincidence.
    expect(persistedReport()?.walkthroughDate).not.toBe("July 25, 2026");
  });

  it("uses the narrated date when the file carries none", async () => {
    vi.mocked(analyzeVideo).mockResolvedValueOnce({
      ...(await narratedBase()),
      walkthrough_date: "July 25, 2026",
    });
    vi.mocked(getVideoCreationDate).mockResolvedValue(null);

    await runReportPipeline({
      videoPath: path.join(tempDataDir, "video.mp4"),
      mimeType: "video/mp4",
      originalFilename: "walkthrough.mp4",
      projectId: null,
      newProjectName: "Test Site",
      createdBy: null,
    });

    expect(persistedReport()?.walkthroughDate).toBe("July 25, 2026");
  });

  it("falls back to nothing when the file carries no date", async () => {
    // The pre-card behaviour, preserved. This file's Gemini mock narrates
    // null, so null is the honest answer. NEVER the upload date.
    vi.mocked(getVideoCreationDate).mockResolvedValue(null);

    await runReportPipeline({
      videoPath: path.join(tempDataDir, "video.mp4"),
      mimeType: "video/mp4",
      originalFilename: "walkthrough.mp4",
      projectId: null,
      newProjectName: "Test Site",
      createdBy: null,
    });

    expect(persistedReport()?.walkthroughDate).toBeNull();
  });

  it("probes the video OUTSIDE the transaction", async () => {
    // The transaction opens only after Gemini and ffmpeg are done and lasts
    // milliseconds; that short window is the whole orphan argument in
    // report-pipeline.ts. Awaiting a 15-second-timeout subprocess while
    // holding its row locks would throw that away. Asserted by ordering: the
    // probe must have resolved before anything was inserted.
    let probedBeforeInsert = false;
    vi.mocked(getVideoCreationDate).mockImplementation(async () => {
      probedBeforeInsert = insertedValues.length === 0;
      return "2026-07-30";
    });

    await runReportPipeline({
      videoPath: path.join(tempDataDir, "video.mp4"),
      mimeType: "video/mp4",
      originalFilename: "walkthrough.mp4",
      projectId: null,
      newProjectName: "Test Site",
      createdBy: null,
    });

    expect(probedBeforeInsert).toBe(true);
  });
});
