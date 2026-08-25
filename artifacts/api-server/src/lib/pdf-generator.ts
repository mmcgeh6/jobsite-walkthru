import PDFDocument from "pdfkit";
import fs from "fs";
import { logger } from "./logger";
import type { ReportDocument, ReportDocumentFinding } from "./report-document";
import type { SiteStatus } from "./status-vocabulary";
import { calendarDayAt, formatCalendarDay } from "./report-dates";
import { TME_MARK_PNG } from "./brand-mark";
import { beginsAndEndsLikeJpeg } from "./jpeg-markers";

/**
 * The line a general contractor reads to tell two copies of one report apart.
 *
 * Pulled out of the drawing body and exported so it can be tested without a PDF
 * rendering harness. It is the user-visible payoff of the whole editing
 * feature, and it went in untested; the review caught that.
 *
 * Two things it must keep doing:
 *
 *  - Print the revision even when it is 1. A reader who has only ever seen an
 *    unedited report would otherwise have no way to know the document is
 *    versioned at all, so the first "Revision 2" they receive would not
 *    obviously supersede what they already have.
 *  - Take the date from updatedAt, never from `new Date()`. Rendering is lazy
 *    and happens on download, which can be months after the edit, so the render
 *    clock would date the document by when somebody last clicked a button.
 *  - Decide WHICH DAY that instant belongs to in the jobsite's timezone, not
 *    the server's. This used to call `toLocaleDateString` with no `timeZone`,
 *    which uses the process clock, and the Dockerfile sets no `TZ`: production
 *    is UTC. A report generated at 7pm in Houston is already tomorrow in UTC,
 *    so this line has been printing the wrong day on every report generated in
 *    a Texas evening. Fixed with cards 86bb8wxjp/86bb8wxbu rather than on its
 *    own, because those add two more dates to this same header and three
 *    independent answers to "what day is it" on one page is the real defect.
 *
 * THIS LINE NOW MOVES UNDER AN UNCHANGED REVISION, and if you are reading this
 * before changing how a page is drawn, that is the sentence that matters.
 *
 * The enumeration here used to end "so no unchanged revision silently changes
 * its date", and named card 86bb9bv7c as the one thing that would break it.
 * Card 86bbat1q6 is what actually did: `ensureFreshPdf` re-renders on a fourth
 * condition now, when the RENDERER changed, which is by definition a rebuild
 * with `revision` standing still. A general contractor holding a copy can
 * re-download and get different pagination, different "#N" numbering and a
 * different date under the same "Revision 1".
 *
 * That is deliberate and the reasoning is on the migration
 * (0012_report_pdf_layout_version.sql): leaving them stale means the GC acts on
 * a document this system knows is wrong, which is worse. It is stated here
 * rather than only there because this file is what someone edits when they
 * change the drawing, and the old wording actively reassured them the hazard
 * was somebody else's card.
 */
export function revisionLine(
  document: Pick<ReportDocument, "revision" | "updatedAt">,
): string {
  const stamped = formatCalendarDay(calendarDayAt(document.updatedAt));
  return document.revision > 1
    ? `Revision ${document.revision}  |  Updated ${stamped}`
    : `Revision 1  |  Generated ${stamped}`;
}

/**
 * The dark bar at the top of each finding.
 *
 * displayOrder, not a row id. This used to print the model-supplied finding id,
 * which the model can repeat, so two findings in one report could both be "#3".
 * displayOrder is the same 1-based position the web UI shows, so the page and
 * the document now number the same finding the same way.
 */
/**
 * The one line a general contractor reads first on every finding.
 *
 * The timestamp is omitted WITH its separator when there is none, rather than
 * left as a gap. A finding a PM added by hand (card 86bb0vk99) has no moment in
 * the video to point at, and every cheaper option prints something wrong on a
 * client deliverable: interpolating null gives `#3  null  |  TITLE`, a sentinel
 * like "N/A" invites the GC to ask what it means, and dropping only the value
 * leaves `#3    |  TITLE` with a stray pipe that reads as a rendering fault.
 *
 * Every run of whitespace in the title collapses to one space, and that is load
 * bearing rather than tidiness. "One line" is this heading's whole contract, and
 * the title behind it is free text: a PM types it, or a model returns it. Since
 * card 86bb9wmw7 the heading's measured height drives the bar behind it, the
 * advance to the status badge and the page-break reserve, so a title carrying
 * line breaks stops being ugly and starts being wrong.
 *
 * Measured, not feared. A title of 200 newline characters passes the API's
 * `maxLength: 200` untouched, and measured 2380 points: a dark bar three pages
 * tall, and the finding's photograph drawn at y=2458 on a 792 point page, which
 * is to say not on the deliverable at all.
 *
 * U+0085 is in the character class on purpose, and it is the whole reason this
 * is a class rather than `\s`. pdfkit breaks on the UAX#14 mandatory set, and
 * JavaScript's `\s` covers every member of it EXCEPT the next-line character:
 * `/\s/.test("\u0085")` is false. Measured with 200 of each, collapsed and
 * re-measured: LF, CR, VT, FF, U+2028 and U+2029 all come back as one line
 * under `\s` alone, and U+0085 comes back as two hundred. Found by red team,
 * after the `\s` version had already been reviewed and called correct.
 */
export function findingHeading(
  finding: Pick<ReportDocumentFinding, "displayOrder" | "timestamp" | "title">,
): string {
  const title = finding.title
    .toUpperCase()
    .replace(/[\s\u0085]+/g, " ")
    .trim();
  if (!finding.timestamp) return `#${finding.displayOrder}  ${title}`;
  return `#${finding.displayOrder}  ${finding.timestamp}  |  ${title}`;
}

// The GC reads this page, so red has to jump off it.
//
// Record<SiteStatus, ...> and not Record<string, ...>: the lookup below is a
// string index with a grey fallback, so a mistyped key is neither a type error
// nor a crash, it is a client-facing PDF that silently renders every COMPLETE
// finding grey. Binding the key set to the vocabulary makes the compiler own it,
// the same way status-badge.tsx binds to the generated client. Exported so the
// test can assert the key set without a PDF rendering harness.
export const STATUS_COLORS: Record<SiteStatus, [number, number, number]> = {
  "NOT READY": [220, 38, 38],
  "PARTIALLY READY": [217, 119, 6],
  COMPLETE: [22, 163, 74],
};

/**
 * The gap between the previous finding and the top of this one's card.
 *
 * Named because it is the one term that appears TWICE, in the reserve and in
 * the draw, and the whole point of the constants below is that those two can
 * never disagree.
 */
const FINDING_CARD_GAP = 8;

/**
 * What one finding costs vertically, in points, taken from the draws in the
 * findings loop rather than estimated.
 *
 * These exist because the guard that decides "does this finding fit on what is
 * left of the page" used to reserve a flat 200, while the block spends
 * 18 + 188 + 28 = 234 between the top of the card and the first line of the
 * DETAIL block. (Text is drawn inside that span: the card heading, and the
 * status word inside drawStatusBadge. What has nowhere to go is the
 * LOCATION/TRADE/DEFICIENCY block that follows it.) A finding starting in that
 * gap left the detail block past the bottom of the page, and pdfkit answers
 * that by breaking the page underneath the label. 8 of the 11 reports in
 * production on 2026-08-06 carried at least one page whose whole content was
 * the word LOCATION.
 *
 * Keep each of these equal to the FIXED part of the advance it names. They are a
 * description of the code below, not a tuning knob: raising the total until a
 * symptom disappears is what produces the next version of this bug.
 *
 * The header is the one with a variable part. Since card 86bb9wmw7 a heading
 * that wraps adds `headingOverflow` on top of the 18, at both the draw and the
 * reserve, so the 234 quoted above is the one-line case and the floor.
 */
/**
 * Where Texas Metal's mark sits on page 1, and why the numbers are what they are.
 *
 * THE SLOT IS 90pt, NOT THE 54 THAT SIMPLY FITTING IT WOULD GIVE. pdfkit's
 * default text width runs from the left margin to the right one, so a mark
 * tucked against the right margin only gets what is left over. The supplied
 * artwork is near square, so at 54pt it prints three quarters of an inch tall,
 * which reads as a smudge on the document a general contractor receives.
 *
 * THE TEXT COLUMN IS DERIVED FROM THE SLOT, NOT GUESSED. Everything in the
 * page 1 header is drawn at a fixed y, so a line that wraps does not push the
 * line below it down, it lands on top of it. Measured before this constant
 * existed: with no explicit width a project name of 69 characters printed
 * straight over the logo, because an image elsewhere on the page does not move
 * where text wraps, and at 76 it wrapped onto the walkthrough date. Narrowing
 * the column alone makes the second failure MORE likely, not less, which is why
 * the name is also clamped to one line at its call site.
 */
export const MARK_SLOT_PT = 90;
const MARK_GUTTER_PT = 16;
export const MARK_X = 612 - 60 - MARK_SLOT_PT; // letter width, right margin
export const HEADER_TEXT_WIDTH = MARK_X - 60 - MARK_GUTTER_PT;

const FINDING_HEADER_HEIGHT = 18; // doc.y = cardY + 18 + headingOverflow
const FINDING_BADGE_HEIGHT = 28; // doc.y = doc.y + 28

/**
 * How tall a finding's picture is allowed to be, by the shape of the picture.
 *
 * There used to be one number here, 180, and a matching constant of 188 for the
 * advance. `fit` preserves aspect ratio, so one box means the binding edge
 * decides the size: a 16:9 frame filled the 295 points of width, and a 9:16
 * frame bound on height and printed 101 points wide, about an inch and a half,
 * with an empty column beside it. Of the 73 findings across the five reports
 * readable from one account on 2026-08-24, 50 were portrait, because a
 * walkthrough filmed upright on a phone is portrait video. Those five are the
 * population every measurement in this comment is taken over, and they are not
 * the same set as the eleven reports the comments below and in
 * pdf-layout-version.ts cite from earlier dates.
 *
 * 240 is measured, not chosen. Re-rendering the five real production reports at
 * candidate heights, the page cost is a STEP rather than a slope: one of them
 * sits just under the two-findings-per-page threshold, so it pays five pages at
 * any increase at all and pays nothing more until 245. Across the five, 68
 * pages today and 74 at 240, and 245 costs one more. 241 through 244 were NOT
 * measured, so "the last free value" would be a claim past the evidence; what
 * was measured is that 240 costs 74 pages and 245 costs 75.
 *
 * THE PAGE COST IS NOT GUARDED BY ANY TEST, and this is the same admission
 * FINDING_DETAIL_MIN_HEIGHT makes below. The evidence is five documents that do
 * not live in this repository. What IS guarded is the drawn size: the test
 * pins it with `toBeCloseTo(..., 0)`, which is half a point, so moving 240 to
 * 245 goes red. That is drift protection, not cost protection. Nothing in the
 * suite can tell you whether a new number costs a client another twenty pages,
 * so re-measure against real reports before changing it.
 *
 * The predicate has no aspect floor, so an extreme portrait gets the tall box
 * and gains almost nothing: measured, 120x20000 draws 1.44 wide and spends 248
 * points doing it, against 1.08 and 180 before. No walkthrough produces that,
 * and a floor is worth adding the day one does.
 *
 * The cliff is real and left in deliberately: 1090x1080 draws 181.7 wide and
 * 1080x1090 draws 237.8, so a 2% difference in shape is a 31% difference in
 * print. The continuous form, clamping `imgWidth * h / w` between the two,
 * removes the branch and also widens 4:3 photographs, which bind on height
 * today. It is a separate card because it moves every landscape picture between
 * 1.0 and 1.64, which is exactly the guarantee the golden digest in
 * `pdf-generator-pagination.test.ts` exists to hold.
 */
const PHOTO_BOX_HEIGHT_LANDSCAPE = 180;
const PHOTO_BOX_HEIGHT_PORTRAIT = 240;

/**
 * The white space above and below a picture, once each.
 *
 * The old 188 was 4 + 180 + 4 and read as a single constant, which hid that one
 * of the two halves was the literal `doc.y + 4` at the draw. Both halves are
 * this constant now, so the two cannot drift apart; before, changing that 4
 * desynchronised the advance from the ink silently.
 * Not to be confused with FINDING_CARD_GAP, which is the gap BETWEEN findings.
 */
const PHOTO_GAP_PT = 4;

/**
 * What pdfkit hands back from `openImage`, and what it accepts back.
 *
 * `@types/pdfkit` is at 0.17.6 and knows neither: it declares no `openImage`
 * at all, and `ImageSrc` is `Buffer | ArrayBuffer | string`, so handing an
 * opened image to `image()` is a second, independent type error. Both casts are
 * owned here rather than sprinkled at the call sites, so there is one place
 * recording that the types are behind the runtime.
 *
 * Probed against the installed pdfkit 0.18.0 rather than assumed, in both
 * directions: `openImage` returns width, height and orientation, and
 * `image(openedImage, ...)` draws. That is the distinction that separates this
 * from the `as Date` in CLAUDE.md, which asserted a runtime fact that was false.
 */
interface OpenedImage {
  width: number;
  height: number;
  /**
   * EXIF orientation. ABSENT rather than 1 on a format that does not carry it,
   * which is why every read of it defaults.
   */
  orientation?: number;
  /**
   * Everything else pdfkit put on this object and needs back when it draws.
   *
   * Declared, and deliberately impossible to satisfy by hand, because the two
   * fields above are what this file READS and they are nowhere near what
   * `image()` REQUIRES: it reaches for the object's own `embed`, its `obj` and
   * its label. Without this brand a future caller could build a plausible
   * `{ width, height }`, pass the type checker, and fail inside pdfkit. The
   * only way to obtain one of these is to have opened it.
   */
  readonly [OPENED_BY_PDFKIT]: true;
}

/** Brand key for OpenedImage. Not exported, so nothing outside can forge one. */
declare const OPENED_BY_PDFKIT: unique symbol;

interface PdfkitImageApi {
  openImage(src: string): OpenedImage;
  image(
    src: OpenedImage,
    x: number,
    y: number,
    options: { fit: [number, number] },
  ): unknown;
}

/**
 * A finding's picture, measured once and used by both the reserve and the draw.
 *
 * Resolved beside `photoPath` and for the same reason its comment gives:
 * deciding twice lets the reserve and the draw disagree, and every layout
 * defect this renderer has shipped was exactly that disagreement.
 */
interface MeasuredPhoto {
  image: OpenedImage;
  boxHeight: number;
  advance: number;
}

/**
 * A picture this render left out, and which of the two reasons it was.
 *
 * The two are kept apart all the way to the caller rather than counted
 * together. "The frame is missing" is the line an operator acts on, so saying
 * it about a file sitting on disk sends them looking for an extraction failure
 * that did not happen, and a caller that collapses them writes that lie into
 * its own log.
 */
export type OmittedPhoto = {
  findingOrder: number;
  path: string;
  reason: "missing" | "unreadable";
};

/** What a render reports about itself. */
export type RenderOutcome = {
  omittedPhotos: OmittedPhoto[];
};

/**
 * A measurement, or the reason there is not one.
 *
 * The reason is carried rather than discarded so the warning further down can
 * name it. A null with no cause is what made "could not be read" a dead end
 * for whoever reads the logs.
 */
type PhotoMeasurement =
  | { photo: MeasuredPhoto; err?: undefined }
  | { photo: null; err: unknown };

/**
 * Open a screenshot and decide how tall its box is, or answer null.
 *
 * THE PREDICATE READS THE SHAPE PDFKIT WILL DRAW, NOT THE SHAPE ON DISK.
 * `openImage` reports raw pixel dimensions, and `image()` swaps them before it
 * fits whenever EXIF orientation is above 4. A photograph taken upright on a
 * phone is commonly stored as landscape pixels with orientation 6, so reading
 * the raw fields calls it landscape, hands it the short box, and prints it at
 * the width this whole change exists to fix. Every writer of `screenshot_path`
 * strips EXIF today, so this is latent rather than live, and nothing connects
 * those modules to this decision.
 *
 * NULL ON FAILURE RATHER THAN A THROW. This runs BEFORE the try/catch that has
 * always wrapped the draw, so an unguarded open would turn one undecodable
 * screenshot into a failed report, which is worse than the defect being fixed
 * and invisible to every fixture, all of which use valid images. Null puts the
 * finding on the same path as one whose file is absent, which the reserve, the
 * draw and the caller all already handle.
 */
function measureFindingPhoto(
  doc: PDFKit.PDFDocument,
  photoPath: string,
): PhotoMeasurement {
  // BEFORE the open, because the open is what cannot tell. pdfkit reads SOF for
  // the dimensions and never looks at the end of the file, so a half-written
  // screenshot opens, reports its declared size and draws. See the docblock on
  // `beginsAndEndsLikeJpeg` for what this does and does not claim, and for why a
  // wrong answer here is safe.
  if (!beginsAndEndsLikeJpeg(photoPath)) {
    return {
      photo: null,
      err: new Error(
        `screenshot does not begin like a JPEG or carries no terminal marker: ${photoPath}`,
      ),
    };
  }

  let image: OpenedImage;
  try {
    image = (doc as unknown as PdfkitImageApi).openImage(photoPath);
  } catch (err) {
    // Kept rather than swallowed. "Could not be read" is the line an operator
    // acts on, and without the cause they cannot separate a truncated JPEG
    // from EACCES from a format pdfkit does not know.
    return { photo: null, err };
  }
  // A dimension of zero is not a picture, and it is not merely useless: pdfkit
  // recognises an already-opened image by the truthiness of `width && height`,
  // so an object carrying a zero falls through to being treated as a path and
  // `image()` throws ERR_INVALID_ARG_TYPE. Probed with a JPEG whose SOF marker
  // declares height 0: it opens cleanly and reports its real width against a
  // height of zero. Refusing it here puts the finding on the photoless path
  // instead of into the draw's catch.
  if (
    !Number.isFinite(image.width) ||
    !Number.isFinite(image.height) ||
    image.width <= 0 ||
    image.height <= 0
  ) {
    return {
      photo: null,
      err: new Error(
        `screenshot has a zero or non-finite dimension: ${image.width}x${image.height}`,
      ),
    };
  }

  // Conditional on the document, not only on the file: pdfkit honours
  // `ignoreOrientation` from the `image()` options or the PDFDocument options,
  // and this renderer sets neither, so the draw always applies the rotation.
  // Setting it anywhere would desynchronise this predicate from the draw in
  // silence, which is the failure this whole function is shaped to avoid.
  const swapped = (image.orientation ?? 1) > 4;
  const drawnWidth = swapped ? image.height : image.width;
  const drawnHeight = swapped ? image.width : image.height;
  const boxHeight =
    drawnHeight > drawnWidth
      ? PHOTO_BOX_HEIGHT_PORTRAIT
      : PHOTO_BOX_HEIGHT_LANDSCAPE;
  return {
    photo: {
      image,
      boxHeight,
      advance: PHOTO_GAP_PT + boxHeight + PHOTO_GAP_PT,
    },
  };
}

/**
 * The dark bar behind a finding's heading.
 *
 * A tight fit around one line of 10pt Helvetica-Bold on purpose, and the
 * arithmetic is worth stating because 12 looks like it cannot hold a line that
 * `heightOfString` calls 11.9. It can, because the two measure different things.
 * The heading is inset 2 points into the bar, and the deepest ink a 10pt line
 * can put on the page is ascender plus descender, 7.18 + 2.07 = 9.25 points at
 * pdfkit 0.18.0's metrics. 2 + 9.25 = 11.25 sits inside 12 with 0.75 to spare.
 * `heightOfString` returns 11.9 because it counts leading, which is space
 * between lines rather than ink.
 *
 * That slack is thin and the inset is what spends it: an inset above 2.75 puts
 * ink below the bar. This comment previously argued the fit from "the heading is
 * uppercased so it has no descenders", which is not a property of the heading. A
 * PM can type a title containing a comma, a semicolon or brackets, and
 * `toUpperCase` leaves every one of them descending.
 *
 * Kept as the FLOOR rather than recomputed, so a heading that does not wrap
 * renders exactly as it always has.
 *
 * Not to be confused with FINDING_HEADER_HEIGHT above, which is eleven lines
 * away and describes the same visual element meaning something else: this is
 * how tall the rectangle is PAINTED, that is how far the cursor ADVANCES past
 * it. The two differ by the 6 points of white between the bar and the badge.
 */
const FINDING_CARD_BAR_HEIGHT = 12;

/**
 * The most a single heading is allowed to grow the layout.
 *
 * A ceiling rather than a length cap on the title, which card 86bb9wmw7 argued
 * against and which this does not do: nothing is truncated until a heading is
 * longer than every title the API will accept.
 *
 * It is here because the two writers of `findings.title` disagree about length.
 * The PM-facing routes cap it at `maxLength: 200` in openapi.yaml; the Gemini
 * path declares a plain string with no maximum, and the column is `text`.
 * Without a ceiling, a model returning a 10,000 character title sizes a filled
 * rectangle to 119,000 points.
 *
 * 16 is double the measured worst case, and the measurement is the point. This
 * constant was 8 on the reasoning that "the worst title the API accepts measures
 * four lines", which red team showed was wrong twice over. 200 characters of "W"
 * is five lines, not four. And `maxLength` counts UTF-16 code units while
 * `toUpperCase` can expand a code point 1:3, so 200 units of U+FB04 become 600
 * characters and measure EXACTLY eight lines: a ceiling equal to its own worst
 * case, reachable by paste from the PM route, held only by a floating point
 * comparison of 95.19999999999999 against 95.20000000000005. Any font metric
 * drift would have started ellipsizing titles the API declares legal.
 *
 * The reserve stays affordable at 16: overflow 178.5 gives a block reserve of
 * 499.5 for a landscape picture and 559.5 for a portrait one, against the 664 a
 * finding may claim on a fresh page. (484.5 until the picture's box became
 * shape-dependent, when the photo term went from a flat 188 to 188 or 248.)
 *
 * The DRAW is bounded to the same number, not just the arithmetic. Bounding one
 * and not the other is what silently loses text: the bar would stop while
 * `text()` kept going, printing white on white below it.
 */
export const MAX_FINDING_HEADING_LINES = 16;
/**
 * LOCATION and its value through the first line of the deficiency text.
 *
 * Measured at 69 points on a real report by instrumenting pdfkit and reading
 * the y advances (321.7 at the LOCATION line, 390.7 after the first line of the
 * description). Carried at 72, so a font metric drift of up to 3 points cannot
 * reopen the orphan; that is slack, not rounding.
 *
 * THIS IS THE ONE CONSTANT HERE THAT BUYS SOMETHING RATHER THAN DESCRIBING
 * SOMETHING, and it is not free. Only the LOCATION line has to fit for the
 * orphan to be impossible, because it is the one label/value pair that shares a
 * captured coordinate, and that needs roughly 24. Reserving the detail block's
 * opening lines instead keeps a finding's heading, photo, status and location
 * together, so a general contractor is not handed a photo whose location is on
 * the next sheet.
 *
 * It does NOT guarantee a whole card on one page, and cannot: this is a fixed
 * reserve, while a deficiency paragraph is any length, so a long enough one
 * still wraps. That wrapping is ordinary typographic flow rather than the
 * defect this fixes. Making the guarantee total would mean measuring the real
 * detail height with heightOfString and adding a continuation layout for a
 * finding taller than a page, which is a pagination redesign and a different
 * card. Raised by CodeRabbit against an earlier version of this comment that
 * claimed the stronger property.
 *
 * The price, measured over 476 generated report shapes rather than argued:
 * about 5% more pages on average against the old renderer, and up to a third
 * more on some shapes. Dropping to 24 produces zero stranded labels too and
 * about 14% fewer pages than this. None of the 11 real production reports grew
 * a page either way, which is why this was affordable; a client who starts
 * complaining about page counts should have this number lowered, not the
 * orphan fix reverted.
 */
const FINDING_DETAIL_MIN_HEIGHT = 87;

/*
 * 72 -> 87 with card 86bb8wxbu, which adds an unconditional ADDED line to the
 * block this reserves.
 *
 * Measured, not tuned, by the method the comment above documents: instrument
 * pdfkit and read the advances. Deliberately measured on the NO-TRADE path,
 * because this is a MINIMUM and `trade` is conditional; instrumenting the
 * repo's own `findingsWithPhotos` fixture would have baked a TRADE line into a
 * constant that has to hold without one, over-reserving on every finding that
 * has no trade and paying the page cost the comment above warns about.
 *
 *   detailStart -> first line of the deficiency text, trade absent:
 *     without ADDED   41.89
 *     with ADDED      56.29   (delta 14.40)
 *
 * 72 + 14.40 = 86.4, rounded up. That preserves the margin the 72 already
 * carried rather than spending it, which matters because the slack is what
 * absorbs a wrapped LOCATION value.
 *
 * NOT COVERED BY A TEST, and said plainly so "measured, not tuned" above does
 * not read as "guarded". Reverting this to 72 leaves all 32 pagination tests
 * passing: the reserve test catches gross drift (zeroing the constant goes red
 * on the 5-finding shape) but not a 15pt shortfall. A boundary fixture that
 * pinned the exact value would break on any legitimate layout change, which is
 * why there isn't one. What a wrong reserve produces here is not a crash but a
 * finding card silently split across two sheets, so if this number is ever
 * changed, re-measure rather than trusting the suite.
 */

/**
 * The y a label was actually drawn at, which is not always the y it was asked
 * for.
 *
 * `text()` breaks the page by itself when the y it is given is past the bottom
 * of the current one, and it then draws at the top of the next page. Anything
 * that wants to put a value BESIDE that label has to use where the label
 * landed. Reusing the requested y positions the value with a coordinate that
 * belongs to the previous page, which is still past the bottom, so `text()`
 * breaks a SECOND time and the label is left alone on a page of its own. That
 * is precisely how the one word pages were produced.
 *
 * Exported for the same reason revisionLine and findingHeading are: it makes
 * the invariant testable without a rendering harness. The reserve above should
 * keep the page-changed branch unreachable through generatePdf, which is why it
 * is tested directly instead.
 */
export function drawnLabelY<TPage extends { margins: { top: number } }>(
  requestedY: number,
  pageBefore: TPage,
  pageAfter: TPage,
): number {
  return pageAfter === pageBefore ? requestedY : pageAfter.margins.top;
}

/**
 * Render a report to a PDF at `outputPath`.
 *
 * Takes a ReportDocument, which is always loaded from the database, so this is
 * callable both when a report is first created and every time it is edited
 * afterwards. It used to take the Gemini result directly, which is why for the
 * first six months of this codebase a PDF was written once and could never be
 * rebuilt (spike 86bb52qmj).
 *
 * The caller owns atomicity. This writes straight to outputPath, so a caller
 * replacing a file someone might be downloading must render to a temporary path
 * and rename; ensure-fresh-pdf.ts does exactly that.
 */
export async function generatePdf(
  document: ReportDocument,
  outputPath: string,
): Promise<RenderOutcome> {
  return new Promise((resolve, reject) => {
    // What this render actually left out, filled in by `draw()` below and
    // handed back so the caller can decide about the document it got rather
    // than about the one it predicted. A guard that reads the filesystem
    // beforehand is a second opinion on what pdfkit will do, and a second
    // opinion can disagree: a file of exactly `FF D8 FF D9` carries both
    // markers and is still refused by pdfkit for having no SOF, so a
    // path-based guard would call it fine, the render would drop its picture,
    // and the rebuild would replace a good stored document with a poorer one.
    // That is the loss the guard exists to prevent, arriving through the
    // guard. There is one answer here, and it is what happened.
    const omittedPhotos: OmittedPhoto[] = [];
    const doc = new PDFDocument({
      size: "LETTER",
      margins: { top: 60, bottom: 60, left: 60, right: 60 },
      bufferPages: true,
    });

    const stream = fs.createWriteStream(outputPath);
    doc.pipe(stream);

    // Attached HERE, not after the drawing below.
    //
    // The listeners used to go on at the very end, ~280 lines later. Any
    // synchronous throw in the drawing body rejected the promise with the
    // stream still open and never destroyed, and on Linux unlinking a file that
    // still has an open descriptor keeps its blocks allocated until that
    // descriptor closes, which never happened. Every such failure permanently
    // cost one fd and the partial PDF's bytes on a 10GB disk until restart.
    //
    // A throw in here is a contemplated failure, not a theoretical one: the
    // grey-status fallback below exists precisely because a crash during
    // generation loses the whole report.
    let settled = false;
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      stream.destroy();
      reject(err);
    };
    stream.on("error", fail);
    stream.on("finish", () => {
      if (settled) return;
      settled = true;
      resolve({ omittedPhotos });
    });

    try {
      draw();
    } catch (err) {
      fail(err);
    }
    return;

    function draw() {
      const pageWidth = doc.page.width - 120;
      const primaryColor: [number, number, number] = [30, 30, 30];
      const silverColor: [number, number, number] = [160, 160, 168];
      // silverColor's legible sibling, for page 1 only. See the call site: the
      // same grey clears 6:1 on the dark footer bar and only 2.6:1 on white.
      const subtitleGray: [number, number, number] = [110, 110, 116];
      const lightGray: [number, number, number] = [245, 245, 247];
      const borderGray: [number, number, number] = [210, 210, 215];

      const drawStatusBadge = (
        x: number,
        y: number,
        status: SiteStatus,
        width = 120,
        height = 20,
      ) => {
        // The `??` looks unreachable to the compiler now that both the parameter
        // and the map are keyed by SiteStatus, and for anything this image writes
        // it is: Gemini output passes a Zod enum before it ever gets here. It stays
        // because the value ultimately comes from a plain `text` column, and a
        // grey badge is a far better failure than a crash inside PDF generation,
        // which would lose the whole report rather than one colour.
        const color = STATUS_COLORS[status] ?? [100, 100, 100];
        doc.roundedRect(x, y, width, height, 4).fill(color);
        doc
          .fontSize(9)
          .fillColor("white")
          .font("Helvetica-Bold")
          .text(status, x, y + 5, { width, align: "center" });
      };

      const drawDivider = (y: number) => {
        doc
          .moveTo(60, y)
          .lineTo(60 + pageWidth, y)
          .strokeColor(borderGray)
          .lineWidth(0.5)
          .stroke();
      };

      // ─── Page 1 Header ───────────────────────────────────────────────
      // TME header bar
      doc.rect(0, 0, doc.page.width, 8).fill(primaryColor);

      // Texas Metal's mark, top right, as supplied. This is the one surface
      // that gets the full artwork: it renders at print resolution from a
      // 1447px source, where the chrome bevel it was drawn with actually reads.
      // The app uses a reduced one-colour glyph because a bevel turns to mush
      // below about 96px, and the app draws it at 16 to 28.
      //
      // The slot is 90pt, not the 54pt that simply fitting it against the right
      // margin would give. At 54 the near-square mark renders about three
      // quarters of an inch tall, which is a smudge rather than a logo on the
      // document a general contractor reads.
      doc.image(TME_MARK_PNG, MARK_X, 30, {
        fit: [MARK_SLOT_PT, MARK_SLOT_PT],
      });

      doc
        .fontSize(20)
        .fillColor(primaryColor)
        .font("Helvetica-Bold")
        .text("SITE READINESS REPORT", 60, 30, {
          width: HEADER_TEXT_WIDTH,
          align: "left",
        });

      doc
        .fontSize(10)
        // NOT silverColor, and the difference is a legibility floor rather than
        // taste. That colour measures 2.6:1 against white, which is below the
        // 4.5:1 needed for text and made the client's own name the least
        // readable line on page 1. It survived because the same colour is
        // legible in its other home, the dark footer bar, where it clears 6:1.
        .fillColor(subtitleGray)
        .font("Helvetica")
        .text("Texas Metal Equipment", 60, 55, { width: HEADER_TEXT_WIDTH });

      // Project name & date
      doc.fontSize(13).fillColor(primaryColor).font("Helvetica-Bold");
      // The project is mandatory, its name is NOT NULL, and the generate route
      // trims and rejects a blank one, so nothing reachable through the API lands
      // here empty. The fallback is for a name written straight into the database,
      // which is the only remaining way to get one.
      const displayName = document.projectName.trim() || "Unnamed Project";
      // EXPLICIT WIDTH AND A ONE LINE CLAMP, and both are load bearing. With no
      // width, pdfkit lets text run from x=60 to the right margin at 552, which
      // is 54pt PAST where the mark starts: measured, a 69 character project
      // name printed straight over the logo and never wrapped, because an image
      // elsewhere on the page does not change where text wraps. At 76 characters
      // it did wrap, onto the walkthrough date below, which is drawn at a fixed
      // y and does not move. The clamp is what makes the fixed rows beneath
      // this one safe: measured, an 86 character name still ends on one line.
      doc.text(displayName, 60, 80, {
        width: HEADER_TEXT_WIDTH,
        height: doc.currentLineHeight(),
        ellipsis: true,
      });

      if (document.walkthroughDate) {
        doc
          .fontSize(10)
          .fillColor([100, 100, 100])
          .font("Helvetica")
          .text(`Walkthrough Date: ${document.walkthroughDate}`, 60, 98);
      }

      // The revision line, and the reason this whole module was decoupled.
      //
      // A general contractor may be holding two copies of the same report. This
      // is the only thing on the page that tells them apart: the old line said
      // "Report Generated: <date>", which is the same string on both when they
      // were produced on the same day.
      //
      // The revision is printed even when it is 1. Omitting it there would look
      // tidier and would mean a reader who has only ever seen an unedited report
      // has no way to know the document is versioned at all, so the first time
      // they receive a "Revision 2" they cannot tell whether it supersedes what
      // they have or is a different document.
      //
      // The date comes from updatedAt, not from `new Date()`. Rendering happens
      // lazily on download, which can be months after the edit, and stamping the
      // render time would date the document by when someone last clicked
      // download.
      const dateText = revisionLine(document);
      doc
        .fontSize(10)
        .fillColor([100, 100, 100])
        .font("Helvetica")
        .text(dateText, 60, 112);

      // Overall status badge
      drawStatusBadge(60, 132, document.overallStatus, 160, 24);

      drawDivider(168);

      // Summary
      doc
        .fontSize(11)
        .fillColor(primaryColor)
        .font("Helvetica-Bold")
        .text("SUMMARY", 60, 180);

      doc
        .fontSize(10)
        .fillColor([50, 50, 50])
        .font("Helvetica")
        .text(document.summary, 60, 196, { width: pageWidth, lineGap: 3 });

      drawDivider(doc.y + 16);

      // ─── Findings ────────────────────────────────────────────────────
      doc
        .fontSize(14)
        .fillColor(primaryColor)
        .font("Helvetica-Bold")
        .text("FINDINGS", 60, doc.y + 20);

      doc.moveDown(0.5);

      for (const finding of document.findings) {
        // Resolved once, and used for BOTH the reserve below and the draw
        // further down. Deciding twice with two existsSync calls lets the
        // reserve and the draw disagree about whether there is a photo, and the
        // disagreement that matters is reserving nothing for an image that then
        // renders.
        const photoPath =
          finding.screenshotPath !== null &&
          fs.existsSync(finding.screenshotPath)
            ? finding.screenshotPath
            : null;

        // Measured here, beside the resolution above, for the reason its
        // comment gives. `photo` is null both when there is no file and when
        // there is one that cannot be opened; the two are told apart at the
        // logging branch below, because "the frame is missing" is the signal
        // an operator acts on and it would be a lie about the second case.
        const measured = photoPath ? measureFindingPhoto(doc, photoPath) : null;
        const photo = measured?.photo ?? null;

        // How far this heading runs PAST its first line, and zero for every
        // heading short enough not to wrap.
        //
        // The heading is drawn with a wrapping width, so a long title runs onto
        // a second line, and three things downstream used to assume it never
        // did: the bar drawn behind it, the advance to the status badge, and the
        // reserve below. The badge is a filled rectangle painted after the
        // heading, so it covered the wrapped line rather than sitting under it
        // (card 86bb9wmw7).
        //
        // Expressed as the OVERFLOW rather than as the total height so that the
        // fixed numbers above stay the answer whenever nothing wraps. A heading
        // on one line therefore renders byte for byte as it did before this
        // change, which is what makes it safe to ship against reports already in
        // a client's hands.
        //
        // The price, measured over 216 shapes rendered on both renderers rather
        // than argued: headings of 32, 48 and 75 characters, which is the entire
        // range that exists in production, moved the page count on 0 of 162
        // shapes. An 86 character heading, which wraps, moved 10 of 54, always
        // upward, for 6.9% more pages across that group and 1.7% overall. That
        // cost is paid only by a document that was previously printing its own
        // title underneath its status badge.
        //
        // Both measurements go through the same call with the same options, so a
        // pdfkit metric change moves them together and cancels, instead of
        // turning a font update into a silent layout shift. The font has to be
        // selected BEFORE measuring: heightOfString reads the CURRENT font.
        //
        // The Math.max is unreachable today and no test can kill it, which is
        // recorded here rather than left as an unexplained mutation survivor:
        // findingHeading always returns at least "#N  TITLE", and a non-empty
        // string is never shorter than one line, so the subtraction cannot go
        // negative. It stays because the cost is nothing and the failure it
        // would prevent is silent: a negative overflow shrinks both the bar and
        // the reserve, which is this bug again with the sign flipped.
        const headingText = findingHeading(finding);
        const headingWidth = pageWidth - 12;
        doc.fontSize(10).font("Helvetica-Bold");
        const headingLineHeight = doc.heightOfString("X", {
          width: headingWidth,
        });
        // Clamped to MAX_FINDING_HEADING_LINES, and the same `headingHeight` is
        // handed to `text()` below so the ink and the arithmetic agree about
        // where the heading ends.
        const headingHeight = Math.min(
          headingLineHeight * MAX_FINDING_HEADING_LINES,
          doc.heightOfString(headingText, { width: headingWidth }),
        );
        const headingOverflow = Math.max(0, headingHeight - headingLineHeight);

        // What this finding needs before its detail block has somewhere to go.
        // Compare against maxY, which is where pdfkit itself breaks, rather
        // than page.height. With these margins they are 732 and 792, so the old
        // comparison granted itself 60 points that do not exist, which was half
        // of why the flat 200 was not enough. (The action items section below still
        // compares against page.height. It is not a live overflow there, since
        // its guards fire at 632 and 712 against a maxY of 732, but it is the
        // discredited convention and should not be copied from.)
        //
        // headingOverflow is in here for the same reason it is in the draw: a
        // wrapped heading pushes everything below it down, and a reserve that
        // ignored that would put the detail block past the bottom of the page
        // and reopen the stranded label that PR #46 closed.
        const blockReserve =
          FINDING_HEADER_HEIGHT +
          headingOverflow +
          (photo ? photo.advance : 0) +
          FINDING_BADGE_HEIGHT +
          FINDING_DETAIL_MIN_HEIGHT;

        if (doc.y + FINDING_CARD_GAP + blockReserve > doc.page.maxY()) {
          doc.addPage();
        }

        const cardY = doc.y + FINDING_CARD_GAP;

        // Card background. Grows with the heading so a wrapped line still sits
        // on the bar rather than on the white page below it.
        doc
          .rect(60, cardY, pageWidth, FINDING_CARD_BAR_HEIGHT + headingOverflow)
          .fill(primaryColor);

        // Finding header.
        //
        // fontSize and font are deliberately NOT restated here. The measurement
        // above and this draw have to use one font, and restating it is exactly
        // how the two would come to differ. Verified rather than assumed, in
        // pdfkit 0.18.0: neither heightOfString, addPage, fill nor fillColor
        // touches the current font, so Helvetica-Bold at 10 still holds here.
        // The dependency is positional, so anything inserted between the two
        // that selects a font breaks this silently.
        //
        // `height` bounds the ink to the same box the bar was sized for. Without
        // it a heading past the ceiling keeps drawing below the bar, white on
        // white, which loses text instead of showing it truncated.
        doc.fillColor("white").text(headingText, 66, cardY + 2, {
          width: headingWidth,
          height: headingHeight,
          ellipsis: true,
        });

        doc.y = cardY + FINDING_HEADER_HEIGHT + headingOverflow;

        // Screenshot
        //
        // `photoPath` is tested alongside `photo` for the type checker, not for
        // the logic: a measurement only exists when the resolution above found
        // a file, so the second test cannot independently fail. It is what lets
        // the omission recorded below name the path that was actually opened.
        if (photo && photoPath) {
          try {
            const imgWidth = Math.min(pageWidth * 0.6, 320);
            const imgX = 60;

            // WHAT HAPPENS IF THIS THROWS, since the reserve above already
            // counted the picture. The catch neither draws nor advances, so
            // the block comes out SHORTER than was reserved for it. That is
            // the safe direction and is left alone deliberately: over
            // reserving can only make the page break fire early, never strand
            // a detail block past the bottom of a page, which is the failure
            // this file exists to prevent. Advancing anyway would print a
            // blank gap where a picture is not. The asymmetry predates the
            // shape-dependent box; it was the same when the reserve added a
            // flat 188.
            //
            // WHAT REACHES THIS CATCH, probed rather than reasoned, because an
            // earlier version of this comment claimed nothing did.
            //
            // NOT A TRUNCATED JPEG, AND THAT IS NO LONGER FOR THE REASON THIS
            // COMMENT USED TO GIVE. pdfkit forwards JPEG scan data as
            // DCTDecode without decoding it, so a file cut above the
            // start-of-frame marker opens, measures and draws: probed on a
            // 1080x1920 frame, the cuts at 20, 50 and 90 per cent all embedded
            // while the cuts at 2 and 5 per cent threw at the open. This block
            // used to close by naming a trailing-marker check in the
            // measurement as the thing that would catch the rest. That check
            // now exists, in `beginsAndEndsLikeJpeg`, so those files are
            // refused before the open and never reach here.
            //
            // Nor a corrupted one whose damage stops short of the end: it still
            // opens and draws, because neither pdfkit nor that check decodes
            // anything. `pdf-generator-pagination.test.ts` pins both halves.
            //
            // A ZERO DIMENSION does. pdfkit tells an opened image apart from a
            // path by the truthiness of `width && height`, so an object
            // carrying a zero is treated as a path and throws
            // ERR_INVALID_ARG_TYPE here. `measureFindingPhoto` refuses those,
            // which is what makes this branch quiet rather than unreachable,
            // and the difference matters: delete that guard and this catch
            // starts firing on a picture the reserve already counted.
            //
            // A PNG would be worse than this catch rather than caught by it:
            // one carrying an alpha channel is decoded by png-js, which
            // rethrows a zlib error from a callback, OUTSIDE any try. That is
            // a process exit. Nothing writes a PNG screenshot here today.
            //
            // The guard that used to sit here is gone on purpose. The block
            // reserve above already includes photo.advance, so this one
            // could only fire when that reserve is wrong, and what it did about
            // it was add a page mid-block, leaving the header on one page and
            // the photo on the next. A backstop that splits the card is a worse
            // outcome than the miscalculation it is covering for, and it hid
            // the wrong reserve instead of surfacing it.
            (doc as unknown as PdfkitImageApi).image(
              photo.image,
              imgX,
              doc.y + PHOTO_GAP_PT,
              { fit: [imgWidth, photo.boxHeight] },
            );
            doc.y = doc.y + photo.advance;
          } catch (err) {
            // Counted too. The measurement said this picture was drawable and
            // the draw then threw, so the document came out without it exactly
            // as if the file had been unreadable, and the caller has to hear
            // about it for the same reason.
            //
            // NO TEST REACHES THIS PUSH, and that is recorded rather than left
            // to be discovered as coverage. The only input that reached this
            // catch was a zero dimension, which the measurement refuses, and
            // the marker check now excludes the PNG path as well, so deleting
            // this push leaves the behavioural suite green. It is defensive,
            // like the catch it sits in.
            omittedPhotos.push({
              findingOrder: finding.displayOrder,
              // `photoPath`, not the row's column. Reaching this branch at all
              // means the measurement succeeded, which means the resolution
              // above found a file, so this is the path that was actually
              // opened rather than the one the row happens to name.
              path: photoPath,
              reason: "unreadable",
            });
            logger.warn({ err, path: photoPath }, "Failed to embed screenshot");
          }
        } else if (finding.screenshotPath) {
          // The row names a file that is not there, OR one that is there and
          // cannot be opened. Silently omitting either was how a regenerated
          // PDF could come out with fewer images than the one it replaced, with
          // nothing in the logs.
          //
          // The two are logged apart on purpose. "The frame is missing" is the
          // line an operator READS, so applying it to a file that is present
          // and undecodable sends them looking for an extraction failure that
          // did not happen. The same distinction is now what the caller acts
          // on, rather than only what an operator reads: it is recorded on the
          // outcome below, so ensure-fresh-pdf.ts can decide about the picture
          // this render actually dropped instead of guessing beforehand which
          // ones it would.
          omittedPhotos.push({
            findingOrder: finding.displayOrder,
            // `photoPath` when there is one, for the same reason the draw's
            // catch uses it: that is the file that was actually opened. It is
            // null exactly when the reason is "missing", where the row's column
            // is the only path there is.
            path: photoPath ?? finding.screenshotPath,
            reason: photoPath ? "unreadable" : "missing",
          });
          logger.warn(
            {
              path: finding.screenshotPath,
              finding: finding.displayOrder,
              err: measured?.err,
            },
            photoPath
              ? "A finding's screenshot is present but could not be read; rendering the PDF without it"
              : "A finding's screenshot file is missing; rendering the PDF without it",
          );
        }

        // Status badge
        drawStatusBadge(60, doc.y + 4, finding.status, 140, 20);
        doc.y = doc.y + 28;

        // Finding details
        //
        // LOCATION is the one label here that shares a line with its value, so
        // it is the one that has to be told where the label actually landed.
        // TRADE and DEFICIENCY below read the live doc.y, which is already
        // correct after a break.
        const detailStartY = doc.y;
        const pageBeforeLabel = doc.page;

        doc
          .fontSize(9)
          .fillColor([80, 80, 80])
          .font("Helvetica-Bold")
          .text("LOCATION", 60, detailStartY);
        doc
          .fontSize(9)
          .fillColor([50, 50, 50])
          .font("Helvetica")
          .text(
            finding.location,
            110,
            drawnLabelY(detailStartY, pageBeforeLabel, doc.page),
          );

        if (finding.trade) {
          doc
            .fontSize(9)
            .fillColor([80, 80, 80])
            .font("Helvetica-Bold")
            .text("TRADE", 60, doc.y + 4);
          doc
            .fontSize(9)
            .fillColor([50, 50, 50])
            .font("Helvetica")
            .text(finding.trade, 110, doc.y);
        }

        // ADDED: the day this finding entered the report. Card 86bb8wxbu.
        //
        // Labelled, and never printed bare, because this card already shows a
        // second time value: `#3  00:01:23  |  TITLE` is a position in the
        // video. Unlabelled dates and unlabelled timestamps on one card is how
        // "11:03" starts reading as a time of day.
        //
        // Copies LOCATION's shape, NOT TRADE's fifteen lines above, and the two
        // differ in a way that is easy to miss. Measured on pdfkit 0.18.0:
        // TRADE draws its label at `doc.y + 4`, `text()` then advances doc.y by
        // 10.71, and the value drawn at the new `doc.y` lands on the NEXT line.
        // LOCATION captures its y first and hands the same one to both, so it
        // is a single line. This is a single line.
        //
        // Which is exactly why it needs drawnLabelY. The rule is structural,
        // not positional: ANY pair that draws its value at a captured y rather
        // than the live doc.y has to route that y through drawnLabelY. Reading
        // it as "LOCATION is first so only LOCATION can hit a page break" is
        // wrong, because FINDING_DETAIL_MIN_HEIGHT reserves only the block's
        // opening lines and a wrapped location or a long trade can still push
        // this past maxY. Then text() breaks the page for the label, the value
        // drawn at the stale captured y breaks a SECOND time, and ADDED is left
        // alone on a page of its own: the defect PR #46 closed, reopened by a
        // new label.
        const addedY = doc.y + 4;
        const pageBeforeAdded = doc.page;
        doc
          .fontSize(9)
          .fillColor([80, 80, 80])
          .font("Helvetica-Bold")
          .text("ADDED", 60, addedY);
        doc
          .fontSize(9)
          .fillColor([50, 50, 50])
          .font("Helvetica")
          .text(
            formatCalendarDay(finding.addedOn),
            110,
            drawnLabelY(addedY, pageBeforeAdded, doc.page),
          );

        doc
          .fontSize(9)
          .fillColor([80, 80, 80])
          .font("Helvetica-Bold")
          .text("DEFICIENCY", 60, doc.y + 6);
        doc.moveDown(0.3);
        doc
          .fontSize(10)
          .fillColor([30, 30, 30])
          .font("Helvetica")
          .text(finding.description, 60, doc.y, {
            width: pageWidth,
            lineGap: 2,
          });

        drawDivider(doc.y + 12);
        doc.y = doc.y + 20;
      }

      // ─── Action Items ─────────────────────────────────────────────────
      if (doc.y > doc.page.height - 160) {
        doc.addPage();
      }

      doc
        .fontSize(14)
        .fillColor(primaryColor)
        .font("Helvetica-Bold")
        .text("ACTION ITEMS FOR GC SUPERINTENDENT", 60, doc.y + 12);

      doc.moveDown(0.5);

      document.actionItemsForGc.forEach((item, idx) => {
        if (doc.y > doc.page.height - 80) {
          doc.addPage();
        }
        doc
          .fontSize(10)
          .fillColor([30, 30, 30])
          .font("Helvetica")
          .text(`${idx + 1}.  ${item}`, 60, doc.y + 2, {
            width: pageWidth,
            lineGap: 2,
          });
        doc.moveDown(0.4);
      });

      // ─── Footer on every page ─────────────────────────────────────────
      //
      // THE BOTTOM MARGIN HAS TO BE LIFTED WHILE THE FOOTER IS DRAWN, and
      // dropping that is not cosmetic: it doubles the length of the client's
      // deliverable and moves the footer off the pages it belongs to.
      //
      // pdfkit's `text()` starts a NEW PAGE whenever the line it is about to
      // draw would cross `page.maxY()`, which is `height - margins.bottom`.
      // The footer is deliberately drawn at `height - 18`, inside the 60pt
      // bottom margin, so every single footer write triggered that auto-break.
      // The write then landed on the freshly created page instead of the one
      // `switchToPage` had selected. A 3-page report came out as 6 pages: three
      // with the content and no footer at all, then three blank ones carrying
      // the footers, each numbered "Page N of 3" while sitting fourth, fifth
      // and sixth in a six-page document. A one-finding report came out as two
      // pages, the second blank. Every report the tool has ever produced.
      //
      // `pageCount` is read once, before the loop, which is what kept the
      // numbering internally consistent and the symptom looking like a
      // formatting quirk rather than a break.
      //
      // THE MARGIN LIFT IS THE WHOLE FIX. `lineBreak: false` was in this call
      // for one commit and was removed: pdfkit 0.18.0 reads that flag in
      // exactly one place, where it only decides whether to default `width`,
      // and `width` is passed explicitly here. Measured against 0.18.0 on this
      // loop: margin lift alone gives 2 pages for a one-finding report, the
      // flag alone gives 4. It did nothing and read as if it were the
      // containment, which is worse than absent.
      //
      // Restoring the margin protects THIS page, not later ones. Each pdfkit
      // page builds its own margins object (`normalizeSides` per page), so a
      // page added afterwards is created at 60 regardless. The restore is in a
      // `finally` so a throw mid-footer cannot leave the page it was drawing
      // with `maxY` at the paper edge.
      const pageCount = doc.bufferedPageRange().count;
      for (let i = 0; i < pageCount; i++) {
        doc.switchToPage(i);
        const bottomMargin = doc.page.margins.bottom;
        doc.page.margins.bottom = 0;
        try {
          doc
            .rect(0, doc.page.height - 28, doc.page.width, 28)
            .fill(primaryColor);
          doc
            .fontSize(8)
            .fillColor(silverColor)
            .font("Helvetica")
            .text(
              `Texas Metal Equipment  |  Site Readiness Report  |  Page ${i + 1} of ${pageCount}`,
              60,
              doc.page.height - 18,
              { align: "center", width: pageWidth },
            );
        } finally {
          doc.page.margins.bottom = bottomMargin;
        }
      }

      doc.flushPages();
      doc.end();
    }
  });
}
