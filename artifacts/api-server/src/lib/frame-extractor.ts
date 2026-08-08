import { execFile, execFileSync } from "child_process";
import { promisify } from "util";
import path from "path";
import fs from "fs";
import ffmpegStatic from "ffmpeg-static";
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

// A wedged binary must not hold a request open until Express gives up at 15
// minutes. Extraction measures ~1.5s per frame in production, so 30s is far
// past normal while still failing fast enough to be reported.
const FFMPEG_TIMEOUT_MS = 30_000;
const FFPROBE_TIMEOUT_MS = 15_000;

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

export async function extractFrame(
  videoPath: string,
  timestamp: string,
  outputPath: string,
  videoDuration: number,
): Promise<{ success: boolean; note?: string }> {
  const seconds = timestampToSeconds(timestamp);

  if (videoDuration > 0 && seconds > videoDuration) {
    const note = `Timestamp ${timestamp} is beyond video duration (${videoDuration.toFixed(0)}s) — frame skipped`;
    logger.warn({ timestamp, videoDuration }, note);
    return { success: false, note };
  }

  try {
    const dir = path.dirname(outputPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    // -loglevel error keeps ffmpeg's banner and progress chatter out of stderr,
    // so the buffer execFile allocates stays small and the debug log below
    // carries the actual failure rather than pages of build flags.
    await execFileAsync(
      FFMPEG_BIN,
      [
        "-loglevel",
        "error",
        "-ss",
        String(seconds),
        "-i",
        videoPath,
        "-frames:v",
        "1",
        "-q:v",
        "2",
        outputPath,
        "-y",
      ],
      { timeout: FFMPEG_TIMEOUT_MS, maxBuffer: 1024 * 1024 },
    );

    return { success: fs.existsSync(outputPath) };
  } catch (err) {
    // Debug, not warn: a missing ffmpeg would fire this once per finding (30+
    // lines for one report). The route logs a single aggregate warn with the
    // failure count; this keeps the per-timestamp detail for deep debugging
    // without burying the logs.
    logger.debug({ err, timestamp }, "ffmpeg frame extraction failed");

    // ffmpeg writes straight to the final filename, so a timeout or a mid-write
    // crash can leave a truncated JPEG behind. The report records
    // screenshotPath: null for this finding, which means nothing ever serves
    // that file — it just sits on the mounted disk forever, one orphan per
    // failure. Removing it here keeps the failure path from accumulating
    // garbage on a 10GB volume. rmSync with force ignores the common case where
    // ffmpeg never created the file at all.
    try {
      fs.rmSync(outputPath, { force: true });
    } catch (cleanupErr) {
      // Never let cleanup mask the extraction failure the caller needs to hear.
      logger.debug(
        { cleanupErr, outputPath },
        "could not remove partial frame",
      );
    }

    return {
      success: false,
      note: `Frame extraction failed for timestamp ${timestamp}`,
    };
  }
}
