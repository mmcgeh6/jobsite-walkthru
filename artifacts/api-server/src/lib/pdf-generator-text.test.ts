import { describe, it, expect } from "vitest";
import { revisionLine, findingHeading } from "./pdf-generator";

// What this file protects: the two strings a general contractor actually reads
// off the page, both of which shipped untested.
//
// pdf-generator.test.ts covers the status colour map and nothing else, because
// asserting on rendered PDF bytes needs a harness nobody wanted to build. These
// two are pure functions precisely so that stops being an excuse: the revision
// line is the user-visible payoff of the whole editing feature, and the finding
// heading is where the id-versus-position change lands in front of a reader.

describe("revisionLine", () => {
  it("says Generated on an unedited report", () => {
    expect(
      revisionLine({
        revision: 1,
        updatedAt: new Date("2026-02-01T12:00:00Z"),
      }),
    ).toBe("Revision 1  |  Generated February 1, 2026");
  });

  it("says Updated once the report has been edited", () => {
    expect(
      revisionLine({
        revision: 3,
        updatedAt: new Date("2026-03-15T12:00:00Z"),
      }),
    ).toBe("Revision 3  |  Updated March 15, 2026");
  });

  it("prints the revision even when it is 1", () => {
    // Omitting it there would read tidier and would mean a GC who has only ever
    // received unedited reports has no idea the documents are versioned, so the
    // first "Revision 2" they get would not obviously supersede what they hold.
    expect(revisionLine({ revision: 1, updatedAt: new Date() })).toMatch(
      /^Revision 1\b/,
    );
  });

  it("dates the document by the EDIT, never by the render", () => {
    // The one that matters most, and the one a regression would be silent
    // about. Rendering is lazy and happens on download, which can be months
    // after the edit: stamping `new Date()` would date the document by when
    // somebody last clicked a button, so two GCs downloading the same unchanged
    // revision on different days would hold papers claiming different dates.
    //
    // updatedAt is deliberately far in the past relative to any run of this
    // test, so a regression to render-time stamping cannot coincidentally pass.
    const line = revisionLine({
      revision: 2,
      updatedAt: new Date("2021-06-09T12:00:00Z"),
    });

    expect(line).toBe("Revision 2  |  Updated June 9, 2021");
    expect(line).not.toContain(String(new Date().getFullYear()));
  });

  it("dates the document by the JOBSITE's day, not the server's", () => {
    // Cards 86bb8wxjp/86bb8wxbu. 2026-08-08T01:30Z is 8:30pm on the 7th in
    // Houston. This line used to call toLocaleDateString with no timeZone,
    // which reads the process clock, and the Dockerfile sets no TZ: production
    // is UTC. So every report generated in a Texas evening printed tomorrow's
    // date, on a document a general contractor reads as "when was this looked
    // at". Shipped for months; found by reading the code, not by a report.
    expect(
      revisionLine({
        revision: 1,
        updatedAt: new Date("2026-08-08T01:30:00Z"),
      }),
    ).toBe("Revision 1  |  Generated August 7, 2026");
  });

  it("crosses new year with the jobsite rather than with UTC", () => {
    // 6:30pm on New Year's Eve in Houston is already January 1st in UTC, so a
    // regression here misfiles the report by a YEAR, not just a day.
    expect(
      revisionLine({
        revision: 2,
        updatedAt: new Date("2027-01-01T00:30:00Z"),
      }),
    ).toBe("Revision 2  |  Updated December 31, 2026");
  });

  it("distinguishes two revisions of one report on the same day", () => {
    // The entire reason this line exists. The old header printed "Report
    // Generated: <date>", which is the same string on both.
    const day = new Date("2026-02-01T12:00:00Z");
    expect(revisionLine({ revision: 1, updatedAt: day })).not.toBe(
      revisionLine({ revision: 2, updatedAt: day }),
    );
  });
});

describe("findingHeading", () => {
  it("numbers findings by position, in upper case", () => {
    expect(
      findingHeading({
        displayOrder: 2,
        timestamp: "01:14",
        title: "Slab edge undercut",
      }),
    ).toBe("#2  01:14  |  SLAB EDGE UNDERCUT");
  });

  it("gives two findings in one report two different numbers", () => {
    // The bug the change fixed. The old renderer printed the model-supplied
    // finding id, which the model can repeat, so one report could contain two
    // findings both labelled "#3" and a GC asking about "#3" got an ambiguous
    // answer. displayOrder is positional and cannot collide.
    const first = findingHeading({
      displayOrder: 1,
      timestamp: "00:42",
      title: "First",
    });
    const second = findingHeading({
      displayOrder: 2,
      timestamp: "00:42",
      title: "Second",
    });

    expect(first).toMatch(/^#1\b/);
    expect(second).toMatch(/^#2\b/);
  });
});
