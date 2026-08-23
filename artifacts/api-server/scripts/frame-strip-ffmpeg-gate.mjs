#!/usr/bin/env node
/**
 * Run the alternate-frame extraction against a REAL ffmpeg and count the files.
 *
 * WHY THIS EXISTS, and why it is manual rather than part of `pnpm run test`.
 *
 * The suite mocks ffmpeg twice over: `frame-strip.test.ts` drives an injected
 * producer and `frame-strip-args.test.ts` inspects the argument array. Both are
 * necessary and neither can answer the one question that actually broke this
 * feature: HOW MANY FILES does ffmpeg produce when handed these arguments.
 *
 * The defect it exists for: `-t` placed after `-i` is an OUTPUT option, so it
 * bounded only the first output and the thumbnail branch ran to end of video.
 * Measured on a 2 minute clip with a 10 second window, ninety thumbnails instead
 * of ten, 2.9MB instead of 588KB. On a 20 minute walkthrough that is roughly
 * 1190 files for one finding, or a timeout that produces nothing. The argv test
 * asserted the flag's VALUE, which is identical in both arrangements.
 *
 * The argv test now asserts its SCOPE and kills that mutation on its own, so the
 * suite is not blind. What this adds is proof that the arguments produce what
 * the argv test believes they produce.
 *
 * WHY IT CANNOT BE A TEST. `ffmpeg-static` is a dependency of this package but
 * it is NOT in `onlyBuiltDependencies` in `pnpm-workspace.yaml`, so its
 * postinstall never runs and the binary is never downloaded: CI has no ffmpeg at
 * all, and `resolveFfmpegBin` falls back to whatever is on PATH. That is the
 * same shape as the mobile gate needing a playwright this repo does not carry
 * and the SQL gate needing a PGlite it deliberately does not install.
 *
 * Run it:
 *
 *   node artifacts/api-server/scripts/frame-strip-ffmpeg-gate.mjs
 *
 * EXIT CODES, and the distinction is the point. `2` means NOTHING WAS CHECKED,
 * never a pass: a gate that exits 0 when it did no work is how ten skipped runs
 * get read as ten clean ones, which this repository has already done once. `1`
 * is a real failure. `0` means the assertions below ran and held.
 */

import { execFileSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG = path.join(HERE, "..");

/** Where the shipped constants and the producer's argv come from. */
const STRIP_FPS = 1;
const STRIP_THUMB_MAX_EDGE = 400;
const CLIP_SECONDS = 120;

let checks = 0;
let failures = 0;

function check(name, ok, detail = "") {
  checks += 1;
  if (ok) {
    console.log(`  PASS ${name}${detail ? ` ${detail}` : ""}`);
  } else {
    failures += 1;
    console.log(`  FAIL ${name}${detail ? ` ${detail}` : ""}`);
  }
}

/**
 * The binary the server itself would use.
 *
 * Resolved the same way `frame-extractor.ts` resolves it, rather than assuming
 * one or the other: the bundled path when it exists and runs, the system one
 * otherwise. Reading it from the source would couple this gate to a private
 * function; duplicating the two-line rule is the smaller cost.
 */
function resolveFfmpeg() {
  const bundled = path.join(
    PKG,
    "node_modules",
    "ffmpeg-static",
    process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg",
  );
  for (const candidate of [bundled, "ffmpeg"]) {
    try {
      execFileSync(candidate, ["-version"], {
        stdio: "ignore",
        timeout: 10_000,
      });
      return candidate;
    } catch {
      // Try the next one.
    }
  }
  return null;
}

const FFMPEG = resolveFfmpeg();
if (!FFMPEG) {
  console.error(
    "\nSKIPPED: no runnable ffmpeg.\n" +
      "  `ffmpeg-static` is a dependency of this package but is not listed in\n" +
      "  `onlyBuiltDependencies`, so its postinstall never downloads a binary.\n" +
      "  Install ffmpeg on PATH, or add ffmpeg-static to that list, and re-run.\n" +
      "  NOTHING WAS CHECKED. This is not a pass.\n",
  );
  process.exit(2);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "strip-gate-"));
process.on("exit", () => fs.rmSync(tmp, { recursive: true, force: true }));

/** A synthetic walkthrough. Committing one is not an option: this is a deliverable. */
function makeClip(name, size, seconds) {
  const out = path.join(tmp, name);
  execFileSync(
    FFMPEG,
    [
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      `testsrc=size=${size}:rate=30:duration=${seconds}`,
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      out,
      "-y",
    ],
    { timeout: 120_000 },
  );
  return out;
}

/**
 * The argv the producer builds, kept in step with `frame-strip.ts` BY A CHECK
 * rather than by hope: the assertion below reads the module's own source and
 * refuses to run if the two have drifted.
 */
function stripArgv(video, dir, start, duration) {
  return [
    "-loglevel",
    "error",
    "-ss",
    start.toFixed(3),
    "-t",
    duration.toFixed(3),
    "-i",
    video,
    "-filter_complex",
    `[0:v]fps=${STRIP_FPS},split=2[full][small];` +
      `[small]scale='min(${STRIP_THUMB_MAX_EDGE},iw)':'min(${STRIP_THUMB_MAX_EDGE},ih)'` +
      `:force_original_aspect_ratio=decrease:force_divisible_by=2[thumb]`,
    "-map",
    "[full]",
    "-q:v",
    "2",
    path.join(dir, "strip_%03d.jpg"),
    "-map",
    "[thumb]",
    "-q:v",
    "2",
    path.join(dir, "thumb_%03d.jpg"),
    "-y",
  ];
}

function run(video, dir, start, duration) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync(FFMPEG, stripArgv(video, dir, start, duration), {
    timeout: 60_000,
  });
  const entries = fs.readdirSync(dir);
  return {
    entries,
    full: entries.filter((e) => /^strip_\d+\.jpg$/.test(e)),
    thumbs: entries.filter((e) => /^thumb_\d+\.jpg$/.test(e)),
  };
}

console.log(`\nffmpeg: ${FFMPEG}\n`);

// THE GATE DOES NOT DRIFT FROM THE MODULE. A copy of the argv that quietly
// diverges is a gate measuring something the product does not do, which is worse
// than no gate: it reports green about code that is not running.
{
  const src = fs.readFileSync(
    path.join(PKG, "src", "lib", "frame-strip.ts"),
    "utf8",
  );
  // SCOPED TO THE ARGV, NOT SEARCHED OVER THE WHOLE FILE, and that is not
  // tidiness. An earlier version of this list searched `src` for
  // "force_original_aspect_ratio=decrease" and the module's own docblock
  // explains that option in prose, so deleting the option from the ffmpeg
  // arguments left this check green while the gate went on measuring a filter
  // the product no longer wrote. Measured, by deleting it: 15/15 and exit 0.
  //
  // The fix is the one this repository keeps arriving at: find the ELEMENT
  // rather than a pattern. Everything below is matched inside the filter graph
  // argument itself, which prose cannot reach.
  const graph = (() => {
    const at = src.indexOf('"-filter_complex",');
    if (at === -1) return "";
    // To the next argv entry, which is the `-map` that follows the graph.
    const end = src.indexOf('"-map"', at);
    return end === -1 ? "" : src.slice(at, end);
  })();
  const ordered =
    src.indexOf('"-t",') > -1 &&
    src.indexOf('"-t",') < src.indexOf('"-i",') &&
    graph.includes("split=2[full][small]") &&
    graph.includes(`min(\${STRIP_THUMB_MAX_EDGE},iw)`) &&
    graph.includes(`min(\${STRIP_THUMB_MAX_EDGE},ih)`) &&
    graph.includes("force_original_aspect_ratio=decrease") &&
    // Load-bearing rather than cosmetic: an odd edge is rejected by encoders
    // downstream of this, and `-2` only ever rounded the axis it was written on.
    graph.includes("force_divisible_by=2") &&
    graph.includes(`fps=\${STRIP_FPS}`);
  check(
    "the module still builds the argv this gate measures",
    ordered,
    "(-t before -i, one split, capped thumbnail)",
  );
  if (!ordered) {
    console.error(
      "\nThe producer and this gate have diverged. Fix the copy above before\n" +
        "trusting anything below it.\n",
    );
    process.exit(1);
  }

  // THE SHAPE CHECK ABOVE IS NOT ENOUGH, and this gate shipped believing it
  // was. It asserts the module still writes `min(${STRIP_THUMB_MAX_EDGE},ih)`,
  // which is a claim about the TEMPLATE and says nothing about the VALUE. The
  // copies at the top of this file are hand-synced, so the product's cap could
  // move while this gate went on measuring the old one and reporting green,
  // which is exactly the state this section's own header calls worse than no
  // gate. It is not hypothetical: the cap moved from 720 while this gate was
  // being written, and only a person remembering to edit two files kept them
  // equal.
  //
  // Anchored to the declaration on purpose. An unanchored search matches the
  // constant's name inside its own docblock, and that docblock quotes several
  // numbers.
  const pinned = { STRIP_THUMB_MAX_EDGE, STRIP_FPS };
  for (const [name, mine] of Object.entries(pinned)) {
    const found = [
      ...src.matchAll(
        new RegExp(`^export const ${name}\\s*=\\s*(\\d+)\\s*;`, "gm"),
      ),
    ];
    const theirs = found.length === 1 ? Number(found[0][1]) : null;
    check(
      `this gate's copy of ${name} equals the module's`,
      theirs === mine,
      theirs === null
        ? `(expected exactly one exported declaration, found ${found.length})`
        : `(gate ${mine}, module ${theirs})`,
    );
    if (theirs !== mine) {
      console.error(
        `\n${name} is ${mine} here and ${theirs} in frame-strip.ts. This gate\n` +
          "would measure a cap the product does not use. Fix the copy above.\n",
      );
      process.exit(1);
    }
  }
}

const clip = makeClip("walkthrough.mp4", "640x360", CLIP_SECONDS);
const tall = makeClip("tall.mp4", "1920x1080", 3);
// ITS LONGER EDGE STRICTLY BELOW THE CAP, WITH MARGIN, and it has to be its own
// clip rather than `clip`. `clip` is 640x360 against a cap of 400, so its long
// edge is OVER the cap and it cannot measure this property at all: the version
// of this change that capped at 360 put it exactly ON the cap, where the scale
// neither upscales nor downscales and the check below would have passed while
// measuring nothing. A dedicated clip at 256 means the next person to move the
// cap has to move it a long way before this check quietly stops testing
// anything.
//
// IT WAS 426x240, AND THAT FIXTURE DIED SILENTLY when the cap moved from the
// height to the longer edge. 240 was comfortably under a height cap of 400,
// which is why it was chosen; 426 is over an edge cap of 400, so the clip that
// existed to prove "never upscaled" became a clip that gets downscaled. The
// gate said so, loudly, which is the entire reason it exists. The lesson is
// worth more than the fixture: a fixture picked against one axis stops testing
// its property the moment the axis changes, and nothing about it looks wrong.
const short = makeClip("short.mp4", "256x144", 3);

// THE ASSERTION THE FEATURE NEEDED. Both counts, and they must be EQUAL: an
// unbounded branch shows up here as 90 against 10, and the pairing then silently
// drops the surplus while it sits on disk inside a live directory for the whole
// retention window.
{
  const { entries, full, thumbs } = run(clip, path.join(tmp, "a"), 30, 10);
  check(
    "one thumbnail per full frame, and no more",
    full.length === 10 && thumbs.length === 10,
    `(${full.length} full, ${thumbs.length} thumbs)`,
  );
  check(
    "nothing else was written into the directory",
    entries.length === full.length + thumbs.length,
    `(${entries.length} entries)`,
  );
}

// The window is a window: the counts track it rather than the clip.
{
  const { full, thumbs } = run(clip, path.join(tmp, "b"), 10, 3);
  check(
    "the counts follow the window, not the length of the clip",
    full.length === 3 && thumbs.length === 3,
    `(${full.length} and ${thumbs.length} from a ${CLIP_SECONDS}s clip)`,
  );
}

// The thumbnail is a thumbnail, asserted on BYTES: a scale filter that silently
// failed to apply leaves the graph looking right and the files looking like the
// source.
{
  const dir = path.join(tmp, "c");
  run(tall, dir, 0, 2);
  const fullSize = fs.statSync(path.join(dir, "strip_001.jpg")).size;
  const thumbSize = fs.statSync(path.join(dir, "thumb_001.jpg")).size;
  check(
    "a source taller than the cap yields a much smaller thumbnail",
    thumbSize < fullSize * 0.8,
    `(${thumbSize} vs ${fullSize} bytes)`,
  );
}

/**
 * A JPEG's pixel dimensions, from the file, with no image library.
 *
 * Walks the marker segments to the frame header and reads the two 16 bit
 * fields. Every SOF marker is accepted except the four that are not frame
 * headers, because a progressive or arithmetic-coded JPEG carries its size in
 * exactly the same place and refusing those would make this silently unable to
 * measure a file ffmpeg is perfectly capable of writing.
 *
 * The alternative was another dependency for two numbers. The mobile gate in
 * the other package already decodes a PNG with `zlib` for the same reason.
 */
function jpegSize(file) {
  const b = fs.readFileSync(file);
  if (b[0] !== 0xff || b[1] !== 0xd8) throw new Error(`not a JPEG: ${file}`);
  let i = 2;
  while (i < b.length) {
    if (b[i] !== 0xff) throw new Error(`lost marker alignment in ${file}`);
    let marker = b[i + 1];
    // Fill bytes are legal padding before a marker and are not a segment.
    while (marker === 0xff) {
      i += 1;
      marker = b[i + 1];
    }
    const isFrameHeader =
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 && // DHT, a Huffman table
      marker !== 0xc8 && // JPG, reserved
      marker !== 0xcc; // DAC, an arithmetic conditioning table
    const length = b.readUInt16BE(i + 2);
    if (isFrameHeader) {
      return { height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) };
    }
    i += 2 + length;
  }
  throw new Error(`no frame header in ${file}`);
}

// THE CAP BINDS THE LONGER EDGE, WHICHEVER EDGE THAT IS, and this is the only
// thing in the repository that measures it against a real ffmpeg.
//
// The rail fits each frame into a SQUARE, so the frame's longer edge is what
// has to reach the tile. Capping one named axis is a cap on the longer edge
// only for the orientation whoever wrote it had in mind, and this product
// receives both: of the client's own walkthroughs one is landscape and four are
// portrait. `frame-strip.ts` records what the single-axis version cost on the
// landscape one, which was more per strip than the number the cap was lowered
// to escape.
//
// Asserted in BOTH directions on purpose. "Neither edge exceeds the cap" alone
// passes for any absurdly small thumbnail, including a scale filter that failed
// to apply the way its author meant; requiring the longer edge to LAND on the
// cap is what says the frame was fitted rather than merely shrunk.
{
  const cases = [
    ["landscape", makeClip("wide.mp4", "1920x1080", 3)],
    ["portrait", makeClip("narrow.mp4", "1080x1920", 3)],
    ["square", makeClip("square.mp4", "1200x1200", 3)],
  ];
  for (const [name, src] of cases) {
    const dir = path.join(tmp, `edge-${name}`);
    run(src, dir, 0, 2);
    const { width, height } = jpegSize(path.join(dir, "thumb_001.jpg"));
    const longEdge = Math.max(width, height);
    check(
      `a ${name} source is capped on its longer edge`,
      // Off by one is allowed and is not slack: the even-width rounding can
      // land a pixel either side, and on a source whose ratio does not divide
      // cleanly the rounding applies to the derived edge.
      Math.abs(longEdge - STRIP_THUMB_MAX_EDGE) <= 1 &&
        Math.max(width, height) <= STRIP_THUMB_MAX_EDGE + 1,
      `(${width}x${height} from a ${name} source, cap ${STRIP_THUMB_MAX_EDGE})`,
    );
    check(
      `a ${name} source keeps its aspect ratio`,
      Math.abs(
        width / height -
          (name === "landscape" ? 16 / 9 : name === "portrait" ? 9 / 16 : 1),
      ) < 0.02,
      `(${width}x${height})`,
    );
  }
}

// THE OTHER SIDE OF THE TWO `min(cap,i*)` CALLS, which a bare `cap:cap` breaks:
// `force_original_aspect_ratio=decrease` fits the frame into the box it is
// given and will ENLARGE it to reach that box, so a walkthrough filmed below
// the cap would come back as a "thumbnail" LARGER than the frame it is a
// thumbnail of, which is the opposite of the property the storage argument
// rests on.
//
// ASSERTED ON DIMENSIONS, NOT BYTES, and the difference is not pedantry. The
// byte form measured 12229 against 12076 on the old fixture, a 1% margin, so it
// was one re-encode away from flipping for reasons that have nothing to do with
// scaling: a JPEG of a scaled image can be larger than a JPEG of the original
// at the same quality. Pixels are what "never upscaled" is actually about.
{
  const dir = path.join(tmp, "d");
  run(short, dir, 0, 2);
  const full = jpegSize(path.join(dir, "strip_001.jpg"));
  const thumb = jpegSize(path.join(dir, "thumb_001.jpg"));
  check(
    "a source under the cap is never upscaled",
    thumb.width <= full.width && thumb.height <= full.height,
    `(thumb ${thumb.width}x${thumb.height} from a ${full.width}x${full.height} source)`,
  );
  // The control. "Not larger" passes for a thumbnail scaled to nothing, so this
  // is the other side: a source already under the cap is passed through at its
  // own size rather than resized at all.
  check(
    "a source under the cap keeps its own size",
    thumb.width === full.width && thumb.height === full.height,
    `(thumb ${thumb.width}x${thumb.height}, source ${full.width}x${full.height})`,
  );
}

console.log(`\n=== ${checks - failures}/${checks} passed ===\n`);
if (checks === 0) {
  console.error("NOTHING WAS CHECKED. This is not a pass.");
  process.exit(2);
}
process.exit(failures > 0 ? 1 : 0);
