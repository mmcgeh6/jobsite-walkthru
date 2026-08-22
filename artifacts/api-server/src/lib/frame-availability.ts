import path from "path";

/**
 * Why a finding has no alternate frames, when it has none.
 *
 * FIVE REASONS THAT LOOK IDENTICAL ON A SCREEN and are completely different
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
 *     of the absences where the PM might reasonably have expected something,
 *     so it is the only one worth apologising for.
 *   - `chosen` is a strip a PM deliberately picked from. The alternates were
 *     purged at that moment by instruction, so the state is permanent and the
 *     finding shows the frame they picked.
 *
 * THE FIFTH REASON EXISTS BECAUSE THE FOURTH WOULD OTHERWISE LIE. A choice
 * reclaims every one of the finding's rows, so without `chosen` a PM who has
 * just picked a frame is told their frames expired: an apology, for the direct
 * consequence of their own tap, one second after they took it. The four-reason
 * `expired` bullet above already named the remedy for exactly this shape
 * ("that is a column, not a heuristic"), and
 * `finding_frame_candidates.chosen_at` is it.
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
        | "expired"
        | "chosen";
      /**
       * Whether the frame the pipeline picked can still be put back.
       *
       * Carried rather than inferred from the reason, because `chosen` outlives
       * a restore: the choice really did happen and the alternates really are
       * gone, so the reason stays true while restorability stops being. It is
       * also false on a finding that had no screenshot to begin with, where a
       * restore has nothing to restore to and the control would fail every
       * time it was tapped.
       */
      canRestore: boolean;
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
 * @param hasChosen whether any of its rows carries `chosen_at`
 * @param canRestore whether the finding still records where its original was
 */
export function describeFrameAvailability(
  liveCount: number,
  screenshotPath: string | null,
  hasEverHadFrames = false,
  source: string | null = null,
  hasChosen = false,
  canRestore = false,
): FrameAvailability {
  // BEFORE the live count, not after it, and that ordering is load-bearing in a
  // way no fixture makes obvious. A choice stamps `chosen_at` and `reclaimed_at`
  // inside one commit, so `liveCount` is already zero by the time anything reads
  // this and the branch looks unreachable from above. It is not: the unlink that
  // follows the commit is best effort, and any future writer that withdraws a
  // strip without reclaiming it in the same statement would land here with rows
  // still live. Answering "available" for a finding a PM has already resolved
  // would offer a picker that then refuses, which is the worse failure of the
  // two.
  if (hasChosen) {
    return { available: false, count: 0, reason: "chosen", canRestore };
  }

  if (liveCount > 0) return { available: true, count: liveCount };

  // SOURCE BEFORE SCREENSHOT, because a PM may add a finding by hand with no
  // photo at all: the API makes the photo optional and the route stores a null
  // path with `source: "manual"`. Reading that as `extraction_failed` tells a PM
  // an extraction failed when none was ever attempted, which is a bug report
  // waiting to happen about a feature working correctly.
  if (source === "manual") {
    return {
      available: false,
      count: 0,
      reason: "manual_photo",
      canRestore: false,
    };
  }

  // Ordered most specific first. A finding with no screenshot cannot have a
  // manual photo either, and asking about the photo shape first would throw on
  // the null.
  if (screenshotPath === null) {
    return {
      available: false,
      count: 0,
      reason: "extraction_failed",
      canRestore: false,
    };
  }
  if (MANUAL_PHOTO.test(path.basename(screenshotPath))) {
    return {
      available: false,
      count: 0,
      reason: "manual_photo",
      canRestore: false,
    };
  }
  if (hasEverHadFrames) {
    return { available: false, count: 0, reason: "expired", canRestore: false };
  }
  return {
    available: false,
    count: 0,
    reason: "never_captured",
    canRestore: false,
  };
}

/**
 * The wire shape, which is NOT the shape above.
 *
 * Every key this API sends is snake_case and every one of them is written by
 * hand at the payload boundary. `frames` was the exception: the object was
 * passed through whole, which was invisible for as long as every key inside it
 * was a single word. `canRestore` is the first multi-word key in it, and it went
 * out camelCase while the contract and the client both read `can_restore`, so
 * the control that reads it never rendered at all.
 *
 * Both sides of that had tests and both passed, because each asserted its own
 * spelling: the route tests pinned the camelCase the code produced, and the
 * component fixtures were hand-written in the snake_case the contract declares.
 * A function with the mapping in it, tested for the exact keys it emits, is what
 * makes the two halves meet.
 */
export type WireFrameAvailability =
  | { available: true; count: number }
  | {
      available: false;
      count: 0;
      reason: Exclude<FrameAvailability, { available: true }>["reason"];
      can_restore: boolean;
    };

export function toWireFrameAvailability(
  value: FrameAvailability,
): WireFrameAvailability {
  if (value.available) return { available: true, count: value.count };
  return {
    available: false,
    count: 0,
    reason: value.reason,
    can_restore: value.canRestore,
  };
}
