import fs from "fs/promises";
import path from "path";
import { PDFS_DIR, SCREENSHOTS_DIR, manualPhotoDir } from "./storage-paths";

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
 * Nothing can produce a bad path today. `pdf_path` is only ever written
 * NON-NULL by ensure-fresh-pdf, as `path.join(PDFS_DIR, pdfStorageFilename(...))`;
 * the pipeline inserts null and leaves the file to be built on first download.
 * `screenshot_path` is written only by the pipeline and the manual photo route.
 * (The comment in ensure-fresh-pdf.ts naming the pipeline as a second writer of
 * a joined path is wrong, and this one repeated it until review caught it.) The
 * guard is for the next writer of either column, which is exactly the audience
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
    /** Inside the tree lexically, somewhere else once the links are followed. */
    | "resolves-elsewhere"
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
  /**
   * True when the report's pipeline screenshot directory could not be located,
   * so anything left in it stays on the volume with nothing able to find it.
   *
   * This is the acceptance criterion's "or is explicitly recorded as leaving
   * them", and it is a real case rather than a defensive one. `report-pipeline`
   * creates `report_<uuid>` BEFORE it knows whether any frame will come out, so
   * a report generated on a host with no ffmpeg has findings whose
   * `screenshot_path` is null for all of them, which CLAUDE.md documents as
   * routine. The directory's name is deliberately not derivable from the report
   * id, and the only pointers to it were the rows the cascade just removed.
   *
   * `orphan-artifact-sweep.ts` is what reclaims those now, keyed off the
   * database the way `sweepOrphanedVideos` is. This flag stays, because the two
   * answer different questions: the sweep runs every six hours and skips
   * entirely while a report is being generated, so this is still the only thing
   * that says a particular delete left bytes nothing could reach. Raised by the
   * red team.
   */
  pipelineDirectoryUnreachable: boolean;
}

export interface SweepInput {
  /**
   * The deleted report's id, which is what makes the manual photo directory
   * reachable at all.
   *
   * `report_manual_<id>` is derivable; `report_<uuid>` is not. Without this the
   * manual directory shared the pipeline directory's fate and was only ever
   * removed via a surviving path, so a report whose manual photos had all been
   * deleted as findings kept its folder for ever.
   */
  reportId: number;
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
  isDirectoryStillReferenced(directory: string): Promise<boolean>;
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
export type Containment =
  | { kind: "inside"; path: string }
  | { kind: "outside" }
  /** Lexically inside the root, but a link moves it somewhere else. */
  | { kind: "relocated" }
  /** Nothing is there to remove. Not a refusal; see removeFile on ENOENT. */
  | { kind: "absent" };

/**
 * Exported for `frame-strip-retention.ts`, which removes directories under the
 * same root and must not reinvent this. Every line below was written after a
 * symlink escape shipped here WITH a test asserting it was correct; a second
 * remover with its own idea of containment is that defect waiting to recur.
 */
export async function containedIn(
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

  // The path must sit at the SAME POSITION in the tree whether it is resolved
  // lexically or really. Comparing positions rather than absolute strings is
  // what lets a symlinked ROOT through (both relatives are identical) while
  // catching a symlink INSIDE the tree (they diverge).
  //
  // That second case is the one worth spelling out, because containment alone
  // does not cover it and the consequence is the opposite of what this module
  // is for. A link at `<screenshots>/report_link` pointing at
  // `<screenshots>/report_victim` stays inside the tree, so it passes every
  // check above. The two reference predicates then compare the LEXICAL path
  // against the database, where the victim's rows hold their own directory, so
  // both answer "free" and a live report's screenshot is unlinked. Demonstrated
  // against this module by the security specialist, with the lexical control
  // (sweeping the victim's own path) correctly refused as still-referenced.
  //
  // Refusing outright rather than querying both spellings, for the reason this
  // module already gives about a bad stored path: nothing we write puts a link
  // in one of our own paths, so one being there means something is already
  // wrong and the sweep is not the place to find out what.
  if (
    path.relative(resolvedRoot, path.dirname(resolved)) !==
    path.relative(realRoot, realParent)
  ) {
    return { kind: "relocated" };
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
    pipelineDirectoryUnreachable: false,
  };

  if (input.pdfPath !== null) {
    const contained = await containedIn(PDFS_DIR, input.pdfPath);
    if (contained.kind === "outside") {
      result.refused.push({ path: input.pdfPath, reason: "outside-pdfs-dir" });
    } else if (contained.kind === "relocated") {
      result.refused.push({
        path: input.pdfPath,
        reason: "resolves-elsewhere",
      });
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
    if (contained.kind === "relocated") {
      result.refused.push({
        path: screenshotPath,
        reason: "resolves-elsewhere",
      });
      continue;
    }
    if (contained.kind === "absent") continue;
    const removed = await removeGuardedFile(contained.path, deps, result);
    // A file this sweep did not remove VETOES its directory. Without it the
    // file-level checks are decorative: the refusal is recorded, and then the
    // recursive removal below takes the file anyway one loop later, with
    // `force: true` swallowing any complaint.
    //
    // Note WHICH shape needs the veto, because it is narrower than it looks and
    // an earlier version of this comment claimed the file-level test covered
    // it. It does not: when every screenshot in a directory is refused, the
    // directory is never added as a candidate at all, so the veto is redundant
    // there. The veto earns its place only on a MIXED directory, one holding
    // both a file this sweep removed and a file it did not, and that shape has
    // its own test now.
    if (removed) candidateDirectories.add(path.dirname(contained.path));
    else vetoedDirectories.add(path.dirname(contained.path));
  }

  // The manual photo directory, added unconditionally because it is the one
  // directory whose name follows from the report id. Every other candidate here
  // arrives via a surviving path; this one does not need to.
  candidateDirectories.add(path.resolve(manualPhotoDir(input.reportId)));

  // Nothing pointed at a pipeline directory, so there is no way to name it.
  result.pipelineDirectoryUnreachable = !input.screenshotPaths.some(
    (candidate) => candidate !== null,
  );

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

    // lstat, not stat, and UNREACHABLE through the current call path. Stated
    // rather than quietly kept, because a guard nobody can trigger reads as
    // covered when it is not.
    //
    // Two other checks now get there first. A symlinked directory is refused as
    // resolves-elsewhere by the position check, and a parent that is a plain
    // file makes the file's own unlink fail ENOTDIR, which vetoes the directory
    // before it is ever stat'd. A directory only becomes a candidate at all
    // once a file was successfully removed from it, and that cannot happen
    // unless it really is a directory.
    //
    // It stays because it is the last check before the only recursive removal
    // in the product, and its unreachability is an argument that rests on two
    // guards a future edit could change. Cheap insurance, honestly labelled.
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

    if (await deps.isDirectoryStillReferenced(directory)) {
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
  return removeFile(resolved, result);
}

/**
 * Answers whether the file is GONE, which is not the same as whether an unlink
 * ran. An already-missing file counts as gone; a file the syscall declined to
 * remove does not.
 *
 * The distinction is what the caller feeds into the directory veto, and getting
 * it wrong is not academic. The first version returned success from
 * `removeGuardedFile` on every path the still-referenced check let through,
 * including the ones where `unlink` then failed. So a path recorded as refused
 * with `removal-failed` did not veto its directory, and the recursive removal
 * destroyed it one loop later with `force: true` swallowing the second error.
 * The log said the sweep had left artifacts on disk while the sweep had in fact
 * removed them. Demonstrated against this module with a `screenshot_path`
 * naming a directory, which fails `unlink` with EISDIR; EACCES, EPERM, EBUSY
 * and EROFS all reach the same outcome. Raised by the security specialist.
 */
async function removeFile(
  resolved: string,
  result: SweepResult,
): Promise<boolean> {
  try {
    await fs.unlink(resolved);
    result.removedFiles.push(resolved);
    return true;
  } catch (err: unknown) {
    // A file that is already gone is the expected case often enough to be
    // ordinary: a report generated before the mounted disk existed, or one
    // cleaned up by hand. It is not a refusal and it is not worth a log line,
    // and it does not hold the directory back either.
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return true;
    result.refused.push({
      path: resolved,
      reason: "removal-failed",
      detail: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}
