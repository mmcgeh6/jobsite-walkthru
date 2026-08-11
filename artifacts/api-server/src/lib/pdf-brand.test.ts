import { describe, it, expect } from "vitest";
import fs from "fs";
import zlib from "zlib";
import os from "os";
import path from "path";
import { generatePdf, HEADER_TEXT_WIDTH, MARK_X } from "./pdf-generator";
import PDFDocument from "pdfkit";
import { TME_MARK_PNG, TME_MARK_PNG_BASE64 } from "./brand-mark";
import type { ReportDocument } from "./report-document";

/**
 * What this file protects: Texas Metal's mark actually reaching the page, at a
 * size worth printing, without shoving anything else off it.
 *
 * THE HOLLOW VERSIONS OF THIS FILE, named so they do not get written. All three
 * were proposed and rejected:
 *
 *  - `expect(pdf).toContain("/Subtype /Image")`. Passes on any report that has
 *    a finding SCREENSHOT, which most fixtures do, and keeps passing with the
 *    logo call deleted. Every fixture here therefore has zero screenshots, so
 *    exactly one image can exist and its identity is not in question.
 *  - Spying on `doc.image` and asserting the arguments. That asserts the call
 *    shape, not the outcome: it passes when the bytes are corrupt, when the
 *    mark is drawn two points wide, and when it is drawn off the page.
 *  - Asserting page count alone. The renderer's own review already called this
 *    degenerate: a mark shrunk to nothing satisfies it perfectly.
 *
 * So this reads the emitted PDF: the image object's own dictionary for what was
 * embedded, and the page content stream's transform matrix for how big it was
 * actually drawn and where. Those two are what a reader sees.
 */

const NO_SCREENSHOTS: ReportDocument = {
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
      addedOn: "2026-07-27",
    },
  ],
  revision: 1,
  updatedAt: new Date("2026-08-05T12:00:00Z"),
};

async function render(document: ReportDocument): Promise<Buffer> {
  const out = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), "pdf-brand-")),
    "report.pdf",
  );
  await generatePdf(document, out);
  return fs.readFileSync(out);
}

/** Image XObjects, read from their own dictionaries rather than guessed at. */
function imageObjects(pdf: Buffer): { width: number; height: number }[] {
  const raw = pdf.toString("latin1");
  const found: { width: number; height: number }[] = [];
  const re = /\/Subtype\s*\/Image/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw))) {
    // The dictionary opens before the marker and closes after it.
    const open = raw.lastIndexOf("<<", m.index);
    const close = raw.indexOf(">>", m.index);
    if (open < 0 || close < 0) continue;
    const dict = raw.slice(open, close);
    const w = /\/Width\s+(\d+)/.exec(dict);
    const h = /\/Height\s+(\d+)/.exec(dict);
    // pdfkit emits an /SMask as its own image XObject carrying the alpha
    // channel. It has no /Width of its own in some encoders; skip anything we
    // cannot measure rather than counting it as a second logo.
    if (w && h) found.push({ width: Number(w[1]), height: Number(h[1]) });
  }
  return found;
}

/**
 * How big the image was actually DRAWN, in points, and where.
 *
 * pdfkit positions an image with `q <w> 0 0 <h> <x> <y> cm /IN Do Q`. The `cm`
 * operands are the drawn size and origin in points, which is the number a
 * reader perceives; `/Width` in the dictionary is only the pixel count of the
 * source. Asserting the second and calling it the first is how a mark shrunk to
 * two points passes a test about legibility.
 */
function drawnImagePlacements(pdf: Buffer) {
  const raw = pdf.toString("latin1");
  const placements: { w: number; h: number; x: number; y: number }[] = [];
  const opener = /stream\r?\n/g;
  let match: RegExpExecArray | null;
  while ((match = opener.exec(raw)) !== null) {
    // Page content is deflated, so this cannot be read off the raw bytes. The
    // dictionary sits immediately before the keyword; skip the streams that are
    // themselves images or font subsets, which are also FlateDecode.
    const dictStart = raw.lastIndexOf("<<", match.index);
    const dict = dictStart < 0 ? "" : raw.slice(dictStart, match.index);
    if (/\/Subtype\s*\/Image|\/Type\s*\/Font/.test(dict)) continue;

    const start = match.index + match[0].length;
    const end = raw.indexOf("endstream", start);
    if (end < 0) continue;
    let content: string;
    try {
      content = zlib
        .inflateSync(Buffer.from(raw.slice(start, end), "latin1"))
        .toString("latin1");
    } catch {
      continue;
    }
    // The height operand is NEGATIVE. pdfkit flips the page with a leading
    // `1 0 0 -1 0 792 cm`, so an image lands as `88.1 0 0 -90 462 120 cm`.
    // A regex that only accepts digits silently matches nothing here, which
    // reads as "no image drawn" rather than as a broken instrument.
    const re =
      /(-?[\d.]+) 0 0 (-?[\d.]+) (-?[\d.]+) (-?[\d.]+) cm\s*\/[A-Za-z0-9]+ Do/g;
    let cm: RegExpExecArray | null;
    while ((cm = re.exec(content))) {
      placements.push({
        w: Math.abs(Number(cm[1])),
        h: Math.abs(Number(cm[2])),
        x: Number(cm[3]),
        y: Number(cm[4]),
      });
    }
  }
  return placements;
}

/**
 * Visible text of page 1, decoded from the hex strings in its drawing commands.
 *
 * Needed because the interesting assertion is what the CLAMP did, and the clamp
 * is only observable in the text: pdfkit appends an ellipsis to a string it had
 * to cut. Position assertions cannot see it.
 */
function pageOneStream(pdf: Buffer): string {
  const raw = pdf.toString("latin1");
  const opener = /stream\r?\n/g;
  let match: RegExpExecArray | null;
  while ((match = opener.exec(raw)) !== null) {
    const dictStart = raw.lastIndexOf("<<", match.index);
    const dict = dictStart < 0 ? "" : raw.slice(dictStart, match.index);
    if (/\/Subtype\s*\/Image|\/Type\s*\/Font/.test(dict)) continue;
    const start = match.index + match[0].length;
    const end = raw.indexOf("endstream", start);
    if (end < 0) continue;
    try {
      const content = zlib
        .inflateSync(Buffer.from(raw.slice(start, end), "latin1"))
        .toString("latin1");
      return content;
    } catch {
      continue;
    }
  }
  return "";
}

/**
 * Each text run on page 1 with the baseline it was drawn at.
 *
 * Needed because "the date is still in the stream" does not prove the date is
 * still READABLE. If a wrapped project name lands on the same baseline, both
 * strings are present and the page is unreadable. The y is what settles it.
 *
 * pdfkit emits `1 0 0 1 <x> <y> Tm` before each run, inside a page it has
 * already flipped, so y counts up from the bottom.
 */
function textRuns(pdf: Buffer): { x: number; y: number; text: string }[] {
  const stream = pageOneStream(pdf);
  const runs: { x: number; y: number; text: string }[] = [];
  const re =
    /1 0 0 1 ([\d.]+) ([\d.]+) Tm[\s\S]*?\[((?:<[0-9a-fA-F]*>|[-\d.\s])*)\] TJ/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(stream))) {
    const text = [...m[3].matchAll(/<([0-9a-fA-F]+)>/g)]
      .map(([, hex]) => Buffer.from(hex, "hex").toString("latin1"))
      .join("");
    runs.push({ x: Number(m[1]), y: Number(m[2]), text });
  }
  return runs;
}

// The floor a reader can actually see. Picked from the legibility check, not
// back-filled from whatever the implementation happened to draw: below roughly
// an inch the near-square mark stops being a logo on a printed page.
const MIN_DRAWN_PT = 72;

describe("the brand mark on the client's PDF", () => {
  it("decodes as a PNG that pdfkit can embed", () => {
    // Catches a corrupt asset at CI time rather than at render time. It matters
    // more than it looks: a PNG that fails to inflate throws from inside an
    // async zlib callback, which is an uncaught exception rather than a caught
    // render failure, and it would take out the download path for every report.
    expect(TME_MARK_PNG.subarray(0, 8)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
    // Non-interlaced, 8-bit. Interlacing changes which decode path pdfkit takes.
    const ihdr = TME_MARK_PNG.indexOf("IHDR");
    expect(TME_MARK_PNG[ihdr + 12]).toBe(8); // bit depth
    expect(TME_MARK_PNG[ihdr + 16]).toBe(0); // interlace method
    expect(TME_MARK_PNG_BASE64).not.toContain("\n");
  });

  it("embeds the actual mark, at its actual dimensions", async () => {
    const pdf = await render(NO_SCREENSHOTS);
    const images = imageObjects(pdf);
    expect(images.length).toBeGreaterThanOrEqual(1);

    // Pinned to the committed asset's real size, not to a shape. An aspect
    // ratio check accepts a 1x1 placeholder scaled to 90pt: the PNG header
    // passes, the ratio passes, the placement passes, and Texas Metal's mark is
    // gone from the client's document with every test green.
    const source = await import("./brand-mark");
    const ihdr = source.TME_MARK_PNG.indexOf("IHDR") + 4;
    const srcWidth = source.TME_MARK_PNG.readUInt32BE(ihdr);
    const srcHeight = source.TME_MARK_PNG.readUInt32BE(ihdr + 4);

    expect(
      images.some((i) => i.width === srcWidth && i.height === srcHeight),
      `no embedded image matches the committed mark (${srcWidth}x${srcHeight}); got ${JSON.stringify(images)}`,
    ).toBe(true);
  });

  it("draws it big enough to read and inside the page", async () => {
    const pdf = await render(NO_SCREENSHOTS);
    const [placed] = drawnImagePlacements(pdf);
    expect(placed, "no image placement found in the page content").toBeTruthy();

    expect(
      Math.min(placed.w, placed.h),
      `drawn at ${placed.w}x${placed.h}pt, below the ${MIN_DRAWN_PT}pt floor`,
    ).toBeGreaterThanOrEqual(MIN_DRAWN_PT);

    // Inside the page on BOTH axes. Horizontal-only assertions pass happily on
    // a mark pushed off the top or bottom of the sheet.
    expect(placed.x).toBeGreaterThanOrEqual(0);
    expect(placed.x + placed.w).toBeLessThanOrEqual(612 - 60 + 0.5);
    // pdfkit flips the page, so the recorded origin is the BOTTOM edge of the
    // image in PDF user space and the top is origin + height.
    expect(placed.y).toBeGreaterThanOrEqual(0);
    expect(placed.y + placed.h).toBeLessThanOrEqual(792 + 0.5);
    // And clear of the text column beside it.
    expect(placed.x).toBeGreaterThan(400);
  });

  it("clamps a very long project name to one line instead of over the logo", async () => {
    // Measured before the fix: at 69 characters the name printed straight over
    // the mark, because an image does not change where pdfkit wraps text, and
    // at 76 it wrapped down onto the walkthrough date, which is drawn at a
    // fixed y and does not move out of the way. Narrowing the column alone
    // makes the SECOND failure more likely, so the clamp is the real fix.
    const long =
      "Perry's - Cypress Wood - Building 2 - North Elevation Mechanical Room and Loading Dock";
    expect(long.length).toBeGreaterThan(76);

    const pdf = await render({ ...NO_SCREENSHOTS, projectName: long });
    const text = [...pageOneStream(pdf).matchAll(/<([0-9a-fA-F]+)>/g)]
      .map(([, hex]) => Buffer.from(hex, "hex").toString("latin1"))
      .join("");

    // The clamp is observable: pdfkit marks a string it had to cut. The marker
    // is the WinAnsi ellipsis, byte 0x85, NOT U+2026 -- the PDF text is encoded
    // in the font's encoding, not in Unicode, so asserting the character you
    // typed finds nothing and reads as "the clamp did not fire".
    expect(text).toContain("\u0085");
    expect(
      text,
      "the full name was drawn, so it wrapped rather than being clamped",
    ).not.toContain(long);
    // Its beginning survives, so this is a clamp and not a dropped field.
    expect(text).toContain("Perry's - Cypress Wood");
    // And the row below it is genuinely a SEPARATE row. Asserting only that the
    // date string is present passes when a wrapped name lands on the same
    // baseline, which is the exact failure this clamp exists to prevent: both
    // strings would be in the stream, printed over each other.
    const runs = textRuns(pdf);
    const nameRun = runs.find((r) => r.text.includes("Perry's"));
    const dateRun = runs.find((r) => r.text.includes("Walkthrough Date"));
    expect(nameRun, "the project name was not drawn").toBeTruthy();
    expect(dateRun, "the walkthrough date was not drawn").toBeTruthy();
    expect(
      Math.abs(nameRun!.y - dateRun!.y),
      `name and date share baseline y=${nameRun!.y}, so they overprint`,
    ).toBeGreaterThan(10);

    // A wrap would add one text run to the header, so compare the count against
    // a short name rather than guessing a window around a baseline. An absolute
    // window is the wrong instrument here: the header rows are 18pt apart, so
    // any window wide enough to catch a wrapped second line also catches the
    // date row below, which is how the first version of this assertion failed
    // against correct output.
    const control = await render(NO_SCREENSHOTS);
    const headerRuns = (p: Buffer) =>
      textRuns(p).filter((r) => r.x === 60 && r.y > dateRun!.y - 1).length;
    expect(
      headerRuns(pdf),
      "the long name added a line to the page 1 header, so it wrapped",
    ).toBe(headerRuns(control));

    // The mark is untouched by any of that.
    const [placed] = drawnImagePlacements(pdf);
    expect(placed.x).toBeGreaterThan(400);

    // AND the surviving text physically stops before the mark. The clamp alone
    // does not give this: it caps the name at ONE line, at whatever width it
    // was handed, so a column widened back to the old 492 keeps every test
    // above green while printing the name straight across the logo. A mutation
    // that did exactly that survived the first version of this file.
    const drawn = text.slice(
      text.indexOf("Texas Metal Equipment") + "Texas Metal Equipment".length,
      text.indexOf("Walkthrough Date"),
    );
    const ruler = new PDFDocument({ size: "LETTER" });
    ruler.fontSize(13).font("Helvetica-Bold");
    const drawnWidth = ruler.widthOfString(drawn);
    expect(
      60 + drawnWidth,
      `the project name reaches x=${Math.round(60 + drawnWidth)}, past the mark at x=${MARK_X}`,
    ).toBeLessThanOrEqual(MARK_X);
    expect(drawnWidth).toBeLessThanOrEqual(HEADER_TEXT_WIDTH + 1);
  });

  it("prints the company name on page 1 at a legible contrast", async () => {
    // The page 1 wordmark used to reuse the footer's silver, which measures
    // 2.6:1 against white. It passes on the dark footer bar, which is why it
    // survived: the same constant is legible in one of its two homes.
    const luminance = ([r, g, b]: number[]) => {
      const lin = (c: number) => {
        const s = c / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
    };
    const contrast = (fg: number[], bg: number[]) => {
      const [a, b] = [luminance(fg), luminance(bg)].sort((x, y) => y - x);
      return (a + 0.05) / (b + 0.05);
    };

    expect(contrast([110, 110, 116], [255, 255, 255])).toBeGreaterThanOrEqual(
      4.5,
    );
    // The old value, kept as a witness: if someone reinstates it, this states
    // exactly what they have reintroduced.
    expect(contrast([160, 160, 168], [255, 255, 255])).toBeLessThan(4.5);

    // And the renderer actually uses it. Without this the two lines above are
    // arithmetic about two literals and would stay green with the call site
    // reverted to the illegible grey.
    const pdf = await render(NO_SCREENSHOTS);
    const fills = [
      // `scn`, not `rg`. pdfkit sets a colour space and fills through it, so a
      // regex written for the operator you would expect matches nothing and
      // reads as "the colour is never set".
      ...pageOneStream(pdf).matchAll(/([\d.]+) ([\d.]+) ([\d.]+) (?:scn|rg)/g),
    ].map((m) => m.slice(1, 4).map(Number));
    const near = (a: number[], b: number[]) =>
      a.every((v, i) => Math.abs(v - b[i]) < 0.01);
    const wanted = [110, 110, 116].map((c) => c / 255);
    expect(
      fills.some((f) => near(f, wanted)),
      "page 1 never sets the legible grey, so the wordmark is drawn in something else",
    ).toBe(true);
  });
});
