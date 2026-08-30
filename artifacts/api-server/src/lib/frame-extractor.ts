import { execFile, execFileSync } from "child_process";
import { promisify } from "util";
import path from "path";
import fs from "fs";
import ffmpegStatic from "ffmpeg-static";
import sharp from "sharp";
import { logger } from "./logger";
import { resolveCreationDay } from "./video-creation-date";

// execFile, not spawn: neither call here streams anything. ffprobe prints one
// short number and ffmpeg writes its frame to a file, so there is no output to
// consume incrementally — and execFile gives us timeout and maxBuffer for free,
// which spawn would make us wire up by hand. It also runs the binary directly
// with an argument array instead of through a shell, which is what removes the
// quoting these calls used to depend on. The synchronous probe below already
// used execFileSync for the same reason; this is its async counterpart.
const execFileAsync = promisify(execFile);

/**
 * How long one windowed extraction may run before the child is killed.
 *
 * THE OLD JUSTIFICATION FOR THIS NUMBER WAS STALE and is worth replacing rather
 * than restating. It read "a wedged binary must not hold a request open until
 * Express gives up at 15 minutes". Extraction no longer runs inside a request:
 * `report-pipeline.ts` is called from `job-runner.ts`, so nothing is holding a
 * socket open and Express's timeout is not the bound.
 *
 * The real bound is worse, because there is no job-level deadline above this
 * one. A wedged ffmpeg costs this timeout PER FINDING, sequentially, so a
 * 30-finding report burns 30 x 30s = 15 minutes of a worker before the last
 * finding reports failure. That is the number to size against, and it is the
 * argument for keeping the timeout tight rather than generous.
 *
 * 30s survives the move to a window. The window ASKS ffmpeg for ~1s of video
 * and writes up to 8 JPEGs where this used to write one. Do not read that as
 * the decode volume: the accurate seek still decodes and discards from the
 * preceding keyframe, so the real figure is that catch-up plus the window, and
 * the catch-up is set by the source GOP rather than by `-t`. See the
 * LEAD_SECONDS block below, which is the authority on this.
 *
 * Either way the cost here has always been dominated by process startup and
 * seek rather than decode: measured locally at 169-248ms for a SIXTEEN-candidate
 * window against 43-89ms for a single frame, and ~1467ms for a single frame in
 * production on the Standard plan. 30s stays an order of magnitude past normal.
 *
 * The 16 is not a typo and is not the shipped window, which is 8 candidates.
 * That measurement was taken against a wider window than anything this file
 * now produces, so treat it as a ceiling rather than as the current cost. It
 * is kept in that form deliberately: a bound measured on something larger than
 * production still bounds production, and re-labelling it 8 without re-running
 * it would be inventing a number.
 */
export const FFMPEG_TIMEOUT_MS = 30_000;
const FFPROBE_TIMEOUT_MS = 15_000;

/**
 * The window pulled around each finding's timestamp, and how densely.
 *
 * THESE NUMBERS ARE NOW MEASURED, and the measurement overturned the reasoning
 * that set them. The previous version of this comment argued the window should
 * be BIASED BACKWARDS, because narration lags the visual: the PM points the
 * camera at the thing, then says what it is. That gave a 1.5s lead against a
 * 0.5s trail, and it said explicitly that it was reasoned from how narration
 * works rather than measured on job-site footage, and that card 86bb0vkrm owned
 * tuning it. That card ran, against Garrett's real walkthrough and the ten
 * findings of the July production run, holding the video and the timestamps
 * fixed and varying only this window.
 *
 * The lead was the harmful end. At 1.5s, two findings of ten came back with a
 * SHARPER PICTURE OF SOMETHING ELSE than the single-frame path had produced,
 * and both winners came from the oldest edge of the window:
 *
 *  - A plumbing rough-in finding whose old frame showed six stub-outs standing
 *    out of the floor came back as a doorway and a blank block wall.
 *  - A hood-trim finding came back as a motion-blurred close-up of a material
 *    lift, caught mid-swing.
 *
 * This is exactly the failure the old comment predicted for a WIDER window and
 * did not think applied to the width it was choosing: a longer reach is more
 * likely to cross the moment the PM turns to a different wall. It applied.
 *
 * So the lead comes down to match the trail. The window is now symmetric, which
 * is not a claim that narration does not lag; it is that on real footage the lag
 * is inside half a second, and reaching further back costs more than it wins.
 *
 * THE DENSITY GOES UP TO PAY FOR IT, and that is one decision with the width
 * rather than a separate tuning. Halving the span at 4fps would have halved the
 * candidate count to 4, and that measured as a real loss: one finding fell BELOW
 * its July frame, which is the one outcome this change must not produce. 8fps
 * over the narrower span restores the same 8 candidates the 2s window produced,
 * and it asks ffmpeg for half as much video to get them. That is a smaller
 * saving than it sounds: `-ss` before `-i` seeks accurately, so ffmpeg still
 * decodes and discards from the keyframe preceding the window, and that
 * catch-up is set by the source GOP rather than by `-t`. Halving `-t` halves
 * only the part inside the window. Direction measured, magnitude not, and the
 * timeout note above already says decode is not the dominant term anyway.
 *
 * THE 8-CANDIDATE EQUIVALENCE HOLDS ONLY WHERE NEITHER END CLAMPS. A finding
 * narrated inside the first half second gets a window whose length is set by
 * the timestamp rather than by the span, so doubling the rate is not offset
 * and the count roughly doubles with it. Counted against real ffmpeg with the
 * argv frameWindow produces, not from `t * fps`, which rounds down at some
 * window lengths: a finding at 0.4s goes from 4 candidates to 7, at 0.2s from
 * 3 to 6, at 0.0s from 2 to 4. That costs one sharpnessScore
 * call each and is bounded by the same 8-candidate ceiling as before, so no
 * report gets slower than its old worst case. Stated because the arithmetic
 * elsewhere in this file treats 8 as invariant, and at that edge it is the
 * rate that sets it.
 *
 * With the new window, all ten findings score above their July counterparts.
 * No winner sits more than 0.5s from the narrated moment either, though that
 * one is arithmetic rather than a result: with both constants at 0.5 no
 * candidate CAN be further out, so it could not have come back otherwise.
 *
 * WHAT THAT EVIDENCE DID NOT COVER, and what has since been measured. The
 * paragraph above rested on one 80-second walkthrough from one PM and ten
 * findings, and said so: enough to show a 1.5s lead does harm, not enough to
 * call 0.5 the permanent answer, with more footage from other PMs named as the
 * thing that would settle it.
 *
 * That footage has since arrived and been run. `frame-strip.ts` holds the whole
 * record of it, including the corpus, and this comment keeps no counts: two
 * copies of one count is how they end up disagreeing.
 *
 * The single result bearing on the constants below is that among the findings
 * whose delivered screenshot could be judged at all, NONE was too blurred to
 * use.
 *
 * BE PRECISE ABOUT WHAT THAT CLEARS: blur, on the findings that could be
 * judged, and nothing else. The ones that could not be judged carry no blur
 * verdict in either direction, so it puts no bound over everything delivered.
 *
 * IT DOES NOT SETTLE THE WIDTH, and the run cannot: `frame-strip.ts` records
 * why its own numbers cannot size a window either. What still argues against
 * widening is the measurement already in this comment, at a 1.5s lead, two
 * findings of ten returning a sharper picture of somewhere else. That is
 * evidence of harm rather than an open question, and the new run neither
 * strengthens nor weakens it.
 *
 * IT DOES NOT GRADE THIS METRIC EITHER, and nothing that looks only at a
 * finished report ever can. The winner is kept as the screenshot and the other
 * candidates go with the working directory, so the comparison this made is not
 * in the output. A later run reporting no bad choices would have had nothing to
 * compare against.
 *
 * Grading it is still POSSIBLE while the walkthrough survives, which is about
 * an hour: re-run this same argv against the retained video, keep every
 * candidate, and score them by hand against the delivered frame. Nothing has
 * done that. Recorded because "cannot be graded" would be false and would stop
 * someone trying.
 *
 * THIS FIXES NOTHING ALREADY ON DISK, and that is deliberate rather than
 * overlooked. `extractFrame` has one non-test call site, in `report-pipeline.ts`,
 * and it runs at generation. So these numbers reach reports generated after the
 * deploy and no others.
 *
 * Do NOT reach for `PDF_LAYOUT_VERSION` here. That digest invalidates a stored
 * PDF when the RENDERER changes, and rebuilding a report's PDF re-embeds the
 * same stored screenshot files, so bumping it would redraw every document in
 * the product and change not one pixel of what this touched. Re-extracting an
 * existing report is a different job with a question in front of it: the video
 * is still retained, but overwriting a screenshot silently changes a document
 * the general contractor may already be holding, and may overwrite one a PM
 * already looked at and accepted. That belongs to its own card.
 */
const LEAD_SECONDS = 0.5;
const TRAIL_SECONDS = 0.5;
const CANDIDATE_FPS = 8;

/**
 * The shortest window that can still yield one frame, exported so the test
 * that guards the floor derives it instead of restating it.
 *
 * That is not a style preference, it is the defect this constant was extracted
 * to prevent, and the defect is subtler than a stale number going green.
 *
 * The floor test used to hardcode its own `1 / 4`. A stale bar is LOUD: when
 * the rate went to 8 the old bar failed every fixture it was given, measured,
 * so nobody could have shipped it by accident. What is silent is the fixture.
 * Its case was `frameWindow(0.1, 0.2)`, a 0.2s clip, chosen because 0.2 sat
 * below the 0.25s floor of the day and so forced the floor to do the work. At
 * a 0.125s floor that same clip clears the bar on its own natural duration,
 * the floor never binds, and the assertion passes with the floor DELETED. The
 * bar moving is what a reader notices; the fixture quietly climbing above it
 * is what they do not.
 *
 * So both halves have to derive from here: the bar is imported, and the test
 * asserts its fixtures still sit below it.
 */
export const MIN_WINDOW_SECONDS = 1 / CANDIDATE_FPS;

/**
 * What a candidate file is called, and the capture group that says WHEN it is.
 *
 * ffmpeg's `%03d` output pattern writes `cand_001.jpg` upward, 1-based. The
 * number is read rather than the file's position in the directory listing, so
 * the offsets do not depend on readdir order or on the sequence having no gaps.
 *
 * It also keeps anything that is not a candidate out of the scoring loop, which
 * matters because this directory is a sibling of files that ARE served.
 */
const CANDIDATE_FILENAME = /^cand_(\d+)\.jpg$/;

/**
 * The ceiling on a narrated timestamp, in seconds.
 *
 * 24 hours. This is a sanity bound rather than a product rule: the real bound
 * is the video's duration, and this only does work when ffprobe could not tell
 * us that (missing binary, unparseable container, or the output overflowing
 * FFPROBE_MAX_BUFFER). Without it a well-formed but absurd timestamp reaches
 * ffmpeg's -ss.
 */
export const MAX_PLAUSIBLE_VIDEO_SECONDS = 24 * 60 * 60;

/**
 * How much ffprobe output we are willing to hold in memory, per call.
 *
 * execFile defaults to 1MB, and that default is not free here: when the child
 * fails, Node attaches everything it captured to the error as `err.stdout`, and
 * pino serialises the whole error object. Since these probes now read TAG
 * VALUES out of a file a PM uploaded, a crafted container with an oversized
 * creation_time tag writes up to a megabyte of arbitrary bytes into production
 * logs, once per upload. Both halves were measured by the security specialist:
 * `err.stdout` came back at exactly 1,048,576 characters, and this repo's pino
 * config put all of it on one line.
 *
 * 64KB is far above anything real (a duration is a number; the two date tags
 * are about 25 characters each) and far below a useful log-flooding primitive.
 * Overflow raises ERR_CHILD_PROCESS_STDIO_MAXBUFFER, which both callers already
 * treat as "unknown", which is the correct outcome.
 *
 * KNOWN TRADEOFF, stated because the number above was sized against stdout and
 * this is the stream that actually varies: maxBuffer bounds stdout and stderr
 * SEPARATELY, and `-v error` still lets a corrupt container emit decoder errors
 * on stderr. 64KB is roughly 800 such lines where the old 1MB default was
 * roughly 13,000, so a badly truncated phone upload that used to yield a
 * duration can now overflow instead. The consequence is degradation, not
 * breakage: getVideoDuration returns 0 and the beyond-duration bounds check is
 * skipped, exactly as it does when ffprobe is missing entirely. Accepted,
 * because the alternative is a megabyte of attacker-chosen bytes per upload
 * reaching the logs. Raised by red team.
 */
const FFPROBE_MAX_BUFFER = 64 * 1024;

/**
 * The same cap, for the same reason, on the ffmpeg side.
 *
 * This call used to carry a bare `1024 * 1024`, which left two subprocess calls
 * in one file running opposite policies with nothing reconciling them. The
 * rationale above applies here in full and slightly harder: `-loglevel error`
 * still lets a corrupt container emit one decoder error per frame, and the
 * window decodes MANY frames where the single-frame version stopped at the
 * first output frame, so there are far more frames to complain about.
 *
 * Deliberately not stated as a window length. `-t` is not the decode volume
 * here (see the LEAD_SECONDS block, which is the authority), so a cap argued
 * from "roughly N seconds" would have to be re-argued every time the window
 * moves, and would be wrong in the same direction each time. "Many rather
 * than one" is what the cap actually rests on, and that survives the window
 * changing. Node attaches whatever it captured to the error, and that is a
 * PM-uploaded file's bytes.
 *
 * Overflow raises ERR_CHILD_PROCESS_STDIO_MAXBUFFER, which the catch below
 * already degrades into one missing screenshot rather than a failed report.
 */
export const FFMPEG_MAX_BUFFER = 64 * 1024;

function isRunnable(bin: string): boolean {
  try {
    // execFileSync (no shell) + a finite timeout: this runs at module load and
    // at startup, so a hanging or wedged binary must not block server boot
    // indefinitely — the outage the preflight exists to prevent. The timeout
    // error is caught like any other and reported as "not runnable".
    execFileSync(bin, ["-version"], { stdio: "pipe", timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve which ffmpeg binary to use, once, at module load.
 *
 * Prefer the bundled ffmpeg-static build, but only if it actually RUNS — the
 * package exports a non-null path even when its postinstall never downloaded the
 * binary, and a present-but-broken binary (wrong arch, not executable) must not
 * shadow a working system ffmpeg. Falls back to "ffmpeg" on PATH, which the
 * Render image installs (and which also ships ffprobe, unlike ffmpeg-static).
 *
 * The runnability probe only runs when the static binary is actually present, so
 * the common "no bundled binary" case costs no subprocess at import.
 */
function resolveFfmpegBin(): string {
  if (ffmpegStatic && fs.existsSync(ffmpegStatic) && isRunnable(ffmpegStatic)) {
    return ffmpegStatic;
  }
  return "ffmpeg";
}

export const FFMPEG_BIN = resolveFfmpegBin();

// ffprobe is never bundled by ffmpeg-static; it is only ever the system binary
// on PATH. Its sole role here is the beyond-duration guard below.
const FFPROBE_BIN = "ffprobe";

export interface FfmpegAvailability {
  ffmpeg: boolean;
  ffprobe: boolean;
  ffmpegPath: string;
}

/**
 * Probe the ffmpeg and ffprobe binaries once. Called at startup so a missing
 * binary is visible immediately rather than as silently photo-less reports.
 *
 * This MUST NOT throw: it runs during server boot, and throwing on a machine
 * without ffmpeg would take the whole server down — the opposite of the intent.
 * It reports; the caller decides what to do.
 */
export function checkFfmpegAvailability(): FfmpegAvailability {
  // isRunnable swallows the per-probe error by design: the boolean IS the
  // signal, and the caller (index.ts startup) logs the aggregate result loudly
  // and actionably. Logging per-probe would double-report at boot.
  return {
    ffmpeg: isRunnable(FFMPEG_BIN),
    ffprobe: isRunnable(FFPROBE_BIN),
    ffmpegPath: FFMPEG_BIN,
  };
}

/**
 * The one field of a failed probe that is safe to log.
 *
 * Never the error itself, and never `err.message` for an exec failure either:
 * Node builds that message from the command line and can append captured
 * stderr. A code carries none of the child's bytes and says what an operator
 * needs.
 *
 * The timeout case is special and is why this is a function rather than a
 * property read. **Async `execFile` does NOT set `code: "ETIMEDOUT"`** — that
 * is `execFileSync`. On timeout it kills the child and produces
 * `code: null, killed: true, signal: "SIGTERM"`, so a naive `String(err.code)`
 * logs the literal string "null" for the single failure this probe's 15 second
 * bound exists to surface. Measured on Node 22, and it was exactly what the
 * first version of this helper did: the repair that stopped logging the raw
 * error also threw away the only evidence that a binary was wedged, on a path
 * that can cost 30 seconds per upload across the two probes.
 *
 * `signal` is an enum Node chooses, never attacker-influenced, so it is safe
 * to surface alongside.
 */
function probeErrorCode(err: unknown): string {
  if (!err || typeof err !== "object") return "unknown";
  const e = err as { code?: unknown; killed?: unknown; signal?: unknown };
  // Checked BEFORE `code`, because on a timeout `code` is null and would win.
  if (e.killed === true) return `timeout:${String(e.signal ?? "unknown")}`;
  if ("code" in e && e.code != null) return String(e.code);
  return "unknown";
}

/**
 * `MM:SS` or `HH:MM:SS`, with optional fractional seconds.
 *
 * Deliberately NOT `\d{1,2}` on the leading component: a walkthrough over 99
 * minutes narrated as "120:30" is well formed, and rejecting it would cost a
 * real screenshot to catch nothing. The trailing fraction is attached outside
 * the optional third group so that it applies to whichever component is last,
 * which is what makes "00:05.5" valid as well as "01:02:03.5". The obvious
 * version of this pattern puts the fraction inside the third group and silently
 * rejects the two-part form.
 */
export const WELL_FORMED_TIMESTAMP = /^\d+:\d{1,2}(?::\d{1,2})?(?:\.\d+)?$/;

export function timestampToSeconds(ts: string): number {
  const parts = ts.split(":").map(Number);
  if (parts.length === 2) {
    return parts[0] * 60 + parts[1];
  } else if (parts.length === 3) {
    return parts[0] * 3600 + parts[1] * 60 + parts[2];
  }
  return 0;
}

export async function getVideoDuration(videoPath: string): Promise<number> {
  try {
    const { stdout } = await execFileAsync(
      FFPROBE_BIN,
      [
        "-v",
        "error",
        "-show_entries",
        "format=duration",
        "-of",
        "default=noprint_wrappers=1:nokey=1",
        videoPath,
      ],
      {
        encoding: "utf8",
        timeout: FFPROBE_TIMEOUT_MS,
        maxBuffer: FFPROBE_MAX_BUFFER,
      },
    );
    const output = stdout.trim();
    const duration = parseFloat(output);
    // ffprobe can print non-numeric output ("N/A") for some containers; treat
    // that as unknown rather than letting NaN flow into the bounds check.
    return Number.isFinite(duration) ? duration : 0;
  } catch (err) {
    // Not silent: without ffprobe the duration is unknown, the timestamp bounds
    // check is skipped, and extraction still runs. Worth a warning, not a throw.
    // The code ONLY: never the error object, and never `err.message` either.
    // Node attaches the captured child output to the error as `err.stdout`,
    // and that output is now attacker-influenced (see FFPROBE_MAX_BUFFER).
    // maxBuffer bounds how much of it there can be; this is what keeps it out
    // of the logs entirely.
    logger.warn(
      { code: probeErrorCode(err), videoPath },
      "ffprobe failed; video duration unknown, timestamp bounds check will be skipped",
    );
    return 0;
  }
}

/**
 * The calendar day the walkthrough was filmed, read from the video container,
 * or null when the file does not say. Card 86bb8wxjp.
 *
 * Shares the shape of `getVideoDuration` above deliberately: same
 * `execFileAsync`, same `FFPROBE_TIMEOUT_MS`, same warn-and-carry-on rather
 * than throw, because a report that generates without an on-site date is far
 * better than one that does not generate. It differs in two ways worth naming:
 * it keeps the tag KEYS (`getVideoDuration` uses `nokey=1` because it wants one
 * bare number, this needs to tell two tags apart), and it returns null rather
 * than 0 for "unknown", since 0 is a real duration but there is no day that
 * means "no day".
 *
 * All of the parsing lives in `video-creation-date.ts`, where it is tested
 * without a subprocess. This function is only the part that cannot be tested on
 * a machine with no ffprobe, and it is deliberately as thin as that split
 * allows.
 */
export async function getVideoCreationDate(
  videoPath: string,
  now: Date = new Date(),
): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      FFPROBE_BIN,
      [
        "-v",
        "error",
        "-show_entries",
        `format_tags=creation_time,com.apple.quicktime.creationdate`,
        "-of",
        "default=noprint_wrappers=1",
        videoPath,
      ],
      {
        encoding: "utf8",
        timeout: FFPROBE_TIMEOUT_MS,
        maxBuffer: FFPROBE_MAX_BUFFER,
      },
    );
    return resolveCreationDay(stdout, now);
  } catch (err) {
    // Not silent, and not fatal. Without ffprobe the on-site date falls back to
    // whatever the PM said in the narration, which is exactly the behaviour
    // that existed before this function.
    logger.warn(
      { code: probeErrorCode(err), videoPath },
      "ffprobe failed; on-site date will fall back to the narrated date",
    );
    return null;
  }
}

/**
 * The slice of video to pull candidates from, for a finding at `seconds`.
 *
 * Exported so the clamping can be asserted directly. It is the part of this
 * module that is pure arithmetic, and it is the part most likely to be quietly
 * wrong at the edges (a timestamp at 0, a timestamp on the final frame, an
 * unknown duration), where a mistake shows up as a missing screenshot rather
 * than as an error anybody sees.
 */
export function frameWindow(
  seconds: number,
  videoDuration: number,
): { start: number; duration: number } {
  const start = Math.max(0, seconds - LEAD_SECONDS);
  // When the duration is unknown (0, meaning ffprobe is missing or printed
  // N/A) the far end is left unclamped and ffmpeg simply stops at EOF. That is
  // the same "carry on without the bounds check" posture getVideoDuration
  // takes, rather than inventing a limit from a number that means "no idea".
  const end =
    videoDuration > 0
      ? Math.min(videoDuration, seconds + TRAIL_SECONDS)
      : seconds + TRAIL_SECONDS;
  return {
    start,
    // Named `duration`, not `seconds`, because `seconds` means an OFFSET
    // everywhere else in this module (the parameter above, FrameCandidate) and
    // reusing it for a length made the call site rename it on arrival.
    //
    // Never ask for a window so short it yields no frames, which is reachable
    // for a timestamp sitting on the last moment of the video.
    duration: Math.max(MIN_WINDOW_SECONDS, end - start),
  };
}

/** One frame considered for a finding's screenshot. */
export interface FrameCandidate {
  /** Offset into the video this candidate was taken from, in seconds. */
  seconds: number;
  /**
   * Variance of the Laplacian. Higher is sharper. Comparable only WITHIN one
   * window: the absolute value tracks how much detail the scene holds, so a
   * busy wall of conduit scores higher than a bare stud at equal focus.
   */
  score: number;
  /** Whether this candidate became the finding's screenshot. */
  chosen: boolean;
}

export interface FrameExtraction {
  success: boolean;
  note?: string;
  /**
   * Every candidate that was scored, in window order, including the winner.
   *
   * The pipeline discards this today. It exists so that a frame gallery or
   * picker is an increment rather than a rewrite: what such a feature adds is a
   * RETENTION policy (stop deleting the losers, write a row per candidate), and
   * the identity it needs for those rows is already here. Paths deliberately
   * are not, because the losing files are gone by the time this returns.
   */
  candidates: FrameCandidate[];
}

/**
 * Sharpness of a single frame: the variance of its Laplacian.
 *
 * WHY THIS METRIC, measured rather than assumed. The card proposed ranking by
 * JPEG file size at a fixed quality, on the theory that a sharper frame holds
 * more high-frequency detail and so compresses worse. That was tested against
 * generated footage with ground-truth blur labels, and it is too weak to use:
 *
 *  - Against motion blur with sensor noise present, file size separates sharp
 *    from blurred by only 1.22x, and ffmpeg's `blurdetect` by 1.48x, while this
 *    metric separates them by 5.5x. Without noise the gap widens to 17x.
 *  - The confound those margins have to beat is not small. Candidates in one
 *    window show DIFFERENT scene content, because the camera is moving, and
 *    content density alone swings all of these scores by 2x or more. A 1.22x
 *    signal loses to a 2x confound, which is exactly what was observed: ranking
 *    by file size picked a visibly blurred frame in four of four windowed
 *    motion-blur tests.
 *  - Worse, file size only works at all when the footage carries sensor noise,
 *    because the effect it measures is blur AVERAGING NOISE AWAY rather than
 *    blur destroying detail. Phones denoise aggressively in-camera and the
 *    upload is H.264-compressed, both of which strip the very signal it leans
 *    on.
 *
 * `blurdetect` was rejected for the 1.48x margin and for needing a filter that
 * may not be compiled into Render's ffmpeg (Debian bookworm's apt build, not
 * the static build a developer machine is likely to have). `sharp` is already a
 * dependency here for photo normalisation, so this adds no package.
 *
 * THE DOWNSCALE, and the earlier rule here that said not to add one.
 *
 * This comment used to say "do NOT add a downscale, resizing made scoring
 * SLOWER". That was measured at 960x540, which is a resolution production never
 * sees, and it inverts on real phone footage. Re-measured on the same machine,
 * per candidate, full decode against resize-to-960:
 *
 *   960x540   10.4ms vs 10.6ms   full wins (the old measurement, reproduced)
 *   1080p     34.4ms vs 40.6ms   full wins, by 6ms
 *   4K       127.8ms vs 74.0ms   RESIZE wins, by 54ms
 *
 * The crossover is above 1080p because libjpeg scales during the DCT: going
 * 3840 to 960 is an exact quarter, so the full 8.3 megapixel plane is never
 * materialised at all. Resizing unconditionally is still the right call even
 * though it costs 6ms at 1080p, because the sizes are not symmetric: across a
 * 30-finding report at 8 candidates each, 4K saves about 13 seconds and 1080p
 * loses about 1.4, and a PM's phone shooting 4K is the case that hurts.
 *
 * Accuracy survives the resize with room to spare. Sharp against heavily
 * blurred separates 3363x at full 4K and 115x at 960, against the roughly 2x
 * swing that scene content alone produces across a window, which is the bar
 * this metric has to clear. Do not push the target below 960 without
 * re-measuring that separation; it falls off faster than the timing improves.
 *
 * `limitInputPixels` is a refusal, not a resize. Frame dimensions come from
 * whoever uploaded the video, and sharp's default ceiling is 268 megapixels,
 * which would be a 268MB buffer. 40 megapixels is about five times a 4K frame,
 * and anything above it throws, which the caller already handles by skipping
 * that one candidate.
 */
export async function sharpnessScore(file: string): Promise<number> {
  const { data, info } = await sharp(file, { limitInputPixels: 40_000_000 })
    .greyscale()
    .resize({ width: 960, withoutEnlargement: true })
    .raw()
    .toBuffer({ resolveWithObject: true });

  const { width, height, channels } = info;
  if (width < 3 || height < 3) return 0;

  // greyscale() should give one channel, but stride by the reported count
  // rather than trusting it: a wrong assumption here would read colour bytes as
  // luminance and score noise instead of edges.
  let sum = 0;
  let sumSquares = 0;
  let n = 0;
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = (y * width + x) * channels;
      // 4-neighbour Laplacian: [0 1 0; 1 -4 1; 0 1 0]
      const v =
        data[i - width * channels] +
        data[i + width * channels] +
        data[i - channels] +
        data[i + channels] -
        4 * data[i];
      sum += v;
      sumSquares += v * v;
      n++;
    }
  }
  const mean = sum / n;
  return sumSquares / n - mean * mean;
}

/**
 * Writes candidate JPEGs into `dir`, one every 1/CANDIDATE_FPS from `start`.
 *
 * Injected rather than called directly so that the half of extractFrame worth
 * protecting can be tested where no ffmpeg exists, which includes CI. Same
 * reasoning as `dropbox-sync-runner.ts`: the rules were put behind injected
 * dependencies precisely because the suite cannot reach the real thing.
 *
 * The split is honest rather than convenient. Producing frames needs a binary
 * and is untestable here; CHOOSING between them and cleaning up after is pure
 * file and image work, and that is where every guarantee this card makes lives
 * (pick the sharpest, delete the losers on every path, never destroy an
 * existing screenshot). A fake producer writes real JPEGs with real blur, so
 * the scoring under test is the production scoring.
 */
export type CandidateProducer = (args: {
  videoPath: string;
  dir: string;
  /** Offset into the video to seek to, in seconds. */
  start: number;
  /** How much video to pull from `start`, in seconds. */
  duration: number;
}) => Promise<void>;

const ffmpegCandidateProducer: CandidateProducer = async ({
  videoPath,
  dir,
  start,
  duration,
}) => {
  // -loglevel error keeps ffmpeg's banner and progress chatter out of stderr,
  // so the buffer execFile allocates stays small and the debug log carries the
  // actual failure rather than pages of build flags.
  //
  // -ss BEFORE -i seeks instead of decoding from zero. Modern ffmpeg is
  // frame-accurate there, verified against footage with blur at known
  // timestamps: the frames that came back blurred were exactly the ones
  // constructed to be.
  await execFileAsync(
    FFMPEG_BIN,
    [
      "-loglevel",
      "error",
      "-ss",
      // toFixed, never String(). `String()` emits exponential notation for a
      // small enough number, and that end is reachable: a timestamp a hair
      // beyond the lead, "0:00.5000001", makes the window start
      // 9.999999994736442e-8. ffmpeg would either reject the argument, costing
      // a screenshot, or parse the mantissa and seek to second 9, which is a
      // confident picture of the wrong moment. Millisecond precision is far
      // finer than an 8fps window can use.
      //
      // The example moves with LEAD_SECONDS, so re-derive it when that
      // changes rather than leaving the old one. At the previous 1.5s lead the
      // case was "0:01.5000001"; against a 0.5s lead that subtraction gives
      // 1.0000001, an unremarkable decimal that demonstrates nothing.
      //
      // The LARGE end is not toFixed's job and this comment used to imply it
      // was, claiming a nonsense timestamp could reach 6e+22.
      // MAX_PLAUSIBLE_VIDEO_SECONDS refuses anything above 86400 before
      // frameWindow runs, and frameWindow then subtracts the lead, so the
      // biggest start this can ever format is "86399.500" (86400 minus
      // LEAD_SECONDS), which String() would not make exponential either. Do not
      // read that ceiling as redundant because this line exists.
      start.toFixed(3),
      "-i",
      videoPath,
      "-t",
      duration.toFixed(3),
      // NO SCALE FILTER, and something downstream depends on that. These
      // candidates come out at the SOURCE video's resolution, and the winner is
      // renamed into the screenshot path unmodified, so an embedded screenshot
      // is as large as whatever the project manager's phone was filming at. The
      // 960px resize in `sharpnessScore` is a scoring buffer that is thrown
      // away; it does not bound this.
      //
      // The dependency runs one way: making these frames LARGER shrinks the
      // headroom on `MAX_SYNC_PDF_BYTES`, because a report's PDF is roughly its
      // chrome plus one of these per finding. That ceiling was set against 1080p
      // footage with enough room for 4K. Adding a scale filter here is safe;
      // removing the ceiling's headroom is what is not, so re-read its docblock
      // before raising the capture resolution.
      "-vf",
      `fps=${CANDIDATE_FPS}`,
      "-q:v",
      "2",
      path.join(dir, "cand_%03d.jpg"),
      "-y",
    ],
    { timeout: FFMPEG_TIMEOUT_MS, maxBuffer: FFMPEG_MAX_BUFFER },
  );
};

/**
 * Extract the sharpest frame from a short window around a finding's timestamp.
 *
 * ONE ffmpeg invocation, not one per candidate, because the expensive part is
 * process startup and seek rather than decode.
 *
 * Stated with the same-machine numbers, because an earlier version of this
 * comment compared a PRODUCTION figure against a LOCAL one to claim a window
 * costs "close to" a single frame, which the measurements do not support.
 * Locally: 43-89ms for one frame, 169-248ms for a whole 16-candidate window. So
 * a window costs roughly 3x one frame, not 16x, which is the real result and a
 * good enough reason on its own. The 169-248ms half of that was taken at
 * SIXTEEN candidates, twice what this file now produces, so the 3x is a ceiling
 * on today's cost rather than a measurement of it.
 *
 * The windowed cost in production has NOT been measured; the ~1467ms figure
 * quoted elsewhere in this file is the old single-frame path. That is why the
 * producer is now timed and the elapsed ms reach the debug log below.
 *
 * The first four parameters are unchanged from the single-frame version, so the
 * call site and its mocks keep working. A fifth, defaulted parameter was added
 * as a test seam, and the return type grew.
 */
export async function extractFrame(
  videoPath: string,
  timestamp: string,
  outputPath: string,
  videoDuration: number,
  produceCandidates: CandidateProducer = ffmpegCandidateProducer,
): Promise<FrameExtraction> {
  const seconds = timestampToSeconds(timestamp);

  // timestampToSeconds returns NaN for a non-numeric timestamp, and a NEGATIVE
  // number for one like "-1:30", both of which the model can produce. Refusing
  // here rather than passing them on keeps a malformed timestamp from costing a
  // process spawn, and makes this branch reachable in tests on a machine with
  // no ffmpeg.
  //
  // Negative is the more dangerous of the two and is why this is not just an
  // isFinite check. A negative timestamp survives the beyond-duration guard
  // below (it is not greater than the duration), and the window clamps to
  // [0, one frame], so the finding would silently receive a picture of the
  // first moment of the walkthrough. A missing screenshot is a visible gap; a
  // confident picture of the wrong thing is not.
  // THE SHAPE OF THE STRING IS CHECKED, not just the number it parsed to.
  //
  // timestampToSeconds is forgiving in two directions that end in the same
  // place: a confident screenshot of the first moment of the walkthrough,
  // attached to a finding about something else. It returns 0 for anything that
  // does not split into two or three parts, so "7", "" and "1:2:3:4" all become
  // second zero. And it applies a sign to the MINUTES component only, so
  // "-1:30" is -30 rather than -90, while "-0:05" is POSITIVE 5, because
  // Number("-0") * 60 is negative zero. Checking the number alone catches
  // neither family. A missing screenshot is a visible gap the PM can act on; a
  // plausible picture of the wrong wall is not.
  //
  // WHICH CLAUSE DOES THE WORK, since only one of the three usually can. The
  // pattern is the load-bearing one: it admits digits and colons only, so it
  // rejects every malformed case above, and no test can distinguish removing
  // `seconds < 0` because a string that passes the pattern cannot parse
  // negative. `Number.isFinite` is still reachable, but only via a component
  // long enough to overflow to Infinity. Both remaining clauses are defence
  // against a future loosening of the pattern; do not delete the pattern and
  // keep them, which is the mistake this note exists to prevent.
  if (
    !WELL_FORMED_TIMESTAMP.test(timestamp.trim()) ||
    !Number.isFinite(seconds) ||
    seconds < 0 ||
    // The pattern constrains SHAPE but not MAGNITUDE, and the beyond-duration
    // guard below only helps when ffprobe told us the duration. With it
    // unknown, "999999999999999999999:00" is well formed and would be seeked
    // to. A walkthrough is a phone video of a job site; a day is already far
    // past anything real.
    seconds > MAX_PLAUSIBLE_VIDEO_SECONDS
  ) {
    const note = `Timestamp ${timestamp} is not a valid time — frame skipped`;
    logger.warn({ timestamp }, note);
    return { success: false, note, candidates: [] };
  }

  if (videoDuration > 0 && seconds > videoDuration) {
    const note = `Timestamp ${timestamp} is beyond video duration (${videoDuration.toFixed(0)}s) — frame skipped`;
    logger.warn({ timestamp, videoDuration }, note);
    return { success: false, note, candidates: [] };
  }

  const { start: windowStart, duration: windowDuration } = frameWindow(
    seconds,
    videoDuration,
  );

  // Timed so the real windowed cost shows up in production logs rather than
  // being inferred from a local measurement. The only production number this
  // module has (~1467ms per frame) measures the OLD single-frame path.
  let producerMs = 0;

  const dir = path.dirname(outputPath);

  // Candidates land in a temporary directory rather than beside the winner, for
  // two reasons.
  //
  // The first is a trap. `reports.ts` gates screenshot serving on the filename
  // pattern /^(?:frame_\d+|photo_[0-9a-f]{32})\.jpg$/. The obvious name for
  // finding 1's second candidate is `frame_12.jpg`, which passes that gate AND
  // collides with finding 12's real screenshot. Not writing into the served
  // directory at all is the version of "pick a safe name" that cannot be got
  // wrong later.
  //
  // The second is cleanup. The card requires losers to be deleted on the
  // success path and on every failure path; one recursive remove in a `finally`
  // is the form of that which cannot be partially correct, where N individual
  // unlinks have to be right on every throw.
  //
  // It has to be a sibling of the output, not os.tmpdir(): the winner is moved
  // into place with a rename, and rename across filesystems raises EXDEV. The
  // uploads directory is a mounted disk on Render.
  //
  // Both the mkdir and the mkdtemp go INSIDE the try, and that placement is
  // load-bearing rather than tidy. `mkdirSync(recursive)` on the parent of an
  // unwritable path throws, and an earlier draft of this function ran it before
  // the try: extractFrame then REJECTED instead of returning
  // `{ success: false }`, which would have turned one bad output path into a
  // failed report instead of one missing screenshot. Every caller of this
  // function treats a rejection and a false very differently.
  let workDir: string | null = null;

  try {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    workDir = fs.mkdtempSync(path.join(dir, ".cand-"));

    const producerStartedAt = Date.now();
    await produceCandidates({
      videoPath,
      dir: workDir,
      start: windowStart,
      duration: windowDuration,
    });
    producerMs = Date.now() - producerStartedAt;

    // Each candidate's offset comes from the NUMBER IN ITS FILENAME, not from
    // its position in this listing, and that is a deliberate change of
    // approach. Position works only while two things hold: readdir returns
    // sorted order, which is not guaranteed (ext4 htree returns hash order), and
    // the sequence has no gaps. Sorting fixes the first and nothing fixes the
    // second. Reading the index removes the dependency on both, and it cannot
    // be tested into safety on a machine whose filesystem happens to be
    // friendly, which is what a sort-plus-position version relies on.
    //
    // This makes the producer's naming part of its contract: `cand_<n>.jpg`,
    // 1-based, which is what ffmpeg's `%03d` output pattern writes.
    const files = fs
      .readdirSync(workDir)
      .filter((f) => CANDIDATE_FILENAME.test(f))
      .sort();

    if (files.length === 0) {
      // Logged rather than silent, because this pair of returns means ffmpeg RAN
      // and produced nothing usable, which is the failure most likely to be a
      // real decoding problem rather than a bad timestamp. Without a line here
      // an operator sees only the pipeline's aggregate count.
      logger.debug(
        { timestamp, windowStart, windowDuration, producerMs },
        "frame extraction produced no candidates",
      );
      return {
        success: false,
        note: `Frame extraction produced no frames for timestamp ${timestamp}`,
        candidates: [],
      };
    }

    // Candidates are timed by the NUMBER IN THE FILENAME, not by their
    // position in the sorted listing. The fps filter emits one frame every
    // 1/CANDIDATE_FPS from the seek point and ffmpeg's `%03d` pattern numbers
    // them 1-based in that order, so the number is the offset.
    //
    // Reading the position instead is the bug this replaced: a gap in the
    // sequence, which happens whenever a candidate fails to decode, would
    // shift every later candidate's reported time. `frame-extractor.test.ts`
    // pins it with a deliberately gapped sequence.
    //
    // This comment asserted the opposite until 86bbdygbk, describing position
    // as correct and the filename as read by nothing, three lines above the
    // line that reads it.
    const scored: Array<FrameCandidate & { file: string }> = [];
    const scoringStartedAt = Date.now();
    for (const file of files) {
      const full = path.join(workDir, file);
      // 1-based in the filename, 0-based as an offset from the seek point.
      const index = Number(CANDIDATE_FILENAME.exec(file)?.[1]) - 1;
      try {
        scored.push({
          file: full,
          seconds: windowStart + index / CANDIDATE_FPS,
          score: await sharpnessScore(full),
          chosen: false,
        });
      } catch (scoreErr) {
        // One unreadable candidate must not lose the whole window. ffmpeg can
        // leave the last file truncated if it was killed mid-write.
        logger.debug(
          { scoreErr, file },
          "could not score a frame candidate; skipping it",
        );
      }
    }

    if (scored.length === 0) {
      logger.debug(
        { timestamp, files: files.length, producerMs },
        "no frame candidate could be scored",
      );
      return {
        success: false,
        note: `No frame candidate could be scored for timestamp ${timestamp}`,
        candidates: [],
      };
    }

    // Window order, which the returned type documents as a guarantee. Sorting
    // the FILENAMES above is not enough to deliver it: that relies on readdir
    // returning something sensible and on the names being zero-padded, neither
    // of which this module controls once the producer is injectable. Sorting by
    // the offset each candidate actually carries is the guarantee itself rather
    // than a proxy for it.
    scored.sort((a, b) => a.seconds - b.seconds);

    const winner = scored.reduce((a, b) => (b.score > a.score ? b : a));
    winner.chosen = true;

    // Rename, not copy: same filesystem, so it costs no bytes and is atomic.
    //
    // Honest about the atomicity, because mutation testing showed copyFileSync
    // passes every test here: it is DEFENSIVE rather than currently
    // load-bearing. Nothing can serve this path mid-write today, because the
    // findings rows that reference it are inserted after the extraction loop
    // finishes, so there is no reader yet. The rename is still the right call
    // (it is free, and it stays correct if that ordering ever changes) but it
    // is not holding up a guarantee anything relies on right now.
    fs.renameSync(winner.file, outputPath);

    // The spread is what says whether the window held anything worth choosing
    // between. A flat spread means every candidate was equally soft, which is a
    // wrong-timestamp or a wholly blurred stretch rather than a scoring
    // failure, and that distinction is what card 86bb0vkrm has to measure.
    logger.debug(
      {
        timestamp,
        candidates: scored.length,
        chosenSeconds: winner.seconds,
        bestScore: winner.score,
        worstScore: scored.reduce((a, b) => (b.score < a.score ? b : a)).score,
        // The only production measurement of the windowed path. Everything this
        // file says about what a window costs on Render is otherwise
        // extrapolated from a local box that runs a single frame 16 to 34 times
        // faster, and a timeout here fails silently per finding.
        //
        // BOTH halves, because timing only the ffmpeg call answers half the
        // question it was added for. Scoring is the half that scales with the
        // PM's phone resolution: roughly 74ms per 4K candidate, so about 590ms
        // per finding on top of the extraction, and the 30s timeout does not
        // bound it because it runs after ffmpeg returns.
        producerMs,
        scoringMs: Date.now() - scoringStartedAt,
      },
      "chose the sharpest frame in the window",
    );

    return {
      success: true,
      candidates: scored.map(({ seconds: s, score, chosen }) => ({
        seconds: s,
        score,
        chosen,
      })),
    };
  } catch (err) {
    // Debug, not warn: a missing ffmpeg would fire this once per finding (30+
    // lines for one report). The route logs a single aggregate warn with the
    // failure count; this keeps the per-timestamp detail for deep debugging
    // without burying the logs.
    //
    // The CODE only, never the error object, matching what the ffprobe helpers
    // above already do. Measured: a non-zero-exit child comes back with its
    // captured stderr attached, and this repo's pino puts the whole thing on one
    // line, so logging `err` here published up to a megabyte of bytes derived
    // from a PM's uploaded file. Dormant at the default level and live exactly
    // when an operator raises it to investigate failing extractions, which is
    // the worst possible timing. FFMPEG_MAX_BUFFER bounds it; this keeps it out
    // of the logs entirely.
    logger.debug(
      { code: probeErrorCode(err), timestamp },
      "ffmpeg frame extraction failed",
    );

    // NOTE: outputPath is deliberately NOT removed here, and that is a change
    // from the single-frame version. That version had ffmpeg write straight to
    // the final filename, so a timeout mid-write left a truncated JPEG that had
    // to be cleaned up. Nothing partial can reach outputPath now: candidates are
    // written elsewhere and the winner arrives by atomic rename. Deleting it on
    // failure would only ever destroy a good file that was already there.
    return {
      success: false,
      note: `Frame extraction failed for timestamp ${timestamp}`,
      candidates: [],
    };
  } finally {
    // Every IN-PROCESS exit from the try above passes through here: success,
    // the no-frames and no-scores returns, and any throw.
    //
    // KNOWN GAP, stated because a `finally` reads like a guarantee. A SIGKILL,
    // an OOM kill or a Render container replacement mid-extraction skips this
    // entirely and strands one `.cand-XXXXXX` directory of up to 8 JPEGs inside
    // the report's screenshots directory. Nothing reclaims it: job-runner's boot
    // sweep covers VIDEOS_DIR only, and a retry mints a fresh report_<uuid>
    // rather than reusing the old one. It is not servable (the filenames fail
    // the route's pattern) and it is the same class of leak the single-frame
    // version had with its partial JPEG, just up to 8 files instead of 1. The
    // `.cand-` prefix is a clean sweep key if it ever becomes worth doing.
    //
    // The null check is tidiness, NOT the safety property, and saying so here
    // because mutation testing proved it: deleting this `if` changes nothing a
    // caller can observe, because the inner catch below already swallows the
    // ERR_INVALID_ARG_TYPE that rmSync(null) raises. What actually guarantees
    // that cleanup cannot turn a returned failure into a thrown one is that
    // catch. Do not remove THAT.
    if (workDir !== null) {
      try {
        fs.rmSync(workDir, { recursive: true, force: true });
      } catch (cleanupErr) {
        // Never let cleanup mask the outcome the caller needs to hear.
        logger.debug(
          { cleanupErr, workDir },
          "could not remove frame candidate directory",
        );
      }
    }
  }
}
