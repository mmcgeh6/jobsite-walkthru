import { describe, it, expect } from "vitest";
import { timestampToSeconds } from "./frame-extractor";

// Only timestampToSeconds is exercised here. The module's other exports
// (getVideoDuration, extractFrame) shell out to ffmpeg/ffprobe, which do not
// exist in CI — importing the module is fine, calling those is not.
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
