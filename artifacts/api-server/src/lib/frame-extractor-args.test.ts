import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";

/**
 * What ffprobe is actually ASKED for, which is half a contract nothing else
 * checks.
 *
 * `video-creation-date.ts` parses `TAG:key=value` lines, and that shape exists
 * only because the probe passes `-of default=noprint_wrappers=1` WITHOUT
 * `nokey=1`. Its sibling `getVideoDuration`, fifty lines up, passes
 * `default=noprint_wrappers=1:nokey=1` because it wants one bare number.
 *
 * Copy the sibling's suffix by accident and every uploaded video silently
 * yields no on-site date: the parser matches nothing, `resolveCreationDay`
 * returns null, null is a legitimate outcome, and the catch never fires. The
 * feature just stops working and nothing logs an error.
 *
 * Until this file, the only evidence the emitted format matched the parser was
 * `probeOutput()` in video-creation-date.test.ts, which is a hand-written
 * fixture asserting the shape the parser already expects. Both halves agreed
 * with each other and neither was tied to the argv. Found by the testing
 * specialist.
 */

const execFileMock = vi.hoisted(() => vi.fn());

vi.mock("child_process", () => ({
  // promisify reads this off the function, so the promisified wrapper resolves
  // rather than invoking a real subprocess.
  execFile: Object.assign(execFileMock, {
    [Symbol.for("nodejs.util.promisify.custom")]: (
      ...args: unknown[]
    ): Promise<{ stdout: string; stderr: string }> => {
      execFileMock(...args);
      return Promise.resolve({ stdout: "", stderr: "" });
    },
  }),
  // Called at module load by the ffmpeg preflight. Throwing marks the binary
  // "not runnable", which is the normal path on a machine without ffmpeg.
  execFileSync: vi.fn(() => {
    throw new Error("not runnable in tests");
  }),
}));

const warnMock = vi.hoisted(() => vi.fn());
vi.mock("./logger", () => ({
  logger: {
    warn: warnMock,
    info: vi.fn(),
    error: vi.fn(),
    // extractFrame's diagnostic paths use debug. Omitting it here made every
    // ffmpeg-argv case fail with "logger.debug is not a function", and the
    // outer catch then failed the same way while reporting the failure.
    debug: vi.fn(),
  },
}));

const { getVideoCreationDate, getVideoDuration, extractFrame } =
  await import("./frame-extractor");

/** The object handed to logger.warn by whatever `run` does. */
async function captureWarn(
  run: () => Promise<unknown>,
): Promise<Record<string, unknown> | undefined> {
  warnMock.mockClear();
  await run();
  return warnMock.mock.calls[0]?.[0] as Record<string, unknown> | undefined;
}

function argvOf(call: unknown[]): string[] {
  return call[1] as string[];
}

describe("the ffprobe argv", () => {
  beforeEach(() => execFileMock.mockClear());

  it("keeps the tag KEYS when reading the creation date", async () => {
    await getVideoCreationDate("/tmp/walkthrough.mov");

    const argv = argvOf(execFileMock.mock.calls[0]);
    const outputFormat = argv[argv.indexOf("-of") + 1];

    expect(outputFormat).toBe("default=noprint_wrappers=1");
    // The whole point. `nokey=1` here strips `TAG:creation_time=` down to the
    // bare value, parseTags matches nothing, and the feature dies silently.
    expect(outputFormat).not.toContain("nokey");
  });

  it("asks for both date tags, not just one", async () => {
    await getVideoCreationDate("/tmp/walkthrough.mov");

    const argv = argvOf(execFileMock.mock.calls[0]);
    const entries = argv[argv.indexOf("-show_entries") + 1];

    expect(entries).toContain("creation_time");
    // Apple's is the one that carries the camera's own UTC offset, and it is
    // the reason an evening walkthrough resolves to the right day at all.
    expect(entries).toContain("com.apple.quicktime.creationdate");
    expect(entries.startsWith("format_tags=")).toBe(true);
  });

  it("DROPS the keys when reading the duration, which wants a bare number", async () => {
    // The contrast is the test. These two calls must not converge.
    await getVideoDuration("/tmp/walkthrough.mov");

    const argv = argvOf(execFileMock.mock.calls[0]);
    expect(argv[argv.indexOf("-of") + 1]).toBe(
      "default=noprint_wrappers=1:nokey=1",
    );
  });

  it("bounds how much child output it will hold", async () => {
    // The probe reads tag values out of a PM-uploaded file, and a failed
    // execFile attaches everything it captured to the error. Without a cap
    // that is a megabyte of attacker-chosen bytes per upload, headed for the
    // logs.
    await getVideoCreationDate("/tmp/walkthrough.mov");

    const options = execFileMock.mock.calls[0][2] as { maxBuffer?: number };
    expect(options.maxBuffer).toBe(64 * 1024);
    expect(options.maxBuffer).toBeLessThan(1024 * 1024);
  });

  it("passes the path as an argument, never through a shell", async () => {
    const path = "/tmp/a b; rm -rf /.mov";
    await getVideoCreationDate(path);

    const call = execFileMock.mock.calls[0];
    expect(argvOf(call)).toContain(path);
    expect((call[2] as { shell?: unknown }).shell).toBeUndefined();
  });
});

/**
 * What gets logged when a probe fails, which is the only evidence an operator
 * has that ffprobe is wedged.
 *
 * This exists because the repair that stopped logging the raw error (to keep
 * up to a megabyte of attacker-chosen child output out of the logs) also broke
 * the timeout case, and nothing noticed. Found by red team, in the fix rather
 * than in the feature, which is now the third consecutive card where that
 * happened on this repo.
 */
describe("what a failed probe reports", () => {
  beforeEach(() => execFileMock.mockClear());

  it("names a TIMEOUT as a timeout, not as the string null", async () => {
    // The one failure the 15 second bound exists to surface. Async execFile
    // does NOT set code: "ETIMEDOUT" — that is execFileSync. It kills the
    // child, giving code: null, killed: true, signal: "SIGTERM", so a naive
    // String(err.code) logs "null" and an operator has no next step.
    const timeoutErr = Object.assign(new Error("timeout"), {
      code: null,
      killed: true,
      signal: "SIGTERM",
    });
    execFileMock.mockImplementationOnce(() => {
      throw timeoutErr;
    });

    const logged = await captureWarn(() =>
      getVideoCreationDate("/tmp/walkthrough.mov"),
    );

    expect(logged?.code).toBe("timeout:SIGTERM");
    expect(logged?.code).not.toBe("null");
  });

  it("passes a real error code through", async () => {
    execFileMock.mockImplementationOnce(() => {
      throw Object.assign(new Error("not found"), { code: "ENOENT" });
    });

    const logged = await captureWarn(() =>
      getVideoCreationDate("/tmp/walkthrough.mov"),
    );

    expect(logged?.code).toBe("ENOENT");
  });

  it("never logs the child's captured output", async () => {
    // err.stdout is where Node puts what it captured, and that is now bytes
    // from a PM-uploaded file. It must not reach a log line at any size.
    execFileMock.mockImplementationOnce(() => {
      throw Object.assign(new Error("boom"), {
        code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
        stdout: "SECRET-CHILD-BYTES".repeat(100),
        stderr: "SECRET-CHILD-STDERR",
      });
    });

    const logged = await captureWarn(() =>
      getVideoCreationDate("/tmp/walkthrough.mov"),
    );

    expect(JSON.stringify(logged)).not.toContain("SECRET-CHILD");
    expect(logged).not.toHaveProperty("err");
    expect(logged?.code).toBe("ERR_CHILD_PROCESS_STDIO_MAXBUFFER");
  });
});

/**
 * What ffmpeg is actually ASKED for, which became invisible to CI the moment
 * the candidate producer was made injectable.
 *
 * The window IS the feature: seek 0.5s before the narrated timestamp, take 1
 * second, sample at 8fps. Every test that exercises selection passes a FAKE
 * producer, so none of them constrain the real argv, and the end-to-end block
 * that does is `describe.skipIf(!ffmpegBin)` and skips wherever there is no
 * binary, which includes CI and this dev box.
 *
 * Measured with mutation: handing the producer the raw narrated timestamp
 * instead of the window start, and asking for a 999 second window, both passed
 * the entire suite. Same technique as the ffprobe block above, same reason.
 */
describe("the ffmpeg argv", () => {
  beforeEach(() => execFileMock.mockClear());

  async function argvForExtraction(timestamp: string, duration: number) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "argv-"));
    try {
      // The mocked execFile resolves without writing anything, so extraction
      // reports "no frames". The argv is captured all the same, which is the
      // only thing under test here.
      await extractFrame(
        "/uploads/videos/walkthrough.mov",
        timestamp,
        path.join(dir, "frame_1.jpg"),
        duration,
      );
      const call = execFileMock.mock.calls.at(-1);
      return { argv: argvOf(call as unknown[]), bin: (call as unknown[])[0] };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  it("seeks BEFORE the narrated timestamp, not at it", async () => {
    const { argv } = await argvForExtraction("00:10", 120);
    // -ss must carry the window start (9.5), never the narrated 10.
    expect(argv[argv.indexOf("-ss") + 1]).toBe("9.500");
  });

  it("asks for the window duration, not the rest of the video", async () => {
    const { argv } = await argvForExtraction("00:10", 120);
    expect(argv).toContain("-t");
    expect(argv[argv.indexOf("-t") + 1]).toBe("1.000");
  });

  it("samples the window rather than taking a single frame", async () => {
    const { argv } = await argvForExtraction("00:10", 120);
    expect(argv[argv.indexOf("-vf") + 1]).toBe("fps=8");
    // -frames:v 1 is the old single-frame behaviour and must not come back.
    expect(argv).not.toContain("-frames:v");
  });

  it("writes a numbered sequence into the candidate directory, not beside the winner", async () => {
    const { argv } = await argvForExtraction("00:10", 120);
    const output = argv.find((a) => a.endsWith(".jpg")) as string;

    expect(path.basename(output)).toBe("cand_%03d.jpg");
    // The parent must be a mkdtemp candidate directory. Writing the sequence
    // straight into the report's screenshots directory would put files next to
    // the served frame_N.jpg, and `frame_12.jpg` for finding 1 candidate 2 both
    // matches the serving route's pattern and collides with finding 12.
    expect(path.basename(path.dirname(output))).toMatch(/^\.cand-/);
  });

  it("clamps the seek to zero for a finding near the start of the video", async () => {
    // The timestamp has to be inside the LEAD or this test clamps nothing and
    // still passes. It used to be 00:01, which was comfortably inside a 1.5s
    // lead and is outside a 0.5s one: 1 - 0.5 is 0.5, a perfectly ordinary
    // seek, so the assertion would have been measuring the absence of a bug
    // that cannot occur at that input.
    const { argv } = await argvForExtraction("00:00.4", 120);
    expect(argv[argv.indexOf("-ss") + 1]).toBe("0.000");
  });

  it("passes the video path as an argument, never through a shell", async () => {
    const { argv, bin } = await argvForExtraction("00:10", 120);
    expect(argv).toContain("/uploads/videos/walkthrough.mov");
    expect(String(bin)).not.toContain(" ");
    expect(argv.join(" ")).not.toContain("&&");
  });

  it("bounds how much child output it will hold", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "argv-"));
    try {
      await extractFrame(
        "/uploads/videos/walkthrough.mov",
        "00:10",
        path.join(dir, "frame_1.jpg"),
        120,
      );
      const options = execFileMock.mock.calls.at(-1)?.[2] as {
        maxBuffer?: number;
      };
      // An unbounded child buffer is a log-flooding primitive: node attaches
      // whatever it captured to the error, and these are a PM's uploaded bytes.
      expect(options.maxBuffer).toBeLessThanOrEqual(64 * 1024);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * The wire format of the two numeric arguments.
 *
 * `String(n)` emits exponential notation outside a narrow range, so this is
 * about what ffmpeg is handed rather than about arithmetic.
 *
 * ONLY THE SMALL END IS REACHABLE, which this comment used to get wrong in the
 * same way the source comment did before it was re-derived.
 * MAX_PLAUSIBLE_VIDEO_SECONDS refuses anything above 86400 before frameWindow
 * runs, so the large end is bounded by that ceiling rather than by toFixed.
 * The small end survives: a timestamp a hair beyond the lead, "0:00.5000001",
 * leaves a start of 9.999999994736442e-8.
 *
 * If av_parse_time rejects "1e-7" the cost is a wasted spawn and a missing
 * screenshot; if it stops at the mantissa it seeks to second 9, which is a
 * confident picture of the wrong moment. Found by red team.
 */
describe("the ffmpeg numeric arguments", () => {
  beforeEach(() => execFileMock.mockClear());

  async function seekArgFor(timestamp: string, duration: number) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "argv-num-"));
    try {
      await extractFrame(
        "/uploads/videos/walkthrough.mov",
        timestamp,
        path.join(dir, "frame_1.jpg"),
        duration,
      );
      const argv = argvOf(execFileMock.mock.calls.at(-1) as unknown[]);
      return {
        ss: argv[argv.indexOf("-ss") + 1],
        t: argv[argv.indexOf("-t") + 1],
      };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  it("never hands ffmpeg an exponential seek for a tiny window start", async () => {
    // The timestamp has to sit a hair beyond the LEAD, so that subtracting the
    // lead lands just above zero rather than on it. It used to be 0:01.5000001
    // against a 1.5s lead; with a 0.5s lead that subtraction gives 1.0000001,
    // an unremarkable number, and this test would have gone on passing while
    // exercising nothing. Re-derived rather than renumbered.
    //
    // 0.5000001 - 0.5 is 9.999999994736442e-8 in floating point, and String()
    // of that is exponential.
    const { ss } = await seekArgFor("0:00.5000001", 120);
    expect(ss).not.toMatch(/e/i);
    expect(Number(ss)).toBeCloseTo(0, 2);
  });

  it("keeps both numeric arguments in plain decimal", async () => {
    const { ss, t } = await seekArgFor("00:10", 120);
    expect(ss).toBe("9.500");
    expect(t).toBe("1.000");
  });
});
