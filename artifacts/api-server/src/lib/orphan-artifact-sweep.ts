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
 * `frame-strip-retention.ts` is, so the suite can drive every branch. This is
 * a delete loop over client jobsite media; the containment work is
 * `containedIn`, which is imported rather than reimplemented because this
 * repository has already shipped a symlink escape here once, WITH a test
 * asserting the escape was correct.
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
  diskUsage: () => Promise<DiskUsage | null>;
  now: () => number;
}

/**
 * Which direct child of `root` a stored path lives under, or null.
 *
 * A stored path can sit at any depth: `<root>/report_x/frame_1.jpg` for a
 * screenshot and `<root>/report_x/strip_2/frame_3.jpg` for an alternate frame.
 * What the sweep decides about is the DIRECT CHILD, so this walks to it rather
 * than assuming a depth. Assuming one is how a keep set built for screenshots
 * silently fails to protect strips.
 *
 * Null for a path that is not under the root, and null for a path that IS a
 * direct child: a file stored directly in the root nominates no directory, and
 * letting it nominate the root itself would put the whole tree in the keep set,
 * or worse, in the removal set. Same rule `containedIn` enforces by refusing a
 * candidate equal to its own root.
 *
 * Lexical on purpose, with no realpath. It answers "what does the database
 * refer to", which is a question about strings; whether the thing on disk may
 * be removed is `containedIn`'s question and is asked separately, against the
 * entry the sweep actually found rather than against a stored value.
 */
export function screenshotDirForStoredPath(
  root: string,
  storedPath: string,
): string | null {
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(storedPath);
  if (!resolved.startsWith(resolvedRoot + path.sep)) return null;
  const relative = path.relative(resolvedRoot, resolved);
  const segments = relative.split(path.sep).filter((s) => s.length > 0);
  if (segments.length < 2) return null;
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
    refused: [],
    disk: await deps.diskUsage(),
  };

  if (await deps.generationInProgress()) {
    return { ...result, skippedForGeneration: true };
  }

  const now = deps.now();
  const cutoff = now - ORPHAN_GRACE_MS;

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
    await removeGuarded(roots.screenshots, full, result, "dir", deps);
  }

  const keptPdfs = await deps.keptPdfFiles();
  for (const entry of await deps.listPdfEntries()) {
    const full = path.join(path.resolve(roots.pdfs), entry.name);
    if (keptPdfs.has(full)) continue;
    if (entry.mtimeMs > cutoff) continue;
    if (!entry.isFile) {
      result.refused.push({ path: full, reason: "not-a-file" });
      continue;
    }
    await removeGuarded(roots.pdfs, full, result, "pdf", deps);
  }

  for (const entry of await deps.listStagedEntries()) {
    const full = path.join(path.resolve(roots.staging), entry.name);
    if (entry.mtimeMs > cutoff) continue;
    if (!entry.isFile) {
      result.refused.push({ path: full, reason: "not-a-file" });
      continue;
    }
    await removeGuarded(roots.staging, full, result, "staged", deps);
  }

  return result;
}

/**
 * Containment, then removal, then record which.
 *
 * `containedIn` is asked about the entry the sweep FOUND, not about a value out
 * of the database, and that is the one thing this function exists to keep true.
 * It realpaths the parent chain, which is what refuses a relocated root; the
 * `isDirectory` / `isFile` check above it, taken from `lstat` rather than
 * `stat`, is what refuses a symlink standing where a report directory should
 * be; and the removal primitive not following links is what keeps a symlink
 * INSIDE a report directory from reaching outside it. Three separate guards for
 * three separate escapes, which is the split `frame-strip-retention.ts`
 * documents after an earlier comment credited `containedIn` with all of it.
 */
async function removeGuarded(
  root: string,
  full: string,
  result: OrphanSweepResult,
  kind: "dir" | "pdf" | "staged",
  deps: OrphanSweepDeps,
): Promise<void> {
  const contained = await containedIn(root, full);
  if (contained.kind === "outside" || contained.kind === "relocated") {
    result.refused.push({ path: full, reason: contained.kind });
    return;
  }
  if (contained.kind === "absent") return;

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
