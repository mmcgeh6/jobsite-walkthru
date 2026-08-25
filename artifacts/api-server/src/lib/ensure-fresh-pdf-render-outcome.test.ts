import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import sharp from "sharp";
import { PDF_LAYOUT_VERSION } from "./pdf-layout-version";

/**
 * The rebuild guard against the REAL renderer, which is the only way to prove
 * the thing this design rests on: the guard and the renderer cannot disagree,
 * because there is only one answer and the renderer is the one that gives it.
 *
 * WHY THIS FILE EXISTS SEPARATELY FROM `ensure-fresh-pdf.test.ts`. That file
 * fakes `pdf-generator`, which is right for what it tests, thirty-two state
 * transitions that would each cost a real render. But a fake answers with
 * whatever the fixture says, so against it the guard would pass just as well if
 * it went back to deciding from `fs.existsSync` beforehand. `vi.mock` is
 * file-scoped, so the only way to run the real renderer is a second file.
 *
 * THE CASE THAT SEPARATES THE TWO DESIGNS is a screenshot that is PRESENT and
 * cannot be drawn. `existsSync` says that file is fine; the render drops its
 * picture. Every test here is built on that difference, because a test using an
 * ABSENT file passes under both designs and proves nothing about the change.
 */

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-pdf-real-"));
process.env.DATA_DIR = tempDir;

interface Store {
  pdfPath: string | null;
  pdfRevision: number | null;
  pdfLayoutVersion: string | null;
  pdfProjectName: string | null;
  revision: number;
  projectName: string;
}

let store: Store | null = null;
const updates: Array<Record<string, unknown>> = [];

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

let documentRevision = 1;
let documentFindings: Array<{ screenshotPath: string | null }> = [];

vi.mock("./report-document", () => ({
  loadReportDocument: vi.fn(async () => ({
    reportId: 5,
    projectName: "Perry's - Katy",
    walkthroughDate: null,
    summary: "A kitchen walkthrough.",
    overallStatus: "NOT READY" as const,
    actionItemsForGc: [],
    findings: documentFindings.map((finding, index) => ({
      displayOrder: index + 1,
      timestamp: "00:00:10",
      title: `Finding ${index + 1}`,
      location: "Main kitchen line",
      description: "Something is not ready.",
      status: "NOT READY" as const,
      trade: "Millwork",
      screenshotPath: finding.screenshotPath,
      addedOn: "2026-08-24",
    })),
    revision: documentRevision,
    updatedAt: new Date("2026-02-01T00:00:00Z"),
  })),
}));

vi.mock("./logger", () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

const { ensureFreshPdf, clearDeclinedRenderMemo } =
  await import("./ensure-fresh-pdf");
const { logger } = await import("./logger");

const pdfsDir = path.join(tempDir, "uploads", "pdfs");
const storedPath = path.join(pdfsDir, "report-5.pdf");
const STORED_BYTES = "%PDF the delivered one, with photographs";

let wholeJpeg: Buffer;

beforeEach(async () => {
  // Module state that outlives one test. Every fixture here is report 5 at
  // revision 1 under one jobsite name, so without this the first decline
  // answers every later test's first call.
  clearDeclinedRenderMemo();
  updates.length = 0;
  documentRevision = 1;
  documentFindings = [];
  vi.mocked(logger.warn).mockClear();
  vi.mocked(logger.error).mockClear();
  fs.mkdirSync(pdfsDir, { recursive: true });
  for (const entry of fs.readdirSync(pdfsDir)) {
    fs.rmSync(path.join(pdfsDir, entry), { recursive: true, force: true });
  }
  fs.writeFileSync(storedPath, STORED_BYTES);
  wholeJpeg = await sharp({
    create: {
      width: 160,
      height: 120,
      channels: 3,
      background: { r: 200, g: 40, b: 40 },
    },
  })
    .jpeg()
    .toBuffer();
});

afterAll(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

/** A screenshot that exists, opens in pdfkit, and is half a picture. */
function writeTruncated(name: string): string {
  const at = path.join(pdfsDir, name);
  fs.writeFileSync(at, wholeJpeg.subarray(0, Math.floor(wholeJpeg.length / 2)));
  return at;
}

function writeWhole(name: string): string {
  const at = path.join(pdfsDir, name);
  fs.writeFileSync(at, wholeJpeg);
  return at;
}

/** Stale on the RENDERER axis alone: same revision, same name, old digest. */
function rendererOnlyStaleness(): void {
  store = {
    pdfPath: storedPath,
    pdfRevision: 1,
    pdfLayoutVersion: "an-older-build",
    pdfProjectName: "Perry's - Katy",
    revision: 1,
    projectName: "Perry's - Katy",
  };
  documentRevision = 1;
}

describe("the rebuild guard, against the real renderer", () => {
  /**
   * THE TEST THE WHOLE CHANGE IS FOR.
   *
   * The file is present, so a guard deciding from `fs.existsSync` beforehand
   * calls it fine and lets the rebuild through, and the rename then puts a
   * document with one fewer photograph over the one a general contractor
   * already has. Reverting to that guard turns this test red and nothing else
   * in the repository notices.
   */
  it("declines when a present screenshot cannot be drawn", async () => {
    rendererOnlyStaleness();
    documentFindings = [{ screenshotPath: writeTruncated("frame_1.jpg") }];

    const result = await ensureFreshPdf(5);

    expect(result).toBe(storedPath);
    expect(fs.readFileSync(storedPath, "utf8")).toBe(STORED_BYTES);
    // Nothing stamped, so the report stays stale and rebuilds the moment the
    // picture is repaired or a PM edits it.
    expect(updates).toHaveLength(0);
    // The render happened and was discarded, so nothing may be left beside it.
    expect(fs.readdirSync(pdfsDir).sort()).toEqual([
      "frame_1.jpg",
      "report-5.pdf",
    ]);
    // Counted as unreadable, never as missing. The file is right there, and
    // telling an operator it is missing sends them after an extraction failure
    // that did not happen.
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        missingScreenshots: 0,
        unreadableScreenshots: 1,
      }),
      expect.stringContaining("declined to replace"),
    );
  });

  /**
   * ONE BAD PICTURE OUT OF SEVERAL, which is the shape a real report has.
   *
   * Every other test here uses a single finding, and with one finding "some
   * pictures were dropped" and "every picture was dropped" are the same
   * sentence. Measured: with only single-finding fixtures, changing the decline
   * condition from `> 0` to `=== document.findings.length` passes the entire
   * api-server suite, and that mutant is a five-finding report losing one
   * screenshot and having its delivered PDF replaced anyway, which is exactly
   * the loss this branch exists to prevent.
   */
  it("declines when only ONE of several pictures cannot be drawn", async () => {
    rendererOnlyStaleness();
    documentFindings = [
      { screenshotPath: writeWhole("frame_1.jpg") },
      { screenshotPath: writeTruncated("frame_2.jpg") },
      { screenshotPath: writeWhole("frame_3.jpg") },
    ];

    const result = await ensureFreshPdf(5);

    expect(result).toBe(storedPath);
    expect(fs.readFileSync(storedPath, "utf8")).toBe(STORED_BYTES);
    expect(updates).toHaveLength(0);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        missingScreenshots: 0,
        unreadableScreenshots: 1,
        totalFindings: 3,
      }),
      expect.stringContaining("declined to replace"),
    );
  });

  /**
   * THE DECLINE IS REMEMBERED, so the next download does not render again to
   * reach the same conclusion.
   *
   * Without this the cost is not "an extra stat": a report that will always
   * decline pays a whole pdfkit render on every single download, for ever, and
   * throws it away. Four independent reviews landed on this.
   *
   * The render is counted through the warning, because the renderer is real
   * here. One warning means one render; the second call answered from the memo
   * without touching pdfkit.
   */
  it("does not render again on the next download of a declining report", async () => {
    rendererOnlyStaleness();
    documentFindings = [{ screenshotPath: writeTruncated("frame_1.jpg") }];

    const first = await ensureFreshPdf(5);
    const second = await ensureFreshPdf(5);

    expect(first).toBe(storedPath);
    expect(second).toBe(storedPath);
    expect(fs.readFileSync(storedPath, "utf8")).toBe(STORED_BYTES);
    // COUNTED BY MESSAGE, not by total calls. `logger` is one mock shared with
    // the renderer, and a single render emits two warnings: the renderer's
    // "could not be read" and this module's decline. A bare call count reads 2
    // for one render and would have called this test green with the memo
    // deleted. Measured while writing it.
    const declines = vi
      .mocked(logger.warn)
      .mock.calls.filter((call) => /declined to replace/.test(String(call[1])));
    expect(declines).toHaveLength(1);
  });

  /**
   * THE MEMO IS NOT TRUSTED ON ITS OWN. It says "the stored file was better",
   * which is a claim about two things, and one of them can vanish.
   *
   * Measured as a survivor before this existed: returning `state.pdfPath`
   * straight from the memo, without re-checking that the file is still there,
   * passed everything. That mutant hands the download route a path to a file
   * that is gone, on a report that then never renders again for the life of the
   * process.
   */
  it("renders again if the stored file vanishes after a decline", async () => {
    rendererOnlyStaleness();
    documentFindings = [{ screenshotPath: writeWhole("frame_1.jpg") }];
    // Decline first, on a truncated picture, so the memo is set.
    documentFindings = [{ screenshotPath: writeTruncated("frame_1.jpg") }];
    await ensureFreshPdf(5);
    expect(fs.readFileSync(storedPath, "utf8")).toBe(STORED_BYTES);

    // Now the stored file goes, and the picture is repaired in the same breath.
    fs.rmSync(storedPath, { force: true });
    documentFindings = [{ screenshotPath: writeWhole("frame_1.jpg") }];

    const result = await ensureFreshPdf(5);

    expect(result).toBe(storedPath);
    expect(fs.existsSync(storedPath)).toBe(true);
    expect(fs.readFileSync(storedPath).subarray(0, 4).toString()).toBe("%PDF");
  });

  /**
   * And it stops being remembered the moment the answer could differ. A content
   * edit is the case the decline never applied to anyway, so the memo must not
   * be what keeps the edit out of the document.
   */
  it("renders again once the content moves, despite an earlier decline", async () => {
    rendererOnlyStaleness();
    documentFindings = [{ screenshotPath: writeTruncated("frame_1.jpg") }];
    await ensureFreshPdf(5);
    expect(fs.readFileSync(storedPath, "utf8")).toBe(STORED_BYTES);

    store!.revision = 2;
    documentRevision = 2;

    const result = await ensureFreshPdf(5);

    expect(result).toBe(storedPath);
    expect(fs.readFileSync(storedPath, "utf8")).not.toBe(STORED_BYTES);
    expect(updates).toHaveLength(1);
  });

  /**
   * The control. Without it, a guard that declined on every renderer-only
   * rebuild would pass the test above, and this feature would be "never rebuild
   * anything" wearing a disguise.
   */
  it("rebuilds when every screenshot draws", async () => {
    rendererOnlyStaleness();
    documentFindings = [{ screenshotPath: writeWhole("frame_1.jpg") }];

    const result = await ensureFreshPdf(5);

    expect(result).toBe(storedPath);
    expect(fs.readFileSync(storedPath, "utf8")).not.toBe(STORED_BYTES);
    expect(fs.readFileSync(storedPath).subarray(0, 4).toString()).toBe("%PDF");
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      pdfLayoutVersion: PDF_LAYOUT_VERSION,
    });
  });

  /**
   * The rule the decline must not swallow. When the CONTENT moved, the new
   * document says something the old one does not, and a lost photograph is a
   * smaller loss than a report that contradicts the app.
   */
  it("rebuilds anyway when the content moved, even with a picture it cannot draw", async () => {
    rendererOnlyStaleness();
    store!.revision = 2;
    documentRevision = 2;
    documentFindings = [{ screenshotPath: writeTruncated("frame_1.jpg") }];

    const result = await ensureFreshPdf(5);

    expect(result).toBe(storedPath);
    expect(fs.readFileSync(storedPath, "utf8")).not.toBe(STORED_BYTES);
    expect(updates).toHaveLength(1);
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ unreadableScreenshots: 1 }),
      expect.stringContaining("without some screenshots"),
    );
  });

  /**
   * `FF D8 FF D9` carries both markers, so the predicate the renderer runs
   * accepts it, and pdfkit then refuses it for having no start-of-frame marker.
   * Under the design this replaced, that combination is what let a guard say
   * "fine" about a picture the render lost.
   *
   * Here the guard hears about it, because it asks the render.
   */
  it("declines on a file that passes the marker check and not the renderer", async () => {
    rendererOnlyStaleness();
    const at = path.join(pdfsDir, "frame_1.jpg");
    fs.writeFileSync(at, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    documentFindings = [{ screenshotPath: at }];

    const result = await ensureFreshPdf(5);

    expect(result).toBe(storedPath);
    expect(fs.readFileSync(storedPath, "utf8")).toBe(STORED_BYTES);
    expect(updates).toHaveLength(0);
  });
});
