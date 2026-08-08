import { describe, it, expect } from "vitest";
import { resolveCreationDay } from "./video-creation-date";

/** 2026-08-08T14:00Z. The jobsite day is 2026-08-08. */
const NOW = new Date("2026-08-08T14:00:00Z");

/** What ffprobe actually prints for the two tags, prefix and all. */
function probeOutput(tags: Record<string, string>): string {
  return (
    Object.entries(tags)
      .map(([k, v]) => `TAG:${k}=${v}`)
      .join("\n") + "\n"
  );
}

describe("resolveCreationDay", () => {
  it("reads the TAG: prefix ffprobe actually emits", () => {
    // The whole test file turns on this. `-show_entries format_tags=...`
    // prints `TAG:creation_time=...`, not `creation_time=...`. A parser
    // written for the unprefixed form returns null for EVERY video, and the
    // null fallback (empty on-site date) makes that failure invisible: the
    // feature just never fires and nothing logs an error.
    expect(
      resolveCreationDay(
        probeOutput({ creation_time: "2026-07-30T15:12:33.000000Z" }),
        NOW,
      ),
    ).toBe("2026-07-30");
  });

  it("prefers Apple's tag, which carries the camera's own UTC offset", () => {
    // 2026-07-31T01:12:33Z is 2026-07-30 in Houston, and Apple already says
    // so. Both tags describe the same instant; only one knows where it was.
    const day = resolveCreationDay(
      probeOutput({
        creation_time: "2026-07-31T01:12:33.000000Z",
        "com.apple.quicktime.creationdate": "2026-07-30T20:12:33-0500",
      }),
      NOW,
    );
    expect(day).toBe("2026-07-30");
  });

  it("takes Apple's date part literally, even outside Central time", () => {
    // A camera in Tokyo says 09:00 on the 30th at +0900. That IS the local
    // calendar day where the video was shot, which is the question being
    // asked. Converting it into Chicago would answer a different one and
    // return the 29th.
    expect(
      resolveCreationDay(
        probeOutput({
          "com.apple.quicktime.creationdate": "2026-07-30T09:00:00+0900",
        }),
        new Date("2026-07-31T00:00:00Z"),
      ),
    ).toBe("2026-07-30");
  });

  it("converts a bare UTC creation_time into the jobsite's day", () => {
    // 01:30Z on the 8th is 8:30pm on the 7th in Houston. This is the case
    // that makes the whole feature worth building.
    expect(
      resolveCreationDay(
        probeOutput({ creation_time: "2026-08-08T01:30:00.000000Z" }),
        NOW,
      ),
    ).toBe("2026-08-07");
  });

  it("splits on the FIRST equals sign, so a value containing one survives", () => {
    expect(
      resolveCreationDay(
        "TAG:creation_time=2026-07-30T15:12:33Z\nTAG:comment=a=b\n",
        NOW,
      ),
    ).toBe("2026-07-30");
  });

  it("ignores tags it was not asked about", () => {
    expect(
      resolveCreationDay(
        probeOutput({
          major_brand: "qt  ",
          encoder: "Lavf60",
          creation_time: "2026-07-30T15:12:33Z",
        }),
        NOW,
      ),
    ).toBe("2026-07-30");
  });

  it.each([
    ["", "empty output, which is what a file with no metadata gives"],
    ["\n\n", "blank lines"],
    ["TAG:creation_time=\n", "a present but empty tag"],
    ["TAG:creation_time=N/A\n", "ffprobe's not-available sentinel"],
    ["TAG:creation_time=garbage\n", "an unparseable value"],
    ["TAG:major_brand=qt  \n", "neither tag present"],
  ])("returns null for %s (%s)", (stdout) => {
    expect(resolveCreationDay(stdout, NOW)).toBeNull();
  });

  it("rejects the epoch, which is what an unset container clock reports", () => {
    expect(
      resolveCreationDay(
        probeOutput({ creation_time: "1970-01-01T00:00:00.000000Z" }),
        NOW,
      ),
    ).toBeNull();
  });

  it("rejects a date in the future", () => {
    expect(
      resolveCreationDay(
        probeOutput({ creation_time: "2027-03-01T12:00:00Z" }),
        NOW,
      ),
    ).toBeNull();
  });

  it("rejects an implausible Apple tag too, not just creation_time", () => {
    // The Apple branch skips calendarDayAt entirely, so it would bypass the
    // guard unless the guard is applied after resolution rather than inside
    // one branch.
    expect(
      resolveCreationDay(
        probeOutput({
          "com.apple.quicktime.creationdate": "1970-01-01T00:00:00-0500",
        }),
        NOW,
      ),
    ).toBeNull();
  });

  it("falls back to creation_time when the Apple tag is unusable", () => {
    // A garbage Apple tag must not poison a perfectly good creation_time.
    expect(
      resolveCreationDay(
        probeOutput({
          "com.apple.quicktime.creationdate": "N/A",
          creation_time: "2026-07-30T15:12:33Z",
        }),
        NOW,
      ),
    ).toBe("2026-07-30");
  });

  it("tolerates carriage returns and surrounding whitespace", () => {
    expect(
      resolveCreationDay("  TAG:creation_time=2026-07-30T15:12:33Z  \r\n", NOW),
    ).toBe("2026-07-30");
  });
});

describe("resolveCreationDay, malformed Apple tags", () => {
  const NOW2 = new Date("2026-08-08T14:00:00Z");

  it("does not accept half a timestamp as a date", () => {
    // The Apple branch matched only the `YYYY-MM-DDT` prefix, so this was
    // treated as a date AND preferred over the perfectly good creation_time
    // beside it. Half a timestamp is not evidence the rest is a date.
    expect(
      resolveCreationDay(
        "TAG:com.apple.quicktime.creationdate=2026-07-30Tgarbage\n" +
          "TAG:creation_time=2026-07-25T15:12:33Z\n",
        NOW2,
      ),
    ).toBe("2026-07-25");
  });

  it("rejects a date that does not exist rather than failing generation", () => {
    // February 30th passed the shape-only plausibility guard and then threw in
    // formatCalendarDay, inside the report pipeline. A bad tag must cost the
    // on-site date, never the report.
    expect(
      resolveCreationDay(
        "TAG:com.apple.quicktime.creationdate=2026-02-30T20:12:33-0500\n",
        NOW2,
      ),
    ).toBeNull();
  });

  it("falls back to creation_time when the Apple day does not exist", () => {
    expect(
      resolveCreationDay(
        "TAG:com.apple.quicktime.creationdate=2026-02-30T20:12:33-0500\n" +
          "TAG:creation_time=2026-07-25T15:12:33Z\n",
        NOW2,
      ),
    ).toBe("2026-07-25");
  });

  it("accepts the offset spellings ffprobe actually emits", () => {
    for (const stamp of [
      "2026-07-30T20:12:33-0500",
      "2026-07-30T20:12:33-05:00",
      "2026-07-30T20:12:33Z",
      "2026-07-30T20:12:33.500000-0500",
      "2026-07-30T20:12:33",
    ]) {
      expect(
        resolveCreationDay(
          `TAG:com.apple.quicktime.creationdate=${stamp}\n`,
          NOW2,
        ),
      ).toBe("2026-07-30");
    }
  });
});
