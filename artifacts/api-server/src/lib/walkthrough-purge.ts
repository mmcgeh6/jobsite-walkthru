import { DropboxRowError } from "./dropbox-client";
import { DropboxSyncError } from "./dropbox-sync-runner";
import {
  isWalkthroughFilename,
  normaliseDropboxFolder,
  type WalkthroughArchiveDestination,
} from "./walkthrough-archive";
import { logger } from "./logger";

/**
 * Remove an archived walkthrough from the client's Dropbox once its retention
 * is up.
 *
 * THIS IS THE ONLY CODE IN THE PRODUCT THAT DELETES FROM THE CLIENT'S OWN
 * ACCOUNT, and every shape below follows from that rather than from taste.
 *
 * IT DELETES BY IDENTITY, NEVER BY PATH, which is the decision the rest of the
 * file rests on. The recorded path is up to a year old; `render.yaml` says in
 * as many words that these folders belong to the client to reorganise; the
 * archive's file names are deterministic in the report and project ids; and
 * `files/delete_v2` is recursive on a folder. Put together, a jobsite folder
 * renamed aside and recreated gives the client a file at the same generated
 * name, and a path-addressed delete removes THAT file, marks the row purged and
 * never retries. `walkthrough_archives.dropbox_id` is the fence; this module
 * refuses any row that lacks one.
 *
 * EVERY REFUSAL THAT CAN BE KNOWN FROM A ROW IS EXPRESSED IN SQL, not in the
 * loop below. The population is a queue ordered by age with a bound on how many
 * one pass takes, so a row refused after the window is drawn occupies a slot in
 * that window on every tick for ever, and nothing behind it is ever reached. A
 * refusal in the WHERE clause cannot do that.
 *
 * A FAILURE MEANS "DO NOT DELETE", everywhere. There is no path here where
 * being wrong destroys something: the unhappy outcome is always that a file
 * lives longer than its retention, which is a leak of the client's storage and
 * recoverable, rather than footage that is gone.
 */

/** The Dropbox methods this needs. */
export interface WalkthroughPurger {
  currentPathRoot(signal: AbortSignal): Promise<string | null>;
  deleteFile(
    fileId: string,
    parentRev: string,
    signal: AbortSignal,
  ): Promise<"deleted" | "already-gone">;
}

/**
 * The client this deletes through, registered at boot beside the archiver's
 * destination and from the SAME `createDropboxClient` call.
 *
 * Held here rather than reached for through the archive's destination because
 * that destination is typed as an uploader, and widening it so the purge could
 * reach a delete would hand delete-from-the-client's-account to every holder of
 * an uploader. The two registrations come from one client, so there is still
 * one access-token cache and one path-root cache, which is the property
 * `createDropboxClient`'s docblock says must not be broken.
 *
 * Null means the archiver is not configured, and a purge with no archiver has
 * no folder to check paths against.
 */
let purger: WalkthroughPurger | null = null;

export function setWalkthroughPurger(next: WalkthroughPurger | null): void {
  purger = next;
}

export function walkthroughPurger(): WalkthroughPurger | null {
  return purger;
}

/**
 * How often the pass runs.
 *
 * Six hours, matching `ORPHAN_SWEEP_INTERVAL_MS`, and the cadence is not
 * load-bearing: retention is measured in months, so any interval under a day
 * would do. What it is chosen against is the opposite end, a pass so rare that
 * a misconfiguration is discovered weeks late.
 */
export const PURGE_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** One year, confirmed by the client on 2026-07-28. */
export const DEFAULT_RETENTION_DAYS = 365;

/**
 * The shortest retention an ARMED pass will accept.
 *
 * The retention has to be configurable so the pass can be exercised without
 * waiting a year, and that same configurability is how one mistyped character
 * empties the client's archive. `0` is not the realistic typo; `1`, `3` and
 * `30` typed over `365` are, and every one of them is a valid positive integer
 * that a floor-less check accepts.
 *
 * Both needs hold at once because the floor applies ONLY when armed. A one day
 * retention with the switch off rehearses against real rows and deletes
 * nothing, which is exactly the end to end exercise that is wanted. A one day
 * retention with the switch on is refused, because at that point the difference
 * between a test and the client's footage is one environment variable.
 */
export const MIN_ARMED_RETENTION_DAYS = 30;

/** How long one delete may take. */
export const PURGE_DEADLINE_MS = 30_000;

/**
 * A sanity bound on one pass, deliberately far above the real population.
 *
 * Production ran eight jobs in twenty four days, so a year's worth of expiring
 * walkthroughs is on the order of a hundred rows. A cap that cannot bind on a
 * healthy system is not a budget, and a cap that CAN bind is a way for the
 * oldest few rows to hide every row behind them. This is here only so a
 * corrupted table cannot make one pass unbounded.
 */
export const MAX_DELETES_PER_PASS = 500;

/**
 * How many expired rows one pass READS, as opposed to how many it deletes.
 *
 * The two are separate, and that separation is what keeps a refusal from
 * wedging the queue. Containment cannot be expressed in SQL, because it needs
 * the archiver's NFC-and-case normalisation, so it is judged in JavaScript
 * after the read. If the read were capped at the delete limit, a handful of
 * corrupt rows at the head of the ordering would fill the window on every tick
 * and nothing behind them would ever be reached: the exact failure that moving
 * every other refusal into the WHERE clause exists to prevent.
 *
 * Reading wider costs one query over a table that gains a row per walkthrough,
 * so the cap is really only here so a corrupted table cannot make one pass
 * unbounded in memory.
 */
export const MAX_ROWS_READ_PER_PASS = 5_000;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Whether a rejection is the deadline firing rather than a fault.
 *
 * By NAME rather than by `instanceof DOMException`, because the reason an
 * `AbortSignal.timeout` produces is a `TimeoutError` while an aborted fetch
 * produces an `AbortError`, and both reach here through the same call.
 */
function isAbort(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "name" in err &&
    (err.name === "TimeoutError" || err.name === "AbortError")
  );
}

/** One row, as the pass reads it. */
export type ExpiredArchive = {
  id: number;
  dropboxPath: string;
  dropboxId: string;
  dropboxRev: string;
  dropboxPathRoot: string | null;
};

export type PurgeResult = {
  armed: boolean;
  /** Paths removed from the client's account. */
  deleted: string[];
  /** Paths Dropbox reported as already absent. Marked purged; see below. */
  alreadyGone: string[];
  /** What an armed pass would have taken. Populated only when disarmed. */
  wouldDelete: string[];
  /** Rows with no fence, or written under another namespace. Never deletable. */
  unfenced: number;
  /** Rows Dropbox refused for a reason of their own. The pass continued. */
  rowFailures: string[];
  /** Rows recorded outside the configured folder. Skipped, never deleted. */
  strays: string[];
  /**
   * Rows whose filename the archiver could not have written, WHEREVER they
   * point. Skipped, never deleted.
   *
   * IT SAYS NOTHING ABOUT CONTAINMENT, and an earlier version of this sentence
   * said "rows inside the folder", which stopped being true when the filename
   * test moved ahead of the containment test. A row that is both badly named AND
   * outside the folder is counted only here, never in `strays`, so reading this
   * as "the configuration is fine" is exactly the wrong inference: the folder
   * may well have moved too, and these rows carry no evidence either way.
   *
   * SEPARATE FROM `strays` ON PURPOSE. A stray is a well-named row in the wrong
   * place, which is what a moved folder looks like; this is a row that is wrong
   * on its own terms. They call for opposite responses, and the pass-wide
   * "the folder has moved" error is read by somebody deciding whether to edit a
   * dashboard value.
   */
  malformed: string[];
  /** The configured folder disagrees with the rows. The pass did nothing. */
  folderMismatch: boolean;
  /** An account-wide failure ended the pass early. */
  stoppedEarly: boolean;
  /** A mark that changed no row, meaning the row moved under the pass. */
  lostMarks: number;
};

export type PurgeDeps = {
  destination?: WalkthroughArchiveDestination | null;
  purger: WalkthroughPurger;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  deadlineMs?: number;
  log?: Pick<typeof logger, "warn" | "error" | "info">;
  selectExpired: (
    cutoff: Date,
    pathRoot: string | null,
    limit: number,
  ) => Promise<ExpiredArchive[]>;
  /** Bounds how many rows are READ, so a refusal cannot occupy the window. */
  readLimit?: number;
  countUnfenced: (cutoff: Date, pathRoot: string | null) => Promise<number>;
  /** Returns whether a row was actually stamped. See `markPurged`'s fence. */
  markPurged: (row: ExpiredArchive, at: Date) => Promise<boolean>;
};

/**
 * How many days a walkthrough is kept.
 *
 * A PLAIN POSITIVE DECIMAL INTEGER, and nothing else. `Number()` accepts
 * `0x10`, `1e2`, `3.5`, `Infinity` and a leading-plus string, and this
 * repository has already been bitten by exactly that in query validation. The
 * cost of being loose here is measured in the client's footage, so the check is
 * on the spelling rather than on what the runtime will coerce.
 *
 * An unusable value falls back to the default rather than refusing to run: the
 * default is the safe direction (keep things longer), and a pass that stops
 * entirely on a bad variable would silently stop purging.
 */
export function retentionDays(env: NodeJS.ProcessEnv): number {
  return readRetention(env).days;
}

/**
 * The retention, AND whether the value asked for was usable.
 *
 * Two returns rather than one, because falling back silently is the failure
 * this repository documents about disarm variables in the other direction:
 * `WALKTHROUGH_RETENTION_DAYS=30d` is a typo that turns a thirty day purge into
 * a one year one, finds nothing expired, and reports a clean pass. The caller
 * logs `rejected`, so the fallback is never mistaken for the setting.
 */
export function readRetention(env: NodeJS.ProcessEnv): {
  days: number;
  rejected: string | null;
} {
  const raw = env["WALKTHROUGH_RETENTION_DAYS"];
  if (raw === undefined || raw.trim() === "") {
    return { days: DEFAULT_RETENTION_DAYS, rejected: null };
  }
  const trimmed = raw.trim();
  if (!/^[0-9]+$/.test(trimmed)) {
    return { days: DEFAULT_RETENTION_DAYS, rejected: trimmed };
  }
  const days = Number(trimmed);
  if (!Number.isSafeInteger(days) || days < 1) {
    return { days: DEFAULT_RETENTION_DAYS, rejected: trimmed };
  }
  return { days, rejected: null };
}

/** Whether the configured retention is a value this pass may DELETE against. */
export function retentionIsUsableArmed(days: number): boolean {
  return days >= MIN_ARMED_RETENTION_DAYS;
}

/**
 * Whether this deployment may actually delete.
 *
 * EXACTLY `"true"`, the same rule and for the same reason as
 * `ORPHAN_SWEEP_DELETE`: `=false` and `=0` are both truthy strings, which is
 * the shape that turns a variable meant to disarm something into the thing that
 * armed it.
 */
export function purgeArmed(env: NodeJS.ProcessEnv): boolean {
  return env["WALKTHROUGH_PURGE_DELETE"] === "true";
}

/**
 * Whether a recorded path is inside the folder the archiver is configured for.
 *
 * Expressed against `joinVideoPath`, whose inverse it is, and normalised with
 * the archiver's own rule rather than a second copy of it.
 *
 * IT PROVES LOCATION, NOT PROVENANCE, and that limit is why it is not the thing
 * keeping this module safe. A path inside the video folder can still name
 * something that is no longer our file; only the id fence answers that. What
 * this catches is the configuration having moved out from under the rows, which
 * is a different failure and is handled by stopping the pass rather than by
 * skipping a row.
 *
 * IT ALSO PROVES LESS THAN IT ONCE DID, and that is worth knowing before
 * trusting it. The configured folder used to be a video-only folder, so being
 * outside it was a second, independent reason a report PDF could never be
 * reached. The walkthrough now shares the reports folder deliberately, so this
 * excludes nothing it used to exclude within that tree. `isWalkthroughFilename`
 * is what replaced that half, on the axis a folder change cannot move, and the
 * pass asks both.
 */
export function pathIsInsideVideoFolder(
  videoFolder: string,
  dropboxPath: string,
): boolean {
  const folder = normaliseDropboxFolder(videoFolder);
  if (folder === "") return false;
  const candidate = normaliseDropboxFolder(dropboxPath);
  if (!candidate.startsWith(`${folder}/`)) return false;
  const relative = candidate.slice(folder.length + 1);
  if (relative === "") return false;
  // A traversal or an empty segment means the string does not describe the
  // place it appears to. Dropbox would not produce one, so its presence says
  // the row was written by something other than the archiver.
  return !relative
    .split("/")
    .some((segment) => segment === "" || segment === "." || segment === "..");
}

/**
 * One pass.
 *
 * IT DOES NOT SWALLOW ARBITRARY ERRORS. `archiveWalkthrough` does, and is right
 * to: it runs on the path a project manager is waiting at the end of, and a
 * rejection there stalls the job queue. Nothing waits on this. A blanket catch
 * would turn a bug in the pass into a silent no-op indistinguishable from a
 * healthy quiet pass, so an unexpected throw goes to the boot wrapper's
 * `.catch` instead, exactly as the orphan sweep handles its own.
 */
export async function purgeExpiredWalkthroughs(
  deps: PurgeDeps,
): Promise<PurgeResult> {
  const env = deps.env ?? process.env;
  const log = deps.log ?? logger;
  const armed = purgeArmed(env);
  const result: PurgeResult = {
    armed,
    deleted: [],
    alreadyGone: [],
    wouldDelete: [],
    unfenced: 0,
    rowFailures: [],
    strays: [],
    malformed: [],
    folderMismatch: false,
    stoppedEarly: false,
    lostMarks: 0,
  };

  const target = deps.destination ?? null;
  // With no configured destination there is nothing to compare a recorded path
  // against, and inventing one is how a guard becomes decoration.
  if (target === null) return result;

  const retention = readRetention(env);
  if (retention.rejected !== null) {
    log.error(
      { value: retention.rejected, using: retention.days },
      "WALKTHROUGH_RETENTION_DAYS is not a positive whole number of days; falling back to the default rather than using it",
    );
  }
  const days = retention.days;
  if (armed && !retentionIsUsableArmed(days)) {
    log.error(
      { days, floor: MIN_ARMED_RETENTION_DAYS },
      "WALKTHROUGH_RETENTION_DAYS is below the floor an armed purge accepts; nothing was removed",
    );
    return result;
  }

  // A DEADLINE PER CALL, not one for the pass. An earlier version created a
  // single signal here and reused it for the namespace lookup and all 500
  // deletes, so the constant documented as "how long one delete may take" was
  // really a budget for the whole pass: a few slow successes exhausted it, and
  // the next row aborted instantly and stopped the pass for six hours.
  const deadlineMs = deps.deadlineMs ?? PURGE_DEADLINE_MS;
  const deadline = () => AbortSignal.timeout(deadlineMs);

  // THE NAMESPACE, BEFORE ANY ROW IS BELIEVED. A Dropbox file id lives inside
  // one namespace, and an `id:` delete against the wrong one answers
  // `path_lookup/not_found`, character for character what a deleted file
  // answers. Without this comparison a regression in root resolution would walk
  // the whole table, get not_found on every row, and mark every one purged
  // while every file sat untouched in the client's account. Rows written under
  // another root are excluded in SQL below, so this value is a filter rather
  // than an assertion.
  // WRAPPED, because a Dropbox failure is an outcome wherever it happens. The
  // loop below classifies a 429 and the deadline as outcomes; leaving this call
  // bare made the same two causes a FAULT purely because of where they landed,
  // and the boot wrapper would report them in the shape it uses for a bug in
  // this pass.
  let pathRoot: string | null;
  try {
    pathRoot = await deps.purger.currentPathRoot(deadline());
  } catch (err) {
    if (!(err instanceof DropboxSyncError) && !isAbort(err)) throw err;
    log.warn(
      { err },
      "could not resolve the Dropbox namespace; ending this pass before any row was read",
    );
    result.stoppedEarly = true;
    return result;
  }

  const now = (deps.now ?? (() => new Date()))();
  const cutoff = new Date(now.getTime() - days * MS_PER_DAY);

  const rows = await deps.selectExpired(
    cutoff,
    pathRoot,
    deps.readLimit ?? MAX_ROWS_READ_PER_PASS,
  );
  result.unfenced = await deps.countUnfenced(cutoff, pathRoot);

  if (rows.length === 0) return result;

  // TWO DIFFERENT FAILURES, TOLD APART BY HOW MANY ROWS SHOW IT, because the
  // right response to each is the opposite of the right response to the other.
  //
  // EVERY row outside the folder means the configuration moved out from under
  // the population. Deleting nothing is correct, and carrying on row by row
  // would be N confusing lines about one edited variable.
  //
  // SOME rows outside it means those rows are wrong, not the folder. An earlier
  // version stopped the whole pass on the first one, which let a single corrupt
  // row hold up retention for ever: a worse wedge than the one the pass-level
  // stop was introduced to avoid. They are skipped, counted and named instead,
  // and because the read above is far wider than the delete limit, skipping
  // them does not cost the valid rows behind them their turn.
  // WHAT THE ROW SAYS IT POINTS AT, asked FIRST and asked of every row.
  //
  // Containment answers where a row points; this answers what it points at, and
  // since the walkthrough now shares a folder with the report it names, the
  // filename is the only thing left that tells the two generators apart. See
  // `isWalkthroughFilename` for why it lives there and not in the SQL.
  //
  // IT RUNS BEFORE CONTAINMENT, and that ordering is the fix to a real defect
  // rather than a preference. It used to run only on rows that were already
  // inside the folder, so a population that was entirely OUTSIDE was never
  // filename-checked at all: one expired row at `/Old Root/willow-4/report-7.pdf`
  // reported "the folder has moved", sending an operator to correct a dashboard
  // value, when the row's own name proved the archiver never wrote it. A claim
  // about the FOLDER has to rest on rows that could plausibly be ours.
  //
  // IT IS NOT INDEPENDENT OF THE ID, and an earlier version of this comment
  // called it "the second, independent reason to believe a row is ours to
  // delete", which is the claim a future reader would lean on. It is not:
  // `dropbox_path` and `dropbox_id` are two columns of the SAME untrusted row,
  // and the delete addresses the id. A row carrying a perfect walkthrough path
  // and a report PDF's id passes both filters. What the deleted collision guard
  // gave was real independence, because a PDF could not be at an id under a
  // video-only folder, and nothing here replaces that. Closing it means asking
  // Dropbox what the object at that id actually IS before removing it, which is
  // its own card and belongs before this pass is ever armed.
  //
  // Counted and named on its own, never folded into `strays`: those two states
  // send a reader to fix opposite things.
  const named = rows.filter((row) => isWalkthroughFilename(row.dropboxPath));
  result.malformed = rows
    .filter((row) => !named.includes(row))
    .map((row) => row.dropboxPath);
  if (result.malformed.length > 0) {
    log.error(
      { count: result.malformed.length, recorded: result.malformed[0] },
      "an archived walkthrough row past its retention names a file the archiver could not have written; it was skipped rather than deleted, and the row needs looking at",
    );
  }

  const ours = named.filter((row) =>
    pathIsInsideVideoFolder(target.videoFolder, row.dropboxPath),
  );
  result.strays = named
    .filter((row) => !ours.includes(row))
    .map((row) => row.dropboxPath);

  // `folderMismatch` MEANS "the configuration moved out from under every row
  // that could be ours", and it is decided from `named` for the reason above. A
  // population that is entirely inside the right folder and entirely corrupt
  // reports malformed rows and no mismatch; a population that is entirely
  // outside but well-named reports the mismatch, which is the case this alarm
  // was written for.
  if (ours.length === 0 && named.length > 0) {
    result.folderMismatch = true;
    log.error(
      { videoFolder: target.videoFolder, recorded: named[0]?.dropboxPath },
      "every archived walkthrough past its retention sits outside DROPBOX_ROOT_FOLDER, so the folder has moved; nothing was purged this pass",
    );
    return result;
  }

  // THE REHEARSAL IS NOT CAPPED, and the delete is. `MAX_DELETES_PER_PASS`
  // bounds work against the client's account; a printed list is not work. The
  // whole point of running disarmed is for somebody to read the list against
  // the walkthroughs they expect to still exist, and a list that stops at five
  // hundred without saying so is worse than no list, because it reads as
  // complete.
  if (!armed) {
    result.wouldDelete = ours.map((row) => row.dropboxPath);
    return result;
  }

  for (const row of ours.slice(0, MAX_DELETES_PER_PASS)) {
    let outcome: "deleted" | "already-gone";
    try {
      outcome = await deps.purger.deleteFile(
        row.dropboxId,
        row.dropboxRev,
        deadline(),
      );
    } catch (err) {
      // A ROW FAILURE CONTINUES, AN ACCOUNT FAILURE STOPS, and the split is the
      // whole reason `deleteFile` classifies rather than reusing
      // `classifyDropboxFailure`, which answers `transient` on every branch it
      // has. Treating a row's own refusal as account-wide would wedge the pass
      // on the oldest row for ever, with a log line as its only symptom.
      if (err instanceof DropboxRowError) {
        result.rowFailures.push(row.dropboxPath);
        continue;
      }
      // ONLY A DROPBOX FAILURE OR THE DEADLINE IS AN OUTCOME. Anything else
      // reaching here is a fault in this code, and reporting a `TypeError` as
      // "could not reach Dropbox" is the swallowing the docblock above says
      // this does not do; it goes to the boot wrapper, which logs it as the
      // error it is.
      //
      // The deadline is on this side of the line rather than the other, and it
      // was worth getting wrong once to see why: an abort IS "could not reach
      // Dropbox in time", which is the outcome this branch exists to report,
      // and it arrives as a DOMException rather than as anything of ours.
      if (!(err instanceof DropboxSyncError) && !isAbort(err)) throw err;
      log.warn(
        { err, dropboxPath: row.dropboxPath },
        "could not reach Dropbox to purge an archived walkthrough; ending this pass",
      );
      result.stoppedEarly = true;
      break;
    }

    // THE MARK COMES AFTER A 2xx OR A PROVEN not_found, never before and never
    // on any other outcome. A crash between the delete and the mark leaves a
    // row the next pass heals through `already-gone`, which is sound only
    // because the namespace above was checked first.
    const stamped = await deps.markPurged(row, now);
    if (!stamped) {
      // Zero rows changed means the row moved after this pass selected it, so a
      // delete has happened that no row now records. Nothing to repair
      // automatically; an operator needs to know.
      result.lostMarks += 1;
      log.error(
        { id: row.id, dropboxPath: row.dropboxPath },
        "removed an archived walkthrough but the row it came from had changed, so nothing records the deletion",
      );
    }

    if (outcome === "deleted") result.deleted.push(row.dropboxPath);
    else result.alreadyGone.push(row.dropboxPath);
  }

  return result;
}
