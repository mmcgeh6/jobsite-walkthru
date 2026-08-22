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
const STRIP_THUMB_HEIGHT = 400;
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
      `[small]scale=-2:'min(${STRIP_THUMB_HEIGHT},ih)'[thumb]`,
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
  const ordered =
    src.indexOf('"-t",') > -1 &&
    src.indexOf('"-t",') < src.indexOf('"-i",') &&
    src.includes("split=2[full][small]") &&
    src.includes(`min(\${STRIP_THUMB_HEIGHT},ih)`) &&
    src.includes(`fps=\${STRIP_FPS}`);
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
  // was. It asserts the module still writes `min(${STRIP_THUMB_HEIGHT},ih)`,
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
  const pinned = { STRIP_THUMB_HEIGHT, STRIP_FPS };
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
// STRICTLY BELOW THE CAP, WITH MARGIN, and it has to be its own clip rather
// than `clip`. `clip` is 360 tall against a cap of 400, so it is still under
// the cap and would still measure the property, but only by 40px: the version
// of this change that capped at 360 put it exactly ON the cap, where
// `min(360,360)` neither upscales nor downscales and the check below would have
// passed while measuring nothing. A dedicated clip at 240 means the next person
// to move the cap has to move it a long way before this check quietly stops
// testing anything.
const short = makeClip("short.mp4", "426x240", 3);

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

// THE OTHER SIDE OF `min(cap,ih)`, which a bare `scale=-2:<cap>` breaks: a
// walkthrough filmed below the cap, upscaled, produces a "thumbnail" LARGER
// than the frame it is a thumbnail of, which is the opposite of the property
// the storage argument rests on.
{
  const dir = path.join(tmp, "d");
  run(short, dir, 0, 2);
  const fullSize = fs.statSync(path.join(dir, "strip_001.jpg")).size;
  const thumbSize = fs.statSync(path.join(dir, "thumb_001.jpg")).size;
  check(
    "a source shorter than the cap is never upscaled",
    thumbSize <= fullSize,
    `(${thumbSize} vs ${fullSize} bytes)`,
  );
}

console.log(`\n=== ${checks - failures}/${checks} passed ===\n`);
if (checks === 0) {
  console.error("NOTHING WAS CHECKED. This is not a pass.");
  process.exit(2);
}
process.exit(failures > 0 ? 1 : 0);
