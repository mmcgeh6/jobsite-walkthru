import path from "path";
import { containedIn } from "./report-artifacts";

/**
 * Reclaim the report artifacts nothing in the database can reach any more.
 *
 * The disk is 10GB and is SHARED with the video pipeline, which is the part
 * that actually needs the room: one walkthrough can be 500MB. Videos already
 * have a reclaimer (`sweepOrphanedVideos`) and alternate frames have one
 * (`sweepStripDirectories`). Screenshots, PDFs and staged photos had nothing,
 * and the failure mode when the disk fills is that report generation stops
 * while the cause looks nothing like the reason.
 *
 * FOUR POPULATIONS, one pass, and the predicate is different for each because
 * what can be known about them is different:
 *
 *   - a screenshot DIRECTORY that no surviving row points into. The pipeline
 *     names it `report_<uuid>` before it knows whether any frame will come out,
 *     so the name is NOT derivable from the report and the finding rows hold
 *     the only pointers. Deleting the report takes those rows with it.
 *   - `report_manual_<id>`, which IS derivable, and is therefore decided by
 *     whether the report still exists rather than by whether anything points
 *     into it. A finding deleted on its own deliberately leaves its picture
 *     behind, so "no row points here" is true of a live report's manual folder
 *     and must not mean reclaimable.
 *   - a stored PDF that no `reports.pdf_path` names. Includes the `.tmp` files
 *     `ensure-fresh-pdf.ts` renders beside its target, which no column ever
 *     names and which a killed render strands.
 *   - a STAGED photo, which no column ever names either: multer writes it
 *     before the handler runs and every exit from that handler unlinks it, so a
 *     process death in between is the only way one survives. Decided purely by
 *     age, because there is nothing else to ask.
 *
 * Pure of the filesystem, the database and the clock, the same way
 * `frame-strip-retention.ts` is, so the suite can drive every branch. This is a
 * delete loop over client jobsite media, and `removeGuarded` below says exactly
 * which guard refuses which escape, because this repository has already shipped
 * a symlink escape in a sibling module WITH a test asserting the escape was
 * correct.
 */

/**
 * How long an artifact must sit untouched before it is treated as abandoned.
 *
 * ONE HOUR, matching `VIDEO_SWEEP_GRACE_MS` and `WORKDIR_GRACE_MS`, and it is
 * load-bearing in three separate places rather than being belt and braces:
 *
 *   1. the pipeline writes frames into `report_<uuid>` BEFORE the transaction
 *      that inserts the rows pointing at them. `generationInProgress` is the
 *      first guard on that window and this is the second, because the answer to
 *      that question is read once at the top of a pass that then does IO.
 *
 *      BE PRECISE ABOUT WHAT THIS BUYS, because an earlier version of this
 *      comment implied standing protection and there is none. A directory's
 *      mtime moves when an entry is added to or removed from IT, and then never
 *      again: serving a screenshot does not touch it, rendering the PDF does
 *      not, and writing inside an existing `strip_N/` does not. So an hour
 *      after generation ends a live report's directory has zero mtime
 *      protection, permanently, and the KEEP SET is the only thing between it
 *      and a recursive remove. The hour covers the write moment. Nothing else
 *      does, which is why the keep set is where the care goes.
 *   2. `ensure-fresh-pdf.ts` renames its temp file onto the target and stamps
 *      `pdf_path` afterwards, in a separate statement. Between those two the
 *      file exists and no row names it. Measured at 88ms for ten findings and
 *      184ms for twenty-five, so an hour is four orders of magnitude of slack.
 *   3. multer has written a staged photo before the route can record anything
 *      about it at all.
 *
 * The cost of an hour is a handful of megabytes on a disk whose problem is
 * measured in hundreds. The cost of getting it wrong is deleting a picture out
 * from under the report that is writing it, and a screenshot cannot be
 * regenerated once its video is gone.
 */
export const ORPHAN_GRACE_MS = 60 * 60 * 1000;

/**
 * How often the pass runs.
 *
 * SIX HOURS, and unlike the strip sweep this number enforces no promise: these
 * populations only grow on a delete, a crash or a deploy, so there is nothing
 * time-based for the cadence to keep up with. Running it less often is also
 * strictly safer, because every pass is another chance to race a live write.
 *
 * It runs ONCE IMMEDIATELY as well, which is what makes this both the boot
 * sweep the card asked for and a timer. A boot hook alone is wrong for the
 * reason `STRIP_SWEEP_INTERVAL_MS` spells out: a process that stays up for a
 * fortnight never sweeps, which is exactly when the disk is at risk. A timer
 * alone is wrong too, because a service restarting more often than the interval
 * never reaches the first tick. Deploys land on every merge here, so in
 * practice the boot pass is the one that usually runs.
 */
export const ORPHAN_SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** Free space below which an upload is at risk, and the log says so. */
export const DISK_LOW_BYTES = 1024 * 1024 * 1024;

/**
 * Free space below which the next walkthrough cannot land at all.
 *
 * 500MB is the size of ONE walkthrough video, which is the number the card
 * behind this module is built on. Under it, report generation is already
 * broken; the point of naming it in the log is that the resulting failure looks
 * nothing like a full disk from anywhere else in the product.
 */
export const DISK_CRITICAL_BYTES = 500 * 1024 * 1024;

export type OrphanRefusal =
  | "outside"
  | "relocated"
  | "not-a-directory"
  | "not-a-file"
  /** Rewritten between the listing and the removal, so it is live after all. */
  | "touched-since-listing"
  /** A whole population was skipped: its listing or its keep set failed. */
  | "population-failed"
  | "removal-failed";

export interface DiskUsage {
  totalBytes: number;
  freeBytes: number;
}

/** A directory or file the pass declined to touch, and why. Logged, never thrown. */
export interface OrphanRefused {
  path: string;
  reason: OrphanRefusal;
  detail?: string;
}

export interface OrphanSweepResult {
  removedScreenshotDirs: string[];
  removedPdfs: string[];
  removedStagedPhotos: string[];
  /**
   * What a REHEARSAL decided, when nothing was removed.
   *
   * A SEPARATE LIST, never the three above with a flag beside them. A log line
   * reading "removed" about bytes still on disk is the exact lie
   * `frame-strip-boot.ts` records paying for: it wrote its tombstones before
   * the sweep ran, so a removal that failed left the database certain the disk
   * had been freed precisely when it had not. The reader of this log is
   * deciding whether to arm the deletion, so the two words cannot be the same
   * word.
   */
  wouldRemove: string[];
  refused: OrphanRefused[];
  /** The pass did nothing because a report was being generated. */
  skippedForGeneration?: boolean;
  /** Null when the platform could not answer. */
  disk: DiskUsage | null;
}

export interface OrphanSweepEntry {
  name: string;
  isDirectory: boolean;
  isFile: boolean;
  mtimeMs: number;
}

export interface OrphanSweepDeps {
  /**
   * Whether any report is being generated right now.
   *
   * THE GRACE PERIOD ALONE IS NOT ENOUGH, for the reason
   * `frame-strip-retention.ts` states at length: the primary frame extraction
   * has no report-level deadline, so a report with enough findings can outrun
   * any fixed grace. Asking is what makes the answer true rather than likely.
   *
   * A yes skips the WHOLE pass rather than the screenshot half. The PDF and
   * staging populations are not written by the pipeline, so in principle they
   * could proceed; they do not, because "a pass either ran or it did not" is a
   * property worth more in a log than six extra megabytes, and because a
   * generation that finishes mid-pass makes the pass's own view of the database
   * stale for every population at once.
   */
  generationInProgress: () => Promise<boolean>;
  /** Direct children of the screenshots root. */
  listScreenshotEntries: () => Promise<OrphanSweepEntry[]>;
  /** Direct children of the PDF root. */
  listPdfEntries: () => Promise<OrphanSweepEntry[]>;
  /** Direct children of the photo staging root. */
  listStagedEntries: () => Promise<OrphanSweepEntry[]>;
  /**
   * Every screenshot directory the database still reaches, resolved absolute.
   *
   * Spans THREE sources, and every one of them is needed:
   * `findings.screenshot_path`, `finding_frame_candidates` (a live report's
   * strips live INSIDE its report directory, so a keep set built from findings
   * alone deletes the frames of a report whose pictures are all manual), and
   * the derivable `report_manual_<id>` of every surviving report.
   */
  keptScreenshotDirs: () => Promise<Set<string>>;
  /** Every non-null `reports.pdf_path`, resolved absolute. */
  keptPdfFiles: () => Promise<Set<string>>;
  /** Recursive remove, which must not follow links. */
  removeDirectory: (dir: string) => Promise<void>;
  removeFile: (file: string) => Promise<void>;
  /**
   * The entry's mtime RIGHT NOW, or null if it has gone.
   *
   * Asked again immediately before a file is removed, because the listing that
   * decided it was stale was taken at the top of a pass that then did IO and
   * ran four queries. The PDF target path is DETERMINISTIC and reused: a
   * stranded unnamed PDF can age past the grace, and then a download renders a
   * fresh one and renames it onto that same path while the pass is still
   * walking. Removing it on the strength of the old reading deletes a live
   * document and leaves the row pointing at nothing. Found by cross-model
   * review; the static "just renamed" fixture cannot see an interleaving.
   *
   * Files only. A directory cannot come back to life the same way, because the
   * pipeline mints a fresh `report_<uuid>` for every run and never reuses one,
   * so an orphan directory stays an orphan.
   */
  freshMtimeMs: (file: string) => Promise<number | null>;
  /**
   * Walk, decide, log, and DELETE NOTHING. The default in production.
   *
   * This is a delete loop over client jobsite media, and a construction-site
   * screenshot cannot be regenerated once its walkthrough video is gone. The
   * keep set is proven by the suite, by the rendered-SQL tests and by the PGlite
   * gate, and none of that is the same thing as having read the list this
   * reclaimer produces on the real disk. So the first release rehearses: the
   * pass says exactly what it would take, an operator reads it against what
   * they expect, and only then is `ORPHAN_SWEEP_DELETE` set.
   *
   * It is a rehearsal rather than a switch that skips the work: everything
   * above the removal still runs, so the list is the real decision of the real
   * predicate rather than a guess about it. Refusals are still recorded, which
   * is what makes a rehearsal able to report a symlink or an unremovable entry.
   */
  dryRun: boolean;
  diskUsage: () => Promise<DiskUsage | null>;
  now: () => number;
}

/**
 * Which direct child of `root` a DIRECTORY inside it belongs to, or null.
 *
 * THE INPUT IS A DIRECTORY, NEVER A FILE, and that sentence is the whole
 * function. An earlier version took a stored file path and refused anything
 * fewer than two segments below the root, which is correct for a file and
 * catastrophically wrong for a directory. Its caller collapses the filename
 * away IN SQL first, so it was handed `<root>/report_abc`, one segment,
 * and answered null. The effect: `findings.screenshot_path` contributed
 * NOTHING to the keep set, and the first pass on real data would have deleted
 * the pipeline screenshot directory of every report that had no alternate
 * frames, which is every report predating the frame picker. Unrecoverable,
 * because the walkthrough video is reclaimed within the hour.
 *
 * Every test was green over it. Both halves were tested against the input
 * their own author had in mind, and nothing tested the composition; the gate
 * asserted the SQL produced a directory and then never passed that directory
 * through here. THE SEAM WAS THE DEFECT, so there is now one contract instead
 * of two collapses that happened to compose. Found by cross-model review.
 *
 * Depths in play, both of which must answer the same directory:
 *   `<root>/report_x`          a finding's screenshot, after the SQL collapse
 *   `<root>/report_x/strip_2`  an alternate frame's, after the same collapse
 *
 * Null for a path not under the root, and null for the root itself: nominating
 * the root would put the whole tree into the keep set, or worse into the
 * removal set. Same rule `containedIn` enforces by refusing a candidate equal
 * to its own root.
 *
 * Lexical on purpose, with no realpath. It answers "what does the database
 * refer to", which is a question about strings; whether the thing on disk may
 * be removed is `containedIn`'s question, asked separately against the entry
 * the sweep actually found rather than against a stored value.
 */
export function topLevelDirFor(
  root: string,
  directoryInside: string,
): string | null {
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(directoryInside);
  if (!resolved.startsWith(resolvedRoot + path.sep)) return null;
  const relative = path.relative(resolvedRoot, resolved);
  const segments = relative.split(path.sep).filter((s) => s.length > 0);
  if (segments.length < 1) return null;
  return path.join(resolvedRoot, segments[0] as string);
}

/**
 * One pass.
 *
 * Every removal is individually guarded and individually caught, because a
 * single EACCES must not abandon the rest: one unremovable directory would
 * otherwise stop the disk being reclaimed at all, which is the failure this
 * exists to prevent.
 *
 * The disk reading is taken FIRST, before anything is removed, and it is
 * deliberately the "before" number rather than the "after" one. It is what an
 * operator reading the log needs in order to know whether the pass mattered,
 * and a reading taken afterwards cannot be compared against the previous pass's
 * without also knowing what happened in between.
 */
export async function sweepOrphanArtifacts(
  roots: { screenshots: string; pdfs: string; staging: string },
  deps: OrphanSweepDeps,
): Promise<OrphanSweepResult> {
  const result: OrphanSweepResult = {
    removedScreenshotDirs: [],
    removedPdfs: [],
    removedStagedPhotos: [],
    wouldRemove: [],
    refused: [],
    disk: await deps.diskUsage(),
  };

  if (await deps.generationInProgress()) {
    return { ...result, skippedForGeneration: true };
  }

  const now = deps.now();
  const cutoff = now - ORPHAN_GRACE_MS;

  // EACH POPULATION IS ITS OWN TRY, and the two reasons are separate.
  //
  // One: a failure in a later population must not throw away what an earlier
  // one already did. Removals have happened by then, and a rejected promise
  // hands the caller nothing but "could not reclaim", so the log and the disk
  // disagree about what is on the volume. That is the same defect as a silent
  // failed removal, one level up. Raised by CodeRabbit.
  //
  // Two, and this is the half that decides whether media survives: the keep set
  // is read INSIDE the try, so a keep set that cannot be read SKIPS its
  // population rather than proceeding with an empty one. An empty keep set is
  // not a degraded answer, it is a licence to delete everything, and the shape
  // that produces it is a transient database error.
  await population(path.resolve(roots.screenshots), result, async () => {
    const keptDirs = await deps.keptScreenshotDirs();
    for (const entry of await deps.listScreenshotEntries()) {
      const full = path.join(path.resolve(roots.screenshots), entry.name);
      if (keptDirs.has(full)) continue;
      if (entry.mtimeMs > cutoff) continue;
      if (!entry.isDirectory) {
        // A FILE directly in the screenshots root, or a symlink named like a
        // report directory. Nothing this server writes puts either there, and a
        // recursive remove is the wrong instrument for both, so it is named in
        // the log instead of guessed at.
        result.refused.push({ path: full, reason: "not-a-directory" });
        continue;
      }
      await removeGuarded(roots.screenshots, full, result, "dir", deps, cutoff);
    }
  });

  await population(path.resolve(roots.pdfs), result, async () => {
    const keptPdfs = await deps.keptPdfFiles();
    for (const entry of await deps.listPdfEntries()) {
      const full = path.join(path.resolve(roots.pdfs), entry.name);
      if (keptPdfs.has(full)) continue;
      if (entry.mtimeMs > cutoff) continue;
      if (!entry.isFile) {
        result.refused.push({ path: full, reason: "not-a-file" });
        continue;
      }
      await removeGuarded(roots.pdfs, full, result, "pdf", deps, cutoff);
    }
  });

  await population(path.resolve(roots.staging), result, async () => {
    for (const entry of await deps.listStagedEntries()) {
      const full = path.join(path.resolve(roots.staging), entry.name);
      if (entry.mtimeMs > cutoff) continue;
      if (!entry.isFile) {
        result.refused.push({ path: full, reason: "not-a-file" });
        continue;
      }
      await removeGuarded(roots.staging, full, result, "staged", deps, cutoff);
    }
  });

  return result;
}

/**
 * Run one population, and record rather than propagate a failure.
 *
 * See the call sites for why this exists in both directions: it preserves what
 * earlier populations already did, and it makes an unreadable keep set skip its
 * population instead of licensing a delete of everything in it.
 */
async function population(
  root: string,
  result: OrphanSweepResult,
  body: () => Promise<void>,
): Promise<void> {
  try {
    await body();
  } catch (err) {
    result.refused.push({
      path: root,
      reason: "population-failed",
      detail: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Containment, then removal, then record which.
 *
 * BE PRECISE ABOUT WHICH GUARD DOES WHAT, because an earlier version of this
 * comment claimed three and `containedIn` is not one of them for this caller.
 * The same overclaim in a sibling module is what hid a fifth unguarded writer
 * on the card before this one.
 *
 * `containedIn` CANNOT REFUSE ANYTHING HERE, and that is a property of how the
 * candidate is built rather than a weakness in it. Every path reaching this
 * function is `path.join(path.resolve(root), name)` where `name` came from a
 * readdir of that same root, so it is always a direct child, its `dirname` is
 * always the root, and both sides realpath to the same place. The reachable
 * answers are `inside` and, if the root itself has gone, `absent`. It is called
 * anyway for one reason: this function's contract is "a path may be removed",
 * and the day something passes it a value read out of the database, the guard
 * is already in place rather than being remembered. It also costs one realpath.
 *
 * What actually refuses an escape is elsewhere, and there are three:
 *
 *   1. the NAME comes from a readdir rather than from a column, so it cannot
 *      contain a separator and cannot traverse. This is the guard doing the
 *      most work and it is not a line of code, which is exactly why it is
 *      written down;
 *   2. the `isDirectory` / `isFile` check in the caller, taken from `lstat`
 *      rather than `stat`, refuses a symlink standing where a report directory
 *      or a stored PDF should be. `stat` would follow it and report the type of
 *      the target;
 *   3. `fs.rm` does not follow links, which is what stops a symlink INSIDE a
 *      removed directory from reaching outside it. That is a property of the
 *      primitive rather than of anything here, and a test pins it so swapping
 *      it for something that resolves first goes red.
 */
async function removeGuarded(
  root: string,
  full: string,
  result: OrphanSweepResult,
  kind: "dir" | "pdf" | "staged",
  deps: OrphanSweepDeps,
  cutoff: number,
): Promise<void> {
  const contained = await containedIn(root, full);
  if (contained.kind === "outside" || contained.kind === "relocated") {
    result.refused.push({ path: full, reason: contained.kind });
    return;
  }
  if (contained.kind === "absent") return;

  // ASKED AGAIN, for a file, immediately before the irreversible line. See
  // `freshMtimeMs`: the reading that put this entry in the removal set is now
  // several queries old, and a PDF's target path is deterministic enough to
  // have been rewritten in the meantime.
  if (kind !== "dir") {
    const now = await deps.freshMtimeMs(contained.path);
    if (now === null) return;
    if (now > cutoff) {
      result.refused.push({ path: full, reason: "touched-since-listing" });
      return;
    }
  }

  // The rehearsal stops HERE, after every decision and before the only
  // irreversible line in the module. Nothing above this point is skipped, so
  // the list it produces is what the armed pass would actually take.
  if (deps.dryRun) {
    result.wouldRemove.push(contained.path);
    return;
  }

  try {
    if (kind === "dir") await deps.removeDirectory(contained.path);
    else await deps.removeFile(contained.path);
  } catch (err) {
    result.refused.push({
      path: full,
      reason: "removal-failed",
      detail: err instanceof Error ? err.message : String(err),
    });
    return;
  }

  if (kind === "dir") result.removedScreenshotDirs.push(contained.path);
  else if (kind === "pdf") result.removedPdfs.push(contained.path);
  else result.removedStagedPhotos.push(contained.path);
}
