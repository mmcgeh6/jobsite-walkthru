import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";

/**
 * WHAT FFMPEG IS ACTUALLY ASKED FOR, which the injected-producer tests next
 * door cannot see and which review named as the hollow row of the first plan.
 *
 * `frame-strip.test.ts` drives `extractStrip` through an injected producer. That
 * proves the orchestration around ffmpeg and proves nothing about ffmpeg: delete
 * the whole argument list, leave the seam callable, and every test in that file
 * stays green while the feature produces no frames at all. This repo has already
 * shipped that exact shape once, which is why `frame-extractor-args.test.ts`
 * exists, and this is its sibling.
 *
 * Three things here are load-bearing and each is invisible in the other file:
 *
 *  - The filter graph emits BOTH sizes from ONE decode. Dropping the split
 *    halves the output and the pairing logic silently yields zero frames.
 *  - BOTH EDGES are bounded by the source, so a low-resolution walkthrough is
 *    not upscaled into a thumbnail bigger than its own frame. It used to be the
 *    height alone, which bounded only one axis and capped the longer edge only
 *    for portrait footage.
 *  - `-ss` is formatted with toFixed, never String(). String() emits
 *    exponential notation for a small enough number and ffmpeg then seeks
 *    somewhere else entirely, which is a confident picture of the wrong moment.
 */

const execFileMock = vi.hoisted(() => vi.fn());

vi.mock("child_process", () => ({
  execFile: Object.assign(execFileMock, {
    [Symbol.for("nodejs.util.promisify.custom")]: (
      ...args: unknown[]
    ): Promise<{ stdout: string; stderr: string }> => {
      execFileMock(...args);
      return Promise.resolve({ stdout: "", stderr: "" });
    },
  }),
  // Called at module load by frame-extractor's ffmpeg preflight, which this
  // module imports its constants from. Throwing marks the binary not runnable,
  // which is the normal path on a machine without ffmpeg.
  execFileSync: vi.fn(() => {
    throw new Error("not runnable in tests");
  }),
}));

vi.mock("./logger", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const {
  ffmpegStripProducer,
  STRIP_FPS,
  STRIP_THUMB_MAX_EDGE,
  extractStrip,
  STRIP_LEAD_SECONDS,
} = await import("./frame-strip");

let tmp: string;
beforeEach(() => {
  execFileMock.mockClear();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "strip-args-"));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** The argument array of the one call the producer made. */
function argv(): string[] {
  expect(execFileMock).toHaveBeenCalledTimes(1);
  return execFileMock.mock.calls[0][1] as string[];
}

/** The value following a flag, which is how ffmpeg's argv is structured. */
function after(flag: string, from: string[] = argv()): string {
  const at = from.indexOf(flag);
  expect(at).toBeGreaterThanOrEqual(0);
  return from[at + 1];
}

describe("the strip's ffmpeg invocation", () => {
  it("is ONE process for both sizes", async () => {
    await ffmpegStripProducer({
      videoPath: "/v.mp4",
      dir: tmp,
      start: 10,
      duration: 10,
    });
    expect(execFileMock).toHaveBeenCalledTimes(1);
  });

  // Two outputs, so the window is decoded once. Asserted by counting -map,
  // because an invocation that writes only the full size still produces files
  // and still passes every orchestration test next door.
  it("maps two outputs from one input", async () => {
    await ffmpegStripProducer({
      videoPath: "/v.mp4",
      dir: tmp,
      start: 10,
      duration: 10,
    });
    const args = argv();
    expect(args.filter((a) => a === "-map")).toHaveLength(2);
    expect(args.filter((a) => a === "-i")).toHaveLength(1);
    expect(args).toContain(path.join(tmp, "strip_%03d.jpg"));
    expect(args).toContain(path.join(tmp, "thumb_%03d.jpg"));
  });

  it("splits one decoded stream rather than decoding twice", async () => {
    await ffmpegStripProducer({
      videoPath: "/v.mp4",
      dir: tmp,
      start: 10,
      duration: 10,
    });
    const graph = after("-filter_complex");
    expect(graph).toContain("split=2");
    expect(graph).toContain(`fps=${STRIP_FPS}`);
  });

  // WHICH BRANCH GETS SCALED, which is not the same claim as "there are two
  // branches". Transposing the split's outputs to `split=2[thumb][small]`
  // leaves both labels present, leaves every count assertion above green, and
  // writes FULL RESOLUTION frames into thumb_%03d.jpg: the exact per-strip cost
  // this cap exists to avoid, inverted. Measured green against every other
  // assertion in this file before this test existed.
  it("scales the [small] branch into [thumb], leaving [full] untouched", async () => {
    await ffmpegStripProducer({
      videoPath: "/v.mp4",
      dir: tmp,
      start: 10,
      duration: 10,
    });
    const graph = after("-filter_complex");
    expect(graph).toContain("split=2[full][small]");
    // The scale chain must START at [small] and END at [thumb].
    expect(graph).toMatch(/\[small\]scale=[^;]*\[thumb\]/);
    expect(graph).not.toMatch(/\[full\]scale=/);
  });

  // THE SCALE EXPRESSION IS ASSERTED AS ONE ORDERED STRING, and the reason is
  // measured rather than stylistic. An earlier version of this file asserted
  // the same tokens as a BAG OF SUBSTRINGS, `toContain(min(cap,iw))` next to
  // `toContain(min(cap,ih))`, and two separate reviewers found the same two
  // mutations surviving it:
  //
  //   - TRANSPOSING THE BOX to `scale='min(cap,ih)':'min(cap,iw)'` left every
  //     assertion here green AND the manual ffmpeg gate at 15/15 exit 0. It is
  //     not cosmetic: `decrease` fits the frame into the box AS GIVEN, so a
  //     256x144 source came out 144x82, destroying the never-upscale property
  //     the whole storage argument rests on.
  //   - DELETING THE SINGLE QUOTES around each `min()` also left everything
  //     green, and real ffmpeg then refuses the graph outright, because the
  //     comma inside `min(400,iw)` is a filterchain separator once unquoted.
  //     Zero frames written, every automated check calling it a pass.
  //
  // Neither is reachable from an unordered set of tokens, and both are one
  // ordered comparison away. So this asserts the fragment the producer builds,
  // character for character, and the looser checks that follow exist only to
  // name WHICH property each spelling would break.
  it("builds the scale expression exactly, in order and quoted", async () => {
    await ffmpegStripProducer({
      videoPath: "/v.mp4",
      dir: tmp,
      start: 10,
      duration: 10,
    });
    expect(after("-filter_complex")).toContain(
      `scale='min(${STRIP_THUMB_MAX_EDGE},iw)':'min(${STRIP_THUMB_MAX_EDGE},ih)'` +
        `:force_original_aspect_ratio=decrease:force_divisible_by=2`,
    );
  });

  // A bare cap would UPSCALE a walkthrough filmed shorter than it, producing a
  // thumbnail larger than the frame it is a thumbnail of. `decrease` alone does
  // NOT stop that: it fits the frame into the box given and will enlarge to
  // reach it. Shrinking the box to the source on BOTH axes is what stops it,
  // and it is two tokens that are trivially lost in an edit.
  it("caps the thumbnail at the source size rather than forcing one", async () => {
    await ffmpegStripProducer({
      videoPath: "/v.mp4",
      dir: tmp,
      start: 10,
      duration: 10,
    });
    const graph = after("-filter_complex");
    expect(graph).toContain(`'min(${STRIP_THUMB_MAX_EDGE},iw)'`);
    expect(graph).toContain(`'min(${STRIP_THUMB_MAX_EDGE},ih)'`);
    // Anchored with a lookahead rather than a consumed character class: the
    // earlier `[^0-9]` form cannot match a bare cap at the END of the graph
    // string, which is exactly where it would sit.
    expect(graph).not.toMatch(
      new RegExp(
        `scale=${STRIP_THUMB_MAX_EDGE}:${STRIP_THUMB_MAX_EDGE}(?!['0-9])`,
      ),
    );
  });

  // THE ORIENTATION BUG THIS REPLACED. Capping one named axis is a cap on the
  // LONGER edge only while the footage is the orientation somebody had in mind.
  // `frame-strip.ts` records the measurement: on the client's landscape
  // walkthrough, capping the height cost 820KB per strip against 324KB for the
  // same frames capped by edge, and 820 is above the number the cap was lowered
  // to escape in the first place.
  //
  // The ordered assertion above already kills the revert. This one names the
  // property, so a reader who breaks it is told WHAT they broke rather than
  // being shown two strings that differ. An earlier comment here claimed to be
  // "the only assertion that kills it", which was false when written.
  it("caps the longer edge, whichever edge that is", async () => {
    await ffmpegStripProducer({
      videoPath: "/v.mp4",
      dir: tmp,
      start: 10,
      duration: 10,
    });
    const graph = after("-filter_complex");
    // Fitting INTO a box is what makes the bound apply to both edges. Without
    // it the two `min()` calls are a forced resize that ignores aspect ratio.
    expect(graph).toContain("force_original_aspect_ratio=decrease");
    // `-2` derives one axis from the other, which is the shape being refused.
    // Written against the VALUE rather than one unquoted spelling: the earlier
    // `not.toContain(":-2")` form was measured green against `:'-2'`, which is
    // the quoting convention every other term in this graph already uses.
    const scale = graph.match(/scale=[^;]*/)?.[0] ?? "";
    expect(scale, "no scale filter in the graph").not.toBe("");
    expect(scale).not.toMatch(/(^scale=|:)'?-2'?(:|\[|$)/);
  });

  it("keeps both edges even", async () => {
    await ffmpegStripProducer({
      videoPath: "/v.mp4",
      dir: tmp,
      start: 10,
      duration: 10,
    });
    expect(after("-filter_complex")).toContain("force_divisible_by=2");
  });

  // -ss BEFORE -i is a seek; after -i it decodes from zero, which on a long
  // walkthrough is the difference between a fifth of a second and a minute.
  it("seeks rather than decoding from the beginning", async () => {
    await ffmpegStripProducer({
      videoPath: "/v.mp4",
      dir: tmp,
      start: 10,
      duration: 10,
    });
    const args = argv();
    expect(args.indexOf("-ss")).toBeLessThan(args.indexOf("-i"));
  });

  // The case String() actually breaks on. A start of 1e-7 formats as "1e-7",
  // which ffmpeg either refuses (costing the strip) or reads as 1, seeking ten
  // million times too far.
  it("formats a very small start as a decimal, never exponentially", async () => {
    await ffmpegStripProducer({
      videoPath: "/v.mp4",
      dir: tmp,
      start: 1e-7,
      duration: 10,
    });
    const ss = after("-ss");
    expect(ss).not.toMatch(/e/i);
    expect(ss).toBe("0.000");
  });

  // THE SCOPE OF -t, not its value. This is the assertion that was missing, and
  // the bug it lets through is the worst one in the feature: after `-i`, `-t` is
  // an OUTPUT option and bounds only the output that follows it, so the
  // thumbnail branch runs to end of video. Measured on a 2 minute clip with a 10
  // second window: 90 thumbnails instead of 10, 2.9MB instead of 588KB. The
  // previous version of this test asserted `after("-t") === "7.500"`, which is
  // true in both arrangements.
  it("bounds the DEMUXER with -t, so every output is windowed", async () => {
    await ffmpegStripProducer({
      videoPath: "/v.mp4",
      dir: tmp,
      start: 10,
      duration: 7.5,
    });
    const args = argv();
    expect(after("-t")).toBe("7.500");
    expect(args.indexOf("-t")).toBeLessThan(args.indexOf("-i"));
    // Exactly one, so a future edit cannot half-apply it by adding a per-output
    // copy for some outputs and not others.
    expect(args.filter((a) => a === "-t")).toHaveLength(1);
  });

  // WHICH FILTER LABEL FEEDS WHICH FILENAME. Swapping the two labels stores the
  // rail-sized branch in the column the schema calls "full resolution, for the
  // swap" and the full frames in the one whose whole justification is that it
  // costs the same whatever the source. Counting `-map` flags cannot see it, and
  // that is what the earlier version of this file did.
  it("maps [full] to the full frame and [thumb] to the thumbnail", async () => {
    await ffmpegStripProducer({
      videoPath: "/v.mp4",
      dir: tmp,
      start: 10,
      duration: 10,
    });
    const args = argv();
    const fullOut = args.indexOf(path.join(tmp, "strip_%03d.jpg"));
    const thumbOut = args.indexOf(path.join(tmp, "thumb_%03d.jpg"));
    expect(fullOut).toBeGreaterThan(-1);
    expect(thumbOut).toBeGreaterThan(-1);
    // The label is the argument after the `-map` that precedes its filename.
    const labelFor = (outAt: number): string => {
      for (let i = outAt - 1; i >= 0; i--) {
        if (args[i] === "-map") return args[i + 1];
      }
      return "(none)";
    };
    expect(labelFor(fullOut)).toBe("[full]");
    expect(labelFor(thumbOut)).toBe("[thumb]");
  });

  // The quality flag is what makes the module's size claims true, and it is one
  // token per output. `-y` missing makes ffmpeg block on a prompt when the
  // directory was reused, which on a retry is a wedged child rather than a
  // failure.
  it("asks for the quality both outputs are sized against, and overwrites", async () => {
    await ffmpegStripProducer({
      videoPath: "/v.mp4",
      dir: tmp,
      start: 10,
      duration: 10,
    });
    const args = argv();
    const qs = args.reduce<string[]>(
      (acc, a, i) => (a === "-q:v" ? [...acc, args[i + 1]] : acc),
      [],
    );
    expect(qs).toEqual(["2", "2"]);
    expect(args).toContain("-y");
  });

  it("keeps ffmpeg's banner out of the captured stderr", async () => {
    await ffmpegStripProducer({
      videoPath: "/v.mp4",
      dir: tmp,
      start: 10,
      duration: 10,
    });
    expect(after("-loglevel")).toBe("error");
  });

  // A wedged child must be killed rather than held. Without a timeout the
  // per-finding cost is unbounded, and the job runner's concurrency is one.
  it("passes a timeout and a bounded buffer", async () => {
    await ffmpegStripProducer({
      videoPath: "/v.mp4",
      dir: tmp,
      start: 10,
      duration: 10,
    });
    const opts = execFileMock.mock.calls[0][2] as Record<string, number>;
    expect(opts.timeout).toBeGreaterThan(0);
    expect(opts.maxBuffer).toBeGreaterThan(0);
  });

  // The real producer reached through the real entry point, so the window the
  // orchestration computed is the window ffmpeg is asked for. Without this the
  // two halves could agree with each other and disagree with reality.
  it("is reached with the window extractStrip computed", async () => {
    await extractStrip("/v.mp4", "0:30", path.join(tmp, "strip_1"), 120);
    expect(after("-ss")).toBe((30 - STRIP_LEAD_SECONDS).toFixed(3));
  });
});
