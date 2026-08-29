import fs from "fs/promises";
import { desc, eq } from "drizzle-orm";
import { db, reportJobsTable } from "@workspace/db";
import { VIDEOS_DIR } from "./storage-paths";
import { containedIn } from "./report-artifacts";
import { DISK_LOW_BYTES } from "./orphan-artifact-sweep";
import { diskUsage } from "./orphan-artifact-sweep-boot";
import { logger } from "./logger";

/**
 * How long a failed walkthrough survives, so a project manager can retry it.
 *
 * A BYTE BUDGET RATHER THAN A TIME WINDOW, and that is the whole decision. The
 * catastrophic failure here is a full disk, which takes the entire service down
 * rather than one report, so the bound has to be the thing that cannot be
 * exceeded. A 24 hour window on this volume is twenty worst-case files, which
 * is the disk twice over.
 *
 * WHERE 2GiB COMES FROM, argued from the volume rather than inherited. The disk
 * is 10GB and also holds every screenshot, every servable PDF, seven days of
 * frame strips and every live upload. Reserve `DISK_LOW_BYTES` free, reserve
 * another gigabyte for one active plus one incoming worst-case upload, spend
 * 2GiB here, and roughly 5.3GiB is left for the durable artifacts. Four
 * worst-case walkthroughs fit, and in practice a walkthrough is well under the
 * 500MB ceiling, so it is usually many more.
 *
 * There is no failure rate to size this against: production had eight jobs in
 * its first twenty four days and every one of them succeeded. The number is
 * therefore derived from what must not happen rather than from what has.
 */
export const FAILED_VIDEO_BUDGET_BYTES = 2 * 1024 * 1024 * 1024;

/** One failed job's walkthrough, as retention judges it. */
export type FailedVideoCandidate = {
  videoPath: string;
  /** When the row reached `failed`. `updated_at`, stamped by the terminal write. */
  failedAt: Date;
  sizeBytes: number;
};

/**
 * The budget this pass may actually spend, given how full the disk already is.
 *
 * `totalFailedBytes + freeBytes` is the free space there WOULD be if every
 * failed walkthrough were deleted, so subtracting the reserve gives what may be
 * spent on retention while still leaving `DISK_LOW_BYTES` free. Capped by the
 * nominal budget, floored at zero, so a disk that is already past the reserve
 * retains nothing rather than asking for a negative amount.
 *
 * Written as an expression an assertion can distinguish from an arbitrary
 * clamp. "Retain less when the disk is low" is not testable; this is.
 *
 * A NULL READING FALLS BACK TO THE FULL BUDGET, deliberately, and this is the
 * one place the two failure directions are not symmetric. `diskUsage` returns
 * null rather than throwing, so a null means we do not know. Guessing low
 * deletes a project manager's walkthrough on no evidence; guessing high holds
 * at most the nominal budget, which is the bound this module exists to enforce
 * and is safe on its own.
 */
export function retentionBudget(
  totalFailedBytes: number,
  freeBytes: number | null,
): number {
  if (freeBytes === null) return FAILED_VIDEO_BUDGET_BYTES;
  const spendable = totalFailedBytes + freeBytes - DISK_LOW_BYTES;
  return Math.min(FAILED_VIDEO_BUDGET_BYTES, Math.max(0, spendable));
}

/**
 * Which failed walkthroughs to keep, newest failure first, until the budget is
 * spent.
 *
 * IT KEEPS GOING PAST THE FIRST FILE THAT DOES NOT FIT. Stopping there would
 * throw away every smaller, older walkthrough behind one large one, for no
 * gain: the budget is about bytes, and a file that fits, fits. The cost is that
 * the kept set is not a prefix of the ordering, which is exactly what a test
 * has to assert, because a selector that stops early passes any assertion about
 * the total staying under budget.
 *
 * NEWEST FIRST IS AN EVICTION RANK, NOT A RETRY WINDOW, and the difference
 * matters to whoever reads this next. The fifth worst-case failure evicts the
 * oldest immediately, whether or not that project manager has looked at it. A
 * walkthrough that keeps failing also re-enters at the top on every retry, so
 * it can evict other people's. Both are accepted rather than solved: each press
 * costs a run, and the alternative is a per-person share of a budget on a
 * five-person tool.
 *
 * The tie-break on path is not decoration. Two rows can carry the same
 * `updated_at`, and without it the kept set depends on the order the database
 * happened to return, which is a test that passes until it does not.
 */
export function selectRetainedVideos(
  candidates: readonly FailedVideoCandidate[],
  budgetBytes: number,
): string[] {
  const ordered = [...candidates].sort((a, b) => {
    const byTime = b.failedAt.getTime() - a.failedAt.getTime();
    return byTime !== 0 ? byTime : a.videoPath.localeCompare(b.videoPath);
  });

  const retained: string[] = [];
  let spent = 0;
  for (const candidate of ordered) {
    if (spent + candidate.sizeBytes > budgetBytes) continue;
    spent += candidate.sizeBytes;
    retained.push(candidate.videoPath);
  }
  return retained;
}

export type FailedVideoRetentionDeps = {
  readFailedVideos?: () => Promise<{ videoPath: string; failedAt: Date }[]>;
  statBytes?: (videoPath: string) => Promise<number | null>;
  unlink?: (videoPath: string) => Promise<void>;
  freeBytes?: () => Promise<number | null>;
  log?: Pick<typeof logger, "warn" | "info">;
};

export type FailedVideoRetentionOutcome = {
  /** The paths this pass decided to keep. The video sweep protects these. */
  retained: Set<string>;
  removed: number;
};

async function readFailedVideosFromDb(): Promise<
  { videoPath: string; failedAt: Date }[]
> {
  const rows = await db
    .select({
      videoPath: reportJobsTable.videoPath,
      failedAt: reportJobsTable.updatedAt,
    })
    .from(reportJobsTable)
    .where(eq(reportJobsTable.status, "failed"))
    .orderBy(desc(reportJobsTable.updatedAt));
  return rows;
}

/**
 * Delete the failed walkthroughs that do not fit the budget, keep the rest.
 *
 * IT THROWS WHEN IT CANNOT READ WHAT IT PROTECTS, and that is the safety
 * property rather than an oversight. An empty keep set is permission to delete
 * everything, which is the same rule `orphan-artifact-sweep.ts` states for its
 * own population. The two callers each handle the throw the way their own
 * failure mode requires: the sweep lets it abort the pass, so nothing is
 * unlinked, and the runner catches and logs, because a cleanup failure that
 * rejects out of `runJob` crashes the drain and stalls the queue.
 *
 * A path outside `VIDEOS_DIR` is refused and logged, never unlinked.
 * `video_path` is unrestricted text on a row that can be as old as this
 * product, and the sweep this replaces got containment for free by enumerating
 * a directory rather than by trusting a column. Reading a column instead gives
 * that property up unless it is asked for, and `containedIn` is the one place
 * that question is answered here.
 *
 * A file that has already gone reports null rather than throwing, and is simply
 * not a candidate: it occupies no bytes and there is nothing to unlink.
 */
export async function enforceFailedVideoRetention(
  deps: FailedVideoRetentionDeps = {},
): Promise<FailedVideoRetentionOutcome> {
  const readFailedVideos = deps.readFailedVideos ?? readFailedVideosFromDb;
  const log = deps.log ?? logger;
  const statBytes =
    deps.statBytes ??
    (async (videoPath: string) => {
      try {
        return (await fs.stat(videoPath)).size;
      } catch {
        return null;
      }
    });
  const unlink = deps.unlink ?? ((videoPath: string) => fs.unlink(videoPath));
  const freeBytes =
    deps.freeBytes ?? (async () => (await diskUsage())?.freeBytes ?? null);

  const rows = await readFailedVideos();

  const candidates: FailedVideoCandidate[] = [];
  for (const row of rows) {
    const contained = await containedIn(VIDEOS_DIR, row.videoPath);
    if (contained.kind === "outside") {
      log.warn(
        { videoPath: row.videoPath },
        "a failed job names a walkthrough outside the video directory; refusing to touch it",
      );
      continue;
    }
    const sizeBytes = await statBytes(row.videoPath);
    if (sizeBytes === null) continue;
    candidates.push({
      videoPath: row.videoPath,
      failedAt: row.failedAt,
      sizeBytes,
    });
  }

  const totalFailedBytes = candidates.reduce((sum, c) => sum + c.sizeBytes, 0);
  const budget = retentionBudget(totalFailedBytes, await freeBytes());
  const retained = new Set(selectRetainedVideos(candidates, budget));

  let removed = 0;
  for (const candidate of candidates) {
    if (retained.has(candidate.videoPath)) continue;
    try {
      await unlink(candidate.videoPath);
      removed++;
    } catch (err) {
      log.warn(
        { err, videoPath: candidate.videoPath },
        "could not remove a failed job's walkthrough past the retention budget",
      );
    }
  }

  if (removed > 0) {
    log.warn(
      { removed, budget, totalFailedBytes },
      "removed failed walkthroughs past the retention budget",
    );
  }

  return { retained, removed };
}
