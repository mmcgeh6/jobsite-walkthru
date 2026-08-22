import path from "path";
import fs from "fs/promises";
import { STRIP_DIR_NAME } from "./frame-strip";
import { containedIn } from "./report-artifacts";

/**
 * How long a project manager has to change a finding's screenshot.
 *
 * SEVEN DAYS, and it is a decision rather than a number nobody thought about. A
 * PM films a walkthrough and reviews the report inside a working week; the disk
 * this runs on is 10GB and is already the subject of its own card; and moving
 * it is one constant. The picker will show the date, so a PM is never surprised
 * by an absence.
 *
 * A COLUMN, not the file's mtime, and that is the load-bearing half. The
 * surface has to be able to say WHY a strip is gone, and a sweep that has not
 * run yet must not make an expired frame look available. Reading availability
 * off the filesystem makes retention mean "seven days, or until the process
 * next restarts, whichever is longer", which is not a promise anyone can write
 * on a screen.
 */
export const STRIP_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * The longest a report may spend pulling alternate frames.
 *
 * There is no job-level deadline above the per-call ffmpeg timeout, so a wedged
 * binary costs that timeout PER FINDING, sequentially: `frame-extractor.ts`
 * sizes its own 30 seconds against a 30-finding report burning 15 minutes of
 * the one worker this service runs. Adding a second pass per finding doubles
 * that, and the queue is FIFO with a concurrency of one, so the cost lands on
 * the next PM's upload rather than on the one that caused it.
 *
 * Four minutes is roughly a quarter of that existing worst case. Past it,
 * findings simply get no strip, which is a state the surface draws anyway. It
 * bounds only the OPTIONAL half: the screenshots themselves are never skipped,
 * because a report without them is a worse product than a report without a
 * picker.
 */
export const EXTRACTION_BUDGET_MS = 4 * 60 * 1000;

/**
 * How often the reclamation runs.
 *
 * AN INTERVAL, NOT A BOOT HOOK, and the difference is the whole guarantee. A
 * boot sweep is triggered by deploys, and deploys have nothing to do with the
 * retention horizon: on a busy week the service restarts several times a day
 * and the sweep removes nothing, because nothing is old enough yet; on a quiet
 * fortnight the process stays up past the horizon and NOTHING IS EVER
 * RECLAIMED, which is precisely when the disk is at risk. The trigger and the
 * deadline have to be correlated, and only a timer does that.
 */
export const STRIP_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

/**
 * How long a working directory may sit before it is treated as abandoned.
 *
 * `frame-extractor.ts` writes its transient candidates into a `.cand-XXXXXX`
 * directory and removes it in a `finally`. A SIGKILL, an OOM kill or a Render
 * container replacement mid-extraction skips that entirely and strands up to
 * eight JPEGs inside a live report's screenshot directory, where nothing
 * reclaims them: the video sweep covers `VIDEOS_DIR` only and a retry mints a
 * fresh report directory rather than reusing the old one. That leak predates
 * this feature; collecting it here costs one extra pattern.
 *
 * An hour, because the job runner is kicked before this ever runs and a
 * requeued job can be mid-extraction. A fresh `mkdtempSync` has an mtime of
 * roughly now, so an hour is far past anything live.
 */
export const WORKDIR_GRACE_MS = 60 * 60 * 1000;

/** The transient working directories `frame-extractor.ts` leaves behind. */
export const WORKDIR_NAME = /^\.cand-/;

export type SweepRefusal = "outside" | "relocated" | "not-a-directory";

export interface StripSweepDeps {
  /**
   * Whether any report is being generated right now.
   *
   * THE GRACE PERIOD ALONE IS NOT ENOUGH, and the arithmetic is why. A strip
   * directory is unreferenced from the moment `extractStrip` creates it until
   * the transaction at the end of generation commits its row. The strip budget
   * bounds only the OPTIONAL pass; the primary `extractFrame` has no
   * report-level deadline, so a report with enough findings can spend
   * `FFMPEG_TIMEOUT_MS` on each of them and outrun any fixed grace: 120 wedged
   * findings is sixty minutes on its own.
   *
   * So the sweep asks instead of guessing. This is the same question
   * `sweepOrphanedVideos` asks before removing a video, for the same reason, and
   * the cost of answering yes is one hour of disk rather than a strip deleted
   * out from under the report that is writing it.
   */
  generationInProgress: () => Promise<boolean>;
  /** Report directories to look inside. Absolute. */
  listReportDirs: () => Promise<string[]>;
  /** Entries of one report directory, with whether each is a directory. */
  listEntries: (
    dir: string,
  ) => Promise<Array<{ name: string; isDirectory: boolean; mtimeMs: number }>>;
  /** Recursive remove. */
  remove: (dir: string) => Promise<void>;
  /** Strip directories the database still considers live, absolute paths. */
  liveStripDirs: () => Promise<Set<string>>;
  now: () => number;
}

export interface StripSweepResult {
  removedStrips: string[];
  removedWorkdirs: string[];
  refused: Array<{ path: string; reason: SweepRefusal }>;
  /** The pass did nothing because a report was mid-generation. */
  skippedForGeneration?: boolean;
}

/**
 * Reclaim the alternate frames nothing can reach any more.
 *
 * TWO POPULATIONS, one pass:
 *
 *   - `strip_<n>` directories whose rows are gone or expired. The DATABASE
 *     decides, not the mtime, so a strip stays exactly as long as the column
 *     the surface reads from says it does.
 *   - `.cand-XXXXXX` working directories older than the grace period, which are
 *     the pre-existing leak described above and are decided by mtime, because
 *     nothing ever recorded them.
 *
 * THREE THINGS KEEP THE REMOVAL INSIDE THE TREE, and it is worth naming which
 * does what, because an earlier version of this comment credited `containedIn`
 * with all of it and that is not what it checks. `containedIn` realpaths the
 * PARENT of the candidate, so for this caller it validates the report directory
 * and by construction never inspects `strip_<n>` itself:
 *
 *   1. the entry is rejected unless `lstat` says it is a real directory, which
 *      is what refuses a `strip_<n>` that is a symlink;
 *   2. `containedIn` realpaths the parent chain, which is what refuses a
 *      relocated report directory;
 *   3. the removal primitive does not follow links, which is what keeps a
 *      symlink INSIDE a strip directory from reaching outside it.
 *
 * Three is a property of `fs.rm`, not of anything here, and a test pins it so a
 * swap of the primitive for anything that resolves before removing goes red.
 * This repository shipped a symlink escape here once, with a test asserting the
 * removal was correct.
 *
 * Pure of the filesystem and the clock so the suite can drive it. Every
 * removal is individually guarded, because one EACCES must not abandon the
 * rest: a single unremovable directory would otherwise stop the disk being
 * reclaimed at all, which is the failure the sweep exists to prevent.
 */
export async function sweepStripDirectories(
  root: string,
  deps: StripSweepDeps,
): Promise<StripSweepResult> {
  const result: StripSweepResult = {
    removedStrips: [],
    removedWorkdirs: [],
    refused: [],
  };

  // ASKED FIRST, and it stops the whole pass rather than filtering it. Nothing
  // here can tell which report directory belongs to the job that is running: the
  // pipeline mints `report_<uuid>` itself and the job row does not learn the
  // report id until the same transaction that writes the rows. Skipping
  // entirely is the version of this that cannot be got subtly wrong, and a pass
  // skipped costs an hour of disk.
  if (await deps.generationInProgress()) {
    return { ...result, skippedForGeneration: true };
  }

  const live = await deps.liveStripDirs();
  const now = deps.now();
  const reportDirs = await deps.listReportDirs();

  for (const reportDir of reportDirs) {
    let entries: Awaited<ReturnType<StripSweepDeps["listEntries"]>>;
    try {
      entries = await deps.listEntries(reportDir);
    } catch {
      // A report directory that cannot be listed is not a reason to abandon the
      // others. It is also the normal outcome of a report deleted while this
      // pass was walking.
      continue;
    }

    for (const entry of entries) {
      const isStrip = STRIP_DIR_NAME.test(entry.name);
      const isWorkdir = WORKDIR_NAME.test(entry.name);
      if (!isStrip && !isWorkdir) continue;

      const full = path.join(reportDir, entry.name);

      // A NAME is not a directory. `strip_3` could be a file, or a symlink to
      // one, and a recursive remove of a link removes what it points at on some
      // implementations. Checked before containment so the refusal reason says
      // which thing was wrong.
      if (!entry.isDirectory) {
        result.refused.push({ path: full, reason: "not-a-directory" });
        continue;
      }

      // Live rows win over everything, including the mtime. A strip whose row
      // has not expired is in use even if its files happen to be old, which is
      // the normal case: they are written once and never touched again.
      if (isStrip && live.has(full)) continue;

      // THE GRACE PERIOD APPLIES TO BOTH POPULATIONS, and an earlier version
      // gave it only to working directories. That was a real defect, found
      // independently by three reviewers: a strip directory is protected ONLY by
      // having a row, and the rows are written at the END of generation, minutes
      // after `extractStrip` created the directory. An hourly tick landing
      // inside that window deleted strips already extracted, and the transaction
      // then committed rows naming files that were gone. The surface would have
      // reported frames available and every one of them would have 404'd, for
      // the whole retention window, with no path to "expired".
      //
      // It costs nothing on a legitimate reclaim: an expired strip's directory
      // is seven days old, so the grace never binds on it.
      //
      // `<=`, so a directory exactly at the grace is KEPT. "Older than an hour"
      // is strictly older, and the two directions are not symmetric: keeping a
      // dead directory one pass longer costs an hour of disk, while removing a
      // live one takes the frames out from under work in progress. The test
      // pins both sides against an injected clock, because seeded off wall time
      // it passes on elapsed time rather than on the operator.
      if (now - entry.mtimeMs <= WORKDIR_GRACE_MS) continue;

      const contained = await containedIn(root, full);
      if (contained.kind === "outside" || contained.kind === "relocated") {
        result.refused.push({ path: full, reason: contained.kind });
        continue;
      }
      if (contained.kind === "absent") continue;

      try {
        await deps.remove(contained.path);
        if (isStrip) result.removedStrips.push(contained.path);
        else result.removedWorkdirs.push(contained.path);
      } catch {
        // Individually guarded on purpose; see the docblock.
      }
    }
  }

  return result;
}

/**
 * Remove ONE strip directory, with the same checks the hourly sweep applies.
 *
 * Extracted so the picker's purge reuses it instead of writing a second
 * recursive remover. That is not tidiness: a bare
 * `fs.rm(path.dirname(row.path), { recursive: true })` in a route would take its
 * target from a database column, and a malformed in-tree row could then nominate
 * an entire report directory. The sweep already refuses that shape three
 * separate ways and there is no reason for a second opinion about it to exist.
 *
 * Three checks, in this order, each answering a different question:
 *
 *   - the NAME is `strip_<n>`, so nothing else in a report directory is
 *     reachable through this function at all
 *   - `lstat`, not `stat`, so a symlink named `strip_3` is refused rather than
 *     followed. `fs.rm` does not follow links either, which makes this belt and
 *     braces rather than the only guard, and that is the right amount for a
 *     removal
 *   - containment, which is where a stored path pointing outside the tree stops
 *
 * Returns what happened rather than throwing, because the caller is a route
 * whose real work has already committed: a purge that cannot complete is a disk
 * leak the next sweep collects, never a failed request.
 */
export type StripRemoval =
  | { removed: true }
  | {
      removed: false;
      reason: SweepRefusal | "not-a-strip-name" | "absent" | "error";
    };

/**
 * (See the block above for why this exists and what each check answers.)
 *
 * `not-a-strip-name` is its own reason rather than reusing `not-a-directory`,
 * which is what it answered first. The route logs the reason verbatim, so an
 * operator reading "not a directory" about a path whose NAME was wrong is told
 * something false about their own disk.
 */
export async function removeStripDirectory(
  root: string,
  dir: string,
): Promise<StripRemoval> {
  if (!STRIP_DIR_NAME.test(path.basename(dir))) {
    return { removed: false, reason: "not-a-strip-name" };
  }

  let stat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    stat = await fs.lstat(dir);
  } catch {
    return { removed: false, reason: "absent" };
  }
  if (!stat.isDirectory()) {
    return { removed: false, reason: "not-a-directory" };
  }

  const contained = await containedIn(root, dir);
  if (contained.kind === "outside" || contained.kind === "relocated") {
    return { removed: false, reason: contained.kind };
  }
  if (contained.kind === "absent") return { removed: false, reason: "absent" };

  try {
    await fs.rm(contained.path, { recursive: true, force: true });
    return { removed: true };
  } catch {
    return { removed: false, reason: "error" };
  }
}
