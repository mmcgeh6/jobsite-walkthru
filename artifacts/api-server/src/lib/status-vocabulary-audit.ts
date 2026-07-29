import { db, reportsTable, findingsTable } from "@workspace/db";
import { notInArray } from "drizzle-orm";
import { SITE_STATUSES } from "./status-vocabulary";

/**
 * Find stored status values that are no longer part of the agreed vocabulary.
 *
 * This exists because migration 0006 cannot fully close its own gap. Render runs
 * migrations BEFORE the new image goes live, so in that window the old code is
 * still writing the retired vocabulary after the rewrite has already run, and
 * migrations are append-only, so those rows stay stale for ever.
 *
 * Nothing else would notice. Both columns are plain `text`, so the database
 * accepts anything; the stats route counts an unrecognised value into no bucket
 * by design; and both badge renderers fall back rather than throw. A stale row
 * therefore surfaces as a slightly wrong page, months later, to whoever happens
 * to read it. Checking on boot turns that into a log line on the next deploy.
 *
 * selectDistinct so the result is the set of offending VALUES, not a row count:
 * knowing it is "NEEDS ATTENTION" tells you which UPDATE to re-run, knowing it is
 * "3 rows" does not.
 */
export async function findRetiredStatusValues(): Promise<{
  reports: string[];
  findings: string[];
}> {
  const [staleReports, staleFindings] = await Promise.all([
    db
      .selectDistinct({ status: reportsTable.overallStatus })
      .from(reportsTable)
      .where(notInArray(reportsTable.overallStatus, [...SITE_STATUSES])),
    db
      .selectDistinct({ status: findingsTable.status })
      .from(findingsTable)
      .where(notInArray(findingsTable.status, [...SITE_STATUSES])),
  ]);

  return {
    reports: staleReports.map((row) => row.status),
    findings: staleFindings.map((row) => row.status),
  };
}
