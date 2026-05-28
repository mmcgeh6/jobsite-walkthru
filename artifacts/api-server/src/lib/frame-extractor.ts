import { execSync } from "child_process";
import path from "path";
import fs from "fs";
import { logger } from "./logger";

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
      `ffprobe -v error -show_entries format=duration -of default=noprint_wrappers=1:nokey=1 "${videoPath}"`,
      { encoding: "utf8" }
    ).trim();
    return parseFloat(output);
  } catch {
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
      `ffmpeg -ss ${seconds} -i "${videoPath}" -frames:v 1 -q:v 2 "${outputPath}" -y`,
      { stdio: "pipe" }
    );

    return { success: fs.existsSync(outputPath) };
  } catch (err) {
    logger.warn({ err, timestamp }, "ffmpeg frame extraction failed");
    return { success: false, note: `Frame extraction failed for timestamp ${timestamp}` };
  }
}
