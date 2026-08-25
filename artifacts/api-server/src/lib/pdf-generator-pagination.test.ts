import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import zlib from "zlib";
import crypto from "crypto";
import sharp from "sharp";
import {
  generatePdf,
  drawnLabelY,
  MAX_FINDING_HEADING_LINES,
  MARK_X,
} from "./pdf-generator";
import type { ReportDocument } from "./report-document";

// Regression: the page footer appended a blank page per page. Found on
// 2026-08-05 by driving the running app in a browser, which is the only place
// it was visible: every unit test here passed against the doubled output.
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
 * FlateDecode, and only JPEG is DCTDecode.
 *
 * `findingsWithPhotos` below embeds a JPEG, which survives an "inflate
 * everything" version by accident: DCTDecode fails inflateSync and lands in the
 * catch. The `/Subtype /Image` skip is what a PNG fixture would need, and the
 * font-subset skip is load-bearing for every fixture in the file. This comment
 * used to say no fixture here had a screenshot at all, and predicted that
 * adding one would turn the helper red. The fixture arrived on 2026-08-06 and
 * the prediction was wrong, because it assumed PNG.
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

/**
 * Every drawn string with the coordinate it was drawn at, in draw order.
 *
 * pageTexts above recovers WHAT was printed and deliberately not WHERE, which is
 * all its three callers need. Card 86bb9wmw7 is a bug about where: a wrapped
 * heading and the badge painted over it produce exactly the same text.
 *
 * pdfkit emits `1 0 0 1 x y Tm` before each run, so tracking the most recent one
 * and attributing the next `TJ` to it is the whole parser. The y is PDF space,
 * which is bottom-up; `topDown` below converts.
 */
function textItems(pdf: Buffer): Array<{ x: number; y: number; text: string }> {
  const items: Array<{ x: number; y: number; text: string }> = [];
  for (const stream of pageStreams(pdf)) {
    let x = NaN;
    let y = NaN;
    const token = /1 0 0 1 (-?[\d.]+) (-?[\d.]+) Tm|\[([^\]]*)\]\s*TJ/g;
    let match: RegExpExecArray | null;
    while ((match = token.exec(stream)) !== null) {
      if (match[1] !== undefined) {
        x = Number(match[1]);
        y = Number(match[2]);
        continue;
      }
      let text = "";
      for (const hex of match[3].matchAll(/<([0-9a-fA-F]*)>/g)) {
        text += Buffer.from(hex[1], "hex").toString("latin1");
      }
      if (text.trim()) items.push({ x, y, text });
    }
  }
  return items;
}

/** Letter height, so a bottom-up PDF y reads as a distance from the top. */
const PAGE_HEIGHT = 792;
const topDown = (pdfY: number) => PAGE_HEIGHT - pdfY;

/**
 * The x the finding heading is drawn at, and nothing else is.
 *
 * The findings loop draws the heading at 66 and every other string in a finding
 * at 60, 104 or 110. Selecting heading lines by x rather than by matching their
 * text is what lets a WRAPPED heading be found, since its second line carries no
 * `#N` and no timestamp to match on.
 */
const FINDING_HEADING_X = 66;

/**
 * What a truncated heading ends with, as this file reads it back.
 *
 * pdfkit's `ellipsis: true` writes U+2026. The font is a WinAnsi standard
 * font, where U+2026 is byte 0x85, and `pageStreams` decodes with latin1, where
 * 0x85 is U+0085. So the marker arrives here as U+0085 and never as "...".
 */
const TRUNCATION_MARKER = "\u0085";

/**
 * The dark bar behind each finding heading: `60 cardY 492 height re`.
 *
 * Rectangles are drawn under pdfkit's flipped transform, so unlike text these
 * coordinates are already top-down and need no conversion.
 */
function findingBars(pdf: Buffer): Array<{ y: number; height: number }> {
  const bars: Array<{ y: number; height: number }> = [];
  for (const stream of pageStreams(pdf)) {
    for (const rect of stream.matchAll(/60 (-?[\d.]+) 492 (-?[\d.]+) re/g)) {
      bars.push({ y: Number(rect[1]), height: Number(rect[2]) });
    }
  }
  return bars;
}

/**
 * Every image placement, as the transform matrix pdfkit writes before drawing.
 *
 * `a` and `d` are the width and the (negated) height the image occupies in the
 * current frame. Nothing else in this file reads image geometry: `textItems`
 * parses text, `findingBars` parses the card rectangle. Without this, a test
 * about how big a picture prints has to proxy the answer through bar pitch or
 * page count, which is the hollow assertion this repository keeps writing down.
 *
 * ANCHOR ON THE `Do`, NOT ON THE FIRST `cm`. Every page's content stream OPENS
 * with pdfkit's own flip matrix, `1 0 0 -1 0 792 cm`, so a first-match regex
 * reports 1x1 for every image on the page. Measured while writing this.
 *
 * `y` IS THE BOTTOM EDGE for an unrotated image, top-down. Measured from the
 * brand mark, which sits at the very top of page 1 and reports y 120 with d 90,
 * so its top is 30. Text is not in this frame at all: `Tm` is written
 * un-flipped, which is what `topDown` exists to convert.
 *
 * IT IS NOT THE BOTTOM FOR EVERY ORIENTATION. Measured through the real
 * renderer, one finding, a 1920x1080 source at each EXIF orientation:
 *
 *   1 -> a,d,x,y =  295.2 -166.05     60  266.05   y is the bottom
 *   3 -> a,d,x,y =  295.2 -166.05 -235.2  100      x is negative
 *   6 -> a,d,x,y =    240    -135     60  100      y is the TOP
 *   7 -> a,d,x,y =   -240    -135    300  100      a is negative
 *   8 -> a,d,x,y =    240    -135   -180  235      x is negative
 *
 * Two consequences. `a` and `d` are in the pre-rotation frame for 5 to 8, so
 * `a` is not always the width on the page. And every value can be negative,
 * which is why this pattern accepts a sign on all four: an earlier version
 * required digits, so orientations 3, 7 and 8 matched nothing at all and an
 * assertion that no picture was drawn passed on a picture that was.
 */
function drawnImages(
  pdf: Buffer,
): Array<{ a: number; d: number; x: number; y: number }> {
  const out: Array<{ a: number; d: number; x: number; y: number }> = [];
  for (const stream of pageStreams(pdf)) {
    for (const m of stream.matchAll(
      /(-?[\d.]+) 0 0 (-?[\d.]+) (-?[\d.]+) (-?[\d.]+) cm\s*\/I\d+ Do/g,
    )) {
      out.push({
        a: Number(m[1]),
        d: Math.abs(Number(m[2])),
        x: Number(m[3]),
        y: Number(m[4]),
      });
    }
  }
  return out;
}

/**
 * Just the finding screenshots, which is not every image on the page.
 *
 * Texas Metal's mark is drawn on page 1 and matches the same pattern, so an
 * unfiltered count is 2 for a one-finding report.
 *
 * FILTERED BY EXCLUDING THE MARK, not by selecting the left margin. Those are
 * the same thing for an unrotated picture and are not the same thing at all
 * once EXIF orientation is in play: see the table above, where a rotated
 * screenshot is drawn at x = -235.2, 300 or -180. Selecting `x === 60` would
 * drop those, and it is the ABSENCE assertions that would then pass on a
 * picture that was drawn. The mark is a static asset with no orientation, so
 * its x is always MARK_X.
 */
function findingPhotos(
  pdf: Buffer,
): Array<{ a: number; d: number; x: number; y: number }> {
  return drawnImages(pdf).filter((image) => image.x !== MARK_X);
}

/**
 * A stable identity for a page's drawing commands.
 *
 * Hashed rather than stored whole: the golden below is five pages of inflated
 * PostScript and this repository is a client deliverable. What it has to catch
 * is "did the landscape rendering move", and a digest answers that exactly.
 *
 * THE WHOLE FILE CANNOT BE COMPARED. pdfkit stamps `info.CreationDate` and
 * derives the trailer file ID from it at millisecond resolution, so two renders
 * of one document are never byte-identical: measured at the same length and 54
 * bytes different. Content streams carry neither, and two renders of this
 * fixture hash identically, which is what makes this assertion possible at all.
 */
function pageStreamDigests(pdf: Buffer): string[] {
  return pageStreams(pdf).map((stream) =>
    crypto
      .createHash("sha256")
      .update(stream, "latin1")
      .digest("hex")
      .slice(0, 16),
  );
}

/**
 * The heading lines of each finding, top-down, grouped per finding.
 *
 * A new group starts at every run beginning with `#`, which is how
 * findingHeading opens and how a continuation line does not.
 */
function headingBaselines(pdf: Buffer): number[][] {
  const groups: number[][] = [];
  for (const item of textItems(pdf)) {
    if (item.x !== FINDING_HEADING_X) continue;
    if (item.text.startsWith("#")) groups.push([]);
    groups[groups.length - 1]?.push(topDown(item.y));
  }
  return groups;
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
      addedOn: "2026-07-27",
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

/**
 * The labels the findings section prints before a value.
 *
 * A page whose entire content is one of these is the second defect this file
 * protects against; see the "one word page" test below.
 */
const SECTION_LABELS = ["LOCATION", "TRADE", "DEFICIENCY", "ADDED"];

/**
 * A finding's photo is load-bearing for the orphan, so this fixture is the one
 * in the file that has one.
 *
 * Without a photo a finding block costs 18 + 28 = 46 points before its first
 * line of text, which cannot push that line past the bottom of a Letter page
 * from any legal starting position. With one it costs 234, which can. Every
 * other fixture here sets `screenshotPath: null`, so none of them can reach
 * this bug no matter how many findings they render.
 *
 * 5 findings and a 12-word description is not an arbitrary shape: it was found
 * by rendering 210 combinations of finding count and description length against
 * the PRE-FIX renderer and keeping one that reproduced. The reproducing band for
 * 5 findings runs from 9 to 16 words, so this sits in the middle of it rather
 * than on an edge that font metrics could drift off.
 */
function findingsWithPhotos(
  count: number,
  words: number,
  screenshotPath: string,
): ReportDocument {
  return {
    ...baseDocument,
    findings: Array.from({ length: count }, (_, index) => ({
      ...baseDocument.findings[0],
      displayOrder: index + 1,
      title: `Finding number ${index + 1}`,
      // Unique per finding, so the card-integrity assertion can check IDENTITY
      // rather than a count. With every finding sharing one location string,
      // a page holding heading #3 and finding #4's location value would still
      // balance, and the assertion would pass on a document that had moved a
      // detail block off its own card.
      location: `Kitchen line ${index + 1}`,
      description: "requirement ".repeat(words).trim(),
      screenshotPath,
    })),
  };
}

/** Each page's text with the footer line removed, so only content is left. */
function pageContentTexts(pdf: Buffer): string[] {
  return pageTexts(pdf).map((text) =>
    text
      .split("\n")
      .filter((line) => !/Site Readiness Report/.test(line))
      .join("\n")
      .trim(),
  );
}

/**
 * Every page carries drawing commands, so none of them is blank.
 *
 * Shared by the footer regression and the finding-block regression because both
 * assert the same floor, and a floor that lives in two places drifts.
 */
function expectEveryPageHasContent(pdf: Buffer): void {
  const sizes = pageStreams(pdf).map((stream) => stream.length);

  expect(sizes.length).toBeGreaterThan(1);
  expect(sizes.length).toBe(pageCount(pdf));
  for (const size of sizes) {
    expect(size).toBeGreaterThan(MIN_CONTENT_STREAM_BYTES);
  }
}

let tmpDir: string | undefined;
let photoPath: string;
/** The photo-bearing render, built once: every finding-block test reads it. */
let photoPdf: Buffer;
/**
 * A second shape, and it is not redundant.
 *
 * `photoPdf` catches the photo advance and FINDING_DETAIL_MIN_HEIGHT going
 * to zero, but NOT the `maxY()` to `page.height` swap, which is the exact 60
 * point mistake that caused this bug in the first place. That swap was swept
 * across 192 shapes and breaks only at 7 to 9 findings with SHORT descriptions,
 * 1 to 8 words. 5 findings never catches it and neither does 12 words, so this
 * fixture sits at 7 findings and 4 words, mid-band on both axes.
 */
let photoPdfSeven: Buffer;

/**
 * The shape fixtures this file did not have before card 86bbkcqq6.
 *
 * Every pre-existing photo fixture is 320x180, which is landscape, so nothing
 * here could see the portrait path at all. `exifLandscapeBytesPath` is the one
 * worth explaining: it holds LANDSCAPE pixels tagged with EXIF orientation 6,
 * which is what a phone writes for a picture taken upright. pdfkit swaps the
 * two before it fits, so the file draws as a portrait, and a predicate reading
 * the raw fields calls it landscape and hands it the short box.
 */
let portraitPath: string;
let exifLandscapeBytesPath: string;
let squarePath: string;
let truncatedJpegPath: string;

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pdf-pagination-"));
  // A real JPEG, generated rather than committed, exactly as
  // photo-normalizer.test.ts does it. It has to be decodable: pdfkit parses the
  // SOF marker for dimensions, and a failed embed is caught by generatePdf and
  // skips the 188 point advance that this fixture depends on.
  photoPath = path.join(tmpDir, "frame_1.jpg");
  await sharp({
    create: {
      width: 320,
      height: 180,
      channels: 3,
      background: { r: 200, g: 30, b: 30 },
    },
  })
    .jpeg()
    .toFile(photoPath);

  portraitPath = path.join(tmpDir, "frame_2.jpg");
  await sharp({
    create: {
      width: 1080,
      height: 1920,
      channels: 3,
      background: { r: 30, g: 90, b: 200 },
    },
  })
    .jpeg()
    .toFile(portraitPath);

  exifLandscapeBytesPath = path.join(tmpDir, "frame_3.jpg");
  await sharp({
    create: {
      width: 1920,
      height: 1080,
      channels: 3,
      background: { r: 30, g: 200, b: 90 },
    },
  })
    .jpeg()
    .withMetadata({ orientation: 6 })
    .toFile(exifLandscapeBytesPath);

  squarePath = path.join(tmpDir, "frame_4.jpg");
  await sharp({
    create: {
      width: 400,
      height: 400,
      channels: 3,
      background: { r: 120, g: 120, b: 120 },
    },
  })
    .jpeg()
    .toFile(squarePath);

  // Header intact, scan data cut off. pdfkit reads dimensions from the SOF
  // marker, so this one measures fine and throws when it embeds... except it
  // does not: truncating below the SOF makes it throw at open instead. Both
  // halves are asserted, from the two files rather than from one guess.
  truncatedJpegPath = path.join(tmpDir, "frame_5.jpg");
  const wholeJpeg = fs.readFileSync(photoPath);
  fs.writeFileSync(truncatedJpegPath, wholeJpeg.subarray(0, 20));

  photoPdf = await render(findingsWithPhotos(5, 12, photoPath), "photos.pdf");
  photoPdfSeven = await render(
    findingsWithPhotos(7, 4, photoPath),
    "photos-7.pdf",
  );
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
    expectEveryPageHasContent(await render(manyFindings(9), "many.pdf"));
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

// Regression: card 86bb9c2cz - a finding's LOCATION label alone on a page.
// Found on 2026-08-06 by re-rendering production report 2 offline and reading
// the page streams, AFTER the footer fix above had shipped. 8 of the 11 reports
// in production carry at least one of these pages.
//
// Distinct from the footer bug and untouched by its fix. The block guard
// reserved a flat 200 points while a finding with a photo spends 234 before its
// first line of text, so the detail block could start past the bottom of the
// page. `text()` broke the page under the LOCATION label, and then the location
// VALUE was positioned with the y captured BEFORE that break, which still
// pointed past the bottom of the previous page, so it broke a second time and
// left the label stranded.
describe("generatePdf finding blocks", () => {
  it("never leaves a section label alone on a page", () => {
    const contents = pageContentTexts(photoPdf);
    expect(contents.length).toBe(pageCount(photoPdf));
    contents.forEach((content, index) => {
      expect(
        SECTION_LABELS,
        `page ${index + 1} of ${contents.length} contains nothing but a label`,
      ).not.toContain(content);
    });
  });

  // The positive control for the assertion above, which is negative space: it
  // reads pages back and asserts none of them says only a label. A
  // pageContentTexts that returned "" for every page would satisfy that
  // vacuously, and the page-count self-check would still hold, so the
  // guarantee would pass with the instrument dead. This is the companion that
  // proves the recorder is alive. Breaking the footer filter to strip every
  // line turns this red and leaves the rest of the file green.
  it("can read back a page that carries a label AND its section", () => {
    const contents = pageContentTexts(photoPdf);
    expect(
      contents.some(
        (content) =>
          content.includes("LOCATION") && content.includes("DEFICIENCY"),
      ),
    ).toBe(true);
  });

  // The byte-level form of the label guarantee, and the one that fails loudest.
  // The stranded page inflates to 661 bytes against a floor of 1000, so this
  // catches a label-only page even if someone renames the labels out from under
  // SECTION_LABELS above.
  it("gives every page of a report with photos real content", () => {
    expectEveryPageHasContent(photoPdf);
  });

  // What actually protects the reserve constants, and the reason this test
  // exists at all: WITHOUT it, every one of them can be set to zero and the
  // whole file stays green. drawnLabelY is why. Once a stranded label is
  // impossible, a wrong reserve stops producing a one word page and starts
  // producing a card split silently across two sheets, which no other
  // assertion here can see. The two halves of the fix mask each other, and
  // only this distinguishes them.
  //
  // Stated as a relationship rather than a page count so a legitimate layout
  // change does not have to edit a magic number: every page carrying a card
  // heading must carry exactly as many LOCATION labels as it has headings.
  //
  // Measured coverage, so the next reader knows what this does and does not
  // buy. Mutating each reserve term to zero: the photo advance and
  // FINDING_DETAIL_MIN_HEIGHT go red on the 5 finding shape, the `maxY()` to
  // `page.height` swap goes red on the 7 finding shape, and
  // FINDING_HEADER_HEIGHT and FINDING_BADGE_HEIGHT survive BOTH. That last
  // pair is not a hole in this test: zeroing either produces no observable
  // violation across 192 rendered shapes (2 to 9 findings, 1 to 24 words),
  // because the reserve carries more slack than 18 or 28 points. Asserting
  // them would mean asserting a constant against itself.
  it.each([
    ["5 findings", () => photoPdf, 5],
    ["7 findings", () => photoPdfSeven, 7],
  ])(
    "keeps each finding's location on the page its heading is on (%s)",
    (_label, getPdf, expected) => {
      const texts = pageTexts(getPdf());
      const seen: string[] = [];

      texts.forEach((text, index) => {
        // Identity, not a count. The heading numbers on a page must be exactly
        // the location numbers on that page: counting alone would balance on a
        // document that had put heading #3 with finding #4's location.
        const headings = [...text.matchAll(/#(\d+)\s+00:01:12/g)].map(
          (m) => m[1],
        );
        const locations = [...text.matchAll(/Kitchen line (\d+)/g)].map(
          (m) => m[1],
        );
        seen.push(...headings);

        expect(locations, `page ${index + 1} of ${texts.length}`).toEqual(
          headings,
        );
        expect(
          (text.match(/LOCATION/g) ?? []).length,
          `page ${index + 1} label count`,
        ).toBe(headings.length);
      });

      // Every finding actually rendered, so a document that dropped one cannot
      // pass by having nothing left to disagree about.
      expect(seen).toEqual(
        Array.from({ length: expected }, (_, index) => String(index + 1)),
      );
    },
  );
});

// The second half of the fix, tested directly because the block reserve should
// keep it unreachable through generatePdf. That is the point of it: the reserve
// is arithmetic over four constants and can drift, and when it does this is what
// stops a drifted number turning back into a stranded label rather than merely
// a card split across two pages.
describe("drawnLabelY", () => {
  const page = { margins: { top: 60 } };

  it("keeps the requested y when the label did not change page", () => {
    expect(drawnLabelY(321.7, page, page)).toBe(321.7);
  });

  // The requested y here is 736.3, the real value traced out of production
  // report 2. Returning it would put the value past the bottom of a page it is
  // no longer on, which is the second break that strands the label.
  //
  // The new page's top margin is deliberately NOT 60. With both stand-ins on
  // the same margin this assertion passed just as happily against an
  // implementation that read the OLD page's margin, so it proved nothing about
  // which page is consulted, which is the entire content of the function.
  it("uses the NEW page's top margin when the label broke to a new page", () => {
    const nextPage = { margins: { top: 96 } };
    expect(drawnLabelY(736.3, page, nextPage)).toBe(96);
  });

  // drawnLabelY can be correct and simply not wired in: reverting the call site
  // to pass the captured detailStartY again leaves every other test in this
  // file green, because the reserve keeps the stranding unreachable. Nothing
  // observable in a rendered PDF distinguishes the two, so the call site is
  // asserted from source text instead. Same technique, and the same reason, as
  // the fragment greps in scripts/dropbox-sync-sql-gate.mjs.
  it("is what the location value is actually positioned with", () => {
    const source = fs.readFileSync(
      path.join(__dirname, "pdf-generator.ts"),
      "utf8",
    );
    expect(source).toMatch(
      /\.text\(\s*finding\.location,\s*110,\s*drawnLabelY\(/,
    );
  });
});

/**
 * Card 86bb8wwwz put the readiness ordering in ONE place, orderFindingsForDisplay,
 * which runs before the renderer ever sees the document. That only holds while
 * the renderer prints the array it is handed, in the order it is handed, with
 * the numbers it is handed.
 *
 * A sort added in here would look like a fix and would be a second
 * implementation of the ordering, which is precisely what the card was written
 * to avoid. It lives in this file rather than pdf-generator-text.test.ts because
 * this is where the harness that reads bytes back out of a PDF is.
 */
describe("generatePdf does not reorder or renumber what it is given", () => {
  it("prints the findings in array order, not in status order", async () => {
    // Deliberately NOT grouped: COMPLETE first. If the renderer sorted by
    // readiness on its own, it would flip these two and the assertion would
    // fail, which is the whole point of the fixture being "wrong" this way.
    const document: ReportDocument = {
      ...baseDocument,
      findings: [
        {
          ...baseDocument.findings[0],
          displayOrder: 1,
          title: "Hood cleared",
          status: "COMPLETE",
        },
        {
          ...baseDocument.findings[0],
          displayOrder: 2,
          title: "Slab undercut",
          status: "NOT READY",
        },
      ],
    };

    const text = pageTexts(await render(document, "array-order.pdf")).join(
      "\n",
    );

    expect(text).toContain("#1");
    expect(text).toContain("HOOD CLEARED");
    expect(text).toContain("#2");
    expect(text).toContain("SLAB UNDERCUT");
    // Position, not just presence. Both headings appear either way; only their
    // order distinguishes a renderer that sorted from one that did not.
    expect(text.indexOf("HOOD CLEARED")).toBeLessThan(
      text.indexOf("SLAB UNDERCUT"),
    );
  });

  it("prints the displayOrder it was given rather than recomputing one", async () => {
    // The numbers are the caller's, and they are 4 and 7 here so that a
    // renderer counting its own loop index would print 1 and 2 and fail.
    const document: ReportDocument = {
      ...baseDocument,
      findings: [
        { ...baseDocument.findings[0], displayOrder: 4, title: "Fourth" },
        { ...baseDocument.findings[0], displayOrder: 7, title: "Seventh" },
      ],
    };

    const text = pageTexts(await render(document, "given-numbers.pdf")).join(
      "\n",
    );

    expect(text).toMatch(/#4\b/);
    expect(text).toMatch(/#7\b/);
    expect(text).not.toMatch(/#1\b/);
  });
});

// Regression: card 86bb9wmw7 - a finding title long enough to wrap was printed
// under its own status badge.
//
// The heading is drawn with a wrapping width of 480 points, and the three things
// that follow it all assumed it was exactly one line: the dark bar drawn behind
// it, the advance to the badge, and the block reserve. The badge is a FILLED
// rectangle painted after the heading, so a second heading line was covered
// rather than pushed down.
//
// Latent when found: the longest heading in the 11 production reports is 75
// characters and wraps after 8 more. The PM-facing routes cap the title at 200
// characters; the Gemini path declares a plain string with no maximum and the
// column is `text`, so it is a defect waiting for one long title.
//
// Assertions here are RELATIONSHIPS rather than coordinates, with one deliberate
// exception: the non-regression test pins the bar at 12 and the gap at its
// current value, because holding those two numbers fixed IS its guarantee.
// Everywhere else a pinned coordinate would have to be edited by the next person
// making a legitimate layout change, which is how a regression test becomes a
// rubber stamp.
describe("generatePdf finding headings that wrap", () => {
  const SHORT = "Countertop material replacement";
  const TWO_LINE =
    "Countertop material replacement required across the entire main kitchen serving line before inspection";
  const THREE_LINE =
    "Countertop material replacement required across the entire main kitchen serving line before the health department inspection can be scheduled for this location";

  /**
   * How many lines each fixture is REQUIRED to occupy.
   *
   * This is the premise every assertion in the block rests on, and leaving it
   * unasserted made the whole describe vacuous. Proven by mutation: widening
   * `headingWidth` in pdf-generator.ts so nothing ever wraps left all 18 tests
   * green, because with every heading on one line the gap test compares three
   * identical gaps and the bar test finds every baseline inside a 12pt bar.
   *
   * Measured band edges for this heading shape ("#1  00:01:12  |  " + title):
   * one line runs to 66 title characters, two lines is 67 to 143, three starts
   * at 144. TWO_LINE sits at 102 and THREE_LINE at 159, both inside their band
   * rather than on an edge a font metric could drift across.
   */
  const FIXTURES: ReadonlyArray<readonly [string, number]> = [
    [SHORT, 1],
    [TWO_LINE, 2],
    [THREE_LINE, 3],
  ];

  /** One finding, one title, nothing else varying. */
  function withTitle(title: string): ReportDocument {
    return {
      ...baseDocument,
      findings: [{ ...baseDocument.findings[0], title }],
    };
  }

  /**
   * The vertical distance from the LAST line of the heading to the status badge.
   *
   * This is the whole bug in one number. It was 24.3 points for a heading of one
   * line and 12.4 for a heading of two, because the advance to the badge was
   * fixed while the heading was not.
   */
  function headingToBadgeGap(pdf: Buffer, nth = 0): number {
    const items = textItems(pdf);
    const headingIndices = items
      .map((item, index) => ({ item, index }))
      .filter(
        ({ item }) => item.x === FINDING_HEADING_X && item.text.startsWith("#"),
      )
      .map(({ index }) => index);
    expect(
      headingIndices.length,
      `no finding heading #${nth + 1} was drawn`,
    ).toBeGreaterThan(nth);
    const headingIndex = headingIndices[nth];

    // The finding's own badge, found by taking the first status run drawn AFTER
    // the heading. The report's OVERALL status badge is drawn further up the
    // page and carries a different word in these fixtures, but relying on that
    // would make the helper break the moment a fixture changed one of them.
    const badgeOffset = items
      .slice(headingIndex)
      .findIndex((item) => item.text === "NOT READY");
    expect(
      badgeOffset,
      "no status badge was drawn after the heading",
    ).toBeGreaterThan(-1);
    const badgeIndex = headingIndex + badgeOffset;

    // Bounded by the badge rather than by the end of the document. Scanning to
    // the end is correct only while every caller uses a one-finding fixture; on
    // a multi-finding document it returns the LAST finding's heading line minus
    // the FIRST finding's badge, which is silently meaningless rather than red.
    const lines = items
      .slice(headingIndex, badgeIndex)
      .filter((item) => item.x === FINDING_HEADING_X);
    const lastHeadingLine = topDown(lines[lines.length - 1].y);
    return topDown(items[badgeIndex].y) - lastHeadingLine;
  }

  // AC1. Stated as an invariance rather than a threshold: whatever the layout
  // below a heading looks like, it must look the same distance below the last
  // line of it however many lines there are. A fixed advance cannot satisfy
  // this, which is what makes the assertion equivalent to the fix.
  it("keeps the badge the same distance below the heading, however many lines it has", async () => {
    const gaps: number[] = [];
    for (const [index, [title, expectedLines]] of FIXTURES.entries()) {
      const pdf = await render(withTitle(title), `wrap-gap-${index}.pdf`);
      // The premise, asserted rather than assumed. Without it a fixture that
      // stopped wrapping makes the three gaps trivially equal.
      expect(
        headingBaselines(pdf)[0],
        `title of ${title.length} chars must render on ${expectedLines} line(s)`,
      ).toHaveLength(expectedLines);
      gaps.push(headingToBadgeGap(pdf));
    }

    // Compared against the one-line case rather than a constant, so the
    // assertion survives a deliberate change to the spacing itself.
    expect(gaps[1]).toBeCloseTo(gaps[0], 1);
    expect(gaps[2]).toBeCloseTo(gaps[0], 1);
    // A positive control for the helper: a gap of zero would satisfy the two
    // assertions above vacuously if textItems ever stopped finding the badge.
    expect(gaps[0]).toBeGreaterThan(10);
  });

  // AC1, the second element that assumed one line and which the card did not
  // mention. The bar is what makes the heading readable, since the text is
  // white; a line that falls outside it is white on white and simply vanishes.
  it("keeps every line of a wrapped heading inside its own bar", async () => {
    for (const [index, [title, expectedLines]] of FIXTURES.entries()) {
      const pdf = await render(withTitle(title), `wrap-bar-${index}.pdf`);
      const [bar] = findingBars(pdf);
      const [lines] = headingBaselines(pdf);

      expect(
        lines,
        `title of ${title.length} chars must render on ${expectedLines} line(s)`,
      ).toHaveLength(expectedLines);

      // BOTH edges. Checking only the bottom passes a heading drawn entirely
      // ABOVE its bar, which is the same defect mirrored and just as invisible.
      // Raised by the CodeRabbit CLI.
      const lastLine = lines[lines.length - 1];
      expect(
        lines[0],
        `title of ${title.length} chars: first heading line at ${lines[0]} sits above its bar starting at ${bar.y}`,
      ).toBeGreaterThanOrEqual(bar.y);
      // The heading is uppercased and whitespace-collapsed, so the baseline is
      // the bottom of the ink for everything except descending punctuation.
      expect(
        lastLine,
        `title of ${title.length} chars: last heading line at ${lastLine} falls below its bar ending at ${bar.y + bar.height}`,
      ).toBeLessThanOrEqual(bar.y + bar.height);
    }
  });

  // Every other fixture in this block is a ONE-finding document, and that is a
  // hole rather than a simplification: an implementation that measured the
  // document's FIRST heading once and reused it for every finding passes all of
  // them. Proven by mutation, measuring `findingHeading(document.findings[0])`
  // inside the loop: 18/18 green, while on this document finding #2's bar stays
  // at 12 points against a 35.8 point heading and the badge lands back on top of
  // the title, which is card 86bb9wmw7 reproduced exactly.
  it("measures each finding's own heading, not the first one's", async () => {
    const document: ReportDocument = {
      ...baseDocument,
      findings: [
        { ...baseDocument.findings[0], displayOrder: 1, title: SHORT },
        { ...baseDocument.findings[0], displayOrder: 2, title: THREE_LINE },
      ],
    };
    const pdf = await render(document, "wrap-mixed.pdf");
    const bars = findingBars(pdf);
    const groups = headingBaselines(pdf);

    expect(groups.map((lines) => lines.length)).toEqual([1, 3]);
    expect(bars).toHaveLength(2);

    groups.forEach((lines, index) => {
      const bar = bars[index];
      const lastLine = lines[lines.length - 1];
      expect(
        lastLine,
        `finding #${index + 1}: last heading line ${lastLine} falls below its bar ending at ${bar.y + bar.height}`,
      ).toBeLessThanOrEqual(bar.y + bar.height);
    });

    // And each finding's badge keeps its distance from its OWN heading.
    expect(headingToBadgeGap(pdf, 1)).toBeCloseTo(headingToBadgeGap(pdf, 0), 1);
  });

  // The non-regression half, and the reason the fix is written as an OVERFLOW
  // added to the existing constants rather than as a recomputed total. Every
  // report already in a client's hands has one-line headings, and this pins that
  // they render exactly as they did.
  //
  // The two absolute numbers in this file live here, deliberately. The bar is
  // still the literal 12 it has always been rather than 13.9 recomputed from a
  // font metric, and the gap below the heading is unmoved. Without that second
  // one, a flat `+ 6` added to the advance passes every other test in the block:
  // the invariance test compares the three gaps only against each other, and a
  // constant offset shifts all three equally.
  it("does not change a heading that fits on one line", async () => {
    const pdf = await render(withTitle(SHORT), "wrap-none.pdf");
    const bars = findingBars(pdf);
    const [lines] = headingBaselines(pdf);

    expect(lines).toHaveLength(1);
    expect(bars[0].height).toBe(12);
    expect(headingToBadgeGap(pdf)).toBeCloseTo(24.28, 1);
  });

  // The heading's contract is that it is ONE line of display text. The title
  // behind it is free text a PM types or a model returns, and a line break in it
  // stopped being cosmetic the moment the heading's height started driving
  // layout.
  //
  // Measured before the fix, on a title of 200 newlines, which passes the API's
  // maxLength of 200 untouched: the heading measured 2380 points, the bar was
  // drawn 2380 points tall across three sheets, and the finding's photograph was
  // placed at y=2458 on a 792 point page, which is to say it left the document.
  //
  // Parameterised over the WHOLE mandatory-break set rather than over newlines,
  // because testing one member is what let U+0085 through the first version of
  // this fix: JavaScript's `\s` matches every one of these except that one, so a
  // `\s`-only collapse passes a newline fixture and still lays out 200 lines.
  // If pdfkit's break set ever grows, adding the member here is the edit.
  it.each([
    ["U+000A line feed", "\n"],
    ["U+000D carriage return", "\r"],
    ["U+000B vertical tab", "\v"],
    ["U+000C form feed", "\f"],
    ["U+0085 next line", "\u0085"],
    ["U+2028 line separator", "\u2028"],
    ["U+2029 paragraph separator", "\u2029"],
  ])(
    "collapses %s in a title instead of laying it out",
    async (label, character) => {
      const pdf = await render(
        withTitle(character.repeat(200)),
        `wrap-break-${label.slice(2, 6)}.pdf`,
      );
      const [lines] = headingBaselines(pdf);
      const bars = findingBars(pdf);

      expect(lines, `200 x ${label} must render on one line`).toHaveLength(1);
      expect(bars[0].height).toBe(12);
      expect(pageCount(pdf)).toBe(1);
    },
  );

  // The ceiling exists because the two writers of `findings.title` disagree:
  // the PM-facing routes cap it at 200 characters, the Gemini path declares a
  // plain string with no maximum.
  it("stops one heading from growing without bound", async () => {
    const pdf = await render(
      withTitle("kitchen ".repeat(1250).trim()),
      "wrap-ceiling.pdf",
    );
    const [lines] = headingBaselines(pdf);
    const bars = findingBars(pdf);

    // 16, not the 126 lines the raw string measures.
    expect(lines).toHaveLength(16);

    // And the truncation is VISIBLE. This is the positive control for the
    // marker assertion in the test below: without it, that assertion is a
    // negative check on a string nothing was ever shown to produce.
    const printed = textItems(pdf)
      .filter((item) => item.x === FINDING_HEADING_X)
      .map((item) => item.text)
      .join("");
    expect(printed).toContain(TRUNCATION_MARKER);
    // The ink is bounded to the same box, so nothing is drawn below the bar in
    // white on white. A bar that stopped while the text kept going would lose
    // the overflow silently instead of showing it truncated.
    expect(lines[lines.length - 1]).toBeLessThanOrEqual(
      bars[0].y + bars[0].height,
    );
  });

  // The worst title the PM route can actually accept must render WITHOUT being
  // truncated, which is the property the ceiling has to leave intact. 200 is the
  // `maxLength` in openapi.yaml, and it counts UTF-16 code units: U+FB04
  // uppercases 1:3, so 200 legal units become 600 characters before measurement.
  // The first ceiling chosen for this fix was exactly this number of lines.
  it("does not truncate the longest title the API accepts", async () => {
    const pdf = await render(
      withTitle("ﬄ".repeat(200)),
      "wrap-worst-legal.pdf",
    );
    const [lines] = headingBaselines(pdf);

    // The line count alone is not the guarantee: a renderer that ellipsized at
    // fifteen lines would satisfy it while still dropping the client's text.
    // Read the heading back and require every character of it. Raised by the
    // CodeRabbit CLI.
    const printed = textItems(pdf)
      .filter((item) => item.x === FINDING_HEADING_X)
      .map((item) => item.text)
      .join("");
    expect(printed).toContain("FFL".repeat(200));
    // The truncation marker is NOT "...". pdfkit's `ellipsis: true` emits
    // U+2026, whose WinAnsi byte is 0x85, which the latin1 reader above decodes
    // as U+0085. Asserting on three periods could never fire. Raised by
    // CodeRabbit, and confirmed by rendering a title past the ceiling and
    // reading the last code point back: U+0085. The companion assertion in the
    // ceiling test proves this marker is detectable when truncation DOES
    // happen, so this one is not a check that can only ever pass.
    expect(printed).not.toContain(TRUNCATION_MARKER);

    // And the HEADROOM, which is the part a containment check cannot see. At a
    // ceiling of 8 this title measures exactly 8 lines: not truncated, so every
    // assertion above passes, and one font-metric drift away from silently
    // ellipsizing a title the API declares legal. That is the state red team
    // found. Asserting the ceiling is at least double the measured worst case
    // is what makes the slack a property rather than a coincidence.
    expect(
      lines.length * 2,
      `the worst legal title renders on ${lines.length} lines, so MAX_FINDING_HEADING_LINES must be at least ${lines.length * 2}, not ${MAX_FINDING_HEADING_LINES}`,
    ).toBeLessThanOrEqual(MAX_FINDING_HEADING_LINES);
  });

  // AC2, and it is asserted from SOURCE TEXT because rendered output cannot
  // distinguish it. That is a measurement, not a shortcut.
  //
  // Removing `headingOverflow` from the reserve was swept across 768 shapes: 2
  // to 8 heading lines, 2 to 9 findings, 1 to 24 description words, every one
  // with a photo. Zero produced a violation. The sweep was proved alive on the
  // same run by zeroing FINDING_DETAIL_MIN_HEIGHT, which reproduced on 208 of
  // them. The reason is the one PR #46 recorded for FINDING_HEADER_HEIGHT and
  // FINDING_BADGE_HEIGHT: FINDING_DETAIL_MIN_HEIGHT reserves 72 points where
  // only about 24 are needed for the LOCATION line, so the slack absorbs a
  // deficit far larger than a wrapped heading can create.
  //
  // The term stays in the reserve regardless. The rule stated at the top of
  // those constants is that each equals the advance it names, and the advance
  // now includes the overflow; dropping it would leave the reserve knowingly
  // short and correct only because a different term happens to carry slack,
  // which is the coupling that produced this class of bug twice already.
  //
  // Same technique and the same reason as the drawnLabelY call-site assertion
  // below, and the fragment greps in scripts/dropbox-sync-sql-gate.mjs.
  it("counts a wrapped heading in the page-break reserve", () => {
    const source = fs.readFileSync(
      path.join(__dirname, "pdf-generator.ts"),
      "utf8",
    );
    expect(source).toMatch(
      /const blockReserve =\s*\n\s*FINDING_HEADER_HEIGHT \+\s*\n\s*headingOverflow \+/,
    );
  });

  // What the reserve CAN still be held to through rendered output. This does
  // not distinguish the mutation above, per the note on it, but it does catch a
  // wrapped heading breaking the guarantees PR #46 established: no blank page,
  // and no finding whose detail block left its own heading behind.
  it("does not strand a detail block when headings wrap", async () => {
    const document: ReportDocument = {
      ...baseDocument,
      findings: Array.from({ length: 5 }, (_, index) => ({
        ...baseDocument.findings[0],
        displayOrder: index + 1,
        title: `${THREE_LINE} ${index + 1}`,
        location: `Kitchen line ${index + 1}`,
        description: "requirement ".repeat(12).trim(),
        screenshotPath: photoPath,
      })),
    };
    const pdf = await render(document, "wrap-reserve.pdf");

    expectEveryPageHasContent(pdf);

    // Same identity check as the orphan-label regression: a page carrying a
    // heading must carry that finding's location, not merely some location.
    //
    // `seen` is the live-recorder half, and it is not decoration. Both sides of
    // the per-page comparison come out of pageTexts, so a pageTexts that
    // returned "" for every page would satisfy the loop with [] toEqual [] on
    // every iteration. Proven by mutation: stubbing pageTexts to return empty
    // strings fails six tests in this file, and without this line the one below
    // is not among them. Its sibling at the orphan-label regression carries the
    // same assertion for the same reason.
    const texts = pageTexts(pdf);
    const seen: string[] = [];
    texts.forEach((text, index) => {
      const headings = [...text.matchAll(/#(\d+)\s+00:01:12/g)].map(
        (m) => m[1],
      );
      const locations = [...text.matchAll(/Kitchen line (\d+)/g)].map(
        (m) => m[1],
      );
      seen.push(...headings);
      expect(locations, `page ${index + 1} of ${texts.length}`).toEqual(
        headings,
      );
    });

    // The recorder is alive and read every finding back, so the per-page
    // equality above means something. This also catches a finding dropped
    // entirely, which the loop alone cannot see.
    expect(seen).toEqual(["1", "2", "3", "4", "5"]);
  });
});

// Card 86bb8wxbu. The ADDED line, asserted where it actually lands rather than
// only that the string is present: the two labels above it render differently,
// and copying the wrong one is a silent two-line block.
describe("the ADDED line", () => {
  it("prints the finding's added date, formatted for a reader", async () => {
    const pdf = await render(baseDocument, "added-present.pdf");
    const text = pageTexts(pdf).join("\n");

    expect(text).toContain("ADDED");
    // The formatted form, not the stored YYYY-MM-DD. A GC reads this page.
    expect(text).toContain("July 27, 2026");

    // Scoped to the ADDED value rather than asserting the raw form is absent
    // from the whole document, which it is not: this fixture's walkthrough
    // date is the string "2026-07-27" and the header prints it verbatim,
    // because that column is free text. A document-wide negative here passes
    // or fails on an unrelated field.
    const items = textItems(pdf);
    const labelIndex = items.findIndex((item) => item.text.includes("ADDED"));
    expect(labelIndex).toBeGreaterThanOrEqual(0);
    expect(items[labelIndex + 1]?.text).toBe("July 27, 2026");
  });

  it("puts the date on the SAME line as its label, like LOCATION", async () => {
    // The whole reason this test exists. LOCATION captures its y and hands the
    // same one to label and value, so it is one line. TRADE draws its label at
    // doc.y + 4 and its value at the POST-ADVANCE doc.y, so its value sits
    // 10.71pt lower. Copying TRADE would give a two-line ADDED, cost a line of
    // vertical space on every finding in every report, and nothing else in
    // this suite would notice.
    const pdf = await render(baseDocument, "added-same-line.pdf");
    const items = textItems(pdf);

    const label = items.find((item) => item.text.includes("ADDED"));
    const value = items.find((item) => item.text.includes("July 27, 2026"));

    expect(label).toBeDefined();
    expect(value).toBeDefined();
    expect(value!.y).toBeCloseTo(label!.y, 1);
    // And beside it, not on top of it: the value is indented to the same
    // column TRADE and LOCATION use.
    expect(value!.x).toBeGreaterThan(label!.x);
  });

  it("renders for a finding with no trade, where the block is shortest", async () => {
    // FINDING_DETAIL_MIN_HEIGHT is a MINIMUM and trade is conditional, so the
    // no-trade path is the one the reserve is measured against. It is also the
    // shape a PM-added finding takes.
    const noTrade: ReportDocument = {
      ...baseDocument,
      findings: [{ ...baseDocument.findings[0], trade: null }],
    };
    const text = pageTexts(await render(noTrade, "added-no-trade.pdf")).join(
      "\n",
    );

    expect(text).toContain("ADDED");
    expect(text).toContain("July 27, 2026");
    expect(text).not.toContain("TRADE");
  });

  it("dates each finding independently, not from the report", async () => {
    // The case Julie made on the call: a finding a PM adds days later must
    // carry its own date. Rendering the report's date on every finding is the
    // free implementation and is already wrong in production, because manual
    // findings shipped with card 86bb0vk99.
    const mixed: ReportDocument = {
      ...baseDocument,
      findings: [
        { ...baseDocument.findings[0], displayOrder: 1, addedOn: "2026-07-27" },
        {
          ...baseDocument.findings[0],
          displayOrder: 2,
          title: "Handrail missing",
          timestamp: null,
          addedOn: "2026-08-03",
        },
      ],
    };
    const text = pageTexts(await render(mixed, "added-mixed.pdf")).join("\n");

    expect(text).toContain("July 27, 2026");
    expect(text).toContain("August 3, 2026");
  });
});

/**
 * How big a picture prints, and what that costs the page.
 *
 * Card 86bbkcqq6. The renderer used to fit every screenshot into one 295 by 180
 * box and advance a constant 188. `fit` preserves aspect, so a landscape frame
 * filled the box and a portrait one bound on height and printed 101 points
 * wide, about an inch and a half, with an empty column beside it. 50 of the 73
 * findings in production were portrait, because a walkthrough filmed upright on
 * a phone produces portrait video.
 *
 * The box height now depends on the picture's shape. Everything else about the
 * block is unchanged, and the landscape digest below is what proves it.
 */
describe("a picture is boxed by its shape", () => {
  /**
   * The page content streams of a landscape-only report, from BEFORE the box
   * height became shape-dependent.
   *
   * Captured at f0f45f8 by rendering this exact fixture and printing the
   * digests, then pasted here. It cannot be regenerated from the current code,
   * which is the whole point: it is the only thing in the suite that would
   * notice this card leaking into the landscape path.
   *
   * A legitimate future layout change will move these. Re-capture deliberately,
   * from the commit before the change, and say in the commit message what moved.
   */
  const LANDSCAPE_GOLDEN = [
    "a9530302d250fd7e",
    "9308cd5aa1b292d5",
    "f279b7c2ae6e41e2",
    "c68aa0a862f0fece",
    "09342dd740ce8810",
  ];

  it("leaves a landscape-only report's drawing commands untouched", async () => {
    const pdf = await render(
      findingsWithPhotos(5, 12, photoPath),
      "landscape-golden.pdf",
    );
    expect(pageStreamDigests(pdf)).toEqual(LANDSCAPE_GOLDEN);
  });

  it("prints a 9:16 picture at 135 points wide, not 101", async () => {
    const pdf = await render(
      findingsWithPhotos(1, 12, portraitPath),
      "portrait-one.pdf",
    );
    const images = findingPhotos(pdf);
    expect(images.length).toBe(1);
    // Pinned to the value, not to a floor. A floor of 130 passes at a box of
    // 240, 245, 260 and 300 alike, and the argument for 240 rather than 245 is
    // a page count measured outside this repository.
    expect(images[0]!.a).toBeCloseTo(135, 0);
    expect(images[0]!.d).toBeCloseTo(240, 0);
  });

  it("still prints a 16:9 picture at the full box width", async () => {
    const pdf = await render(
      findingsWithPhotos(1, 12, photoPath),
      "landscape-one.pdf",
    );
    const images = findingPhotos(pdf);
    expect(images.length).toBe(1);
    expect(images[0]!.a).toBeCloseTo(295.2, 0);
    expect(images[0]!.d).toBeCloseTo(166.05, 0);
  });

  // The square is the only input that separates `>` from `>=`, and no frame
  // this product produces is square, so nothing else in the suite can pin the
  // spelling.
  it("gives a square picture the landscape box", async () => {
    const pdf = await render(
      findingsWithPhotos(1, 12, squarePath),
      "square-one.pdf",
    );
    const images = findingPhotos(pdf);
    expect(images.length).toBe(1);
    expect(images[0]!.d).toBeCloseTo(180, 0);
  });

  /**
   * The predicate reads the shape pdfkit will DRAW, not the shape on disk.
   *
   * pdfkit swaps width and height before fitting whenever EXIF orientation is
   * above 4, so a portrait photograph stored as landscape pixels draws upright.
   * Reading the raw fields hands that file the short box and prints it at the
   * width this card exists to fix. Latent today, because all three writers of
   * screenshot_path strip EXIF, and nothing connects those modules to this
   * decision.
   *
   * Asserted on the LONG EDGE rather than on `a`, because for a rotated image
   * pdfkit emits a rotation matrix as well and `a` is then the height.
   */
  it("boxes a portrait photo stored as landscape pixels as a portrait", async () => {
    const pdf = await render(
      findingsWithPhotos(1, 12, exifLandscapeBytesPath),
      "exif-one.pdf",
    );
    const images = findingPhotos(pdf);
    expect(images.length).toBe(1);
    const longEdge = Math.max(images[0]!.a, images[0]!.d);
    const shortEdge = Math.min(images[0]!.a, images[0]!.d);
    expect(longEdge).toBeCloseTo(240, 0);
    expect(shortEdge).toBeCloseTo(135, 0);
  });

  /**
   * The reserve and the draw are one value.
   *
   * Bar pitch measures the DRAW only: the reserve decides nothing but whether
   * addPage fires, so mutating it while the draw keeps its advance leaves every
   * pitch untouched. That half is covered by the source assertion below, which
   * is the technique this file already uses twice for behaviour no rendered
   * output distinguishes.
   */
  it("advances by exactly the box it drew, and not by a constant", async () => {
    // The advance is measured as a DIFFERENCE between two one-finding reports
    // that are identical apart from the picture's shape. Everything above the
    // picture is at the same y in both, so whatever the detail block's own
    // height turns out to be cancels, and what is left is the 60 points the
    // taller box added: 4 + 240 + 4 against 4 + 180 + 4.
    //
    // Bar pitch was the obvious measure and does not work here: at 240 a
    // portrait finding no longer shares a page with the next one, so the two
    // bars are on different pages and their y values are not comparable.
    const locationY = async (shape: string, name: string) => {
      const pdf = await render(findingsWithPhotos(1, 12, shape), name);
      const label = textItems(pdf).find((item) =>
        item.text.startsWith("LOCATION"),
      );
      expect(label).toBeDefined();
      return topDown(label!.y);
    };
    const landscape = await locationY(photoPath, "advance-landscape.pdf");
    const portrait = await locationY(portraitPath, "advance-portrait.pdf");
    expect(portrait - landscape).toBeCloseTo(60, 1);
  });

  /**
   * Nothing may be printed on top of the picture.
   *
   * Found by a surviving mutant: shrinking the advance while leaving the box
   * height alone draws a 240 point picture and then moves the cursor 180, so
   * the status badge and the detail block land across the bottom of it. Every
   * other assertion here stayed green, because the picture is still the right
   * size, the card is still whole, and the page count does not move. This
   * renderer has shipped exactly this shape once already, a badge painted over
   * a wrapped heading.
   */
  it("starts the detail block below the picture, not on top of it", async () => {
    const pdf = await render(
      findingsWithPhotos(1, 12, portraitPath),
      "no-overlap.pdf",
    );
    const [picture] = findingPhotos(pdf);
    expect(picture).toBeDefined();
    const label = textItems(pdf).find((item) =>
      item.text.startsWith("LOCATION"),
    );
    expect(label).toBeDefined();
    // `picture.y` is the BOTTOM edge, top-down. Measured rather than reasoned:
    // the brand mark, which sits at the very top of page 1, reports y = 120
    // with d = 90, so its top is 30. Adding the height to y instead of reading
    // it as the bottom puts the assertion 240 points out and it fails on
    // correct output.
    expect(topDown(label!.y)).toBeGreaterThan(picture!.y);
  });

  it("reads the same resolved measurement in the reserve and in the draw", () => {
    const source = fs.readFileSync(
      path.join(__dirname, "pdf-generator.ts"),
      "utf8",
    );
    // A source scan, for the same reason the two above it are: no rendered
    // output separates a wrong reserve from a right one until a card splits
    // across a page, and by then the fixture that would catch it is a
    // coincidence rather than an assertion.
    expect(source).toMatch(/photo \? photo\.advance : 0/);
    expect(source).toMatch(/doc\.y = doc\.y \+ photo\.advance/);
    expect(source).toMatch(/fit: \[imgWidth, photo\.boxHeight\]/);
    // The constant this replaced must be gone, not sitting beside its
    // replacement waiting for someone to reach for it.
    expect(source).not.toMatch(/FINDING_PHOTO_HEIGHT/);
  });

  it("renders the report when a screenshot cannot be measured", async () => {
    const pdf = await render(
      findingsWithPhotos(2, 12, truncatedJpegPath),
      "truncated.pdf",
    );
    // Not `pageCount >= 1`, which every rendered PDF satisfies. A renderer that
    // dropped the whole finding, heading and location and all, would pass that
    // and fail this.
    expect(pageTexts(pdf).join("\n")).toContain("Kitchen line 1");
    expect(findingPhotos(pdf).length).toBe(0);
  });

  /**
   * A corrupted JPEG does NOT fail at the draw, and this pins that it fails at
   * the measurement instead.
   *
   * There was a test here asserting the draw's own catch, on the reasoning that
   * a JPEG carries its dimensions in the SOF header and its pixels later, so a
   * file could measure and then fail to embed. That is wrong, and the test that
   * encoded it was hollow: it rendered a report, drew the picture successfully,
   * and asserted only that a page existed.
   *
   * Probed against pdfkit 0.18.0. A JPEG is forwarded as DCTDecode and never
   * decoded, so one with its back 40 percent inverted opens AND draws. Only a
   * PNG is decoded, and the PNG case does not reach the catch either: png-js
   * rethrows a zlib failure from a callback, which exits the process. Nothing
   * writes a PNG screenshot here, so neither path is live, and the draw's catch
   * is recorded as unreachable in the renderer rather than tested through a
   * fixture that does not reach it.
   *
   * WHAT CHANGED, AND WHY THE TITLE IS NOW MORE TRUE THAN IT WAS. The
   * measurement gained a marker check, so a corruption reaching the END of the
   * file is refused there rather than drawn. Both halves are asserted below,
   * because they are different facts: pdfkit still does not decode a JPEG, and
   * the measurement is what now notices. The second half is also the honest
   * limit of the check, which is a marker check and not a corruption detector.
   */
  it("fails a corrupted JPEG at the measurement, not at the draw", async () => {
    const halfCorrupt = path.join(tmpDir!, "frame_7.jpg");
    const whole = fs.readFileSync(photoPath);
    const broken = Buffer.from(whole);
    for (let i = Math.floor(broken.length * 0.6); i < broken.length; i += 1) {
      broken[i] ^= 0xff;
    }
    fs.writeFileSync(halfCorrupt, broken);

    // Inverting the back 40 percent takes the terminal marker with it, so the
    // measurement refuses this before pdfkit ever sees it. This assertion read
    // `toBe(1)` until the marker check existed, and flipping it is the change.
    const corruptedToTheEnd = await render(
      findingsWithPhotos(1, 12, halfCorrupt),
      "corrupt-scan.pdf",
    );
    expect(findingPhotos(corruptedToTheEnd).length).toBe(0);

    // THE LIMIT, stated as a test rather than as a comment. Corrupt the middle
    // and leave the last bytes alone and it still draws, because pdfkit forwards
    // the file without decoding it and the check only reads the two ends. A
    // reader who expects "unreadable" to mean "intact" needs to see this fail
    // to draw before believing it, so it is asserted rather than described.
    const middleCorrupt = path.join(tmpDir!, "frame_7b.jpg");
    const middling = Buffer.from(whole);
    for (
      let i = Math.floor(middling.length * 0.6);
      i < middling.length - 16;
      i += 1
    ) {
      middling[i] ^= 0xff;
    }
    fs.writeFileSync(middleCorrupt, middling);
    const drawnAnyway = await render(
      findingsWithPhotos(1, 12, middleCorrupt),
      "corrupt-middle.pdf",
    );
    expect(findingPhotos(drawnAnyway).length).toBe(1);

    // Cut below the header and it fails where the guard actually is.
    const headerless = path.join(tmpDir!, "frame_8.jpg");
    fs.writeFileSync(headerless, whole.subarray(0, 20));
    const pdf = await render(
      findingsWithPhotos(1, 12, headerless),
      "corrupt-header.pdf",
    );
    expect(findingPhotos(pdf).length).toBe(0);
    // Not `pageCount >= 1`, which every rendered PDF satisfies. A renderer that
    // dropped the whole finding, heading and location and all, would pass that
    // and fail this.
    expect(pageTexts(pdf).join("\n")).toContain("Kitchen line 1");
  });

  /**
   * A zero dimension is refused at the measurement, not left to the draw.
   *
   * pdfkit tells an already-opened image apart from a path by the truthiness of
   * `width && height`, so an object carrying a zero is treated as a path and
   * `image()` throws ERR_INVALID_ARG_TYPE. Probed: a JPEG whose SOF marker
   * declares height 0 opens cleanly and reports 2x0.
   *
   * Without the guard this is the ONE input that reaches the draw's catch, and
   * it reaches it after the reserve has already counted a picture that never
   * appears. A 1x1 image draws fine, so the square fixture does not cover this.
   */
  it("refuses a picture with a zero dimension", async () => {
    const zeroHeight = path.join(tmpDir!, "frame_9.jpg");
    const good = fs.readFileSync(photoPath);
    const buf = Buffer.from(good);
    for (let i = 0; i < buf.length - 9; i += 1) {
      // Start-of-frame marker: the two bytes after the length and precision
      // carry the height.
      if (buf[i] === 0xff && buf[i + 1] === 0xc0) {
        buf.writeUInt16BE(0, i + 5);
        break;
      }
    }
    fs.writeFileSync(zeroHeight, buf);

    const pdf = await render(
      findingsWithPhotos(1, 12, zeroHeight),
      "zero-dimension.pdf",
    );
    expect(findingPhotos(pdf).length).toBe(0);

    // The finding itself must survive, or "no picture" and "no finding" are
    // the same green.
    expect(pageTexts(pdf).join("\\n")).toContain("Kitchen line 1");

    // A zero-dimension picture lays out exactly like a finding that never had
    // one. Worth stating what this does NOT prove: it cannot separate the guard
    // refusing the picture from the draw throwing and being caught. The reserve
    // differs between those two, but the reserve only decides whether a page
    // break fires, and the cursor advance sits INSIDE the try after `image()`,
    // so nothing moves either way. A mutant deleting the guard survives every
    // assertion in this file. What separates them is which line is logged, and
    // that is asserted in pdf-generator-photo-logging.test.ts.
    const noPhoto = await render(
      {
        ...baseDocument,
        findings: [
          {
            ...baseDocument.findings[0]!,
            description: "requirement ".repeat(12).trim(),
            screenshotPath: null,
          },
        ],
      },
      "no-photo-at-all.pdf",
    );
    const locationY = (buffer: Buffer) => {
      const label = textItems(buffer).find((item) =>
        item.text.startsWith("LOCATION"),
      );
      expect(label).toBeDefined();
      return topDown(label!.y);
    };
    expect(locationY(pdf)).toBeCloseTo(locationY(noPhoto), 1);
  });

  /**
   * The worst shape the reserve has to hold, with its slack stated.
   *
   * 18 header + 178.5 of heading overflow at the 16 line clamp + 248 photo + 28
   * badge + 87 detail minimum is 559.5. The page offers 672, but the guard
   * weighs `doc.y + FINDING_CARD_GAP + blockReserve`, so 8 of those are spent
   * before the reserve is, and a finding may claim 664. That leaves 104.5 of
   * slack, not the 112 an earlier version of this comment claimed by forgetting
   * the gap, and it puts the ceiling on the portrait box near 344 rather than
   * 352. So this is a bound with a number attached rather than a guard close to
   * firing. It is here because the number is the one a future box change has to
   * be checked against, and a comment would not be run.
   */
  it("fits its worst case on a fresh page", async () => {
    // 200 repeats, not 40. Measured at the renderer's 480 point heading width:
    // 40 repeats wrap to 5 lines and 120 to 15, so neither reaches the 16 line
    // clamp this test claims to exercise. 200 wraps to 25 and is clamped, which
    // is what puts headingOverflow at its maximum of 178.5.
    const longHeading = "Countertop ".repeat(200).trim();
    const document: ReportDocument = {
      ...baseDocument,
      findings: Array.from({ length: 3 }, (_, index) => ({
        ...baseDocument.findings[0]!,
        displayOrder: index + 1,
        title: longHeading,
        location: `Kitchen line ${index + 1}`,
        description: "requirement ".repeat(12).trim(),
        screenshotPath: portraitPath,
      })),
    };
    const pdf = await render(document, "worst-case.pdf");

    // `expectEveryPageHasContent` is deliberately NOT called here. Its 1000
    // byte floor is calibrated against manyFindings(9), whose action items page
    // inflates to 3164; this fixture carries one short action item and its last
    // page comes to 885, which is legitimate content rather than a footer-only
    // page. Measured before deciding, not assumed: the page holds three text
    // runs and no image.
    //
    // The bound that matters is not where the bar sits, it is whether the card
    // stayed together. Every page carrying a heading must carry the LOCATION
    // that belongs to it, which is the assertion a short reserve breaks and
    // the one a bar-position check cannot see.
    const contents = pageContentTexts(pdf);
    expect(contents.length).toBe(pageCount(pdf));
    contents.forEach((content, index) => {
      expect(
        SECTION_LABELS,
        `page ${index + 1} of ${contents.length} contains nothing but a label`,
      ).not.toContain(content);
      if (/#\d/.test(content)) {
        expect(
          content,
          `page ${index + 1} carries a heading without its location`,
        ).toMatch(/LOCATION/);
      }
    });
  });
});
