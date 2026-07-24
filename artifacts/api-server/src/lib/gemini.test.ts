import { describe, it, expect } from "vitest";
import { resolveVideoMimeType, toDisplayName } from "./gemini";

// resolveVideoMimeType and toDisplayName are the pure seams in gemini.ts. The
// rest of the module (analyzeVideo) uploads to the Gemini Files API and polls
// for minutes, so it is deliberately not exercised here — see plans/004.
describe("resolveVideoMimeType", () => {
  it("passes video/mp4 through unchanged (the common case)", () => {
    expect(resolveVideoMimeType("video/mp4")).toBe("video/mp4");
  });

  it("maps the browser's video/quicktime to Gemini's video/mov (the iPhone case this fixes)", () => {
    expect(resolveVideoMimeType("video/quicktime")).toBe("video/mov");
  });

  it("passes video/mov through — it is already Gemini's documented spelling", () => {
    expect(resolveVideoMimeType("video/mov")).toBe("video/mov");
  });

  it("keeps video/webm (Android/Chrome capture)", () => {
    expect(resolveVideoMimeType("video/webm")).toBe("video/webm");
  });

  it("strips a codec parameter suffix before matching (video/webm; codecs=vp9)", () => {
    expect(resolveVideoMimeType("video/webm; codecs=vp9")).toBe("video/webm");
  });

  it("strips a parameter suffix and still resolves the alias (video/quicktime; ...)", () => {
    expect(resolveVideoMimeType("video/quicktime; charset=binary")).toBe("video/mov");
  });

  it("falls back to video/mp4 for an unrecognized type without throwing", () => {
    expect(resolveVideoMimeType("application/octet-stream")).toBe("video/mp4");
  });

  it("falls back to video/mp4 for an empty string without throwing", () => {
    expect(resolveVideoMimeType("")).toBe("video/mp4");
  });
});

describe("toDisplayName", () => {
  it("passes a normal filename through unchanged", () => {
    expect(toDisplayName("walkthrough.mov")).toBe("walkthrough.mov");
  });

  it("substitutes a default for an empty name", () => {
    expect(toDisplayName("")).toBe("walkthrough-video");
  });

  it("clamps an overlong browser-supplied name to 255 chars", () => {
    const long = "a".repeat(400) + ".mov";
    expect(toDisplayName(long)).toHaveLength(255);
  });
});
