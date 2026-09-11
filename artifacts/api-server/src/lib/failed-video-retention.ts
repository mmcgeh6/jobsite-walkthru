import fs from "fs/promises";
import { desc, eq } from "drizzle-orm";
import { db, reportJobsTable } from "@workspace/db";
import { VIDEOS_DIR } from "./storage-paths";
import { containedIn } from "./report-artifacts";
import { isRefusedWalkthroughMessage } from "./refused-walkthrough";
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
 * `REFUSED_WALKTHROUGH_HOLD_BYTES` spends up to another gibibyte on the same
 * volume, so the worst case for both failed populations is 3GiB and the
 * remainder above is 4.3GiB rather than 5.3GiB. That gibibyte is the first
 * thing given back: `refusedHoldBudget` subtracts what retention actually kept
 * before it spends anything, so the hold reaches zero while this budget is
 * still whole.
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
  /**
   * Did the analysis provider refuse these exact bytes?
   *
   * REQUIRED, not optional. Optional would let a caller that forgets it
   * classify a refused walkthrough as retryable by omission, and the
   * rendered-SQL pin cannot see a fake's projection, so nothing else would
   * notice. A caller has to decide; a missing field is a compile error. The
   * test helper in this module's spec decides `false` by default, so selector
   * fixtures opt out deliberately rather than by accident.
   */
  refused: boolean;
  /**
   * Did the project manager clear this failure off their home page?
   *
   * REQUIRED for the same reason `refused` is. A caller that forgot it would
   * classify a dismissed walkthrough as live by omission, which is the
   * direction that hoards: it would keep competing for the retryable budget
   * long after anything could act on it.
   */
  dismissed: boolean;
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
 *
 * A REFUSED WALKTHROUGH IS NOT A CANDIDATE AT ALL, ahead of the rank and ahead
 * of the arithmetic. The provider read those exact bytes and said no, and the
 * current bundle renders no Retry for that, so it must never compete for the
 * budget a project manager's retryable upload depends on. Ranking it last
 * instead would hold it until something else needed the space, which leaves a
 * walkthrough nobody can act on outliving one somebody can whenever the disk
 * is roomy.
 *
 * It is not deleted on the spot either: `selectHeldRefusedVideos` holds it out
 * of a SEPARATE budget for a week, so a refusal that turns out to be wrong can
 * still be looked at. Two budgets rather than one rank, because the two
 * populations answer different questions and only one of them has a control
 * beside it.
 *
 * A DISMISSED WALKTHROUGH IS DROPPED HERE TOO, ahead of the rank and the
 * arithmetic for the same reason a refusal is: nothing renders a Retry once the
 * panel is gone, so it must not compete for the budget a live failure depends
 * on, and the floor below must not reach for one either.
 *
 * DROPPED FROM ELIGIBILITY, NOT FROM THE MEASUREMENT, and that distinction is
 * load-bearing rather than pedantic. Its bytes still count in
 * `totalFailedBytes`, because that number means "the free space there WOULD be
 * if every failed walkthrough were deleted" and this pass is about to delete
 * exactly this one. Taking them out of the total instead shrinks BOTH budgets,
 * and the one that runs out first is the hold: 400MB dismissed, 400MB live and
 * a 100MB refusal against a reserve of 1GiB and 724MB free leaves the hold 200MB
 * with the bytes counted and ZERO without them, so the refusal this card exists
 * to keep would be deleted by the fix for it.
 */
export function selectRetainedVideos(
  candidates: readonly FailedVideoCandidate[],
  budgetBytes: number,
): string[] {
  // ONE PLACE, ahead of both the rank and the arithmetic. A refusal dropped
  // at the push still spends bytes and evicts a retryable file to pay for one
  // it is not keeping; a refusal dropped only from the loop comes back through
  // the floor below. Removing it from the population answers both at once.
  //
  // A DISMISSED RETRYABLE WALKTHROUGH THEREFORE GOES SOONER THAN IT USED TO.
  // Dismissing used to delete the row, so the file became an orphan and
  // `sweepOrphanedVideos` took it on its next hourly tick, but not before an
  // hour of mtime grace. The row survives now, so this pass sees the file and
  // unlinks it on its very next run. That is deliberate: the grace protects a
  // file that may still be being written, and a dismissed row's upload
  // finished long ago, since only a `failed` row can be dismissed. What is NOT
  // affected is a refusal, which is held for its full window whether or not it
  // was dismissed.
  const ordered = candidates
    .filter((c) => !c.refused && !c.dismissed)
    .sort((a, b) => {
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

  // THE NEWEST FAILURE SURVIVES A BUDGET OF ZERO, and this floor is not
  // caution, it is the difference between a budget and a purge.
  //
  // The clamp reaches zero whenever free space is under the reserve while the
  // failed population is small, and without this the pass then evicts EVERY
  // failed walkthrough in the product in one go: every project manager's Retry
  // disappears at once, seconds after the panel offered it. Worse, it does not
  // even fix the thing that caused it. The pressure in that state comes from
  // live uploads, not from these files, so the delete buys the disk a moment
  // and costs several people a drive back to a jobsite.
  //
  // One file, the newest failure somebody can still retry, since neither a
  // refusal nor a dismissal is in `ordered`. What actually answers a full disk
  // is the orphan sweep and the upload ceiling, not this.
  if (retained.length === 0 && ordered.length > 0) {
    retained.push(ordered[0].videoPath);
  }
  return retained;
}

/**
 * How long a refused walkthrough is held before it is purged.
 *
 * A REFUSAL CAN BE WRONG, which is the only reason this window exists. The
 * provider can answer with the invalid-argument code on a file that is fine,
 * and this product's own mime fallback can label a recording in a way the
 * provider then rejects. Before this hold the classification and the deletion
 * happened in the same drain step, so the first person to notice a wrong
 * refusal found nothing left to look at. Seven days is the span in which a
 * project manager comes back to a jobsite report at all; past it the recording
 * is stale enough that re-filming is the answer anyway.
 */
export const REFUSED_WALKTHROUGH_HOLD_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * The most the hold may ever occupy.
 *
 * A WINDOW ALONE WOULD BE A DISK-FILL, and that is not a hypothetical: seven
 * days of 500MB refusals is half this volume held beyond every reclaim path,
 * which is the exact failure `FAILED_VIDEO_BUDGET_BYTES` exists to prevent and
 * takes the whole service down rather than one report. So the hold is bounded
 * the same way the retryable budget is, by bytes, and the window only decides
 * which bytes are eligible.
 *
 * Half the retryable budget, because a walkthrough somebody can still press
 * Retry on is worth more disk than one nobody can act on.
 */
export const REFUSED_WALKTHROUGH_HOLD_BYTES = 1024 * 1024 * 1024;

/**
 * The bytes the hold may spend, decided LAST, from what retention actually
 * kept.
 *
 * THE ORDER IS THE DECISION HERE. Subtracting the nominal
 * `FAILED_VIDEO_BUDGET_BYTES` instead would leave a positive hold only when the
 * failed population plus free space exceeds 3GiB, and steady-state free space
 * on this volume is well under that: the hold would be inert in precisely the
 * state it exists for, while every assertion about it still passed. Crediting
 * `retryableKeptBytes` asks the real question, which is what is left after the
 * retryable population has taken its share.
 *
 * Otherwise it is `retentionBudget`'s expression, with the same null rule and
 * the same reasoning: `diskUsage` answers null when it does not know, and
 * guessing low deletes a recording on no evidence while guessing high holds at
 * most the nominal cap, which is a bound that is safe on its own.
 */
export function refusedHoldBudget(
  totalFailedBytes: number,
  freeBytes: number | null,
  retryableKeptBytes: number,
): number {
  if (freeBytes === null) return REFUSED_WALKTHROUGH_HOLD_BYTES;
  const spendable =
    totalFailedBytes + freeBytes - DISK_LOW_BYTES - retryableKeptBytes;
  return Math.min(REFUSED_WALKTHROUGH_HOLD_BYTES, Math.max(0, spendable));
}

/**
 * Which refused walkthroughs to hold, newest refusal first, until the budget is
 * spent.
 *
 * NO FLOOR, and that is the one place this deliberately differs from
 * `selectRetainedVideos`. That floor keeps the newest retryable failure at a
 * budget of zero because the panel offers a Retry beside it that would
 * otherwise vanish seconds after it appeared. Nothing sits beside a refusal, so
 * a floor here would be hoarding footage nobody can act on while the disk
 * fills, which is the trade this module exists to refuse.
 *
 * Everything else matches: the eviction rank is the refusal time, the loop
 * keeps going past a file that does not fit because the budget is about bytes,
 * and the tie-break on path stops the answer depending on the order the
 * database happened to return.
 *
 * EXACTLY AT THE WINDOW PURGES. The comparison is strict, so the boundary
 * belongs to the purge rather than to the hold, and a test can tell the two
 * apart.
 *
 * A DISMISSED REFUSAL RANKS BEHIND EVERY LIVE ONE, ahead of the failure time.
 * It is still held, because that is this card's whole point, but the budget is
 * a gibibyte and the upload ceiling is 500MB, so this population is two files
 * wide in the worst case. Without this key a refusal nobody has looked at since
 * they cleared it off their home page could evict one a project manager still
 * has on screen, purely for having failed more recently. Before dismissals
 * joined this population the question could not arise.
 */
export function selectHeldRefusedVideos(
  candidates: readonly FailedVideoCandidate[],
  now: Date,
  budgetBytes: number,
): string[] {
  const cutoff = now.getTime() - REFUSED_WALKTHROUGH_HOLD_MS;
  // A DISMISSAL DOES NOT MOVE A REFUSAL IN THIS RANK, deliberately, and the
  // version that did was written first. Ranking a dismissed refusal last reads
  // well: nothing renders a Retry beside it, so keeping the one still on
  // screen looks like the better spend. But the hold is one gibibyte against a
  // 500MB ceiling, so the population is two files wide in the worst case, and
  // in exactly that case the key decides: the dismissed one loses its slot to
  // a live refusal it would otherwise have outranked, and is unlinked on the
  // next pass, hours into a seven day hold. That is the dismissal shortening
  // the hold, which is the whole thing this file is not allowed to do.
  const ordered = candidates
    .filter((c) => c.refused && c.failedAt.getTime() > cutoff)
    .sort((a, b) => {
      const byTime = b.failedAt.getTime() - a.failedAt.getTime();
      return byTime !== 0 ? byTime : a.videoPath.localeCompare(b.videoPath);
    });

  const held: string[] = [];
  let spent = 0;
  for (const candidate of ordered) {
    if (spent + candidate.sizeBytes > budgetBytes) continue;
    spent += candidate.sizeBytes;
    held.push(candidate.videoPath);
  }
  return held;
}

/**
 * What a stat answered, with GONE and COULD NOT ASK told apart.
 *
 * A single `number | null` cannot make that distinction, and the two need
 * opposite handling: a file that is gone occupies no bytes and has nothing to
 * unlink, while a stat that failed for any other reason is a measurement this
 * pass does not have, on a file the sweep's own stat may well read moments
 * later. Answering null for both is how a transient EMFILE turns into a
 * deletion.
 */
export type StatAnswer =
  | { kind: "size"; bytes: number }
  | { kind: "gone" }
  | { kind: "unreadable"; err: unknown };

async function defaultStatBytes(videoPath: string): Promise<StatAnswer> {
  try {
    return { kind: "size", bytes: (await fs.stat(videoPath)).size };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { kind: "gone" };
    }
    return { kind: "unreadable", err };
  }
}

/** One `failed` row, as the database hands it over. */
export type FailedVideoRow = {
  videoPath: string;
  failedAt: Date;
  /** The sentence the runner stored. The refusal is derived from it. */
  error: string | null;
  /** When the PM cleared this failure off their home page, or null. */
  dismissedAt: Date | null;
};

export type FailedVideoRetentionDeps = {
  readFailedVideos?: () => Promise<FailedVideoRow[]>;
  statBytes?: (videoPath: string) => Promise<StatAnswer>;
  unlink?: (videoPath: string) => Promise<void>;
  freeBytes?: () => Promise<number | null>;
  now?: () => Date;
  log?: Pick<typeof logger, "warn" | "info">;
};

export type FailedVideoRetentionOutcome = {
  /** The paths this pass decided to keep. The video sweep protects these. */
  retained: Set<string>;
  /** Every walkthrough this pass unlinked, for either reason. */
  removed: number;
  /**
   * How many of those the provider had refused: past the hold's window, or
   * inside it with no room in the hold's budget. Both are evictions now, so
   * this no longer means "not for space".
   */
  removedRefused: number;
  /**
   * How many the project manager had dismissed.
   *
   * ITS OWN COUNTER because it is its own reason. Without it these removals
   * land in the budget's arithmetic below and an operator reads that the disk
   * evicted a walkthrough, when in fact somebody cleared it off their home
   * page and the disk was never involved. That is the same conflation the two
   * log lines at the end of this function already exist to undo.
   */
  removedDismissed: number;
};

/**
 * The rows this pass judges, EXPORTED so the statement itself can be pinned.
 *
 * The recording fake the runner's tests drive answers every SELECT from a
 * queue and discards the projection, so the select list, the predicate and the
 * ordering are all invisible to it. That is not a small gap here: swapping
 * `updatedAt` for `createdAt` silently reranks eviction by UPLOAD time instead
 * of failure time, and nothing anywhere would have gone red. Rendered whole
 * through the real dialect, the way `claimableNow` and `heldBack` already are.
 */
export function failedVideoRowsQuery() {
  return db
    .select({
      videoPath: reportJobsTable.videoPath,
      failedAt: reportJobsTable.updatedAt,
      error: reportJobsTable.error,
      dismissedAt: reportJobsTable.dismissedAt,
    })
    .from(reportJobsTable)
    .where(eq(reportJobsTable.status, "failed"))
    .orderBy(desc(reportJobsTable.updatedAt));
}

async function readFailedVideosFromDb(): Promise<FailedVideoRow[]> {
  return await failedVideoRowsQuery();
}

/**
 * Delete the failed walkthroughs that do not fit the budget, keep the rest.
 *
 * IT THROWS WHEN IT CANNOT READ WHAT IT PROTECTS, and that is the safety
 * property rather than an oversight. An empty keep set is permission to delete
 * everything, which is the same rule `orphan-artifact-sweep.ts` states for its
 * own population. Since the refusal rule landed an empty `retained` is
 * REACHABLE on its own, from a population that is entirely refused, so the
 * throw is the only thing separating "nothing is worth keeping" from "nothing
 * could be read". The two callers each handle the throw the way their own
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
 * LEAVING A ROW OUT OF `retained` IS A DELETE ORDER, NOT NEUTRALITY, and this
 * is the property that makes the two refusals above dangerous rather than
 * merely conservative. The sweep's keep set is `queued` and `running` plus
 * whatever this returns, and it unlinks everything else it enumerates. So a row
 * skipped here with a log line saying "refusing to touch it" is handed to a
 * pass that deletes it seconds later, and the log says the opposite of what
 * happened.
 *
 * Hence the distinction between GONE and COULD NOT ASK, which the two answers
 * do not make on their own:
 *
 *   - `containedIn` returns `outside` for a genuinely foreign path AND for any
 *     non-ENOENT realpath failure (EMFILE, EACCES, EIO) on a path that is
 *     really inside. Only the second is reachable by a file the sweep will
 *     enumerate, and it is unjudged rather than foreign, so it is PROTECTED.
 *   - a stat that fails with ENOENT means the file is gone: no bytes, nothing
 *     to unlink, correctly dropped. A stat that fails any other way is the same
 *     transient the sweep's own stat may survive moments later, so it is
 *     PROTECTED rather than dropped.
 *
 * A protected row is kept out of the budget arithmetic as well, because its
 * size is exactly the thing that could not be read.
 */
export async function enforceFailedVideoRetention(
  deps: FailedVideoRetentionDeps = {},
): Promise<FailedVideoRetentionOutcome> {
  const readFailedVideos = deps.readFailedVideos ?? readFailedVideosFromDb;
  const log = deps.log ?? logger;
  const statBytes = deps.statBytes ?? defaultStatBytes;
  const unlink = deps.unlink ?? ((videoPath: string) => fs.unlink(videoPath));
  const freeBytes =
    deps.freeBytes ?? (async () => (await diskUsage())?.freeBytes ?? null);
  const now = deps.now ?? (() => new Date());

  const rows = await readFailedVideos();

  // Rows this pass could not judge. They are kept OUT of the budget arithmetic,
  // because their size is exactly what could not be read, and put INTO the keep
  // set, because omission from it is a delete order.
  const protectedPaths = new Set<string>();
  const candidates: FailedVideoCandidate[] = [];
  for (const row of rows) {
    // ANYTHING BUT `inside`, and refusing only `outside` was the bug.
    // `containedIn` answers with FOUR kinds. The one that matters is
    // `relocated`: a path whose lexical position inside this directory and
    // whose real position differ, which is a symlinked DIRECTORY component in
    // the tree, and `report-artifacts.ts` refuses it outright for the same
    // reason. Refusing only `outside` let that reach the stat and the unlink.
    // `absent` is skipped here rather than left to the stat below, so the log
    // carries the reason.
    //
    // WHAT THIS STILL DOES NOT CATCH, said plainly rather than left implied:
    // `containedIn` realpaths the PARENT, not the candidate, so a symlinked
    // FILE whose parent is genuinely this directory answers `inside`. The stat
    // would then follow it and count somebody else's bytes against the budget.
    // Left as it is because the unlink removes the link rather than the target,
    // and because nothing this product writes puts a link here: one being
    // present means something is already wrong upstream of this pass.
    const contained = await containedIn(VIDEOS_DIR, row.videoPath);
    if (contained.kind !== "inside") {
      log.warn(
        { videoPath: row.videoPath, containment: contained.kind },
        "a failed job names a walkthrough this pass will not judge; protecting it",
      );
      // Protected, not skipped. A genuinely foreign path is never enumerated
      // by the sweep so this costs nothing there; a realpath failure on a path
      // that really is inside answers the same way, and that one WOULD be
      // enumerated and deleted.
      protectedPaths.add(row.videoPath);
      continue;
    }

    const size = await statBytes(row.videoPath);
    if (size.kind === "gone") continue;
    if (size.kind === "unreadable") {
      log.warn(
        { videoPath: row.videoPath, err: size.err },
        "could not measure a failed walkthrough; protecting it rather than judging it",
      );
      protectedPaths.add(row.videoPath);
      continue;
    }
    candidates.push({
      videoPath: row.videoPath,
      failedAt: row.failedAt,
      sizeBytes: size.bytes,
      refused: isRefusedWalkthroughMessage(row.error),
      // LOOSE, and the direction is the point. A row that arrives without the
      // column at all is `undefined`, which `!== null` reports as dismissed:
      // every failed walkthrough in the product would then be dropped from
      // `ordered`, emptying it so the floor cannot save one either, and this
      // pass would unlink the lot. `!= null` classifies a missing value as NOT
      // dismissed, which keeps the file.
      dismissed: row.dismissedAt != null,
    });
  }

  const totalFailedBytes = candidates.reduce((sum, c) => sum + c.sizeBytes, 0);
  // READ ONCE. Two readings of a live disk can straddle a write, and the hold's
  // budget is derived from the same number the retryable budget spent.
  const free = await freeBytes();
  const budget = retentionBudget(totalFailedBytes, free);
  const retainedPaths = new Set(selectRetainedVideos(candidates, budget));
  const retainedBytes = candidates.reduce(
    (sum, c) => (retainedPaths.has(c.videoPath) ? sum + c.sizeBytes : sum),
    0,
  );
  const held = selectHeldRefusedVideos(
    candidates,
    now(),
    refusedHoldBudget(totalFailedBytes, free, retainedBytes),
  );
  const retained = new Set([...retainedPaths, ...held, ...protectedPaths]);

  let removed = 0;
  let removedRefused = 0;
  let removedDismissed = 0;
  for (const candidate of candidates) {
    if (retained.has(candidate.videoPath)) continue;
    try {
      await unlink(candidate.videoPath);
      removed++;
      // A dismissed REFUSAL that reaches here is past its window or past the
      // hold's budget, so it is counted as the refusal it is; the dismissal is
      // not why it went.
      if (candidate.refused) removedRefused++;
      else if (candidate.dismissed) removedDismissed++;
      // NAMED, not just counted. This is the only record of which piece of
      // irreplaceable client footage went, and the counts below cannot answer
      // that question after a classification turns out to have been wrong.
      log.info(
        {
          videoPath: candidate.videoPath,
          refused: candidate.refused,
          dismissed: candidate.dismissed,
        },
        "removed a failed job's walkthrough",
      );
    } catch (err) {
      log.warn(
        {
          err,
          videoPath: candidate.videoPath,
          refused: candidate.refused,
          dismissed: candidate.dismissed,
        },
        "could not remove a failed job's walkthrough",
      );
    }
  }

  // TWO LINES, because the single one they replace named the budget for every
  // removal. An operator reading it saw disk pressure evicting a walkthrough
  // where the pass had cleared up one that could never have been retried.
  if (removedRefused > 0) {
    log.warn(
      { removedRefused },
      "removed refused walkthroughs, which cannot be retried",
    );
  }
  if (removedDismissed > 0) {
    log.info(
      { removedDismissed },
      "removed walkthroughs their project manager had dismissed",
    );
  }
  if (removed > removedRefused + removedDismissed) {
    log.warn(
      {
        removedForBudget: removed - removedRefused - removedDismissed,
        budget,
        totalFailedBytes,
      },
      "removed failed walkthroughs past the retention budget",
    );
  }

  return { retained, removed, removedRefused, removedDismissed };
}
