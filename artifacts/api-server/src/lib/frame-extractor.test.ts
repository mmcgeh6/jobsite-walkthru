import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
} from "vitest";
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
  MIN_WINDOW_SECONDS,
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

  // Characterization, and the reason extractFrame screens the raw string as
  // well as the parsed number. The sign only ever reaches the minutes
  // component, so a negative timestamp does not parse to the negative of the
  // time it looks like, and "-0:05" does not parse negative AT ALL: Number("-0")
  // is negative zero, times 60 is still zero, plus five is a perfectly ordinary
  // five seconds. Pinned rather than fixed, because every caller now refuses a
  // timestamp containing a minus before this result is used.
  it("mishandles signs, applying them to the minutes only (current behavior)", () => {
    expect(timestampToSeconds("-1:30")).toBe(-30);
    expect(timestampToSeconds("-0:05")).toBe(5);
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
  // The window used to be biased BACKWARDS, on the theory that narration lags
  // the visual, and this test asserted the lead was the larger share. Field
  // testing on Garrett's walkthrough (86bb0vkrm) overturned that: the long lead
  // returned a sharper picture of a DIFFERENT part of the room in two findings
  // of ten. So the guarantee inverted, and this test inverted with it rather
  // than being deleted, because the window's shape still needs a guard.
  //
  // What it defends now is the reach, in both directions: each end is pinned
  // at half a second. Do NOT read 0.5 as a measured threshold. The field test
  // showed that a 1.5s lead does harm; it did not establish the distance at
  // which harm begins, and the LEAD_SECONDS comment in frame-extractor.ts
  // says so in as many words. That comment is the authority on it.
  //
  // More footage has since arrived and been run, and it did NOT settle the
  // number. It found no blurred frames at all, which is evidence about this
  // pass's output rather than about how wide its window should be, and who
  // filmed those walkthroughs is not recorded, so it does not even close the
  // "other PMs" clause it was meant to. 0.5 remains a chosen value rather than
  // a measured one, and this test still guards the shape, not the threshold.
  //
  // Both ends are asserted rather than their difference, since asserting only
  // that the two are EQUAL would pass on a window ten seconds wide in each
  // direction.
  it("reaches no further than half a second on either side", () => {
    const { start, duration } = frameWindow(10, 60);
    const before = 10 - start;
    const after = start + duration - 10;
    expect(before).toBeCloseTo(0.5);
    expect(after).toBeCloseTo(0.5);
  });

  it("keeps the narrated timestamp inside the window", () => {
    for (const t of [0, 0.2, 1, 5, 59.9]) {
      const { start, duration } = frameWindow(t, 60);
      expect(start).toBeLessThanOrEqual(t);
      expect(start + duration).toBeGreaterThanOrEqual(t);
    }
  });

  it("never seeks before the start of the video", () => {
    // A finding at 0.2s would otherwise ask ffmpeg for -ss -0.3.
    expect(frameWindow(0.2, 60).start).toBe(0);
    expect(frameWindow(0, 60).start).toBe(0);
  });

  it("does not run past the end of a video of known duration", () => {
    const { start, duration } = frameWindow(59.9, 60);
    expect(start + duration).toBeLessThanOrEqual(60);
  });

  it("still yields a usable window for a timestamp on the final frame", () => {
    // Assert the clamped VALUE, not its sign. A bare `> 0` survives deleting
    // the far-end min (duration becomes 1.0 and the window runs to 60.5) and
    // survives deleting the one-frame floor too, so it names a guarantee it
    // does not hold. Same trap the floor test below carries a warning about.
    const { start, duration } = frameWindow(60, 60);
    expect(start).toBeCloseTo(59.5);
    expect(duration).toBeCloseTo(0.5);
    expect(start + duration).toBeLessThanOrEqual(60);
    // No floor assertion here on purpose. One used to sit on this line as a
    // literal `1 / 8`, and it was inert twice over: the natural duration is
    // 0.5 so the floor never binds at this input, and restating the rate is
    // the same drift MIN_WINDOW_SECONDS exists to stop. The toBeCloseTo above
    // already pins the value exactly. The floor has its own test below.
  });

  it("never asks for a window too short to contain a single frame", () => {
    // Asserting "> 0" is not enough and looked like it was: the lead makes the
    // window non-zero on its own, so that assertion passes even with the floor
    // deleted. Caught by mutation testing. What the floor really defends is a
    // SHORT VIDEO, where both ends clamp together: a 0.1s clip gives a 0.1s
    // window, and asking ffmpeg for -t 0.1 at 8fps can yield no frames at all,
    // which is a finding that silently loses its screenshot.
    //
    // BOTH CASES MUST SIT BELOW THE FLOOR or this reverts to the toothless
    // version. The floor moved when the sampling rate went from 4fps to 8fps,
    // from 0.25s down to 0.125s, and the old first case (a 0.2s clip) is above
    // the new floor and so no longer exercises it. It was replaced rather than
    // renumbered.
    //
    // The bar is IMPORTED, not restated. An earlier version wrote its own
    // `1 / 4` here, and when the rate changed the test kept asserting a floor
    // the code had stopped having: the fixtures cleared the stale number, so
    // it passed while measuring nothing. Deriving it means a future rate
    // change moves the bar and the fixtures with it, or fails loudly.
    expect(frameWindow(0.05, 0.1).duration).toBeGreaterThanOrEqual(
      MIN_WINDOW_SECONDS,
    );
    expect(frameWindow(0.02, 0.05).duration).toBeGreaterThanOrEqual(
      MIN_WINDOW_SECONDS,
    );
    // Both fixtures must genuinely be below the floor, or the two assertions
    // above pass on the natural duration and the floor could be deleted.
    expect(0.1).toBeLessThan(MIN_WINDOW_SECONDS);
    expect(0.05).toBeLessThan(MIN_WINDOW_SECONDS);
  });

  it("leaves the far end unclamped when the duration is unknown", () => {
    // 0 means "ffprobe could not tell us", not "the video is zero seconds
    // long". Clamping to it would collapse every window to the floor.
    const known = frameWindow(30, 100);
    const unknown = frameWindow(30, 0);
    expect(unknown.start).toBe(known.start);
    expect(unknown.duration).toBeCloseTo(1.0);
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

  // The Laplacian needs a 3x3 neighbourhood, so a frame smaller than that has
  // no interior pixels at all and the running mean divides by zero. Returning
  // NaN would be far worse than it sounds: NaN loses every comparison, so
  // `b.score > a.score` is false against it and the selection reduce silently
  // keeps the FIRST candidate while reporting a score of NaN. No error, no log,
  // just the wrong frame. Zero makes such a frame lose honestly instead.
  // The scorer downscales to 960 wide before measuring, which is a pure speed
  // choice (measured: 1.7x faster on a 4K frame, where the full decode is most
  // of the cost). Removing it changes no output, so no test can kill it, and
  // pretending otherwise would be theatre. What IS worth pinning is the risk it
  // carries: a downscale is itself a blur, so it could flatten the very
  // difference the metric exists to measure. These fixtures are wider than the
  // resize target, so they actually go through it.
  it("still separates sharp from blurred on a frame larger than the resize target", async () => {
    // PHOTO-LIKE, not the XOR pattern used above, and the difference is the
    // whole value of this test. The XOR fixture is maximum-entropy noise, which
    // survives aggressive downscaling far better than a real scene does:
    // measured at 1920x1080, sharp against blur(6), the XOR pattern separates
    // 692x at a 960 target and still 10.7x at 120, while photo-like content
    // separates 59.8x at 960 and collapses to 1.6x at 120. Using the XOR
    // fixture here overstated robustness by about 11x, and the resize target
    // could be cut to an eighth with every test still green.
    //
    // A job site wall is mostly smooth surfaces with a few hard edges, which is
    // what this builds: a low-frequency gradient plus a handful of lines.
    const w = 1920;
    const h = 1080;
    const px = Buffer.alloc(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const gradient = ((x * 255) / w + (y * 120) / h) / 2;
        // A few studs and a conduit run: hard edges on a soft background.
        const edge = x % 320 < 6 || y % 240 < 4 ? 90 : 0;
        px[y * w + x] = Math.min(255, Math.round(gradient + edge));
      }
    }
    const big = sharp(px, { raw: { width: w, height: h, channels: 1 } });
    await big.clone().jpeg({ quality: 95 }).toFile(file("big-sharp.jpg"));
    await big
      .clone()
      .blur(6)
      .jpeg({ quality: 95 })
      .toFile(file("big-blur.jpg"));

    const crisp = await sharpnessScore(file("big-sharp.jpg"));
    const blurred = await sharpnessScore(file("big-blur.jpg"));
    // The bar is the roughly 2x swing scene content alone produces across a
    // window. Anything near that and the metric cannot pick a frame. This is
    // what enforces the "do not push the target below 960" rule in the
    // scorer's own comment, which nothing enforced before.
    expect(crisp / blurred).toBeGreaterThan(5);
  });

  it("scores a frame too small to have a neighbourhood as zero, never NaN", async () => {
    await sharp(Buffer.alloc(2 * 2, 200), {
      raw: { width: 2, height: 2, channels: 1 },
    })
      .png()
      .toFile(file("tiny.png"));

    const score = await sharpnessScore(file("tiny.png"));
    expect(Number.isNaN(score)).toBe(false);
    expect(score).toBe(0);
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
    expect(result.note).toContain("not a valid time");
  });

  // Every one of these parses to a number that sails through a numeric-only
  // guard and lands on second 0 or thereabouts, so the finding would get a
  // confident screenshot of the start of the walkthrough instead of no
  // screenshot at all. That is strictly worse than a visible gap: the PM has no
  // signal that anything went wrong.
  //
  //   "7", "", "1:2:3:4"  -> 0, because the parser returns 0 for any string
  //                          that does not split into two or three parts
  //   "-1:30"             -> -30, sign applied to the minutes only
  //   "-0:05"             -> POSITIVE 5, because Number("-0") * 60 is -0
  it.each(["-1:30", "-0:05", "7", "", "1:2:3:4", "abc", "12:", ":30"])(
    "refuses the malformed timestamp %j rather than screenshotting the start",
    async (timestamp) => {
      const result = await extractFrame(
        "/nonexistent/video.mov",
        timestamp,
        "/nonexistent/out.jpg",
        120,
      );

      expect(result.success).toBe(false);
      expect(result.note).toContain("not a valid time");
      expect(result.candidates).toEqual([]);
    },
  );

  it("refuses an absurd timestamp even when the duration is unknown", async () => {
    // videoDuration 0 means ffprobe could not tell us, so the beyond-duration
    // guard below is skipped and nothing else bounds the magnitude: the pattern
    // constrains the SHAPE of a timestamp, and "999999999999999999999:00" is
    // perfectly well shaped. Without the ceiling this reaches ffmpeg's -ss.
    const result = await extractFrame(
      "/nonexistent/video.mov",
      "999999999999999999999:00",
      "/nonexistent/out.jpg",
      0,
    );

    expect(result.success).toBe(false);
    expect(result.note).toContain("not a valid time");
  });

  // The guard must not become so strict that it eats real timestamps. These are
  // the shapes the pipeline actually sees, including the fractional seconds the
  // end-to-end test below relies on and a walkthrough longer than 99 minutes.
  it.each(["00:30", "02:05", "01:02:03", "00:05.5", "120:30", "01:02:03.25"])(
    "accepts the well-formed timestamp %j",
    async (timestamp) => {
      const result = await extractFrame(
        "/nonexistent/video.mov",
        timestamp,
        "/nonexistent/out.jpg",
        0,
      );

      // It fails for want of a video, NOT for want of a valid timestamp.
      expect(result.note).not.toContain("not a valid time");
    },
  );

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
  // The path puts a FILE where a directory has to be, so creating the output
  // directory inside it fails with ENOTDIR. That is deterministic on every
  // platform and for every user, which a permission-based fixture is not: run
  // the suite as root and a chmod 0500 directory is still writable, so the test
  // would pass without ever reaching the branch it names.
  //
  // The path is <blocker>/sub/out.jpg rather than <blocker>/out.jpg on purpose,
  // and the difference is the whole test. With the shorter path, `dir` IS the
  // blocker file, existsSync(dir) returns true for a file, and the mkdirSync
  // branch is skipped entirely, so only mkdtemp threw and hoisting the mkdir
  // back out of the try would go unnoticed. The extra segment makes `dir` a
  // path that does not exist, so mkdirSync itself is what raises.
  it("resolves rather than rejecting when the output directory cannot be made", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "blocked-"));
    const blocker = path.join(dir, "i-am-a-file");
    fs.writeFileSync(blocker, "not a directory");

    try {
      const result = await extractFrame(
        "/nonexistent/video.mov",
        "00:00:10",
        path.join(blocker, "sub", "out.jpg"),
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

// Selection and cleanup with a fake candidate producer.
//
// This block exists because the end-to-end tests below are skipped wherever
// ffmpeg is absent, which includes CI, and the guarantees this card actually
// makes all live on THIS side of the split: pick the sharpest, delete the
// losers on every path, never destroy an existing screenshot. Leaving those
// unprotected in CI would mean a broken implementation could go green.
//
// The producer is faked; the JPEGs it writes are real, made with sharp and
// genuinely differing in blur, so the scoring exercised here is the production
// scoring rather than a stand-in for it.
describe("extractFrame - selection and cleanup, no ffmpeg needed", () => {
  let dir: string;
  let out: string;

  const WIDTH = 200;
  const HEIGHT = 150;

  function detailed(): ReturnType<typeof sharp> {
    const pixels = Buffer.alloc(WIDTH * HEIGHT);
    for (let y = 0; y < HEIGHT; y++) {
      for (let x = 0; x < WIDTH; x++) {
        pixels[y * WIDTH + x] = ((x * 7) ^ (y * 13)) & 0xff;
      }
    }
    return sharp(pixels, {
      raw: { width: WIDTH, height: HEIGHT, channels: 1 },
    });
  }

  // What the producer was ASKED for, captured so the window contract can be
  // asserted. Without this the fake ignored every argument except `dir`, and
  // three mutants lived through the entire suite: seeking at the raw narrated
  // timestamp (which leaves no window in front of the moment at all, so the
  // sharpest-of-several search degenerates to the single frame it replaced),
  // asking for a 999 second window, and passing the wrong video path.
  //
  // That parenthetical used to say "destroys the backwards bias". The window
  // is symmetric now, so the bias is gone but the mutant is not: seeking at
  // the narrated timestamp still throws away half the candidates.
  type Ask = {
    videoPath: string;
    dir: string;
    start: number;
    duration: number;
  };
  let lastAsk: Ask | null = null;

  // Writes `blurs.length` candidates; the one with blur 0 is the sharp one.
  // `order` controls the order they are WRITTEN, which must not be the order
  // they are scored in: the code sorts the listing, and nothing pinned that.
  const producerWriting =
    (blurs: number[], order: "forward" | "reverse" = "forward") =>
    async (args: Ask) => {
      lastAsk = args;
      const indexes = blurs.map((_, i) => i);
      for (const i of order === "reverse" ? indexes.reverse() : indexes) {
        const name = `cand_${String(i + 1).padStart(3, "0")}.jpg`;
        const img = blurs[i] === 0 ? detailed() : detailed().blur(blurs[i]);
        await img.jpeg({ quality: 95 }).toFile(path.join(args.dir, name));
      }
    };

  beforeEach(() => {
    lastAsk = null;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "select-"));
    out = path.join(dir, "frame_1.jpg");
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const candDirs = () =>
    fs.readdirSync(dir).filter((e) => e.startsWith(".cand-"));

  it("keeps the sharpest candidate and reports where it came from", async () => {
    // Third candidate is the sharp one, so "picked the first" and "picked the
    // last" both fail this.
    const result = await extractFrame(
      "video.mov",
      "00:10",
      out,
      120,
      producerWriting([8, 4, 0, 5]),
    );

    expect(result.success).toBe(true);
    expect(fs.existsSync(out)).toBe(true);
    expect(result.candidates).toHaveLength(4);

    const chosen = result.candidates.filter((c) => c.chosen);
    expect(chosen).toHaveLength(1);
    // Window for a finding at 10s is [9.5, 10.5] at 8fps, so index 2 is 9.75s.
    expect(chosen[0].seconds).toBeCloseTo(9.75);
    expect(chosen[0].score).toBe(
      Math.max(...result.candidates.map((c) => c.score)),
    );
  });

  // THE CARD'S HEADLINE GUARANTEE, and nothing asserted it until this test.
  // Every other assertion here is about the REPORTED candidate list, which is
  // self-referential: it proves the winner holds the highest of the scores we
  // ourselves reported. Renaming a DIFFERENT candidate onto frame_N.jpg while
  // still reporting the sharp one as chosen passed the entire suite, verified
  // by mutation. The client's PDF gets the file, not the metadata.
  it("puts the WINNER'S BYTES at the output path, not just its metadata", async () => {
    const result = await extractFrame(
      "video.mov",
      "00:10",
      out,
      120,
      producerWriting([8, 4, 0, 5]),
    );
    const chosen = result.candidates.find((c) => c.chosen);

    // The winner is MOVED, so re-scoring the delivered file reproduces its
    // score exactly. Any other candidate here differs by more than 5x, so a
    // near miss cannot pass either.
    expect(await sharpnessScore(out)).toBeCloseTo(chosen?.score ?? -1, 5);
  });

  // The window IS the design of this card, and the injected producer is the
  // only thing that can check it where there is no ffmpeg. Asserting the
  // reported candidate offsets does not cover this: those are recomputed from
  // windowStart independently of what the producer was actually told.
  it("asks the producer for a centred window at the right offset", async () => {
    await extractFrame("video.mov", "00:10", out, 120, producerWriting([0, 4]));

    expect(lastAsk).not.toBeNull();
    expect(lastAsk?.videoPath).toBe("video.mov");
    // 0.5s before the narrated 10s, 1.0s long. Seeking at 10.0 (the narrated
    // moment, with no window at all) and asking for a 999s window both fail
    // here. The name of this test used to say "backwards-biased"; the window
    // is centred now, and the asserted start moved with it.
    expect(lastAsk?.start).toBeCloseTo(9.5);
    expect(lastAsk?.duration).toBeCloseTo(1.0);
    // Candidates must never be written into the served directory itself.
    expect(lastAsk?.dir).not.toBe(dir);
    expect(path.basename(lastAsk?.dir ?? "")).toMatch(/^\.cand-/);
    expect(path.dirname(lastAsk?.dir ?? "")).toBe(dir);
  });

  it("is not affected by the order the producer writes candidates in", async () => {
    // cand_004 is written first and cand_001 last.
    const result = await extractFrame(
      "video.mov",
      "00:10",
      out,
      120,
      producerWriting([0, 6, 6, 6], "reverse"),
    );

    expect(result.candidates).toHaveLength(4);
    // cand_001 is the sharp one, so the winner sits at the window start.
    expect(result.candidates.find((c) => c.chosen)?.seconds).toBeCloseTo(9.5);
  });

  it("times each candidate by its filename index, not its position in the listing", async () => {
    // A GAP in the sequence is what separates the two approaches. Only cand_003
    // and cand_005 exist, so a position-based mapping calls them offsets 0 and
    // 1 (9.5s and 9.625s) while the filename says 2 and 4 (9.75s and 10.0s).
    //
    // The gap also stands in for something this filesystem will not reproduce:
    // readdir order is not guaranteed (ext4 htree returns hash order), so a
    // position-based mapping is correct here and wrong elsewhere. Reading the
    // index removes the dependency rather than testing around it.
    const result = await extractFrame(
      "video.mov",
      "00:10",
      out,
      120,
      async ({ dir: workDir }) => {
        await detailed()
          .blur(6)
          .jpeg()
          .toFile(path.join(workDir, "cand_003.jpg"));
        await detailed().jpeg().toFile(path.join(workDir, "cand_005.jpg"));
      },
    );

    expect(result.candidates.map((c) => Number(c.seconds.toFixed(2)))).toEqual([
      9.75, 10.0,
    ]);
    // cand_005 is the sharp one.
    expect(result.candidates.find((c) => c.chosen)?.seconds).toBeCloseTo(10.0);
  });

  it("returns candidates in window order whatever order they arrive in", async () => {
    // The returned type documents window order as a guarantee, and a future
    // gallery would inherit it. Sorting the filenames is only a proxy for it:
    // it leans on readdir returning something sensible and on the producer
    // zero-padding, neither of which this module controls once the producer is
    // injectable. Here the names sort the WRONG way on purpose (cand_10 sorts
    // before cand_9 as a string), so only sorting by the real offset passes.
    const result = await extractFrame(
      "video.mov",
      "00:10",
      out,
      120,
      async ({ dir: workDir }) => {
        await detailed().jpeg().toFile(path.join(workDir, "cand_10.jpg"));
        await detailed()
          .blur(4)
          .jpeg()
          .toFile(path.join(workDir, "cand_9.jpg"));
        await detailed()
          .blur(8)
          .jpeg()
          .toFile(path.join(workDir, "cand_1.jpg"));
      },
    );

    const offsets = result.candidates.map((c) => c.seconds);
    expect(offsets).toEqual([...offsets].sort((a, b) => a - b));
    // cand_1 -> 9.5, cand_9 -> 10.5, cand_10 -> 10.625
    expect(offsets.map((s) => Number(s.toFixed(2)))).toEqual([
      9.5, 10.5, 10.63,
    ]);
  });

  it("ignores a file in the candidate directory that is not a candidate", async () => {
    const result = await extractFrame(
      "video.mov",
      "00:10",
      out,
      120,
      async ({ dir: workDir }) => {
        await detailed().jpeg().toFile(path.join(workDir, "cand_001.jpg"));
        // Anything not matching the candidate pattern stays out of scoring,
        // which matters because this directory is a sibling of files that ARE
        // served under exactly the frame_N.jpg name written here.
        fs.writeFileSync(path.join(workDir, "notes.txt"), "not a frame");
        await detailed()
          .blur(9)
          .jpeg()
          .toFile(path.join(workDir, "frame_9.jpg"));
      },
    );

    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0].seconds).toBeCloseTo(9.5);
  });

  it("deletes every losing candidate on the success path", async () => {
    await extractFrame(
      "video.mov",
      "00:10",
      out,
      120,
      producerWriting([8, 0, 4]),
    );

    expect(candDirs()).toEqual([]);
    // Only the winner survives, under its real name.
    expect(fs.readdirSync(dir)).toEqual(["frame_1.jpg"]);
  });

  it("deletes the candidates when the producer throws", async () => {
    const result = await extractFrame(
      "video.mov",
      "00:10",
      out,
      120,
      async ({ dir: workDir }) => {
        // Write some candidates first, THEN fail. A producer that fails before
        // writing anything would not prove cleanup happens.
        await detailed().jpeg().toFile(path.join(workDir, "cand_001.jpg"));
        await detailed().jpeg().toFile(path.join(workDir, "cand_002.jpg"));
        throw new Error("ffmpeg died halfway");
      },
    );

    expect(result.success).toBe(false);
    expect(candDirs()).toEqual([]);
    expect(fs.existsSync(out)).toBe(false);
  });

  it("reports failure, and cleans up, when the producer writes nothing", async () => {
    const result = await extractFrame(
      "video.mov",
      "00:10",
      out,
      120,
      async () => {},
    );

    expect(result.success).toBe(false);
    expect(result.note).toContain("no frames");
    expect(candDirs()).toEqual([]);
  });

  it("skips a candidate it cannot decode rather than losing the window", async () => {
    const result = await extractFrame(
      "video.mov",
      "00:10",
      out,
      120,
      async ({ dir: workDir }) => {
        fs.writeFileSync(
          path.join(workDir, "cand_001.jpg"),
          "truncated garbage",
        );
        await detailed().jpeg().toFile(path.join(workDir, "cand_002.jpg"));
      },
    );

    // ffmpeg can leave the last file truncated when it is killed mid-write. One
    // bad candidate must cost one candidate, not the whole screenshot.
    expect(result.success).toBe(true);
    expect(result.candidates).toHaveLength(1);
    expect(fs.existsSync(out)).toBe(true);
    // AND the survivor keeps its own offset. cand_001 is the garbage one, so
    // the survivor is file index 1, at window start + one frame. Deriving the
    // offset from the position in the SCORED list instead of the file list is
    // identical in every other test, and wrong only here.
    expect(result.candidates[0].seconds).toBeCloseTo(9.625);
  });

  it("fails without destroying an existing screenshot", async () => {
    fs.writeFileSync(out, "an earlier, perfectly good screenshot");

    const result = await extractFrame(
      "video.mov",
      "00:10",
      out,
      120,
      async () => {
        throw new Error("ffmpeg died");
      },
    );

    expect(result.success).toBe(false);
    expect(fs.readFileSync(out, "utf8")).toBe(
      "an earlier, perfectly good screenshot",
    );
  });

  it("gives each concurrent extraction its own candidate directory", async () => {
    // Two findings of the same report extract into the SAME directory. If the
    // candidate directory were a fixed name rather than mkdtemp, the two runs
    // would write cand_001.jpg over each other and one would take the other's
    // frame or delete it mid-scoring.
    const outA = path.join(dir, "frame_1.jpg");
    const outB = path.join(dir, "frame_2.jpg");

    const [a, b] = await Promise.all([
      extractFrame("video.mov", "00:10", outA, 120, producerWriting([9, 0])),
      extractFrame("video.mov", "00:20", outB, 120, producerWriting([0, 9])),
    ]);

    expect(a.success).toBe(true);
    expect(b.success).toBe(true);
    expect(candDirs()).toEqual([]);
    expect(fs.readdirSync(dir).sort()).toEqual(["frame_1.jpg", "frame_2.jpg"]);
    // Each picked the sharp one from its OWN set, at its own offset.
    expect(a.candidates.find((c) => c.chosen)?.seconds).toBeCloseTo(9.625);
    expect(b.candidates.find((c) => c.chosen)?.seconds).toBeCloseTo(19.5);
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
    // narrated at 4.9s has a window of [4.4, 5.4], which straddles the
    // boundary: candidates AT OR BELOW 5.0 are blurred (boxblur's enable
    // range is inclusive) and candidates above are not.
    //
    // THE NARRATED TIMESTAMP HAS TO BE CHOSEN AGAINST THE WINDOW WIDTH, and
    // getting it wrong is silent. This fixture was written for a 1.5s lead,
    // where 5.5s gave [4.0, 6.0] and straddled. With a 0.5s lead the same
    // timestamp gives [5.0, 6.0], entirely on the sharp side, and the
    // assertion below becomes one no frame in the window can fail.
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
      // Must stay under this package's 20s hookTimeout. A larger budget here is
      // unreachable: vitest fails the hook first, and because execFileSync
      // blocks the worker thread vitest cannot interrupt it, so a wedged ffmpeg
      // surfaces as an opaque hook timeout instead of naming itself.
      { timeout: 15_000 },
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
    // Narrated at 4.9s -> window [4.4, 5.4] at 8fps, so candidates land on
    // 4.4, 4.525, 4.65, 4.775, 4.9, 5.025, 5.15, 5.275. Everything at or
    // below 5.0 is blurred (boxblur's enable range is inclusive), so five
    // are blurred and three are not.
    const result = await extractFrame(video, "00:04.9", out, 8);
    const chosen = result.candidates.find((c) => c.chosen);

    expect(result.success).toBe(true);
    expect(chosen).toBeDefined();
    // Prove the window actually straddles the boundary before asking which
    // side won, and prove it FROM THE PIXELS rather than from the offsets.
    //
    // The offset version of this guard did not work, and it is worth being
    // precise about why, because it looked airtight. It asserted that some
    // candidate was at or below 5.0 and some was above. Restore the old
    // "00:05.5" fixture, which is the exact drift the lead change caused and
    // the drift this guard was added to catch, and the window becomes
    // [5.0, 6.0]: the candidate sitting EXACTLY on 5.000 satisfies the
    // at-or-below clause on its own, so both clauses pass on a window with
    // one blurred frame in it. Measured: all 59 tests in this file stayed
    // green under that revert. A boundary is a measure-zero target and an
    // offset comparison will always find a way to land on it.
    //
    // The score spread cannot be satisfied that way, because it reads what
    // the frames actually contain. Measured on this fixture: 205x at the
    // correct 00:04.9 (five candidates near 3.3, three near 670) against
    // 1.07x at the drifted 00:05.5, where every candidate is sharp. 5x is the
    // same separation bar sharpnessScore is held to elsewhere in this file,
    // and it sits an order of magnitude clear of both measurements.
    const scores = result.candidates.map((c) => c.score);
    expect(Math.max(...scores) / Math.min(...scores)).toBeGreaterThan(5);
    expect(chosen?.seconds).toBeGreaterThan(5.0);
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
