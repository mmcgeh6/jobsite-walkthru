import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * THE RAIL TILE AND THE SERVER'S THUMBNAIL CAP ARE ONE DECISION IN TWO
 * PACKAGES, and nothing else connects them.
 *
 * The picker's rail paints each candidate into a fixed square, fitted rather
 * than cropped. The server caps the LONGER EDGE of the thumbnail it extracts,
 * and that cap was chosen from this square: fitting into a square binds on the
 * frame's longer edge, and in device pixels the square is its CSS size times
 * the screen's density. The cap has to clear that number or every tile in the
 * rail is an upscale.
 *
 * THE RELATION BELOW IS ORIENTATION-FREE NOW, and it was not while the server
 * capped a named axis. Note carefully what was wrong with that, because it is
 * not what it looks like: the assertion did not FAIL on landscape footage, it
 * quietly stopped being about the tile. It compares the cap against the tile,
 * and the tile binds on the frame's longer edge; while the cap was a height,
 * the two were the same number only for portrait. On the landscape walkthrough
 * a height cap of 400 produced a 712 pixel long edge, so the assertion passed
 * on a thumbnail carrying 1.78x more of both edges than anything renders.
 *
 * That is the more dangerous failure of the two. A test that goes red is read;
 * a test that keeps passing while its subject moves out from under it is not.
 * Now that both sides talk about the longer edge, the arithmetic below is true
 * of any frame.
 *
 * Neither side can see the other. Growing the square is a one-line change in a
 * `.tsx` file that no api-server test runs, and lowering the cap is a one-token
 * change in a package this one does not import. Both are silent: the strip
 * still loads, the tiles are just soft, and softness in a small tile on a phone
 * is not something a reviewer notices.
 *
 * So this asserts the ARITHMETIC across the two files rather than restating
 * either number. It reads the api-server source directly, the way the ffmpeg
 * gate in that package already reads it, because importing across the two
 * artifacts is not something either tsconfig is set up to do. A moved or
 * renamed file throws rather than passing quietly.
 *
 * It deliberately does NOT assert the cap's exact value. The cap may go up for
 * a denser screen or down if the tile shrinks; what must hold is the relation
 * between them.
 *
 * TWO WAYS THIS FILE WAS ITSELF HOLLOW, both found by mutation and both fixed
 * here, because they are the exact shape this repository keeps shipping:
 *
 *   - The cap was read with an UNANCHORED search of the whole api-server file,
 *     so it matched the first mention anywhere. That file's docblock names the
 *     constant in prose, so a comment could feed this test one number while the
 *     export carried another. Proved: a comment reading as a historical note,
 *     plus a real export of 200, left every assertion green.
 *   - The tile was located by SHAPE, the first class list holding a fixed
 *     square, rather than by which element it belongs to. Proved: adding an
 *     unrelated earlier square while simultaneously breaking the real tile's
 *     size AND its fit rule left every assertion green.
 *
 * Both fixes are one idea: find the ELEMENT, not a pattern, and fail when there
 * is more than one candidate instead of silently taking the first.
 *
 * NOTE ON THE CLASS NAMES BELOW. Tailwind v4 scans every source file as plain
 * text, comments included, so a class name written out here becomes a real rule
 * in the shipped stylesheet. The patterns are assembled at run time for that
 * reason, exactly as `custom-property-syntax.test.ts` does, and neither the
 * prose nor the code spells one out in full.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PICKER = path.join(HERE, "frame-picker.tsx");
const FRAME_STRIP = path.join(
  HERE,
  "..",
  "..",
  "..",
  "api-server",
  "src",
  "lib",
  "frame-strip.ts",
);

/**
 * The densest screen this is required to be sharp on.
 *
 * 4 rather than 3, and the extra step is deliberate rather than cautious. 3
 * covers every iPhone, but Android flagships report ratios above it, and this
 * repository cannot see which handsets these PMs carry. Nothing ships denser
 * than 4x.
 *
 * The byte cost of that choice is measured, and it is recorded once, in the
 * `STRIP_THUMB_MAX_EDGE` docblock in the api-server package. It is deliberately
 * not restated here: an earlier version of this file carried its own copy of
 * those figures and one of them was already wrong.
 */
const REQUIRED_DPR = 4;

/**
 * How far above the requirement the cap may sit.
 *
 * HAND CHOSEN, not derived, and said plainly so the next reader does not go
 * looking for reasoning that is not there. It exists so the lower bound cannot
 * be satisfied by an absurdly large cap, and it sits where the state this test
 * replaced, a cap of 720 against a 100px tile, fails it.
 */
const DENSITY_HEADROOM = 2;

function read(file: string): string {
  const source = fs.readFileSync(file, "utf8");
  // Fails closed. An empty or truncated read would otherwise let every
  // assertion below pass against nothing, which is the failure mode this
  // repository has shipped more than once.
  expect(source.length).toBeGreaterThan(500);
  return source;
}

/**
 * The rail tile's own `img` element, as source text.
 *
 * FOUND BY ELEMENT AND REQUIRED TO BE UNIQUE. Every `img` in the component is
 * extracted, then narrowed to those declaring a fixed pixel square. Exactly one
 * may match: a second is a loud failure rather than a silent redirect to
 * whichever happens to sit earliest in the file.
 */
function railTileImg(): string {
  const source = read(PICKER);
  const imgs = source.match(/<img\b[\s\S]*?\/>/g) ?? [];
  expect(imgs.length, "no img elements found in the picker").toBeGreaterThan(0);

  const fixedSquare = new RegExp("[wh]-\\[\\d+px\\]");
  const candidates = imgs.filter((tag) => fixedSquare.test(tag));
  expect(
    candidates,
    "expected exactly one img declaring a fixed pixel square, the rail tile",
  ).toHaveLength(1);
  return candidates[0];
}

/** The square the rail paints a candidate into, in CSS pixels. */
function railTileCssPx(): number {
  const tag = railTileImg();
  // Matched independently now that the element itself is scoped, so writing the
  // two classes in the other order, which renders identically, is not a
  // failure. The earlier version required them adjacent and in one order.
  const width = tag.match(new RegExp("w-\\[(\\d+)px\\]"));
  const height = tag.match(new RegExp("h-\\[(\\d+)px\\]"));
  expect(width, "the rail tile declares no fixed width").not.toBeNull();
  expect(height, "the rail tile declares no fixed height").not.toBeNull();
  const wpx = Number(width![1]);
  const hpx = Number(height![1]);
  // Square, because fitting rather than cropping binds on the SHORTER side, and
  // a non-square box would make the binding dimension depend on the frame's
  // orientation rather than on the tile.
  expect(wpx).toBe(hpx);
  return wpx;
}

/**
 * The longest edge the server caps an extracted thumbnail at.
 *
 * ANCHORED TO THE DECLARATION and required to be the only one. `^export const`
 * under the multiline flag cannot match a docblock line, which is exactly what
 * the unanchored version was matching, and that docblock quotes several
 * numbers.
 */
function serverThumbCap(): number {
  const source = read(FRAME_STRIP);
  const declarations = [
    ...source.matchAll(/^export const STRIP_THUMB_MAX_EDGE\s*=\s*(\d+)\s*;/gm),
  ];
  expect(
    declarations,
    "expected exactly one exported STRIP_THUMB_MAX_EDGE declaration",
  ).toHaveLength(1);
  return Number(declarations[0][1]);
}

/**
 * Source text with comments removed.
 *
 * THE FIRST VERSION OF THE TEST BELOW MATCHED THE WHOLE FILE, and a code
 * comment satisfied it. Measured, with a control: revert the api-server
 * producer to the single-axis height cap and add three comment lines above it
 * quoting the old graph, and all five assertions in this file passed; the same
 * revert WITHOUT the comment failed. `match` takes the first occurrence, and
 * prose comes first.
 *
 * That is the identical defect `frame-strip-ffmpeg-gate.mjs` documents having
 * hit three times, and it was reintroduced here in the same change that closed
 * it there. Hence: read code, never prose. `serverThumbCap` below anchors on
 * `^export const` for exactly this reason, which is the precedent this missed.
 */
function stripComments(source: string): string {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const c = source[i];
    if (c === '"' || c === "'" || c === "`") {
      const quote = c;
      out += c;
      i += 1;
      while (i < source.length) {
        if (source[i] === "\\") {
          out += source.slice(i, i + 2);
          i += 2;
          continue;
        }
        out += source[i];
        if (source[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (c === "/" && source[i + 1] === "/") {
      while (i < source.length && source[i] !== "\n") i += 1;
      continue;
    }
    if (c === "/" && source[i + 1] === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/"))
        i += 1;
      i += 2;
      continue;
    }
    out += c;
    i += 1;
  }
  return out;
}

/**
 * The producer's filter graph argument, as source text, scoped to the argv.
 *
 * Comments are stripped first, then the slice is taken between the
 * `-filter_complex` argv entry and the `-map` that follows it, so the only
 * thing this can read is the argument ffmpeg is actually handed.
 */
function producerFilterGraph(): string {
  const code = stripComments(read(FRAME_STRIP));
  const at = code.indexOf('"-filter_complex",');
  expect(
    at,
    "no -filter_complex argument in the api-server producer",
  ).toBeGreaterThan(-1);
  const end = code.indexOf('"-map"', at);
  expect(end, "no -map after -filter_complex").toBeGreaterThan(at);
  const graph = code.slice(at, end);
  // Fails closed: an extraction that silently matched nothing would make every
  // assertion below pass against an empty string.
  expect(graph).toContain("scale=");
  return graph;
}

describe("the rail tile and the server's thumbnail cap", () => {
  it("caps thumbnails large enough for the tile on the densest screen", () => {
    const tile = railTileCssPx();
    const cap = serverThumbCap();

    // The whole guard. Growing the tile without raising the cap fails here, and
    // so does lowering the cap below what the tile needs.
    expect(cap).toBeGreaterThanOrEqual(tile * REQUIRED_DPR);
  });

  // The control, and it is not decoration. The assertion above passes for any
  // absurdly large cap, so on its own it would happily accept the full-frame
  // height this feature exists to avoid sending. This is the other side: the
  // cap is meant to be sized to the tile, not merely bigger than it.
  it("does not cap so high that the rail is paying for a preview", () => {
    const tile = railTileCssPx();
    const cap = serverThumbCap();
    expect(cap).toBeLessThan(tile * (REQUIRED_DPR + DENSITY_HEADROOM));
  });

  it("still fits the frame into the tile rather than cropping it", () => {
    const tag = railTileImg();
    // Assembled for the Tailwind reason in the header. Cropping would throw
    // away the top and bottom of every portrait frame, which changes which
    // dimension binds and therefore what the cap above has to be.
    expect(tag).toMatch(new RegExp("object-" + "contain"));
    expect(tag).not.toMatch(new RegExp("object-" + "cover"));
  });

  // THE THIRD THING THE CAP DEPENDS ON, unguarded until a mutation found it:
  // which url the tile asks for. Pointing the rail at the full-size url renders
  // identically and silently discards the entire saving the cap exists to
  // produce, pulling megabytes of full frames over a jobsite connection in
  // place of one rail's worth of thumbnails.
  // THE DOCBLOCK AT THE TOP OF THIS FILE IS ENTIRELY ABOUT ORIENTATION, AND
  // UNTIL THIS TEST NOTHING IN THE FILE COULD SEE IT. `serverThumbCap` reads
  // the constant's VALUE; reverting the server to a single named axis while
  // leaving the constant's name alone left all four assertions green, measured.
  // The rename was the only linkage, and a rename is not a behaviour.
  //
  // The api-server's own argv test does kill that revert, so this was a gap
  // between what this file CLAIMS and what it CHECKS rather than an uncovered
  // regression. It is closed here because this file already reads that source,
  // and a stated premise that nothing verifies is how the premise goes stale.
  it("caps an edge rather than a named axis, which is what makes the relation hold", () => {
    const graph = producerFilterGraph();
    // Both axes bounded, and fitted INTO the box rather than forced onto it.
    // Either half alone permits a cap on one named axis.
    expect(graph).toContain("force_original_aspect_ratio=decrease");
    expect(graph).toMatch(/'min\(\$\{STRIP_THUMB_MAX_EDGE\},iw\)'/);
    expect(graph).toMatch(/'min\(\$\{STRIP_THUMB_MAX_EDGE\},ih\)'/);
  });

  it("asks for the thumbnail url, not the full-size one", () => {
    const tag = railTileImg();
    expect(tag).toMatch(/src=\{[^}]*\bthumb_url\b[^}]*\}/);
    expect(tag).not.toMatch(/src=\{[^}]*\bfull_url\b[^}]*\}/);
  });
});
