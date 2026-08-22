import { describe, it, expect } from "vitest";
import { describeFrameAvailability } from "./frame-availability";

const AI = "/data/uploads/screenshots/report_abc/frame_3.jpg";
const PHOTO =
  "/data/uploads/screenshots/report_manual_9/photo_0123456789abcdef0123456789abcdef.jpg";

describe("describing what a PM can switch to", () => {
  it("says available, with the count, when frames are live", () => {
    expect(describeFrameAvailability(11, AI)).toEqual({
      available: true,
      count: 11,
    });
  });

  // Every report generated before this shipped answers here, for ever, because
  // its walkthrough video was deleted within an hour and the frames cannot be
  // captured retroactively. It is the state most of the board shows for weeks.
  it("says never captured for a screenshot that has no rows", () => {
    expect(describeFrameAvailability(0, AI)).toEqual({
      available: false,
      count: 0,
      reason: "never_captured",
    });
  });

  // The distinction the sweep's own schedule makes necessary: rows outlive
  // their expiry until the next hourly pass, so "there were frames and they are
  // gone" is knowable and is the only case worth apologising for.
  it("says expired when rows existed and none are live", () => {
    expect(describeFrameAvailability(0, AI, true)).toEqual({
      available: false,
      count: 0,
      reason: "expired",
    });
  });

  // Offering to change the frame of a photograph is not a limitation, it is
  // nonsense: there is no moment in a video to pick from.
  it("says manual photo for a finding a PM photographed", () => {
    expect(describeFrameAvailability(0, PHOTO)).toEqual({
      available: false,
      count: 0,
      reason: "manual_photo",
    });
  });

  // PRECEDENCE, and it is deliberate: a photograph has no video moment to pick
  // from whether or not frames were once recorded against it, so "manual photo"
  // is the true sentence and "expired" would be misleading. Never exercised
  // before this test, so the ordering was free to change silently.
  it("says manual photo even when frames were once recorded", () => {
    expect(describeFrameAvailability(0, PHOTO, true)).toMatchObject({
      reason: "manual_photo",
    });
  });

  // A PM may add a finding by hand with no photo: the API makes the photo
  // optional and the route stores a null path with source "manual". Telling them
  // an extraction failed describes an extraction that was never attempted.
  it("says manual photo for a hand-added finding with no photo at all", () => {
    expect(describeFrameAvailability(0, null, false, "manual")).toEqual({
      available: false,
      count: 0,
      reason: "manual_photo",
    });
  });

  // The control. Without it the case above passes against a function that
  // answered "manual photo" for every null screenshot.
  it("still says extraction failed for a generated finding with no screenshot", () => {
    expect(describeFrameAvailability(0, null, false, "ai")).toMatchObject({
      reason: "extraction_failed",
    });
    expect(describeFrameAvailability(0, null, false, null)).toMatchObject({
      reason: "extraction_failed",
    });
  });

  it("says extraction failed when there is no screenshot at all", () => {
    expect(describeFrameAvailability(0, null)).toEqual({
      available: false,
      count: 0,
      reason: "extraction_failed",
    });
  });

  // Ordering, and it is not cosmetic. Asking about the photo shape first throws
  // on the null, which would turn a finding with no screenshot into a 500 on
  // the report endpoint rather than a drawn empty state.
  it("answers the null screenshot before it looks at the filename", () => {
    expect(() => describeFrameAvailability(0, null, true)).not.toThrow();
    expect(describeFrameAvailability(0, null, true)).toMatchObject({
      reason: "extraction_failed",
    });
  });

  // A live count wins over every reason. A manual photo cannot have frames
  // today, but a rule that checked the filename first would silently hide them
  // if that ever changed.
  it("reports live frames even for a shape that usually has none", () => {
    expect(describeFrameAvailability(3, PHOTO)).toEqual({
      available: true,
      count: 3,
    });
  });

  // THE INVARIANT, and it is what a client is allowed to rely on: a zero count
  // always carries a reason, so no surface ever has to render "unavailable"
  // with nothing to say. Exhaustive over the four inputs that produce zero.
  it("never returns a zero count without a reason", () => {
    const cases = [
      describeFrameAvailability(0, AI),
      describeFrameAvailability(0, AI, true),
      describeFrameAvailability(0, PHOTO),
      describeFrameAvailability(0, null),
    ];
    for (const c of cases) {
      expect(c.available).toBe(false);
      expect(c).toHaveProperty("reason");
      expect(typeof (c as { reason: string }).reason).toBe("string");
    }
    // And the four are genuinely different, so this is not four names for one
    // answer.
    expect(
      new Set(cases.map((c) => (c as { reason: string }).reason)).size,
    ).toBe(4);
  });

  // The manual shape is matched on the BASENAME. A directory that happens to
  // contain the word must not be read as one.
  it("matches the photo shape on the filename, not the directory", () => {
    expect(
      describeFrameAvailability(
        0,
        "/data/photo_0123456789abcdef0123456789abcdef.jpg/frame_1.jpg",
      ),
    ).toMatchObject({ reason: "never_captured" });
  });

  it("does not read a near-miss as a manual photo", () => {
    expect(
      describeFrameAvailability(0, "/x/photo_notactuallyhex.jpg"),
    ).toMatchObject({ reason: "never_captured" });
    expect(describeFrameAvailability(0, "/x/photo_0123.jpg")).toMatchObject({
      reason: "never_captured",
    });
  });
});
