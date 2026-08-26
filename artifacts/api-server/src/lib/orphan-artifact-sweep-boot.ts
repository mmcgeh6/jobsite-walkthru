import fs from "fs/promises";
import path from "path";
import { isNotNull, sql, type AnyColumn } from "drizzle-orm";
import {
  db,
  findingFrameCandidatesTable,
  findingsTable,
  reportsTable,
} from "@workspace/db";
import {
  PDFS_DIR,
  PHOTO_STAGING_DIR,
  SCREENSHOTS_DIR,
  manualPhotoDir,
} from "./storage-paths";
import { generationInProgress } from "./generation-in-progress";
import {
  DISK_CRITICAL_BYTES,
  DISK_LOW_BYTES,
  ORPHAN_SWEEP_INTERVAL_MS,
  topLevelDirFor,
  sweepOrphanArtifacts,
  type DiskUsage,
  type OrphanSweepDeps,
  type OrphanSweepEntry,
  type OrphanSweepResult,
} from "./orphan-artifact-sweep";
import { logger } from "./logger";

/**
 * The directory part of a stored path, computed IN SQL.
 *
 * Same expression `frame-strip-boot.ts` uses, and here for the same reason: ten
 * findings and eighty candidate rows share one directory, so selecting whole
 * paths pulls an order of magnitude more than the answer needs across the wire
 * and holds it in a process that also runs the pipeline, on a box this
 * repository has already OOMed once.
 *
 * It collapses one level only. Walking from there to the direct child of the
 * root is `screenshotDirForStoredPath`, in JavaScript, because a candidate path
 * is one level deeper than a screenshot path and doing that arithmetic in SQL
 * would hard-code a depth per table.
 */
export function dirExpr(column: AnyColumn) {
  // `string | null`, not `string`. `regexp_replace` of NULL is NULL, and all
  // three finding columns are nullable, so a caller typed as non-null would be
  // handing `null` to something that had been promised a string.
  return sql<string | null>`regexp_replace(${column}, '/[^/]*$', '')`;
}

/**
 * The four statements the keep set is built from, each on its own.
 *
 * SEPARATE AND EXPORTED so `orphan-artifact-sweep-sql.test.ts` can render them
 * through the real dialect with no database. That is not testability for its
 * own sake: these statements decide which of a client's jobsite pictures are
 * about to be deleted, and the failure mode of a wrong one is silent in the
 * dangerous direction. A keep set that comes back short does not error; it
 * reclaims live media and logs it as a success.
 *
 * Building a drizzle query is lazy, so calling one of these connects to nothing
 * until it is awaited.
 */
export function findingScreenshotDirQuery() {
  return db
    .selectDistinct({
      dir: dirExpr(findingsTable.screenshotPath),
      originalDir: dirExpr(findingsTable.originalScreenshotPath),
      unrotatedDir: dirExpr(findingsTable.unrotatedScreenshotPath),
    })
    .from(findingsTable);
}

export function candidateDirQuery() {
  return db
    .selectDistinct({
      dir: dirExpr(findingFrameCandidatesTable.path),
      thumbDir: dirExpr(findingFrameCandidatesTable.thumbPath),
    })
    .from(findingFrameCandidatesTable);
}

export function survivingReportIdQuery() {
  return db.select({ id: reportsTable.id }).from(reportsTable);
}

export function storedPdfPathQuery() {
  return db
    .selectDistinct({ pdfPath: reportsTable.pdfPath })
    .from(reportsTable)
    .where(isNotNull(reportsTable.pdfPath));
}

/**
 * Every screenshot directory the database can still reach.
 *
 * THREE SOURCES, and dropping any one of them deletes live client media:
 *
 *   1. all three of `findings.screenshot_path`,
 *      `findings.original_screenshot_path` and
 *      `findings.unrotated_screenshot_path`: the pipeline's frames, a PM's
 *      normalised photos, the frame the picker can restore to, and the
 *      untouched copy a rotation can be undone to.
 *   2. `finding_frame_candidates`, whose files live in `strip_<n>`
 *      subdirectories INSIDE the report directory. A keep set built from
 *      findings alone loses the report directory of any report whose findings
 *      all have a null screenshot, and takes that report's alternate frames
 *      with it. Both `path` and `thumb_path` are read; nothing guarantees they
 *      share a directory and assuming it buys nothing.
 *   3. `report_manual_<id>` for EVERY surviving report, derived rather than
 *      observed. Deleting a single finding deliberately leaves its picture on
 *      disk, so a live report can own a manual directory that no row points
 *      into. Asking "does anything point here" about that folder answers no and
 *      is the wrong question; the right one is whether the report still exists.
 *
 * Deliberately NOT filtered by the candidates' expiry or reclamation columns.
 * Rows only exist for reports that exist, an expired strip's directory may
 * still hold live screenshots, and being generous here costs a directory that
 * the strip sweep will empty anyway.
 */
export async function keptScreenshotDirs(): Promise<Set<string>> {
  const kept = new Set<string>();

  // A path the database names that is NOT under the directory this process
  // sweeps. It contributes nothing to the keep set, which is the same thing as
  // "the sweep is free to delete whatever it finds", so it must not be silent.
  //
  // The realistic cause is `DATA_DIR` respelled to a mount alias of the same
  // volume: the stored rows keep the old prefix and never enter the keep set,
  // while enumeration through the new alias finds the same live files and every
  // counter reads clean. That is a keep set that is SHORT rather than wrong, and
  // a short keep set on this code path is unrecoverable data loss. The keep set
  // is lexical while containment is realpath, so the two cannot be reconciled
  // here; what they can do is say so out loud. Raised by cross-model review.
  const foreign: string[] = [];

  const add = (stored: string | null): void => {
    if (stored === null) return;
    const dir = topLevelDirFor(SCREENSHOTS_DIR, stored);
    if (dir === null) {
      if (path.resolve(stored) !== path.resolve(SCREENSHOTS_DIR)) {
        foreign.push(stored);
      }
      return;
    }
    kept.add(dir);
  };

  // ALL THREE PATH COLUMNS, and no WHERE. The delete route already treats the
  // three as load-bearing together, with a comment saying why in as many words:
  // a guard that omitted one would reclaim the only file a rotation can be
  // undone to. Nothing writes them into different directories today, and every
  // one of those "today"s is a convention two modules away rather than a
  // property of this one. A second remover over the same tree must not have a
  // narrower view than the remover already shipped.
  //
  // Dropping the `IS NOT NULL` filter is required by reading three columns
  // rather than one: a row whose `screenshot_path` is null can still carry a
  // non-null original. `add` skips a null, so the filter bought nothing and
  // would now exclude rows that matter.
  for (const row of await findingScreenshotDirQuery()) {
    add(row.dir);
    add(row.originalDir);
    add(row.unrotatedDir);
  }

  for (const row of await candidateDirQuery()) {
    add(row.dir);
    add(row.thumbDir);
  }

  for (const row of await survivingReportIdQuery()) {
    kept.add(path.resolve(manualPhotoDir(row.id)));
  }

  if (foreign.length > 0) {
    logger.error(
      {
        screenshotsDir: path.resolve(SCREENSHOTS_DIR),
        examples: foreign.slice(0, 5),
        total: foreign.length,
      },
      "the database names screenshots outside the directory this process sweeps; those reports are NOT protected by the keep set, so do not arm the reclaimer until DATA_DIR agrees with the stored paths",
    );
  }

  return kept;
}

/** Every stored PDF the database still names, resolved absolute. */
export async function keptPdfFiles(): Promise<Set<string>> {
  const rows = await storedPdfPathQuery();
  const kept = new Set<string>();
  for (const row of rows) {
    if (row.pdfPath !== null) kept.add(path.resolve(row.pdfPath));
  }
  return kept;
}

/**
 * List one root's direct children, with the facts the sweep decides on.
 *
 * `lstat`, never `stat`, and that is the guard rather than a preference: a
 * symlink pointing at a directory answers true to `stat().isDirectory()`, and
 * the sweep would then hand a recursive remove a path that resolves somewhere
 * else. With `lstat` such an entry is neither a file nor a directory, which is
 * a case the sweep refuses out loud.
 *
 * `withFileTypes` would answer the same question one syscall cheaper, and is
 * not used because it cannot also answer the mtime, and the mtime is what the
 * grace period reads. One `lstat` per entry over a directory holding tens of
 * reports is not a cost worth a second code path.
 *
 * An entry that disappears between the readdir and its lstat is skipped rather
 * than reported: something else removed it, which is the outcome this pass
 * wanted anyway.
 */
export async function listEntries(root: string): Promise<OrphanSweepEntry[]> {
  const names = await fs.readdir(root);
  const entries: OrphanSweepEntry[] = [];
  for (const name of names) {
    try {
      const st = await fs.lstat(path.join(root, name));
      entries.push({
        name,
        isDirectory: st.isDirectory(),
        isFile: st.isFile(),
        mtimeMs: st.mtimeMs,
      });
    } catch {
      continue;
    }
  }
  return entries;
}

/**
 * Free and total bytes on the volume the artifacts live on.
 *
 * `bavail`, not `bfree`: the two differ by the reserved blocks only root may
 * use, and this process is not root on Render. Reporting `bfree` would tell an
 * operator there is room in exactly the window where an upload starts failing.
 *
 * Returns null rather than throwing. This is a gauge, and a gauge that can take
 * down the reclaimer is worse than no gauge; the sweep prints what it has.
 */
export async function diskUsage(): Promise<DiskUsage | null> {
  try {
    const st = await fs.statfs(SCREENSHOTS_DIR);
    return {
      totalBytes: Number(st.blocks) * Number(st.bsize),
      freeBytes: Number(st.bavail) * Number(st.bsize),
    };
  } catch {
    return null;
  }
}

/**
 * EXPORTED so a test can reach the production primitives.
 *
 * Everything in here used to be reachable only through `runOrphanSweep`, which
 * needs a database, so every filesystem assertion in the suite ran against the
 * FIXTURE's reimplementation of `lstat` and `fs.rm` instead. Measured by review:
 * swapping the real `fs.lstat` for `fs.stat`, and the real `fs.rm` for
 * `fs.rmdir`, both left the entire 1790-test suite green while the tests named
 * for those exact guarantees carried comments explaining why they could not.
 * That is the same shape as a font check that returns true with no font.
 */
export function realDeps(env: NodeJS.ProcessEnv): OrphanSweepDeps {
  return {
    generationInProgress,
    listScreenshotEntries: () => listEntries(SCREENSHOTS_DIR),
    listPdfEntries: () => listEntries(PDFS_DIR),
    listStagedEntries: () => listEntries(PHOTO_STAGING_DIR),
    keptScreenshotDirs,
    keptPdfFiles,
    // `force: true` so a directory that vanished under us is not an error, and
    // no `followSymlinks` equivalent exists because `fs.rm` does not follow
    // them. A test pins that, so swapping this for a primitive that resolves
    // before removing goes red rather than shipping a symlink escape.
    removeDirectory: (dir) => fs.rm(dir, { recursive: true, force: true }),
    removeFile: (file) => fs.rm(file, { force: true }),
    // `lstat`, so a link is not followed to report its target's mtime.
    freshMtimeMs: async (file) => {
      try {
        return (await fs.lstat(file)).mtimeMs;
      } catch {
        return null;
      }
    },
    dryRun: !deletionArmed(env),
    diskUsage,
    now: () => Date.now(),
  };
}

/**
 * Whether this deployment may actually delete.
 *
 * CLOSED BY DEFAULT, and the default is the point rather than caution for its
 * own sake. Every other guard in this module is an argument that the keep set is
 * right; none of them is the same thing as an operator having read the list this
 * reclaimer produces on the real disk, against the reports they know exist. A
 * screenshot cannot be regenerated once its walkthrough video is gone, so the
 * first pass on real data rehearses and says what it would take.
 *
 * EXACTLY `"true"`, not a truthiness test. `ORPHAN_SWEEP_DELETE=false` and
 * `=0` both arm a truthy check, which is the shape that turns a variable meant
 * to disarm something into the thing that armed it.
 *
 * It is read per pass rather than captured at boot so an operator can arm it
 * with a variable change, which on Render restarts the service anyway; reading
 * it here keeps that from being load-bearing.
 */
export function deletionArmed(env: NodeJS.ProcessEnv): boolean {
  return env["ORPHAN_SWEEP_DELETE"] === "true";
}

/** One pass. Exported so an operator, or a test, can run it without a timer. */
export async function runOrphanSweep(
  env: NodeJS.ProcessEnv = process.env,
): Promise<OrphanSweepResult> {
  return sweepOrphanArtifacts(
    {
      screenshots: SCREENSHOTS_DIR,
      pdfs: PDFS_DIR,
      staging: PHOTO_STAGING_DIR,
    },
    realDeps(env),
  );
}

/**
 * Say what the volume looks like, at a level that matches how bad it is.
 *
 * THIS IS THE ANSWER TO "free disk space is visible without opening a shell".
 * The log is the surface rather than an API field, and that is a decision: the
 * two candidate routes are `/api/healthz`, which is unauthenticated and has no
 * business publishing an operator's capacity numbers, and a new authenticated
 * route, which is a contract change plus codegen for a number no screen in this
 * product has anywhere to put. The log already carries every other operational
 * fact this service reports, and a pass runs at every boot, so a deploy
 * produces a fresh reading without anyone asking for one.
 *
 * The LEVEL is the useful part rather than the number. The failure the card
 * behind this describes is that a full disk stops report generation and the
 * resulting error looks nothing like a full disk, so the reading has to be loud
 * BEFORE it is fatal. One walkthrough is up to 500MB, which is what both
 * thresholds are built from.
 */
function logDisk(
  log: Pick<typeof logger, "info" | "warn" | "error">,
  disk: DiskUsage | null,
): void {
  if (disk === null) {
    log.warn({}, "could not read free space on the artifact volume");
    return;
  }
  const fields = {
    freeBytes: disk.freeBytes,
    totalBytes: disk.totalBytes,
    freeMb: Math.round(disk.freeBytes / (1024 * 1024)),
    totalMb: Math.round(disk.totalBytes / (1024 * 1024)),
  };
  if (disk.freeBytes < DISK_CRITICAL_BYTES) {
    log.error(
      fields,
      "the artifact volume is nearly full; a walkthrough upload is up to 500MB, so report generation will start failing with errors that do not name the disk",
    );
    return;
  }
  if (disk.freeBytes < DISK_LOW_BYTES) {
    log.warn(
      fields,
      "free space on the artifact volume is low; report generation fails once an upload no longer fits",
    );
    return;
  }
  log.info(fields, "free space on the artifact volume");
}

export interface OrphanSweepBootDeps {
  run?: () => Promise<OrphanSweepResult>;
  setIntervalFn?: typeof setInterval;
  log?: Pick<typeof logger, "info" | "warn" | "error">;
}

/**
 * Start the reclamation timer.
 *
 * ITS OWN START, not a link in the boot chain and not a second job inside the
 * strip sweep's tick. The chain in `index.ts` begins with a database call, so a
 * blip there rejects the whole thing and everything after it is skipped:
 * reclamation that only runs when the database was healthy at boot stops
 * exactly when something is already wrong. Folding it into `runStripSweep`
 * would be worse in a different way, because a throw in either half would then
 * abandon the other.
 *
 * Synchronous and cheap: it starts a timer and touches nothing, so the health
 * check never waits on it. The timer is `unref`'d so it cannot hold a shutdown
 * open.
 *
 * The single-flight latch is not decoration. A pass walks three directories and
 * runs four queries, and this service runs one worker; overlapping passes would
 * have two removers deciding about the same entry from two different views of
 * the database.
 */
export function startOrphanSweep(deps: OrphanSweepBootDeps = {}): void {
  const run = deps.run ?? runOrphanSweep;
  const schedule = deps.setIntervalFn ?? setInterval;
  const log = deps.log ?? logger;

  let inFlight = false;

  const once = (): void => {
    if (inFlight) {
      log.warn(
        {},
        "orphaned artifact reclamation still running; skipping a tick",
      );
      return;
    }
    inFlight = true;
    void run()
      .then((result) => {
        // BEFORE the early return below, so the gauge is reported on a skipped
        // pass too. A pass skipped for generation is exactly when the disk is
        // being written to hardest, which makes it the reading an operator most
        // wants and the one a `return` above this would throw away.
        logDisk(log, result.disk);

        if (result.skippedForGeneration) {
          log.warn(
            {},
            "a report was being generated; orphaned artifacts not reclaimed this pass",
          );
          return;
        }
        // THE REHEARSAL GETS ITS OWN LINE, and it names the paths rather than
        // counting them. Counting is right for a removal, where the paths are
        // gone and the number is the outcome; here the list IS the outcome,
        // because the only reason to run disarmed is for a person to read it
        // against the reports they know exist. Capped, because an operator
        // reads twenty paths and a log pipeline does not want two hundred.
        // THREE INDEPENDENT LINES, one per thing that can be true, rather than
        // one line whose wording depends on which branch reached it. A pass
        // that removed nothing and refused one entry used to print "reclaimed
        // orphaned report artifacts", which is false about both halves.
        if (result.wouldRemove.length > 0) {
          log.warn(
            {
              wouldRemove: result.wouldRemove.slice(0, 20),
              wouldRemoveTotal: result.wouldRemove.length,
            },
            "orphaned report artifacts found, and NOT removed: set ORPHAN_SWEEP_DELETE=true to arm the reclaimer",
          );
        }

        const removed =
          result.removedScreenshotDirs.length +
          result.removedPdfs.length +
          result.removedStagedPhotos.length;
        if (removed > 0) {
          log.warn(
            {
              removedScreenshotDirs: result.removedScreenshotDirs.length,
              removedPdfs: result.removedPdfs.length,
              removedStagedPhotos: result.removedStagedPhotos.length,
            },
            "reclaimed orphaned report artifacts",
          );
        }

        // The card's own acceptance criterion: anything the sweep declines to
        // touch is NAMED rather than passed over. Its own line, because a
        // refusal is a fact about the disk regardless of whether the pass was
        // armed, and burying it in either message above made it invisible in
        // whichever mode was not running.
        if (result.refused.length > 0) {
          log.warn(
            {
              refused: result.refused.slice(0, 20),
              refusedTotal: result.refused.length,
            },
            "declined to touch some artifacts; they stay on the volume",
          );
        }
      })
      .catch((err) => {
        log.error(
          { err },
          "could not reclaim orphaned report artifacts; disk will not be freed",
        );
      })
      .finally(() => {
        inFlight = false;
      });
  };

  once();
  const timer = schedule(once, ORPHAN_SWEEP_INTERVAL_MS);
  if (typeof timer === "object" && timer !== null && "unref" in timer) {
    (timer as { unref: () => void }).unref();
  }
}
