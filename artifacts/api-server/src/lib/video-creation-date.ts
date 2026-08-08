import { calendarDayAt, isPlausibleCaptureDay } from "./report-dates";

/**
 * Reading the day a walkthrough was filmed out of the video file itself.
 * Card 86bb8wxjp.
 *
 * The date a general contractor reads as "when was this job looked at" has to
 * be the on-site date, not the upload date, and those are days apart in
 * practice: the example on the 2026-08-04 call was filmed on the 30th and
 * uploaded on the 4th. Until now the only source was whatever the PM happened
 * to say out loud, which Gemini transcribes.
 *
 * The PARSING lives here, apart from the subprocess that feeds it, and that
 * split is not tidiness. There is no ffprobe on a dev machine (`ffmpeg-static`
 * exports a path whose binary was never downloaded), so a test that needs the
 * real binary is a test nobody runs. Everything that can actually be wrong here
 * is text handling: the `TAG:` prefix, which tag wins, and whether a value is
 * believable. All of it is exercised without a subprocess.
 */

/**
 * Apple writes the capture time WITH the camera's own UTC offset. iOS/macOS
 * produce this on `.mov` from the Camera app.
 */
const APPLE_TAG = "com.apple.quicktime.creationdate";

/** The container-level tag every muxer writes, always normalised to UTC. */
const UTC_TAG = "creation_time";

/**
 * A WHOLE ISO 8601 timestamp, captured down to its date part.
 *
 * Anchored at both ends on purpose. This used to be `/^(\d{4}-\d{2}-\d{2})T/`,
 * matching only the prefix, which accepted `2026-07-30Tgarbage` as a date and
 * returned it in preference to a perfectly good `creation_time` sitting in the
 * same output. Half a timestamp is not evidence that the other half is a date.
 * Found by cross-model review.
 *
 * The offset is optional because ffprobe's rendering of it varies (`-0500`,
 * `-05:00`, `Z`), and Apple's tag is useful either way: its date part is the
 * local calendar day at the camera whether or not the offset survived.
 */
const ISO_STAMP =
  /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?$/;

/**
 * Parse `ffprobe -show_entries format_tags=... -of default=noprint_wrappers=1`
 * output into the calendar day the walkthrough was filmed, or null.
 *
 * Null means "no usable date", and the caller must treat that as an empty
 * on-site date the PM is prompted to fill rather than substituting the upload
 * date. An upload date is worse than a blank: a blank asks to be corrected and
 * a wrong date does not.
 *
 * @param now injected rather than read, so the plausibility window is testable.
 */
export function resolveCreationDay(stdout: string, now: Date): string | null {
  const tags = parseTags(stdout);

  // Apple first. Both tags describe the same instant, but only this one knows
  // where the camera was standing, and that is the entire question: a
  // walkthrough filmed at 8pm in Houston is already tomorrow in UTC.
  //
  // Its date part is taken LITERALLY rather than converted, and that is
  // deliberate for the case the offset is not Central. A phone recording at
  // 09:00+0900 was filmed on that local day; re-expressing it in Chicago would
  // answer a question nobody asked and hand back the day before.
  const apple = dayFromOffsetStamp(tags.get(APPLE_TAG));
  const utc = dayFromUtcStamp(tags.get(UTC_TAG));

  // Applied AFTER resolution rather than inside either branch, so the Apple
  // path cannot skip the guard by not calling calendarDayAt.
  for (const candidate of [apple, utc]) {
    if (candidate && isPlausibleCaptureDay(candidate, now)) return candidate;
  }
  return null;
}

/**
 * `TAG:creation_time=2026-07-30T15:12:33Z` -> `creation_time` => the value.
 *
 * The `TAG:` prefix is the trap. `-of default=noprint_wrappers=1` keeps keys,
 * and ffprobe qualifies every metadata key with it. A parser written against
 * the unprefixed name matches nothing, for every video ever uploaded, and
 * because "no date" is a legitimate outcome here that failure never surfaces:
 * the feature silently never fires.
 *
 * Split on the FIRST `=` only. Timestamps do not contain one, but other tags in
 * the same output can, and a naive `split("=")` drops everything after it.
 */
function parseTags(stdout: string): Map<string, string> {
  const tags = new Map<string, string>();
  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.trim();
    if (!line.startsWith("TAG:")) continue;
    const withoutPrefix = line.slice("TAG:".length);
    const equals = withoutPrefix.indexOf("=");
    if (equals <= 0) continue;
    tags.set(
      withoutPrefix.slice(0, equals),
      withoutPrefix.slice(equals + 1).trim(),
    );
  }
  return tags;
}

/** The literal local day out of a stamp that carries its own offset. */
function dayFromOffsetStamp(value: string | undefined): string | null {
  if (!value) return null;
  return ISO_STAMP.exec(value.trim())?.[1] ?? null;
}

/** The jobsite day of a UTC stamp. */
function dayFromUtcStamp(value: string | undefined): string | null {
  if (!value) return null;
  const instant = new Date(value);
  // ffprobe prints "N/A" for a tag it cannot read, and Date turns anything it
  // dislikes into an Invalid Date rather than throwing. calendarDayAt DOES
  // throw on one, so this check is what keeps a malformed tag from taking down
  // report generation.
  if (Number.isNaN(instant.getTime())) return null;
  return calendarDayAt(instant);
}
