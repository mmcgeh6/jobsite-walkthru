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
 * 30s survives the move to a window. The window decodes ~2s of video and writes
 * up to 8 JPEGs where this used to write one, but the cost here has always been
 * dominated by process startup and seek rather than decode: measured locally at
 * 169-248ms for a 16-candidate window against 43-89ms for a single frame, and
 * ~1467ms for a single frame in production on the Standard plan. 30s stays an
 * order of magnitude past normal.
 */
const FFMPEG_TIMEOUT_MS = 30_000;
const FFPROBE_TIMEOUT_MS = 15_000;

/**
 * The window pulled around each finding's timestamp, and how densely.
 *
 * BIASED BACKWARDS on purpose. Gemini timestamps the narration, and narration
 * lags the visual: the PM points the camera at the thing, then says what it is.
 * Centring the window on the timestamp spends half the candidates on footage
 * shot after the PM has already started turning away.
 *
 * 1.5s before + 0.5s after at 4fps is up to 8 candidates. The bias is reasoned
 * from how narration works rather than measured on job-site footage, which is
 * why these are named constants and why card 86bb0vkrm (field testing with
 * Garrett's video) owns tuning them. Widening the window is not free in the way
 * it looks: a longer window is more likely to cross the moment the PM turns to
 * a different wall, and a crisp photo of the wrong wall is worse than a soft
 * photo of the right one.
 */
const LEAD_SECONDS = 1.5;
const TRAIL_SECONDS = 0.5;
const CANDIDATE_FPS = 4;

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

const FFMPEG_BIN = resolveFfmpegBin();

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
const WELL_FORMED_TIMESTAMP = /^\d+:\d{1,2}(?::\d{1,2})?(?:\.\d+)?$/;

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
): { start: number; seconds: number } {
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
    // Never ask for a window so short it yields no frames, which is reachable
    // for a timestamp sitting on the last moment of the video.
    seconds: Math.max(1 / CANDIDATE_FPS, end - start),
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
 * Do NOT add a downscale before this. Measured: resizing to 640px wide made
 * scoring SLOWER (171ms vs 134ms for 16 frames), because the resize costs more
 * than the smaller pixel count saves at this size.
 */
export async function sharpnessScore(file: string): Promise<number> {
  const { data, info } = await sharp(file)
    .greyscale()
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
  start: number;
  seconds: number;
}) => Promise<void>;

const ffmpegCandidateProducer: CandidateProducer = async ({
  videoPath,
  dir,
  start,
  seconds,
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
      String(start),
      "-i",
      videoPath,
      "-t",
      String(seconds),
      "-vf",
      `fps=${CANDIDATE_FPS}`,
      "-q:v",
      "2",
      path.join(dir, "cand_%03d.jpg"),
      "-y",
    ],
    { timeout: FFMPEG_TIMEOUT_MS, maxBuffer: 1024 * 1024 },
  );
};

/**
 * Extract the sharpest frame from a short window around a finding's timestamp.
 *
 * ONE ffmpeg invocation, not one per candidate. The cost of pulling a frame is
 * dominated by process startup and seek rather than decode (measured ~1467ms
 * per frame in production against 169-248ms for a whole 16-frame window
 * locally), so a windowed pass costs close to what a single frame costs, and
 * calling the old single-frame path N times would multiply the expensive part
 * by N.
 *
 * The signature is unchanged from the single-frame version on purpose, so the
 * call site and its mocks keep working. Only the RETURN type grew.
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
  // THE SHAPE OF THE STRING IS CHECKED, not just the number it parsed to, and
  // that is the only version of this guard that works.
  //
  // timestampToSeconds is forgiving in two directions that both end in the same
  // place: a confident screenshot of the first moment of the walkthrough,
  // attached to a finding about something else. It returns 0 for anything that
  // does not split into two or three parts, so "7", "" and "1:2:3:4" all become
  // second zero. And it applies a sign to the MINUTES component only, so
  // "-1:30" is -30 rather than -90, while "-0:05" is POSITIVE 5, because
  // Number("-0") * 60 is negative zero. Checking the number alone catches
  // neither family.
  //
  // A missing screenshot is a visible gap the PM can act on. A plausible
  // picture of the wrong wall is not.
  if (
    !WELL_FORMED_TIMESTAMP.test(timestamp.trim()) ||
    !Number.isFinite(seconds) ||
    seconds < 0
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

  const { start: windowStart, seconds: windowSeconds } = frameWindow(
    seconds,
    videoDuration,
  );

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

    await produceCandidates({
      videoPath,
      dir: workDir,
      start: windowStart,
      seconds: windowSeconds,
    });

    const files = fs
      .readdirSync(workDir)
      .filter((f) => f.endsWith(".jpg"))
      .sort();

    if (files.length === 0) {
      return {
        success: false,
        note: `Frame extraction produced no frames for timestamp ${timestamp}`,
        candidates: [],
      };
    }

    // ffmpeg's image sequence numbering starts at 1, and the fps filter emits
    // one frame every 1/CANDIDATE_FPS starting from the seek point.
    const scored: Array<FrameCandidate & { file: string }> = [];
    for (const [index, file] of files.entries()) {
      const full = path.join(workDir, file);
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
      return {
        success: false,
        note: `No frame candidate could be scored for timestamp ${timestamp}`,
        candidates: [],
      };
    }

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
    logger.debug({ err, timestamp }, "ffmpeg frame extraction failed");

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
    // Every exit from the try above passes through here: success, the
    // no-frames and no-scores returns, and any throw. This is the whole
    // orphan-cleanup story for the losing candidates.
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
