/**
 * Rendering a `YYYY-MM-DD` calendar day the API already resolved.
 * Cards 86bb8wxjp and 86bb8wxbu.
 *
 * The server decides WHICH DAY an instant belongs to, once, in the jobsite's
 * timezone, and sends the day rather than the instant. This file only turns
 * that day into words. That split is the whole design: if the API sent an
 * instant, this file and the PDF renderer would each pick a timezone, and two
 * renderers picking differently is how the app and the downloaded document come
 * to name different days for the same finding.
 *
 * So there is deliberately no timezone logic here, and there must never be any.
 */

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

const CALENDAR_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * "2026-08-07" -> "August 7, 2026", or null if it is not a calendar day.
 *
 * **Never** `format(new Date(day), ...)`, which is the obvious one-liner with
 * `date-fns` already imported two files over. `new Date("2026-08-07")` parses
 * as midnight UTC, and rendering that in any negative-offset zone — every US
 * timezone, including the one every user of this tool is in — returns
 * August 6. That is the exact defect the server-side work removes,
 * reintroduced on the other side of the wire. Splitting the string cannot do
 * it, because no Date is ever constructed.
 *
 * Returns null rather than throwing: this renders inside a finding card, and a
 * malformed day should cost the caller one chip, not the page. The server
 * validates the shape on the way out, so null here means the contract broke.
 */
export function formatCalendarDay(
  day: string | null | undefined,
): string | null {
  if (!day) return null;
  const match = CALENDAR_DAY.exec(day);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const dayOfMonth = Number(match[3]);

  // A real day, not a plausible-looking one. `dayOfMonth > 31` accepts
  // 2026-02-31 and 2026-04-31, and this function does not throw, so the finding
  // would simply render "February 31, 2026" on screen and read as a data
  // problem in the report rather than a bug here.
  //
  // Round-tripped through Date rather than a table of month lengths, which is
  // the same technique `report-dates.ts` uses on the server: Date normalises
  // February 31 to March 3, so the day it reads back differs from the one asked
  // for, and leap years come free. One technique in both places is deliberate,
  // because a month-length table here and a round-trip there is two things to
  // verify instead of one.
  //
  // `Date.UTC` and the UTC getters: a local-time constructor would be affected
  // by the viewer's timezone, which is the whole class of bug this file exists
  // to avoid. Found by CodeRabbit, after the identical hole had already been
  // found and fixed on the server side by codex. Same defect, two surfaces.
  const probe = new Date(Date.UTC(year, month - 1, dayOfMonth));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== dayOfMonth
  ) {
    return null;
  }

  return `${MONTH_NAMES[month - 1]} ${dayOfMonth}, ${year}`;
}
