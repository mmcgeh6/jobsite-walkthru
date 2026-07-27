import { describe, it, expect } from "vitest";
import {
  timestampToSeconds,
  checkFfmpegAvailability,
  extractFrame,
} from "./frame-extractor";

// getVideoDuration and most of extractFrame shell out to ffmpeg/ffprobe, which
// do not exist in CI or on the dev WSL box — importing the module is fine,
// calling those paths is not. The one branch of extractFrame that never reaches
// a binary is covered below.
describe("timestampToSeconds", () => {
  it("parses MM:SS", () => {
    expect(timestampToSeconds("00:30")).toBe(30);
  });

  it("parses MM:SS with minutes", () => {
    expect(timestampToSeconds("02:05")).toBe(125);
  });

  it("parses HH:MM:SS", () => {
    expect(timestampToSeconds("01:02:03")).toBe(3723);
  });

  it("falls back to 0 for a single part", () => {
    expect(timestampToSeconds("7")).toBe(0);
  });

  it("falls back to 0 for an empty string", () => {
    expect(timestampToSeconds("")).toBe(0);
  });

  // Characterization test: this pins the function's CURRENT behavior for
  // non-numeric input (Number("aa") -> NaN, and NaN arithmetic stays NaN), so
  // a later refactor cannot change it silently. It asserts what the code does
  // today, not what it arguably should do.
  it("returns NaN for non-numeric parts (current behavior)", () => {
    expect(timestampToSeconds("aa:bb")).toBeNaN();
  });
});

describe("checkFfmpegAvailability", () => {
  // Assert on the CONTRACT (shape + never-throws), not on whether ffmpeg happens
  // to be installed: CI runners and this dev box may or may not have it, and
  // ffmpeg-static may not publish a binary for every platform. Do NOT strengthen
  // this into `expect(result.ffmpeg).toBe(true)` — that would be flaky by
  // construction, and this function runs at startup where a throw takes the
  // whole server down.
  it("reports a boolean for each binary and never throws", () => {
    const result = checkFfmpegAvailability();
    expect(typeof result.ffmpeg).toBe("boolean");
    expect(typeof result.ffprobe).toBe("boolean");
    expect(typeof result.ffmpegPath).toBe("string");
    expect(result.ffmpegPath.length).toBeGreaterThan(0);
  });
});

// This guard returns before extractFrame ever invokes ffmpeg, which is what
// makes it testable on a machine without the binary — and it is the branch that
// stops a hallucinated timestamp past the end of the video from spawning a
// process that can only fail. The output path is deliberately one that does not
// exist: if the guard ever stopped short-circuiting, the call would reach
// ffmpeg and the missing binary would surface as a different failure.
describe("extractFrame — beyond-duration guard", () => {
  it("refuses a timestamp past the end of the video without calling ffmpeg", async () => {
    const result = await extractFrame(
      "/nonexistent/video.mov",
      "00:10:00", // 600s
      "/nonexistent/out.jpg",
      120, // video is only 120s long
    );

    expect(result.success).toBe(false);
    expect(result.note).toContain("beyond video duration");
  });

  it("does not apply the guard when the duration is unknown (0)", async () => {
    // getVideoDuration returns 0 when ffprobe is missing or prints "N/A". That
    // means "unknown", not "zero-length", so extraction must still be attempted
    // rather than silently skipping every finding. Here it then fails on the
    // missing file/binary, which is the point: it got past the guard.
    const result = await extractFrame(
      "/nonexistent/video.mov",
      "00:10:00",
      "/nonexistent/out.jpg",
      0,
    );

    expect(result.success).toBe(false);
    expect(result.note).not.toContain("beyond video duration");
  });
});
