import { describe, it, expect } from "vitest";
import { formatCalendarDay } from "./calendar-day";

describe("formatCalendarDay", () => {
  it("renders the day the server resolved", () => {
    expect(formatCalendarDay("2026-08-07")).toBe("August 7, 2026");
  });

  it("does NOT shift the day, which parsing through Date would", () => {
    // The whole reason this file exists rather than a one-line date-fns call.
    // `format(new Date("2026-08-07"), "PPP")` parses UTC midnight and renders
    // it in the viewer's zone: August 6 in every US timezone, including the one
    // every user of this tool is in. That is the exact defect the server-side
    // work removes, reintroduced on the other side of the wire.
    expect(formatCalendarDay("2026-08-07")).toBe("August 7, 2026");
    expect(formatCalendarDay("2026-01-01")).toBe("January 1, 2026");
    expect(formatCalendarDay("2026-12-31")).toBe("December 31, 2026");
  });

  it("strips the leading zero from the day", () => {
    expect(formatCalendarDay("2026-03-09")).toBe("March 9, 2026");
  });

  it.each([[null], [undefined], [""]])("returns null for %s", (day) => {
    expect(formatCalendarDay(day)).toBeNull();
  });

  it("returns null rather than rendering a day that does not exist", () => {
    // The bound used to be `dayOfMonth > 31`, which accepts these. This
    // function does not throw, so the finding card would simply have shown
    // "February 31, 2026" and read as bad data in the report rather than as a
    // bug here. Found by CodeRabbit, after codex found the identical hole on
    // the server: same defect, two surfaces.
    expect(formatCalendarDay("2026-02-31")).toBeNull();
    expect(formatCalendarDay("2026-04-31")).toBeNull();
    expect(formatCalendarDay("2026-02-30")).toBeNull();
    expect(formatCalendarDay("2026-13-01")).toBeNull();
    expect(formatCalendarDay("2026-00-10")).toBeNull();
    expect(formatCalendarDay("2026-08-00")).toBeNull();
  });

  it("still accepts a real leap day", () => {
    // The obvious over-correction rejects February 29 outright.
    expect(formatCalendarDay("2028-02-29")).toBe("February 29, 2028");
    expect(formatCalendarDay("2026-02-29")).toBeNull();
    expect(formatCalendarDay("2000-02-29")).toBe("February 29, 2000");
    expect(formatCalendarDay("1900-02-29")).toBeNull();
  });

  it("returns null for anything that is not a bare calendar day", () => {
    expect(formatCalendarDay("2026-8-07")).toBeNull();
    expect(formatCalendarDay("2026-08-07T00:00:00Z")).toBeNull();
    expect(formatCalendarDay("August 7, 2026")).toBeNull();
    expect(formatCalendarDay("not a day")).toBeNull();
  });
});
