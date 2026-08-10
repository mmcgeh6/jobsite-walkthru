import { describe, it, expect } from "vitest";
import { resolveOwnedScreenshotPath } from "./screenshots";

describe("resolveOwnedScreenshotPath", () => {
  const findings = [
    { screenshotPath: "/var/data/uploads/screenshots/report_100/frame_1.jpg" },
    { screenshotPath: "/var/data/uploads/screenshots/report_100/frame_2.jpg" },
  ];

  it("returns the stored path of the finding that owns the requested file", () => {
    expect(resolveOwnedScreenshotPath(findings, "frame_2.jpg")).toBe(
      "/var/data/uploads/screenshots/report_100/frame_2.jpg",
    );
  });

  it("returns null when no finding owns the requested file (the cross-report case)", () => {
    // frame_1.jpg exists for OTHER reports, but this report's findings don't
    // include it — so a request scoped to this report must not resolve it.
    const otherReportFindings = [
      {
        screenshotPath: "/var/data/uploads/screenshots/report_200/frame_9.jpg",
      },
    ];
    expect(
      resolveOwnedScreenshotPath(otherReportFindings, "frame_1.jpg"),
    ).toBeNull();
  });

  it("ignores findings that have no screenshot", () => {
    const withNulls = [
      { screenshotPath: null },
      {
        screenshotPath: "/var/data/uploads/screenshots/report_100/frame_1.jpg",
      },
    ];
    expect(resolveOwnedScreenshotPath(withNulls, "frame_1.jpg")).toBe(
      "/var/data/uploads/screenshots/report_100/frame_1.jpg",
    );
  });

  it("matches on the basename, not on a filename appearing mid-path", () => {
    const nested = [
      {
        screenshotPath: "/var/data/uploads/screenshots/frame_1.jpg/frame_2.jpg",
      },
    ];
    // "frame_1.jpg" appears as a directory segment, but the owned file is
    // frame_2.jpg — matching by basename must not resolve frame_1.jpg here.
    expect(resolveOwnedScreenshotPath(nested, "frame_1.jpg")).toBeNull();
    expect(resolveOwnedScreenshotPath(nested, "frame_2.jpg")).toBe(
      "/var/data/uploads/screenshots/frame_1.jpg/frame_2.jpg",
    );
  });

  it("returns null for a report with no findings", () => {
    expect(resolveOwnedScreenshotPath([], "frame_1.jpg")).toBeNull();
  });
});
