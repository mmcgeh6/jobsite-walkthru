import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import sharp from "sharp";
import {
  timestampToSeconds,
  checkFfmpegAvailability,
  extractFrame,
  frameWindow,
  sharpnessScore,
} from "./frame-extractor";

// getVideoDuration and the ffmpeg half of extractFrame shell out to binaries
// that do not exist in CI or on the dev WSL box - importing the module is fine,
// calling those paths is not. What IS testable everywhere is now much more than
// it used to be: the window arithmetic is pure, and the sharpness metric runs
// on sharp, which is a real dependency and present wherever the tests are.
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
  // this into `expect(result.ffmpeg).toBe(true)` - that would be flaky by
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

describe("frameWindow", () => {
  // The window is biased BACKWARDS because narration lags the visual. If
  // somebody re-centres it, these two assertions are what should stop them:
  // the lead has to be the larger share, and the timestamp has to stay inside.
  it("takes more video before the timestamp than after", () => {
    const { start, seconds } = frameWindow(10, 60);
    const before = 10 - start;
    const after = start + seconds - 10;
    expect(before).toBeGreaterThan(after);
    expect(before).toBeCloseTo(1.5);
    expect(after).toBeCloseTo(0.5);
  });

  it("keeps the narrated timestamp inside the window", () => {
    for (const t of [0, 0.2, 1, 5, 59.9]) {
      const { start, seconds } = frameWindow(t, 60);
      expect(start).toBeLessThanOrEqual(t);
      expect(start + seconds).toBeGreaterThanOrEqual(t);
    }
  });

  it("never seeks before the start of the video", () => {
    // A finding at 0.2s would otherwise ask ffmpeg for -ss -1.3.
    expect(frameWindow(0.2, 60).start).toBe(0);
    expect(frameWindow(0, 60).start).toBe(0);
  });

  it("does not run past the end of a video of known duration", () => {
    const { start, seconds } = frameWindow(59.9, 60);
    expect(start + seconds).toBeLessThanOrEqual(60);
  });

  it("still yields a usable window for a timestamp on the final frame", () => {
    const { seconds } = frameWindow(60, 60);
    expect(seconds).toBeGreaterThan(0);
  });

  it("never asks for a window too short to contain a single frame", () => {
    // Asserting "> 0" is not enough and looked like it was: the 1.5s lead makes
    // the window non-zero on its own, so that assertion passes even with the
    // floor deleted. Caught by mutation testing. What the floor really defends
    // is a SHORT VIDEO, where both ends clamp together: a 0.2s clip gives a
    // 0.2s window, and asking ffmpeg for -t 0.2 at 4fps can yield no frames at
    // all, which is a finding that silently loses its screenshot.
    const oneFrame = 1 / 4;
    expect(frameWindow(0.1, 0.2).seconds).toBeGreaterThanOrEqual(oneFrame);
    expect(frameWindow(0.05, 0.1).seconds).toBeGreaterThanOrEqual(oneFrame);
  });

  it("leaves the far end unclamped when the duration is unknown", () => {
    // 0 means "ffprobe could not tell us", not "the video is zero seconds
    // long". Clamping to it would collapse every window to the floor.
    const known = frameWindow(30, 100);
    const unknown = frameWindow(30, 0);
    expect(unknown.start).toBe(known.start);
    expect(unknown.seconds).toBeCloseTo(2.0);
  });
});

// The metric is the whole risk of this card, so it is tested against images
// whose relative sharpness is known by construction rather than asserted about.
//
// These fixtures are built with sharp, which is a real dependency, so this
// suite runs in CI with no ffmpeg anywhere.
describe("sharpnessScore", () => {
  let dir: string;
  const file = (name: string) => path.join(dir, name);

  // One detailed source image, then progressively blurred copies of THE SAME
  // image. Holding content constant is the entire point: measured during design,
  // comparing two different frames confounds "is it blurrier" with "is this part
  // of the scene busier", and that confound is strong enough to invert a weaker
  // metric.
  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "sharpness-"));

    const width = 400;
    const height = 300;
    const pixels = Buffer.alloc(width * height);
    // A dense, non-repeating pattern: lots of edges at many orientations.
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const v = ((x * 7) ^ (y * 13)) & 0xff;
        pixels[y * width + x] = v;
      }
    }
    const base = sharp(pixels, { raw: { width, height, channels: 1 } });

    await base.clone().jpeg({ quality: 95 }).toFile(file("sharp.jpg"));
    await base
      .clone()
      .blur(2)
      .jpeg({ quality: 95 })
      .toFile(file("blur-mild.jpg"));
    await base
      .clone()
      .blur(6)
      .jpeg({ quality: 95 })
      .toFile(file("blur-heavy.jpg"));
    // A flat frame: no detail at all, which is what a badly exposed or
    // completely smeared frame approaches.
    await sharp(Buffer.alloc(width * height, 128), {
      raw: { width, height, channels: 1 },
    })
      .jpeg({ quality: 95 })
      .toFile(file("flat.jpg"));
  });

  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("scores a sharp frame above a blurred copy of the same frame", async () => {
    const crisp = await sharpnessScore(file("sharp.jpg"));
    const blurred = await sharpnessScore(file("blur-mild.jpg"));
    expect(crisp).toBeGreaterThan(blurred);
  });

  it("falls monotonically as blur increases", async () => {
    const crisp = await sharpnessScore(file("sharp.jpg"));
    const mild = await sharpnessScore(file("blur-mild.jpg"));
    const heavy = await sharpnessScore(file("blur-heavy.jpg"));
    expect(crisp).toBeGreaterThan(mild);
    expect(mild).toBeGreaterThan(heavy);
  });

  // The margin matters, not just the ordering. Measured during design, the
  // rejected file-size proxy separated sharp from motion-blurred by only 1.22x,
  // which loses to the 2x swing that scene content alone produces across a
  // window. If this metric's margin ever collapses to that range it stops being
  // able to pick a frame, so the size of the gap is asserted, not just its sign.
  it("separates sharp from blurred by a wide margin, not a hair", async () => {
    const crisp = await sharpnessScore(file("sharp.jpg"));
    const heavy = await sharpnessScore(file("blur-heavy.jpg"));
    expect(crisp / heavy).toBeGreaterThan(5);
  });

  it("gives a featureless frame a near-zero score", async () => {
    expect(await sharpnessScore(file("flat.jpg"))).toBeLessThan(1);
  });

  it("rejects a file that is not an image rather than scoring it", async () => {
    fs.writeFileSync(file("not-an-image.jpg"), "this is not a JPEG");
    await expect(sharpnessScore(file("not-an-image.jpg"))).rejects.toThrow();
  });
});

// These guards return before extractFrame invokes ffmpeg, which is what makes
// them testable on a machine without the binary.
describe("extractFrame - guards that never reach a binary", () => {
  it("refuses a timestamp past the end of the video without calling ffmpeg", async () => {
    const result = await extractFrame(
      "/nonexistent/video.mov",
      "00:10:00", // 600s
      "/nonexistent/out.jpg",
      120, // video is only 120s long
    );

    expect(result.success).toBe(false);
    expect(result.note).toContain("beyond video duration");
    expect(result.candidates).toEqual([]);
  });

  it("refuses a timestamp that is not a time", async () => {
    // timestampToSeconds returns NaN here, and NaN reached -ss as the literal
    // string "NaN" before this guard existed: a spawned process that could only
    // fail, once per malformed finding.
    const result = await extractFrame(
      "/nonexistent/video.mov",
      "aa:bb",
      "/nonexistent/out.jpg",
      120,
    );

    expect(result.success).toBe(false);
    expect(result.note).toContain("not a time");
  });

  it("does not apply the duration guard when the duration is unknown (0)", async () => {
    // getVideoDuration returns 0 when ffprobe is missing or prints "N/A". That
    // means "unknown", not "zero-length", so extraction must still be attempted
    // rather than silently skipping every finding.
    const result = await extractFrame(
      "/nonexistent/video.mov",
      "00:10:00",
      "/nonexistent/out.jpg",
      0,
    );

    expect(result.success).toBe(false);
    expect(result.note).not.toContain("beyond video duration");
  });

  // An unusable output path must degrade to one missing screenshot, never to a
  // rejected promise. report-pipeline.ts reads `result.success` and carries on;
  // a throw here would abort the whole report instead. This was a real
  // regression during implementation, when the mkdir ran before the try block.
  //
  // The path puts a FILE where a directory has to be, so creating the candidate
  // directory inside it fails with ENOTDIR. That is deterministic on every
  // platform and for every user, which a permission-based fixture is not: run
  // the suite as root and a chmod 0500 directory is still writable, so the test
  // would pass without ever reaching the branch it names.
  it("resolves rather than rejecting when the candidate directory cannot be made", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "blocked-"));
    const blocker = path.join(dir, "i-am-a-file");
    fs.writeFileSync(blocker, "not a directory");

    try {
      const result = await extractFrame(
        "/nonexistent/video.mov",
        "00:00:10",
        path.join(blocker, "out.jpg"),
        120,
      );

      expect(result.success).toBe(false);
      expect(result.candidates).toEqual([]);
      // The blocker is untouched: nothing tried to clear the way by deleting it.
      expect(fs.readFileSync(blocker, "utf8")).toBe("not a directory");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// The end-to-end path needs a real ffmpeg. It is skipped where there is none,
// which includes CI, so it is written to be worth running where a binary does
// exist rather than to pad the count. The clip is built here with known-blurred
// segments so "picked the sharpest" has a ground truth.
const ffmpegBin = (() => {
  const { ffmpeg, ffmpegPath } = checkFfmpegAvailability();
  return ffmpeg ? ffmpegPath : null;
})();

describe.skipIf(!ffmpegBin)("extractFrame - against a real ffmpeg", () => {
  let dir: string;
  let video: string;

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "extract-"));
    video = path.join(dir, "clip.mp4");
    // Seconds 3.0-5.0 are heavily blurred; the rest is sharp. A finding
    // narrated at 5.5s has a window of [4.0, 6.0], which straddles the
    // boundary: candidates before 5.0 are blurred and candidates after are not.
    execFileSync(
      ffmpegBin as string,
      [
        "-y",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=640x360:rate=30",
        "-t",
        "8",
        "-vf",
        "boxblur=luma_radius=8:luma_power=2:enable='between(t,3,5)'",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-pix_fmt",
        "yuv420p",
        video,
      ],
      { timeout: 120_000 },
    );
  });

  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("writes the winner to the requested path and scores several candidates", async () => {
    const out = path.join(dir, "frame_1.jpg");
    const result = await extractFrame(video, "00:05", out, 8);

    expect(result.success).toBe(true);
    expect(fs.existsSync(out)).toBe(true);
    expect(result.candidates.length).toBeGreaterThan(1);
    expect(result.candidates.filter((c) => c.chosen)).toHaveLength(1);
  });

  it("picks a frame from the sharp side of the window, not the blurred side", async () => {
    const out = path.join(dir, "frame_2.jpg");
    // Narrated at 5.5s -> window [4.0, 6.0]. Everything below 5.0 is blurred.
    const result = await extractFrame(video, "00:05.5", out, 8);
    const chosen = result.candidates.find((c) => c.chosen);

    expect(result.success).toBe(true);
    expect(chosen).toBeDefined();
    expect(chosen?.seconds).toBeGreaterThanOrEqual(5.0);
  });

  it("leaves no candidate files behind", async () => {
    const out = path.join(dir, "frame_3.jpg");
    await extractFrame(video, "00:05", out, 8);

    const leftovers = fs
      .readdirSync(dir)
      .filter((entry) => entry.startsWith(".cand-"));
    expect(leftovers).toEqual([]);
  });

  it("cleans up its candidates even when the video cannot be read", async () => {
    const out = path.join(dir, "frame_4.jpg");
    const result = await extractFrame(
      path.join(dir, "there-is-no-such-clip.mp4"),
      "00:05",
      out,
      8,
    );

    expect(result.success).toBe(false);
    const leftovers = fs
      .readdirSync(dir)
      .filter((entry) => entry.startsWith(".cand-"));
    expect(leftovers).toEqual([]);
  });

  // A failing extraction must not destroy a screenshot that is already there.
  // The single-frame version deleted the output on failure, because ffmpeg
  // wrote straight to it and could leave it truncated. Nothing partial can
  // reach it now, so that delete would only ever throw away a good file.
  it("does not delete an existing screenshot when extraction fails", async () => {
    const out = path.join(dir, "frame_5.jpg");
    fs.writeFileSync(out, "an earlier, perfectly good screenshot");

    const result = await extractFrame(
      path.join(dir, "there-is-no-such-clip.mp4"),
      "00:05",
      out,
      8,
    );

    expect(result.success).toBe(false);
    expect(fs.readFileSync(out, "utf8")).toBe(
      "an earlier, perfectly good screenshot",
    );
  });
});
