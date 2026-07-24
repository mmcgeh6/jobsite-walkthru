import { execSync, execFileSync } from "child_process";
import path from "path";
import fs from "fs";
import ffmpegStatic from "ffmpeg-static";
import { logger } from "./logger";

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

export function timestampToSeconds(ts: string): number {
  const parts = ts.split(":").map(Number);
  if (parts.length === 2) {
    return parts[0] * 60 + parts[1];
  } else if (parts.length === 3) {
    return parts[0] * 3600 + parts[1] * 60 + parts[2];
  }
  return 0;
}

export function getVideoDuration(videoPath: string): number {
  try {
    const output = execSync(
      `${FFPROBE_BIN} -v error -show_entries format=duration -of default=noprint_wrappers=1:nokey=1 "${videoPath}"`,
      { encoding: "utf8" }
    ).trim();
    const duration = parseFloat(output);
    // ffprobe can print non-numeric output ("N/A") for some containers; treat
    // that as unknown rather than letting NaN flow into the bounds check.
    return Number.isFinite(duration) ? duration : 0;
  } catch (err) {
    // Not silent: without ffprobe the duration is unknown, the timestamp bounds
    // check is skipped, and extraction still runs. Worth a warning, not a throw.
    logger.warn(
      { err, videoPath },
      "ffprobe failed; video duration unknown, timestamp bounds check will be skipped",
    );
    return 0;
  }
}

export function extractFrame(
  videoPath: string,
  timestamp: string,
  outputPath: string,
  videoDuration: number
): { success: boolean; note?: string } {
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

    execSync(
      `"${FFMPEG_BIN}" -ss ${seconds} -i "${videoPath}" -frames:v 1 -q:v 2 "${outputPath}" -y`,
      { stdio: "pipe" }
    );

    return { success: fs.existsSync(outputPath) };
  } catch (err) {
    // Debug, not warn: a missing ffmpeg would fire this once per finding (30+
    // lines for one report). The route logs a single aggregate warn with the
    // failure count; this keeps the per-timestamp detail for deep debugging
    // without burying the logs.
    logger.debug({ err, timestamp }, "ffmpeg frame extraction failed");
    return { success: false, note: `Frame extraction failed for timestamp ${timestamp}` };
  }
}
