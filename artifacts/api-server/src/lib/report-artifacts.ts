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
   * Does any surviving report or finding still point at this exact file?
   *
   * The same question the directory check asks, one level down, and its absence
   * was an asymmetry rather than a decision. Nothing can produce a shared file
   * today: `pdf_path` is built from the report id, and a screenshot lives under
   * a directory minted per pipeline run or keyed by report id. Neither column
   * carries a unique index, so nothing but those two conventions is stopping
   * it, and this module already refuses to trust the conventions on the
   * directory. Raised by cross-model review.
   *
   * Runs AFTER the delete has committed, so the deleted report's own rows are
   * already gone and a hit means a live one.
   */
  isFileStillReferenced(file: string): Promise<boolean>;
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
 * Resolve `candidate` and return it only if it really sits inside `root`.
 *
 * Same shape as `isInsidePdfsDir`, and strict for the same reason: `root`
 * itself must not pass. A screenshot stored directly in SCREENSHOTS_DIR would
 * otherwise nominate the whole screenshots tree as its containing directory.
 *
 * Three things about the spelling, all measured rather than assumed.
 *
 * The `path.sep` is load-bearing and easy to read as noise: without it,
 * `<uploads>/screenshots-archive` passes as living inside
 * `<uploads>/screenshots`. So is `path.resolve`: a check against the raw string
 * accepts a stored path containing `..`, returns it unchanged, and the syscall
 * resolves the traversal afterwards.
 *
 * The `realpath` pass is the one that was missing, and it was missing in a way
 * that had been written down as intentional. A lexical check cannot see a
 * SYMLINK in the middle of the path: `<screenshots>/report_link/keep.txt`
 * resolves to a string inside the tree, and `unlink` then follows the link and
 * removes a file somewhere else entirely. The first version of this module
 * shipped with a test asserting that removal as correct, on the reasoning that
 * it was the path the report had stored. That reasoning is backwards. The whole
 * job of this guard is that a bad stored path does not reach outside the tree,
 * and a symlink component is precisely a bad stored path. Raised by cross-model
 * review against a comment claiming the opposite.
 *
 * BOTH sides are realpathed, which matters more than it looks: on Render
 * DATA_DIR is a mounted disk, and resolving only the candidate would put every
 * real screenshot outside a root that had not been resolved. That failure is
 * silent in the worst way, because it refuses everything and still answers 204.
 *
 * The equality check below does NOT have a test that fails when it is removed,
 * and that is stated rather than left for the next person to discover: it is
 * redundant with the separator test, because a string equal to the root cannot
 * also be longer than it. It stays because it is how `isInsidePdfsDir` is
 * written, and reading the two side by side is worth more than the line costs.
 */
type Containment =
  | { kind: "inside"; path: string }
  | { kind: "outside" }
  /** Nothing is there to remove. Not a refusal; see removeFile on ENOENT. */
  | { kind: "absent" };

async function containedIn(
  root: string,
  candidate: string,
): Promise<Containment> {
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(candidate);
  if (resolved === resolvedRoot) return { kind: "outside" };
  if (!resolved.startsWith(resolvedRoot + path.sep)) return { kind: "outside" };

  // The PARENT, not the candidate. The candidate is a file about to be removed
  // and may already be gone, and realpath throws on a path that does not exist.
  // Its parent is what a symlink escape has to travel through.
  let realParent: string;
  let realRoot: string;
  try {
    realParent = await fs.realpath(path.dirname(resolved));
    realRoot = await fs.realpath(resolvedRoot);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { kind: "absent" };
    }
    return { kind: "outside" };
  }

  if (realParent !== realRoot && !realParent.startsWith(realRoot + path.sep)) {
    return { kind: "outside" };
  }
  // The LEXICAL path, deliberately, having used the real one only to answer the
  // safety question. Returning the realpathed path is the obvious reading of
  // "we resolved it, so use what we resolved", and it breaks two things at once
  // wherever a component of DATA_DIR is a symlink, which on Render is a mounted
  // disk:
  //
  //   - Both reference predicates compare this string against the database, and
  //     the database holds what the pipeline wrote, which is lexical. A
  //     realpathed path matches nothing, both checks answer "free", and a file
  //     another report is still using is removed. That is the exact failure
  //     those checks exist to prevent, reintroduced by the guard above them.
  //   - The direct-child test in the caller compares against a lexically
  //     resolved root, so every genuine report directory reads as
  //     not-a-direct-child, the sweep refuses all of them, and the disk fills
  //     while the route answers 204.
  //
  // Containment is already established here, so the two spellings name the same
  // bytes and unlink reaches the same file either way. Both raised by the
  // CodeRabbit CLI; the suite runs with a symlinked root so they stay caught.
  return { kind: "inside", path: resolved };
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
    const contained = await containedIn(PDFS_DIR, input.pdfPath);
    if (contained.kind === "outside") {
      result.refused.push({ path: input.pdfPath, reason: "outside-pdfs-dir" });
    } else if (contained.kind === "inside") {
      await removeGuardedFile(contained.path, deps, result);
    }
  }

  // Directories are collected while the files are being removed, then handled
  // afterwards. Removing a directory before its siblings' paths have been read
  // would work, and doing it in one pass would make the "is anything else in
  // here" question depend on how far through the list we were.
  const candidateDirectories = new Set<string>();
  const vetoedDirectories = new Set<string>();

  for (const screenshotPath of input.screenshotPaths) {
    if (screenshotPath === null) continue;
    const contained = await containedIn(SCREENSHOTS_DIR, screenshotPath);
    if (contained.kind === "outside") {
      result.refused.push({
        path: screenshotPath,
        reason: "outside-screenshots-dir",
      });
      continue;
    }
    if (contained.kind === "absent") continue;
    const removed = await removeGuardedFile(contained.path, deps, result);
    // A file this sweep was not allowed to touch VETOES its directory. Without
    // this the file-level check is decorative: the refusal is recorded, and
    // then the recursive removal below takes the file anyway one loop later.
    // Found by the test written for the file-level check itself, which is the
    // only reason it was not shipped.
    if (removed) candidateDirectories.add(path.dirname(contained.path));
    else vetoedDirectories.add(path.dirname(contained.path));
  }

  const screenshotsRoot = path.resolve(SCREENSHOTS_DIR);
  for (const directory of candidateDirectories) {
    if (vetoedDirectories.has(directory)) continue;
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

/**
 * Contained, and not somebody else's.
 *
 * Answers whether this sweep is entitled to the file, NOT whether a file was
 * unlinked: an already-missing file is entitled and removes nothing. The caller
 * uses the answer to decide whether the containing directory is still fair
 * game.
 */
async function removeGuardedFile(
  resolved: string,
  deps: SweepDeps,
  result: SweepResult,
): Promise<boolean> {
  if (await deps.isFileStillReferenced(resolved)) {
    result.refused.push({ path: resolved, reason: "still-referenced" });
    return false;
  }
  await removeFile(resolved, result);
  return true;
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
