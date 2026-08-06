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
// has, that none of them is blank, and that the footer is on the page whose
// number it prints.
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
// rewrite `pnpm-workspace.yaml` (see CLAUDE.md), for three assertions.

/**
 * The floor that separates a page with real content from a footer-only page.
 *
 * Measured against the fixtures in this file, in inflated bytes of drawing
 * commands: `manyFindings(9)` renders as 7409, 7387, 7387 and 3164. The 3164 is
 * the sparsest page a real report can produce, the one carrying only the action
 * items. A page holding nothing but the footer bar and one line of 8pt text
 * inflates to 322. Any floor between those two clusters separates them; 1000
 * leaves roughly 3x headroom on each side.
 */
const MIN_CONTENT_STREAM_BYTES = 1000;

function pageCount(pdf: Buffer): number {
  const raw = pdf.toString("latin1");
  const match = raw.match(/\/Type\s*\/Pages[\s\S]{0,400}?\/Count\s+(\d+)/);
  if (!match) throw new Error("no page tree found in the rendered PDF");
  return Number(match[1]);
}

/**
 * Every page's inflated drawing commands, in file order.
 *
 * Selected structurally, by SKIPPING any stream whose own dictionary marks it as
 * an image or a font, rather than by assuming page content is the only thing
 * pdfkit deflates. It is not: PNG image data and embedded font subsets are both
 * FlateDecode, and only JPEG is DCTDecode. Every fixture here sets
 * `screenshotPath: null`, which is the one shape a real report never has, so an
 * "inflate everything" version passes today and turns red the moment somebody
 * writes a fixture with a PNG screenshot in it - reporting a page-count
 * mismatch that is really an embedded image.
 */
function pageStreams(pdf: Buffer): string[] {
  const raw = pdf.toString("latin1");
  const out: string[] = [];
  const opener = /stream\r?\n/g;
  let match: RegExpExecArray | null;
  while ((match = opener.exec(raw)) !== null) {
    // The object dictionary sits immediately before the `stream` keyword.
    const dictStart = raw.lastIndexOf("<<", match.index);
    const dict = dictStart < 0 ? "" : raw.slice(dictStart, match.index);
    if (
      /\/Subtype\s*\/Image|\/Type\s*\/Font|\/Subtype\s*\/\w*Type\w*/.test(dict)
    )
      continue;

    const start = match.index + match[0].length;
    const end = raw.indexOf("endstream", start);
    if (end < 0) continue;
    try {
      out.push(
        zlib
          .inflateSync(Buffer.from(raw.slice(start, end), "latin1"))
          .toString("latin1"),
      );
    } catch {
      // Not a deflate stream. A JPEG screenshot is DCTDecode and lands here.
    }
  }
  return out;
}

/**
 * The visible text of each page, recovered from its drawing commands.
 *
 * pdfkit writes text as `[ <hex> num <hex> ... ] TJ`, where the hex runs are
 * glyph ids from a subset font and the numbers are kerning. Concatenating the
 * hex and dropping the numbers is enough to read back an ASCII footer, which is
 * all this needs: without it, deleting the footer loop outright passes every
 * other assertion in this file, since a page with no footer is neither an extra
 * page nor a blank one.
 */
function pageTexts(pdf: Buffer): string[] {
  return pageStreams(pdf).map((stream) => {
    let text = "";
    for (const tj of stream.matchAll(/\[([^\]]*)\]\s*TJ/g)) {
      for (const hex of tj[1].matchAll(/<([0-9a-fA-F]*)>/g)) {
        text += Buffer.from(hex[1], "hex").toString("latin1");
      }
      text += "\n";
    }
    return text;
  });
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

let tmpDir: string | undefined;

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pdf-pagination-"));
});

afterAll(() => {
  // Guarded: if mkdtempSync above threw, tmpDir is undefined and an unguarded
  // rmSync throws ERR_INVALID_ARG_TYPE on top of the real failure. `force`
  // suppresses ENOENT, not argument validation.
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function render(document: ReportDocument, name: string): Promise<Buffer> {
  const out = path.join(tmpDir!, name);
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
    const sizes = pageStreams(pdf).map((stream) => stream.length);

    expect(sizes.length).toBeGreaterThan(1);
    expect(sizes.length).toBe(pageCount(pdf));
    for (const size of sizes) {
      expect(size).toBeGreaterThan(MIN_CONTENT_STREAM_BYTES);
    }
  });

  // The guarantee the other two only reach through a side effect. Both of them
  // pass with the footer loop deleted entirely, which was found by mutating it
  // out: a page with no footer at all is neither an extra page nor a blank one.
  // This is the one that fails when a footer goes missing or lands on the wrong
  // sheet, which is exactly what the bug did.
  it("puts a correctly numbered footer on every page", async () => {
    const pdf = await render(manyFindings(9), "footers.pdf");
    const texts = pageTexts(pdf);

    expect(texts.length).toBe(pageCount(pdf));
    texts.forEach((text, index) => {
      const stamp = text.match(/Page (\d+) of (\d+)/);
      expect(stamp, `page ${index + 1} carries no footer`).not.toBeNull();
      // The number printed has to be the page it is printed on. The broken
      // renderer numbered them 1..3 while they sat fourth, fifth and sixth.
      expect(Number(stamp![1])).toBe(index + 1);
      expect(Number(stamp![2])).toBe(texts.length);
    });
  });
});
