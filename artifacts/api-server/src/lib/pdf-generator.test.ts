import { describe, it, expect } from "vitest";
import { STATUS_COLORS, findingHeading } from "./pdf-generator";
import { GeminiFindingSchema } from "./gemini";
import { SITE_STATUSES } from "./status-vocabulary";

// What this file protects: the colour lookup in the client-facing PDF.
//
// It needs no PDF rendering harness, because the risk is not in the drawing, it
// is in the key set. `STATUS_COLORS[status] ?? [100, 100, 100]` is a lookup with
// a grey fallback, so a key that does not match the vocabulary is not a crash and
// was not, until this file, a type error either. It is a report that reaches the
// general contractor with every COMPLETE finding rendered grey, and nothing
// anywhere reporting it.
//
// Raised by two independent reviewers, both of whom demonstrated it: renaming the
// COMPLETE key left typecheck clean and the whole suite green.

describe("STATUS_COLORS", () => {
  it("is keyed by exactly the statuses a finding can carry", () => {
    expect(Object.keys(STATUS_COLORS).sort()).toEqual(
      [...GeminiFindingSchema.shape.status.options].sort(),
    );
  });

  it("is keyed by exactly the agreed vocabulary", () => {
    expect(Object.keys(STATUS_COLORS).sort()).toEqual(
      [...SITE_STATUSES].sort(),
    );
  });

  // Named explicitly rather than covered by the key-set assertion above, because
  // a regression here would most likely re-add one of these two exact keys, and
  // an extra key is the one drift the sorted comparison would report as a
  // length mismatch rather than as the thing that actually happened.
  it("gives the retired vocabulary no colour of its own", () => {
    expect(STATUS_COLORS).not.toHaveProperty("NEEDS ATTENTION");
    expect(STATUS_COLORS).not.toHaveProperty("READY");
  });

  // The GC scans this page for what is blocking them. Amber and green sharing a
  // colour would be a legible report; red not being red would not be.
  it("keeps NOT READY visually distinct, and red", () => {
    const [r, g, b] = STATUS_COLORS["NOT READY"];
    expect(r).toBeGreaterThan(g);
    expect(r).toBeGreaterThan(b);
    expect(STATUS_COLORS["NOT READY"]).not.toEqual(
      STATUS_COLORS["PARTIALLY READY"],
    );
    expect(STATUS_COLORS["NOT READY"]).not.toEqual(STATUS_COLORS.COMPLETE);
  });
});

describe("findingHeading", () => {
  const base = { displayOrder: 3, title: "Missing handrail" };

  it("prints the timestamp and its separator for a finding taken from the video", () => {
    expect(findingHeading({ ...base, timestamp: "01:23" })).toBe(
      "#3  01:23  |  MISSING HANDRAIL",
    );
  });

  it("drops the separator WITH the timestamp on a manually added finding", () => {
    // A PM adding a finding by hand has no moment in the video to point at.
    // Every cheaper option prints something wrong on a document a general
    // contractor reads: interpolating null gives "#3  null  |  TITLE", and
    // dropping only the value leaves "#3    |  TITLE" with a stray pipe that
    // reads as a rendering fault.
    const heading = findingHeading({ ...base, timestamp: null });
    expect(heading).toBe("#3  MISSING HANDRAIL");
    expect(heading).not.toContain("|");
    expect(heading).not.toContain("null");
  });

  it("treats an empty timestamp the same as an absent one", () => {
    // The column is nullable now, but nothing stops an older row or a future
    // writer putting "" there, and "#3    |  TITLE" is the same bad output.
    expect(findingHeading({ ...base, timestamp: "" })).toBe(
      "#3  MISSING HANDRAIL",
    );
  });
});
