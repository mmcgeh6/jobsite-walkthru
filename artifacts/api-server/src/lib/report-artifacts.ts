import fs from "fs/promises";
import path from "path";
import { PDFS_DIR, SCREENSHOTS_DIR } from "./storage-paths";

/**
 * Removing the files a deleted report owned.
 *
 * This module exists on its own, rather than inside the delete route, because
 * it is the only place in the product that removes something from the mounted
 * disk, and it does it using values read out of the database. That is the same
 * hazard `ensure-fresh-pdf.ts` guards for writes and reads of `pdf_path`, one
 * step worse: a containment check that is wrong in the permissive direction
 * turns a report delete into an arbitrary directory delete.
 *
 * Nothing can produce a bad path today. `pdf_path` is written only by the
 * pipeline and by ensure-fresh-pdf, both as `path.join(PDFS_DIR, ...)`, and
 * `screenshot_path` only by the pipeline and the manual photo route. The guard
 * is for the next writer of either column, which is exactly the audience
 * `assertInsidePdfsDir` was added for.
 *
 * Everything is best effort. A report is gone once the transaction commits; a
 * file left behind after that is a disk-space problem, not a correctness one,
 * and it is reported in the log rather than to the caller.
 */

/** A path the sweep declined to touch, and why. Logged, never thrown. */
export interface RefusedArtifact {
  path: string;
  reason:
    | "outside-pdfs-dir"
    | "outside-screenshots-dir"
    | "not-a-direct-child"
    | "not-a-real-directory"
    | "still-referenced"
    | "removal-failed";
  /** The error message, when the removal was attempted and failed. */
  detail?: string;
}

export interface SweepResult {
  removedFiles: string[];
  removedDirectories: string[];
  refused: RefusedArtifact[];
}

export interface SweepInput {
  /** `reports.pdf_path`, read before the row was deleted. */
  pdfPath: string | null;
  /**
   * Every `findings.screenshot_path` of the deleted report, read before the
   * rows were deleted.
   *
   * Read first is not a stylistic preference. The pipeline names its screenshot
   * directory `report_<randomUUID>` (`report-pipeline.ts`), so it is NOT
   * derivable from the report id, and these rows hold the only pointers to it.
   * They cascade with the report. Delete first and the directory is unreachable
   * for ever.
   */
  screenshotPaths: (string | null)[];
}

export interface SweepDeps {
  /**
   * Does any surviving finding still point inside this directory?
   *
   * Nothing can produce a shared screenshot directory today: the pipeline mints
   * a fresh UUID per run and the manual directory is keyed by report id. The
   * check is what stops that from silently becoming a data-loss path if
   * something ever does, because the failure would be invisible. It runs
   * against the database AFTER the delete has committed, so it sees exactly the
   * findings that survived.
   */
  isStillReferenced(directory: string): Promise<boolean>;
}

/**
 * Resolve `candidate` and return it only if it sits strictly inside `root`.
 *
 * Same shape as `isInsidePdfsDir`, and strict for the same reason: `root`
 * itself must not pass. A screenshot stored directly in SCREENSHOTS_DIR would
 * otherwise nominate the whole screenshots tree as its containing directory.
 *
 * Two things about the spelling, both measured by mutation rather than assumed.
 *
 * The `path.sep` is load-bearing and easy to read as noise: without it,
 * `<uploads>/screenshots-archive` passes as living inside
 * `<uploads>/screenshots`. So is `path.resolve`: a check against the raw string
 * accepts a stored path containing `..`, returns it unchanged, and the syscall
 * resolves the traversal afterwards. Both have a test that fails when they are
 * removed.
 *
 * The equality check on the line below does NOT, and that is stated rather than
 * left for the next person to discover: it is redundant with the separator
 * test, because a string equal to the root cannot also be longer than it.
 * Deleting it changes no behaviour and no test goes red. It stays because it is
 * how `isInsidePdfsDir` is written, and reading the two side by side is worth
 * more than the line costs.
 */
function containedIn(root: string, candidate: string): string | null {
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(candidate);
  if (resolved === resolvedRoot) return null;
  if (!resolved.startsWith(resolvedRoot + path.sep)) return null;
  return resolved;
}

export async function sweepReportArtifacts(
  input: SweepInput,
  deps: SweepDeps,
): Promise<SweepResult> {
  const result: SweepResult = {
    removedFiles: [],
    removedDirectories: [],
    refused: [],
  };

  if (input.pdfPath !== null) {
    const resolved = containedIn(PDFS_DIR, input.pdfPath);
    if (resolved === null) {
      result.refused.push({
        path: input.pdfPath,
        reason: "outside-pdfs-dir",
      });
    } else {
      await removeFile(resolved, result);
    }
  }

  // Directories are collected while the files are being removed, then handled
  // afterwards. Removing a directory before its siblings' paths have been read
  // would work, and doing it in one pass would make the "is anything else in
  // here" question depend on how far through the list we were.
  const candidateDirectories = new Set<string>();

  for (const screenshotPath of input.screenshotPaths) {
    if (screenshotPath === null) continue;
    const resolved = containedIn(SCREENSHOTS_DIR, screenshotPath);
    if (resolved === null) {
      result.refused.push({
        path: screenshotPath,
        reason: "outside-screenshots-dir",
      });
      continue;
    }
    await removeFile(resolved, result);
    candidateDirectories.add(path.dirname(resolved));
  }

  const screenshotsRoot = path.resolve(SCREENSHOTS_DIR);
  for (const directory of candidateDirectories) {
    // A DIRECT child of the screenshots root, and nothing deeper. Both real
    // shapes qualify (`report_<uuid>` and `report_manual_<id>`), and the
    // screenshots root itself does not, which is the case that matters: a
    // screenshot stored one level up would otherwise nominate the entire tree
    // for recursive removal.
    if (path.dirname(directory) !== screenshotsRoot) {
      result.refused.push({ path: directory, reason: "not-a-direct-child" });
      continue;
    }

    // lstat, not stat. The paths come from our own writes, so a symlink cannot
    // be there without the server already being compromised, and following one
    // into a recursive remove is not a mistake worth leaving available.
    let entry;
    try {
      entry = await fs.lstat(directory);
    } catch {
      // Already gone, which is the normal outcome when a report's findings all
      // had their frames removed above and nothing else was in the directory.
      continue;
    }
    if (!entry.isDirectory()) {
      result.refused.push({
        path: directory,
        reason: "not-a-real-directory",
      });
      continue;
    }

    if (await deps.isStillReferenced(directory)) {
      result.refused.push({ path: directory, reason: "still-referenced" });
      continue;
    }

    try {
      await fs.rm(directory, { recursive: true, force: true });
      result.removedDirectories.push(directory);
    } catch (err) {
      result.refused.push({
        path: directory,
        reason: "removal-failed",
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return result;
}

async function removeFile(
  resolved: string,
  result: SweepResult,
): Promise<void> {
  try {
    await fs.unlink(resolved);
    result.removedFiles.push(resolved);
  } catch (err: unknown) {
    // A file that is already gone is the expected case often enough to be
    // ordinary: a report generated before the mounted disk existed, or one
    // cleaned up by hand. It is not a refusal and it is not worth a log line.
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return;
    result.refused.push({
      path: resolved,
      reason: "removal-failed",
      detail: err instanceof Error ? err.message : String(err),
    });
  }
}
