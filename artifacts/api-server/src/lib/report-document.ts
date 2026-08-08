import { eq, asc } from "drizzle-orm";
import { db, reportsTable, findingsTable, projectsTable } from "@workspace/db";
import type { SiteStatus } from "./status-vocabulary";
import { orderFindingsForDisplay } from "./finding-order";
import { calendarDayAt } from "./report-dates";

/**
 * Everything the PDF renderer needs, in a shape that owes nothing to where it
 * came from.
 *
 * `generatePdf` used to take `GeminiReportResult` and `GeminiFinding[]`
 * directly, which meant it could only be called with something that had just
 * come out of the LLM. That is the structural reason a report's PDF was written
 * once at creation and never again: there was no way to call the renderer with
 * anything else, so an edit could not reach the document. Spike 86bb52qmj found
 * it by tracing where the PDF's text actually comes from.
 *
 * Nothing here is optional-shaped for the renderer's convenience. If a field is
 * nullable it is because the column is.
 */
export interface ReportDocumentFinding {
  /**
   * 1-based position within the report. This is the "#N" the PDF prints.
   *
   * A computed position since card 86bb8wwwz, NOT `finding_order`, which it used
   * to be straight through. Findings group by readiness status first (see
   * finding-order.ts) and `finding_order` is only the sequence inside a group,
   * so the two stopped agreeing the moment a report had mixed statuses.
   */
  displayOrder: number;
  /**
   * MM:SS into the walkthrough video, or null when there is no such moment.
   *
   * Null only on a finding a PM added by hand (card 86bb0vk99). The renderer has
   * to drop the separator with it rather than print an empty slot, which is why
   * this is nullable here and not smoothed over to "" at the boundary: the
   * comment at the top of this file says a field is nullable exactly when its
   * column is, and hiding it here would move the decision somewhere nobody looks.
   */
  timestamp: string | null;
  title: string;
  location: string;
  description: string;
  status: SiteStatus;
  trade: string | null;
  /** Absolute path on the mounted disk, or null when extraction failed. */
  screenshotPath: string | null;
  /**
   * The `YYYY-MM-DD` calendar day this finding entered the report, already
   * resolved in the jobsite's timezone.
   *
   * A day and not the raw `created_at`, so the renderer never gets to decide
   * which day an instant belongs to. That decision is made once, in
   * `report-dates.ts`, and the route serialising `added_on` makes the same call
   * on the same column, which is what stops the PDF and the app naming
   * different days for one finding.
   *
   * Required rather than optional on purpose: the compiler is what makes every
   * fixture and every future caller supply it, and a `?` here would let a
   * renderer silently print nothing.
   */
  addedOn: string;
}

export interface ReportDocument {
  reportId: number;
  projectName: string;
  walkthroughDate: string | null;
  summary: string;
  overallStatus: SiteStatus;
  actionItemsForGc: string[];
  findings: ReportDocumentFinding[];
  /**
   * Printed on the PDF. Two copies of the same report are otherwise
   * indistinguishable to whoever is holding them, because a generation date is
   * the same string on both when they were produced the same day.
   */
  revision: number;
  /** When the content last changed; printed alongside the revision. */
  updatedAt: Date;
}

/**
 * Load a report from the database in the shape the renderer wants.
 *
 * This is the ONLY way a PDF gets built, including at report creation. The
 * pipeline could map its in-memory Gemini result directly and save a SELECT,
 * and that is exactly what must not happen: two mapping functions that have to
 * agree is the shape of the bug this card exists to fix, and the day they drift
 * a freshly generated PDF and a regenerated one would disagree with no test
 * able to see it. One SELECT on a pipeline that already took two to ten minutes
 * is not a cost worth reopening that door for.
 *
 * Returns null when the report does not exist. The status columns are plain
 * `text`, so the cast to SiteStatus is an assertion rather than a check; the
 * renderer treats an unknown status as grey rather than crashing, which is the
 * right failure for a client deliverable, and status-vocabulary-audit.ts is
 * what actually watches for stored values drifting out of the vocabulary.
 */
export async function loadReportDocument(
  reportId: number,
): Promise<ReportDocument | null> {
  // One snapshot, not two statements.
  //
  // The report row carries `revision` and the findings are a second query. A
  // finding PATCH commits its text and its `revision + 1` in ONE transaction,
  // so landing between these two reads gives a document whose revision is N and
  // whose finding text is N+1. The PDF then prints "Revision N" over revision
  // N+1 content, which is precisely the identification the revision line
  // exists to provide. It self-heals on the next download, but the copy already
  // handed to a general contractor does not.
  //
  // REPEATABLE READ specifically, not a bare transaction. Drizzle issues a
  // plain BEGIN and Postgres defaults to READ COMMITTED, where every statement
  // takes a fresh snapshot and the tear survives untouched: that would look
  // like a fix and be none. Found by the concurrency review.
  return db.transaction(
    async (tx) => {
      // innerJoin on projects, matching the read routes: project_id is NOT NULL
      // behind a foreign key, so a matching project always exists and the inner
      // join states that invariant rather than inviting a null check that can
      // never fire.
      const [row] = await tx
        .select({ report: reportsTable, projectName: projectsTable.name })
        .from(reportsTable)
        .innerJoin(projectsTable, eq(reportsTable.projectId, projectsTable.id))
        .where(eq(reportsTable.id, reportId));

      if (!row) return null;

      const { report, projectName } = row;

      const findings = await tx
        .select()
        .from(findingsTable)
        .where(eq(findingsTable.reportId, reportId))
        // This is the WITHIN-GROUP sequence, not the order the document is read
        // in. Since card 86bb8wwwz the findings group by readiness status first,
        // and that ordering lives in orderFindingsForDisplay because the web
        // app reads findings through a different query (buildReportResponse in
        // routes/reports.ts) and the two have to agree. Do not add a status
        // clause here without deleting the one there; a second implementation
        // is the bug that function exists to prevent.
        //
        // Kept explicit rather than dropped: the helper does its own
        // finding_order tiebreak, so this is not load bearing for correctness,
        // but an unordered read makes every debugging session start by
        // wondering whether the rows arrived in a stable order.
        .orderBy(asc(findingsTable.findingOrder));

      return buildDocument(report, projectName, findings);
    },
    { isolationLevel: "repeatable read" },
  );
}

type ReportRow = typeof reportsTable.$inferSelect;
type FindingRow = typeof findingsTable.$inferSelect;

function buildDocument(
  report: ReportRow,
  projectName: string,
  findings: FindingRow[],
): ReportDocument {
  return {
    reportId: report.id,
    projectName,
    walkthroughDate: report.walkthroughDate,
    summary: report.summary,
    overallStatus: report.overallStatus as SiteStatus,
    actionItemsForGc: report.actionItemsForGc,
    revision: report.revision,
    updatedAt: report.updatedAt,
    findings: orderFindingsForDisplay(findings).map(
      ({ row: f, displayOrder }) => ({
        displayOrder,
        timestamp: f.timestamp,
        title: f.title,
        location: f.location,
        description: f.description,
        status: f.status as SiteStatus,
        trade: f.trade,
        screenshotPath: f.screenshotPath,
        addedOn: calendarDayAt(f.createdAt),
      }),
    ),
  };
}
