import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import {
  STRIP_FPS,
  STRIP_LEAD_SECONDS,
  STRIP_TRAIL_SECONDS,
  STRIP_THUMB_HEIGHT,
  STRIP_FILENAME,
  STRIP_THUMB_FILENAME,
  STRIP_DIR_NAME,
  stripWindow,
  stripDirName,
  offsetMsFor,
  pairFrames,
  extractStrip,
  type StripProducer,
} from "./frame-strip";

vi.mock("./logger", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "strip-test-"));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** Write the pair ffmpeg would write for one frame. */
function writePair(dir: string, n: number): void {
  const pad = String(n).padStart(3, "0");
  fs.writeFileSync(path.join(dir, `strip_${pad}.jpg`), "full");
  fs.writeFileSync(path.join(dir, `thumb_${pad}.jpg`), "thumb");
}

/** A producer that writes `indices` as complete pairs. */
function producerWriting(indices: number[]): StripProducer {
  return async ({ dir }) => {
    for (const n of indices) writePair(dir, n);
  };
}

describe("the strip window", () => {
  it("spans the lead and the trail around the timestamp", () => {
    expect(stripWindow(30, 120)).toEqual({
      start: 30 - STRIP_LEAD_SECONDS,
      duration: STRIP_LEAD_SECONDS + STRIP_TRAIL_SECONDS,
    });
  });

  // The lead is what a PM most often needs, because a walkthrough narrates
  // AFTER pointing the camera. Clamping at zero rather than going negative is
  // what keeps ffmpeg's -ss a real seek instead of an argument it refuses.
  it("clamps the start at the beginning of the video", () => {
    const w = stripWindow(1, 120);
    expect(w.start).toBe(0);
    expect(w.duration).toBe(1 + STRIP_TRAIL_SECONDS);
  });

  it("clamps the end at the duration of the video", () => {
    const w = stripWindow(118, 120);
    expect(w.start).toBe(118 - STRIP_LEAD_SECONDS);
    expect(w.duration).toBe(120 - (118 - STRIP_LEAD_SECONDS));
  });

  // An unknown duration is ffprobe missing or printing N/A. Inventing a limit
  // from a number that means "no idea" is worse than letting ffmpeg stop at
  // EOF, which is the posture frame-extractor.ts already takes.
  it("leaves the far end unclamped when the duration is unknown", () => {
    expect(stripWindow(30, 0).duration).toBe(
      STRIP_LEAD_SECONDS + STRIP_TRAIL_SECONDS,
    );
  });

  // A window shorter than one frame interval yields NOTHING, and the case is
  // reachable inside the caller's own guards: a very short clip with a finding
  // near its start clamps both ends together. Seeded so the floor actually
  // binds, because against an ordinary window the assertion passes with the
  // floor deleted.
  it("never asks for a window too short to yield a frame", () => {
    const unclamped = 0.2 - Math.max(0, 0.1 - STRIP_LEAD_SECONDS);
    expect(unclamped).toBeLessThan(1 / STRIP_FPS);
    expect(stripWindow(0.1, 0.2).duration).toBe(1 / STRIP_FPS);
  });

  // The two windows must not converge. If someone parameterises frame-extractor
  // and points both at it, this is the assertion that goes red: a strip as wide
  // as the sharpness window offers a strip of pictures of the same instant,
  // which
  // is the whole defect this feature exists to fix.
  it("is far wider than the one second the sharpness pass uses", () => {
    expect(STRIP_LEAD_SECONDS + STRIP_TRAIL_SECONDS).toBeGreaterThanOrEqual(6);
  });
});

describe("offsets", () => {
  // 1-based, matching ffmpeg's %03d, so frame 1 IS the seek point.
  it("puts the first frame at the start of the window", () => {
    expect(offsetMsFor(10, 1)).toBe(10_000);
  });

  it("advances by one over the rate per frame", () => {
    expect(offsetMsFor(10, 3, 2)).toBe(11_000);
    expect(offsetMsFor(10, 3, 1)).toBe(12_000);
  });

  // Integers, so two machines that both computed correctly agree. 1/3 of a
  // second is the case a float would render differently.
  it("is an integer even when the rate does not divide evenly", () => {
    expect(Number.isInteger(offsetMsFor(0, 2, 3))).toBe(true);
    expect(offsetMsFor(0, 2, 3)).toBe(333);
  });
});

describe("naming", () => {
  it("names a directory after the finding's own frame number", () => {
    expect(stripDirName(7)).toBe("strip_7");
  });

  // The prefix is deliberately NOT `cand_`, which frame-extractor.ts already
  // uses for the transient losers inside its working directory. Two meanings on
  // one prefix in one tree is how a sweep written for one starts matching the
  // other.
  it("does not collide with the transient candidate vocabulary", () => {
    expect(stripDirName(1).startsWith("cand_")).toBe(false);
    expect(STRIP_DIR_NAME.test("cand_1")).toBe(false);
    expect(STRIP_DIR_NAME.test(".cand-abc123")).toBe(false);
    expect(STRIP_DIR_NAME.test("strip_1")).toBe(true);
  });

  it("matches only its own two file shapes", () => {
    expect(STRIP_FILENAME.test("strip_003.jpg")).toBe(true);
    expect(STRIP_FILENAME.test("thumb_003.jpg")).toBe(false);
    expect(STRIP_THUMB_FILENAME.test("thumb_003.jpg")).toBe(true);
    expect(STRIP_THUMB_FILENAME.test("frame_3.jpg")).toBe(false);
    expect(STRIP_FILENAME.test("strip_3.jpg.exe")).toBe(false);
  });
});

describe("extractStrip", () => {
  it("returns a frame per complete pair, in window order", async () => {
    const dir = path.join(tmp, "strip_1");
    const out = await extractStrip(
      "/video.mp4",
      "0:30",
      dir,
      120,
      producerWriting([3, 1, 2]),
    );
    expect(out.success).toBe(true);
    expect(out.frames.map((f) => f.frameIndex)).toEqual([1, 2, 3]);
    expect(out.frames[0].offsetMs).toBe((30 - STRIP_LEAD_SECONDS) * 1000);
    expect(out.frames[2].offsetMs).toBe(
      (30 - STRIP_LEAD_SECONDS) * 1000 + 2000,
    );
  });

  // ORDER IS REAL WORK, and this is the only place it can be proved. readdirSync
  // returns sorted names on the filesystems these tests run on, so writing files
  // out of order and asserting they come back ordered passes with the sort
  // deleted. Measured: that mutation survived until pairFrames was extracted.
  it("orders by index whatever order the listing arrives in", () => {
    const frames = pairFrames(
      [
        "thumb_003.jpg",
        "strip_003.jpg",
        "strip_001.jpg",
        "thumb_001.jpg",
        "strip_002.jpg",
        "thumb_002.jpg",
      ],
      "/d",
      10,
    );
    expect(frames.map((f) => f.frameIndex)).toEqual([1, 2, 3]);
  });

  // THE INDEX COMES FROM THE FILENAME, not from the position in the listing.
  // Seeded with a gap, which is what a killed ffmpeg leaves: a position-based
  // implementation reports frame 3 as if it were frame 2 and every offset after
  // the gap is wrong by a second. Card 86bbdygbk is the same defect in the
  // sharpness pass.
  it("reads each offset from the filename, so a gap shifts nothing", async () => {
    const dir = path.join(tmp, "strip_1");
    const out = await extractStrip(
      "/video.mp4",
      "0:30",
      dir,
      120,
      producerWriting([1, 2, 5]),
    );
    expect(out.frames.map((f) => f.frameIndex)).toEqual([1, 2, 5]);
    const base = (30 - STRIP_LEAD_SECONDS) * 1000;
    expect(out.frames.map((f) => f.offsetMs)).toEqual([
      base,
      base + 1000,
      base + 4000,
    ]);
  });

  // A row written for an unpaired frame points the strip at a file that is not
  // there. ffmpeg writes the two outputs independently, so a kill between them
  // is the live case.
  it("drops a frame whose thumbnail never arrived", async () => {
    const dir = path.join(tmp, "strip_1");
    const out = await extractStrip("/video.mp4", "0:30", dir, 120, async () => {
      fs.mkdirSync(dir, { recursive: true });
      writePair(dir, 1);
      fs.writeFileSync(path.join(dir, "strip_002.jpg"), "full only");
    });
    expect(out.success).toBe(true);
    expect(out.frames.map((f) => f.frameIndex)).toEqual([1]);
  });

  it("drops a thumbnail whose full frame never arrived", async () => {
    const dir = path.join(tmp, "strip_1");
    const out = await extractStrip("/video.mp4", "0:30", dir, 120, async () => {
      fs.mkdirSync(dir, { recursive: true });
      writePair(dir, 1);
      fs.writeFileSync(path.join(dir, "thumb_002.jpg"), "thumb only");
    });
    expect(out.frames.map((f) => f.frameIndex)).toEqual([1]);
  });

  it("ignores a file that is neither", async () => {
    const dir = path.join(tmp, "strip_1");
    const out = await extractStrip("/video.mp4", "0:30", dir, 120, async () => {
      fs.mkdirSync(dir, { recursive: true });
      writePair(dir, 1);
      fs.writeFileSync(path.join(dir, "frame_1.jpg"), "not ours");
      fs.writeFileSync(path.join(dir, "notes.txt"), "not ours");
    });
    expect(out.frames).toHaveLength(1);
  });

  describe("refusals", () => {
    // Each of these is a timestamp the model can produce, and each ends in the
    // same place if it is not refused: a confident picture of the wrong moment.
    const bad = [
      ["not a time at all", "banana"],
      ["a bare number, which parses to second zero", "7"],
      ["an empty string", ""],
      ["four components", "1:2:3:4"],
      ["negative minutes", "-1:30"],
      ["negative seconds via minus zero", "-0:05"],
      ["past any plausible video", "999999:00"],
    ] as const;

    for (const [why, ts] of bad) {
      it(`refuses ${why}, and spawns nothing`, async () => {
        const produce = vi.fn();
        const dir = path.join(tmp, "strip_1");
        const out = await extractStrip("/video.mp4", ts, dir, 120, produce);
        expect(out.success).toBe(false);
        expect(out.frames).toEqual([]);
        expect(produce).not.toHaveBeenCalled();
        // And nothing was left behind for the sweep to find.
        expect(fs.existsSync(dir)).toBe(false);
      });
    }

    it("refuses a timestamp beyond the video's duration", async () => {
      const produce = vi.fn();
      const out = await extractStrip(
        "/video.mp4",
        "5:00",
        path.join(tmp, "strip_1"),
        120,
        produce,
      );
      expect(out.success).toBe(false);
      expect(produce).not.toHaveBeenCalled();
    });

    // The positive control for the block above. Without it every refusal test
    // would still pass against a function that refused everything.
    it("accepts a well formed timestamp", async () => {
      const produce = vi.fn(producerWriting([1]));
      const out = await extractStrip(
        "/video.mp4",
        "0:30",
        path.join(tmp, "strip_1"),
        120,
        produce,
      );
      expect(out.success).toBe(true);
      expect(produce).toHaveBeenCalledTimes(1);
    });
  });

  describe("never leaves an unreachable directory behind", () => {
    it("removes the directory when the producer throws", async () => {
      const dir = path.join(tmp, "strip_1");
      const out = await extractStrip(
        "/video.mp4",
        "0:30",
        dir,
        120,
        async () => {
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(path.join(dir, "strip_001.jpg"), "partial");
          throw new Error("ffmpeg died");
        },
      );
      expect(out.success).toBe(false);
      expect(fs.existsSync(dir)).toBe(false);
    });

    it("removes the directory when nothing usable was produced", async () => {
      const dir = path.join(tmp, "strip_1");
      const out = await extractStrip(
        "/video.mp4",
        "0:30",
        dir,
        120,
        async () => {
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(path.join(dir, "strip_001.jpg"), "no thumb");
        },
      );
      expect(out.success).toBe(false);
      expect(fs.existsSync(dir)).toBe(false);
    });

    // The other direction, and it is the one that matters: a SUCCESSFUL run
    // must keep its files. Without this the cleanup could be unconditional and
    // every test above would still pass.
    it("keeps the directory when frames were captured", async () => {
      const dir = path.join(tmp, "strip_1");
      const out = await extractStrip(
        "/video.mp4",
        "0:30",
        dir,
        120,
        producerWriting([1, 2]),
      );
      expect(out.success).toBe(true);
      expect(fs.existsSync(out.frames[0].path)).toBe(true);
      expect(fs.existsSync(out.frames[0].thumbPath)).toBe(true);
    });
  });

  // Every caller treats a rejection and a false very differently, and this runs
  // inside report generation: a strip that cannot be captured must cost one
  // finding its picker, never the report.
  it("never rejects, whatever the producer does", async () => {
    const dir = path.join(tmp, "strip_1");
    await expect(
      extractStrip("/video.mp4", "0:30", dir, 120, async () => {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      }),
    ).resolves.toMatchObject({ success: false });
  });
});
