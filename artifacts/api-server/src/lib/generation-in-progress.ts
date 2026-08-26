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
export function unfinishedJobCountQuery() {
  return db
    .select({ n: count() })
    .from(reportJobsTable)
    .where(inArray(reportJobsTable.status, ["queued", "running"]));
}

/**
 * Busy means AT LEAST ONE, and the boundary is extracted so it can be tested.
 *
 * It looks too small to be worth its own function. It is not: measured by
 * review, rewriting `> 0` as `> 1` left the entire 1790-test suite green, and
 * what that mutation means is that one report generating answers "nothing is
 * generating" and BOTH disk reclaimers proceed to delete out from under a live
 * pipeline. Every sweep test injects this predicate as a fixture, so the suite
 * measured the sweeps' reaction to an answer and never the answer.
 *
 * `Number(n ?? 0)`, because a Postgres `count()` arrives through drizzle as a
 * string on some paths and a number on others, and `"1" > 0` is true only by
 * coercion that a stricter comparison would lose.
 */
export function anyUnfinished(n: unknown): boolean {
  return Number(n ?? 0) > 0;
}

export async function generationInProgress(): Promise<boolean> {
  const [row] = await unfinishedJobCountQuery();
  return anyUnfinished(row?.n);
}
