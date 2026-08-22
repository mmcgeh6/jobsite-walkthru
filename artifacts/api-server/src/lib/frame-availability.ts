import path from "path";

/**
 * Why a finding has no alternate frames, when it has none.
 *
 * FOUR REASONS THAT LOOK IDENTICAL ON A SCREEN and are completely different
 * facts, which is the whole argument for this existing at all. A surface handed
 * a bare zero can only ever say "no frames available", and:
 *
 *   - `never_captured` is a finding for which no frame was ever recorded. That
 *     is every report generated before this feature shipped, whose walkthrough
 *     video was deleted within an hour and can never be captured retroactively,
 *     AND the smaller set where capture itself failed or was skipped because the
 *     report exhausted its extraction budget. It is the state MOST of the board
 *     shows for the first weeks, and "unavailable" reads as a broken product
 *     rather than as a report that predates a feature.
 *
 *     Those two are not separated here, and saying so is the point: nothing
 *     stored distinguishes them, and inventing a cutoff date would be a guess
 *     dressed as a fact. If the copy ever needs to tell them apart, that is a
 *     column, not a heuristic.
 *   - `manual_photo` is a finding a PM photographed rather than filmed. There
 *     is no moment in a video to pick from, and offering to change the frame of
 *     a photograph is not a limitation, it is nonsense.
 *   - `extraction_failed` is a finding with no screenshot at all, usually a
 *     malformed timestamp or a missing ffmpeg. The screenshot is the visible
 *     gap; the missing strip is a consequence of it.
 *   - `expired` is a strip that existed and was reclaimed. It is the only one
 *     of the four where the PM might reasonably have expected something, so it
 *     is the only one worth apologising for.
 *
 * `available` carries the count. A caller must never infer availability from
 * the reason being absent: a count of zero with no reason would be a bug in
 * this function, so it returns a reason in every zero case by construction.
 */
export type FrameAvailability =
  | { available: true; count: number }
  | {
      available: false;
      count: 0;
      reason:
        | "never_captured"
        | "manual_photo"
        | "extraction_failed"
        | "expired";
    };

/**
 * A manually uploaded photo, named from 16 random bytes by the photo route.
 *
 * Matched on the BASENAME, and the shape is duplicated from the serving route's
 * alternation deliberately rather than shared: that one is a security boundary
 * whose narrowness is the point, and widening it because a display helper
 * wanted to reuse it is exactly the coupling that ends with a validator loosened
 * for a reason unrelated to what it guards.
 */
const MANUAL_PHOTO = /^photo_[0-9a-f]{32}\.jpg$/;

/**
 * @param liveCount frames whose rows exist and have not expired
 * @param screenshotPath the finding's stored screenshot, or null
 * @param hasEverHadFrames whether any row exists for it, expired or not
 * @param source the finding's own `source` column, "manual" for one a PM typed
 */
export function describeFrameAvailability(
  liveCount: number,
  screenshotPath: string | null,
  hasEverHadFrames = false,
  source: string | null = null,
): FrameAvailability {
  if (liveCount > 0) return { available: true, count: liveCount };

  // SOURCE BEFORE SCREENSHOT, because a PM may add a finding by hand with no
  // photo at all: the API makes the photo optional and the route stores a null
  // path with `source: "manual"`. Reading that as `extraction_failed` tells a PM
  // an extraction failed when none was ever attempted, which is a bug report
  // waiting to happen about a feature working correctly.
  if (source === "manual") {
    return { available: false, count: 0, reason: "manual_photo" };
  }

  // Ordered most specific first. A finding with no screenshot cannot have a
  // manual photo either, and asking about the photo shape first would throw on
  // the null.
  if (screenshotPath === null) {
    return { available: false, count: 0, reason: "extraction_failed" };
  }
  if (MANUAL_PHOTO.test(path.basename(screenshotPath))) {
    return { available: false, count: 0, reason: "manual_photo" };
  }
  if (hasEverHadFrames) {
    return { available: false, count: 0, reason: "expired" };
  }
  return { available: false, count: 0, reason: "never_captured" };
}
