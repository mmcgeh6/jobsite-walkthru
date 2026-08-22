import fs from "fs/promises";
import path from "path";
import { and, count, gte, inArray, isNull, sql } from "drizzle-orm";
import {
  db,
  findingFrameCandidatesTable,
  reportJobsTable,
} from "@workspace/db";
import { SCREENSHOTS_DIR } from "./storage-paths";
import { STRIP_DIR_NAME } from "./frame-strip";
import {
  STRIP_SWEEP_INTERVAL_MS,
  WORKDIR_NAME,
  sweepStripDirectories,
  type StripSweepDeps,
  type StripSweepResult,
} from "./frame-strip-retention";
import { logger } from "./logger";

/**
 * The directory a stored frame path lives in, computed IN SQL.
 *
 * ONE EXPRESSION, used by both statements. `liveStripDirs` selects it and
 * `markReclaimed` matches on it, and if the two ever spell it differently the
 * second matches nothing: the sweep removes the files and no row is ever
 * stamped, so every reclaimed strip reads as one that never existed and the
 * tombstone bounds nothing. Two hand-written copies of one expression is the
 * shape that drifts, and nothing about the drift is loud.
 */
function pathDirExpr() {
  return sql<string>`regexp_replace(${findingFrameCandidatesTable.path}, '/[^/]*$', '')`;
}

/**
 * The strip directories the database still considers live.
 *
 * READ ONLY. An earlier version wrote the tombstones here, before the sweep ran,
 * and that was a defect this feature's own review caught: a removal that fails
 * with EACCES is swallowed on purpose so one bad directory cannot abandon the
 * rest, so the row would say reclaimed while every byte stayed on disk and
 * nothing warned. The database would then be certain the disk had been freed
 * exactly when it had not, which is the failure the sweep exists to prevent.
 * The tombstone is written AFTER, for the directories actually removed.
 *
 * A row is live while it is neither expired nor reclaimed. Filtering on both is
 * what keeps the surface honest between a strip expiring and the pass that
 * collects it: for that hour the frames are on disk but no longer offered.
 *
 * THE SET HOLDS DIRECTORIES, and `DISTINCT` collapses it in SQL rather than in
 * V8. Ten rows share one directory, so selecting every path pulls ten times what
 * the answer needs across the wire and holds it all in memory while the pipeline
 * runs in the same process, on a box this repository has already OOMed once.
 */
export async function liveStripDirs(now: Date): Promise<Set<string>> {
  const rows = await db
    .selectDistinct({ dir: pathDirExpr() })
    .from(findingFrameCandidatesTable)
    .where(
      and(
        isNull(findingFrameCandidatesTable.reclaimedAt),
        gte(findingFrameCandidatesTable.expiresAt, now),
      ),
    );

  return new Set(rows.map((r) => r.dir));
}

/**
 * Record that these directories' files are gone.
 *
 * AFTER the removal and only for what was removed, so the column means what it
 * says. A tombstone written ahead of the filesystem is a claim the filesystem
 * may refuse, and this one is read by the surface to tell a PM their frames were
 * reclaimed rather than never captured.
 *
 * Matched on the directory prefix, because the rows hold file paths and the
 * sweep removes directories. `||` and a literal separator rather than a `LIKE`
 * on a bare value: a directory name is server-written and cannot contain a
 * wildcard today, and building the pattern this way keeps that from becoming
 * load-bearing.
 */
export async function markReclaimed(
  dirs: readonly string[],
  now: Date,
): Promise<void> {
  if (dirs.length === 0) return;
  await db
    .update(findingFrameCandidatesTable)
    .set({ reclaimedAt: now })
    .where(
      and(
        isNull(findingFrameCandidatesTable.reclaimedAt),
        inArray(pathDirExpr(), [...dirs]),
      ),
    );
}

function realDeps(now: Date): StripSweepDeps {
  return {
    listReportDirs: async () => {
      const entries = await fs.readdir(SCREENSHOTS_DIR, {
        withFileTypes: true,
      });
      return entries
        .filter((e) => e.isDirectory())
        .map((e) => path.join(SCREENSHOTS_DIR, e.name));
    },
    listEntries: async (dir) => {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      return Promise.all(
        entries.map(async (e) => {
          // `withFileTypes` already answers isDirectory with lstat semantics, so
          // the extra syscall is only for the mtime, and the mtime is only
          // consulted for names the sweep might act on. Statting every screenshot
          // in every report directory is tens of thousands of calls an hour
          // against a network-mounted disk for an answer nothing reads.
          if (!STRIP_DIR_NAME.test(e.name) && !WORKDIR_NAME.test(e.name)) {
            return { name: e.name, isDirectory: e.isDirectory(), mtimeMs: 0 };
          }
          // lstat, never stat. `stat` follows a link, so a symlinked directory
          // would report the mtime of what it points at and the age test would
          // be answered by somebody else's file. The containment check refuses
          // it either way; this keeps the two answers from disagreeing.
          const st = await fs.lstat(path.join(dir, e.name));
          return {
            name: e.name,
            isDirectory: st.isDirectory(),
            mtimeMs: st.mtimeMs,
          };
        }),
      );
    },
    remove: (dir) => fs.rm(dir, { recursive: true, force: true }),
    generationInProgress: async () => {
      const [row] = await db
        .select({ n: count() })
        .from(reportJobsTable)
        .where(inArray(reportJobsTable.status, ["queued", "running"]));
      return Number(row?.n ?? 0) > 0;
    },
    liveStripDirs: () => liveStripDirs(now),
    now: () => now.getTime(),
  };
}

/** One pass. Exported so an operator, or a test, can run it without a timer. */
export async function runStripSweep(): Promise<StripSweepResult> {
  const now = new Date();
  const result = await sweepStripDirectories(SCREENSHOTS_DIR, realDeps(now));
  // Only what actually went. A directory the sweep refused, or failed to
  // remove, keeps its rows and is offered again next hour.
  await markReclaimed(result.removedStrips, now);
  return result;
}

export interface StripSweepBootDeps {
  run?: () => Promise<StripSweepResult>;
  setIntervalFn?: typeof setInterval;
  log?: Pick<typeof logger, "warn" | "error">;
}

/**
 * Start the reclamation timer.
 *
 * NOT A LINK IN THE BOOT CHAIN, and that is deliberate rather than tidy. The
 * video sweep is chained after `reconcileInterruptedJobs`, so a database blip
 * at boot rejects the reconcile and everything downstream is skipped. Adding
 * this to that chain would inherit the same fate, and putting it BEFORE the
 * video sweep would mean a throw here also takes out the sweep that is the
 * difference between the disk filling in a fortnight and not.
 *
 * Synchronous and cheap for the same reason `startDropboxSync` is: it starts a
 * timer and touches nothing, so the health check is never waiting on it. The
 * timer is `unref`'d so it cannot hold a shutdown open.
 *
 * IT RUNS ONCE IMMEDIATELY as well as on the interval. Without the first run a
 * service that restarts more often than the interval never sweeps at all, which
 * is the boot-hook failure inverted.
 */
export function startStripSweep(deps: StripSweepBootDeps = {}): void {
  const run = deps.run ?? runStripSweep;
  const schedule = deps.setIntervalFn ?? setInterval;
  const log = deps.log ?? logger;

  // ONE PASS AT A TIME. The interval is an hour and a pass walks every report
  // directory on a network-mounted disk, so a slow one can still be running when
  // the next tick fires. Two passes over the same tree race each other: both
  // compute a live set, both decide, and the second removes directories the
  // first is already removing while the tombstones are written for a set that no
  // longer matches what happened.
  let inFlight = false;

  const once = (): void => {
    if (inFlight) {
      log.warn(
        {},
        "alternate frame reclamation still running; skipping a tick",
      );
      return;
    }
    inFlight = true;
    void run()
      .then((result) => {
        const removed =
          result.removedStrips.length + result.removedWorkdirs.length;
        if (result.skippedForGeneration) {
          // Said out loud. A pass that reclaims nothing for hours because
          // reports keep arriving is correct, and silence about it reads as a
          // sweep that stopped working.
          log.warn(
            {},
            "a report was being generated; alternate frames not reclaimed this hour",
          );
          return;
        }
        if (removed > 0 || result.refused.length > 0) {
          log.warn(
            {
              removedStrips: result.removedStrips.length,
              removedWorkdirs: result.removedWorkdirs.length,
              // Capped, because each element carries a full absolute path and
              // the list is unbounded: a tree that accumulates refusals emits
              // every one of them on every hourly tick. The count is what an
              // operator needs; twenty examples are what they need to act.
              refused: result.refused.slice(0, 20),
              refusedTotal: result.refused.length,
            },
            "reclaimed alternate frame directories",
          );
        }
      })
      .catch((err) => {
        // Logged rather than swallowed. A rejection here means the disk is not
        // being reclaimed, and the only symptom otherwise is a service that
        // stops working in a fortnight for no visible reason.
        log.error(
          { err },
          "could not reclaim alternate frame directories; disk will not be freed",
        );
      })
      // Cleared on BOTH paths. Left set on the failure path, one rejection stops
      // the reclamation for the life of the process and the only symptom is a
      // disk that fills a fortnight later.
      .finally(() => {
        inFlight = false;
      });
  };

  once();
  const timer = schedule(once, STRIP_SWEEP_INTERVAL_MS);
  // A timer that keeps the process alive turns every deploy into a wait.
  if (typeof timer === "object" && timer !== null && "unref" in timer) {
    (timer as { unref: () => void }).unref();
  }
}
