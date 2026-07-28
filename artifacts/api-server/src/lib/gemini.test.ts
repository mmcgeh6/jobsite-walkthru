import { describe, it, expect } from "vitest";
import {
  resolveVideoMimeType,
  toDisplayName,
  GeminiReportResultSchema,
  RESPONSE_SCHEMA,
} from "./gemini";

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
      status: "NEEDS ATTENTION",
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
