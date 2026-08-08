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
 *
 * **The server twin is `artifacts/api-server/src/lib/report-dates.ts`.** They
 * share a contract (the YYYY-MM-DD day) and deliberately NOT a failure mode:
 * that one throws, because it feeds a client PDF where a wrong date is worse
 * than a failed render; this one returns null, because it feeds one chip on a
 * card that still reads fine without it. They are duplicated on purpose. There
 * is no workspace package that could hold this: `api-zod` and
 * `api-client-react` are generated and must not be hand-edited, `api-spec` has
 * no runtime code, and `db` pulls in `pg`, which does not belong in a browser
 * bundle. A new package for twenty-five lines with opposite failure contracts
 * costs more than the copy. Presentation may also legitimately differ per
 * surface ("August 7, 2026" against "Aug 7"); only the DAY has to agree, and
 * the server is what decides that.
 */

/**
 * Checked against the Vercel Web Interface Guidelines and deliberately kept.
 *
 * That checklist lists "hardcoded date/number formats (use `Intl.*`)" as an
 * anti-pattern, and `Intl.DateTimeFormat("en-US", { timeZone: "UTC", ... })`
 * on the probe Date below was verified byte-identical here across ordinary,
 * year-boundary, 30-day and leap-day cases. It is still not the right change,
 * for a reason specific to this product rather than a preference:
 *
 * This string has a TWIN. The same day is printed on the PDF a general
 * contractor reads, by `formatCalendarDay` in the api-server package, and the
 * two must never name the day differently. A shared table is a thing two
 * copies can be diffed on; two calls into locale data are not, and CLDR month
 * names are versioned data that can move under a runtime upgrade on one side
 * and not the other. The guideline exists for internationalisation, and this
 * is a single-locale tool for one company in Texas.
 *
 * The guideline's real target is the timezone bug, and that is closed here by
 * construction: no Date is used for FORMATTING at all.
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
