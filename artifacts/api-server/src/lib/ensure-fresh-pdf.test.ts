import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { PDF_LAYOUT_VERSION } from "./pdf-layout-version";

// What this file protects: the decision to rebuild a PDF on download rather
// than on edit, and the three things that decision made load-bearing.
//
//  - Freshness. Four independent conditions decide it and none implies
//    another. Getting any of them wrong hands a general contractor a document
//    that disagrees with the app, with nothing raised anywhere. The fourth,
//    the renderer's own version, was missing until card 86bbat1q6 and its
//    absence had shipped four times.
//  - Atomicity. pdfkit streams over seconds. Rendering onto the live path means
//    a download during that window gets however many bytes have landed.
//  - The stale fallback. Before this feature the download route served whatever
//    was on disk and never failed for content reasons; turning a render problem
//    into a 404 would be a real availability regression for a client
//    deliverable.
//
// The database is faked as a tiny mutable store rather than a queue of canned
// results, deliberately: this module is ABOUT state transitions, and a
// positional queue cannot express "another request finished the render while
// this one was waiting", which is the case the double-check inside the lock
// exists for.

const realTempDir = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-pdf-"));

// DATA_DIR is a SYMLINK to the real directory, for the whole file, copied
// deliberately from report-artifacts.test.ts rather than invented here.
//
// On Render DATA_DIR is a mounted disk. A containment guard that compares a
// REALPATHED parent against an UNRESOLVED root refuses every legitimate file
// there, which is a 404 on every download and every Dropbox delivery, and it is
// invisible against a bare mkdtemp because Linux /tmp has no link in it.
// Measured: with the root reached through a link, the real parent and the
// lexical root are different strings and a naive comparison refuses a file that
// is perfectly fine. Routing the root through a link means every test in this
// file exercises that shape, so the defect goes red as a whole rather than in
// one test somebody could delete.
const tempDir = path.join(
  path.dirname(realTempDir),
  `${path.basename(realTempDir)}-link`,
);
fs.symlinkSync(realTempDir, tempDir, "dir");
process.env.DATA_DIR = tempDir;

interface Store {
  pdfPath: string | null;
  pdfRevision: number | null;
  pdfLayoutVersion: string | null;
  // Mirrors the column added by 0013. Present here rather than left optional
  // because a fixture that omits it would be describing a row shape the
  // database cannot produce, and typecheck is what says so.
  pdfProjectName: string | null;
  revision: number;
  projectName: string;
}

let store: Store | null = null;
const updates: Array<Partial<Store> & Record<string, unknown>> = [];

vi.mock("@workspace/db", () => {
  const chain: Record<string, unknown> = {};
  const c = chain as {
    [k: string]: (...args: unknown[]) => unknown;
    then: (resolve: (v: unknown) => void) => void;
  };
  for (const m of ["select", "from", "innerJoin", "where", "update"]) {
    c[m] = () => c;
  }
  c.set = (values: unknown) => {
    updates.push(values as Record<string, unknown>);
    // Apply it, so a second read inside the same test sees what the module
    // wrote. Without this the double-check inside the lock could never observe
    // a completed render and the single-flight test would prove nothing.
    if (store) Object.assign(store, values as Partial<Store>);
    return c;
  };
  c.then = (resolve: (v: unknown) => void) => resolve(store ? [store] : []);
  return {
    db: {
      select: (...args: unknown[]) => c.select(...args),
      update: (...args: unknown[]) => c.update(...args),
    },
    reportsTable: {},
    projectsTable: {},
  };
});

let documentProjectName = "Perry's - Katy";

const documentFor = (revision: number) => ({
  reportId: 5,
  projectName: documentProjectName,
  walkthroughDate: null,
  summary: "summary",
  overallStatus: "NOT READY" as const,
  actionItemsForGc: [],
  findings: documentFindings,
  revision,
  updatedAt: new Date("2026-02-01T00:00:00Z"),
});

let documentRevision = 1;
let documentExists = true;
/** Only the field regenerate's missing-screenshot check reads. */
let documentFindings: Array<{ screenshotPath: string | null }> = [];

vi.mock("./report-document", () => ({
  loadReportDocument: vi.fn(async () =>
    documentExists ? documentFor(documentRevision) : null,
  ),
}));

/** Paths generatePdf was asked to write, in order. */
let renderTargets: string[] = [];
let renderBehaviour: "ok" | "throw" = "ok";
/** Set to gate a render so two callers can overlap. */
let renderGate: Promise<void> | null = null;
/**
 * Pictures this fake reports as dropped, ON TOP of the ones it derives below.
 *
 * Scripted rather than derived for the `unreadable` case, because that is the
 * one the caller cannot work out for itself: a file that is present and cannot
 * be drawn looks identical to a good one from the outside, and the whole point
 * of taking the answer from the render is that only the render knows.
 */
let extraOmissions: Array<{
  findingOrder: number;
  path: string;
  reason: "missing" | "unreadable";
}> = [];

vi.mock("./pdf-generator", () => ({
  generatePdf: vi.fn(async (doc: unknown, outputPath: string) => {
    renderTargets.push(outputPath);
    // Partial bytes BEFORE the failure, because that is what pdfkit does: it
    // opens a write stream and streams into it, so a render that dies leaves a
    // file behind. The first version of this mock threw before writing
    // anything, which made "cleans up the temporary file" vacuously true and
    // let the whole unlink() block be deleted with every test still green.
    // Proven by the review's mutation run.
    fs.writeFileSync(outputPath, "%PDF partial");
    if (renderGate) await renderGate;
    if (renderBehaviour === "throw") throw new Error("pdfkit fell over");
    fs.writeFileSync(outputPath, "%PDF-1.4 rendered");

    // An absent file is derived rather than scripted, because the real renderer
    // demonstrably does exactly this and `pdf-generator-photo-logging.test.ts`
    // pins it. Deriving it keeps every test above written in terms of the
    // document rather than in terms of this fake's bookkeeping.
    //
    // IT IS ALSO WHY THE UNREADABLE CASE MUST NOT BE DERIVED. Absence is the
    // one thing the old pre-render guard could see too, so a test that only
    // ever exercises absence passes just as well against that guard, and the
    // whole change here would be a mutation survivor. The tests that matter are
    // the ones where a file is PRESENT and still lost.
    const findings = (
      doc as { findings: Array<{ screenshotPath: string | null }> }
    ).findings;
    const derived = findings
      .map((finding, index) => ({ finding, index }))
      .filter(
        ({ finding }) =>
          finding.screenshotPath !== null &&
          !fs.existsSync(finding.screenshotPath),
      )
      .map(({ finding, index }) => ({
        findingOrder: index + 1,
        path: finding.screenshotPath as string,
        reason: "missing" as const,
      }));

    return { omittedPhotos: [...derived, ...extraOmissions] };
  }),
}));

// Mocked so the fallback's diagnosis can be asserted. A layout-stale fallback
// is invisible on the page it serves (the revision line matches perfectly), so
// this log line is the only place the operator can learn which axis was stale.
vi.mock("./logger", () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

const {
  ensureFreshPdf,
  isRenderInFlight,
  clearDeclinedRenderMemo,
  RENDER_YIELDED,
} = await import("./ensure-fresh-pdf");
const { generatePdf } = await import("./pdf-generator");
const { logger } = await import("./logger");

// Inside PDFS_DIR, because ensure-fresh-pdf now refuses to write anywhere else.
// The previous fixture put it at the root of tempDir, which the containment
// assertion correctly rejects.
const pdfsDir = path.join(tempDir, "uploads", "pdfs");
const storedPath = path.join(pdfsDir, "report-5.pdf");

/**
 * Every piece of state that outlives one test, in ONE place.
 *
 * Called by `beforeEach` and again, mid-test, by the differential table below,
 * which runs each fixture twice. A second hand-rolled copy is how the two drift:
 * the first version of that table dropped two statements from its own copy, and
 * the next person adding module state has no reason to know a second reset
 * exists two hundred lines further down.
 */
function resetModuleState(): void {
  // Module state that outlives one test, and every fixture here is report 5.
  // Without this a decline in one test answers the next test's first call.
  clearDeclinedRenderMemo();
  updates.length = 0;
  renderTargets = [];
  renderBehaviour = "ok";
  renderGate = null;
  extraOmissions = [];
  documentRevision = 1;
  documentExists = true;
  documentFindings = [];
  documentProjectName = "Perry's - Katy";
  vi.mocked(generatePdf).mockClear();
  vi.mocked(logger.error).mockClear();
  fs.mkdirSync(pdfsDir, { recursive: true });
  for (const entry of fs.readdirSync(pdfsDir)) {
    const full = path.join(pdfsDir, entry);
    // lstat and `!isDirectory`, and BOTH halves were wrong before the symlink
    // fixtures below existed. `statSync` FOLLOWS, so a dangling link makes it
    // throw and every later test in the file dies in `beforeEach` rather than
    // in the test that caused it. And `lstat(...).isFile()` is FALSE for a
    // link, so checking that instead leaves the link in place: the next test's
    // `writeFileSync(storedPath, ...)` then follows it and writes THROUGH to
    // whatever it points at, outside this temp directory entirely. Measured,
    // both.
    const stat = fs.lstatSync(full);
    if (!stat.isDirectory()) fs.unlinkSync(full);
    else fs.rmSync(full, { recursive: true, force: true });
  }
}

/**
 * A file OUTSIDE the PDF directory, for a link to point at.
 *
 * Inside `realTempDir` rather than somewhere real, so a guard that fails open
 * damages a fixture instead of a machine.
 */
function outsideFile(name: string, contents: string): string {
  const target = path.join(realTempDir, name);
  fs.writeFileSync(target, contents);
  return target;
}

beforeEach(() => {
  resetModuleState();
});

afterAll(() => {
  fs.rmSync(realTempDir, { recursive: true, force: true });
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("deciding whether the stored file is still the right answer", () => {
  it("serves the stored file untouched when the revisions match", async () => {
    fs.writeFileSync(storedPath, "%PDF existing");
    store = {
      pdfPath: storedPath,
      pdfRevision: 3,
      pdfLayoutVersion: PDF_LAYOUT_VERSION,
      pdfProjectName: documentProjectName,
      revision: 3,
      projectName: "Perry's - Katy",
    };

    const result = await ensureFreshPdf(5);

    expect(result).toBe(storedPath);
    expect(generatePdf).not.toHaveBeenCalled();
    // The common case by far. Rendering here would put a multi-second pdfkit
    // run on every single download of every report.
    expect(updates).toHaveLength(0);
  });

  it("rebuilds when an edit has moved the revision past the rendered one", async () => {
    fs.writeFileSync(storedPath, "%PDF stale");
    store = {
      pdfPath: storedPath,
      pdfRevision: 3,
      pdfLayoutVersion: PDF_LAYOUT_VERSION,
      pdfProjectName: documentProjectName,
      revision: 4,
      projectName: "Perry's - Katy",
    };
    documentRevision = 4;

    const result = await ensureFreshPdf(5);

    expect(result).toBe(storedPath);
    expect(generatePdf).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(storedPath, "utf8")).toBe("%PDF-1.4 rendered");
    expect(updates[0]).toEqual({
      pdfPath: storedPath,
      pdfRevision: 4,
      pdfLayoutVersion: PDF_LAYOUT_VERSION,
      pdfProjectName: documentProjectName,
    });
  });

  it("records the revision it RENDERED, not the one it read first", async () => {
    // An edit landing between readPdfState and loadReportDocument. The two
    // numbers are deliberately different: every other test in this file had
    // them equal, so `pdfRevision: state.revision` passed all fourteen and
    // nothing distinguished the value that was rendered from the value that
    // happened to be current when the request arrived. Proven hollow by the
    // review's mutation run.
    //
    // Recording 5 is what leaves pdf_revision equal to the content on disk.
    // Recording 4 would understate it and cost a needless rebuild; recording a
    // re-read of the current revision would be a genuine lost update, marking
    // content as rendered that never was.
    fs.writeFileSync(storedPath, "%PDF stale");
    store = {
      pdfPath: storedPath,
      pdfRevision: 3,
      pdfLayoutVersion: PDF_LAYOUT_VERSION,
      pdfProjectName: documentProjectName,
      revision: 4,
      projectName: "Perry's - Katy",
    };
    documentRevision = 5;

    await ensureFreshPdf(5);

    expect(updates[0]).toEqual({
      pdfPath: storedPath,
      pdfRevision: 5,
      pdfLayoutVersion: PDF_LAYOUT_VERSION,
      pdfProjectName: documentProjectName,
    });
  });

  it("rebuilds when the renderer has changed since the file was written", async () => {
    // The case the whole card exists for, and the one every other test in this
    // file is blind to: nothing about this report has changed. The revision
    // matches, the file is on disk, and it was drawn by a build that is no
    // longer deployed. This is the exact state of ten of the eleven reports in
    // production at the time of writing.
    fs.writeFileSync(storedPath, "%PDF drawn by an older build");
    store = {
      pdfPath: storedPath,
      pdfRevision: 3,
      pdfLayoutVersion: "a99999999999999e",
      pdfProjectName: documentProjectName,
      revision: 3,
      projectName: "Perry's - Katy",
    };
    documentRevision = 3;

    const result = await ensureFreshPdf(5);

    expect(result).toBe(storedPath);
    expect(generatePdf).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(storedPath, "utf8")).toBe("%PDF-1.4 rendered");
    expect(updates[0]).toEqual({
      pdfPath: storedPath,
      pdfRevision: 3,
      pdfLayoutVersion: PDF_LAYOUT_VERSION,
      pdfProjectName: documentProjectName,
    });
  });

  it("rebuilds when the JOBSITE has been renamed since the file was written", async () => {
    // Card 86bb4p7af, and the reason the rename endpoint is allowed to touch
    // one row. Nothing about this report changed: same revision, same renderer,
    // file on disk. What changed is a value the report does not own, on another
    // table, that is drawn on its cover and baked into its filename.
    fs.writeFileSync(storedPath, "%PDF naming the old jobsite");
    store = {
      pdfPath: storedPath,
      pdfRevision: 3,
      pdfLayoutVersion: PDF_LAYOUT_VERSION,
      pdfProjectName: "Perry's - Cyprus Wood",
      revision: 3,
      projectName: "Perry's - Cypress Wood",
    };
    documentProjectName = "Perry's - Cypress Wood";
    documentRevision = 3;

    const result = await ensureFreshPdf(5);

    expect(generatePdf).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(storedPath, "utf8")).toBe("%PDF-1.4 rendered");
    expect(result).toBe(storedPath);
    // The revision must NOT move. It is the optimistic lock token patchReport
    // and deleteReport compare against, and it is what the Dropbox sweeper
    // reads to decide a report is owed a delivery. A rename that bumped it
    // would answer a PM's open edit form with "somebody else edited this" and
    // push every report in the jobsite back through the sweeper.
    expect(updates[0]).toEqual({
      pdfPath: storedPath,
      pdfRevision: 3,
      pdfLayoutVersion: PDF_LAYOUT_VERSION,
      pdfProjectName: "Perry's - Cypress Wood",
    });
  });

  it("stamps the RAW name, so a jobsite with a trailing space does not re-render for ever", async () => {
    // The mutation this file exists to catch. pdf-generator draws
    // `document.projectName.trim() || "Unnamed Project"`, so stamping that
    // display value while comparing against the stored name would leave any
    // jobsite whose name has surrounding whitespace permanently unfresh: every
    // download would run a full pdfkit render, silently, logging nothing.
    //
    // Two calls, because one cannot see it. The first render is legitimate;
    // the second is the one that must not happen.
    documentProjectName = "Perry's - Katy ";
    fs.writeFileSync(storedPath, "%PDF stale");
    store = {
      pdfPath: storedPath,
      pdfRevision: 3,
      pdfLayoutVersion: null,
      pdfProjectName: null,
      revision: 3,
      projectName: "Perry's - Katy ",
    };
    documentRevision = 3;

    await ensureFreshPdf(5);
    expect(generatePdf).toHaveBeenCalledTimes(1);

    // Whatever it stamped is now the state, exactly as the database would hold
    // it. Trim either side of the comparison and this second call renders.
    store = {
      ...store,
      pdfLayoutVersion: updates[0]?.pdfLayoutVersion ?? null,
      pdfProjectName: updates[0]?.pdfProjectName ?? null,
    };

    await ensureFreshPdf(5);
    expect(generatePdf).toHaveBeenCalledTimes(1);
  });

  it("rebuilds a file rendered before the column existed", async () => {
    // Null, not a mismatched value, and it needs its own test because null is
    // what every row in production actually holds the moment this ships. A
    // check written as `pdfLayoutVersion !== null && pdfLayoutVersion !==
    // PDF_LAYOUT_VERSION` would pass the test above and leave the entire
    // existing population serving its old rendering for ever, which is the
    // failure this card was opened to end.
    fs.writeFileSync(storedPath, "%PDF from before anyone recorded a build");
    store = {
      pdfPath: storedPath,
      pdfRevision: 3,
      pdfLayoutVersion: null,
      pdfProjectName: documentProjectName,
      revision: 3,
      projectName: "Perry's - Katy",
    };
    documentRevision = 3;

    const result = await ensureFreshPdf(5);

    expect(result).toBe(storedPath);
    expect(generatePdf).toHaveBeenCalledTimes(1);
    expect(updates[0]?.pdfLayoutVersion).toBe(PDF_LAYOUT_VERSION);
  });

  it("does not re-render once the rebuilt file has been stamped", async () => {
    // The repair has to be one render, not one per download. The stamp written
    // by the rebuild above is what ends it, so this asserts the two halves meet:
    // a second call against the state the first one left behind does nothing.
    fs.writeFileSync(storedPath, "%PDF from before anyone recorded a build");
    store = {
      pdfPath: storedPath,
      pdfRevision: 3,
      pdfLayoutVersion: null,
      pdfProjectName: documentProjectName,
      revision: 3,
      projectName: "Perry's - Katy",
    };
    documentRevision = 3;

    await ensureFreshPdf(5);
    expect(generatePdf).toHaveBeenCalledTimes(1);

    const result = await ensureFreshPdf(5);

    expect(result).toBe(storedPath);
    expect(generatePdf).toHaveBeenCalledTimes(1);
    expect(updates).toHaveLength(1);
  });

  it("rebuilds when the revisions match but the file is gone from disk", async () => {
    // Not implied by the revision check, and reachable: a report generated
    // before the mounted disk existed, or a manual cleanup. Without this the
    // route would hand back a path to nothing and the stream would fail.
    store = {
      pdfPath: storedPath,
      pdfRevision: 3,
      pdfLayoutVersion: PDF_LAYOUT_VERSION,
      pdfProjectName: documentProjectName,
      revision: 3,
      projectName: "Perry's - Katy",
    };
    documentRevision = 3;

    const result = await ensureFreshPdf(5);

    expect(result).toBe(storedPath);
    expect(generatePdf).toHaveBeenCalledTimes(1);
  });

  it("builds one for a report whose PDF write failed at generation time", async () => {
    // pdfPath null used to be a permanent 404: the pipeline is the only thing
    // that ever set it and it never runs twice for the same report.
    store = {
      pdfPath: null,
      pdfRevision: null,
      pdfLayoutVersion: null,
      pdfProjectName: documentProjectName,
      revision: 1,
      projectName: "Perry's - Katy",
    };

    const result = await ensureFreshPdf(5);

    expect(result).not.toBeNull();
    expect(path.dirname(result as string)).toBe(
      path.join(tempDir, "uploads", "pdfs"),
    );
    expect(updates[0]?.pdfRevision).toBe(1);
  });

  it("returns null for a report that does not exist", async () => {
    store = null;

    expect(await ensureFreshPdf(5)).toBeNull();
    expect(generatePdf).not.toHaveBeenCalled();
  });
});

describe("never writing onto the file someone might be downloading", () => {
  it("renders to a temporary path and renames it into place", async () => {
    fs.writeFileSync(storedPath, "%PDF stale");
    store = {
      pdfPath: storedPath,
      pdfRevision: 1,
      pdfLayoutVersion: PDF_LAYOUT_VERSION,
      pdfProjectName: documentProjectName,
      revision: 2,
      projectName: "Perry's - Katy",
    };
    documentRevision = 2;

    await ensureFreshPdf(5);

    expect(renderTargets).toHaveLength(1);
    // Rendering straight onto the live path is the bug. pdfkit streams, so a
    // download landing mid-render would get a truncated document.
    expect(renderTargets[0]).not.toBe(storedPath);
    // Same directory, or the rename is a cross-device copy and stops being
    // atomic (and on Render would fail outright with EXDEV).
    expect(path.dirname(renderTargets[0])).toBe(path.dirname(storedPath));
  });

  it("leaves no temporary file behind after a successful render", async () => {
    store = {
      pdfPath: storedPath,
      pdfRevision: 1,
      pdfLayoutVersion: PDF_LAYOUT_VERSION,
      pdfProjectName: documentProjectName,
      revision: 2,
      projectName: "Perry's - Katy",
    };
    documentRevision = 2;

    await ensureFreshPdf(5);

    expect(fs.readdirSync(pdfsDir).filter((f) => f.endsWith(".tmp"))).toEqual(
      [],
    );
  });

  it("cleans up the temporary file when the render throws", async () => {
    // Otherwise every failed render leaves another orphan on a 10GB disk that
    // nothing will ever reference or remove.
    fs.writeFileSync(storedPath, "%PDF stale");
    store = {
      pdfPath: storedPath,
      pdfRevision: 1,
      pdfLayoutVersion: PDF_LAYOUT_VERSION,
      pdfProjectName: documentProjectName,
      revision: 2,
      projectName: "Perry's - Katy",
    };
    renderBehaviour = "throw";

    await ensureFreshPdf(5);

    expect(fs.readdirSync(pdfsDir).filter((f) => f.endsWith(".tmp"))).toEqual(
      [],
    );
  });

  it("says WHICH kind of staleness it is serving when it falls back", async () => {
    // A content-stale fallback announces itself on the page: the revision line
    // is lower than the one the app shows. A layout-stale fallback prints a
    // revision line that matches perfectly and was drawn by a renderer that no
    // longer exists, so nothing on the document gives it away. Raised by the
    // cross-model review, which is right that the fallback got quieter the
    // moment a second staleness axis existed.
    fs.writeFileSync(storedPath, "%PDF drawn by an older build");
    store = {
      pdfPath: storedPath,
      pdfRevision: 4,
      pdfLayoutVersion: "a99999999999999e",
      pdfProjectName: documentProjectName,
      revision: 4,
      projectName: "Perry's - Katy",
    };
    documentRevision = 4;
    renderBehaviour = "throw";

    const result = await ensureFreshPdf(5);

    expect(result).toBe(storedPath);
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ layoutStale: true, revisionStale: false }),
      expect.stringContaining("serving the stale file"),
    );
  });

  it("reports a CONTENT-stale fallback as content-stale, not layout-stale", async () => {
    // The pair to the test above, and it is not decoration. With only one
    // combination asserted, an implementation that hardcodes
    // `revisionStale: false, layoutStale: true` passes the whole suite, so the
    // diagnosis would be a constant rather than a diagnosis. Found by the
    // testing specialist's mutation run, which is also how the LAST hollow test
    // in this file was found.
    fs.writeFileSync(storedPath, "%PDF stale but drawn by this build");
    store = {
      pdfPath: storedPath,
      pdfRevision: 1,
      pdfLayoutVersion: PDF_LAYOUT_VERSION,
      pdfProjectName: documentProjectName,
      revision: 2,
      projectName: "Perry's - Katy",
    };
    documentRevision = 2;
    renderBehaviour = "throw";

    await ensureFreshPdf(5);

    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ revisionStale: true, layoutStale: false }),
      expect.stringContaining("serving the stale file"),
    );
  });

  it("refuses to render onto a stored path outside the PDF directory", async () => {
    // assertInsidePdfsDir is the arbitrary-file-write guard on pdf_path, which
    // is a database value used directly as a rename target. It had no test
    // anywhere: the security specialist proved that commenting out the call
    // left all 730 tests green.
    //
    // This card is why it now matters. Before, the guard was reached only when
    // a report's CONTENT changed; every report is layout-stale after a renderer
    // change, so this is the path every report takes.
    const outsidePath = path.join(tempDir, "escape.pdf");
    fs.writeFileSync(outsidePath, "%PDF do not touch");
    store = {
      pdfPath: outsidePath,
      pdfRevision: 1,
      pdfLayoutVersion: PDF_LAYOUT_VERSION,
      pdfProjectName: documentProjectName,
      revision: 2,
      projectName: "Perry's - Katy",
    };
    documentRevision = 2;

    const result = await ensureFreshPdf(5);

    expect(generatePdf).not.toHaveBeenCalled();
    expect(fs.readFileSync(outsidePath, "utf8")).toBe("%PDF do not touch");
    // And NOT served either. Refusing only the write would turn the same bad
    // column value from an arbitrary file write into an arbitrary file read
    // streamed to any signed-in user, because the fallback below hands back
    // whatever path the row holds. The red team caught that an earlier version
    // of this test asserted the path came back, which enshrined it.
    expect(result).toBeNull();
  });

  it("serves an ordinary regular file, which is the control for every refusal below", async () => {
    // The control has to sit beside the refusals, and it is not a formality.
    // A guard that refuses EVERYTHING passes every test in the block below and
    // 404s every download in production. report-artifacts.ts records that exact
    // failure as "silent in the worst way", and with DATA_DIR routed through a
    // symlink for this whole file, this is the assertion that catches it.
    fs.writeFileSync(storedPath, "%PDF ordinary");
    store = {
      pdfPath: storedPath,
      pdfRevision: 1,
      pdfLayoutVersion: PDF_LAYOUT_VERSION,
      pdfProjectName: documentProjectName,
      revision: 1,
      projectName: documentProjectName,
    };

    expect(await ensureFreshPdf(5)).toBe(storedPath);
    expect(generatePdf).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("refuses a stored path that is a symbolic link, and repairs it on the render", async () => {
    // The shape the card is named for. `existsSync` FOLLOWED the link, so the
    // download route streamed the target to any signed-in user and the Dropbox
    // sweeper pushed it into the client's own storage.
    //
    // It ends in a 200 rather than a 404, and that is the contract rather than
    // a compromise: never serve linked bytes, but repair when it can be done
    // safely. The refusal makes the row unfresh, the render goes to the same
    // path, and `rename` REPLACES a symlinked target rather than following it
    // (measured), so the link becomes a real file and the outside file is never
    // touched. An earlier version of this plan expected a 404 here, which is
    // only reachable with the renderer mocked out.
    const secret = outsideFile("secret.pdf", "SECRET OUTSIDE THE TREE");
    fs.symlinkSync(secret, storedPath);
    store = {
      pdfPath: storedPath,
      pdfRevision: 1,
      pdfLayoutVersion: PDF_LAYOUT_VERSION,
      pdfProjectName: documentProjectName,
      revision: 1,
      projectName: documentProjectName,
    };

    const result = await ensureFreshPdf(5);

    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "symbolic-link" }),
      expect.stringContaining("refusing to serve"),
    );
    // Never the target's bytes, on either the refusal or the repair.
    expect(fs.readFileSync(secret, "utf8")).toBe("SECRET OUTSIDE THE TREE");
    expect(result).toBe(storedPath);
    expect(fs.lstatSync(storedPath).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(storedPath, "utf8")).toBe("%PDF-1.4 rendered");
  });

  it("refuses a stored path reached through a linked directory, and does not write through it", async () => {
    // The shape `lstat` alone cannot see. The link is in the MIDDLE, so the
    // final component really is a regular file and the entry check reports
    // nothing wrong. Only resolving the parent catches it.
    //
    // Both halves are asserted because they fail differently: the read would
    // stream a file from outside the tree, and the write would land a render
    // out there, since `rename` FOLLOWS a symlinked parent (measured).
    const outsideDir = path.join(realTempDir, "elsewhere");
    fs.mkdirSync(outsideDir, { recursive: true });
    const victim = path.join(outsideDir, "victim.pdf");
    fs.writeFileSync(victim, "SOMEBODY ELSE'S FILE");
    fs.symlinkSync(outsideDir, path.join(pdfsDir, "sub"), "dir");
    store = {
      pdfPath: path.join(pdfsDir, "sub", "victim.pdf"),
      pdfRevision: 1,
      pdfLayoutVersion: PDF_LAYOUT_VERSION,
      pdfProjectName: documentProjectName,
      revision: 2,
      projectName: documentProjectName,
    };
    documentRevision = 2;

    const result = await ensureFreshPdf(5);

    expect(result).toBeNull();
    expect(generatePdf).not.toHaveBeenCalled();
    expect(fs.readFileSync(victim, "utf8")).toBe("SOMEBODY ELSE'S FILE");
  });

  it("refuses a link that stays INSIDE the tree, which containment alone accepts", async () => {
    // The one that motivated reusing the shipped containment helper instead of
    // writing a second one. Measured against a hand-rolled parent check:
    //
    //   <pdfs>/alias -> <pdfs>            the link points at its own root
    //   column value: <pdfs>/alias/report-9.pdf
    //
    // The parent resolves INTO the root, so containment passes, and `lstat`
    // reports an ordinary regular file, so the entry check passes. Report 5's
    // row hands out report 9's bytes and every check but the position
    // comparison lets it through.
    const other = path.join(pdfsDir, "report-9.pdf");
    fs.writeFileSync(other, "REPORT NINE, NOT FIVE");
    fs.symlinkSync(pdfsDir, path.join(pdfsDir, "alias"), "dir");
    store = {
      pdfPath: path.join(pdfsDir, "alias", "report-9.pdf"),
      pdfRevision: 1,
      pdfLayoutVersion: PDF_LAYOUT_VERSION,
      pdfProjectName: documentProjectName,
      revision: 1,
      projectName: documentProjectName,
    };

    const result = await ensureFreshPdf(5);

    expect(result).toBeNull();
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "resolves-elsewhere" }),
      expect.stringContaining("refusing to serve"),
    );
    expect(fs.readFileSync(other, "utf8")).toBe("REPORT NINE, NOT FIVE");
  });

  it("refuses a stored path that is a directory, and cannot repair that one", async () => {
    // The contrast with the symlink case above, and it is worth a test because
    // the two look identical from the row and behave oppositely. A link at the
    // final component HEALS: the render goes to the same path and `rename`
    // replaces it. A directory WEDGES: `rename` onto one fails, so the render
    // throws, the fallback asks the guard again, and the guard refuses again.
    //
    // Null is the right answer rather than a disappointment. The alternative is
    // serving a directory as a PDF. An operator gets the refusal line naming
    // what it actually is, which is what tells them this one needs a hand.
    fs.mkdirSync(storedPath, { recursive: true });
    store = {
      pdfPath: storedPath,
      pdfRevision: 1,
      pdfLayoutVersion: PDF_LAYOUT_VERSION,
      pdfProjectName: documentProjectName,
      revision: 1,
      projectName: documentProjectName,
    };

    expect(await ensureFreshPdf(5)).toBeNull();
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "not-a-regular-file" }),
      expect.stringContaining("refusing to serve"),
    );
    // Still a directory: nothing tried to write over it.
    expect(fs.lstatSync(storedPath).isDirectory()).toBe(true);
  });

  it("answers a missing file as missing, and says NOTHING about it", async () => {
    // Acceptance criterion 3, and the only mechanical expression of it. A file
    // cleaned up by hand is ordinary and reaches this check on every download
    // of an old report; a link is an operator emergency. Folding them into one
    // error line puts a loud message in front of the ordinary case, which is
    // how a real line stops being read.
    //
    // The absence assertion is the whole test. Without it, an implementation
    // that logs a refusal for every missing file passes.
    store = {
      pdfPath: path.join(pdfsDir, "never-written.pdf"),
      pdfRevision: 1,
      pdfLayoutVersion: PDF_LAYOUT_VERSION,
      pdfProjectName: documentProjectName,
      revision: 1,
      projectName: documentProjectName,
    };
    documentRevision = 1;

    await ensureFreshPdf(5);

    expect(logger.error).not.toHaveBeenCalledWith(
      expect.objectContaining({ reason: expect.anything() }),
      expect.stringContaining("refusing to serve"),
    );
  });

  it("answers a path whose parent is a FILE as missing rather than as a refusal", async () => {
    // ENOTDIR. `existsSync` answered false for this quietly, and
    // `openRegularFile` next door folds ENOTDIR into `missing` for the same
    // reason, so this stays where it was rather than becoming a new error line.
    fs.writeFileSync(storedPath, "%PDF a file, not a directory");
    store = {
      pdfPath: path.join(storedPath, "child.pdf"),
      pdfRevision: 1,
      pdfLayoutVersion: PDF_LAYOUT_VERSION,
      pdfProjectName: documentProjectName,
      revision: 1,
      projectName: documentProjectName,
    };
    documentRevision = 1;

    await ensureFreshPdf(5);

    expect(logger.error).not.toHaveBeenCalledWith(
      expect.objectContaining({ reason: expect.anything() }),
      expect.stringContaining("refusing to serve"),
    );
  });

  it("refuses an empty stored path without pretending it is inside the tree", async () => {
    // "" resolves to the working directory, which is not the PDF directory, so
    // it is refused as foreign rather than as unreadable. One assertion so it
    // stays a refusal instead of becoming a crash the day somebody writes a
    // default of "" into that column.
    store = {
      pdfPath: "",
      pdfRevision: 1,
      pdfLayoutVersion: PDF_LAYOUT_VERSION,
      pdfProjectName: documentProjectName,
      revision: 1,
      projectName: documentProjectName,
    };
    documentRevision = 1;

    await ensureFreshPdf(5);

    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "outside-pdfs-dir" }),
      expect.stringContaining("refusing to serve"),
    );
  });

  // As root the chmod below is ignored and every syscall succeeds, so the test
  // would pass while proving nothing. That is a false pass rather than a
  // limitation, which is why it skips loudly instead of asserting something
  // weaker.
  // TWO tests, because an unreadable path reaches the refusal by two different
  // routes and the first version of this only covered one of them. Measured
  // against a directory at mode 000: `realpath` on that directory SUCCEEDS
  // (resolving it needs execute on its parent, not on itself), so a file
  // directly inside reaches the entry `lstat` and fails there, while a file one
  // level deeper fails in the parent resolution instead. They land in different
  // arms and a single test leaves the other arm free to be mutated away.
  //
  // As root the chmod is ignored and every syscall succeeds, so both would pass
  // while proving nothing. That is a false pass rather than a limitation, which
  // is why they skip loudly instead of asserting something weaker.
  it.skipIf(process.getuid?.() === 0)(
    "answers a path whose ENTRY cannot be read as unreadable, and does not throw",
    async () => {
      // It must NOT throw. This function is the last expression of the catch
      // block whose whole purpose is that a download never fails for content
      // reasons, so a propagated EACCES there turns that guarantee into a 500
      // on a client deliverable.
      const locked = path.join(pdfsDir, "locked");
      fs.mkdirSync(locked, { recursive: true });
      fs.writeFileSync(path.join(locked, "report-5.pdf"), "%PDF unreachable");
      fs.chmodSync(locked, 0o000);
      store = {
        pdfPath: path.join(locked, "report-5.pdf"),
        pdfRevision: 1,
        pdfLayoutVersion: PDF_LAYOUT_VERSION,
        pdfProjectName: documentProjectName,
        revision: 1,
        projectName: documentProjectName,
      };
      documentRevision = 1;

      try {
        await expect(ensureFreshPdf(5)).resolves.not.toThrow();
        expect(logger.error).toHaveBeenCalledWith(
          expect.objectContaining({ reason: "unreadable" }),
          expect.stringContaining("refusing to serve"),
        );
      } finally {
        // Restored here rather than in the reset, so a failure above does not
        // leave a directory the next `beforeEach` cannot clean up.
        fs.chmodSync(locked, 0o755);
      }
    },
  );

  it.skipIf(process.getuid?.() === 0)(
    "does not call a path it cannot RESOLVE foreign, which would send somebody hunting an attacker",
    async () => {
      // The arm the lexical test exists for. `containedIn` answers `outside`
      // for a genuinely foreign path AND for any non-ENOENT resolution failure
      // on a path that really is inside, so a disk fault under the PDF
      // directory arrives looking exactly like /etc/passwd. Both are refused,
      // which is right; calling this one "outside the PDF directory" is what
      // is wrong.
      const locked = path.join(pdfsDir, "locked");
      fs.mkdirSync(path.join(locked, "sub"), { recursive: true });
      fs.writeFileSync(path.join(locked, "sub", "r.pdf"), "%PDF unreachable");
      fs.chmodSync(locked, 0o000);
      store = {
        pdfPath: path.join(locked, "sub", "r.pdf"),
        pdfRevision: 1,
        pdfLayoutVersion: PDF_LAYOUT_VERSION,
        pdfProjectName: documentProjectName,
        revision: 1,
        projectName: documentProjectName,
      };
      documentRevision = 1;

      try {
        await expect(ensureFreshPdf(5)).resolves.not.toThrow();
        expect(logger.error).toHaveBeenCalledWith(
          expect.objectContaining({ reason: "unreadable" }),
          expect.stringContaining("refusing to serve"),
        );
        expect(logger.error).not.toHaveBeenCalledWith(
          expect.objectContaining({ reason: "outside-pdfs-dir" }),
          expect.anything(),
        );
      } finally {
        fs.chmodSync(locked, 0o755);
      }
    },
  );

  it("calls a genuinely foreign path foreign", async () => {
    // The control for the test above: the same refusal, the other reason. With
    // only one of the two, an implementation that answers "unreadable" for
    // everything, or "outside-pdfs-dir" for everything, still passes.
    const outside = outsideFile("elsewhere.pdf", "%PDF somewhere else");
    store = {
      pdfPath: outside,
      pdfRevision: 1,
      pdfLayoutVersion: PDF_LAYOUT_VERSION,
      pdfProjectName: documentProjectName,
      revision: 1,
      projectName: documentProjectName,
    };
    documentRevision = 1;

    await ensureFreshPdf(5);

    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "outside-pdfs-dir" }),
      expect.stringContaining("refusing to serve"),
    );
  });

  it("stays silent when the file's own directory is gone but the root is fine", async () => {
    // The pair to the test below, and without it that one is only half a test.
    // Both reach the same arm: the containment helper answers `absent` for a
    // resolution failure on EITHER side, so a removed subdirectory and a lost
    // mount arrive identically and only a second question separates them.
    //
    // This is the ordinary half. A report whose directory was cleaned up by
    // hand is an expected state that every download of an old report walks
    // through, and it must not put an error line in front of an operator.
    // Without this test, an implementation that logs "the PDF directory cannot
    // be resolved" for every missing file passes the whole suite.
    store = {
      pdfPath: path.join(pdfsDir, "removed-subdir", "report-5.pdf"),
      pdfRevision: 1,
      pdfLayoutVersion: PDF_LAYOUT_VERSION,
      pdfProjectName: documentProjectName,
      revision: 1,
      projectName: documentProjectName,
    };
    documentRevision = 1;

    await ensureFreshPdf(5);

    expect(logger.error).not.toHaveBeenCalledWith(
      expect.objectContaining({ reason: expect.anything() }),
      expect.stringContaining("refusing to serve"),
    );
  });

  it("says so when the PDF directory itself cannot be resolved", async () => {
    // A lost mount. Every download and every delivery 404s, and through
    // `existsSync` it did that in complete silence, which is the failure
    // report-artifacts.ts records as silent in the worst way. One line is the
    // difference between an operator seeing a storage fault and seeing nothing.
    const moved = `${pdfsDir}.moved`;
    fs.renameSync(pdfsDir, moved);
    store = {
      pdfPath: storedPath,
      pdfRevision: 1,
      pdfLayoutVersion: PDF_LAYOUT_VERSION,
      pdfProjectName: documentProjectName,
      revision: 1,
      projectName: documentProjectName,
    };
    documentRevision = 1;

    try {
      expect(await ensureFreshPdf(5)).toBeNull();
      expect(logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ reason: "pdfs-dir-unresolvable" }),
        expect.stringContaining("refusing to serve"),
      );
    } finally {
      fs.rmSync(pdfsDir, { recursive: true, force: true });
      fs.renameSync(moved, pdfsDir);
    }
  });

  it("declines a renderer-only rebuild that would drop screenshots", async () => {
    // 0007's reason 1, arriving at a new door. That migration killed a mass
    // invalidation because a re-render of a report whose frames were cleaned up
    // succeeds with the images missing, and the rename destroys the copy that
    // still had them. This card invalidates the same population by another
    // mechanism, so every report takes this path after a renderer change rather
    // than only the edited ones. Found by the red team.
    fs.writeFileSync(storedPath, "%PDF the good one, with photographs");
    store = {
      pdfPath: storedPath,
      pdfRevision: 4,
      pdfLayoutVersion: "a99999999999999e",
      pdfProjectName: documentProjectName,
      revision: 4,
      projectName: "Perry's - Katy",
    };
    documentRevision = 4;
    documentFindings = [{ screenshotPath: path.join(pdfsDir, "gone.jpg") }];

    const result = await ensureFreshPdf(5);

    expect(result).toBe(storedPath);
    // The render DOES happen now, and is then thrown away. Deciding beforehand
    // meant predicting what the renderer would do with each file, and a
    // prediction can say "fine" about a file the renderer drops, which replaces
    // a good deliverable with a poorer one. What is asserted instead is the
    // thing that actually matters, that the stored file survives untouched.
    expect(generatePdf).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(storedPath, "utf8")).toBe(
      "%PDF the good one, with photographs",
    );
    // The discarded render must not be left lying next to the target. It is
    // written to a dotted temporary name in the same directory, so anything
    // beyond the stored file itself is a leak.
    expect(fs.readdirSync(pdfsDir)).toEqual([path.basename(storedPath)]);
    // Left stale on purpose: nothing is lost, and the report rebuilds the
    // moment the frames come back or a PM edits it. Stamping it here would
    // record the old rendering as current and close that door for good.
    expect(updates).toHaveLength(0);
  });

  it("still rebuilds when the JOBSITE was RENAMED, even with screenshots missing", async () => {
    // The third arm of the same decision, and the one that is easy to get
    // wrong by leaving `contentUnchanged` reading only the revision. A rename
    // puts the wrong jobsite on the cover of a document going to a general
    // contractor, which is the file "saying something the app does not" that
    // the decline above exists to distinguish from a renderer change.
    //
    // Getting it wrong is not a near miss. the freshness check would refuse this file
    // for ever while this branch refused to replace it, so every download
    // would re-read the document, stat every screenshot and log a warning,
    // permanently, and the report would keep the old name anyway.
    fs.writeFileSync(storedPath, "%PDF naming the old jobsite, with photos");
    store = {
      pdfPath: storedPath,
      pdfRevision: 4,
      pdfLayoutVersion: PDF_LAYOUT_VERSION,
      pdfProjectName: "Perry's - Cyprus Wood",
      revision: 4,
      projectName: "Perry's - Cypress Wood",
    };
    documentProjectName = "Perry's - Cypress Wood";
    documentRevision = 4;
    documentFindings = [{ screenshotPath: path.join(pdfsDir, "gone.jpg") }];

    const result = await ensureFreshPdf(5);

    expect(result).toBe(storedPath);
    expect(generatePdf).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(storedPath, "utf8")).toBe("%PDF-1.4 rendered");
    expect(updates[0]?.pdfProjectName).toBe("Perry's - Cypress Wood");
  });

  it("does NOT destroy a good file when the name is UNKNOWN and screenshots are missing", async () => {
    // Null is what every report in production holds the moment this ships, so
    // this is the common case rather than an edge one. Reading null as a rename
    // would re-render the first time anybody downloads such a report, dropping
    // images the stored file still has, to correct a name that may never have
    // changed. the freshness check still refuses the file, so it rebuilds properly once
    // the frames are back.
    fs.writeFileSync(storedPath, "%PDF the good one, with photographs");
    store = {
      pdfPath: storedPath,
      pdfRevision: 4,
      pdfLayoutVersion: PDF_LAYOUT_VERSION,
      pdfProjectName: null,
      revision: 4,
      projectName: "Perry's - Katy",
    };
    documentRevision = 4;
    documentFindings = [{ screenshotPath: path.join(pdfsDir, "gone.jpg") }];

    const result = await ensureFreshPdf(5);

    expect(result).toBe(storedPath);
    // Rendered and discarded, as above. The stored file surviving is the claim.
    expect(generatePdf).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(storedPath, "utf8")).toBe(
      "%PDF the good one, with photographs",
    );
    expect(fs.readdirSync(pdfsDir)).toEqual([path.basename(storedPath)]);
    expect(updates).toHaveLength(0);
  });

  /**
   * THE OTHER COUNT PAIR. The decline's diagnosis is asserted in exactly one
   * other place, and there it is always {missing: 0, unreadable: 1}, so
   * hardcoding those two numbers passes the whole suite. Measured. A log line
   * that always says the same thing is a constant, not a diagnosis, and this is
   * the same defect this file already fixed once for the fallback message.
   */
  it("names a MISSING file as missing when it declines", async () => {
    fs.writeFileSync(storedPath, "%PDF the good one, with photographs");
    store = {
      pdfPath: storedPath,
      pdfRevision: 4,
      pdfLayoutVersion: "an-older-build",
      pdfProjectName: documentProjectName,
      revision: 4,
      projectName: "Perry's - Katy",
    };
    documentRevision = 4;
    documentFindings = [{ screenshotPath: path.join(pdfsDir, "gone.jpg") }];

    await ensureFreshPdf(5);

    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        missingScreenshots: 1,
        unreadableScreenshots: 0,
      }),
      expect.stringContaining("declined to replace"),
    );
  });

  /**
   * A file that is PRESENT and cannot be drawn, driven through the fake's
   * scripted arm rather than derived from the filesystem.
   *
   * Until this existed the `unreadable` reason was never exercised anywhere in
   * this file: every decline here came from an absent file, which is the one
   * case the design this replaced could also see. A suite whose only omissions
   * are absences passes just as well against that older design.
   */
  it("declines for a screenshot that is present and cannot be drawn", async () => {
    const present = path.join(pdfsDir, "half-written.jpg");
    fs.writeFileSync(present, "not really a picture");
    fs.writeFileSync(storedPath, "%PDF the good one, with photographs");
    store = {
      pdfPath: storedPath,
      pdfRevision: 4,
      pdfLayoutVersion: "an-older-build",
      pdfProjectName: documentProjectName,
      revision: 4,
      projectName: "Perry's - Katy",
    };
    documentRevision = 4;
    documentFindings = [{ screenshotPath: present }];
    extraOmissions = [{ findingOrder: 1, path: present, reason: "unreadable" }];

    const result = await ensureFreshPdf(5);

    expect(result).toBe(storedPath);
    expect(fs.readFileSync(storedPath, "utf8")).toBe(
      "%PDF the good one, with photographs",
    );
    expect(updates).toHaveLength(0);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        missingScreenshots: 0,
        unreadableScreenshots: 1,
      }),
      expect.stringContaining("declined to replace"),
    );
  });

  /**
   * The third and last place the temporary file is discarded, and the only one
   * no test reached. Measured: deleting `await discardTemp()` from the rename's
   * catch passed all 1605 tests, because nothing here ever made a rename fail.
   * A leak there is a multi-megabyte file per download on a 10GB disk.
   */
  it("leaves no temporary file behind when the rename itself fails", async () => {
    // A non-empty DIRECTORY at the target: rename onto it fails, and the catch
    // is the only thing that can clean up what was already rendered.
    fs.rmSync(storedPath, { force: true });
    fs.mkdirSync(storedPath, { recursive: true });
    fs.writeFileSync(path.join(storedPath, "occupied"), "x");
    store = {
      pdfPath: storedPath,
      pdfRevision: 1,
      pdfLayoutVersion: PDF_LAYOUT_VERSION,
      pdfProjectName: documentProjectName,
      revision: 2,
      projectName: "Perry's - Katy",
    };
    documentRevision = 2;

    try {
      await ensureFreshPdf(5);

      const leftovers = fs
        .readdirSync(pdfsDir)
        .filter((name) => name.endsWith(".tmp"));
      expect(leftovers).toEqual([]);
    } finally {
      // Removed here rather than by the shared cleanup, which only unlinks
      // FILES. Leaving a directory named like the stored PDF makes every later
      // test in this file fail with EISDIR, which is what happened.
      fs.rmSync(storedPath, { recursive: true, force: true });
    }
  });

  it("still rebuilds when the CONTENT moved, even with screenshots missing", async () => {
    // The other half of the same decision, and the reason the refusal above is
    // conditional rather than blanket. A content change means the new document
    // says something the old one does not; a missing photograph is the smaller
    // loss. Without this, an edit could never reach the PDF of a report whose
    // frames were cleaned up.
    fs.writeFileSync(storedPath, "%PDF the old one");
    store = {
      pdfPath: storedPath,
      pdfRevision: 3,
      pdfLayoutVersion: PDF_LAYOUT_VERSION,
      pdfProjectName: documentProjectName,
      revision: 4,
      projectName: "Perry's - Katy",
    };
    documentRevision = 4;
    documentFindings = [{ screenshotPath: path.join(pdfsDir, "gone.jpg") }];

    const result = await ensureFreshPdf(5);

    expect(result).toBe(storedPath);
    expect(generatePdf).toHaveBeenCalledTimes(1);
    expect(updates).toHaveLength(1);
  });

  it("says so when it renders a report whose screenshots have vanished", async () => {
    // The one branch of regenerate that the stale-file fallback cannot cover,
    // because nothing throws: generatePdf silently omits an image whose file is
    // gone, so the render SUCCEEDS and the rename then destroys a document that
    // had more pictures in it than the new one. Only the log says so.
    //
    // Untested until now for want of an observable logger, which this file
    // gained for the fallback diagnosis above.
    fs.writeFileSync(storedPath, "%PDF stale");
    store = {
      pdfPath: storedPath,
      pdfRevision: 1,
      pdfLayoutVersion: PDF_LAYOUT_VERSION,
      pdfProjectName: documentProjectName,
      revision: 2,
      projectName: "Perry's - Katy",
    };
    documentRevision = 2;
    documentFindings = [
      { screenshotPath: path.join(pdfsDir, "gone.jpg") },
      { screenshotPath: null },
    ];

    await ensureFreshPdf(5);

    expect(generatePdf).toHaveBeenCalledTimes(1);
    // The two reasons are counted apart, and the zero is asserted rather than
    // omitted: a version that summed them into one number reads identically on
    // this fixture, and the message an operator acts on would then say "missing"
    // about a file sitting on disk.
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({
        missingScreenshots: 1,
        unreadableScreenshots: 0,
        totalFindings: 2,
      }),
      expect.stringContaining("without some screenshots"),
    );
  });

  it("records the new revision only after the rename, never before", async () => {
    store = {
      pdfPath: storedPath,
      pdfRevision: 1,
      pdfLayoutVersion: PDF_LAYOUT_VERSION,
      pdfProjectName: documentProjectName,
      revision: 2,
      projectName: "Perry's - Katy",
    };
    renderBehaviour = "throw";

    await ensureFreshPdf(5);

    // A failed render must not leave the report marked as freshly rendered:
    // that is the one state the pdf_revision column exists to make
    // unreachable, because nothing would ever try again.
    expect(updates).toHaveLength(0);
  });
});

describe("two people downloading the same stale report at once", () => {
  it("renders once and hands both callers the same file", async () => {
    fs.writeFileSync(storedPath, "%PDF stale");
    store = {
      pdfPath: storedPath,
      pdfRevision: 1,
      pdfLayoutVersion: PDF_LAYOUT_VERSION,
      pdfProjectName: documentProjectName,
      revision: 2,
      projectName: "Perry's - Katy",
    };
    documentRevision = 2;

    let release!: () => void;
    renderGate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const first = ensureFreshPdf(5);
    const second = ensureFreshPdf(5);
    release();
    const [a, b] = await Promise.all([first, second]);

    expect(a).toBe(storedPath);
    expect(b).toBe(storedPath);
    // Two renders would race onto one path. The rename keeps the file itself
    // intact either way, but the second render is pure waste on a request
    // someone is waiting on.
    expect(generatePdf).toHaveBeenCalledTimes(1);
  });

  it("never hands a caller an in-flight render of an OLDER revision", async () => {
    // The bug this loop exists for, and a single PM can hit it without trying:
    // click Download (pdfkit starts, takes seconds), spot a typo, save the fix,
    // click Download again inside that window. The map is keyed on report id
    // alone, so returning the in-flight promise handed back the un-fixed
    // document, stamped with the old revision, with nothing raised anywhere.
    //
    // The previous single-flight test only ever had two callers wanting the
    // SAME revision, so it enshrined the wrong invariant.
    fs.writeFileSync(storedPath, "%PDF stale");
    store = {
      pdfPath: storedPath,
      pdfRevision: 1,
      pdfLayoutVersion: PDF_LAYOUT_VERSION,
      pdfProjectName: documentProjectName,
      revision: 2,
      projectName: "Perry's - Katy",
    };
    documentRevision = 2;

    let release!: () => void;
    renderGate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const first = ensureFreshPdf(5);
    // Wait until the first render is genuinely under way before the edit lands.
    // Without this both calls read the state after the bump, both see revision
    // 3, and the test proves nothing: it was green against the old code too.
    while (renderTargets.length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }

    // The edit lands while the first render is still gated.
    store.revision = 3;
    documentRevision = 3;
    const second = ensureFreshPdf(5);

    release();
    renderGate = null;
    await Promise.all([first, second]);

    // Two renders, not one: the second caller observed revision 3 and must not
    // adopt the revision-2 render it found in flight. With the old code this
    // was 1.
    expect(generatePdf).toHaveBeenCalledTimes(2);
    // And what is recorded is the newer revision, so the file is not left
    // marked fresh at the older one.
    expect(updates.at(-1)).toEqual({
      pdfPath: storedPath,
      pdfRevision: 3,
      pdfLayoutVersion: PDF_LAYOUT_VERSION,
      pdfProjectName: documentProjectName,
    });
  });

  it("lets a later download render again rather than reusing a settled promise", async () => {
    // The in-flight entry has to be removed when the work finishes. Leaving it
    // would pin the first result for ever, so the next edit would never reach
    // the file.
    store = {
      pdfPath: storedPath,
      pdfRevision: 1,
      pdfLayoutVersion: PDF_LAYOUT_VERSION,
      pdfProjectName: documentProjectName,
      revision: 2,
      projectName: "Perry's - Katy",
    };
    documentRevision = 2;
    await ensureFreshPdf(5);

    store.revision = 3;
    documentRevision = 3;
    await ensureFreshPdf(5);

    expect(generatePdf).toHaveBeenCalledTimes(2);
    expect(updates.at(-1)).toEqual({
      pdfPath: storedPath,
      pdfRevision: 3,
      pdfLayoutVersion: PDF_LAYOUT_VERSION,
      pdfProjectName: documentProjectName,
    });
  });
});

describe("when the render cannot be done at all", () => {
  it("serves the stale file rather than failing the download", async () => {
    fs.writeFileSync(storedPath, "%PDF stale but real");
    store = {
      pdfPath: storedPath,
      pdfRevision: 1,
      pdfLayoutVersion: PDF_LAYOUT_VERSION,
      pdfProjectName: documentProjectName,
      revision: 2,
      projectName: "Perry's - Katy",
    };
    renderBehaviour = "throw";

    const result = await ensureFreshPdf(5);

    // The revision printed on that file tells the reader which revision it is,
    // which is what makes serving it honest rather than merely convenient.
    expect(result).toBe(storedPath);
    expect(fs.readFileSync(storedPath, "utf8")).toBe("%PDF stale but real");
  });

  it("returns null when the render fails and there is nothing to fall back to", async () => {
    store = {
      pdfPath: null,
      pdfRevision: null,
      pdfLayoutVersion: null,
      pdfProjectName: documentProjectName,
      revision: 1,
      projectName: "Perry's - Katy",
    };
    renderBehaviour = "throw";

    expect(await ensureFreshPdf(5)).toBeNull();
  });

  it("returns null when the report's rows have gone missing mid-render", async () => {
    store = {
      pdfPath: null,
      pdfRevision: null,
      pdfLayoutVersion: null,
      pdfProjectName: documentProjectName,
      revision: 1,
      projectName: "Perry's - Katy",
    };
    documentExists = false;

    expect(await ensureFreshPdf(5)).toBeNull();
    expect(generatePdf).not.toHaveBeenCalled();
  });
});

/**
 * The Dropbox sweeper asks this before rendering anything, so that a push
 * nobody is waiting on never takes a render slot from a PM who is.
 *
 * Asserted HERE rather than only in the sweeper's own suite, and the difference
 * is the whole point. Over there the predicate is injected, so those tests prove
 * the sweeper obeys a boolean; they would pass just as happily against a
 * function that always returned false. This is the only place that proves the
 * boolean is connected to anything.
 */
describe("isRenderInFlight", () => {
  it("is false when nothing is being rendered", () => {
    expect(isRenderInFlight()).toBe(false);
  });

  it("is true for the duration of a render and false once it settles", async () => {
    store = {
      pdfPath: null,
      pdfRevision: null,
      pdfLayoutVersion: null,
      pdfProjectName: documentProjectName,
      revision: 1,
      projectName: "Perry's - Katy",
    };
    let openGate: () => void = () => {};
    renderGate = new Promise<void>((resolve) => {
      openGate = resolve;
    });

    const pending = ensureFreshPdf(5);
    await vi.waitFor(() => expect(isRenderInFlight()).toBe(true));

    openGate();
    await pending;

    // The second half matters as much as the first: a predicate that latches on
    // and never clears would stop the sweeper for the life of the process, and
    // nothing would report that reports had quietly stopped reaching the client.
    expect(isRenderInFlight()).toBe(false);
  });

  it("stays true while renders are queued behind the cap, and clears when they drain", async () => {
    // MAX_CONCURRENT_RENDERS is 2 and global, so a third render waits. The
    // sweeper must read that whole period as busy.
    //
    // Honest limit, stated rather than papered over: the `renderQueue.length`
    // half of isRenderInFlight cannot be isolated from the `activeRenders` half
    // through this module's public surface. The only state where the queue is
    // non-empty and the counter is zero lives inside the microtask between a
    // waiter being resolved and resuming. The clause is kept because
    // withRenderSlot decrements before it hands the slot over, so that window is
    // real; this test proves the pool as a whole, not that one clause.
    store = {
      pdfPath: null,
      pdfRevision: null,
      pdfLayoutVersion: null,
      pdfProjectName: documentProjectName,
      revision: 1,
      projectName: "Perry's - Katy",
    };
    let openGate: () => void = () => {};
    renderGate = new Promise<void>((resolve) => {
      openGate = resolve;
    });

    const pending = [1, 2, 3].map((id) => ensureFreshPdf(id));
    await vi.waitFor(() => expect(generatePdf).toHaveBeenCalledTimes(2));

    expect(isRenderInFlight()).toBe(true);

    openGate();
    await Promise.all(pending);

    expect(generatePdf).toHaveBeenCalledTimes(3);
    expect(isRenderInFlight()).toBe(false);
  });
});

describe("yielding to a person's render, at the boundary and not by prediction", () => {
  // WHY THE DIFFERENTIAL TABLE BELOW IS THE TEST, and not six independent
  // assertions.
  //
  // The Dropbox sweeper renders on a timer nobody is waiting on, so it has to
  // stay out of the way of a download. It used to do that by asking
  // `isRenderInFlight()` and giving up its whole pass, which is wrong in the
  // expensive direction: the overwhelmingly common delivery is a report whose
  // stored file is ALREADY fresh, and that answer comes off the cheap path
  // above without taking a render slot at all. So the sweeper was yielding to
  // protect a resource it was never going to touch.
  //
  // The fix could have been a predicate the sweeper consults first, and that is
  // the design two reviews rejected: "not fresh" is only an UPPER BOUND on
  // whether a render happens. It is true for a report whose decline is already
  // memoized, for one whose render is in flight for somebody else, and for one
  // whose document cannot be loaded, and none of those three renders anything.
  // A predicate is also read at a different moment from the render it predicts,
  // so an edit landing in between puts the sweeper into the slot queue it was
  // meant to stay out of.
  //
  // The hook is therefore evaluated where it cannot be wrong: synchronously,
  // immediately before the slot is taken. This table is what says so. It runs
  // each state twice, once measuring whether a render happens and once
  // measuring whether the hook fires, and asserts the two agree. A prediction
  // put back in place of the hook fails the memo row and the no-document row
  // without anyone having to think of them again.
  const reset = resetModuleState;

  /** The state four tests below share: the stored file is one revision behind. */
  const stageOneRevisionBehind = () => {
    fs.writeFileSync(storedPath, "%PDF stale");
    store = {
      pdfPath: storedPath,
      pdfRevision: 3,
      pdfLayoutVersion: PDF_LAYOUT_VERSION,
      pdfProjectName: documentProjectName,
      revision: 4,
      projectName: "Perry's - Katy",
    };
    documentRevision = 4;
  };

  const cases: Array<{
    name: string;
    renders: boolean;
    setUp: () => Promise<void> | void;
  }> = [
    {
      name: "the stored file is already fresh",
      renders: false,
      setUp: () => {
        fs.writeFileSync(storedPath, "%PDF existing");
        store = {
          pdfPath: storedPath,
          pdfRevision: 3,
          pdfLayoutVersion: PDF_LAYOUT_VERSION,
          pdfProjectName: documentProjectName,
          revision: 3,
          projectName: "Perry's - Katy",
        };
        documentRevision = 3;
      },
    },
    {
      name: "an edit has moved the revision past the rendered one",
      renders: true,
      setUp: () => {
        fs.writeFileSync(storedPath, "%PDF stale");
        store = {
          pdfPath: storedPath,
          pdfRevision: 3,
          pdfLayoutVersion: PDF_LAYOUT_VERSION,
          pdfProjectName: documentProjectName,
          revision: 4,
          projectName: "Perry's - Katy",
        };
        documentRevision = 4;
      },
    },
    {
      name: "the renderer moved and nothing would be dropped",
      renders: true,
      setUp: () => {
        fs.writeFileSync(storedPath, "%PDF drawn by an older renderer");
        store = {
          pdfPath: storedPath,
          pdfRevision: 4,
          pdfLayoutVersion: "a99999999999999e",
          pdfProjectName: documentProjectName,
          revision: 4,
          projectName: "Perry's - Katy",
        };
        documentRevision = 4;
      },
    },
    {
      name: "the stored file has gone off the disk",
      renders: true,
      setUp: () => {
        store = {
          pdfPath: storedPath,
          pdfRevision: 4,
          pdfLayoutVersion: PDF_LAYOUT_VERSION,
          pdfProjectName: documentProjectName,
          revision: 4,
          projectName: "Perry's - Katy",
        };
        documentRevision = 4;
      },
    },
    {
      name: "a decline for this exact state is already memoized",
      renders: false,
      setUp: async () => {
        // The memo is what makes this row impossible for a predicate to get
        // right: the row stays permanently stale on purpose, so "not fresh"
        // answers true for ever while nothing renders again.
        fs.writeFileSync(storedPath, "%PDF the good one, with photographs");
        store = {
          pdfPath: storedPath,
          pdfRevision: 4,
          pdfLayoutVersion: "a99999999999999e",
          pdfProjectName: documentProjectName,
          revision: 4,
          projectName: "Perry's - Katy",
        };
        documentRevision = 4;
        documentFindings = [{ screenshotPath: path.join(pdfsDir, "gone.jpg") }];
        // The render that records the decline. Measured after this point.
        await ensureFreshPdf(5);
        vi.mocked(generatePdf).mockClear();
      },
    },
    {
      name: "the report's document cannot be loaded",
      renders: false,
      setUp: () => {
        fs.writeFileSync(storedPath, "%PDF stale");
        store = {
          pdfPath: storedPath,
          pdfRevision: 3,
          pdfLayoutVersion: PDF_LAYOUT_VERSION,
          pdfProjectName: documentProjectName,
          revision: 4,
          projectName: "Perry's - Katy",
        };
        documentRevision = 4;
        documentExists = false;
      },
    },
  ];

  for (const testCase of cases) {
    it(`yields exactly when a render would happen: ${testCase.name}`, async () => {
      reset();
      await testCase.setUp();
      await ensureFreshPdf(5);
      const rendered = vi.mocked(generatePdf).mock.calls.length > 0;

      reset();
      await testCase.setUp();
      const result = await ensureFreshPdf(5, () => true);
      const yielded = result === RENDER_YIELDED;

      // Both halves asserted, not just their equality: a mutant that never
      // renders and never yields would satisfy equality alone.
      expect(rendered).toBe(testCase.renders);
      expect(yielded).toBe(rendered);
      // Nothing may be drawn on the pass that yielded, whatever it returned.
      if (yielded) expect(generatePdf).not.toHaveBeenCalled();
    });
  }

  it("asks the hook BEFORE taking a render slot, not from inside one", async () => {
    // THE MUTATION THIS EXISTS FOR, and no other test in this file can see it.
    // Moving the hook inside the slot, still before `generatePdf`, keeps every
    // other assertion true: nothing is drawn, the row is untouched, the
    // sentinel comes back. In production the bound hook is `isRenderInFlight`,
    // which from inside the slot observes THIS render's own entry, answers
    // true for ever, and the sweeper silently stops redrawing anything it
    // delivers. Measured as a surviving mutation by cross-model review.
    //
    // So the hook here answers the real predicate rather than a constant: on an
    // otherwise idle process it must see no render in flight, which is only
    // true if it is asked before the slot is taken.
    stageOneRevisionBehind();

    const seen: boolean[] = [];
    const result = await ensureFreshPdf(5, () => {
      seen.push(isRenderInFlight());
      return seen[seen.length - 1]!;
    });

    expect(seen).toEqual([false]);
    expect(result).toBe(storedPath);
    expect(generatePdf).toHaveBeenCalledTimes(1);
  });

  it("does not yield when the hook says no render is in flight", async () => {
    stageOneRevisionBehind();

    const result = await ensureFreshPdf(5, () => false);

    expect(result).toBe(storedPath);
    expect(generatePdf).toHaveBeenCalledTimes(1);
  });

  it("leaves the row untouched when it yields", async () => {
    // A yield must be indistinguishable from not having been called, because
    // the sweeper retries the report a minute later and anything stamped here
    // would describe a file that was never drawn.
    stageOneRevisionBehind();

    const result = await ensureFreshPdf(5, () => true);

    expect(result).toBe(RENDER_YIELDED);
    expect(updates).toHaveLength(0);
    expect(fs.readFileSync(storedPath, "utf8")).toBe("%PDF stale");
    // No temporary file left beside the target either: the hook fires before
    // anything is written, so the directory holds only the stored file.
    expect(fs.readdirSync(pdfsDir)).toEqual([path.basename(storedPath)]);
  });

  it("does not yield while waiting for somebody else's render of the same report", async () => {
    // The fourth case a predicate gets wrong, and the one that needs two
    // overlapping callers to stage. The waiter starts no render of its own: it
    // waits, re-reads, and finds the file another request just made fresh. A
    // predicate consulted before the wait would have yielded here and left the
    // report undelivered for a minute for no reason.
    stageOneRevisionBehind();

    let releaseRender = () => {};
    renderGate = new Promise<void>((resolve) => {
      releaseRender = resolve;
    });

    const personsDownload = ensureFreshPdf(5);
    // The hook answers true throughout, because a render really is in flight.
    const delivery = ensureFreshPdf(5, () => isRenderInFlight());
    releaseRender();

    expect(await personsDownload).toBe(storedPath);
    expect(await delivery).toBe(storedPath);
    // One render for two callers, and the second one never yielded.
    expect(generatePdf).toHaveBeenCalledTimes(1);
  });

  it("honours the hook's answer on every call, rather than an answer captured once", async () => {
    // WHAT THIS DOES NOT CLAIM, because the property does not exist. An earlier
    // version of this test was named "asks the hook again for a second attempt"
    // and asserted only that the hook was asked at all, which a version
    // sampling it once and reusing the value passes: measured, that mutation
    // survived all 45 tests here. The boundary is reached AT MOST ONCE per
    // call by construction, since an attempt either stands aside and returns or
    // renders and returns, so "asked again within a call" was never a real
    // property and no test can pin it.
    //
    // What IS real, and what a boolean parameter would have lost: the answer is
    // taken fresh on each call, so the same report can stand aside now and be
    // delivered a minute later without anything being re-created.
    let busy = false;
    const staleAgain = (revision: number) => {
      fs.writeFileSync(storedPath, "%PDF stale");
      store = {
        pdfPath: storedPath,
        pdfRevision: revision - 1,
        pdfLayoutVersion: PDF_LAYOUT_VERSION,
        pdfProjectName: documentProjectName,
        revision,
        projectName: "Perry's - Katy",
      };
      documentRevision = revision;
    };

    staleAgain(4);
    const delivered = await ensureFreshPdf(5, () => busy);

    busy = true;
    staleAgain(5);
    const stoodAside = await ensureFreshPdf(5, () => busy);

    expect(delivered).toBe(storedPath);
    expect(stoodAside).toBe(RENDER_YIELDED);
    // Both halves, so a mutant that always yields or never yields fails one of
    // them rather than passing on the pair.
    expect(generatePdf).toHaveBeenCalledTimes(1);
  });
});
