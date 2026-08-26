import { count, inArray } from "drizzle-orm";
import { db, reportJobsTable } from "@workspace/db";

/**
 * Is any report being generated right now?
 *
 * ONE COPY, because two disk reclaimers ask it and the answer decides whether
 * either of them may delete a client's jobsite pictures. It was written inline
 * inside `frame-strip-boot.ts` first; a second hand-written copy in the orphan
 * sweep is exactly the shape that drifts, and the drift would be silent in the
 * dangerous direction: a predicate that answers "no" too readily turns both
 * sweeps into a delete out from under a live pipeline.
 *
 * `queued` AND `running`. A queued job has no directory yet, so including it
 * looks redundant; it is not. The runner is kicked at boot and a queued job can
 * be claimed and start writing while a pass is still walking the tree, so the
 * pass has to treat a queue that is merely about to move as busy. This is the
 * same status pair `sweepOrphanedVideos` protects videos with.
 */
export async function generationInProgress(): Promise<boolean> {
  const [row] = await db
    .select({ n: count() })
    .from(reportJobsTable)
    .where(inArray(reportJobsTable.status, ["queued", "running"]));
  return Number(row?.n ?? 0) > 0;
}
