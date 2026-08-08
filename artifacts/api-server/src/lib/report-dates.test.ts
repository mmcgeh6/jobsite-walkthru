import { describe, it, expect } from "vitest";
import {
  REPORT_TIME_ZONE,
  calendarDayAt,
  formatCalendarDay,
  isPlausibleCaptureDay,
  resolveWalkthroughDate,
} from "./report-dates";

/**
 * The fixture the whole feature turns on.
 *
 * 2026-08-08T01:30:00Z is 8:30pm on 2026-08-07 in Houston. Every date on a
 * report has to call that day August 7, and the shipped renderer called it
 * August 8 because it formatted with no timeZone at all and production runs
 * UTC. One constant, asserted by every date surface, so the three dates on the
 * header cannot drift apart.
 */
const HOUSTON_EVENING = new Date("2026-08-08T01:30:00Z");

describe("calendarDayAt", () => {
  it("gives the jobsite's day, not the server's, for an evening walkthrough", () => {
    expect(calendarDayAt(HOUSTON_EVENING)).toBe("2026-08-07");
  });

  it("is the DIFFERENT day under UTC, which is the bug this exists to stop", () => {
    // Not a tautology: it pins that the timezone argument reaches the
    // formatter. If calendarDayAt silently ignored it, this and the assertion
    // above could not both hold.
    expect(calendarDayAt(HOUSTON_EVENING, "UTC")).toBe("2026-08-08");
  });

  it("defaults to the report timezone rather than the process timezone", () => {
    expect(calendarDayAt(HOUSTON_EVENING)).toBe(
      calendarDayAt(HOUSTON_EVENING, REPORT_TIME_ZONE),
    );
    expect(REPORT_TIME_ZONE).toBe("America/Chicago");
  });

  it("zero-pads month and day", () => {
    // `month: "numeric"` returns "8" and silently breaks the YYYY-MM-DD
    // contract every consumer of this string depends on, including the
    // string comparison in isPlausibleCaptureDay.
    expect(calendarDayAt(new Date("2026-01-05T18:00:00Z"))).toBe("2026-01-05");
  });

  it("handles a midday instant, where every timezone agrees", () => {
    expect(calendarDayAt(new Date("2026-08-07T17:00:00Z"))).toBe("2026-08-07");
  });

  it("crosses the year boundary with the jobsite, not with UTC", () => {
    // 6pm on New Year's Eve in Houston is already January 1st in UTC.
    const nye = new Date("2027-01-01T00:30:00Z");
    expect(calendarDayAt(nye)).toBe("2026-12-31");
    expect(calendarDayAt(nye, "UTC")).toBe("2027-01-01");
  });

  it("throws loudly on an invalid date rather than printing a wrong day", () => {
    expect(() => calendarDayAt(new Date("not a date"))).toThrow();
  });

  it("refuses a missing instant instead of quietly stamping today", () => {
    // Not defensive padding. `Intl.DateTimeFormat.formatToParts()` called with
    // undefined formats the CURRENT instant, so without this guard a caller
    // that lost the value gets today's date on a client's PDF and nothing
    // anywhere says so. Found by a test fixture that omitted `created_at`: the
    // assertion that broke was about field mapping, and the date it produced
    // was simply today, which read as correct.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(() => calendarDayAt(undefined as any)).toThrow(TypeError);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(() => calendarDayAt(null as any)).toThrow(TypeError);
    // A string that Date would happily accept is still not a Date.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(() => calendarDayAt("2026-08-07" as any)).toThrow(TypeError);
  });
});

describe("formatCalendarDay", () => {
  it("renders a calendar day the way a general contractor reads it", () => {
    expect(formatCalendarDay("2026-08-07")).toBe("August 7, 2026");
  });

  it("does NOT shift the day, which parsing through Date would", () => {
    // `new Date("2026-08-07")` is UTC midnight. Formatting that back in any
    // negative-offset zone returns August 6: the same defect as the one this
    // module fixes, one layer further down. This assertion is the guard.
    expect(formatCalendarDay("2026-08-07")).toContain("7");
    expect(formatCalendarDay("2026-08-07")).not.toContain("6,");
    expect(formatCalendarDay("2026-01-01")).toBe("January 1, 2026");
    expect(formatCalendarDay("2026-12-31")).toBe("December 31, 2026");
  });

  it("strips the leading zero from the day but never from the year", () => {
    expect(formatCalendarDay("2026-03-09")).toBe("March 9, 2026");
  });

  it("round-trips whatever calendarDayAt produces", () => {
    expect(formatCalendarDay(calendarDayAt(HOUSTON_EVENING))).toBe(
      "August 7, 2026",
    );
  });

  it.each([
    ["2026-8-07", "unpadded month"],
    ["26-08-07", "two-digit year"],
    ["2026-13-01", "month 13"],
    ["2026-00-01", "month 0"],
    ["2026-02-30", "day 30 in February"],
    ["2026-08-32", "day 32"],
    ["2026-08-00", "day 0"],
    ["", "empty"],
    ["August 7, 2026", "already formatted"],
    ["2026-08-07T00:00:00Z", "a full instant"],
  ])("rejects %s (%s) rather than printing something wrong", (day) => {
    expect(() => formatCalendarDay(day)).toThrow();
  });
});

describe("isPlausibleCaptureDay", () => {
  const now = new Date("2026-08-08T14:00:00Z");

  it("accepts a walkthrough filmed days before the upload", () => {
    expect(isPlausibleCaptureDay("2026-07-30", now)).toBe(true);
  });

  it("accepts today", () => {
    expect(isPlausibleCaptureDay("2026-08-08", now)).toBe(true);
  });

  it("rejects the epoch, which is what an empty container tag decodes to", () => {
    expect(isPlausibleCaptureDay("1970-01-01", now)).toBe(false);
  });

  it("rejects a date in the future", () => {
    expect(isPlausibleCaptureDay("2027-01-01", now)).toBe(false);
  });

  it("tolerates one day ahead, for a camera clock running fast", () => {
    // The jobsite day at `now` is 2026-08-08, so 08-09 is the tolerance and
    // 08-10 is past it.
    expect(isPlausibleCaptureDay("2026-08-09", now)).toBe(true);
    expect(isPlausibleCaptureDay("2026-08-10", now)).toBe(false);
  });

  it("measures 'today' at the jobsite, not in UTC", () => {
    // 01:30Z is still 2026-08-07 in Houston, so 08-08 is the one-day
    // tolerance and 08-09 is beyond it. Under UTC reasoning both would pass.
    expect(isPlausibleCaptureDay("2026-08-08", HOUSTON_EVENING)).toBe(true);
    expect(isPlausibleCaptureDay("2026-08-09", HOUSTON_EVENING)).toBe(false);
  });

  it("keeps its one-day tolerance across the DST fall-back", () => {
    // 2026-11-01 is the US fall-back, so that jobsite day is 25 hours long.
    // The tolerance used to be 24 hours of ELAPSED TIME, which at 05:30Z still
    // lands on 2026-11-01 in Chicago, so 2026-11-02 was rejected even though it
    // is genuinely one calendar day ahead. Once a year a camera clock running
    // slightly fast would silently lose its date. Found by CodeRabbit.
    const fallBack = new Date("2026-11-01T05:30:00Z");
    expect(calendarDayAt(fallBack)).toBe("2026-11-01");
    expect(isPlausibleCaptureDay("2026-11-02", fallBack)).toBe(true);
    expect(isPlausibleCaptureDay("2026-11-03", fallBack)).toBe(false);
  });

  it("carries the tolerance over a month and a year boundary", () => {
    const eom = new Date("2026-01-31T18:00:00Z");
    expect(isPlausibleCaptureDay("2026-02-01", eom)).toBe(true);
    expect(isPlausibleCaptureDay("2026-02-02", eom)).toBe(false);

    const eoy = new Date("2026-12-31T18:00:00Z");
    expect(isPlausibleCaptureDay("2027-01-01", eoy)).toBe(true);
    expect(isPlausibleCaptureDay("2027-01-02", eoy)).toBe(false);
  });

  it("rejects a malformed day rather than treating it as plausible", () => {
    expect(isPlausibleCaptureDay("not-a-day", now)).toBe(false);
    expect(isPlausibleCaptureDay("", now)).toBe(false);
  });

  it("rejects a day that is shaped right but does not exist", () => {
    // The guard used a SHAPE test, so February 30th passed it, reached
    // formatCalendarDay, and threw inside report generation. One malformed
    // video tag would have failed the whole report instead of falling back to
    // an empty on-site date: an optional feature taking down the core product.
    // Found by cross-model review, not by any test here.
    expect(isPlausibleCaptureDay("2026-02-30", now)).toBe(false);
    expect(isPlausibleCaptureDay("2026-13-01", now)).toBe(false);
    expect(isPlausibleCaptureDay("2026-04-31", now)).toBe(false);
    expect(isPlausibleCaptureDay("2026-00-10", now)).toBe(false);
  });

  it("still accepts a real leap day", () => {
    // The obvious over-correction is a rule that also rejects Feb 29. 2028 is
    // a leap year; 2026 is not.
    expect(
      isPlausibleCaptureDay("2028-02-29", new Date("2028-06-01T12:00:00Z")),
    ).toBe(true);
    expect(isPlausibleCaptureDay("2026-02-29", now)).toBe(false);
  });

  it("never hands formatCalendarDay something it will throw on", () => {
    // The invariant the two functions have to keep together, asserted directly
    // rather than inferred: anything the guard accepts must format.
    const candidates = [
      "2026-02-30",
      "2026-13-01",
      "2026-04-31",
      "2026-00-10",
      "2026-02-28",
      "2028-02-29",
      "2026-12-31",
      "2026-01-01",
      "1999-12-31",
    ];
    // The counter is the live recorder. Without it, an
    // isPlausibleCaptureDay that rejected EVERYTHING would satisfy this test
    // with zero assertions executed, and a green vacuous test is worse than no
    // test: it reads as coverage. Only 2 of the 9 candidates reach the
    // assertion under this `now`, so the loop was already close to empty.
    let accepted = 0;
    for (const day of candidates) {
      if (isPlausibleCaptureDay(day, now)) {
        accepted += 1;
        expect(() => formatCalendarDay(day)).not.toThrow();
      }
    }
    expect(accepted).toBeGreaterThan(0);
  });
});

describe("resolveWalkthroughDate", () => {
  it("prefers the video file over what the PM said out loud", () => {
    // The card's central claim. The file is there whether or not anybody
    // remembered to narrate a date, and it cannot mis-hear.
    expect(resolveWalkthroughDate("2026-07-30", "July 29th")).toBe(
      "July 30, 2026",
    );
  });

  it("falls back to the narrated date when the file carries none", () => {
    // The behaviour that shipped before this card, preserved exactly. An
    // iPhone upload that strips container metadata lands here, and the PM sees
    // no change at all.
    expect(resolveWalkthroughDate(null, "July 29th")).toBe("July 29th");
  });

  it("returns null when neither source has one, never the upload date", () => {
    // The upload date is the one wrong answer that looks right: it is always
    // available, always plausible, and days off. A blank prompts the PM to fix
    // it; a wrong date does not.
    expect(resolveWalkthroughDate(null, null)).toBeNull();
  });

  it("formats the file's day for a reader rather than storing YYYY-MM-DD", () => {
    // The column is free text printed verbatim onto the PDF, and a narrated
    // date reads as prose. Storing the ISO form would make two reports side by
    // side look like different products.
    expect(resolveWalkthroughDate("2026-01-05", null)).toBe("January 5, 2026");
  });

  it("does not treat an empty string from the file as a date", () => {
    expect(resolveWalkthroughDate("", "July 29th")).toBe("July 29th");
  });
});
