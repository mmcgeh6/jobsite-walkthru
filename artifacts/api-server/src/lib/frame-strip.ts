import { execFile } from "child_process";
import { promisify } from "util";
import path from "path";
import fs from "fs";
import {
  FFMPEG_BIN,
  FFMPEG_MAX_BUFFER,
  FFMPEG_TIMEOUT_MS,
  MAX_PLAUSIBLE_VIDEO_SECONDS,
  WELL_FORMED_TIMESTAMP,
  timestampToSeconds,
} from "./frame-extractor";
import { logger } from "./logger";

const execFileAsync = promisify(execFile);

/**
 * The frames a project manager can choose between, and why this is a SECOND
 * extraction rather than the leftovers of the first one.
 *
 * `frame-extractor.ts` already pulls a window around each finding and keeps the
 * sharpest frame in it. The obvious way to build a picker is to stop deleting
 * the losers. That does not work, and the reason is a number: that window is
 * `LEAD_SECONDS + TRAIL_SECONDS` = ONE SECOND wide. Retaining it offers a PM
 * eight near-identical pictures of the same moment.
 *
 * The defect this exists to fix is the WRONG MOMENT, not blur. Measured over
 * ten findings of a real walkthrough, four screenshots did not show the thing
 * the finding described, on the old path and the new one alike: the walk-in pit
 * finding showed a wall and a ladder, the hood-trim finding showed neither. A
 * one second window cannot reach the right moment, and no sharpness measure can
 * either, because two frames can both be perfectly sharp and only one of them
 * show the right wall.
 *
 * THE 2026-08-23 FIELD TEST IS TALLIED HERE. `frame-extractor.ts` discusses it
 * but keeps no counts of its own, so this block is the one place to correct if
 * any of it turns out wrong. Two copies of one count is how they end up
 * disagreeing, and the first draft of this pair proved that by carrying two
 * incompatible drift ranges at once.
 *
 * Five further walkthroughs through the live pipeline, from a different SOURCE
 * than the ten-finding run above. Who held the phone is not recorded anywhere,
 * so read this as five more walkthroughs and not as a second camera operator:
 * the question of whether these numbers generalise across people is exactly
 * what that leaves open. Each DELIVERED screenshot was judged against its
 * finding's text at full resolution, under a rubric frozen before any image was
 * looked at. The strip was then used to locate the right moment for the wrong
 * ones.
 *
 *   66 findings
 *     12  could not be judged either way, recorded rather than forced
 *     54  judged
 *         43  showed what the finding described
 *          0  too blurred to use
 *         11  showed the WRONG MOMENT
 *              7  a right frame IS in this window: a PM taps the picker
 *              4  no frame in this window showed it. Read that literally: it
 *                 does NOT establish that a right frame exists further out,
 *                 only that this window did not contain one. The subject may
 *                 never have been filmed, or the finding may be wrong.
 *
 * DELIBERATELY NO PERCENTAGES. A rate needs a base, and the correct-rate over
 * the 54 judged and over the 66 delivered are far apart. Counts do not rot; a
 * rate quoted without its base does. Derive one if you need it, and say which
 * base it is over.
 *
 * DO NOT COMPARE IT TO THE FOUR-OF-TEN ABOVE AS A TREND. Different footage and
 * a different judge are both in play, so they are two samples. Note also that
 * "four" now means several unrelated things on this page: four of ten wrong on
 * the earlier footage, four of eleven not shown by this window, and the 4x
 * pixel density further down.
 *
 * WHAT IT SAYS ABOUT THIS WIDTH, and it is less than it looks. Seven of the
 * eleven misses are already recoverable by a person opening the strip. The
 * other four are NOT an argument for widening, because this run cannot tell a
 * right frame that sits outside the window from one that does not exist: this
 * window is also the instrument, so it sees nothing beyond itself. Sizing a
 * wider window on these four would be sizing a benefit nothing here measured.
 * Whether a better timestamp would be cheaper is the obvious comparison and is
 * equally unsettled; nothing established that one is available, or its cost.
 *
 * AND THE NARROW WINDOW IS CORRECT WHERE IT IS. It was cut from a 1.5s lead to
 * 0.5s because a wider window made the automatic pick WORSE: the sharpest frame
 * in a wide window is often a sharp picture of somewhere else. That is the
 * right trade for an algorithm and exactly the wrong one for a person, who can
 * simply look. So the two windows answer two different questions and are
 * deliberately not shared.
 */
export const STRIP_LEAD_SECONDS = 5;
export const STRIP_TRAIL_SECONDS = 5;

/**
 * One frame a second, which is the density a person can actually scan.
 *
 * The sharpness pass runs at 8. Matching it here would produce 88 frames per
 * finding, which is neither reviewable on a phone nor affordable on disk, and
 * would mostly be near-duplicates of its neighbour.
 */
export const STRIP_FPS = 1;

/**
 * The LONGEST EDGE of the thumbnail served into the strip.
 *
 * A `-q:v 2` JPEG at a capped edge costs roughly the same whatever the source
 * resolution, and that independence is the whole point. Capped rather than
 * fixed: a walkthrough filmed smaller than the cap keeps its own size, so this
 * is a ceiling on the cost and not a promised dimension. Serving the full
 * frames instead ties the cost of opening a picker to what the PM happened to
 * film with: measured on production screenshots of 1080p footage a frame is 170
 * to 314KB, so the ten of them a window yields is 2.4MB. A 4K walkthrough
 * carries four times the pixels; that is arithmetic rather than a measurement,
 * and the correction further down this block is exactly why it is labelled so. This repo's own estimate of
 * a jobsite connection is roughly 1Mbps down, which makes the difference
 * between a strip that appears and a strip that takes twenty seconds.
 *
 * THE NUMBER COMES FROM THE TILE, not from a video preset, and that is the part
 * worth not undoing. The rail renders each thumbnail into a fixed 100x100 box,
 * FITTED rather than cropped. Fitting into a square binds on the frame's LONGER
 * edge, whichever one that is, so the longer edge is the thing that has to
 * reach 100 CSS pixels: 100 device pixels per unit of screen density. At 4x
 * that is 400.
 *
 * 4x rather than the 3x every iPhone reports, because Android flagships go
 * above 3 and nothing here can see which handsets these PMs carry.
 *
 * THE EDGE, NOT THE HEIGHT, and this used to be the height. That was correct
 * for portrait and wrong for everything else, because a fitted square does not
 * care which edge is the height. Capping a landscape frame by its height gave
 * it 712x400 where the tile can only show 400x226, so it paid for 1.78x AS
 * MUCH of both edges as anything renders. (226 rather than the exact 225 that
 * 16:9 asks for, because `force_divisible_by=2` rounds each edge to an even
 * number. Both figures appear below and they are the same output.)
 *
 * Measured with this repo's own ffmpeg on the client's own walkthroughs, ten
 * frame strips at `-q:v 2`, height cap against edge cap:
 *
 *   portrait 1080x1920   226x400   239KB -> 226x400  239KB   byte identical
 *   landscape 1920x1080  712x400   606KB -> 400x226  267KB   56% less
 *   landscape, 2nd window          820KB ->          324KB   60% less
 *   200x352 walkthrough  200x352   165KB -> 200x352  165KB   under the cap
 *
 * The portrait column is unchanged to the byte, which is the point: this fixes
 * an orientation the old rule never handled and moves nothing that worked.
 *
 * THE SHORT EDGE DEPENDS ON WHICH FFMPEG RUNS, by a pixel or two, and the
 * figures above are the BUNDLED one. Production does not use it: `ffmpeg-static`
 * is not in `onlyBuiltDependencies`, so its postinstall never downloads the
 * binary and `resolveFfmpegBin` falls back to whatever the Render image
 * installs. Measured against production on the same clip the bundled build
 * turns into 400x226, the deployed one writes 400x224, because
 * `force_divisible_by=2` rounds the derived edge and the two builds round it
 * differently.
 *
 * Nothing here rests on that pixel. The LONG edge is exactly the cap under
 * both, the ratio is inside half a percent of the source under both, and
 * neither upscales, which is why the browser test and the ffmpeg gate put
 * their tolerance on the long edge and on the ratio rather than on an exact
 * pair. Do not tighten either to an exact size: it would pass on this machine
 * and fail on the thing the client actually uses. Card 86bbjn7w1 is where the
 * two binaries get reconciled.
 *
 * WHERE IT DOES NOT PAY, measured rather than assumed: a source whose long edge
 * is only just over the cap while its short edge is well under it. A 426x240
 * frame went through the old rule untouched and now fits to 400x226, which is
 * 12% fewer pixels and 0.1% MORE bytes, plus a scale pass that did not run
 * before. By 640x360 it is a saving again. No walkthrough this client has sent
 * is in that band, and the correctness argument does not depend on the saving:
 * an over-provisioned thumbnail is wrong for the rail whether or not it is
 * cheaper.
 *
 * WHY THAT MATTERED RATHER THAN BEING TIDY. The cap was lowered from 720 to
 * escape a strip that cost 667KB. The second landscape window above measures
 * 820KB at the lowered cap, so on landscape footage the saving was not merely
 * reduced, it was gone.
 *
 * READ THAT COMPARISON CAREFULLY, because the two figures are not the same
 * footage: 667KB was three production frames of portrait 1080p and 820KB is a
 * landscape walkthrough. What is being compared is what a strip COSTS, which is
 * the question the cap exists to answer, and the two are close enough in
 * magnitude to compare: the portrait walkthrough here measures 595KB at a cap
 * of 720 against that recorded 667KB. The claim is not that one video is
 * bigger than another, it is that changing the cap bought nothing on
 * landscape.
 *
 * An earlier version of this block guessed "roughly three times the pixels"
 * from arithmetic and said so; the real figure is 2.5x on bytes, because JPEG
 * does not scale with pixel count.
 *
 * The full frames are deliberately untouched at 2.4MB, because the preview is
 * the instrument the choice is actually made from and the rail only has to
 * answer which wall this is.
 *
 * The rail's tile size is asserted on the frontend, in
 * `frame-picker-tile-size.test.ts`, because nothing else connects these two
 * numbers: growing the tile without raising this cap makes every thumbnail
 * blurry and no test in this package can see it. That assertion is
 * orientation-free now, which it could not be while this was a height.
 *
 * The 200x352 walkthrough from the field test is the other end of it, and note
 * that it is PORTRAIT: it is coded 352x200 and carries a -90 degree display
 * matrix, so everything downstream of autorotation sees 200x352. An earlier
 * version of this block called it landscape and reasoned from that. Either way
 * its longer edge is under this cap, so it is never upscaled and is
 * under-provisioned rather than over.
 *
 * Never an upscale: a walkthrough filmed below this cap keeps its own size.
 */
// Read as SOURCE TEXT by frame-picker-tile-size in the site-readiness package,
// which asserts this clears the rail tile it is sized for. A rename here
// surfaces there as a failed read.
export const STRIP_THUMB_MAX_EDGE = 400;

/**
 * What the two files are called, and the capture group that says WHICH one.
 *
 * The number is read from the name rather than from the file's position in the
 * directory listing. Position depends on readdir order, which ext4's htree does
 * not sort, and on the sequence having no gaps, which nothing guarantees:
 * ffmpeg can leave a truncated file if it is killed mid-write. Card 86bbdygbk
 * fixed exactly this defect in the sharpness pass, where a gap shifted every
 * later candidate's reported time.
 */
export const STRIP_FILENAME = /^strip_(\d+)\.jpg$/;
export const STRIP_THUMB_FILENAME = /^thumb_(\d+)\.jpg$/;

/**
 * The directory a finding's strip lives in, as a bare NAME rather than a path.
 *
 * `strip_<n>`, matching the `frame_<n>.jpg` the winner already carries, so the
 * two are visibly one family. Deliberately NOT `cand_<n>`: `frame-extractor.ts`
 * already uses a `cand_` prefix for the transient losers inside its
 * `.cand-XXXXXX` working directory, and putting two unrelated meanings on one
 * prefix inside one directory tree is how a sweep written for one silently
 * starts matching the other.
 */
export function stripDirName(findingIndex: number): string {
  return `strip_${findingIndex}`;
}

/** Every strip directory, for the sweep. Narrower than the `.cand-` pattern. */
export const STRIP_DIR_NAME = /^strip_(\d+)$/;

/**
 * The window this pulls, clamped to the video.
 *
 * Separate from `frameWindow` in `frame-extractor.ts` rather than a
 * parameterised version of it. They look alike and they are not the same
 * decision: that one is tuned so an ALGORITHM does not wander off the subject,
 * this one is tuned so a PERSON can find it. Sharing the function would invite
 * a future change to one to be applied to both, which is the change that would
 * silently undo card 86bbakcp0.
 */
export function stripWindow(
  seconds: number,
  videoDuration: number,
): { start: number; duration: number } {
  const start = Math.max(0, seconds - STRIP_LEAD_SECONDS);
  const end =
    videoDuration > 0
      ? Math.min(videoDuration, seconds + STRIP_TRAIL_SECONDS)
      : seconds + STRIP_TRAIL_SECONDS;
  return {
    start,
    // Never ask for a window so short it yields no frames, which is reachable
    // for a timestamp sitting on the last moment of the video.
    duration: Math.max(1 / STRIP_FPS, end - start),
  };
}

/**
 * Where in the walkthrough one strip frame was taken, in milliseconds.
 *
 * Milliseconds because that is what the column holds, and an integer because
 * the alternative is a float whose last digit differs between two machines that
 * both computed it correctly.
 *
 * `frameIndex` is 1-based, matching ffmpeg's `%03d`, so the first frame sits
 * exactly on the seek point rather than one interval past it. Do not restate
 * that arithmetic in this comment: a mutation aimed at the line below landed on
 * the prose instead and reported a false survivor.
 */
export function offsetMsFor(
  windowStart: number,
  frameIndex: number,
  fps: number = STRIP_FPS,
): number {
  return Math.round((windowStart + (frameIndex - 1) / fps) * 1000);
}

/** One frame of the strip, as it will be stored. */
export interface StripFrame {
  /** 1-based, read from the filename. What a client addresses. */
  frameIndex: number;
  /** Full resolution, for the swap. Absolute. */
  path: string;
  /** Longest edge capped at `STRIP_THUMB_MAX_EDGE`. Absolute. */
  thumbPath: string;
  /** Offset into the walkthrough video, milliseconds. */
  offsetMs: number;
}

export interface StripExtraction {
  success: boolean;
  note?: string;
  frames: StripFrame[];
}

export interface StripProducerArgs {
  videoPath: string;
  dir: string;
  start: number;
  duration: number;
}

export type StripProducer = (args: StripProducerArgs) => Promise<void>;

/**
 * ONE ffmpeg invocation writing BOTH sizes.
 *
 * The filter graph decodes the window once, splits it, and scales one branch.
 * Running two invocations instead would seek and decode the same window twice
 * for no gain, and this file's neighbour records that the cost here is
 * dominated by startup and seek rather than by decode.
 *
 * THE SCALE FITS INTO A SQUARE, which is what caps the LONGER EDGE without
 * asking which edge that is. `force_original_aspect_ratio=decrease` fits the
 * frame inside the box given, so a portrait frame binds on its height and a
 * landscape frame on its width, from one expression. Writing it as a cap on
 * one named axis is what this replaced, and it over-provisioned every frame
 * whose long edge was the other one.
 *
 * `min(cap,iw)` and `min(cap,ih)` rather than a bare `cap:cap`: `decrease`
 * fits INTO the box but will still enlarge to reach it, so a walkthrough
 * filmed smaller than the cap would be UPSCALED, producing a thumbnail larger
 * than the frame it is a thumbnail of. Shrinking the box to the source is what
 * stops that, and it is two tokens that are trivially lost in an edit.
 *
 * `force_divisible_by=2` keeps both edges even, which costs nothing here and
 * is what every other consumer of a scaled stream expects. It replaced `-2`,
 * which can only round the axis it is written on.
 */
export const ffmpegStripProducer: StripProducer = async ({
  videoPath,
  dir,
  start,
  duration,
}) => {
  await execFileAsync(
    FFMPEG_BIN,
    [
      "-loglevel",
      "error",
      "-ss",
      // toFixed, never String(), for the reason frame-extractor.ts sets out at
      // length: String() emits exponential notation for a small enough number
      // and ffmpeg would either reject it or read the mantissa and seek
      // somewhere else entirely.
      start.toFixed(3),
      // `-t` BEFORE `-i`, which makes it an INPUT option bounding the demuxer.
      //
      // After `-i` it is an OUTPUT option and applies only to the output that
      // follows it, so the thumbnail branch would run to end of video. Measured
      // with this repo's own ffmpeg-static against a 2 minute clip and a 10
      // second window: 10 strip frames and NINETY thumbnails, 2.9MB instead of
      // 588KB, and 1.54s instead of 0.23s. Those byte figures were measured
      // while the thumbnail cap was 720 and are kept as taken rather than
      // rescaled. A lower cap shrinks both sides, and the ninety-thumbnail
      // side more than the ten, so the gap is narrower now than these numbers
      // show. The file COUNT is what the flag's scope actually governs, and
      // that does not move with the cap at all. On a 20 minute walkthrough that is
      // roughly 1190 files for one finding. The strip frames are byte identical
      // either way, so this placement is a pure win and the wrong one is
      // invisible in the output a reader checks.
      //
      // Two independent reviewers found this and each measured it before I did.
      // The test that was supposed to cover it asserted the flag's VALUE and
      // never its scope, which is the hollow shape this repo keeps hitting.
      "-t",
      duration.toFixed(3),
      "-i",
      videoPath,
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
    ],
    { timeout: FFMPEG_TIMEOUT_MS, maxBuffer: FFMPEG_MAX_BUFFER },
  );
};

/**
 * Turn a directory listing into ordered, complete frames.
 *
 * EXTRACTED so it can be handed an order the filesystem would never produce on
 * the machine running the tests. `readdirSync` happens to return sorted names
 * on tmpfs and on ext4 for a small directory, so a test that writes files out
 * of order and asserts they come back ordered passes with the ordering deleted.
 * Measured: that exact mutation survived until this function existed. ext4's
 * htree returns hash order for a large directory and nothing in POSIX promises
 * anything at all, so the ordering is real work rather than a formality.
 *
 * A frame counts only when BOTH sizes arrived. ffmpeg writes the two outputs
 * independently, so a kill between them leaves a full frame with no thumbnail,
 * and a row written for that pair would point the strip at a file that is not
 * there. Pairing here is what makes the row a promise.
 */
export function pairFrames(
  entries: readonly string[],
  dir: string,
  windowStart: number,
): StripFrame[] {
  const thumbs = new Map<number, string>();
  for (const entry of entries) {
    const m = STRIP_THUMB_FILENAME.exec(entry);
    if (m) thumbs.set(Number(m[1]), path.join(dir, entry));
  }

  const frames: StripFrame[] = [];
  for (const entry of entries) {
    const m = STRIP_FILENAME.exec(entry);
    if (!m) continue;
    const frameIndex = Number(m[1]);
    const thumbPath = thumbs.get(frameIndex);
    if (!thumbPath) continue;
    frames.push({
      frameIndex,
      path: path.join(dir, entry),
      thumbPath,
      offsetMs: offsetMsFor(windowStart, frameIndex),
    });
  }

  // Window order, which the type documents as a guarantee. Sorting by the index
  // each frame actually carries IS the guarantee; sorting the filenames is only
  // a proxy for it that relies on zero padding this module does not control
  // once the producer is injectable.
  frames.sort((a, b) => a.frameIndex - b.frameIndex);
  return frames;
}

/**
 * Capture the frames a PM will choose between for one finding.
 *
 * NEVER REJECTS. Every caller treats a rejection and a `success: false` very
 * differently, and this runs inside report generation: a strip that cannot be
 * captured must cost one finding its picker, never the report. That is the same
 * contract `extractFrame` carries and for the same reason.
 *
 * `dir` is created here and REMOVED AGAIN on any failure. A half-written strip
 * directory would otherwise sit on disk with no row pointing at it, reachable
 * by nothing and reclaimed only by the sweep's expiry, which is the leak this
 * card exists partly to close rather than to widen.
 */
export async function extractStrip(
  videoPath: string,
  timestamp: string,
  dir: string,
  videoDuration: number,
  produce: StripProducer = ffmpegStripProducer,
): Promise<StripExtraction> {
  let created = false;
  try {
    // INSIDE the try, including the timestamp parsing. `timestampToSeconds`
    // splits the string and the pattern test trims it, so a non-string here
    // throws a TypeError out of a function whose docblock promises it never
    // rejects. Unreachable today because the Gemini response is zod-validated
    // as a string first, but the caller wraps this in its own catch precisely
    // because it does not want to depend on that, and a comment must not claim
    // a guarantee the code does not enforce.
    const seconds = timestampToSeconds(timestamp);

    // The same three-clause refusal `extractFrame` makes, and it has to be made
    // here too rather than assumed from there: this runs on the same untrusted
    // model-supplied timestamp, and a caller could reach this without the other.
    // The pattern is the load-bearing clause; the other two defend against a
    // future loosening of it. See frame-extractor.ts for the full argument.
    if (
      !WELL_FORMED_TIMESTAMP.test(timestamp.trim()) ||
      !Number.isFinite(seconds) ||
      seconds < 0 ||
      seconds > MAX_PLAUSIBLE_VIDEO_SECONDS
    ) {
      return {
        success: false,
        note: `Timestamp ${timestamp} is not a valid time — no alternate frames`,
        frames: [],
      };
    }

    if (videoDuration > 0 && seconds > videoDuration) {
      return {
        success: false,
        note: `Timestamp ${timestamp} is beyond the video — no alternate frames`,
        frames: [],
      };
    }

    const { start, duration } = stripWindow(seconds, videoDuration);

    fs.mkdirSync(dir, { recursive: true });
    created = true;

    await produce({ videoPath, dir, start, duration });

    const entries = fs.readdirSync(dir);
    const frames = pairFrames(entries, dir, start);

    if (frames.length === 0) {
      // ffmpeg ran and produced nothing usable, which is the failure most
      // likely to be a real decoding problem rather than a bad timestamp.
      logger.debug(
        { timestamp, start, duration, entries: entries.length },
        "strip extraction produced no usable frames",
      );
      removeDir(dir);
      return {
        success: false,
        note: `No alternate frames could be captured for timestamp ${timestamp}`,
        frames: [],
      };
    }

    return { success: true, frames };
  } catch (err) {
    // The CODE only, never the error object. A non-zero-exit child arrives with
    // its captured stderr attached and this repo's pino puts the whole thing on
    // one line, which would publish bytes derived from a PM's uploaded file into
    // the logs. frame-extractor.ts makes the same choice for the same reason.
    logger.debug(
      { code: (err as NodeJS.ErrnoException)?.code, timestamp },
      "strip extraction failed",
    );
    if (created) removeDir(dir);
    return {
      success: false,
      note: `Alternate frame capture failed for timestamp ${timestamp}`,
      frames: [],
    };
  }
}

/** Cleanup that can never turn a returned failure into a thrown one. */
function removeDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (cleanupErr) {
    logger.debug({ cleanupErr, dir }, "could not remove a strip directory");
  }
}
