/**
 * The one place a timezone is applied to a date on a report. Cards 86bb8wxjp
 * and 86bb8wxbu.
 *
 * A report shows a general contractor three dates: when the walkthrough was
 * filmed, when each finding was added, and when the document was generated. A
 * database stores an instant, not a day, so turning one into "August 7" means
 * choosing a timezone, and until this module the code never chose. `revisionLine`
 * called `toLocaleDateString("en-US", ...)` with no `timeZone`, which uses the
 * process clock; the Dockerfile sets no `TZ`, so production is UTC. A jobsite
 * filmed at 7pm in Houston is 00:00 the next day in UTC, so every report
 * generated in a Texas evening has been printing the wrong day.
 *
 * What must agree between the PDF and the app is the DAY, not the presentation.
 * The day is decided here, once, on the server, and travels as a `YYYY-MM-DD`
 * string. Each surface is then free to render "August 7, 2026" or "Aug 7"
 * without that being a disagreement.
 *
 * **The browser twin is `artifacts/site-readiness/src/lib/calendar-day.ts`**,
 * which renders the day this module resolves. It duplicates the formatting and
 * deliberately returns null where this one throws; see its header for why the
 * copy is correct rather than lazy.
 *
 * **Do not "fix" any of this by setting `TZ` in the Dockerfile.** The timezone
 * belongs to the RENDERING of a report, not to the process: a report is graded
 * against the jobsite's day, and that stays true whichever machine renders it.
 * Moving the process changes every date in the product at once, including the
 * ones this module pins on purpose.
 *
 * This rule used to be justified by the Dropbox sweeper's arithmetic depending
 * on the process timezone being UTC. It no longer does: since the sweeper's
 * statements send epoch milliseconds, no timezone survives that wire (see
 * `dropbox-sync-row.ts`). The rule stands on the reason above, which is the
 * one it should always have stood on.
 */

/**
 * The timezone every date on a report is measured in.
 *
 * Texas Metal Equipment is in Houston and every jobsite is in Texas, so one
 * constant is the honest model. A per-project column was considered and
 * rejected: nothing could populate it. A PM will not type a timezone during an
 * upload, so the column would default to Central anyway and only add a new way
 * to be wrong.
 */
export const REPORT_TIME_ZONE = "America/Chicago";

const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

/** The earliest day a walkthrough could plausibly have been filmed. */
const EARLIEST_PLAUSIBLE_DAY = "2000-01-01";

/** How far a camera clock may run ahead of ours before we stop believing it,
 * counted in CALENDAR DAYS rather than hours. */
const FUTURE_TOLERANCE_DAYS = 1;

const CALENDAR_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * The `YYYY-MM-DD` calendar day an instant fell on at the jobsite.
 *
 * `formatToParts` and an explicitly assembled string, rather than a locale that
 * happens to emit ISO order. `en-CA` would return "2026-08-07" today and that is
 * a property of a locale database, not a contract.
 *
 * `2-digit` on both month and day is load bearing. With `numeric` the month
 * comes back as "8", which produces "2026-8-07": still truthy, still a string,
 * and it silently breaks both `formatCalendarDay` and the lexicographic
 * comparison in `isPlausibleCaptureDay`.
 *
 * Throws on an invalid Date, via `formatToParts`. That is the right failure:
 * every caller reads from a column drizzle has already parsed, or has validated
 * the value first, so an invalid instant here is a bug and a loud one beats a
 * plausible wrong day on a client deliverable.
 *
 * @param timeZone FOR TESTS ONLY. It is not groundwork for per-project
 * timezones; that design was considered and rejected (see REPORT_TIME_ZONE).
 */
export function calendarDayAt(
  instant: Date,
  timeZone: string = REPORT_TIME_ZONE,
): string {
  // `formatToParts()` called with undefined formats THE CURRENT INSTANT, and
  // that is not a hypothetical: a fixture missing this field produced today's
  // date and the assertion it broke had nothing to do with dates. A caller who
  // loses the value gets a date that is silently, plausibly wrong on a client's
  // PDF, which is the whole defect class this module exists to close. The type
  // says `Date`, and a type is not a runtime guarantee at a database boundary.
  if (!(instant instanceof Date)) {
    throw new TypeError(`calendarDayAt needs a Date, got ${typeof instant}`);
  }

  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(instant);

  const value = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((part) => part.type === type)?.value ?? "";

  const day = `${value("year")}-${value("month")}-${value("day")}`;
  if (!CALENDAR_DAY.test(day)) {
    throw new Error(`calendarDayAt produced a non-ISO day: ${day}`);
  }
  return day;
}

/**
 * "2026-08-07" -> "August 7, 2026".
 *
 * Deliberately never constructs a Date. `new Date("2026-08-07")` is UTC
 * midnight, and formatting that back in any negative-offset zone returns
 * August 6, which is this module's own bug reintroduced one layer down. Parsing
 * the three numbers out and indexing a month name cannot do that.
 *
 * Throws on anything that is not a real calendar day. The input is always
 * either `calendarDayAt` output or a value the API validated, so a malformed
 * one means a bug upstream, and a client's PDF is the wrong place to absorb it
 * quietly.
 */
export function formatCalendarDay(day: string): string {
  if (!isRealCalendarDay(day)) {
    throw new Error(`Not a real calendar day: ${day}`);
  }
  const match = CALENDAR_DAY.exec(day)!;
  const month = Number(match[2]);
  return `${MONTH_NAMES[month - 1]} ${Number(match[3])}, ${Number(match[1])}`;
}

/**
 * Is this a day that exists, rather than a string shaped like one?
 *
 * `CALENDAR_DAY` is a shape test and happily accepts `2026-13-01` and
 * `2026-02-30`. That gap was not academic: the plausibility guard used the
 * shape test alone, so a video tag reading February 30th passed it, reached
 * `formatCalendarDay`, and threw INSIDE the generation pipeline. One malformed
 * metadata tag would have failed the whole report rather than falling back to
 * an empty on-site date, turning an optional feature into an outage. Found by
 * cross-model review.
 *
 * Round-tripping through Date is what catches February 30 without a table of
 * month lengths: Date normalises it to March 2, so the day it reads back
 * differs from the one asked for.
 *
 * Not exported: its only callers are the two functions above, and widening the
 * module surface for an implementation detail is what turns a date module into
 * a grab bag.
 *
 * One documented quirk, unreachable today and recorded so nobody "fixes" one
 * copy of this predicate and not the other: `Date.UTC` maps years 0-99 to
 * 1900-1999, so days in years 0001-0099 read back as not real. Nothing can
 * produce one — `calendarDayAt` cannot emit a 2-digit year past the 4-digit
 * CALENDAR_DAY regex, and isPlausibleCaptureDay floors at 2000-01-01 — but if
 * that floor is ever relaxed, the server THROWS here where the frontend twin
 * returns null.
 */
function isRealCalendarDay(day: string): boolean {
  const match = CALENDAR_DAY.exec(day);
  if (!match) return false;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const dayOfMonth = Number(match[3]);

  const probe = new Date(Date.UTC(year, month - 1, dayOfMonth));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === dayOfMonth
  );
}

/**
 * A calendar day plus N days, as pure arithmetic on the date parts.
 *
 * Deliberately not `new Date(instant + n * 86400000)`: a day is not always
 * 86400 seconds long where this product runs. `Date.UTC` is used only as a
 * calendar calculator here, with no timezone meaning attached to the result,
 * which is why reading it back with the UTC getters is correct.
 */
function addCalendarDays(day: string, days: number): string {
  const match = CALENDAR_DAY.exec(day);
  if (!match) throw new Error(`Not a YYYY-MM-DD calendar day: ${day}`);
  const shifted = new Date(
    Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + days),
  );
  const pad = (n: number) => String(n).padStart(2, "0");
  return [
    shifted.getUTCFullYear(),
    pad(shifted.getUTCMonth() + 1),
    pad(shifted.getUTCDate()),
  ].join("-");
}

/**
 * Which on-site date a new report gets: the file's, then the narration's, then
 * none. Card 86bb8wxjp.
 *
 * Exported and pure for the same reason `revisionLine` and `findingHeading`
 * are: it is the acceptance criterion of a card, and the alternative is
 * asserting it through a pipeline harness that mocks Gemini, ffmpeg, the PDF
 * renderer and the database, where a passing test proves very little.
 *
 * The file beats the narration because it is there whether or not anyone
 * remembered to say a date out loud, and because a walkthrough is filmed days
 * before it is uploaded. Neither source means NULL, never the upload date: a
 * blank prompts the PM to fill it in and a wrong date does not.
 *
 * Returns the DISPLAY form, because `reports.walkthrough_date` is free text
 * that the PDF prints verbatim, and a narrated date reads that way too.
 */
export function resolveWalkthroughDate(
  filmedOn: string | null,
  narrated: string | null,
): string | null {
  if (filmedOn) return formatCalendarDay(filmedOn);
  return narrated;
}

/**
 * Could a walkthrough plausibly have been filmed on this day?
 *
 * Video metadata is not trustworthy input. An empty container tag decodes to
 * the epoch, and a camera with a dead battery-backed clock reports 1970 or
 * worse. Writing either onto a client report is worse than writing nothing,
 * because nothing prompts the PM to fill it in and a wrong date does not.
 *
 * Both bounds are compared as strings, which is exact for zero-padded ISO days
 * and is the reason `calendarDayAt` pads.
 *
 * What this deliberately does NOT catch: an iOS re-encode that rewrites
 * `creation_time` to the transcode moment, which is roughly the upload moment.
 * That is indistinguishable from a genuine same-day walkthrough, so no guard
 * can separate them. It is a known limit, recorded rather than papered over.
 */
export function isPlausibleCaptureDay(day: string, now: Date): boolean {
  // isRealCalendarDay, NOT the shape test. This guard is the last thing between
  // a video's metadata and `formatCalendarDay`, which throws, and that throw
  // happens inside report generation. A shape-only check let February 30th
  // through and turned a bad tag into a failed report.
  if (!isRealCalendarDay(day)) return false;
  // The tolerance is added to the DAY, not to the instant, and that is not a
  // style choice. `now.getTime() + 24h` is 24 hours of elapsed time, and on the
  // DST fall-back a jobsite day is 25 hours long: at 2026-11-01T05:30Z, adding
  // 24h still lands on 2026-11-01 in Chicago, so the guard rejected
  // 2026-11-02 even though it is genuinely one calendar day ahead. Once a year,
  // a camera clock running slightly fast would silently lose its date. Found by
  // CodeRabbit.
  //
  // Measured at the jobsite, not in UTC: at 01:30Z the Houston day is still
  // yesterday, and a tolerance computed in UTC would be a day too generous.
  const latest = addCalendarDays(calendarDayAt(now), FUTURE_TOLERANCE_DAYS);
  return day >= EARLIEST_PLAUSIBLE_DAY && day <= latest;
}
