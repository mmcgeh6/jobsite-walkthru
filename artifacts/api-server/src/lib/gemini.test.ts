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
//
// `new GoogleGenAI(...)` against a vi.fn that returns an object works because
// `new` yields the returned object when the constructor returns one.
const genai = vi.hoisted(() => ({
  upload: vi.fn(),
  get: vi.fn(),
  generateContent: vi.fn(),
  remove: vi.fn(),
}));

vi.mock("@google/genai", () => ({
  GoogleGenAI: vi.fn(() => ({
    files: { upload: genai.upload, get: genai.get, delete: genai.remove },
    models: { generateContent: genai.generateContent },
  })),
}));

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

  it.each(AGREED_STATUSES)("accepts %s for both a finding and the report", (status) => {
    const result = GeminiReportResultSchema.safeParse({
      ...validResponse,
      overall_status: status,
      findings: [{ ...validResponse.findings[0], status }],
    });
    expect(result.success).toBe(true);
  });

  // The retired vocabulary specifically, not just "some invalid string". A
  // regression here would most likely reintroduce one of these two exact values,
  // and both would otherwise sail through as plausible-looking data.
  it.each(["NEEDS ATTENTION", "READY"])("rejects the retired status %s", (retired) => {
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
  });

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
    const properties = RESPONSE_SCHEMA.properties as Record<string, { enum?: string[] }>;
    const findingProperties = (
      RESPONSE_SCHEMA.properties.findings as {
        items: { properties: Record<string, { enum?: string[] }> };
      }
    ).items.properties;

    const reportStatuses = GeminiReportResultSchema.shape.overall_status.options;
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

// How the video reaches Gemini, which is a memory question rather than a
// correctness one.
//
// The upload used to be `fs.readFileSync` into a Buffer, then `new Blob([buf])`,
// which copies. multer accepts up to 500MB, so one upload could hold roughly a
// gigabyte resident on a Standard 2GB instance that is also the web server and
// the health check. ADR 0001 called this R3.
//
// The SDK's `file` parameter is typed `string | Blob` and streams from disk when
// given a path, so the fix is to hand it the path. These tests exist to stop the
// buffering coming back, and they are written so that no version which reads the
// file itself can pass them.
describe("analyzeVideo: how the video reaches Gemini", () => {
  const VIDEO_PATH = "/var/data/videos/6f1c2b9e0a";

  beforeEach(() => {
    vi.clearAllMocks();
    genai.upload.mockResolvedValue({ name: "files/abc123" });
    genai.get.mockResolvedValue({
      state: "ACTIVE",
      uri: "https://generativelanguage.googleapis.com/v1beta/files/abc123",
    });
    genai.generateContent.mockResolvedValue({
      text: JSON.stringify(validResponse),
    });
    genai.remove.mockResolvedValue(undefined);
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
  // Not sufficient on its own: cross-model review pointed out that a read
  // guarded by `fs.existsSync` slips past this one. That is what the next test
  // is for.
  it("never opens the video itself: it works on a path that is not on disk", async () => {
    const missing = path.join(
      os.tmpdir(),
      "gemini-streaming-test-no-such-dir",
      "walkthrough.mov",
    );
    // Guard the guard. If this file ever existed the test would pass for the
    // wrong reason and prove nothing.
    expect(fs.existsSync(missing)).toBe(false);

    await expect(
      analyzeVideo({
        videoPath: missing,
        mimeType: "video/mp4",
        displayName: "walkthrough.mp4",
      }),
    ).resolves.toMatchObject({ overall_status: "PARTIALLY READY" });
  });

  // The load-bearing one, and deliberately run against a file that DOES exist.
  //
  // Pointing this at a missing path would make it fail by ENOENT, the same way
  // the test above does, which proves nothing about the spies: a `vi.spyOn` that
  // failed to intercept the module's `fs` binding would then sit green forever
  // and assert nothing. With a real file, a buffering implementation reads it
  // successfully and the only thing that can fail is the assertion itself.
  //
  // All four read entry points, not just readFileSync. Cross-model review found
  // the gap in an earlier version of this test: it watched readFileSync alone,
  // so `if (fs.existsSync(p)) await fs.promises.readFile(p)` buffered the whole
  // video and passed every assertion here. `fs.promises.readFile` is the same
  // function object as `fs/promises`'s export on Node 22 (checked, not assumed),
  // so one spy covers both import styles.
  //
  // What this proves, stated no wider than it is: nothing in analyzeVideo pulls
  // the video's bytes in through these four APIs. An implementation determined
  // to buffer could still reach for a raw file descriptor, and no unit test in
  // jsdom-free node is going to stop that. The real ceiling on this guarantee is
  // the memory measurement in QA, on a real upload.
  it("does not read the video through fs, even when the file is there", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-stream-"));
    const realVideo = path.join(dir, "walkthrough.mp4");
    fs.writeFileSync(realVideo, Buffer.from("not really a video, but readable"));

    const spies = {
      readFileSync: vi.spyOn(fs, "readFileSync"),
      readFile: vi.spyOn(fs, "readFile"),
      "promises.readFile": vi.spyOn(fs.promises, "readFile"),
      createReadStream: vi.spyOn(fs, "createReadStream"),
    };

    try {
      await analyzeVideo({
        videoPath: realVideo,
        mimeType: "video/mp4",
        displayName: "walkthrough.mp4",
      });

      const touchedTheVideo = Object.entries(spies)
        .filter(([, spy]) =>
          spy.mock.calls.some(([target]) => target === realVideo),
        )
        .map(([name]) => name);

      // Named rather than a bare boolean, so a failure says WHICH door was used
      // instead of only that one was.
      expect(touchedTheVideo).toEqual([]);
    } finally {
      for (const spy of Object.values(spies)) spy.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
