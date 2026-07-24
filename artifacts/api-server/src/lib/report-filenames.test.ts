import { describe, it, expect } from "vitest";
import {
  slugifyProjectName,
  pdfStorageFilename,
  pdfDownloadFilename,
} from "./report-filenames";

describe("pdfStorageFilename", () => {
  it("builds a storage name from the report id and slug", () => {
    expect(pdfStorageFilename(1, "136 30th")).toBe(
      "report-1-136-30th-site-readiness.pdf",
    );
  });

  it("gives two reports with the same project name different files", () => {
    // The whole bug: without the id prefix these two collide and the second
    // write silently overwrites the first.
    expect(pdfStorageFilename(1, "136 30th")).not.toBe(
      pdfStorageFilename(2, "136 30th"),
    );
    expect(pdfStorageFilename(2, "136 30th")).toBe(
      "report-2-136-30th-site-readiness.pdf",
    );
  });

  it("stays unique when the name sanitizes to empty", () => {
    expect(pdfStorageFilename(3, "!!!")).toBe("report-3-site-readiness.pdf");
  });

  it("handles a null project name", () => {
    expect(pdfStorageFilename(4, null)).toBe("report-4-site-readiness.pdf");
  });

  it("strips separators so the name cannot become a path", () => {
    expect(pdfStorageFilename(5, "A/B: C")).toBe(
      "report-5-ab-c-site-readiness.pdf",
    );
  });

  it("never yields a traversable path for a hostile input", () => {
    const name = pdfStorageFilename(9, "../../etc/passwd");
    expect(name).not.toMatch(/[/\\]/);
    expect(name).not.toContain("..");
  });
});

describe("pdfDownloadFilename", () => {
  it("keeps the pretty, project-based name for the normal case", () => {
    expect(pdfDownloadFilename(1, "136 30th")).toBe(
      "136-30th-site-readiness.pdf",
    );
  });

  it("falls back to the report id when the name has no usable characters", () => {
    expect(pdfDownloadFilename(3, "!!!")).toBe("report-3-site-readiness.pdf");
  });
});

describe("slugifyProjectName", () => {
  it("trims surrounding whitespace and leaves no leading or trailing dash", () => {
    expect(slugifyProjectName("  spaced  out  ")).toBe("spaced-out");
  });

  it("strips a leading dash-producing prefix", () => {
    expect(slugifyProjectName("— 136 30th")).toBe("136-30th");
  });

  it("returns an empty string when nothing survives sanitization", () => {
    expect(slugifyProjectName("!!!")).toBe("");
    expect(slugifyProjectName(null)).toBe("");
  });
});
