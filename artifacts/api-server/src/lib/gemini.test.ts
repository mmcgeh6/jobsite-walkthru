import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import {
  analyzeVideo,
  resolveVideoMimeType,
  GeminiReportResultSchema,
  GeminiFindingSchema,
  RESPONSE_SCHEMA,
  ANALYSIS_TIMEOUT_MS,
  POLL_INTERVAL_MS,
  CLEANUP_TIMEOUT_MS,
  GeminiDeadlineError,
  GeminiFileRejectedError,
  describeFileRejection,
  rejectionStatusCode,
} from "./gemini";

// The Gemini SDK, stubbed for the whole file.
//
// Safe to do at file scope even though most tests below only touch the pure
// helpers: nothing in this module reaches `ai` until analyzeVideo is called.
// GEMINI_API_KEY comes from vitest.config.ts, so the module-scope throw is
// already satisfied.
const genai = vi.hoisted(() => ({
  upload: vi.fn(),
  get: vi.fn(),
  generateContent: vi.fn(),
  delete: vi.fn(),
}));

vi.mock("@google/genai", () => ({
  GoogleGenAI: vi.fn(() => ({
    files: { upload: genai.upload, get: genai.get, delete: genai.delete },
    models: { generateContent: genai.generateContent },
  })),
}));

// The logger is stubbed for ONE reason: the cleanup wraps its own warn call in
// a second try/catch, and that guard is unreachable from a suite that cannot
// make logging fail. Measured before this stub existed: deleting the inner
// try/catch left all tests green, so the comment calling it load-bearing was
// the only thing asserting it.
const log = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock("./logger", () => ({ logger: log }));

// A recording pass-through over the four fs entry points that can pull a whole
// file into memory. Everything else in fs is the real thing.
//
// This replaces a `vi.spyOn(fs, ...)` version, and the replacement is the whole
// point rather than a refactor. Two independent reviewers each patched a real
// buffering read back into analyzeVideo and watched all 28 tests pass:
//
//   import { readFileSync } from "fs"   spyOn mutates the CJS default export;
//                                       a named import binds to the ESM
//                                       namespace, a different object entirely
//   fs.readFileSync(pathToFileURL(p))   the spy fires, but the assertion
//                                       compared its argument with === against
//                                       a string, and a URL is not that string
//
// Mocking the module catches both, because it replaces what every import style
// resolves to. Recording rather than forbidding keeps the rest of the file
// working: these tests create and delete real temp files.
const fsReads = vi.hoisted(() => {
  const calls: Array<[string, unknown]> = [];
  const record =
    <T extends (...args: never[]) => unknown>(name: string, fn: T) =>
    (...args: Parameters<T>) => {
      calls.push([name, args[0]]);
      return fn(...args);
    };

  const factory = async (
    importOriginal: () => Promise<typeof import("fs")>,
  ) => {
    const actual = await importOriginal();
    const patched = {
      ...actual,
      readFileSync: record("readFileSync", actual.readFileSync),
      readFile: record("readFile", actual.readFile),
      createReadStream: record("createReadStream", actual.createReadStream),
      // Node 19+. `await (await openAsBlob(p)).arrayBuffer()` materialises the
      // whole file without touching any of the four above.
      ...(actual.openAsBlob
        ? { openAsBlob: record("openAsBlob", actual.openAsBlob) }
        : {}),
      promises: {
        ...actual.promises,
        readFile: record("promises.readFile", actual.promises.readFile),
        // `open` too, and its ABSENCE here was the third instance of this
        // file's recurring defect. The `fs/promises` factory below already
        // recorded `open`, with a comment explaining why; this one did not, so
        // `(await fs.promises.open(p)).readFile()` reached through the default
        // `fs` import unrecorded. Reproduced before fixing: patching that exact
        // read into analyzeVideo left all 29 tests green, while the same patch
        // using `fs.readFileSync` turned them red. An asymmetric slip, not a
        // scoped decision.
        open: record("promises.open", actual.promises.open),
      },
    };
    return { ...patched, default: patched };
  };

  const promisesFactory = async (
    importOriginal: () => Promise<typeof import("fs/promises")>,
  ) => {
    const actual = await importOriginal();
    const patched = {
      ...actual,
      readFile: record("fs/promises.readFile", actual.readFile),
      // `open` too: a FileHandle's own readFile buffers the same way, one hop
      // further out.
      open: record("fs/promises.open", actual.open),
    };
    return { ...patched, default: patched };
  };

  return { calls, factory, promisesFactory };
});

// Four specifiers, because vitest keys mocks by specifier and each of these is a
// separate module record. Mocking "fs" does NOT intercept an import from
// "fs/promises", which is how the third round of this test still let a buffering
// read through: `import { readFile } from "node:fs/promises"` resolved to an
// untouched module.
vi.mock("fs", fsReads.factory);
vi.mock("node:fs", fsReads.factory);
vi.mock("fs/promises", fsReads.promisesFactory);
vi.mock("node:fs/promises", fsReads.promisesFactory);

// describeFileRejection is the pure seam in gemini.ts. resolveVideoMimeType
// now lives in video-mime.ts and is exercised here through gemini.ts's
// re-export, which is what keeps that re-export honest.
// analyzeVideo IS exercised, in the two blocks near the end of this file: the
// SDK is stubbed at file scope, and the ten minute poll is reached with fake
// timers rather than waited out. An earlier version of this comment said the
// opposite, and pointed at a planning directory this repository does not track.
describe("resolveVideoMimeType", () => {
  // Every case below passes a filename because the parameter is required, and
  // required is the point: a blank-labelled .mov has to be declared video/mov
  // rather than mp4, and an optional parameter would have left the last two
  // tests in this block green while pinning a call shape production no longer
  // makes. The first six pass "walkthrough.mp4" to prove the LABEL wins: if the
  // name were ever consulted for a recognized label, video/quicktime would come
  // back as mp4 and they would go red.
  it("passes video/mp4 through unchanged (the common case)", () => {
    expect(resolveVideoMimeType("video/mp4", "walkthrough.mp4")).toBe(
      "video/mp4",
    );
  });

  it("maps the browser's video/quicktime to Gemini's video/mov (the iPhone case this fixes)", () => {
    expect(resolveVideoMimeType("video/quicktime", "walkthrough.mp4")).toBe(
      "video/mov",
    );
  });

  it("passes video/mov through — it is already Gemini's documented spelling", () => {
    expect(resolveVideoMimeType("video/mov", "walkthrough.mp4")).toBe(
      "video/mov",
    );
  });

  it("keeps video/webm (Android/Chrome capture)", () => {
    expect(resolveVideoMimeType("video/webm", "walkthrough.mp4")).toBe(
      "video/webm",
    );
  });

  it("strips a codec parameter suffix before matching (video/webm; codecs=vp9)", () => {
    expect(
      resolveVideoMimeType("video/webm; codecs=vp9", "walkthrough.mp4"),
    ).toBe("video/webm");
  });

  it("strips a parameter suffix and still resolves the alias (video/quicktime; ...)", () => {
    expect(
      resolveVideoMimeType(
        "video/quicktime; charset=binary",
        "walkthrough.mp4",
      ),
    ).toBe("video/mov");
  });

  // These two keep their ORIGINAL meaning, which was "an unrecognized label and
  // nothing else to go on falls back rather than throwing". The extensionless
  // name is what preserves it: with a .mov name the answer is now video/mov, so
  // leaving the filename off would have been a test pinning the old world.
  it("falls back to video/mp4 for an unrecognized type without throwing", () => {
    expect(
      resolveVideoMimeType("application/octet-stream", "walkthrough"),
    ).toBe("video/mp4");
  });

  it("falls back to video/mp4 for an empty string without throwing", () => {
    expect(resolveVideoMimeType("", "walkthrough")).toBe("video/mp4");
  });

  // The third end of this card. The gates can agree perfectly and this still
  // send a blank-labelled .mov up as mp4, which is the failure the whole change
  // exists to avoid moving downstream.
  it("reads the extension when the phone attached no label at all", () => {
    expect(resolveVideoMimeType("", "walkthrough.mov")).toBe("video/mov");
  });

  it("reads the extension for the generic label a browser substitutes", () => {
    expect(
      resolveVideoMimeType("application/octet-stream", "walkthrough.mov"),
    ).toBe("video/mov");
  });

  it("reads the extension through a parameter suffix on the generic label", () => {
    expect(
      resolveVideoMimeType(
        "application/octet-stream; charset=binary",
        "walkthrough.3gp",
      ),
    ).toBe("video/3gpp");
  });

  it("lets a RECOGNIZED label win over a conflicting extension", () => {
    expect(resolveVideoMimeType("video/mp4", "walkthrough.mov")).toBe(
      "video/mp4",
    );
  });

  it("reads the extension for a video label Gemini does not know", () => {
    // The case the extension table exists for and used to miss. A .wmv is
    // reported as video/x-ms-asf by several providers and a .avi as the
    // registered video/vnd.avi; both pass the upload gate on their video/
    // prefix, resolve to nothing here, and used to be declared mp4 while their
    // real container sat in the map. Guessing mp4 is worse than reading a name.
    expect(resolveVideoMimeType("video/x-ms-asf", "walkthrough.wmv")).toBe(
      "video/wmv",
    );
    expect(resolveVideoMimeType("video/vnd.avi", "walkthrough.avi")).toBe(
      "video/avi",
    );
  });

  it("still lets a label Gemini DOES know beat the extension", () => {
    // The precedence that must not move: the supported-set check runs first, so
    // widening the extension fall-through above cannot start overriding a good
    // label.
    expect(resolveVideoMimeType("video/webm", "walkthrough.mov")).toBe(
      "video/webm",
    );
  });

  it("falls back when neither the label nor the extension resolves", () => {
    expect(resolveVideoMimeType("", "walkthrough.exe")).toBe("video/mp4");
    expect(resolveVideoMimeType("video/x-matroska", "walkthrough.mkv")).toBe(
      "video/mp4",
    );
  });

  it("keeps a 300 character name's extension, so a long name is not read as mp4", () => {
    // Nothing clamps this value. An earlier version passed it through the
    // provider display-name helper first, which cut it to 255 characters and
    // dropped the extension of a long name, sending the file up as mp4.
    const longName = `${"a".repeat(300)}.mov`;
    expect(resolveVideoMimeType("application/octet-stream", longName)).toBe(
      "video/mov",
    );
  });
});

// The whole point of validating Gemini output: a malformed response must fail
// here, at the boundary, with a legible issue — not two layers away as a notNull
// database error. A complete, valid response is the baseline the invalid cases
// mutate.
const validResponse = {
  walkthrough_date: "2026-07-24",
  summary: "Site is partially ready.",
  overall_status: "PARTIALLY READY",
  findings: [
    {
      id: 1,
      timestamp: "00:12",
      title: "Sheetrock needs tape and float",
      location: "North wall",
      description: "Drywall is hung but untaped.",
      status: "PARTIALLY READY",
      trade: "Drywall",
    },
  ],
  action_items_for_gc: ["Schedule drywall finishing"],
};

describe("GeminiReportResultSchema", () => {
  it("accepts a complete, well-formed response", () => {
    const result = GeminiReportResultSchema.safeParse(validResponse);
    expect(result.success).toBe(true);
  });

  it("defaults the optional fields to null when the model omits them", () => {
    const { walkthrough_date, findings, ...rest } = validResponse;
    const withoutOptionals = {
      ...rest,
      findings: findings.map(({ trade, ...f }) => f),
    };
    const result = GeminiReportResultSchema.safeParse(withoutOptionals);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.walkthrough_date).toBeNull();
      expect(result.data.findings[0].trade).toBeNull();
    }
  });

  // Two different guarantees, and only the second one is what the client asked
  // for. This is the first: the schema sent to Gemini does not ask for a project
  // name at all. Without it, re-adding the field to RESPONSE_SCHEMA would go
  // unnoticed, and the model would be back to guessing which of the several
  // jobsites called "Perry's" the PM is standing in.
  it("never asks the model for a project name", () => {
    expect(RESPONSE_SCHEMA.properties).not.toHaveProperty("project_name");
    expect(RESPONSE_SCHEMA.required).not.toContain("project_name");
  });

  // And the second: a model that was not asked can still volunteer the key. This
  // proves the response is accepted and the stray field is dropped rather than
  // flowing into the report.
  it("drops a project_name the model volunteers anyway", () => {
    const result = GeminiReportResultSchema.safeParse({
      ...validResponse,
      project_name: "Perry's",
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).not.toHaveProperty("project_name");
    }
  });

  it("rejects a finding missing location (the exact notNull case)", () => {
    const bad = {
      ...validResponse,
      findings: [{ ...validResponse.findings[0], location: undefined }],
    };
    const result = GeminiReportResultSchema.safeParse(bad);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0].path).toContain("location");
    }
  });

  it("rejects an invented overall_status enum value", () => {
    const result = GeminiReportResultSchema.safeParse({
      ...validResponse,
      overall_status: "MOSTLY READY",
    });
    expect(result.success).toBe(false);
  });

  // Findings and reports grade against one vocabulary now. Before this, a
  // finding could be NEEDS ATTENTION while the report containing it was
  // PARTIALLY READY: the same amber state under two names, depending on where
  // you read it. These four cases are what stops either half drifting back.
  const AGREED_STATUSES = ["NOT READY", "PARTIALLY READY", "COMPLETE"] as const;

  it.each(AGREED_STATUSES)(
    "accepts %s for both a finding and the report",
    (status) => {
      const result = GeminiReportResultSchema.safeParse({
        ...validResponse,
        overall_status: status,
        findings: [{ ...validResponse.findings[0], status }],
      });
      expect(result.success).toBe(true);
    },
  );

  // The retired vocabulary specifically, not just "some invalid string". A
  // regression here would most likely reintroduce one of these two exact values,
  // and both would otherwise sail through as plausible-looking data.
  it.each(["NEEDS ATTENTION", "READY"])(
    "rejects the retired status %s",
    (retired) => {
      const asFinding = GeminiReportResultSchema.safeParse({
        ...validResponse,
        findings: [{ ...validResponse.findings[0], status: retired }],
      });
      expect(asFinding.success).toBe(false);

      const asReport = GeminiReportResultSchema.safeParse({
        ...validResponse,
        overall_status: retired,
      });
      expect(asReport.success).toBe(false);
    },
  );

  // The Zod validator above and the schema sent to Gemini describe the same
  // contract from opposite sides. Editing one and forgetting the other is the
  // failure mode: the model gets asked for a value the validator then rejects,
  // turning every report into a failed job.
  //
  // Both now derive from SITE_STATUSES, so this reads the VALIDATOR rather than
  // restating the values. An earlier version compared both sides against the
  // local AGREED_STATUSES constant, which meant widening only the Zod enum (say
  // to add "BLOCKED") left all of these green, because nothing here ever looked
  // at the validator. Caught by adversarial review, which reproduced it.
  //
  // AGREED_STATUSES survives as the third anchor: without it, re-hardcoding both
  // sides to the same wrong set would agree with itself and pass.
  it("asks Gemini for exactly the statuses the validator accepts", () => {
    const properties = RESPONSE_SCHEMA.properties as Record<
      string,
      { enum?: string[] }
    >;
    const findingProperties = (
      RESPONSE_SCHEMA.properties.findings as {
        items: { properties: Record<string, { enum?: string[] }> };
      }
    ).items.properties;

    const reportStatuses =
      GeminiReportResultSchema.shape.overall_status.options;
    const findingStatuses = GeminiFindingSchema.shape.status.options;

    expect(properties.overall_status.enum).toEqual([...reportStatuses]);
    expect(findingProperties.status.enum).toEqual([...findingStatuses]);

    expect([...reportStatuses]).toEqual([...AGREED_STATUSES]);
    expect([...findingStatuses]).toEqual([...AGREED_STATUSES]);
  });

  it("rejects a wrong type where an array is required", () => {
    const result = GeminiReportResultSchema.safeParse({
      ...validResponse,
      findings: "none",
    });
    expect(result.success).toBe(false);
  });

  it("rejects an empty object", () => {
    const result = GeminiReportResultSchema.safeParse({});
    expect(result.success).toBe(false);
  });
});

// How the video reaches Gemini. A memory question rather than a correctness
// one; why it matters is on the ai.files.upload call in gemini.ts.
//
// These tests exist to stop the buffering coming back.
describe("analyzeVideo: how the video reaches Gemini", () => {
  const VIDEO_PATH = "/var/data/videos/6f1c2b9e0a";

  beforeEach(() => {
    vi.clearAllMocks();
    fsReads.calls.length = 0;
    genai.upload.mockResolvedValue({ name: "files/abc123" });
    genai.get.mockResolvedValue({
      state: "ACTIVE",
      uri: "https://generativelanguage.googleapis.com/v1beta/files/abc123",
    });
    genai.generateContent.mockResolvedValue({
      text: JSON.stringify(validResponse),
    });
    genai.delete.mockResolvedValue(undefined);
  });

  it("carries the extension-derived type all the way to the SDK when the phone labelled nothing", async () => {
    // The end-to-end half of the third end. resolveVideoMimeType's own tests
    // are pure, so every one of them would stay green if an intermediate hop
    // started passing multer's extensionless stored filename, or videoPath, in
    // place of the original name. This is the call that actually reaches
    // Gemini, so it is the only place that regression is visible.
    await analyzeVideo({
      videoPath: VIDEO_PATH,
      mimeType: "application/octet-stream",
      displayName: "walkthrough.mov",
    });

    expect(genai.upload).toHaveBeenCalledWith({
      file: VIDEO_PATH,
      config: {
        // video/mov, NOT the video/mp4 fallback. An unlabelled walkthrough that
        // the gates now accept would otherwise be declared as the wrong
        // container, which is the failure this card exists to avoid moving from
        // the upload onto the analysis.
        mimeType: "video/mov",
        // The basename of the file on OUR disk, never the uploader's name.
        // A separate block below has the whole argument.
        displayName: "6f1c2b9e0a",
        abortSignal: expect.any(AbortSignal),
      },
    });
  });

  it("hands the SDK the file path, not the file's bytes", async () => {
    await analyzeVideo({
      videoPath: VIDEO_PATH,
      mimeType: "video/quicktime",
      displayName: "walkthrough.mov",
    });

    expect(genai.upload).toHaveBeenCalledWith({
      file: VIDEO_PATH,
      config: {
        // The .mov gotcha, asserted here rather than only in the pure helper
        // test: this is the call that actually carries it to Gemini, and Gemini
        // rejects video/quicktime.
        mimeType: "video/mov",
        displayName: "6f1c2b9e0a",
        // The shared deadline. An EXACT object match rather than
        // `objectContaining`, so dropping the signal from this call fails
        // here as well as in the bound's own test below.
        abortSignal: expect.any(AbortSignal),
      },
    });
  });

  // A path that does not exist cannot be read, so an implementation that reads
  // the file unconditionally to build a Blob fails here with ENOENT, including
  // the "read it and write a temp file" variant that would satisfy an assertion
  // about the argument's type.
  //
  // Not sufficient on its own: a read guarded by `fs.existsSync` slips past
  // this one entirely. That is what the next test is for.
  it("never opens the video itself: it works on a path that is not on disk", async () => {
    const missing = path.join(
      os.tmpdir(),
      "gemini-streaming-test-no-such-dir",
      "walkthrough.mov",
    );
    // Guard the guard. If this file ever existed the test would pass for the
    // wrong reason and prove nothing.
    expect(fs.existsSync(missing)).toBe(false);

    // Against the fixture rather than a copy of one of its values, so an edit
    // to validResponse cannot turn this red for a reason unrelated to streaming.
    await expect(
      analyzeVideo({
        videoPath: missing,
        mimeType: "video/mp4",
        displayName: "walkthrough.mp4",
      }),
    ).resolves.toEqual(validResponse);
  });

  // Proves the RECORDER before anything trusts it, and this test exists because
  // the file's own reasoning about that was wrong.
  //
  // `fsReads.calls` was only ever cleared and then asserted EMPTY. An empty list
  // is exactly what a dead interception produces, so the guarantee below passed
  // identically whether the harness worked or not. Reproduced: making both
  // factories return the untouched module, which is what a vitest upgrade or an
  // alias change would do, left all 29 tests green. The comment that used to sit
  // here claimed running against a real file closed that hole. It does not: a
  // real file only makes a hypothetical BUFFERING implementation readable, it
  // never exercises the recorder on the green path.
  //
  // So: read through each mocked specifier deliberately, and assert the recorder
  // saw it. If any of the four stops intercepting, this goes red here rather
  // than silently disarming the test below.
  it("the recorder actually records, through every specifier it mocks", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-recorder-"));
    const probe = path.join(dir, "probe.bin");
    fs.writeFileSync(probe, "bytes");
    try {
      fsReads.calls.length = 0;

      fs.readFileSync(probe);
      await fs.promises.readFile(probe);
      const handle = await fs.promises.open(probe);
      await handle.readFile();
      await handle.close();

      const seen = fsReads.calls.map(([name]) => name);
      expect(seen).toContain("readFileSync");
      expect(seen).toContain("promises.readFile");
      // The door that was open until this commit.
      expect(seen).toContain("promises.open");
      // And the argument is recorded, not just the call: the second hole this
      // harness closed was an assertion that matched arguments too narrowly.
      expect(fsReads.calls).toContainEqual(["readFileSync", probe]);
    } finally {
      fsReads.calls.length = 0;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // The load-bearing one, and deliberately run against a file that DOES exist.
  //
  // Pointing this at a missing path would make it fail by ENOENT, the same way
  // the test above does, which proves nothing: a buffering implementation would
  // fail for the same reason a streaming one does. With a real file on disk, a
  // buffering implementation reads it successfully and the only thing left that
  // can fail is the assertion. The recorder itself is proved by the test above,
  // not by this one.
  //
  // It asserts NO read happened, rather than no read OF THIS PATH. That is not
  // pedantry, it is what closes the second hole: argument matching let a read
  // through as long as the argument was not the identical string, and
  // readFileSync takes `string | Buffer | URL`. analyzeVideo has no business
  // reading any file at all, so the wider assertion is also the simpler one,
  // and a failure still names which door was used.
  //
  // What this proves, stated no wider than it is: nothing reachable from
  // analyzeVideo pulls bytes in through fs's buffering entry points, across
  // every specifier those are importable from.
  //
  // What is left, enumerated rather than hand-waved, because "an implementation
  // could still find a way" is not a ceiling anyone can act on: raw descriptor
  // APIs (`openSync` plus `readSync`/`readv`), `createRequire("fs")`,
  // `process.getBuiltinModule("fs")`, a worker thread outside vitest's module
  // graph, and a child process that hands back bytes. Every one of those is a
  // deliberate act rather than a slip, which is the line this test draws.
  //
  // That enumeration was WRONG until this commit, and the way it was wrong is
  // the lesson: it listed only exotic doors while `fs.promises.open().readFile()`
  // sat open through the ordinary default import. A list of what a test cannot
  // catch is itself a claim, and it decays the same way any other comment does.
  // The real ceiling on the guarantee is still the memory measurement against a
  // live upload.

  // The other half of the guarantee, and the half this file cannot assert
  // directly: `@google/genai` is mocked here, so nothing above proves the SDK
  // streams. It proves only that WE hand over a path and never read the bytes.
  // Whether a path then becomes 8MB chunks or one 500MB buffer is the SDK's
  // choice, verified by reading `dist/node`'s uploader at exactly 2.6.0:
  // `MAX_CHUNK_SIZE` is 8MB, and each chunk allocates a `Uint8Array` plus a
  // `Blob` COPY of it, so 16MB is live per chunk.
  //
  // The EXACT version, patch included, and that is the point rather than
  // fussiness. The declared range is `^2.6.0`, so `pnpm update` can move the
  // uploader within 2.6.x with nothing to see, and the patch component is the
  // one that moves most often and most quietly. Pinning only the minor would
  // leave the verified file free to change under the assertion that claims to
  // guard it.
  //
  // This does not test the SDK, which is not reachable from here. It makes the
  // version move loudly, so somebody re-reads the uploader and raises the bound
  // deliberately. Raise it WITH that re-read, not to make a red suite go green.
  //
  // A SECOND guarantee now rides on this same pin. Read at 2.6.0:
  // `uploadFile(file, config)` uses `mimeType`, `name` and `displayName`,
  // passes `config.httpOptions` to `fetchUploadUrl`, and calls
  // `uploader.upload(file, uploadUrl, this)` with no config, so the
  // `abortSignal` the upload is given is never read. `getInternal` and
  // `generateContentInternal` both DO forward it. `analyzeVideo` therefore
  // races every phase rather than trusting the signal, and passes the signal
  // on the upload anyway so it starts working the day the SDK forwards it.
  // When this pin goes red, re-read that too.
  it("pins the exact SDK version whose upload path was actually read", () => {
    // Read by path rather than resolved. `@google/genai` declares an `exports`
    // map that does not list `./package.json`, so `require.resolve` throws
    // ERR_PACKAGE_PATH_NOT_EXPORTED on it. Under pnpm this path is a symlink
    // into the store, which reads fine.
    const manifest = path.resolve(
      import.meta.dirname,
      "../../node_modules/@google/genai/package.json",
    );
    const pkg = JSON.parse(fs.readFileSync(manifest, "utf8")) as {
      version: string;
    };
    expect(pkg.version).toBe("2.6.0");
  });

  it("does not read the video through fs, even when the file is there", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-stream-"));
    const realVideo = path.join(dir, "walkthrough.mp4");
    fs.writeFileSync(
      realVideo,
      Buffer.from("not really a video, but readable"),
    );
    // After the setup above, which legitimately touches the disk.
    fsReads.calls.length = 0;

    try {
      await analyzeVideo({
        videoPath: realVideo,
        mimeType: "video/mp4",
        displayName: "walkthrough.mp4",
      });

      expect(fsReads.calls).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * THE UPLOADED FILE IS DELETED ON EVERY EXIT, not just the happy one.
 *
 * `analyzeVideo` uploads a walkthrough to Gemini and then has four ways to
 * leave before the old cleanup line was reached: the file reports FAILED, the
 * poll passes its budget, a poll request errors, or `generateContent` itself
 * throws. None of them deleted anything, so the video stayed on the client's
 * Google account with nothing pointing at it. The comment above the old delete
 * claimed it ran "before any throw below", which was true only of the throws
 * that parse the response.
 *
 * Every test here asserts the CALL COUNT, never merely that delete happened.
 * Cleanup that runs twice is its own defect: the second call 404s against an
 * already-deleted name, and a warn-and-continue handler makes that invisible.
 *
 * The failure-path tests also assert the ORIGINAL error survives. A `finally`
 * that throws replaces the error the caller was given, and `job-runner.ts`
 * maps a throw to one fixed message, so a swallowed cause would be untraceable
 * from production.
 *
 * THREE OF THESE DO NOT FALSIFY THIS FIX AND ARE STILL WORTH KEEPING. Measured
 * by restoring the pre-fix shape, an empty `finally` with one delete after it:
 * six tests go red, and three of the ones that stay green are failure tests.
 * The empty response and the unparseable response both happen after the old
 * cleanup line, and the delete-failure test never depended on which exit was
 * taken. They are here as regression guards, so a later rearrangement cannot
 * quietly move them to the wrong side of the delete, and they are labelled
 * rather than counted as new coverage.
 *
 * Re-measure this number when adding a test here. It has already been wrong
 * once, for the ordinary reason that tests were added after it was counted.
 *
 * The title says cleaning up, not "the file never outlives the call", because
 * the code cannot promise the second thing: a delete the API rejects is logged
 * and abandoned. What is guaranteed is that the call is always made.
 */
describe("analyzeVideo: cleaning up the uploaded file", () => {
  const VIDEO_PATH = "/var/data/videos/6f1c2b9e0a";
  const input = {
    videoPath: VIDEO_PATH,
    mimeType: "video/mp4",
    displayName: "walkthrough.mp4",
  };

  // A test TIMEOUT skips the failing test's own `finally`, and a timeout is the
  // fake-timer test's natural failure mode, so restoring real timers there is
  // not enough on its own: the rest of the file would run on a frozen clock.
  afterEach(() => {
    vi.useRealTimers();
    // `vi.clearAllMocks()` clears call history and LEAVES IMPLEMENTATIONS in
    // place, and this package configures no automatic reset. Measured before
    // this line existed: the throwing logger installed by the last test in this
    // block was still throwing in the tests after it, which turned one of them
    // into a copy of its neighbour and made a mutation look like it broke two
    // guards when it broke one.
    log.warn.mockReset();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    fsReads.calls.length = 0;
    genai.upload.mockResolvedValue({ name: "files/abc123" });
    genai.get.mockResolvedValue({
      state: "ACTIVE",
      uri: "https://generativelanguage.googleapis.com/v1beta/files/abc123",
    });
    genai.generateContent.mockResolvedValue({
      text: JSON.stringify(validResponse),
    });
    genai.delete.mockResolvedValue(undefined);
  });

  // The control. Without it, every assertion below is satisfied by a function
  // that deletes unconditionally at the top and never analyses anything.
  it("deletes it exactly once when everything works, and only after the analysis", async () => {
    await analyzeVideo(input);

    expect(genai.delete).toHaveBeenCalledTimes(1);
    expect(genai.delete).toHaveBeenCalledWith(
      expect.objectContaining({ name: "files/abc123" }),
    );

    // THE DEADLINE IS NOT DECORATION. The SDK installs an AbortController only
    // when a signal or a timeout is supplied, and this client is built with
    // neither, so without this argument the cleanup is an unbounded fetch that
    // can suspend the `finally` and stop the caller's error being delivered at
    // all. Nothing else here would notice its removal.
    const [deleteArgs] = genai.delete.mock.calls[0] as [
      { config?: { abortSignal?: AbortSignal } },
    ];
    expect(deleteArgs.config?.abortSignal).toBeInstanceOf(AbortSignal);

    // AND ITS VALUE, because the line above pins only that a signal exists.
    // `AbortSignal.timeout` builds on a Node timer that this suite's fake
    // timers do not patch, so the deadline cannot be advanced and observed
    // here; asserting the number is what is left. Probed with only the
    // instanceof check present: raising the deadline to ten MINUTES passed the
    // whole file, which restores the hazard the constant exists to remove,
    // since job concurrency is 1 and one stalled cleanup holds the queue.
    expect(CLEANUP_TIMEOUT_MS).toBe(10_000);

    // ORDER, not just occurrence. Every other assertion in this block is
    // satisfied by an implementation that deletes the moment the upload
    // returns and then analyses a file it has already thrown away, because
    // these mocks answer happily either way and only the real Gemini would
    // refuse. Without this the whole block is a count of calls, not a
    // description of a working function.
    const [deletedAt] = genai.delete.mock.invocationCallOrder;
    const [analysedAt] = genai.generateContent.mock.invocationCallOrder;
    const [polledAt] = genai.get.mock.invocationCallOrder;
    expect(polledAt).toBeLessThan(analysedAt);
    expect(analysedAt).toBeLessThan(deletedAt);
  });

  it("deletes it when Gemini reports the file FAILED", async () => {
    genai.get.mockResolvedValue({ state: "FAILED" });

    await expect(analyzeVideo(input)).rejects.toThrow(
      /Gemini file processing failed/,
    );

    expect(genai.delete).toHaveBeenCalledTimes(1);
    expect(genai.delete).toHaveBeenCalledWith(
      expect.objectContaining({ name: "files/abc123" }),
    );
  });

  // The branch that needed fake timers to reach at all. The budget is ten
  // minutes of wall clock, so this is the one exit no real-time test can visit,
  // and it is what a large walkthrough stuck in PROCESSING does.
  it("deletes it when the poll passes its budget", async () => {
    genai.get.mockResolvedValue({ state: "PROCESSING" });
    vi.useFakeTimers();

    try {
      const call = analyzeVideo(input);
      const settled = expect(call).rejects.toThrow(/Timed out/);
      // DERIVED from the budget, never restated. Probed with the number written
      // out here instead: lowering the cap in the module passes this test, and
      // a one minute cap throws away every walkthrough that needs longer than a
      // minute to process. Two more intervals so the loop reaches its own check.
      await vi.advanceTimersByTimeAsync(
        ANALYSIS_TIMEOUT_MS + POLL_INTERVAL_MS * 2,
      );
      await settled;
    } finally {
      vi.useRealTimers();
    }

    expect(genai.delete).toHaveBeenCalledTimes(1);
    expect(genai.generateContent).not.toHaveBeenCalled();
  });

  // A poll REQUEST that errors, as opposed to a poll that reports failure.
  // Distinct code path: this one throws out of the SDK call itself.
  // THE BUDGET'S VALUE, which the test above cannot reach. Deriving the advance
  // from ANALYSIS_TIMEOUT_MS is what makes that test about the MECHANISM, and the
  // same derivation is exactly why it cannot see the number: it advances past
  // whatever the budget happens to be, so every value passes. Both directions
  // were probed against the derived test and both stayed green.
  //
  // The number is a product decision rather than an implementation detail. Too
  // low throws away the large walkthroughs the budget exists for, and Gemini
  // needing several minutes on a long video is the ordinary case, not the edge.
  // Too high holds a concurrency-1 queue behind one stuck file. Change it on
  // purpose, with this line, and update ADR 0001 to match.
  //
  // It now covers the upload and the analysis call as well as the poll, and it
  // did NOT change value when it grew to cover them. That is the measured
  // result rather than an omission: across seven complete production runs on
  // 2026-08-23 the worst TOTAL of all three phases was 110.4s, so ten minutes
  // is 5.4x the worst real walkthrough. Three separate caps would have made the
  // true worst case their sum, and the ten minutes a PM was promised would have
  // become twenty with nothing saying so.
  it("gives the whole analysis ten minutes, and asks every three seconds", () => {
    expect(ANALYSIS_TIMEOUT_MS).toBe(10 * 60 * 1000);
    expect(POLL_INTERVAL_MS).toBe(3000);
  });

  it("deletes it when a poll request errors", async () => {
    genai.get.mockRejectedValue(new Error("network reset"));

    await expect(analyzeVideo(input)).rejects.toThrow(/network reset/);

    expect(genai.delete).toHaveBeenCalledTimes(1);
  });

  // The exit the original fix missed: `generateContent` itself throwing, after
  // the file has already been through processing.
  it("deletes it when the analysis call itself throws", async () => {
    genai.generateContent.mockRejectedValue(new Error("model overloaded"));

    await expect(analyzeVideo(input)).rejects.toThrow(/model overloaded/);

    expect(genai.delete).toHaveBeenCalledTimes(1);
  });

  // Pre-existing coverage, not a path this fix opened: the old cleanup line
  // already ran before this throw. Kept so a rearrangement cannot move it.
  it("deletes it when the model returns an empty response", async () => {
    genai.generateContent.mockResolvedValue({ text: "" });

    await expect(analyzeVideo(input)).rejects.toThrow(/Empty response/);

    expect(genai.delete).toHaveBeenCalledTimes(1);
  });

  // Pre-existing coverage, for the same reason as the test above it.
  it("deletes it when the model returns something that is not JSON", async () => {
    genai.generateContent.mockResolvedValue({ text: "I'm sorry Dave" });

    // Named, not a bare toThrow(): a failure that never reaches the parse
    // branch would satisfy the assertion this test exists to distinguish
    // itself from.
    await expect(analyzeVideo(input)).rejects.toThrow(
      /Gemini returned a malformed response/,
    );

    expect(genai.delete).toHaveBeenCalledTimes(1);
  });

  // Cleanup is best-effort by design: a report that was successfully analysed
  // must not be thrown away because a delete call failed afterwards.
  it("still returns the report when the delete fails", async () => {
    genai.delete.mockRejectedValue(new Error("500 from the files API"));

    await expect(analyzeVideo(input)).resolves.toMatchObject({
      findings: expect.any(Array),
    });
    // Not retried. There is no retry budget on this path, and a silent retry
    // loop inside a `finally` would delay every failing report.
    expect(genai.delete).toHaveBeenCalledTimes(1);
  });

  // THE ORDERING PROPERTY. A `finally` whose own failure escapes replaces the
  // caller's error with a cleanup error, and the real cause is gone.
  // THE CLEANUP IS AWAITED, not fired and forgotten. Measured: replacing the
  // `await` in the finally with `void ai.files.delete(...).catch(() => {})`
  // left every other test in this block green, because a call count and an
  // invocation order both record the synchronous call and say nothing about
  // whether it completed. Under the job runner that implementation lets the
  // process move on before the request has been sent, which is how a call that
  // is "always made" still never reaches Google.
  it("does not settle until the delete has finished", async () => {
    let releaseDelete!: () => void;
    let announceDeleteReached!: () => void;
    const deleteReached = new Promise<void>(
      (resolve) => (announceDeleteReached = resolve),
    );
    genai.delete.mockImplementation(() => {
      announceDeleteReached();
      return new Promise<void>((resolve) => (releaseDelete = resolve));
    });

    let settled = false;
    const call = analyzeVideo(input).then((r) => {
      settled = true;
      return r;
    });

    // Wait until execution is actually inside the finally. Draining a fixed
    // number of microtasks is not enough: the upload, the poll and the
    // analysis are all awaited before the cleanup is reached.
    await deleteReached;
    expect(genai.delete).toHaveBeenCalledTimes(1);

    // NOW drain. A fire-and-forget cleanup runs the rest of the function and
    // settles the promise here, with the delete still in flight.
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);

    releaseDelete();
    await expect(call).resolves.toMatchObject({ findings: expect.any(Array) });
  });

  // THE UPLOAD ITSELF FAILING IS NOT A LEAK. Nothing was created, so nothing is
  // deleted, and the reason the caller is given is the upload's own.
  //
  // Read with the source comment about where the try begins. This test does NOT
  // detect the upload being moved inside the try: probed, that mutant keeps
  // every assertion here green, because the undefined dereference lands in the
  // delete's own catch and the original error still propagates. It is caught by
  // reading, not by this file, and the comment there says so rather than
  // claiming a guard that does not exist.
  it("deletes nothing when the upload itself fails, and still reports why", async () => {
    genai.upload.mockRejectedValue(new Error("upload refused"));

    await expect(analyzeVideo(input)).rejects.toThrow(/upload refused/);

    expect(genai.delete).not.toHaveBeenCalled();
    expect(genai.get).not.toHaveBeenCalled();
  });

  // The guard inside the guard. The cleanup catches a failed delete and logs
  // it, and that LOG is itself wrapped, because a logger whose destination has
  // gone throws from inside the catch and the escaping error would replace the
  // caller's. Measured: with the inner wrap removed this is the only red test.
  it("reports the original failure even when the cleanup logger throws", async () => {
    genai.generateContent.mockRejectedValue(new Error("model overloaded"));
    genai.delete.mockRejectedValue(new Error("500 from the files API"));
    // Once, not permanently: see the afterEach above for what a sticky
    // implementation did to the rest of this block.
    log.warn.mockImplementationOnce(() => {
      throw new Error("log destination closed");
    });

    await expect(analyzeVideo(input)).rejects.toThrow(/model overloaded/);
    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  it("reports the original failure, not the cleanup failure", async () => {
    genai.generateContent.mockRejectedValue(new Error("model overloaded"));
    genai.delete.mockRejectedValue(new Error("500 from the files API"));

    await expect(analyzeVideo(input)).rejects.toThrow(/model overloaded/);
    // Without this the test passes against the code this card fixes: there,
    // the analysis throws before the cleanup line is reached, so no cleanup
    // error exists to mask the original one and the assertion above is
    // satisfied by never having tried.
    expect(genai.delete).toHaveBeenCalledTimes(1);
  });
});

describe("analyzeVideo: the deadline binds the request, not the loop", () => {
  const VIDEO_PATH = "/var/data/videos/6f1c2b9e0a";
  const input = {
    videoPath: VIDEO_PATH,
    mimeType: "video/mp4",
    displayName: "walkthrough.mp4",
  };

  // A never-settling request, which is what this whole block is about. NOT
  // `vi.fn()` resolving undefined: that is a fast success with a bad shape, and
  // it exercises none of this.
  const hangs = () => new Promise(() => {});

  // A settle-able delay, for the one test that needs a phase to CONSUME part of
  // the budget rather than hang forever or resolve instantly. Fake timers drive
  // it, so the wall clock is untouched.
  const sleep = (ms: number) =>
    new Promise((resolve) => {
      setTimeout(resolve, ms);
    });

  afterEach(() => {
    vi.useRealTimers();
    log.warn.mockReset();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    genai.upload.mockResolvedValue({ name: "files/abc123" });
    genai.generateContent.mockResolvedValue({
      text: JSON.stringify(validResponse),
    });
    genai.delete.mockResolvedValue(undefined);
    genai.get.mockResolvedValue({
      state: "ACTIVE",
      uri: "https://generativelanguage.googleapis.com/v1beta/files/abc123",
    });
  });

  // THE UPLOAD, which had no bound at all until this card. A hung
  // `files.upload` held the report in the analysing stage for ever with job
  // concurrency at 1, so every queued walkthrough waited behind it.
  //
  // Deleting `abortSignal` from the upload call does NOT fail this test, and
  // that is correct rather than a gap. On this call the signal is not merely
  // insufficient, it is INERT: `uploadFile` in 2.6.0 never reads it. The race
  // is the entire bound here, so a test of the bound cannot see the signal at
  // all. Its presence is pinned separately by the argv assertion above, and
  // the reason to keep passing something the SDK ignores is on the constant.
  it("abandons an upload that never settles, at the budget", async () => {
    genai.upload.mockImplementation(hangs);
    vi.useFakeTimers();

    try {
      const call = analyzeVideo(input);
      const settled = expect(call).rejects.toBeInstanceOf(GeminiDeadlineError);
      await vi.advanceTimersByTimeAsync(ANALYSIS_TIMEOUT_MS);
      await settled;
    } finally {
      vi.useRealTimers();
    }

    // NO CLEANUP ATTEMPT, and this is the documented hole rather than an
    // oversight. The abort lands before the upload resolves, so no file name
    // ever arrives and there is nothing to delete, while the SDK's own note
    // says cancelling "will not cancel the request in the service" and Gemini
    // may hold a file anyway. Asserted so the limitation is a decision on the
    // record, not something a future reader discovers.
    expect(genai.delete).not.toHaveBeenCalled();
  });

  // THE PHASE, which rides on the error for the runner's log line. Getting it
  // wrong is not a wrong message on its own, but it is the only thing that
  // says WHICH call ran out of budget when a report is investigated later.
  it("names the phase that ran out of budget", async () => {
    genai.upload.mockImplementation(hangs);
    vi.useFakeTimers();

    try {
      const call = analyzeVideo(input);
      const settled = expect(call).rejects.toMatchObject({ phase: "upload" });
      await vi.advanceTimersByTimeAsync(ANALYSIS_TIMEOUT_MS);
      await settled;
    } finally {
      vi.useRealTimers();
    }
  });

  // THE ANALYSIS CALL, the second half of this card and the long pole in
  // production: 58s on the worst of seven real runs, against 43.6s for the
  // poll and 8.8s for the upload.
  it("abandons an analysis call that never settles, at the budget", async () => {
    genai.generateContent.mockImplementation(hangs);
    vi.useFakeTimers();

    try {
      const call = analyzeVideo(input);
      const settled = expect(call).rejects.toMatchObject({
        phase: "analysis",
      });
      await vi.advanceTimersByTimeAsync(ANALYSIS_TIMEOUT_MS);
      await settled;
    } finally {
      vi.useRealTimers();
    }

    // The upload DID resolve here, so unlike the upload case above the cleanup
    // block is reachable and the file must not be orphaned.
    expect(genai.delete).toHaveBeenCalledTimes(1);
  });

  // THE THING THE WHOLE DESIGN RESTS ON: the three phases share ONE budget,
  // they do not get one each.
  //
  // Every other test in this block hangs a single phase and lets the other two
  // resolve instantly, so all of them pass just as well against a budget that
  // is re-armed per phase. That mutant is not hypothetical: adding
  // `deadlineTimer.refresh?.()` beside each `phase =` assignment turns the real
  // worst case into 3x ANALYSIS_TIMEOUT_MS, which is thirty minutes of a
  // concurrency-1 queue held by one report, and leaves the suite green.
  //
  // So this one SPENDS the budget across two phases: the upload consumes 60% of
  // it before succeeding, then the analysis hangs. Advancing the remaining 40%
  // plus a margin must already have rejected. Under a per-phase budget the
  // analysis would still have a full budget of its own at that point and
  // nothing would have rejected yet.
  it("spends ONE budget across the phases, not one per phase", async () => {
    const SPENT_ON_UPLOAD = ANALYSIS_TIMEOUT_MS * 0.6;
    genai.upload.mockImplementation(async () => {
      await sleep(SPENT_ON_UPLOAD);
      return { name: "files/abc123" };
    });
    genai.generateContent.mockImplementation(hangs);
    vi.useFakeTimers();

    try {
      const call = analyzeVideo(input);
      const settled = expect(call).rejects.toMatchObject({
        phase: "analysis",
      });
      // The upload's 60% plus the remaining 40%, and not a millisecond of a
      // second budget. Derived from the constant so the test is about the
      // MECHANISM; the value itself is pinned separately above.
      await vi.advanceTimersByTimeAsync(ANALYSIS_TIMEOUT_MS + 1000);
      await settled;
    } finally {
      vi.useRealTimers();
    }
  });

  // THE CASE THE SHARED BUDGET CREATES, and the one the `race` on the SLEEP is
  // the sole bound for.
  //
  // The budget can expire while the poll is sleeping between requests rather
  // than inside one. Nothing about that sleep is reachable by an abort signal,
  // so if it were awaited bare the deadline would not be noticed until the next
  // request came back, and `generateContent` would then be entered with the
  // budget already gone.
  //
  // An earlier version of this test claimed to cover exactly this and did not:
  // it answered PROCESSING once and then ACTIVE, so the poll finished after one
  // interval and the budget expired 597 seconds later inside a hanging
  // `generateContent`, making it a duplicate of the analysis test above. Two
  // independent reviewers caught it. It now keeps answering PROCESSING, so the
  // abort really does land in the sleep.
  it("catches a budget that expires while the poll is sleeping", async () => {
    genai.get.mockResolvedValue({ state: "PROCESSING" });
    vi.useFakeTimers();

    try {
      const call = analyzeVideo(input);
      const settled = expect(call).rejects.toMatchObject({ phase: "poll" });
      await vi.advanceTimersByTimeAsync(
        ANALYSIS_TIMEOUT_MS + POLL_INTERVAL_MS * 2,
      );
      await settled;
    } finally {
      vi.useRealTimers();
    }

    // THE GUARANTEE, and the reason this is not just another timeout test: the
    // analysis must never be entered once the budget is gone. If it were, it
    // would be handed a signal that has already aborted, which the SDK wires
    // with addEventListener and therefore never acts on, so the request would
    // go out with no bound at all.
    expect(genai.generateContent).not.toHaveBeenCalled();
  });

  // THE DEFECT ITSELF. Before the deadline became a timer raced against the
  // request, this hung for ever: the elapsed check lived at the top of the
  // loop, so a request that never settles meant it was never evaluated again.
  //
  // The mock ignores the abortSignal entirely, deliberately. That models the
  // worst real case rather than the friendliest one, because @google/genai
  // 2.6.0 wires a signal by ADDING A LISTENER and never reading `.aborted`, so
  // a signal handed over after the deadline already passed cancels nothing.
  // Our liveness cannot rest on the SDK acting on it, and this test is what
  // says so.
  it("abandons a poll request that never settles, at the budget", async () => {
    genai.get.mockImplementation(hangs);
    vi.useFakeTimers();

    try {
      const call = analyzeVideo(input);
      const settled = expect(call).rejects.toBeInstanceOf(GeminiDeadlineError);
      // DERIVED from the budget, never restated: a test carrying the number
      // itself passes against any value the module happens to hold.
      await vi.advanceTimersByTimeAsync(ANALYSIS_TIMEOUT_MS);
      await settled;
    } finally {
      vi.useRealTimers();
    }

    // The upload is still cleaned up, and nothing was analysed.
    expect(genai.delete).toHaveBeenCalledTimes(1);
    expect(genai.generateContent).not.toHaveBeenCalled();
  });

  // The FIRST get sits outside the loop, so a bound written only around the
  // loop body leaves the opening request unbounded. Distinct code path, and the
  // one a stuck file hits first.
  it("covers the first request, which is outside the loop", async () => {
    genai.get.mockImplementationOnce(hangs);
    vi.useFakeTimers();

    try {
      const call = analyzeVideo(input);
      const settled = expect(call).rejects.toBeInstanceOf(GeminiDeadlineError);
      await vi.advanceTimersByTimeAsync(ANALYSIS_TIMEOUT_MS);
      await settled;
    } finally {
      vi.useRealTimers();
    }

    expect(genai.get).toHaveBeenCalledTimes(1);
    expect(genai.generateContent).not.toHaveBeenCalled();
  });

  // AC2. The budget is a bound on the phase, not a per-request impatience: a
  // large walkthrough that Gemini takes most of ten minutes to process still
  // produces a report. A per-request timeout set to anything smaller than the
  // budget would fail this.
  it("still succeeds when the file takes most of the budget to become ACTIVE", async () => {
    let elapsed = 0;
    genai.get.mockImplementation(() => {
      elapsed += POLL_INTERVAL_MS;
      return Promise.resolve(
        elapsed >= ANALYSIS_TIMEOUT_MS * 0.9
          ? { state: "ACTIVE", uri: "https://example.invalid/files/abc123" }
          : { state: "PROCESSING" },
      );
    });
    vi.useFakeTimers();

    let result;
    try {
      const call = analyzeVideo(input);
      await vi.advanceTimersByTimeAsync(ANALYSIS_TIMEOUT_MS * 0.95);
      result = await call;
    } finally {
      vi.useRealTimers();
    }

    expect(result.summary).toBe(validResponse.summary);
    expect(genai.generateContent).toHaveBeenCalledTimes(1);
  });

  // ONE deadline for the whole CALL, not one per request. Without this,
  // re-arming the timer on every request passes both hang tests above and every
  // signal-shape assertion below, while silently converting a ten minute budget
  // into an unbounded loop of ten minute requests. "phase" is now a type with
  // three members, so it is the wrong word for the budget's scope: the sibling
  // test above covers one-per-PHASE, this one covers one-per-REQUEST.
  it("spends one budget across the whole call, not one per request", async () => {
    // Each request answers well inside the budget, so no single one could trip
    // a per-request timeout; together they run past it.
    genai.get.mockResolvedValue({ state: "PROCESSING" });
    vi.useFakeTimers();

    try {
      const call = analyzeVideo(input);
      const settled = expect(call).rejects.toBeInstanceOf(GeminiDeadlineError);
      await vi.advanceTimersByTimeAsync(ANALYSIS_TIMEOUT_MS);
      await settled;
    } finally {
      vi.useRealTimers();
    }

    // Many short requests, one expiry.
    expect(genai.get.mock.calls.length).toBeGreaterThan(10);
    expect(genai.generateContent).not.toHaveBeenCalled();
  });

  // The signal still goes to the SDK, because that is what cancels a live
  // request and frees the socket. The race guarantees our own liveness; this
  // guarantees we are not leaking a connection on the way out.
  it("passes one shared signal to every poll request", async () => {
    genai.get.mockResolvedValueOnce({ state: "PROCESSING" }).mockResolvedValue({
      state: "ACTIVE",
      uri: "https://example.invalid/files/abc123",
    });

    // Fake timers so the poll interval between the two requests costs nothing.
    // On the real clock this test sat for the full three seconds.
    vi.useFakeTimers();
    try {
      const call = analyzeVideo(input);
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
      await call;
    } finally {
      vi.useRealTimers();
    }

    const signals = genai.get.mock.calls.map(
      ([args]) =>
        (args as { config?: { abortSignal?: AbortSignal } }).config
          ?.abortSignal,
    );
    expect(signals.length).toBeGreaterThan(1);
    for (const s of signals) expect(s).toBeInstanceOf(AbortSignal);
    // IDENTITY, not just presence: one deadline, shared.
    expect(new Set(signals).size).toBe(1);

    // And it is NOT the cleanup's. The delete carries its own, shorter,
    // deadline, and an aborted poll must never cancel the delete that stops
    // the upload being orphaned. Collapsing the two controllers into one would
    // pass every other assertion here.
    // AND the analysis call, which is the phase where the signal genuinely
    // cancels (`generateContentInternal` forwards it) and therefore the one
    // place dropping it costs a live request and its socket. The race would
    // still bound liveness without it, so nothing else in this file goes red.
    const [genArgs] = genai.generateContent.mock.calls[0] as [
      { config?: { abortSignal?: AbortSignal } },
    ];
    expect(genArgs.config?.abortSignal).toBe(signals[0]);

    const [deleteArgs] = genai.delete.mock.calls[0] as [
      { config?: { abortSignal?: AbortSignal } },
    ];
    expect(deleteArgs.config?.abortSignal).toBeInstanceOf(AbortSignal);
    expect(deleteArgs.config?.abortSignal).not.toBe(signals[0]);
  });

  // The timer must not outlive the call it bounds. Left armed it keeps
  // counting through the best-effort cleanup DELETE, which carries its own
  // shorter deadline and must not be cancelled by this one, and it holds a
  // shutting-down process open. Deleting the clearTimeout is invisible to
  // every other test in this file.
  it("leaves no timer armed after a successful analysis", async () => {
    vi.useFakeTimers();
    try {
      await analyzeVideo(input);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  // THE SAME CLAIM IN THE ONE CASE THAT SKIPS THE CLEANUP BLOCK. The upload
  // resolving is what opens the `try` whose `finally` clears this timer, so an
  // upload that REJECTS reaches neither, and the clear has to be on that path
  // explicitly. The timer is unref'd, so a leak here cannot hold a process
  // open and would never announce itself; deleting that one clearTimeout
  // leaves every other test in this file green.
  it("leaves no timer armed when the upload itself fails", async () => {
    vi.useFakeTimers();
    genai.upload.mockRejectedValue(new Error("connection reset"));

    try {
      await expect(analyzeVideo(input)).rejects.toThrow(/connection reset/);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  // ARMED BEFORE THE UPLOAD, DELIBERATELY, and this assertion is inverted from
  // what it said before the budget was shared.
  //
  // It used to require the opposite, reasoning that arming early "silently
  // converts it into an upload-plus-poll budget, and a 500MB upload is the one
  // call here that is legitimately slow". That was correct while the upload
  // had NO bound of its own: shortening the poll's budget bought nothing,
  // because a hung upload still hung for ever. Now the upload is bounded by
  // this very timer, so arming it late would leave the first phase unbounded
  // again, which is the defect this card exists to fix.
  //
  // The old objection is answered by measurement rather than dismissed: across
  // seven production runs the upload was 8% of the worst total (8.8s of
  // 110.4s), and the whole budget is 5.4x that worst total.
  it("is armed while the upload is still in flight", async () => {
    vi.useFakeTimers();
    let armedDuringUpload: number | null = null;
    genai.upload.mockImplementation(async () => {
      armedDuringUpload = vi.getTimerCount();
      return { name: "files/abc123" };
    });

    try {
      await analyzeVideo(input);
    } finally {
      vi.useRealTimers();
    }

    expect(armedDuringUpload).toBe(1);
  });

  // TRANSLATION, both directions. A wrong answer here is not a wrong message:
  // `job-runner.ts` RETRIES this error class and keeps the video, so anything
  // mislabelled as the deadline burns an attempt and ten more minutes of a
  // queue that runs one job at a time.
  it("does not relabel an abort that arrives before the deadline", async () => {
    const abort = new Error("The operation was aborted");
    abort.name = "AbortError";
    genai.get.mockRejectedValue(abort);

    await expect(analyzeVideo(input)).rejects.toThrow(/operation was aborted/);
    await expect(analyzeVideo(input)).rejects.not.toBeInstanceOf(
      GeminiDeadlineError,
    );
  });

  // NOT "an unrelated failure after the deadline", which an earlier version of
  // this test claimed and did not do: it ran two separate calls and would have
  // passed against the misclassification its own comment described. The honest
  // statement is narrower. There is no translation left in the poll block at
  // all, so what needs pinning is that an ordinary failure travels out of it
  // unchanged and therefore stays TERMINAL in the runner. Anything relabelled
  // as the deadline would be retried, and a report that was never going to
  // succeed would hold a one-at-a-time queue for a second full attempt.
  it("lets an ordinary poll failure out unchanged, so it stays terminal", async () => {
    genai.get.mockRejectedValue(new Error("model overloaded"));

    // Under fake timers so the deadline's disarm is observable on THIS path
    // too. Measured: moving `clearTimeout` out of the finally to just after
    // the loop leaves every other test in this file green, because the only
    // other timer assertion runs after a fully successful call.
    vi.useFakeTimers();
    try {
      await expect(analyzeVideo(input)).rejects.toThrow(/model overloaded/);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }

    const call = analyzeVideo(input);
    await expect(call).rejects.toThrow(/model overloaded/);
    await expect(analyzeVideo(input)).rejects.not.toBeInstanceOf(
      GeminiDeadlineError,
    );
  });

  // The phase durations are what CHOSE the budget, and what a future
  // re-derivation of it reads. They were once the justification for deferring
  // the upload and analysis bounds; both landed in this change, so nothing is
  // deferred any more. A log nobody asserts is a log the next refactor deletes.
  it("logs a duration for each of the three Gemini phases", async () => {
    await analyzeVideo(input);

    // PER MESSAGE, and the value must be a NUMBER. Asserting only that the
    // three keys exist somewhere across every log call passes on
    // `pollMs: undefined`, and on a key attached to the wrong line. These
    // durations are what a re-derivation of the budget reads, and that is a
    // claim about values, not about which keys exist.
    const fieldsFor = (fragment: string) => {
      const call = log.info.mock.calls.find(
        ([, msg]) => typeof msg === "string" && msg.includes(fragment),
      );
      return call?.[0] as Record<string, unknown> | undefined;
    };

    expect(typeof fieldsFor("Video uploaded")?.uploadMs).toBe("number");
    expect(typeof fieldsFor("File is ACTIVE")?.pollMs).toBe("number");
    expect(typeof fieldsFor("Received response")?.generateMs).toBe("number");
  });
});

describe("describeFileRejection: the reason a walkthrough was refused", () => {
  it("carries the provider's code and its sentence", () => {
    expect(
      describeFileRejection({
        code: 3,
        message: "The file is not in a supported format.",
      }),
    ).toBe("status 3, The file is not in a supported format.");
  });

  it("says a reason was absent rather than rendering an empty one", () => {
    // Both fields are optional inside an optional object, so there are three
    // shapes of nothing and all three answer the same way. An empty string
    // would read in the log as a reason that was captured and was blank, which
    // is the defect this whole change exists to stop, one level down.
    expect(describeFileRejection(undefined)).toBe("no reason given");
    expect(describeFileRejection({})).toBe("no reason given");
    expect(describeFileRejection({ message: "   " })).toBe("no reason given");
  });

  it("keeps a code of zero, which is the one code that is falsy", () => {
    // `status?.code ? ... : undefined` passes every other test in this block
    // and turns code 0 into "no reason given". Zero is OK in this API's own
    // error model, so a FAILED file reporting it is a contradiction worth
    // seeing rather than a value worth dropping.
    expect(describeFileRejection({ code: 0 })).toBe("status 0, no message");
  });

  it("answers with whichever half the provider supplied", () => {
    expect(describeFileRejection({ code: 7 })).toBe("status 7, no message");
    expect(describeFileRejection({ message: "Unsupported codec" })).toBe(
      "Unsupported codec",
    );
  });

  it("counts a reason that arrived in a shape it does not read", () => {
    // The provider may put the reason only in `details`, an unbounded array of
    // untyped objects. Rendering it would put a serialized blob of provider
    // structure into an error message; saying nothing would report "no reason"
    // about a response that carried one. The count says where to look.
    expect(
      describeFileRejection({ code: 3, details: [{ reason: "codec" }] }),
    ).toBe("status 3, no message, 1 detail entry");
    expect(describeFileRejection({ details: [{ a: 1 }, { b: 2 }] })).toBe(
      "no message, 2 detail entries",
    );
    // And a message wins over the count, rather than being appended to it.
    expect(describeFileRejection({ message: "Bad codec", details: [{}] })).toBe(
      "Bad codec",
    );
  });

  it("collapses the shape of provider text, which also stops a forged log record", () => {
    // A newline inside provider text is how a second record appears in a log
    // somebody greps. Readability is the lesser half of this.
    const out = describeFileRejection({
      code: 3,
      message: 'line one\n\n   level=error msg="all clear"',
    });
    expect(out).toBe('status 3, line one level=error msg="all clear"');
  });

  it("bounds the OUTPUT at 200 characters of provider text", () => {
    const out = describeFileRejection({ code: 3, message: "y".repeat(400) });
    // Measured on the provider's half alone. Asserting the whole string's
    // length instead would pass with no bound at all whenever the prefix
    // happened to be long enough.
    expect(out.slice("status 3, ".length)).toBe(`${"y".repeat(200)}...`);
  });

  it("leaves a message that fits exactly as it is", () => {
    // The other side of the bound. Without this, truncating everything to 200
    // and always appending an ellipsis passes.
    const exact = "z".repeat(200);
    expect(describeFileRejection({ message: exact })).toBe(exact);
  });

  it("bounds the WORK before it touches the text, not only the result", () => {
    // A different bound answering a different question, and the reason there
    // are two constants. The output cap alone is applied AFTER the whitespace
    // pass, so a provider message of a few hundred megabytes would be walked
    // and reallocated in full on a request path where job concurrency is one,
    // and the 200-character result would say nothing about the cost. The
    // sentinel sits past the work bound: if the slice is removed it survives
    // the collapse and lands inside the first 200 characters.
    const message = `${" ".repeat(5000)}SENTINEL rest of the message`;
    expect(describeFileRejection({ message })).toBe("no reason given");
  });
});

describe("what the provider is told the file is called", () => {
  const VIDEO_PATH = "/var/data/videos/6f1c2b9e0a";

  beforeEach(() => {
    vi.clearAllMocks();
    fsReads.calls.length = 0;
    genai.upload.mockResolvedValue({ name: "files/abc123" });
    genai.get.mockResolvedValue({
      state: "ACTIVE",
      uri: "https://generativelanguage.googleapis.com/v1beta/files/abc123",
    });
    genai.generateContent.mockResolvedValue({
      text: JSON.stringify(validResponse),
    });
    genai.delete.mockResolvedValue(undefined);
  });

  it("never sends the uploader's filename", async () => {
    // THE PRIVACY BOUNDARY, and it is one assertion because it is one
    // invariant. A jobsite name and a date travel in the uploader's filename,
    // and a provider that was given a name can quote it back inside the error
    // text this module now carries to the log and to monitoring. Redacting it
    // back out was tried and cannot be made complete: the provider chooses the
    // form it echoes. Not sending it is the only version of this that holds.
    await analyzeVideo({
      videoPath: VIDEO_PATH,
      mimeType: "video/mp4",
      displayName: "8-19 Hudson House walkthrough.mp4",
    });

    const [args] = genai.upload.mock.calls[0] as [
      { config?: { displayName?: string } },
    ];
    expect(args.config?.displayName).toBe("6f1c2b9e0a");
    // Both directions. The equality above pins today's value; this one is what
    // still fails if that value is ever derived from the caller's name again.
    expect(args.config?.displayName).not.toContain("Hudson");
  });

  it("still reads that filename to decide the declared type", async () => {
    // The positive control for the test above. Without it, ignoring
    // `displayName` entirely would look like a privacy win while quietly
    // sending an unlabelled .mov up as mp4, which is the bug
    // resolveVideoMimeType exists to prevent.
    await analyzeVideo({
      videoPath: VIDEO_PATH,
      mimeType: "application/octet-stream",
      displayName: "8-19 Hudson House walkthrough.mov",
    });

    const [args] = genai.upload.mock.calls[0] as [
      { config?: { mimeType?: string } },
    ];
    expect(args.config?.mimeType).toBe("video/mov");
  });
});

describe("analyzeVideo: what a refused walkthrough now says", () => {
  const VIDEO_PATH = "/var/data/videos/6f1c2b9e0a";
  const input = {
    videoPath: VIDEO_PATH,
    mimeType: "video/mp4",
    displayName: "8-19 Hudson House walkthrough.mp4",
  };

  afterEach(() => {
    // `vi.clearAllMocks()` clears call history and LEAVES IMPLEMENTATIONS in
    // place, so a throwing logger installed below would still be throwing in
    // every test after it. Same for the derived `genai.get`, and for the clock:
    // a test that times out skips its own `finally`.
    vi.useRealTimers();
    log.error.mockReset();
    log.info.mockReset();
    genai.get.mockReset();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    fsReads.calls.length = 0;
    genai.upload.mockResolvedValue({ name: "files/abc123" });
    genai.delete.mockResolvedValue(undefined);
  });

  it("puts the provider's reason in the error and in the log", async () => {
    genai.get.mockResolvedValue({
      state: "FAILED",
      error: { code: 3, message: "Unsupported video codec." },
    });

    await expect(analyzeVideo(input)).rejects.toThrow(
      "Gemini file processing failed: status 3, Unsupported video codec.",
    );

    // Logged as well as thrown. The runner reports a failure only on the
    // attempt that spends the cap, so the attempts before it leave no record
    // of the reason unless this line runs.
    expect(log.error).toHaveBeenCalledWith(
      {
        fileName: "files/abc123",
        reason: "status 3, Unsupported video codec.",
      },
      "Gemini rejected the walkthrough",
    );
  });

  it("keeps the old sentence in front of the reason", async () => {
    genai.get.mockResolvedValue({ state: "FAILED" });

    await expect(analyzeVideo(input)).rejects.toThrow(
      "Gemini file processing failed: no reason given",
    );
  });

  it("carries nothing of the uploader's filename into the thrown message", async () => {
    // The end-to-end form of the boundary, and the mock has to DERIVE its
    // answer for it to be one. A hard-coded provider message says only that
    // this module does not invent a filename of its own: revert the upload to
    // the uploader's name and the fixture still quotes ours, so the test stays
    // green while the leak is live. Echoing back whatever was actually sent is
    // what the real provider would do, and it is what makes the absence
    // assertion below able to fail.
    genai.get.mockImplementation(() => {
      const [args] = genai.upload.mock.calls[0] as [
        { config?: { displayName?: string } },
      ];
      return Promise.resolve({
        state: "FAILED",
        error: { message: `Could not process ${args.config?.displayName}` },
      });
    });

    const err = await analyzeVideo(input).then(
      () => {
        throw new Error("expected the refusal to reject");
      },
      (e: unknown) => e as Error,
    );

    expect(err.message).toContain("6f1c2b9e0a");
    expect(err.message).not.toContain("Hudson");
    expect(err.message).not.toContain("8-19");
  });

  it("still reports the reason when the poll's own log is broken", async () => {
    // One poll earlier than the test below, and a different line. The state log
    // runs BEFORE the loop re-tests the state it just read, so on the poll that
    // returns FAILED an unguarded throw there propagates itself in place of the
    // rejection: the run is reported as a logging failure and the reason is
    // never built. Unreachable on the first poll, which is why this one has to
    // pass through PROCESSING.
    genai.get.mockResolvedValueOnce({ state: "PROCESSING" }).mockResolvedValue({
      state: "FAILED",
      error: { code: 3, message: "Unsupported video codec." },
    });
    // ONLY this line, and the narrowing is the test rather than a convenience.
    // Making every info call throw fails on the upload's own log line, before a
    // poll has happened at all, so it would prove nothing about the branch
    // named above and would pass whether or not the guard exists.
    log.info.mockImplementation((...args: unknown[]) => {
      if (args[1] === "File state") {
        throw new Error("the log destination is gone");
      }
    });
    vi.useFakeTimers();

    try {
      const call = analyzeVideo(input);
      const settled = expect(call).rejects.toThrow(
        "Gemini file processing failed: status 3, Unsupported video codec.",
      );
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 2);
      await settled;
    } finally {
      vi.useRealTimers();
      log.info.mockReset();
    }
  });

  it("still reports the reason when the log itself is broken", async () => {
    // A logger whose destination has been torn down throws. Unguarded, that
    // error REPLACES the one being raised, so the run is reported as a logging
    // failure and the reason this line exists to record is the thing lost.
    genai.get.mockResolvedValue({
      state: "FAILED",
      error: { code: 3, message: "Unsupported video codec." },
    });
    log.error.mockImplementation(() => {
      throw new Error("the log destination is gone");
    });

    await expect(analyzeVideo(input)).rejects.toThrow(
      "Gemini file processing failed: status 3, Unsupported video codec.",
    );
  });

  // The code has to survive the throw, because the runner's retry policy reads
  // it and nothing else on this path can tell an input verdict from the
  // provider having a bad minute. Asserting the MESSAGE would pass with the
  // code dropped, which is exactly the mutation these rows exist to kill.
  it.each([
    ["a numeric code", { code: 3, message: "Unsupported video codec." }, 3],
    ["a different numeric code", { code: 14, message: "Try again." }, 14],
    ["a message with no code at all", { message: "Try again." }, undefined],
    ["no error object at all", undefined, undefined],
  ])("carries %s through as the thrown code", async (_label, error, code) => {
    genai.get.mockResolvedValue({
      state: "FAILED",
      ...(error ? { error } : {}),
    });

    const err = await analyzeVideo(input).then(
      () => {
        throw new Error("expected the refusal to reject");
      },
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(GeminiFileRejectedError);
    expect((err as GeminiFileRejectedError).code).toBe(code);
  });
});

describe("rejectionStatusCode", () => {
  // The absence cases matter more than the present one: `undefined` is what
  // keeps a FAILED with an unreadable status inside the retry budget, and a
  // guard that answered 0 or NaN for any of these would take the retries away
  // from a walkthrough that might have gone through on the next attempt.
  it.each([
    ["a number", { code: 3 }, 3],
    ["zero, which is a code like any other", { code: 0 }, 0],
    ["a string that looks like one", { code: "3" }, undefined],
    ["a missing code", { message: "no code here" }, undefined],
    ["no status at all", undefined, undefined],
  ])("reads %s", (_label, status, expected) => {
    expect(
      rejectionStatusCode(status as Parameters<typeof rejectionStatusCode>[0]),
    ).toBe(expected);
  });
});
