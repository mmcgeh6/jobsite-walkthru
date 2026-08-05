import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import {
  analyzeVideo,
  resolveVideoMimeType,
  toDisplayName,
  GeminiReportResultSchema,
  GeminiFindingSchema,
  RESPONSE_SCHEMA,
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
    expect(resolveVideoMimeType("video/quicktime; charset=binary")).toBe(
      "video/mov",
    );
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
        displayName: "walkthrough.mov",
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
