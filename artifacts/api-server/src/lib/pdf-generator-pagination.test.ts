import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import zlib from "zlib";
import { generatePdf } from "./pdf-generator";
import type { ReportDocument } from "./report-document";

// Regression: ISSUE-001 - the page footer appended a blank page per page.
// Found by /qa on 2026-08-05.
// Report: .gstack/qa-reports/qa-report-127-0-0-1-2026-08-05.md
//
// What this file protects: how many pages the general contractor's deliverable
// actually has, and that none of them is blank.
//
// Its two siblings both open by saying that asserting on rendered PDF bytes
// needs a harness nobody wanted to build, and then test pure functions instead.
// That was the gap this bug lived in for the entire life of the codebase. The
// footer is drawn at `height - 18`, which is inside the 60pt bottom margin, so
// pdfkit's `text()` treated every footer write as an overflow and started a new
// page for it. Each footer then landed on the page it had just created rather
// than on the one `switchToPage` had selected. A three-page report shipped as
// six pages: three with the content and no footer, three blank ones carrying
// footers numbered "Page 1..3 of 3" while sitting fourth, fifth and sixth.
//
// Nothing cheaper could have caught it. `pageCount` is read once before the
// loop, so the numbering stayed internally consistent; every pure-function test
// above still passes on the broken renderer, and so does every route test,
// because the bytes are only ever streamed, never counted.
//
// The harness needed is small, and deliberately uses no parser: a PDF's page
// tree carries `/Type /Pages ... /Count N` uncompressed, and each page's drawing
// commands are a FlateDecode stream that node's own zlib inflates. Adding a PDF
// parsing dependency for this would sit under the 24h `minimumReleaseAge` and
// rewrite `pnpm-workspace.yaml` (see CLAUDE.md), for two numbers.

function pageCount(pdf: Buffer): number {
  const raw = pdf.toString("latin1");
  const match = raw.match(/\/Type\s*\/Pages[\s\S]{0,400}?\/Count\s+(\d+)/);
  if (!match) throw new Error("no page tree found in the rendered PDF");
  return Number(match[1]);
}

/**
 * Inflated byte length of every page's drawing commands, in file order.
 *
 * The gap this measures is not subtle. Rendering the four-finding report used
 * by local QA, the three real pages inflate to 5416, 4109 and 3889 bytes while
 * a page carrying nothing but the footer bar and one line of 8pt text inflates
 * to 322. Any floor between those two clusters separates them; 1000 is used
 * below because it is an order of magnitude clear of the blank page and still
 * far under the smallest page that has a finding on it.
 */
function pageStreamSizes(pdf: Buffer): number[] {
  const raw = pdf.toString("latin1");
  const sizes: number[] = [];
  const opener = /stream\r?\n/g;
  let match: RegExpExecArray | null;
  while ((match = opener.exec(raw)) !== null) {
    const start = match.index + match[0].length;
    const end = raw.indexOf("endstream", start);
    if (end < 0) continue;
    try {
      sizes.push(
        zlib.inflateSync(Buffer.from(raw.slice(start, end), "latin1")).length,
      );
    } catch {
      // Not a deflate stream (an embedded image, a font). Only the page
      // content streams matter here and pdfkit always deflates those.
    }
  }
  return sizes;
}

const baseDocument: ReportDocument = {
  reportId: 1,
  projectName: "Hudson House - River Oaks",
  walkthroughDate: "2026-07-27",
  summary: "Kitchen walkthrough.",
  overallStatus: "PARTIALLY READY",
  actionItemsForGc: ["Confirm the countertop material."],
  findings: [
    {
      displayOrder: 1,
      timestamp: "00:01:12",
      title: "Countertop material replacement",
      location: "Main kitchen line",
      description: "The specified quartz has been substituted with laminate.",
      status: "NOT READY",
      trade: "Millwork",
      screenshotPath: null,
    },
  ],
  revision: 1,
  updatedAt: new Date("2026-08-05T12:00:00Z"),
};

/** Enough findings to run the document past one page. */
function manyFindings(count: number): ReportDocument {
  return {
    ...baseDocument,
    findings: Array.from({ length: count }, (_, index) => ({
      ...baseDocument.findings[0],
      displayOrder: index + 1,
      title: `Finding number ${index + 1}`,
      description:
        "The specified assembly was substituted for one that does not meet " +
        "the health department requirement for a food preparation surface, " +
        "and has to be replaced before the inspection can be scheduled.",
    })),
  };
}

let tmpDir: string;

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pdf-pagination-"));
});

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function render(document: ReportDocument, name: string): Promise<Buffer> {
  const out = path.join(tmpDir, name);
  await generatePdf(document, out);
  return fs.readFileSync(out);
}

describe("generatePdf pagination", () => {
  // The sharpest form of the regression. One short finding cannot legitimately
  // fill a Letter page, so the correct answer is 1 and can never drift with a
  // layout tweak. The broken renderer returned 2: the content, then a blank
  // page holding the footer that belonged on it.
  it("renders a report that fits on one page as exactly one page", async () => {
    const pdf = await render(baseDocument, "single.pdf");
    expect(pageCount(pdf)).toBe(1);
  });

  // The multi-page case, asserted without hardcoding a page count that a
  // layout change would legitimately move. Every page must carry drawing
  // commands; a footer-only page does not.
  it("leaves no page holding nothing but a footer", async () => {
    const pdf = await render(manyFindings(9), "many.pdf");
    const sizes = pageStreamSizes(pdf);

    expect(sizes.length).toBeGreaterThan(1);
    expect(sizes.length).toBe(pageCount(pdf));
    for (const size of sizes) {
      expect(size).toBeGreaterThan(1000);
    }
  });

  // The two above are the whole set on purpose. A third case asserting that
  // page counts "do not double" reads well and proves nothing: the broken
  // renderer had a content-stream per page and a self-consistent page tree, so
  // every shape-of-the-document assertion passes on it too. What separates the
  // two renderers is a page total that cannot drift (one short finding is one
  // page) and a page with nothing drawn on it. Padding this file with a third
  // test would only make the suite look more thorough than it is.
});
