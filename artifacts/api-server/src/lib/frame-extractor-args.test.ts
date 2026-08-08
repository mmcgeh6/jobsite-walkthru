import { describe, it, expect, vi, beforeEach } from "vitest";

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
vi.mock("./logger", () => ({ logger: { warn: warnMock, info: vi.fn(), error: vi.fn() } }));

const { getVideoCreationDate, getVideoDuration } = await import(
  "./frame-extractor"
);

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
