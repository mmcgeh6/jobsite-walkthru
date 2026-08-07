// Type-only on purpose. Importing the SITE_STATUSES *value* here would create
// exactly the coupling the comment on STATUS_DISPLAY_ORDER says was avoided.
// The exhaustiveness test imports it instead, which is where that dependency
// belongs. Nothing else catches this: `noUnusedLocals` is false and the repo
// has no eslint config, so an unused value import typechecks clean forever.
import type { SiteStatus } from "./status-vocabulary";

/**
 * The order a general contractor reads a report in.
 *
 * Card 86bb8wwwz, from the Ryan/Julie call of 2026-08-04: on a 20+ page report a
 * GC reads the first few pages, and a COMPLETE finding landing there reads as
 * "the job is done". Findings therefore group by readiness rather than by where
 * they appeared in the walkthrough video.
 *
 * Declared here rather than reused from `SITE_STATUSES` even though the two are
 * currently identical. They are different facts: that array is the vocabulary a
 * site is graded against, and this one is the severity order a document is read
 * in. Deriving one from the other would mean reordering the vocabulary for any
 * unrelated reason silently reorders every client PDF. The exhaustiveness test
 * in finding-order.test.ts is what keeps them in step: adding a fourth status to
 * the vocabulary without deciding where it sorts turns the suite red.
 *
 * PAGE COUNTS: regrouping repaginates the PDF, and it was measured rather than
 * assumed, because the reserve constants in pdf-generator.ts carry a documented
 * price of about 5% more pages and the two could have compounded. They do not.
 * Re-rendering all 11 production reports (123 findings) in both orders: 116
 * pages to 115, with 3 reports moving by one page in either direction. The
 * effect is permutation-neutral unless description length correlates with
 * status, and the real correlation is weak (COMPLETE averages 9 words, NOT
 * READY 16). Worst realistic case measured was one extra page across 11
 * reports.
 */
const STATUS_DISPLAY_ORDER: readonly SiteStatus[] = [
  "NOT READY",
  "PARTIALLY READY",
  "COMPLETE",
];

/**
 * Where a status outside the vocabulary sorts: FIRST, above NOT READY, in a
 * group of its own.
 *
 * `findings.status` is plain `text`, Gemini writes it, and
 * status-vocabulary-audit.ts exists precisely because stored values can drift
 * out of the agreed three. Zero rows are affected today.
 *
 * First rather than last on a fail-safe argument. A drifted value such as
 * "NOT STARTED" sorted below COMPLETE would recreate the exact impression this
 * module exists to remove, in the document handed to a general contractor, and
 * nobody would notice it down there. Sorting it first is loud, and loud is the
 * right failure for a client deliverable.
 *
 * A group of its own rather than folded into NOT READY, because folding it in
 * would assert a readiness grade the data does not support and would hide the
 * drift from the audit that exists to catch it.
 */
const UNKNOWN_STATUS_RANK = 0;

const RANK_BY_STATUS = new Map<string, number>(
  STATUS_DISPLAY_ORDER.map((status, index) => [status, index + 1]),
);

/** Exported for the exhaustiveness test, which is the whole reason it is here. */
export { STATUS_DISPLAY_ORDER, UNKNOWN_STATUS_RANK };

export function statusRank(status: string): number {
  return RANK_BY_STATUS.get(status) ?? UNKNOWN_STATUS_RANK;
}

/**
 * The single definition of the order a report's findings are presented in, and
 * of the "#N" that goes with it.
 *
 * Both read paths call this. The PDF loads findings through
 * report-document.ts; the web app loads them through buildReportResponse in
 * routes/reports.ts, which is a SEPARATE query. Card 86bb8wwwz originally said
 * report-document.ts fed both, and it does not: its only consumer is
 * ensure-fresh-pdf.ts. Sorting in one of them ships a sorted PDF and an
 * unsorted app, which is worse than the problem being fixed.
 *
 * It returns the position rather than just the order on purpose. If it returned
 * bare sorted rows, both callers would still write `index + 1` themselves and
 * the numbering guarantee would have two implementations again, which is the
 * shape of bug this function exists to prevent.
 *
 * `finding_order` is NOT touched, here or anywhere in this card. It stays the
 * stable within-group sequence and keeps the UNIQUE index on
 * (report_id, finding_order) meaningful. What changed is `displayOrder`, which
 * used to be `finding_order` straight through and is now a computed position.
 */
export function orderFindingsForDisplay<
  T extends { status: string; findingOrder: number },
>(rows: readonly T[]): Array<{ row: T; displayOrder: number }> {
  // Copy before sorting. Array.prototype.sort mutates in place, and both callers
  // hand us the array drizzle just returned. Reordering a caller's array under
  // it is the kind of aliasing bug that costs nothing today and an afternoon the
  // first time someone reads the rows again after calling this.
  return [...rows]
    .sort(
      (a, b) =>
        statusRank(a.status) - statusRank(b.status) ||
        // Explicit, rather than leaning on Array.prototype.sort being stable.
        // Stability would give the right answer only while every caller happens
        // to have ordered by finding_order in SQL first, which puts the
        // guarantee in a query in another file. Comparing here makes the result
        // a property of this function whatever order the rows arrive in, which
        // is what "two identical requests order it identically" actually needs.
        a.findingOrder - b.findingOrder,
    )
    .map((row, index) => ({ row, displayOrder: index + 1 }));
}
